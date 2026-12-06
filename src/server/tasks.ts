import { nodeProtocol } from "../shared/schemas";
import type { Store } from "./db";
import { HttpError } from "./errors";
export type Task = {
  id: string;
  host: string;
  kind: string;
  payload: string;
  state: string;
  step: number;
  cancel: number;
  owner: string;
  created: number;
};
export function enqueue(
  s: Store,
  host: string,
  kind: string,
  payload: unknown = {},
) {
  const id = crypto.randomUUID(),
    now = Date.now();
  const inserted = s.db
    .query(
      `INSERT INTO tasks(id,host,kind,payload,created,updated)
       SELECT $id,$host,$kind,$payload,$now,$now
       WHERE $kind NOT IN ('deploy','upgrade','reapply','detect') OR NOT EXISTS (
         SELECT 1 FROM tasks WHERE host=$host
           AND kind IN ('deploy','upgrade','reapply','detect')
           AND state IN ('queued','running')
           AND json_extract(payload,'$.nodeId')=json_extract($payload,'$.nodeId')
       )`,
    )
    .run({
      $id: id,
      $host: host,
      $kind: kind,
      $payload: JSON.stringify(payload),
      $now: now,
    });
  if (!inserted.changes)
    throw new HttpError(
      409,
      "An operation is already queued or running for this node",
    );
  s.event(host, "operation.queued", { task: id, kind });
  return id;
}
export function queueKick(
  s: Store,
  hostId: string,
  nodeId: string,
  userIds: string[],
) {
  if (!userIds.length) return;
  const payload = JSON.stringify({ nodeId, userIds });
  const pending = s.db
    .query(
      "SELECT id FROM tasks WHERE host=? AND kind='kick' AND state IN ('queued','running') AND payload=?",
    )
    .get(hostId, payload);
  if (!pending) enqueue(s, hostId, "kick", { nodeId, userIds });
}
export function queueXraySync(
  s: Store,
  hostId: string,
  nodeId: string,
  opts: { restart?: boolean; stop?: boolean } = {},
) {
  const payload = JSON.stringify({
    nodeId,
    restart: opts.restart === true,
    stop: opts.stop === true,
  });
  const pending = s.db
    .query(
      "SELECT id FROM tasks WHERE host=? AND kind='xray-sync' AND state='queued' AND payload=?",
    )
    .get(hostId, payload);
  if (!pending)
    enqueue(s, hostId, "xray-sync", {
      nodeId,
      restart: opts.restart === true,
      stop: opts.stop === true,
    });
}
export function syncVlessNodes(
  s: Store,
  onlyNodes?: string[],
  opts: { restart?: boolean; stop?: boolean } = {},
) {
  for (const n of s
    .list("node")
    .filter(
      (n) =>
        n.status === "ready" &&
        !n.deleting &&
        nodeProtocol(n) === "vless-reality" &&
        (!onlyNodes || onlyNodes.includes(n.id)),
    ))
    queueXraySync(s, n.hostId, n.id, opts);
}
export function kickUser(s: Store, userId: string, onlyNodes?: string[]) {
  for (const n of s
    .list("node")
    .filter(
      (n) =>
        n.status === "ready" &&
        !n.deleting &&
        (!onlyNodes || onlyNodes.includes(n.id)),
    )) {
    if (nodeProtocol(n) === "vless-reality") {
      queueXraySync(s, n.hostId, n.id);
    } else {
      queueKick(s, n.hostId, n.id, [userId]);
    }
  }
}
export function claim(s: Store, monitor: boolean, owner: string): Task | null {
  const checkNow = Date.now();
  const hasWork = s.db
    .query<{ id: string }, [number, number]>(
      monitor
        ? "SELECT id FROM tasks WHERE (state='queued' AND kind IN ('kick','xray-sync') AND (lease IS NULL OR lease<=?) AND cancel=0) OR (state='running' AND lease<?) LIMIT 1"
        : "SELECT id FROM tasks WHERE (state='queued' AND kind NOT IN ('kick','xray-sync') AND (lease IS NULL OR lease<=?) AND cancel=0) OR (state='running' AND lease<?) LIMIT 1",
    )
    .get(checkNow, checkNow);
  if (!hasWork) return null;
  return s.db
    .transaction(() => {
      const now = Date.now();
      s.db
        .query(
          "UPDATE tasks SET state='queued',owner=NULL WHERE state='running' AND lease<?",
        )
        .run(now);
      const filter = monitor
        ? "t.kind IN ('kick','xray-sync') AND NOT EXISTS (SELECT 1 FROM tasks busy WHERE busy.host=t.host AND busy.state='running' AND busy.kind IN ('kick','xray-sync'))"
        : "t.kind NOT IN ('kick','xray-sync') AND NOT EXISTS (SELECT 1 FROM tasks busy WHERE busy.host=t.host AND busy.state='running' AND busy.kind NOT IN ('kick','xray-sync'))";
      const t = s.db
        .query<Task, [number]>(
          `SELECT t.* FROM tasks t WHERE t.state='queued' AND (t.lease IS NULL OR t.lease<=?) AND ${filter} AND t.cancel=0 ORDER BY t.updated,t.created LIMIT 1`,
        )
        .get(now);
      if (!t) return null;
      s.db
        .query(
          "UPDATE tasks SET state='running',owner=?,lease=?,updated=? WHERE id=?",
        )
        .run(owner, now + 90000, now, t.id);
      return { ...t, owner };
    })
    .immediate();
}
export function finish(
  s: Store,
  task: Task,
  state: string,
  error: string | null = null,
) {
  s.db
    .query(
      "UPDATE tasks SET state=?,error=?,lease=NULL,updated=? WHERE id=? AND owner=?",
    )
    .run(state, error, Date.now(), task.id, task.owner);
  s.event(task.host, "operation." + state, { task: task.id, kind: task.kind });
}
export function beat(s: Store, name: string) {
  s.db
    .query(
      "INSERT INTO heartbeats VALUES(?,?) ON CONFLICT(name) DO UPDATE SET at=excluded.at",
    )
    .run(name, Date.now());
}
