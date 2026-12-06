import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import {
  addObservation,
  counted,
  isStaleTime,
  isUserStale,
  nodeAllowed,
  nodeDelta,
  refreshPeriods,
  retention,
  sample,
  usage,
  type Usage,
} from "../server/accounting";
import { loadWorkerConfig } from "../server/config";
import { digest } from "../server/crypto";
import { storage, strip, type Entity, type Store } from "../server/db";
import {
  echKeysParserPy,
  nodeVerifiedRevision,
  serverConfig,
} from "../server/deployment";
import { execute, SshPool, statsApi, statsBatch, withHost } from "../server/ssh";
import { nodeProtocol } from "../shared/schemas";
import {
  beat,
  claim,
  finish,
  queueKick,
  queueXraySync,
  type Task,
} from "../server/tasks";
import {
  XRAY_INBOUND_TAG,
  XRAY_SERVICE,
  eligibleVlessClients,
  syncXrayUsers,
  vlessUsersHash,
  xrayBaseConfigHash,
  xrayStatsBatch,
} from "../server/xray";
import { probeNode } from "./probe";

const hostScript = `set -euo pipefail
python3 - <<'PY'
import base64,fcntl,json,struct,subprocess,time,os,hashlib,re
${echKeysParserPy}
def read(p):
 with open(p) as f:return f.read().strip()
all_ifaces=set()
try:
 for line in read('/proc/net/route').splitlines()[1:]:
  cols=line.split()
  if len(cols)>=4 and cols[1]=='00000000' and (int(cols[3],16)&1): all_ifaces.add(cols[0])
except Exception: pass
try:
 for line in read('/proc/net/ipv6_route').splitlines():
  cols=line.split()
  if len(cols)>=10 and cols[0]=='0'*32 and cols[1]=='00' and (int(cols[8],16)&1): all_ifaces.add(cols[9])
except Exception: pass
if not all_ifaces:
 routes=[]
 for family in ['-4','-6']:
  r=subprocess.run(['ip','-j',family,'route','show','default'],capture_output=True,text=True)
  if r.returncode==0: routes+=json.loads(r.stdout)
 all_ifaces=set(r['dev'] for r in routes if 'dev' in r)
if not all_ifaces: raise Exception('No default-route interface found')
excluded=('tun','tap','wg','sit','ip6tnl','gif','docker','veth','br-','tailscale')
filtered={n for n in all_ifaces if not (n=='lo' or any(n.startswith(p) for p in excluded))}
interfaces=filtered if filtered else all_ifaces
rx=tx=0
for name in sorted(interfaces):
 rx+=int(read('/sys/class/net/'+name+'/statistics/rx_bytes'));tx+=int(read('/sys/class/net/'+name+'/statistics/tx_bytes'))
cpu=list(map(int,read('/proc/stat').splitlines()[0].split()[1:9]))
mem={line.split(':')[0]:int(line.split()[1]) for line in read('/proc/meminfo').splitlines()}
disk=os.statvfs('/')
out={'inbound':rx,'outbound':tx,'ifaceEpoch':','.join(sorted(interfaces)),'boot':read('/proc/sys/kernel/random/boot_id'),'uptime':float(read('/proc/uptime').split()[0]),'cpuTotal':sum(cpu),'cpuIdle':cpu[3]+cpu[4],'memory':100*(1-mem.get('MemAvailable',mem['MemFree'])/mem['MemTotal']),'disk':100*(1-disk.f_bavail/disk.f_blocks)}
out['operationLockBusy']=False
lock_fd=None
try:
 lock_fd=os.open('/run/jetyet-operation.lock',os.O_CREAT|os.O_RDWR,0o600)
 fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 sv=subprocess.run(['systemctl','show','--property=ActiveState','--property=InvocationID','jetyet-hysteria.service'],capture_output=True,text=True).stdout.splitlines()
 props=dict(line.split('=',1) for line in sv if '=' in line)
 inv_id=props.get('InvocationID','').strip()
 out['service']=props.get('ActiveState','').strip()=='active'
 if os.path.exists('/etc/jetyet/manifest.json'):
  out['manifest']=json.loads(read('/etc/jetyet/manifest.json'))
  if os.path.exists('/etc/jetyet/config.yaml'):
   out['configHash']=hashlib.sha256(open('/etc/jetyet/config.yaml','rb').read()).hexdigest()
   out['config']=read('/etc/jetyet/config.yaml')
  else:
   out['configHash']=None
   out['config']=''
  if os.path.exists('/etc/jetyet/server.crt'):
   m=re.search(r'-----BEGIN CERTIFICATE-----\\s*([A-Za-z0-9+/=\\s]+?)\\s*-----END CERTIFICATE-----',read('/etc/jetyet/server.crt'))
   if m:
    try: out['certSha256']=hashlib.sha256(base64.b64decode(m.group(1))).hexdigest()
    except Exception: pass
  if os.path.exists('/etc/jetyet/ech.pem'):
   parsed=parse_ech_keys_file('/etc/jetyet/ech.pem')
   if parsed: out['echConfig']=parsed['echConfig']
  out['serviceEpoch']=inv_id
 xsv=subprocess.run(['systemctl','show','--property=ActiveState','--property=InvocationID','${XRAY_SERVICE}'],capture_output=True,text=True).stdout.splitlines()
 xprops=dict(line.split('=',1) for line in xsv if '=' in line)
 xout={'service':xprops.get('ActiveState','').strip()=='active','serviceEpoch':xprops.get('InvocationID','').strip()}
 if os.path.exists('/etc/jetyet/xray/manifest.json'):
  xout['manifest']=json.loads(read('/etc/jetyet/xray/manifest.json'))
  if os.path.exists('/etc/jetyet/xray/config.json'):
   xraw=read('/etc/jetyet/xray/config.json')
   xout['config']=xraw
   try:
    import copy
    xcfg=json.loads(xraw)
    xbase=copy.deepcopy(xcfg)
    xclients=[]
    for ib in xbase.get('inbounds',[]):
     if ib.get('tag')=='${XRAY_INBOUND_TAG}':
      xclients=ib.get('settings',{}).get('clients',[])
      ib.setdefault('settings',{})['clients']=[]
    xout['baseConfigHash']=hashlib.sha256(json.dumps(xbase,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()
    xsorted=sorted([{'id':c.get('id',''),'flow':c.get('flow',''),'email':c.get('email','')} for c in xclients],key=lambda x:x['email'])
    xout['usersHash']=hashlib.sha256(json.dumps(xsorted,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()
   except Exception:
    xout['baseConfigHash']=None
    xout['usersHash']=None
  else:
   xout['baseConfigHash']=None
   xout['usersHash']=None
   xout['config']=''
 out['xray']=xout
except BlockingIOError:
 out['operationLockBusy']=True
finally:
 if lock_fd is not None:
  try: fcntl.flock(lock_fd,fcntl.LOCK_UN)
  except Exception: pass
  os.close(lock_fd)
print(json.dumps(out))
PY
`;

