import type { Quota, Reset } from "../shared/schemas";
import type { Entity, Store } from "./db";

const HK_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

function hkMonthlyBoundary(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
): number {
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return (
    Date.UTC(year, monthIndex, Math.min(day, daysInMonth), hour, 0, 0, 0) -
    HK_OFFSET_MS
  );
}

export function nextReset(policy: Reset, after: number): number {
  if (policy.kind === "interval") {
    const anchor = Date.parse(policy.anchor);
    const period = policy.days * DAY_MS;
    return (
      anchor +
      Math.max(0, Math.floor((after - anchor) / period) + 1) * period
    );
  }
  const hk = new Date(after + HK_OFFSET_MS);
  const year = hk.getUTCFullYear();
  const month = hk.getUTCMonth();
  const c0 = hkMonthlyBoundary(year, month, policy.day, policy.hour);
  if (c0 > after) return c0;
  return hkMonthlyBoundary(year, month + 1, policy.day, policy.hour);
}
export type Usage = {
  id: string;
  inbound: number;
  outbound: number;
  start: number;
  next: number;
};
export function usage(s: Store, e: Entity): Usage {
  let row = s.db
    .query<Usage, [string]>("SELECT * FROM usage WHERE id=?")
    .get(e.id);
  if (!row) {
    const now = Date.now();
    s.db
      .query("INSERT INTO usage VALUES(?,?,?,?,?)")
      .run(
        e.id,
        e.initialIn || 0,
        e.initialOut || 0,
        now,
        nextReset(e.quota.reset, now),
      );
    row = s.db
      .query<Usage, [string]>("SELECT * FROM usage WHERE id=?")
      .get(e.id)!;
  }
  return row;
}
export function counted(q: Quota, u: Pick<Usage, "inbound" | "outbound">) {
  return q.direction === "in"
    ? u.inbound
    : q.direction === "out"
      ? u.outbound
      : u.inbound + u.outbound;
}
export function exhausted(s: Store, e: Entity) {
  return (
    e.quota.limit !== null && counted(e.quota, usage(s, e)) >= e.quota.limit
  );
}
export function resetUsage(s: Store, e: Entity, manual: boolean) {
  const u = usage(s, e),
    now = Date.now();
  if (!manual && u.next > now) return;
  const start = manual ? now : previousBoundary(e.quota.reset, now, u.next);
  s.event(e.id, manual ? "traffic.manual-reset" : "traffic.scheduled-reset", {
    before: u,
    start,
    policy: e.quota.reset,
  });
  s.db
    .query("UPDATE usage SET inbound=0,outbound=0,start=?,next=? WHERE id=?")
    .run(start, manual ? u.next : nextReset(e.quota.reset, now), e.id);
}
function previousBoundary(p: Reset, now: number, first: number) {
  if (p.kind === "interval") {
    const period = p.days * DAY_MS;
    const anchor = Date.parse(p.anchor);
    const base = now >= anchor ? anchor : first;
    return base + Math.floor((now - base) / period) * period;
  }
  const hk = new Date(now + HK_OFFSET_MS);
  const year = hk.getUTCFullYear();
  const month = hk.getUTCMonth();
  const c0 = hkMonthlyBoundary(year, month, p.day, p.hour);
  return c0 <= now ? c0 : hkMonthlyBoundary(year, month - 1, p.day, p.hour);
}
export function refreshPeriods(s: Store): boolean {
  const checkNow = Date.now();
  const hasPending = s.db
    .query<{ id: string }, [number]>(
      `SELECT e.id FROM entities e LEFT JOIN usage u ON u.id=e.id
      WHERE e.deleted=0 AND e.kind IN ('host','user')
        AND (u.id IS NULL OR u.next<=?) LIMIT 1`,
    )
    .get(checkNow);
  // Current periods can be served while another process holds the write lock.
  if (!hasPending) return false;
  let changed = false;
  s.db
    .transaction(() => {
      const now = Date.now();
      const rows = s.db
        .query<{ id: string }, [number]>(
          `SELECT e.id FROM entities e LEFT JOIN usage u ON u.id=e.id
          WHERE e.deleted=0 AND e.kind IN ('host','user')
            AND (u.id IS NULL OR u.next<=?)`,
        )
        .all(now);
      for (const { id } of rows) {
        const e = s.get(id)!;
        if (usage(s, e).next <= Date.now()) {
          resetUsage(s, e, false);
          changed = true;
        }
      }
    })
    .immediate();
  return changed;
}
export function syncResetPolicy(
  s: Store,
  id: string,
  oldReset: Reset,
  newReset: Reset,
) {
  if (JSON.stringify(oldReset) !== JSON.stringify(newReset))
    s.db
      .query("UPDATE usage SET next=? WHERE id=?")
      .run(nextReset(newReset, Date.now()), id);
}
export function isStaleTime(
  last: number | undefined,
  created: number,
  now: number,
) {
  return now - (last || created) > 180000;
}
export function isUserStale(
  u: Entity,
  nodes: Entity[],
  hostsById: Map<string, Entity>,
  now: number,
) {
  return (
    !u.deleted &&
    !u.deleting &&
    u.enabled &&
    nodes.some((n) => {
      if (
        !u.nodeIds.includes(n.id) ||
        !n.enabled ||
        n.status !== "ready" ||
        n.deleting ||
        n.service === false ||
        !isStaleTime(n.trafficSeen, n.created, now)
      )
        return false;
      const h = hostsById.get(n.hostId);
      return !!h && !h.deleted && !h.deleting && h.enabled && !!h.fingerprint;
    })
  );
}
export function userAllowed(s: Store, user: Entity) {
  return (
    !user.deleted &&
    user.enabled &&
    (!user.expires || Date.parse(user.expires) > Date.now()) &&
    !exhausted(s, user)
  );
}
export function nodeAllowed(s: Store, node: Entity) {
  const host = s.get(node.hostId);
  return (
    !node.deleted &&
    node.status === "ready" &&
    node.enabled &&
    !node.deleting &&
    host &&
    !host.deleted &&
    host.enabled &&
    !host.deleting &&
    !exhausted(s, host)
  );
}
export function addObservation(
  s: Store,
  e: Entity,
  source: string,
  epoch: string,
  inbound: number,
  outbound: number,
  at = Date.now(),
) {
  if (![inbound, outbound].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw Error("Invalid traffic counter");
  const prev = s.db
    .query<
      { epoch: string; inbound: number; outbound: number; at: number },
      [string]
    >("SELECT * FROM counters WHERE source=?")
    .get(source);
  if (prev && at < prev.at) return { inbound: 0, outbound: 0 };
  let din = 0,
    dout = 0;
  const u = usage(s, e);
  if (
    prev &&
    prev.epoch === epoch &&
    inbound >= prev.inbound &&
    outbound >= prev.outbound
  ) {
    if (at < u.start || prev.at < u.start) {
      if (inbound !== prev.inbound || outbound !== prev.outbound) {
        s.event(e.id, "traffic.gap", {
          from: prev.at,
          to: at,
          reason: "Unsplit counters across accounting boundary",
          measuredInbound: inbound - prev.inbound,
          measuredOutbound: outbound - prev.outbound,
        });
        s.alert(
          e.id,
          "accounting-gap",
          "Traffic crossed a reset boundary without sufficient observations.",
        );
      }
    } else {
      din = inbound - prev.inbound;
      dout = outbound - prev.outbound;
    }
  } else if (prev) {
    s.event(e.id, "traffic.gap", {
      from: prev.at,
      to: at,
      reason: "Counter epoch changed or counters rolled back",
    });
    s.alert(
      e.id,
      "accounting-gap",
      "Traffic counters changed epoch; missing traffic was not estimated.",
    );
  } else if (source.startsWith("node:")) {
    const reset = s.db
      .query(
        "SELECT id FROM events WHERE entity=? AND type IN ('traffic.manual-reset','traffic.scheduled-reset') LIMIT 1",
      )
      .get(e.id);
    const match = /^node:([^:]+):user:(.+)$/.exec(source);
    const first = match
      ? s.db
          .query<{ at: number }, [string, string]>(
            "SELECT at FROM first_auth WHERE node=? AND user=?",
          )
          .get(match[1], e.id)
      : null;
    if (inbound === 0 && outbound === 0) {
      din = 0;
      dout = 0;
    } else if (!reset || (first && first.at >= u.start && at >= u.start)) {
      din = inbound;
      dout = outbound;
    } else {
      s.event(e.id, "traffic.gap", {
        to: at,
        reason: "First node observation after an accounting reset",
      });
      s.alert(
        e.id,
        "accounting-gap",
        "Initial node counters cannot be attributed reliably across a reset.",
      );
    }
  }
  s.db
    .query(
      "INSERT INTO counters VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET epoch=excluded.epoch,inbound=excluded.inbound,outbound=excluded.outbound,at=excluded.at",
    )
    .run(source, epoch, inbound, outbound, at);
  s.db
    .query("UPDATE usage SET inbound=inbound+?,outbound=outbound+? WHERE id=?")
    .run(din, dout, e.id);
  return { inbound: din, outbound: dout };
}
const SAMPLE_MERGE_SQL = `
  inbound=samples.inbound+excluded.inbound,
  outbound=samples.outbound+excluded.outbound,
  traffic_available=MAX(samples.traffic_available,excluded.traffic_available),
  cpu=CASE WHEN samples.cpu IS NULL THEN excluded.cpu WHEN excluded.cpu IS NULL THEN samples.cpu ELSE (samples.cpu*samples.metric_count+excluded.cpu*excluded.metric_count)/NULLIF(samples.metric_count+excluded.metric_count,0) END,
  memory=CASE WHEN samples.memory IS NULL THEN excluded.memory WHEN excluded.memory IS NULL THEN samples.memory ELSE (samples.memory*samples.metric_count+excluded.memory*excluded.metric_count)/NULLIF(samples.metric_count+excluded.metric_count,0) END,
  disk=CASE WHEN samples.disk IS NULL THEN excluded.disk WHEN excluded.disk IS NULL THEN samples.disk ELSE (samples.disk*samples.metric_count+excluded.disk*excluded.metric_count)/NULLIF(samples.metric_count+excluded.metric_count,0) END,
  reachable=CAST(samples.successes+excluded.successes AS REAL)/NULLIF(samples.observations+excluded.observations,0),
  observations=samples.observations+excluded.observations,
  successes=samples.successes+excluded.successes,
  metric_count=samples.metric_count+excluded.metric_count,
  cpu_max=CASE WHEN samples.cpu_max IS NULL THEN excluded.cpu_max WHEN excluded.cpu_max IS NULL THEN samples.cpu_max ELSE MAX(samples.cpu_max,excluded.cpu_max) END,
  memory_max=CASE WHEN samples.memory_max IS NULL THEN excluded.memory_max WHEN excluded.memory_max IS NULL THEN samples.memory_max ELSE MAX(samples.memory_max,excluded.memory_max) END,
  disk_max=CASE WHEN samples.disk_max IS NULL THEN excluded.disk_max WHEN excluded.disk_max IS NULL THEN samples.disk_max ELSE MAX(samples.disk_max,excluded.disk_max) END`;

export function sample(
  s: Store,
  entity: string,
  at: number,
  inbound: number,
  outbound: number,
  metrics: Record<string, number | null> = {},
  trafficAvailable = true,
) {
  const hasMetric =
    (metrics.cpu !== undefined && metrics.cpu !== null) ||
    (metrics.memory !== undefined && metrics.memory !== null) ||
    (metrics.disk !== undefined && metrics.disk !== null);
  s.db
    .query(
      `INSERT INTO samples(entity,at,inbound,outbound,cpu,memory,disk,reachable,cpu_max,memory_max,disk_max,observations,successes,metric_count,traffic_available) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(entity,at,resolution) DO UPDATE SET ${SAMPLE_MERGE_SQL}`,
    )
    .run(
      entity,
      Math.floor(at / 60000) * 60000,
      inbound,
      outbound,
      metrics.cpu ?? null,
      metrics.memory ?? null,
      metrics.disk ?? null,
      metrics.reachable ?? null,
      metrics.cpu ?? null,
      metrics.memory ?? null,
      metrics.disk ?? null,
      metrics.reachable === undefined || metrics.reachable === null ? 0 : 1,
      metrics.reachable === 1 ? 1 : 0,
      hasMetric ? 1 : 0,
      Number(trafficAvailable),
    );
}
export function retention(s: Store) {
  const now = Date.now();
  s.db
    .transaction(() => {
      for (const [from, to, bucket, age] of [
        ["minute", "hour", 3600000, 30 * 86400000],
        ["hour", "day", 86400000, 365 * 86400000],
      ] as const) {
        const cutoff = Math.floor((now - age) / bucket) * bucket;
        s.db
          .query(
            `INSERT INTO samples(entity,at,inbound,outbound,resolution,cpu,memory,disk,reachable,cpu_max,memory_max,disk_max,observations,successes,metric_count,traffic_available)
        SELECT entity,CAST(at/? AS INTEGER)*?,SUM(inbound),SUM(outbound),?,
          SUM(cpu*metric_count)/NULLIF(SUM(CASE WHEN cpu IS NOT NULL THEN metric_count ELSE 0 END),0),
          SUM(memory*metric_count)/NULLIF(SUM(CASE WHEN memory IS NOT NULL THEN metric_count ELSE 0 END),0),
          SUM(disk*metric_count)/NULLIF(SUM(CASE WHEN disk IS NOT NULL THEN metric_count ELSE 0 END),0),
          CAST(SUM(successes) AS REAL)/NULLIF(SUM(observations),0),
          MAX(cpu_max),MAX(memory_max),MAX(disk_max),SUM(observations),SUM(successes),SUM(metric_count),MAX(traffic_available)
        FROM samples WHERE resolution=? AND at<? GROUP BY entity,CAST(at/? AS INTEGER)
        ON CONFLICT(entity,at,resolution) DO UPDATE SET ${SAMPLE_MERGE_SQL}`,
          )
          .run(bucket, bucket, to, from, cutoff, bucket);
        s.db
          .query("DELETE FROM samples WHERE resolution=? AND at<?")
          .run(from, cutoff);
      }
      s.db.query("DELETE FROM task_logs WHERE at<?").run(now - 90 * 86400000);
      s.db
        .query("DELETE FROM alerts WHERE closed IS NOT NULL AND closed<?")
        .run(now - 90 * 86400000);
      s.db.query("DELETE FROM sessions WHERE expires<?").run(now);
      s.db.query("DELETE FROM portal_sessions WHERE expires<?").run(now);
      s.db.query("DELETE FROM portal_password_links WHERE expires<?").run(now);
      s.db.query("DELETE FROM login_limits WHERE reset<?").run(now);
    })
    .immediate();
}

export function nodeDelta(
  s: Store,
  nodeId: string,
  epoch: string,
  inbound: number,
  outbound: number,
  at: number,
) {
  if (![inbound, outbound].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw Error("Invalid node counters");
  const source = `node-total:${nodeId}`;
  const prev = s.db
    .query<
      { epoch: string; inbound: number; outbound: number; at: number },
      [string]
    >("SELECT * FROM counters WHERE source=?")
    .get(source);
  if (prev && at < prev.at) return { inbound: 0, outbound: 0 };
  const valid =
    prev &&
    prev.epoch === epoch &&
    inbound >= prev.inbound &&
    outbound >= prev.outbound;
  if (prev && !valid) {
    s.event(nodeId, "traffic.gap", {
      from: prev.at,
      to: at,
      reason: "Node counter epoch changed",
    });
    s.alert(
      nodeId,
      "accounting-gap",
      "Node counters changed epoch; unrecoverable traffic was not estimated.",
    );
  }
  s.db
    .query(
      "INSERT INTO counters VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET epoch=excluded.epoch,inbound=excluded.inbound,outbound=excluded.outbound,at=excluded.at",
    )
    .run(source, epoch, inbound, outbound, at);
  return {
    inbound: valid ? inbound - prev.inbound : prev ? 0 : inbound,
    outbound: valid ? outbound - prev.outbound : prev ? 0 : outbound,
  };
}
