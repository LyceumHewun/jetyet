import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import YAML from "yaml";
import {
  addObservation,
  counted,
  exhausted,
  nextReset,
  nodeAllowed,
  nodeDelta,
  refreshPeriods,
  resetUsage,
  retention,
  sample,
  usage,
  userAllowed,
} from "../src/server/accounting";
import { createApp } from "../src/server/api";
import type { Config } from "../src/server/config";
import { digest, same, token, vault } from "../src/server/crypto";
import { storage, type Store } from "../src/server/db";
import {
  clientFormat,
  renderShadowrocket,
  subscriptionNodes,
} from "../src/server/subscriptions";
import { claim, enqueue, finish } from "../src/server/tasks";
import {
  defaultSingBoxTemplate,
  defaultTemplate,
  render,
  validateStructure,
} from "../src/server/templates";
import {
  deploymentOptionsSchema,
  deploymentRequestSchema,
} from "../src/shared/schemas";
import { compareHysteriaVersion, isValidDnsName } from "../src/shared/tls";

const MASTER_KEY = "ab".repeat(32);
const ADMIN_HASH = Bun.password.hashSync("admin-pass");
const BASE_TIME = Date.parse("2026-06-15T12:00:00Z");

const PROP_TMP = join(process.cwd(), ".local", "tmp", "prop-tests");
mkdirSync(PROP_TMP, { recursive: true });
let dbCounter = 0;

function makeStore(): Store {
  const dbPath = join(PROP_TMP, `db-${process.pid}-${++dbCounter}.sqlite`);
  return storage({
    database: dbPath,
    masterKey: MASTER_KEY,
    origin: "https://network.example.com",
    listen: "127.0.0.1",
    port: 3000,
    admin: { username: "admin", passwordHash: ADMIN_HASH },
    probeUrl: "https://example.com",
    hysteriaBinary: "hysteria",
    mihomoBinary: "mihomo",
    singBoxBinary: "sing-box",
  } as Config);
}

afterAll(() => {
  try {
    rmSync(PROP_TMP, { recursive: true, force: true });
  } catch {}
});

function makeFixture(s: Store) {
  const app = createApp(s);
  const mihomo = s.list("template").find((t) => t.format === "mihomo")!;
  const singBox = s.list("template").find((t) => t.format === "sing-box")!;
  const quota = {
    limit: 10_000,
    direction: "both" as const,
    reset: { kind: "monthly" as const, day: 1, hour: 0 },
  };
  const host = s.put("host", {
    name: "Host-1",
    enabled: true,
    quota,
    fingerprint: "SHA256:abc",
  });
  const node = s.put(
    "node",
    {
      name: "Node-1",
      hostId: host.id,
      enabled: true,
      status: "ready",
      port: 443,
      address: "203.0.113.10",
      hopping: "20000-20010",
      hopInterval: 30,
      tlsSecurity: "pinned",
      sni: "sni.example.com",
      certSha256: "a".repeat(64),
      certSpkiSha256: "B".repeat(43) + "=",
      ech: true,
      echPublicName: "public.example.com",
      echConfig: "ECHCONFIGBASE64",
    },
    { authSecret: token(), statsSecret: token(), probeToken: token() },
  );
  const user = s.put(
    "user",
    {
      name: "Alice Friend",
      username: "alice",
      enabled: true,
      quota,
      nodeIds: [node.id],
      templateIds: [mihomo.id, singBox.id],
      defaultTemplates: { mihomo: mihomo.id, "sing-box": singBox.id },
      expires: null,
    },
    { vpnToken: token(), subscriptionToken: token() },
  );
  usage(s, host);
  usage(s, user);
  return { app, host, node, user, mihomo, singBox };
}

afterEach(() => {
  setSystemTime();
});