export async function collectHost(
  s: Store,
  h: Entity,
  runner?: (script: string) => Promise<string>,
  sshPool?: SshPool,
) {
  const at = Date.now(),
    hostNodes = s
      .list("node")
      .filter((n) => n.hostId === h.id && !n.deleting && n.status !== "draft");
  try {
    const initialRevisions = new Map(
      hostNodes.map((n) => [n.id, nodeVerifiedRevision(s, n, h)]),
    );
    const activeOpBefore = !!s.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM tasks WHERE host=? AND kind NOT IN ('kick','xray-sync') AND state='running' LIMIT 1",
      )
      .get(h.id);
    const runCollection = async (
      sshClient?: Parameters<Parameters<typeof withHost>[2]>[0],
    ) => {
      const data = runner
        ? JSON.parse(await runner(hostScript))
        : JSON.parse(await execute(sshClient!, hostScript, h.username !== "root", 30000));
      const totalDelta = data.cpuTotal - (h.cpuTotal ?? data.cpuTotal),
        idleDelta = data.cpuIdle - (h.cpuIdle ?? data.cpuIdle);
      const cpu =
        totalDelta > 0
          ? Math.max(0, Math.min(100, 100 * (1 - idleDelta / totalDelta)))
          : 0;
      const hostEpoch = data.ifaceEpoch
        ? `${data.boot}:${data.ifaceEpoch}`
        : data.boot;
      s.db
        .transaction(() => {
          const delta = addObservation(
            s,
            h,
            `host:${h.id}`,
            hostEpoch,
            data.inbound,
            data.outbound,
            at,
          );
          sample(s, h.id, at, delta.inbound, delta.outbound, {
            cpu,
            memory: data.memory,
            disk: data.disk,
            reachable: 1,
          });
          const current = s.get(h.id)!;
          s.put(
            "host",
            {
              ...strip(current),
              lastSeen: at,
              reachable: true,
              uptime: data.uptime,
              cpu,
              memory: data.memory,
              disk: data.disk,
              cpuTotal: data.cpuTotal,
              cpuIdle: data.cpuIdle,
            },
            undefined,
            h.id,
          );
        })
        .immediate();
      s.resolveAlert(h.id, "unreachable");
      s.resolveAlert(h.id, "stale");
      if (hostNodes.length > 0 && data.operationLockBusy !== true) {
        const latestHost = s.get(h.id);
        const activeOpAfter = !!s.db
          .query<{ id: string }, [string]>(
            "SELECT id FROM tasks WHERE host=? AND kind NOT IN ('kick','xray-sync') AND state='running' LIMIT 1",
          )
          .get(h.id);
        for (const n of hostNodes) {
          const current = s.get(n.id);
          if (!current || current.deleted || current.deleting) continue;
          const revisionChanged =
            !latestHost ||
            latestHost.deleted ||
            nodeVerifiedRevision(s, current, latestHost) !==
              initialRevisions.get(n.id);
          if (nodeProtocol(current) === "vless-reality") {
            const xdata = data.xray ?? {};
            const xservice = xdata.service === true;
            if (!activeOpBefore && !activeOpAfter && !revisionChanged) {
              const incompleteInstall = xdata.manifest?.phase !== "ready";
              const target =
                typeof current.realityTarget === "string"
                  ? current.realityTarget
                  : "";
              const expectedHash = target
                ? xrayBaseConfigHash(s, current, target)
                : "";
              const drift =
                incompleteInstall ||
                !expectedHash ||
                xdata.baseConfigHash !== expectedHash ||
                xdata.manifest?.nodeId !== current.id ||
                xdata.manifest?.port !== current.port ||
                xdata.manifest?.realityTarget !== target;
              if (drift)
                s.alert(
                  current.id,
                  "drift",
                  incompleteInstall
                    ? "Remote deployment is incomplete and differs from the platform configuration."
                    : "Remote configuration differs from the platform configuration.",
                );
              else s.resolveAlert(current.id, "drift");
              const prevSecrets = s.secrets(current.id);
              const nextObserved =
                typeof xdata.config === "string" ? xdata.config : "";
              s.put(
                "node",
                {
                  ...strip(current),
                  service: xservice,
                  drift,
                  lastSeen: at,
                  ...(xservice ? {} : { online: {} }),
                },
                nextObserved !== (prevSecrets.observedConfig ?? "")
                  ? { ...prevSecrets, observedConfig: nextObserved }
                  : undefined,
                current.id,
              );
              const desiredClients = eligibleVlessClients(s, current);
              const desiredUsersHash = vlessUsersHash(desiredClients);
              if (
                !drift &&
                typeof xdata.usersHash === "string" &&
                xdata.usersHash !== desiredUsersHash
              ) {
                queueXraySync(s, h.id, current.id);
              }
            } else {
              s.put(
                "node",
                {
                  ...strip(current),
                  service: xservice,
                  lastSeen: at,
                  ...(xservice ? {} : { online: {} }),
                },
                undefined,
                current.id,
              );
            }
            if (
              xservice &&
              typeof xdata.serviceEpoch === "string" &&
              xdata.serviceEpoch.length > 0
            ) {
              try {
                const { traffic, online } = await xrayStatsBatch(
                  s,
                  current,
                  sshClient,
                );
                s.db
                  .transaction(() => {
                    const totals = Object.values(traffic).reduce(
                      (v, c) => ({
                        inbound: v.inbound + c.tx,
                        outbound: v.outbound + c.rx,
                      }),
                      { inbound: 0, outbound: 0 },
                    );
                    const total = nodeDelta(
                      s,
                      current.id,
                      data.boot + ":" + xdata.serviceEpoch,
                      totals.inbound,
                      totals.outbound,
                      at,
                    );
                    for (const [id, counter] of Object.entries(traffic)) {
                      const user = s.get(id);
                      if (!user || user.kind !== "user") continue;
                      const delta = addObservation(
                        s,
                        user,
                        `node:${current.id}:user:${id}`,
                        data.boot + ":" + xdata.serviceEpoch,
                        counter.tx,
                        counter.rx,
                        at,
                      );
                      sample(s, id, at, delta.inbound, delta.outbound);
                    }
                    sample(s, current.id, at, total.inbound, total.outbound);
                    const latestNode = s.get(current.id)!;
                    s.put(
                      "node",
                      { ...strip(latestNode), online, trafficSeen: at },
                      undefined,
                      current.id,
                    );
                  })
                  .immediate();
                s.resolveAlert(current.id, "stats");
                const now = Date.now();
                const nodes = s.list("node");
                const hostsById = new Map(
                  s.list("host").map((host) => [host.id, host]),
                );
                for (const u of s.list("user")) {
                  if (
                    u.nodeIds.includes(current.id) &&
                    !isUserStale(u, nodes, hostsById, now)
                  )
                    s.resolveAlert(u.id, "stale");
                }
              } catch {
                s.alert(
                  current.id,
                  "stats",
                  "Xray Stats API collection failed; host SSH remains reachable.",
                );
              }
            }
            if (!xservice && h.enabled && current.enabled)
              s.alert(current.id, "service", "Xray service is not running.");
            else s.resolveAlert(current.id, "service");
            continue;
          }
          if (!activeOpBefore && !activeOpAfter && !revisionChanged) {
            const incompleteInstall = data.manifest?.phase !== "ready";
            const pinnedDrift =
              current.tlsSecurity === "pinned" &&
              (data.manifest?.tlsSecurity !== "pinned" ||
                data.manifest?.sni !== current.sni ||
                (current.certSha256 && data.certSha256 !== current.certSha256));
            const echDrift =
              current.ech === true &&
              (data.manifest?.ech !== true ||
                data.manifest?.echPublicName !== current.echPublicName ||
                (current.echConfig && data.echConfig !== current.echConfig));
            const drift =
              incompleteInstall ||
              data.configHash !== digest(serverConfig(s, current)) ||
              data.manifest?.nodeId !== current.id ||
              data.manifest?.hopping !== current.hopping ||
              data.manifest?.port !== current.port ||
              pinnedDrift ||
              echDrift;
            if (drift)
              s.alert(
                current.id,
                "drift",
                incompleteInstall
                  ? "Remote deployment is incomplete and differs from the platform configuration."
                  : "Remote configuration differs from the platform configuration.",
              );
            else s.resolveAlert(current.id, "drift");
            const prevSecrets = s.secrets(current.id);
            const nextObserved =
              typeof data.config === "string" ? data.config : "";
            s.put(
              "node",
              {
                ...strip(current),
                service: data.service,
                drift,
                lastSeen: at,
                ...(data.service ? {} : { online: {} }),
              },
              nextObserved !== (prevSecrets.observedConfig ?? "")
                ? { ...prevSecrets, observedConfig: nextObserved }
                : undefined,
              current.id,
            );
          } else {
            s.put(
              "node",
              {
                ...strip(current),
                service: data.service,
                lastSeen: at,
                ...(data.service ? {} : { online: {} }),
              },
              undefined,
              current.id,
            );
          }
          if (
            data.service &&
            typeof data.serviceEpoch === "string" &&
            data.serviceEpoch.length > 0
          ) {
            try {
              // /traffic tx is client upload (server inbound); rx is client download (server outbound).
              const { traffic, online } = await statsBatch(
                s,
                current,
                sshClient,
              );
              s.db
                .transaction(() => {
                  const totals = Object.values(traffic).reduce(
                    (v, c) => ({
                      inbound: v.inbound + c.tx,
                      outbound: v.outbound + c.rx,
                    }),
                    { inbound: 0, outbound: 0 },
                  );
                  const total = nodeDelta(
                    s,
                    current.id,
                    data.boot + ":" + data.serviceEpoch,
                    totals.inbound,
                    totals.outbound,
                    at,
                  );
                  for (const [id, counter] of Object.entries(traffic)) {
                    const user = s.get(id);
                    if (!user || user.kind !== "user") continue;
                    const delta = addObservation(
                      s,
                      user,
                      `node:${current.id}:user:${id}`,
                      data.boot + ":" + data.serviceEpoch,
                      counter.tx,
                      counter.rx,
                      at,
                    );
                    sample(s, id, at, delta.inbound, delta.outbound);
                  }
                  sample(s, current.id, at, total.inbound, total.outbound);
                  const latestNode = s.get(current.id)!;
                  s.put(
                    "node",
                    { ...strip(latestNode), online, trafficSeen: at },
                    undefined,
                    current.id,
                  );
                })
                .immediate();
              s.resolveAlert(current.id, "stats");
              const now = Date.now();
              const nodes = s.list("node");
              const hostsById = new Map(
                s.list("host").map((host) => [host.id, host]),
              );
              for (const u of s.list("user")) {
                if (
                  u.nodeIds.includes(current.id) &&
                  !isUserStale(u, nodes, hostsById, now)
                )
                  s.resolveAlert(u.id, "stale");
              }
            } catch {
              s.alert(
                current.id,
                "stats",
                "Traffic Stats API collection failed; host SSH remains reachable.",
              );
            }
          }
          if (!data.service && h.enabled && current.enabled)
            s.alert(current.id, "service", "Hysteria 2 service is not running.");
          else s.resolveAlert(current.id, "service");
        }
      }
    };
    if (runner) await runCollection();
    else if (sshPool) await sshPool.withHost(s, h, runCollection);
    else await withHost(s, h, runCollection);
  } catch (error) {
    s.db
      .transaction(() => {
        sample(s, h.id, at, 0, 0, { reachable: 0 });
        const current = s.get(h.id);
        if (current && !current.deleted)
          s.put(
            "host",
            { ...strip(current), reachable: false },
            undefined,
            h.id,
          );
      })
      .immediate();
    s.alert(
      h.id,
      "unreachable",
      "SSH collection failed. Check reachability, host key, credentials and privileges.",
    );
  }
}
async function urgent(s: Store, owner: string) {
  for (let round = 0; round < 20; round++) {
    const batch: Task[] = [];
    for (let i = 0; i < 5; i++) {
      const task = claim(s, true, owner);
      if (!task) break;
      batch.push(task);
    }
    if (!batch.length) return;
    let progressed = false;
    await pool(batch, 5, async (task) => {
      const p = JSON.parse(task.payload),
        n = s.get(p.nodeId);
      const timer = setInterval(
        () =>
          s.db
            .query("UPDATE tasks SET lease=? WHERE id=? AND owner=?")
            .run(Date.now() + 90000, task.id, owner),
        20000,
      );
      try {
        if (task.kind === "xray-sync") {
          if (
            n &&
            !n.deleted &&
            !n.deleting &&
            n.status === "ready" &&
            nodeProtocol(n) === "vless-reality"
          ) {
            const host = s.get(n.hostId);
            const serviceEnabled = Boolean(
              host && !host.deleted && !host.deleting && host.enabled && n.enabled,
            );
            const effectiveStop = p.stop === true || !serviceEnabled;
            const effectiveRestart = !effectiveStop && p.restart === true;
            await syncXrayUsers(s, n, {
              restart: effectiveRestart,
              stop: effectiveStop,
            });
            const latest = s.get(n.id);
            if (latest && !latest.deleted) {
              const activeClients = effectiveStop
                ? []
                : eligibleVlessClients(s, latest);
              s.put(
                "node",
                {
                  ...strip(latest),
                  xrayUsersActive: activeClients.length > 0,
                  ...(effectiveRestart || effectiveStop ? { online: {} } : {}),
                },
                undefined,
                n.id,
              );
            }
          }
          finish(s, task, "succeeded");
          progressed = true;
        } else {
          if (
            n &&
            !n.deleted &&
            !n.deleting &&
            n.status === "ready" &&
            n.service !== false
          ) {
            await statsApi(s, n, "/kick", p.userIds);
          }
          finish(s, task, "succeeded");
          progressed = true;
          if (n && !n.deleted) {
            const current = s.get(n.id)!;
            const online = { ...current.online };
            for (const id of p.userIds) delete online[id];
            s.put("node", { ...strip(current), online }, undefined, n.id);
          }
        }
        if (
          !s.db
            .query(
              "SELECT id FROM tasks WHERE host=? AND kind IN ('kick','xray-sync') AND state IN ('queued','running')",
            )
            .get(task.host)
        )
          s.resolveAlert(task.host, "kick-pending");
      } catch {
        s.db
          .query(
            "UPDATE tasks SET state='queued',owner=NULL,lease=?,error=?,updated=? WHERE id=? AND owner=?",
          )
          .run(
            Date.now() + 15000,
            "SSH disconnection pending",
            Date.now(),
            task.id,
            owner,
          );
        s.alert(
          task.host,
          "kick-pending",
          "Connection revocation is waiting for remote access.",
        );
      } finally {
        clearInterval(timer);
      }
    });
    if (!progressed) return;
  }
}
function enforce(s: Store) {
  const now = Date.now();
  const hostsById = new Map(s.list("host").map((h) => [h.id, h]));
  const nodes = s.list("node");
  const openAlerts = new Set(
    s.db
      .query<{ entity: string; code: string }, []>(
        "SELECT entity, code FROM alerts WHERE closed IS NULL",
      )
      .all()
      .map((r) => `${r.entity}:${r.code}`),
  );
  const resolveIfOpen = (entity: string, code: string) => {
    if (openAlerts.has(`${entity}:${code}`)) s.resolveAlert(entity, code);
  };
  const usageById = new Map<string, Usage>(
    s.db
      .query<Usage, []>("SELECT * FROM usage")
      .all()
      .map((row) => [row.id, row]),
  );
  const isExhausted = (e: Entity) =>
    e.quota.limit !== null &&
    counted(e.quota, usageById.get(e.id) ?? usage(s, e)) >= e.quota.limit;
  for (const u of s.list("user")) {
    const uExhausted = isExhausted(u);
    if (uExhausted)
      s.alert(u.id, "quota", "User traffic allowance exhausted.");
    else resolveIfOpen(u.id, "quota");
    const allowed =
      !u.deleted &&
      u.enabled &&
      (!u.expires || Date.parse(u.expires) > now) &&
      !uExhausted;
    if (!allowed) {
      for (const n of nodes) {
        if (nodeProtocol(n) === "vless-reality") {
          if (n.status === "ready" && !n.deleting && n.online?.[u.id])
            queueXraySync(s, n.hostId, n.id);
        } else if (n.online?.[u.id]) {
          queueKick(s, n.hostId, n.id, [u.id]);
        }
      }
    }
    if (isUserStale(u, nodes, hostsById, now))
      s.alert(
        u.id,
        "stale",
        "Traffic observations are stale; authentication uses last known usage.",
      );
    else resolveIfOpen(u.id, "stale");
  }
  for (const h of hostsById.values()) {
    if (isExhausted(h)) {
      s.alert(h.id, "quota", "VPS traffic allowance exhausted.");
      for (const n of nodes.filter((n) => n.hostId === h.id)) {
        if (nodeProtocol(n) === "vless-reality") {
          if (
            n.status === "ready" &&
            !n.deleting &&
            (Object.keys(n.online || {}).length > 0 ||
              n.xrayUsersActive !== false)
          ) {
            const serviceEnabled = Boolean(h.enabled && n.enabled);
            queueXraySync(s, n.hostId, n.id, {
              restart: serviceEnabled,
              stop: !serviceEnabled,
            });
          }
        } else {
          queueKick(s, n.hostId, n.id, Object.keys(n.online || {}));
        }
      }
    } else resolveIfOpen(h.id, "quota");
    if (
      !h.deleting &&
      !!h.fingerprint &&
      h.enabled &&
      isStaleTime(h.lastSeen, h.created, now)
    )
      s.alert(
        h.id,
        "stale",
        "Traffic observations are stale; authentication uses last known usage.",
      );
    else resolveIfOpen(h.id, "stale");
  }
}
const EXCLUDED_IFACE_PREFIXES = [
  "tun",
  "tap",
  "wg",
  "sit",
  "ip6tnl",
  "gif",
  "docker",
  "veth",
  "br-",
  "tailscale",
];

