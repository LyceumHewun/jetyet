import { z } from "zod";
import { userSchema } from "../../shared/schemas";
import { syncResetPolicy, usage, userAllowed } from "../accounting";
import { token } from "../crypto";
import { strip } from "../db";
import { HttpError } from "../errors";
import { issuePasswordLink, revokePortalAccess } from "../sign-in";
import { kickUser, syncVlessNodes } from "../tasks";
import { formatLinks, subscriptionLink } from "../subscriptions";
import type { Routes } from "./context";

export function registerUsersRoutes({ app, s, entity, view }: Routes) {
  function validateReferences(
    input: z.infer<typeof userSchema>,
    currentId?: string,
  ) {
    const existing = s.userByUsername(input.username);
    if (
      input.username === s.config.admin.username.toLowerCase() ||
      (existing && existing.id !== currentId)
    )
      throw new HttpError(409, "Sign-in username is already in use");
    for (const id of input.nodeIds)
      if (entity(id, "node").deleting)
        throw Error("A node pending deletion cannot be assigned");
    for (const [format, id] of Object.entries(input.defaultTemplates))
      if (entity(id, "template").format !== format)
        throw new HttpError(
          400,
          "Default template must match its output format",
        );
    for (const id of input.templateIds) {
      const t = entity(id, "template");
      if (!t.published) throw Error("Only published templates may be assigned");
    }
  }

  app.post("/api/users", async (c) => {
    const data = userSchema.parse(await c.req.json());
    const e = s.db
      .transaction(() => {
        validateReferences(data);
        const user = s.put("user", data, {
          vpnToken: token(),
          subscriptionToken: token(),
        });
        usage(s, user);
        if (user.nodeIds.length) syncVlessNodes(s, user.nodeIds);
        s.event(user.id, "user.created", {});
        return user;
      })
      .immediate();
    return c.json(view(e), 201);
  });

  app.put("/api/users/:id", async (c) => {
    const id = c.req.param("id"),
      data = userSchema.parse(await c.req.json());
    s.db
      .transaction(() => {
        const old = entity(id, "user");
        validateReferences(data, id);
        const e = s.put("user", data, undefined, id);
        if (!e.enabled || old.username !== e.username)
          revokePortalAccess(s, id);
        syncResetPolicy(s, old.id, old.quota.reset, data.quota.reset);
        const removed = old.nodeIds.filter(
          (id: string) => !data.nodeIds.includes(id),
        );
        const added = data.nodeIds.filter(
          (id: string) => !old.nodeIds.includes(id),
        );
        if (removed.length) kickUser(s, old.id, removed);
        if (added.length) syncVlessNodes(s, added);
        if (!userAllowed(s, e)) kickUser(s, e.id);
        else syncVlessNodes(s, e.nodeIds);
        s.event(e.id, "user.updated", {});
      })
      .immediate();
    return c.json(view(entity(id)));
  });

  app.post("/api/users/:id/rotate", async (c) => {
    const u = entity(c.req.param("id"), "user"),
      { target } = z
        .object({ target: z.enum(["subscription", "vpn", "both"]) })
        .parse(await c.req.json());
    s.db
      .transaction(() => {
        const sec = s.secrets(u.id);
        if (target !== "vpn") sec.subscriptionToken = token();
        if (target !== "subscription") sec.vpnToken = token();
        s.put("user", strip(u), sec, u.id);
        if (target !== "subscription") kickUser(s, u.id);
        s.event(u.id, "credentials.rotated", { target });
      })
      .immediate();
    return c.json({ ok: true });
  });

  app.get("/api/users/:id/links", (c) => {
    const u = entity(c.req.param("id"), "user");
    const base = subscriptionLink(s, u);
    return c.json({
      default: base,
      formats: formatLinks(base),
      templates: u.templateIds.map((id: string) => ({
        id,
        url: base + "?template=" + id,
      })),
    });
  });

  app.post("/api/users/:id/password-link", (c) => {
    return c.json(
      s.db
        .transaction(() => {
          const u = entity(c.req.param("id"), "user");
          if (!u.username || !u.enabled)
            throw new HttpError(
              409,
              "Enable the user and set their sign-in username first",
            );
          return issuePasswordLink(s, u);
        })
        .immediate(),
    );
  });
}
