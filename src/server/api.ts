import { SQLiteError } from "bun:sqlite";
import { Hono } from "hono";
import { z } from "zod";
import {
  counted,
  isStaleTime,
  isUserStale,
  nodeAllowed,
  refreshPeriods,
  usage,
  userAllowed,
  type Usage,
} from "./accounting";
import { digest, same } from "./crypto";
import { DATABASE_BUSY_TIMEOUT_MS, type Entity, type Store } from "./db";
import { HttpError, requireOrigin, safeError } from "./errors";
import { registerSignIn } from "./sign-in";
import { registerPortalRoutes, subscriptionTemplate } from "./routes/portal";
import { registerAccountingRoutes } from "./routes/accounting";
import { registerHostsRoutes } from "./routes/hosts";
import { registerNodesRoutes } from "./routes/nodes";
import { registerOperationsRoutes } from "./routes/operations";
import { registerTemplatesRoutes } from "./routes/templates";
import { registerUsersRoutes } from "./routes/users";
import { render, seedTemplate, validateCore } from "./templates";
import {
  clientFormat,
  renderShadowrocket,
  subscriptionFormats,
  subscriptionNodes,
} from "./subscriptions";
import type { TemplateFormat } from "../shared/schemas";

const authBodySchema = z.object({ auth: z.string().max(2048) });