function readLocalProcCpu(): { total: number; idle: number } | null {
  try {
    const first = readFileSync("/proc/stat", "utf8").split("\n")[0];
    const parts = first.trim().split(/\s+/).slice(1, 9).map(Number);
    if (parts.length < 5 || parts.some((n) => !Number.isFinite(n))) return null;
    return {
      total: parts.reduce((a, b) => a + b, 0),
      idle: parts[3] + parts[4],
    };
  } catch {
    const cpus = os.cpus();
    if (!cpus.length) return null;
    let total = 0;
    let idle = 0;
    for (const c of cpus) {
      total +=
        c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
      idle += c.times.idle;
    }
    return { total, idle };
  }
}

function readLocalMemory(): number | null {
  try {
    const mem: Record<string, number> = {};
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const val = parseInt(line.slice(idx + 1).trim(), 10);
      if (Number.isFinite(val)) mem[line.slice(0, idx)] = val;
    }
    if (!mem.MemTotal) return null;
    const avail = mem.MemAvailable ?? mem.MemFree ?? 0;
    return Math.max(0, Math.min(100, 100 * (1 - avail / mem.MemTotal)));
  } catch {
    const total = os.totalmem();
    if (!total) return null;
    return Math.max(0, Math.min(100, 100 * (1 - os.freemem() / total)));
  }
}

