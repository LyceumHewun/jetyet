import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "./config";
import { digest, vault } from "./crypto";

export const DATABASE_BUSY_TIMEOUT_MS = 10_000;

export function storage(config: Config) {
  mkdirSync(dirname(config.database), { recursive: true });
  const db = new Database(config.database, { create: true, strict: true });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${DATABASE_BUSY_TIMEOUT_MS};
    CREATE TABLE IF NOT EXISTS entities (id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '{}', deleted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS entities_kind ON entities(kind,deleted);
    CREATE UNIQUE INDEX IF NOT EXISTS one_node_per_host_protocol ON entities(json_extract(data,'$.hostId'), COALESCE(json_extract(data,'$.protocol'), 'hysteria2')) WHERE kind='node' AND deleted=0;
    CREATE UNIQUE INDEX IF NOT EXISTS subscription_usernames ON entities(json_extract(data,'$.username')) WHERE kind='user' AND deleted=0;
    CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY REFERENCES entities(id), inbound INTEGER NOT NULL DEFAULT 0, outbound INTEGER NOT NULL DEFAULT 0, start INTEGER NOT NULL, next INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS counters (source TEXT PRIMARY KEY, epoch TEXT NOT NULL, inbound INTEGER NOT NULL, outbound INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS samples (id INTEGER PRIMARY KEY, entity TEXT NOT NULL, at INTEGER NOT NULL, inbound INTEGER NOT NULL, outbound INTEGER NOT NULL, resolution TEXT NOT NULL DEFAULT 'minute', cpu REAL, memory REAL, disk REAL, reachable REAL, cpu_max REAL, memory_max REAL, disk_max REAL, observations INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, metric_count INTEGER NOT NULL DEFAULT 0, traffic_available INTEGER NOT NULL DEFAULT 1, UNIQUE(entity,at,resolution));
    CREATE INDEX IF NOT EXISTS samples_lookup ON samples(entity,resolution,at);
    CREATE INDEX IF NOT EXISTS samples_resolution_at ON samples(resolution,at);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, entity TEXT, type TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS events_at ON events(at DESC);
    CREATE INDEX IF NOT EXISTS events_entity_at ON events(entity,at);
    CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, entity TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, closed INTEGER, seen INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS alerts_active ON alerts(entity,code,closed);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, host TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', step INTEGER NOT NULL DEFAULT 0, error TEXT, cancel INTEGER NOT NULL DEFAULT 0, lease INTEGER, owner TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(state,kind,created);
    CREATE TABLE IF NOT EXISTS task_logs (id INTEGER PRIMARY KEY, task TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS heartbeats (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, version TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS portal_sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES entities(id), expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS portal_sessions_user ON portal_sessions(user);
    CREATE TABLE IF NOT EXISTS portal_passwords (user TEXT PRIMARY KEY REFERENCES entities(id), hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS portal_password_links (user TEXT PRIMARY KEY REFERENCES entities(id), hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS deployment_links (hash TEXT PRIMARY KEY, node TEXT NOT NULL REFERENCES entities(id), request TEXT NOT NULL, revision TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS login_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, reset INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS first_auth (node TEXT NOT NULL, user TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(node,user));
    CREATE TABLE IF NOT EXISTS token_index (hash TEXT PRIMARY KEY, entity TEXT NOT NULL, kind TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS token_index_entity ON token_index(entity);
  `);
  const crypt = vault(config.masterKey);
  db.exec(
    "CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  db.query("INSERT OR IGNORE INTO metadata VALUES(?,?)").run(
    "vault-check",
    crypt.seal("jetyet-vault"),
  );
  const check = db
    .query<{ value: string }, []>(
      "SELECT value FROM metadata WHERE key='vault-check'",
    )
    .get();
  if (!check || crypt.open(check.value) !== "jetyet-vault")
    throw Error("Invalid encryption master key");
  db.transaction(() => {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(samples)")
      .all();
    if (!columns.some(({ name }) => name === "traffic_available")) {
      db.exec(
        "ALTER TABLE samples ADD COLUMN traffic_available INTEGER NOT NULL DEFAULT 1",
      );
    }
    const oldIdx = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='one_node_per_host'",
      )
      .get();
    if (oldIdx) {
      db.exec("DROP INDEX IF EXISTS one_node_per_host");
    }
  }).immediate();

  const delTokenIndexStmt = db.query("DELETE FROM token_index WHERE entity=?");
  const insTokenIndexStmt = db.query(
    "INSERT OR REPLACE INTO token_index VALUES(?,?,?)",
  );
  function syncTokenIndex(id: string, secret: Record<string, string>) {
    delTokenIndexStmt.run(id);
    if (secret.vpnToken)
      insTokenIndexStmt.run(digest(secret.vpnToken), id, "vpn");
    if (secret.subscriptionToken)
      insTokenIndexStmt.run(digest(secret.subscriptionToken), id, "sub");
  }
  for (const row of db
    .query<{ id: string; secret: string }, []>(
      "SELECT id, secret FROM entities WHERE kind='user' AND deleted=0 AND NOT EXISTS (SELECT 1 FROM token_index WHERE entity=entities.id)",
    )
    .all()) {
    syncTokenIndex(row.id, JSON.parse(crypt.open(row.secret)));
  }
  type Row = {
    id: string;
    kind: string;
    data: string;
    secret: string;
    deleted: number;
    created: number;
  };
  function decode(r: Row | null): Entity | null {
    return r
      ? {
          id: r.id,
          kind: r.kind,
          ...JSON.parse(r.data),
          deleted: !!r.deleted,
          created: r.created,
        }
      : null;
  }
  const getStmt = db.query<Row, [string]>("SELECT * FROM entities WHERE id=?");
  const listStmt = db.query<Row, [string, number]>(
    "SELECT * FROM entities WHERE kind=? AND deleted=? ORDER BY created",
  );
  const userByUsernameStmt = db.query<Row, [string]>(
    "SELECT * FROM entities WHERE kind='user' AND deleted=0 AND json_extract(data,'$.username')=?",
  );
  const updateDataStmt = db.query<Row, [string, string]>(
    "UPDATE entities SET data=? WHERE id=? RETURNING *",
  );
  const upsertStmt = db.query<Row, [string, string, string, string, number]>(
    "INSERT INTO entities(id,kind,data,secret,created) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,secret=excluded.secret RETURNING *",
  );
  const secretsStmt = db.query<{ secret: string }, [string]>(
    "SELECT secret FROM entities WHERE id=?",
  );
  const eventStmt = db.query("INSERT INTO events VALUES(?,?,?,?,?)");
  const findAlertStmt = db.query<{ id: string }, [string, string]>(
    "SELECT id FROM alerts WHERE entity=? AND code=? AND closed IS NULL",
  );
  const updateAlertStmt = db.query(
    "UPDATE alerts SET last=?,message=? WHERE id=?",
  );
  const insertAlertStmt = db.query(
    "INSERT INTO alerts(id,entity,code,message,first,last) VALUES(?,?,?,?,?,?)",
  );
  const resolveAlertStmt = db.query(
    "UPDATE alerts SET closed=? WHERE entity=? AND code=? AND closed IS NULL",
  );
  const secretCache = new Map<string, Record<string, string>>();

  const get = (id: string) => decode(getStmt.get(id));
  const list = (kind: string, deleted = false) =>
    listStmt.all(kind, Number(deleted)).map((r) => decode(r)!);
  const userByUsername = (username: string) =>
    decode(userByUsernameStmt.get(username));
  function put(
    kind: string,
    data: Record<string, any>,
    secret?: Record<string, string>,
    id: string = crypto.randomUUID(),
  ) {
    const json = JSON.stringify(data);
    let row: Row | null = null;
    if (secret === undefined) {
      row = updateDataStmt.get(json, id);
    }
    if (!row) {
      row = upsertStmt.get(
        id,
        kind,
        json,
        crypt.seal(JSON.stringify(secret || {})),
        Date.now(),
      );
      if (secret !== undefined && kind === "user") syncTokenIndex(id, secret);
    }
    return decode(row)!;
  }
  const secrets = (id: string): Record<string, string> => {
    const r = secretsStmt.get(id);
    if (!r) throw Error("Entity not found");
    let parsed = secretCache.get(r.secret);
    if (!parsed) {
      parsed = JSON.parse(crypt.open(r.secret)) as Record<string, string>;
      if (secretCache.size >= 512) {
        const firstKey = secretCache.keys().next().value;
        if (firstKey !== undefined) secretCache.delete(firstKey);
      }
      secretCache.set(r.secret, parsed);
    }
    return { ...parsed };
  };
  function event(entity: string | null, type: string, data: unknown) {
    eventStmt.run(
      crypto.randomUUID(),
      entity,
      type,
      JSON.stringify(data),
      Date.now(),
    );
  }
  function alert(entity: string, code: string, message: string) {
    const now = Date.now();
    const r = findAlertStmt.get(entity, code);
    if (r) updateAlertStmt.run(now, message, r.id);
    else insertAlertStmt.run(crypto.randomUUID(), entity, code, message, now, now);
  }
  function resolveAlert(entity: string, code: string) {
    if (!findAlertStmt.get(entity, code)) return;
    resolveAlertStmt.run(Date.now(), entity, code);
  }
  return {
    db,
    config,
    get,
    list,
    userByUsername,
    put,
    secrets,
    event,
    alert,
    resolveAlert,
    crypt,
  };
}
export type Entity = {
  id: string;
  kind: string;
  deleted: boolean;
  created: number;
  [key: string]: any;
};
export type Store = ReturnType<typeof storage>;
export function strip(e: Entity) {
  const { id, kind, created, deleted, ...rest } = e;
  return rest;
}