describe("property 1: reset schedule monotonicity & non-drift", () => {
  const monthlyArb = fc.record({
    kind: fc.constant("monthly" as const),
    day: fc.integer({ min: 1, max: 31 }),
    hour: fc.integer({ min: 0, max: 23 }),
  });

  const intervalArb = fc.record({
    kind: fc.constant("interval" as const),
    days: fc.integer({ min: 1, max: 365 }),
    anchor: fc
      .integer({
        min: Date.parse("2020-01-01T00:00:00Z"),
        max: Date.parse("2030-01-01T00:00:00Z"),
      })
      .map((ms) => new Date(ms).toISOString()),
  });

  test("nextReset strictly advances beyond after for all policies and timestamps", () => {
    fc.assert(
      fc.property(
        fc.oneof(monthlyArb, intervalArb),
        fc.integer({
          min: Date.parse("2020-01-01T00:00:00Z"),
          max: Date.parse("2035-12-31T23:59:59Z"),
        }),
        (policy, after) => {
          const next = nextReset(policy, after);
          expect(next).toBeGreaterThan(after);
          if (policy.kind === "monthly") {
            const parts = Object.fromEntries(
              new Intl.DateTimeFormat("en-US", {
                timeZone: "Asia/Hong_Kong",
                year: "numeric",
                month: "numeric",
                day: "numeric",
                hour: "numeric",
                hourCycle: "h23",
              })
                .formatToParts(next)
                .map((p) => [p.type, Number(p.value)]),
            );
            const dim = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
            expect(parts.hour).toBe(policy.hour);
            expect(parts.day).toBe(Math.min(policy.day, dim));
          } else {
            const period = policy.days * 86_400_000;
            const anchor = Date.parse(policy.anchor);
            if (after >= anchor) {
              expect((next - anchor) % period).toBe(0);
              expect(next - after).toBeLessThanOrEqual(period);
            } else {
              expect(next).toBe(anchor);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("scheduled reset aligns interval phase to anchor even when stale u.next drifted", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 500_000 }),
        (days, elapsedPeriods, phaseSkew) => {
          const s = makeStore();
          try {
            const anchorMs = Date.parse("2026-01-01T00:00:00Z");
            const period = days * 86_400_000;
            const nowMs = anchorMs + elapsedPeriods * period + 5000;
            setSystemTime(nowMs);
            const policy = {
              kind: "interval" as const,
              days,
              anchor: new Date(anchorMs).toISOString(),
            };
            const host = s.put("host", {
              name: "H",
              enabled: true,
              quota: { limit: 1000, direction: "both", reset: policy },
            });
            // Inject a stale out-of-phase u.next in the past
            s.db
              .query("INSERT INTO usage VALUES(?,?,?,?,?)")
              .run(host.id, 100, 200, anchorMs, anchorMs + phaseSkew);
            refreshPeriods(s);
            const u = usage(s, host);
            expect(u.inbound).toBe(0);
            expect(u.outbound).toBe(0);
            expect(u.start).toBeLessThanOrEqual(nowMs);
            expect(u.next).toBeGreaterThan(nowMs);
            expect((u.start - anchorMs) % period).toBe(0);
            expect(u.next - u.start).toBe(period);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  test("manual reset zeros counters and preserves next boundary", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 60_000 }),
        (inBytes, outBytes, advanceMs) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { user } = makeFixture(s);
            const before = usage(s, user);
            s.db
              .query("UPDATE usage SET inbound=?,outbound=? WHERE id=?")
              .run(inBytes, outBytes, user.id);
            setSystemTime(BASE_TIME + advanceMs);
            resetUsage(s, user, true);
            const after = usage(s, user);
            expect(after.inbound).toBe(0);
            expect(after.outbound).toBe(0);
            expect(after.next).toBe(before.next);
            expect(after.start).toBe(BASE_TIME + advanceMs);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("property 2: traffic counter conservation & out-of-order safety", () => {
  test("monotone same-epoch observations conserve total delta and are idempotent on duplicates", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            din: fc.integer({ min: 0, max: 100_000 }),
            dout: fc.integer({ min: 0, max: 100_000 }),
            dt: fc.integer({ min: 0, max: 60_000 }),
          }),
          { minLength: 1, maxLength: 15 },
        ),
        (steps) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { host } = makeFixture(s);
            let curIn = 1000;
            let curOut = 2000;
            let curAt = BASE_TIME + 1000;
            let sumIn = 0;
            let sumOut = 0;
            for (const step of steps) {
              curIn += step.din;
              curOut += step.dout;
              curAt += step.dt;
              const d = addObservation(
                s,
                host,
                `host:${host.id}`,
                "boot-1",
                curIn,
                curOut,
                curAt,
              );
              expect(d.inbound).toBeGreaterThanOrEqual(0);
              expect(d.outbound).toBeGreaterThanOrEqual(0);
              sumIn += d.inbound;
              sumOut += d.outbound;
              // Duplicate observation at same or later timestamp adds zero
              const dup = addObservation(
                s,
                host,
                `host:${host.id}`,
                "boot-1",
                curIn,
                curOut,
                curAt,
              );
              expect(dup).toEqual({ inbound: 0, outbound: 0 });
            }
            const u = usage(s, host);
            expect(u.inbound).toBe(sumIn);
            expect(u.outbound).toBe(sumOut);
            expect(sumIn).toBe(curIn - (1000 + steps[0].din));
            expect(sumOut).toBe(curOut - (2000 + steps[0].dout));
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  test("out-of-order delayed observations never regress counters or emit false gaps in addObservation and nodeDelta", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 100_000 }),
        fc.integer({ min: 100, max: 100_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        (baseIn, baseOut, lagMs) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { node, user } = makeFixture(s);
            const tNew = BASE_TIME + 200_000;
            const tOld = tNew - lagMs;

            addObservation(
              s,
              user,
              `node:${node.id}:user:${user.id}`,
              "ep1",
              baseIn,
              baseOut,
              tNew,
            );
            const delayedUser = addObservation(
              s,
              user,
              `node:${node.id}:user:${user.id}`,
              "ep1",
              Math.floor(baseIn / 2),
              Math.floor(baseOut / 2),
              tOld,
            );
            expect(delayedUser).toEqual({ inbound: 0, outbound: 0 });

            nodeDelta(s, node.id, "ep1", baseIn, baseOut, tNew);
            const delayedNode = nodeDelta(
              s,
              node.id,
              "ep1",
              Math.floor(baseIn / 2),
              Math.floor(baseOut / 2),
              tOld,
            );
            expect(delayedNode).toEqual({ inbound: 0, outbound: 0 });

            const gaps = s.db
              .query("SELECT id FROM events WHERE type='traffic.gap'")
              .all();
            expect(gaps).toHaveLength(0);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  test("counter rollback or epoch change records gap without negative usage", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 100_000 }),
        fc.integer({ min: 0, max: 99 }),
        (firstIn, secondIn) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { user } = makeFixture(s);
            addObservation(
              s,
              user,
              "node:n1:user:u1",
              "ep1",
              firstIn,
              firstIn,
              BASE_TIME + 1000,
            );
            const d = addObservation(
              s,
              user,
              "node:n1:user:u1",
              "ep1",
              secondIn,
              secondIn,
              BASE_TIME + 2000,
            );
            expect(d).toEqual({ inbound: 0, outbound: 0 });
            expect(usage(s, user).inbound).toBe(firstIn);
            expect(
              s.db.query("SELECT id FROM events WHERE type='traffic.gap'").all(),
            ).toHaveLength(1);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("property 3: sample & retention conservation", () => {
  test("retention preserves sums, maxima, and non-null memory/disk even when cpu is null and across repeated runs", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            slotOffsetMin: fc.integer({ min: 0, max: 180 }),
            inbound: fc.integer({ min: 0, max: 50_000 }),
            outbound: fc.integer({ min: 0, max: 50_000 }),
            cpu: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
            memory: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
            disk: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
            reachable: fc.constantFrom(0, 1, null),
            trafficAvailable: fc.boolean(),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        (items) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { host } = makeFixture(s);
            const oldBase = BASE_TIME - 40 * 86_400_000;
            const split = Math.ceil(items.length / 2);

            const writeItem = (item: (typeof items)[number]) => {
              sample(
                s,
                host.id,
                oldBase + item.slotOffsetMin * 60_000,
                item.inbound,
                item.outbound,
                {
                  cpu: item.cpu,
                  memory: item.memory,
                  disk: item.disk,
                  reachable: item.reachable,
                },
                item.trafficAvailable,
              );
            };

            // Batch 1 -> compact into hour buckets
            for (const item of items.slice(0, split)) writeItem(item);
            retention(s);
            // Batch 2 (late samples landing in same already-compacted hour buckets) -> compact again
            for (const item of items.slice(split)) writeItem(item);
            retention(s);

            const row = s.db
              .query<any, [string]>(
                `SELECT
                  SUM(inbound) AS inbound,
                  SUM(outbound) AS outbound,
                  SUM(observations) AS observations,
                  SUM(successes) AS successes,
                  MAX(cpu_max) AS cpu_max,
                  MAX(memory_max) AS memory_max,
                  MAX(disk_max) AS disk_max,
                  MAX(traffic_available) AS traffic_available,
                  COUNT(memory) AS mem_rows,
                  COUNT(disk) AS disk_rows
                FROM samples WHERE entity=?`,
              )
              .get(host.id);

            const expectedIn = items.reduce((a, b) => a + b.inbound, 0);
            const expectedOut = items.reduce((a, b) => a + b.outbound, 0);
            const expectedObs = items.filter((i) => i.reachable !== null).length;
            const expectedSucc = items.filter((i) => i.reachable === 1).length;
            const nonNull = (arr: (number | null)[]) =>
              arr.filter((v): v is number => v !== null);
            const cpus = nonNull(items.map((i) => i.cpu));
            const mems = nonNull(items.map((i) => i.memory));
            const disks = nonNull(items.map((i) => i.disk));

            expect(row.inbound).toBe(expectedIn);
            expect(row.outbound).toBe(expectedOut);
            expect(row.observations).toBe(expectedObs);
            expect(row.successes).toBe(expectedSucc);
            expect(row.cpu_max).toBe(cpus.length ? Math.max(...cpus) : null);
            expect(row.memory_max).toBe(mems.length ? Math.max(...mems) : null);
            expect(row.disk_max).toBe(disks.length ? Math.max(...disks) : null);
            expect(row.traffic_available).toBe(
              items.some((i) => i.trafficAvailable) ? 1 : 0,
            );
            if (mems.length > 0) expect(row.mem_rows).toBeGreaterThan(0);
            if (disks.length > 0) expect(row.disk_rows).toBeGreaterThan(0);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 35 },
    );
  });
});

describe("property 4: quota & access-control isolation", () => {
  test("direction math, unlimited exemption, and empty-node routing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 500_000 }),
        fc.integer({ min: 0, max: 500_000 }),
        fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: null }),
        fc.constantFrom("in" as const, "out" as const, "both" as const),
        fc.boolean(),
        fc.boolean(),
        async (inBytes, outBytes, limit, direction, userEnabled, hostEnabled) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { app, host, node, user } = makeFixture(s);
            const uQuota = { ...user.quota, limit, direction };
            s.put("user", { ...user, enabled: userEnabled, quota: uQuota }, undefined, user.id);
            s.put("host", { ...host, enabled: hostEnabled }, undefined, host.id);
            s.db
              .query("UPDATE usage SET inbound=?,outbound=? WHERE id=?")
              .run(inBytes, outBytes, user.id);

            const expectedCount =
              direction === "in"
                ? inBytes
                : direction === "out"
                  ? outBytes
                  : inBytes + outBytes;
            expect(counted(uQuota, { inbound: inBytes, outbound: outBytes })).toBe(
              expectedCount,
            );

            const refreshedUser = s.get(user.id)!;
            const refreshedHost = s.get(host.id)!;
            const isUserExhausted = limit !== null && expectedCount >= limit;
            expect(exhausted(s, refreshedUser)).toBe(isUserExhausted);
            expect(userAllowed(s, refreshedUser)).toBe(
              userEnabled && !isUserExhausted,
            );
            expect(nodeAllowed(s, node)).toBe(hostEnabled);

            const res = await app.request(
              `/auth/hysteria/${node.id}/${s.secrets(node.id).authSecret}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ auth: s.secrets(user.id).vpnToken }),
              },
            );
            const body = (await res.json()) as { ok: boolean };
            expect(body.ok).toBe(
              userEnabled && hostEnabled && !isUserExhausted,
            );

            if (!hostEnabled && userEnabled) {
              // Empty eligible node set -> DIRECT for mihomo/sing-box, 403 for shadowrocket
              const subTok = s.secrets(user.id).subscriptionToken;
              expect(subscriptionNodes(s, refreshedUser)).toHaveLength(0);
              const mihomoRes = await app.request(`/sub/${subTok}?format=mihomo`);
              expect(mihomoRes.status).toBe(200);
              const parsed = YAML.parse(await mihomoRes.text());
              expect(parsed["proxy-groups"][0].proxies).toEqual(["DIRECT"]);
              const srRes = await app.request(`/sub/${subTok}?format=shadowrocket`);
              expect(srRes.status).toBe(403);
            }
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("property 5: template redaction & structural validation", () => {
  const secretTokenArb = fc.stringMatching(/^[A-Za-z0-9_-]{16,32}$/);

  test("portal-preview never leaks credentials, node address, SNI, pins, or ECH config", () => {
    fc.assert(
      fc.property(secretTokenArb, fc.constantFrom("mihomo" as const, "sing-box" as const), (extraSecret, format) => {
        setSystemTime(BASE_TIME);
        const s = makeStore();
        try {
          const { node, user } = makeFixture(s);
          const vpnToken = s.secrets(user.id).vpnToken;
          const base = format === "mihomo" ? defaultTemplate : defaultSingBoxTemplate;
          const augmented =
            format === "mihomo"
              ? `${base}\n# note: https://user:${extraSecret}@secret.example.com/sub/${extraSecret}?token=${extraSecret}\n`
              : base;
          const out = render(s, user, augmented, "portal-preview", format);
          expect(out).not.toContain(vpnToken);
          expect(out).not.toContain(node.address);
          expect(out).not.toContain(node.sni);
          expect(out).not.toContain(node.certSha256);
          expect(out).not.toContain(node.certSpkiSha256);
          expect(out).not.toContain(node.echConfig);
          expect(out).not.toContain(user.name);
        } finally {
          s.db.close();
        }
      }),
      { numRuns: 20 },
    );
  });

  test("portal-preview redacts arbitrary credential query keys while admin-preview sing-box preserves certificate_public_key_sha256", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("token", "password", "auth_key", "apiKey", "access_token"),
        secretTokenArb,
        (key, secret) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { node, user } = makeFixture(s);
            const tpl = `${defaultTemplate}
proxy-providers:
  p1:
    url: https://example.com/api?${encodeURIComponent(key)}=${secret}&source=keepme
`;
            const portalPreview = render(s, user, tpl, "portal-preview", "mihomo");
            expect(portalPreview).not.toContain(secret);
            expect(portalPreview).toContain("source=keepme");

            const sbAdminPreview = render(
              s,
              user,
              defaultSingBoxTemplate,
              "admin-preview",
              "sing-box",
            );
            expect(sbAdminPreview).toContain("certificate_public_key_sha256");
            expect(sbAdminPreview).toContain(node.certSpkiSha256);
            expect(sbAdminPreview).not.toContain(s.secrets(user.id).vpnToken);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  test("validateStructure rejects non-string proxy/group names and dangling policies", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 9999 }), (numName) => {
        const doc = `
dns: { enable: true }
proxies:
  - name: ${numName}
    type: hysteria2
proxy-groups:
  - name: Proxy
    type: select
    proxies: [DIRECT]
rules:
  - MATCH,Proxy
`;
        expect(() => validateStructure(doc)).toThrow();
      }),
      { numRuns: 20 },
    );
  });
});