function readLocalDisk(): number | null {
  try {
    const st = statfsSync("/");
    if (!st.blocks) return null;
    return Math.max(0, Math.min(100, 100 * (1 - st.bavail / st.blocks)));
  } catch {
    return null;
  }
}

function readLocalUptime(): number {
  try {
    const val = parseFloat(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]);
    if (Number.isFinite(val)) return val;
  } catch {}
  return os.uptime();
}

let fallbackBootId: string | null = null;

function readLocalBootId(): string {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (id) return id;
  } catch {}
  if (!fallbackBootId) {
    fallbackBootId = `${os.hostname()}:${Math.floor((Date.now() - os.uptime() * 1000) / 60000)}`;
  }
  return fallbackBootId;
}

function discoverDefaultInterfaces(): Set<string> {
  const allIfaces = new Set<string>();
  // Linux procfs routing tables (0 subprocess forks)
  try {
    const lines = readFileSync("/proc/net/route", "utf8").split("\n").slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const flags = parseInt(cols[3], 16);
      if (cols[1] === "00000000" && Number.isFinite(flags) && (flags & 1) !== 0) {
        allIfaces.add(cols[0]);
      }
    }
  } catch {}
  try {
    const lines = readFileSync("/proc/net/ipv6_route", "utf8").split("\n");
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const flags = parseInt(cols[8], 16);
      if (
        cols[0] === "00000000000000000000000000000000" &&
        cols[1] === "00" &&
        Number.isFinite(flags) &&
        (flags & 1) !== 0 &&
        cols[9]
      ) {
        allIfaces.add(cols[9]);
      }
    }
  } catch {}
  if (allIfaces.size) return allIfaces;

  for (const family of ["-4", "-6"]) {
    try {
      const res = Bun.spawnSync(["ip", "-j", family, "route", "show", "default"], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (res.exitCode === 0) {
        const routes = JSON.parse(res.stdout.toString());
        if (Array.isArray(routes)) {
          for (const r of routes) {
            if (typeof r?.dev === "string" && r.dev) allIfaces.add(r.dev);
          }
        }
      }
    } catch {}
  }
  if (allIfaces.size) return allIfaces;

  for (const family of ["-4", "-6"]) {
    try {
      const res = Bun.spawnSync(["ip", family, "route", "show", "default"], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (res.exitCode === 0) {
        for (const line of res.stdout.toString().split("\n")) {
          const m = line.match(/\bdev\s+(\S+)/);
          if (m?.[1]) allIfaces.add(m[1]);
        }
      }
    } catch {}
  }
  return allIfaces;
}

function readInterfaceCounters(
  name: string,
): { rx: number; tx: number } | null {
  try {
    const rx = parseInt(
      readFileSync(`/sys/class/net/${name}/statistics/rx_bytes`, "utf8").trim(),
      10,
    );
    const tx = parseInt(
      readFileSync(`/sys/class/net/${name}/statistics/tx_bytes`, "utf8").trim(),
      10,
    );
    if (Number.isSafeInteger(rx) && Number.isSafeInteger(tx)) {
      return { rx, tx };
    }
  } catch {}

  // Fallback: /proc/net/dev
  try {
    for (const line of readFileSync("/proc/net/dev", "utf8").split("\n").slice(2)) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      if (line.slice(0, colon).trim() !== name) continue;
      const fields = line.slice(colon + 1).trim().split(/\s+/);
      if (fields.length < 9) continue;
      const rx = parseInt(fields[0], 10);
      const tx = parseInt(fields[8], 10);
      if (Number.isSafeInteger(rx) && Number.isSafeInteger(tx)) {
        return { rx, tx };
      }
    }
  } catch {}
  return null;
}