export function createApp(s: Store) {
  seedTemplate(s);
  const app = new Hono();
  const entity = (id: string, kind?: string) => {
    const e = s.get(id);
    if (!e || e.deleted || (kind && e.kind !== kind))
      throw new HttpError(404, "Record not found");
    return e;
  };
  app.onError((err, c) => {
    if (err instanceof z.ZodError)
      return c.json(
        {
          error: err.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
          errorKind: "validation",
        },
        400,
      );
    if (err instanceof SyntaxError)
      return c.json({ error: "Invalid JSON payload" }, 400);
    if (err instanceof HttpError)
      return c.json({ error: err.message }, err.status as 400);
    if (
      !c.req.path.startsWith("/api/") ||
      c.req.path === "/api/login" ||
      c.req.path.startsWith("/api/portal")
    )
      return c.json({ error: "Internal server error" }, 500);
    // Remote output can contain secrets. Do not return raw command exceptions.
    return c.json(
      {
        error: safeError(s, err),
      },
      400,
    );
  });
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });
  const { isAdmin, sessionUser } = registerSignIn(app, s);
  registerPortalRoutes(app, s, sessionUser);
  const userByToken = (rawToken: string, kind: "vpn" | "sub") => {
    const row = s.db
      .query<{ entity: string }, [string, string]>(
        "SELECT entity FROM token_index WHERE hash=? AND kind=?",
      )
      .get(digest(rawToken), kind);
    const candidate = row ? s.get(row.entity) : null;
    const secretKey = kind === "vpn" ? "vpnToken" : "subscriptionToken";
    return candidate &&
      candidate.kind === "user" &&
      !candidate.deleted &&
      same(rawToken, s.secrets(candidate.id)[secretKey])
      ? candidate
      : undefined;
  };
  app.post("/auth/hysteria/:node/:secret", async (c) => {
    const verifiedNode = () => {
      const n = s.get(c.req.param("node"));
      if (!n || n.kind !== "node" || n.deleted) return null;
      const secrets = s.secrets(n.id);
      return same(c.req.param("secret"), secrets.authSecret)
        ? { node: n, probeToken: secrets.probeToken }
        : null;
    };
    const signal = c.req.raw.signal;
    let body: string | undefined;
    try {
      body = await c.req.text();
    } catch {
      // Report a malformed body only after validating the node secret.
    }
    let input: { auth: string } | undefined;
    const deadline = performance.now() + DATABASE_BUSY_TIMEOUT_MS;
    for (;;) {
      if (signal.aborted) return new Response(null, { status: 499 });
      // Avoid blocking other requests while a worker holds the SQLite write lock.
      s.db.exec("PRAGMA busy_timeout=0");
      try {
        const verified = verifiedNode();
        if (!verified) return c.json({ ok: false }, 403);
        const { node: n, probeToken } = verified;
        if (!input) {
          try {
            input = authBodySchema.parse(JSON.parse(body ?? ""));
          } catch {
            return c.json({ ok: false }, 400);
          }
        }
        refreshPeriods(s);
        if (!nodeAllowed(s, n)) return c.json({ ok: false });
        if (same(input.auth, probeToken))
          return c.json({ ok: true, id: `probe:${n.id}` });
        const u = userByToken(input.auth, "vpn");
        if (u && u.nodeIds.includes(n.id) && userAllowed(s, u)) {
          const first = s.db
            .query("SELECT 1 FROM first_auth WHERE node=? AND user=?")
            .get(n.id, u.id);
          if (!first)
            s.db
              .query("INSERT OR IGNORE INTO first_auth VALUES(?,?,?)")
              .run(n.id, u.id, Date.now());
          return c.json({ ok: true, id: u.id });
        }
        return c.json({ ok: false });
      } catch (error) {
        if (
          !(error instanceof SQLiteError) ||
          !error.code?.startsWith("SQLITE_BUSY") ||
          performance.now() >= deadline
        )
          throw error;
      } finally {
        s.db.exec(`PRAGMA busy_timeout=${DATABASE_BUSY_TIMEOUT_MS}`);
      }
      await Bun.sleep(20 + Math.random() * 10);
    }
  });
  const checked = (text: string, format: TemplateFormat) =>
    validateCore(s, text, format);
  app.get("/sub/:token", (c) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Vary", "User-Agent");
    const rawToken = c.req.param("token");
    const u = userByToken(rawToken, "sub");
    if (!u || !u.enabled || (u.expires && Date.parse(u.expires) <= Date.now()))
      return c.text("Subscription unavailable", 403);
    refreshPeriods(s);
    const explicit = c.req.query("format");
    if (
      explicit !== undefined &&
      !subscriptionFormats.some((format) => format === explicit)
    )
      return c.text("Unknown subscription format", 400);
    const templateId = c.req.query("template");
    let template =
      templateId === undefined ? null : subscriptionTemplate(s, u, templateId);
    if (templateId !== undefined && !template)
      return c.text("Template unavailable", 403);
    if (template && explicit !== undefined && explicit !== template.format)
      return c.text("Format conflicts with template type", 400);
    const format =
      template?.format ??
      explicit ??
      clientFormat(c.req.header("User-Agent") ?? "");
    if (!format)
      return c.text(
        "Client not recognized. Use a format-specific subscription URL.",
        406,
      );
    let text: string;
    try {
      if (format === "shadowrocket") {
        const nodes = subscriptionNodes(s, u);
        if (!nodes.length) return c.text("No eligible assigned nodes", 403);
        text = renderShadowrocket(nodes, s.secrets(u.id).vpnToken);
      } else {
        template ??= subscriptionTemplate(s, u, u.defaultTemplates?.[format]);
        if (!template || template.format !== format)
          return c.text("Template unavailable", 403);
        text = render(s, u, template.body, "live", format);
      }
    } catch {
      return c.text("Subscription configuration is invalid", 422);
    }
    const use = usage(s, u);
    const upload = u.quota.direction === "out" ? 0 : use.inbound;
    const download = u.quota.direction === "in" ? 0 : use.outbound;
    const title = `Jetyet · ${u.username}`;
    const contentType =
      format === "sing-box"
        ? "application/json"
        : format === "mihomo"
          ? "text/yaml"
          : "text/plain";
    c.header("Content-Type", contentType + "; charset=utf-8");
    c.header(
      "Profile-Title",
      `base64:${Buffer.from(title).toString("base64")}`,
    );
    c.header("Profile-Web-Page-Url", s.config.origin);
    c.header("Support-Url", "https://github.com/LyceumHewun/jetyet");
    c.header(
      "Content-Disposition",
      `inline; filename*=UTF-8''${encodeURIComponent(title)}`,
    );
    c.header(
      "subscription-userinfo",
      `upload=${upload}; download=${download}; total=${u.quota.limit ?? 0}; expire=${u.expires ? Math.floor(Date.parse(u.expires) / 1000) : 0}`,
    );
    return c.body(text);
  });
  app.use("/api/*", async (c, next) => {
    if (!isAdmin(c)) return c.json({ error: "Sign in required" }, 401);
    if (!["GET", "HEAD"].includes(c.req.method))
      requireOrigin(c.req.raw, s.config.origin);
    refreshPeriods(s);
    await next();
  });
  const view = (
    e: Entity,
    state?: {
      nodes: Entity[];
      hosts: Map<string, Entity>;
      usageById?: Map<string, Usage>;
      staleReadyNodeIds?: Set<string>;
    },
  ) => {
    if (!["host", "user"].includes(e.kind)) return { ...e };
    const now = Date.now();
    const usageStale =
      e.kind === "host"
        ? !e.deleted &&
          !e.deleting &&
          !!e.fingerprint &&
          e.enabled &&
          isStaleTime(e.lastSeen, e.created, now)
        : state?.staleReadyNodeIds
          ? !e.deleted &&
            !e.deleting &&
            e.enabled &&
            (e.nodeIds as string[]).some((id) =>
              state.staleReadyNodeIds!.has(id),
            )
          : isUserStale(
              e,
              state?.nodes ?? s.list("node"),
              state?.hosts ??
                new Map(s.list("host").map((host) => [host.id, host])),
              now,
            );
    const u = state?.usageById?.get(e.id) ?? usage(s, e);
    const isExhausted = e.quota.limit !== null && counted(e.quota, u) >= e.quota.limit;
    return { ...e, usage: u, exhausted: isExhausted, usageStale };
  };
  app.get("/api/state", (c) => {
    const now = Date.now();
    const workers = s.db
      .query<{ name: string; at: number }, []>("SELECT * FROM heartbeats")
      .all();
    const hbByName = new Map(workers.map((w) => [w.name, w.at]));
    for (const name of ["monitor", "operations"]) {
      const at = hbByName.get(name);
      if (at === undefined || now - at > 30000)
        s.alert(
          "platform",
          `worker-${name}`,
          `${name} worker heartbeat is missing.`,
        );
      else s.resolveAlert("platform", `worker-${name}`);
    }
    const cpRow = s.db
      .query<{ value: string }, []>(
        "SELECT value FROM metadata WHERE key='control-plane'",
      )
      .get();
    let controlPlane: Record<string, any> | null = null;
    if (cpRow) {
      try {
        const parsed = JSON.parse(cpRow.value);
        const { bootId: _b, cpuTotal: _t, cpuIdle: _i, ...pub } = parsed;
        controlPlane = pub;
      } catch {}
    }
    const recentCutoff = now - 86400000;
    const alertCounts = s.db
      .query<{ openAlerts: number; unreadAlerts: number }, []>(
        "SELECT COUNT(*) AS openAlerts, COALESCE(SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END),0) AS unreadAlerts FROM alerts WHERE closed IS NULL",
      )
      .get();
    const taskCounts = s.db
      .query<{ activeTasks: number; failedTasks24h: number }, [number]>(
        "SELECT COALESCE(SUM(CASE WHEN state IN ('queued','running') THEN 1 ELSE 0 END),0) AS activeTasks, COALESCE(SUM(CASE WHEN state='failed' AND updated>=? THEN 1 ELSE 0 END),0) AS failedTasks24h FROM tasks WHERE state IN ('queued','running','failed')",
      )
      .get(recentCutoff);
    const hosts = s.list("host");
    const nodes = s.list("node");
    const hostsMap = new Map(hosts.map((host) => [host.id, host]));
    const staleReadyNodeIds = new Set<string>();
    for (const n of nodes) {
      if (
        n.enabled &&
        n.status === "ready" &&
        !n.deleting &&
        n.service !== false &&
        isStaleTime(n.trafficSeen, n.created, now)
      ) {
        const h = hostsMap.get(n.hostId);
        if (h && !h.deleted && !h.deleting && h.enabled && !!h.fingerprint)
          staleReadyNodeIds.add(n.id);
      }
    }
    const usageById = new Map<string, Usage>(
      s.db
        .query<Usage, []>("SELECT * FROM usage")
        .all()
        .map((row) => [row.id, row]),
    );
    const state = {
      nodes,
      hosts: hostsMap,
      usageById,
      staleReadyNodeIds,
    };
    return c.json({
      controlPlane,
      hosts: hosts.map((host) => view(host, state)),
      nodes,
      users: s.list("user").map((user) => view(user, state)),
      templates: s.list("template").map((e) => ({
        id: e.id,
        name: e.name,
        published: e.published,
        format: e.format,
        builtin: Boolean(e.builtin),
        body: e.body,
        draft: e.draft,
      })),
      workers,
      alerts: s.db
        .query(
          "SELECT * FROM alerts WHERE closed IS NULL ORDER BY last DESC, first DESC LIMIT 100",
        )
        .all(),
      tasks: s.db
        .query(
          "SELECT * FROM tasks WHERE state IN ('queued','running') OR (state='failed' AND updated>=?) ORDER BY CASE WHEN state IN ('running','queued') THEN 0 ELSE 1 END, updated DESC LIMIT 30",
        )
        .all(recentCutoff),
      activitySummary: {
        openAlerts: alertCounts?.openAlerts ?? 0,
        unreadAlerts: alertCounts?.unreadAlerts ?? 0,
        activeTasks: taskCounts?.activeTasks ?? 0,
        failedTasks24h: taskCounts?.failedTasks24h ?? 0,
      },
      origin: s.config.origin,
    });
  });
  registerHostsRoutes({ app, s, entity, view, checked });
  registerNodesRoutes({ app, s, entity, view, checked });
  registerUsersRoutes({ app, s, entity, view, checked });
  registerAccountingRoutes({ app, s, entity, view, checked });
  registerTemplatesRoutes({ app, s, entity, view, checked });
  registerOperationsRoutes({ app, s, entity, view, checked });
  return app;
}