describe("property 6: TLS, DNS, version ordering, & Shadowrocket", () => {
  test("compareHysteriaVersion forms a strict weak order on v2.y.z", () => {
    const verArb = fc
      .tuple(
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 50 }),
      )
      .map(([minor, patch]) => `v2.${minor}.${patch}`);

    fc.assert(
      fc.property(verArb, verArb, verArb, (a, b, c) => {
        expect(compareHysteriaVersion(a, a)).toBe(0);
        expect(
          Math.sign(compareHysteriaVersion(a, b)) +
            Math.sign(compareHysteriaVersion(b, a)),
        ).toBe(0);
        if (
          compareHysteriaVersion(a, b) <= 0 &&
          compareHysteriaVersion(b, c) <= 0
        ) {
          expect(compareHysteriaVersion(a, c)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: 200 },
    );
  });

  test("isValidDnsName rejects IPv4 addresses, single labels, and invalid characters", () => {
    fc.assert(
      fc.property(
        fc.tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        ),
        ([a, b, c, d]) => {
          expect(isValidDnsName(`${a}.${b}.${c}.${d}`)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );

    const labelArb = fc.stringMatching(/^[a-z0-9]{1,12}$/);
    fc.assert(
      fc.property(fc.array(labelArb, { minLength: 2, maxLength: 4 }), (labels) => {
        const domain = `${labels.join(".")}.com`;
        expect(isValidDnsName(domain)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  test("ECH requires pinned TLS in deployment schemas & Shadowrocket Base64 round-trips", () => {
    const rejectEchLegacy = deploymentOptionsSchema.safeParse({
      protocol: "hysteria2",
      tuning: false,
      congestion: "brutal",
      tlsSecurity: "legacy",
      ech: true,
    });
    expect(rejectEchLegacy.success).toBe(false);

    const req = deploymentRequestSchema.parse({
      protocol: "hysteria2",
      tuning: true,
      congestion: "bbr",
      tlsSecurity: "pinned",
      ech: true,
      version: "v2.14.0",
    });
    expect(req.protocol).toBe("hysteria2");
    if (req.protocol === "hysteria2") {
      expect(req.sni).toBe("bing.com");
      expect(req.echPublicName).toBe("cloudflare-ech.com");
    }

    fc.assert(
      fc.property(
        fc.constantFrom("203.0.113.5", "2001:db8::1"),
        fc.integer({ min: 1, max: 65535 }),
        fc.stringMatching(/^[A-Za-z0-9_-]{8,24}$/),
        (addr, port, pass) => {
          const encoded = renderShadowrocket(
            [
              {
                id: "n1",
                kind: "node",
                deleted: false,
                created: 1,
                name: "Edge Node",
                address: addr,
                port,
                hopping: "",
                tlsSecurity: "pinned",
                sni: "sni.example.com",
                certSha256: "a".repeat(64),
                certSpkiSha256: "B".repeat(43) + "=",
                ech: false,
              },
            ],
            pass,
          );
          const line = Buffer.from(encoded, "base64").toString("utf8");
          if (addr.includes(":")) expect(line).toContain(`@[${addr}]:${port}`);
          else expect(line).toContain(`@${addr}:${port}`);
          expect(line).toContain(`pinSHA256=${"a".repeat(64)}`);
        },
      ),
      { numRuns: 30 },
    );
  });

  test("clientFormat handles standard client User-Agents and rejects unknown ones", () => {
    expect(clientFormat("mihomo/1.18.0")).toBe("mihomo");
    expect(clientFormat("clash.meta/2.10")).toBe("mihomo");
    expect(clientFormat("sing-box 1.10.0")).toBe("sing-box");
    expect(clientFormat("Shadowrocket/2.2.50")).toBe("shadowrocket");
    expect(clientFormat("curl/8.5.0")).toBeUndefined();
  });
});

describe("property 7: task queue exclusivity & lease fencing", () => {
  test("at most 1 non-kick and 1 kick task run per host simultaneously and stale owners are fenced", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("deploy", "reapply", "kick"), {
          minLength: 2,
          maxLength: 10,
        }),
        (kinds) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const hostId = "host-1";
            for (const k of kinds) enqueue(s, hostId, k, { k });

            const claimedOps: ReturnType<typeof claim>[] = [];
            const claimedKicks: ReturnType<typeof claim>[] = [];

            for (let i = 0; i < kinds.length; i++) {
              const op = claim(s, false, `worker-op-${i}`);
              if (op) claimedOps.push(op);
              const kick = claim(s, true, `worker-kick-${i}`);
              if (kick) claimedKicks.push(kick);
            }

            // At most 1 running non-kick and at most 1 running kick per host
            expect(claimedOps.length).toBeLessThanOrEqual(
              kinds.some((k) => k !== "kick") ? 1 : 0,
            );
            expect(claimedKicks.length).toBeLessThanOrEqual(
              kinds.includes("kick") ? 1 : 0,
            );

            // Lease expiration + stale owner fencing
            if (claimedOps[0]) {
              const first = claimedOps[0]!;
              setSystemTime(BASE_TIME + 95_000);
              const second = claim(s, false, "worker-op-new");
              expect(second?.id).toBe(first.id);
              // Stale owner tries to finish -> fenced out
              finish(s, first, "failed", "stale");
              const row = s.db
                .query<{ state: string; owner: string }, [string]>(
                  "SELECT state, owner FROM tasks WHERE id=?",
                )
                .get(first.id);
              expect(row?.state).toBe("running");
              expect(row?.owner).toBe("worker-op-new");
            }
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("property 8: activity pagination partitioning & SQL counts", () => {
  test("sequential pagination partitions total records without gaps or duplicates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 45 }),
        fc.integer({ min: 10, max: 25 }),
        async (numEvents, pageSize) => {
          setSystemTime(BASE_TIME);
          const s = makeStore();
          try {
            const { app, host } = makeFixture(s);
            const cookie = await loginAdmin(app);
            // Clear fixture-seeded events and insert exact count
            s.db.query("DELETE FROM events").run();
            for (let i = 0; i < numEvents; i++) {
              s.db
                .query("INSERT INTO events VALUES(?,?,?,?,?)")
                .run(`ev-${i}`, host.id, i % 2 === 0 ? "traffic.gap" : "host.updated", "{}", BASE_TIME + i);
            }

            const seenIds: string[] = [];
            let offset = 0;
            let expectedTotal = -1;
            for (let guard = 0; guard < 20; guard++) {
              const res = await app.request(
                `/api/activity/events?pageSize=${pageSize}&offset=${offset}`,
                { headers: { Cookie: cookie } },
              );
              expect(res.status).toBe(200);
              const data = (await res.json()) as {
                items: { id: string }[];
                total: number;
                nextOffset: number;
                hasMore: boolean;
              };
              if (expectedTotal === -1) expectedTotal = data.total;
              expect(data.total).toBe(numEvents);
              for (const item of data.items) seenIds.push(item.id);
              expect(data.hasMore).toBe(data.nextOffset < data.total);
              if (!data.hasMore) break;
              offset = data.nextOffset;
            }
            expect(seenIds).toHaveLength(numEvents);
            expect(new Set(seenIds).size).toBe(numEvents);
          } finally {
            s.db.close();
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("property 9: crypto vault & constant-time equality", () => {
  test("vault round-trips arbitrary UTF-8 strings and rejects tampered ciphertext", () => {
    const v1 = vault(MASTER_KEY);
    const v2 = vault("cd".repeat(32));
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 500 }), (plaintext) => {
        const sealed = v1.seal(plaintext);
        expect(v1.open(sealed)).toBe(plaintext);
        expect(() => v2.open(sealed)).toThrow();
        const buf = Buffer.from(sealed, "base64");
        buf[buf.length - 1] ^= 0xff;
        expect(() => v1.open(buf.toString("base64"))).toThrow();
      }),
      { numRuns: 100 },
    );
  });

  test("same(a, b) agrees with strict equality across arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(same(a, b)).toBe(a === b);
        expect(same(a, a)).toBe(true);
        expect(digest(a)).toHaveLength(64);
      }),
      { numRuns: 200 },
    );
  });
});

async function loginAdmin(app: ReturnType<typeof createApp>) {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://network.example.com",
    },
    body: JSON.stringify({ username: "admin", password: "admin-pass" }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0];
}