function readLocalNetwork(): {
  inbound: number;
  outbound: number;
  interfaces: string[];
} | null {
  try {
    const allIfaces = discoverDefaultInterfaces();
    if (!allIfaces.size) return null;
    const filtered = [...allIfaces].filter(
      (n) =>
        n !== "lo" &&
        !EXCLUDED_IFACE_PREFIXES.some((prefix) => n.startsWith(prefix)),
    );
    const interfaces = (filtered.length ? filtered : [...allIfaces]).sort();
    let inbound = 0;
    let outbound = 0;
    for (const name of interfaces) {
      const c = readInterfaceCounters(name);
      if (!c) return null;
      inbound += c.rx;
      outbound += c.tx;
    }
    if (!Number.isSafeInteger(inbound) || !Number.isSafeInteger(outbound))
      return null;
    return { inbound, outbound, interfaces };
  } catch {
    return null;
  }
}

export function collectControlPlane(s: Store) {
  const at = Date.now();
  const cpuRaw = readLocalProcCpu();
  const memory = readLocalMemory();
  const disk = readLocalDisk();
  const uptime = readLocalUptime();
  const boot = readLocalBootId();
  const net = readLocalNetwork();

  let prevSnap: Record<string, any> | null = null;
  try {
    const row = s.db
      .query<{ value: string }, []>(
        "SELECT value FROM metadata WHERE key='control-plane'",
      )
      .get();
    if (row) prevSnap = JSON.parse(row.value);
  } catch {}

  const sameBoot =
    typeof prevSnap?.bootId === "string" && prevSnap.bootId === boot;
  const totalDelta =
    sameBoot && cpuRaw && typeof prevSnap?.cpuTotal === "number"
      ? cpuRaw.total - prevSnap.cpuTotal
      : 0;
  const idleDelta =
    sameBoot && cpuRaw && typeof prevSnap?.cpuIdle === "number"
      ? cpuRaw.idle - prevSnap.cpuIdle
      : 0;
  const cpu: number | null =
    sameBoot &&
    totalDelta > 0 &&
    idleDelta >= 0 &&
    idleDelta <= totalDelta
      ? Math.max(0, Math.min(100, 100 * (1 - idleDelta / totalDelta)))
      : null;

  s.db
    .transaction(() => {
      let din = 0;
      let dout = 0;
      let trafficAvailable = false;
      if (net) {
        const source = "control-plane";
        const epoch = net.interfaces.length
          ? `${boot}:${net.interfaces.join(",")}`
          : boot;
        const prev = s.db
          .query<
            { epoch: string; inbound: number; outbound: number; at: number },
            [string]
          >("SELECT * FROM counters WHERE source=?")
          .get(source);
        const valid =
          !!prev &&
          prev.epoch === epoch &&
          net.inbound >= prev.inbound &&
          net.outbound >= prev.outbound;
        if (valid) {
          trafficAvailable = true;
          din = net.inbound - prev.inbound;
          dout = net.outbound - prev.outbound;
        }
        s.db
          .query(
            "INSERT INTO counters VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET epoch=excluded.epoch,inbound=excluded.inbound,outbound=excluded.outbound,at=excluded.at",
          )
          .run(source, epoch, net.inbound, net.outbound, at);
      }

      sample(
        s,
        "control-plane",
        at,
        din,
        dout,
        { cpu, memory, disk, reachable: 1 },
        trafficAvailable,
      );

      const snapshot = {
        id: "control-plane",
        kind: "control-plane",
        hostname: os.hostname(),
        lastSeen: at,
        created: prevSnap?.created ?? at,
        reachable: true,
        uptime,
        cpu,
        memory,
        disk,
        bootId: boot,
        cpuTotal: cpuRaw?.total ?? null,
        cpuIdle: cpuRaw?.idle ?? null,
        networkAvailable: Boolean(net),
        interfaces: net?.interfaces ?? [],
        inboundTotal: net?.inbound ?? null,
        outboundTotal: net?.outbound ?? null,
      };
      s.db
        .query(
          "INSERT INTO metadata(key,value) VALUES('control-plane',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(JSON.stringify(snapshot));
    })
    .immediate();
}

async function pool<T>(
  values: T[],
  limit: number,
  fn: (v: T) => Promise<void>,
) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (cursor < values.length) {
        const v = values[cursor++];
        await fn(v);
      }
    }),
  );
}
const COLLECT_INTERVAL_MS = 60_000;
const PROBE_INTERVAL_MS = 300_000;
const ENFORCE_INTERVAL_MS = 10_000;
const REFRESH_INTERVAL_MS = 5_000;

if (import.meta.main) {
  const s = storage(await loadWorkerConfig()),
    owner = crypto.randomUUID(),
    sshPool = new SshPool();
  let stopping = false,
    kicking = false,
    needsEnforce = true,
    lastControlPlane = 0,
    lastEnforce = 0,
    lastRefresh = 0,
    lastRetention = 0,
    lastPrune = 0;
  const hostNextAt = new Map<string, number>(),
    inFlightHosts = new Set<string>(),
    nodeNextAt = new Map<string, number>(),
    inFlightNodes = new Set<string>();
  let cachedHosts: Entity[] = [],
    cachedNodes: Entity[] = [],
    lastCatalog = 0;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const hb = setInterval(() => beat(s, "monitor"), 10000);
  beat(s, "monitor");
  while (!stopping) {
    const now = Date.now();
    if (now - lastRefresh >= REFRESH_INTERVAL_MS) {
      lastRefresh = now;
      if (refreshPeriods(s)) needsEnforce = true;
    }
    if (needsEnforce || now - lastEnforce >= ENFORCE_INTERVAL_MS) {
      enforce(s);
      needsEnforce = false;
      lastEnforce = now;
    }
    if (lastCatalog === 0 || now - lastCatalog >= ENFORCE_INTERVAL_MS) {
      lastCatalog = now;
      cachedHosts = s.list("host").filter((h) => h.fingerprint && !h.deleting);
      const activeHostIds = new Set(cachedHosts.map((h) => h.id));
      for (const id of hostNextAt.keys()) {
        if (!activeHostIds.has(id)) hostNextAt.delete(id);
      }
      const newHosts = cachedHosts.filter((h) => !hostNextAt.has(h.id));
      newHosts.forEach((h, idx) => {
        hostNextAt.set(
          h.id,
          now +
            Math.floor(
              (idx * COLLECT_INTERVAL_MS) / Math.max(1, newHosts.length),
            ),
        );
      });

      cachedNodes = s
        .list("node")
        .filter((n) => n.status === "ready" && nodeAllowed(s, n));
      const activeNodeIds = new Set(cachedNodes.map((n) => n.id));
      for (const id of nodeNextAt.keys()) {
        if (!activeNodeIds.has(id)) nodeNextAt.delete(id);
      }
      const newNodes = cachedNodes.filter((n) => !nodeNextAt.has(n.id));
      if (newNodes.length) {
        const step = Math.floor(PROBE_INTERVAL_MS / newNodes.length);
        const offset = Math.min(15_000, Math.floor(step / 2));
        newNodes.forEach((n, idx) => {
          nodeNextAt.set(n.id, now + offset + idx * step);
        });
      }
    }
    if (!kicking) {
      kicking = true;
      void urgent(s, owner).finally(() => {
        kicking = false;
      });
    }
    if (now - lastControlPlane >= COLLECT_INTERVAL_MS) {
      lastControlPlane = now;
      try {
        collectControlPlane(s);
      } catch {}
    }

    const maxHostConc = Math.max(
      1,
      Math.min(2, Math.ceil(cachedHosts.length / 15)),
    );
    if (inFlightHosts.size < maxHostConc) {
      const dueHosts = cachedHosts
        .filter(
          (h) => !inFlightHosts.has(h.id) && (hostNextAt.get(h.id) ?? 0) <= now,
        )
        .sort(
          (a, b) =>
            (hostNextAt.get(a.id) ?? 0) - (hostNextAt.get(b.id) ?? 0),
        );
      for (const h of dueHosts) {
        if (inFlightHosts.size >= maxHostConc) break;
        inFlightHosts.add(h.id);
        const startedAt = Date.now();
        void collectHost(s, h, undefined, sshPool).finally(() => {
          inFlightHosts.delete(h.id);
          hostNextAt.set(
            h.id,
            Math.max(startedAt + COLLECT_INTERVAL_MS, Date.now() + 5_000),
          );
          needsEnforce = true;
        });
      }
    }

    const maxProbeConc = Math.max(
      1,
      Math.min(2, Math.ceil(cachedNodes.length / 30)),
    );
    if (inFlightNodes.size < maxProbeConc) {
      const dueNodes = cachedNodes
        .filter(
          (n) => !inFlightNodes.has(n.id) && (nodeNextAt.get(n.id) ?? 0) <= now,
        )
        .sort(
          (a, b) =>
            (nodeNextAt.get(a.id) ?? 0) - (nodeNextAt.get(b.id) ?? 0),
        );
      for (const n of dueNodes) {
        if (inFlightNodes.size >= maxProbeConc) break;
        inFlightNodes.add(n.id);
        const startedAt = Date.now();
        void (async () => {
          try {
            await probeNode(s, n);
            s.resolveAlert(n.id, "probe");
            const current = s.get(n.id);
            if (current && !current.deleted)
              s.put(
                "node",
                { ...strip(current), probe: "healthy", probed: Date.now() },
                undefined,
                n.id,
              );
          } catch {
            s.alert(n.id, "probe", "Authenticated proxy HTTPS probe failed.");
            const current = s.get(n.id);
            if (current && !current.deleted)
              s.put(
                "node",
                { ...strip(current), probe: "failed", probed: Date.now() },
                undefined,
                n.id,
              );
          }
        })().finally(() => {
          inFlightNodes.delete(n.id);
          nodeNextAt.set(
            n.id,
            Math.max(startedAt + PROBE_INTERVAL_MS, Date.now() + 15_000),
          );
        });
      }
    }

    if (now - lastPrune >= 60_000) {
      sshPool.prune(300_000);
      lastPrune = now;
    }
    if (now - lastRetention > 3_600_000) {
      retention(s);
      lastRetention = now;
    }
    await Bun.sleep(1000);
  }
  while (inFlightHosts.size > 0 || inFlightNodes.size > 0 || kicking)
    await Bun.sleep(100);
  sshPool.closeAll();
  clearInterval(hb);
  s.db.close();
}
