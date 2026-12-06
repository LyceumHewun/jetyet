import type { Client } from "ssh2";
import {
  DEFAULT_REALITY_CANDIDATES,
  DEFAULT_REALITY_FINGERPRINT,
  vlessDeploymentOptionsSchema,
  type VlessDeploymentOptions,
} from "../shared/schemas";
import { exhausted, userAllowed } from "./accounting";
import { deriveVlessUuid, digest } from "./crypto";
import type { Entity, Store } from "./db";
import {
  adaptiveTcpTuningScript,
  xanmodKernelTuningScript,
} from "./deployment-tuning";
import { execute, quote, withHost } from "./ssh";

export const XRAY_API_PORT = 10085;
export const XRAY_INBOUND_TAG = "vless-in";
export const XRAY_PROBE_EMAIL = "__probe__";
export const XRAY_SERVICE = "jetyet-xray.service";

export type VlessClient = {
  id: string;
  flow: "xtls-rprx-vision";
  email: string;
};

export function vlessNodeDeploymentOptions(
  node: Entity,
): VlessDeploymentOptions {
  return vlessDeploymentOptionsSchema.parse({
    protocol: "vless-reality",
    tuning: node.tuning === true,
    kernelTuning: node.tuning === true && node.kernelTuning === true,
    realityTarget:
      typeof node.realityTarget === "string" ? node.realityTarget : "",
    fingerprint:
      typeof node.fingerprint === "string" && node.fingerprint
        ? node.fingerprint
        : DEFAULT_REALITY_FINGERPRINT,
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      "{" +
      entries
        .map(([k, v]) => JSON.stringify(k) + ":" + canonicalJson(v))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function compareEmail(a: VlessClient, b: VlessClient): number {
  return a.email < b.email ? -1 : a.email > b.email ? 1 : 0;
}

export function eligibleVlessClients(s: Store, node: Entity): VlessClient[] {
  const host = s.get(node.hostId);
  if (
    !host ||
    host.deleted ||
    host.deleting ||
    !host.enabled ||
    exhausted(s, host) ||
    !node.enabled ||
    node.deleting
  ) {
    return [];
  }
  const clients: VlessClient[] = [
    {
      id: deriveVlessUuid(s.secrets(node.id).probeToken),
      flow: "xtls-rprx-vision",
      email: XRAY_PROBE_EMAIL,
    },
  ];
  for (const user of s.list("user")) {
    if (!user.nodeIds.includes(node.id)) continue;
    if (!userAllowed(s, user)) continue;
    const vpnToken = s.secrets(user.id).vpnToken;
    if (!vpnToken) continue;
    clients.push({
      id: deriveVlessUuid(vpnToken),
      flow: "xtls-rprx-vision",
      email: user.id,
    });
  }
  clients.sort(compareEmail);
  return clients;
}

export function vlessUsersHash(clients: VlessClient[]): string {
  const sorted = [...clients].sort(compareEmail);
  return digest(JSON.stringify(sorted));
}

export function xrayConfigObject(
  s: Store,
  node: Entity,
  targetDomain: string,
  clients: VlessClient[],
) {
  const secret = s.secrets(node.id);
  return {
    log: { loglevel: "warning" },
    stats: {},
    api: {
      tag: "api",
      services: ["HandlerService", "StatsService"],
    },
    policy: {
      levels: {
        "0": {
          statsUserUplink: true,
          statsUserDownlink: true,
          statsUserOnline: true,
        },
      },
      system: {
        statsInboundUplink: true,
        statsInboundDownlink: true,
      },
    },
    inbounds: [
      {
        tag: "api",
        listen: "127.0.0.1",
        port: XRAY_API_PORT,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
      },
      {
        tag: XRAY_INBOUND_TAG,
        listen: node.address.includes(":") ? "::" : "0.0.0.0",
        port: node.port,
        protocol: "vless",
        settings: {
          clients,
          decryption: "none",
        },
        streamSettings: {
          network: "tcp",
          security: "reality",
          realitySettings: {
            show: false,
            dest: `${targetDomain}:443`,
            xver: 0,
            serverNames: [targetDomain],
            privateKey: secret.realityPrivateKey,
            shortIds: [secret.realityShortId],
          },
          sockopt: {
            tcpFastOpen: true,
            tcpNoDelay: true,
            tcpKeepAliveIdle: 300,
          },
        },
        sniffing: {
          enabled: true,
          destOverride: ["http", "tls", "quic"],
        },
      },
    ],
    outbounds: [
      {
        tag: "direct",
        protocol: "freedom",
        streamSettings: {
          sockopt: {
            tcpFastOpen: true,
            tcpNoDelay: true,
            tcpKeepAliveIdle: 300,
          },
        },
      },
      { tag: "blocked", protocol: "blackhole" },
    ],
    routing: {
      rules: [
        {
          type: "field",
          inboundTag: ["api"],
          outboundTag: "api",
        },
      ],
    },
  };
}

export function xrayBaseConfigJson(
  s: Store,
  node: Entity,
  targetDomain: string,
): string {
  return JSON.stringify(xrayConfigObject(s, node, targetDomain, []), null, 2);
}

export function xrayBaseConfigHash(
  s: Store,
  node: Entity,
  targetDomain: string,
): string {
  return digest(canonicalJson(xrayConfigObject(s, node, targetDomain, [])));
}

export function redactedXrayConfig(text: string): string {
  try {
    const parsed = JSON.parse(text);
    const visit = (v: any): any => {
      if (Array.isArray(v)) return v.map(visit);
      if (v && typeof v === "object") {
        return Object.fromEntries(
          Object.entries(v).map(([k, val]) => [
            k,
            k === "clients"
              ? `[${Array.isArray(val) ? val.length : 0} clients redacted]`
              : /privateKey|shortIds|secret|password|token/i.test(k)
                ? "[REDACTED]"
                : visit(val),
          ]),
        );
      }
      return v;
    };
    return JSON.stringify(visit(parsed), null, 2);
  } catch {
    return "";
  }
}

export function xrayDeploymentScript(
  s: Store,
  node: Entity,
  version: string,
  reapply = false,
  rawOptions: VlessDeploymentOptions = vlessNodeDeploymentOptions(node),
  manual = false,
) {
  const options = vlessDeploymentOptionsSchema.parse(rawOptions);
  if (!/^v\d+\.\d+\.\d+$/.test(version))
    throw Error("Specify an explicit Xray-core version");
  const verNumber = version.slice(1);
  const clients = eligibleVlessClients(s, node);
  const templateTarget = options.realityTarget || "__AUTO_TARGET__";
  const configTemplate = JSON.stringify(
    xrayConfigObject(s, node, templateTarget, clients),
    null,
    2,
  );
  const previousTarget =
    typeof node.realityTarget === "string" ? node.realityTarget : "";
  const previousHash = previousTarget
    ? xrayBaseConfigHash(s, node, previousTarget)
    : "";
  const previousVersion = typeof node.version === "string" ? node.version : "";
  const previousDeploymentId =
    typeof node.deploymentId === "string" ? node.deploymentId : "";
  const deploymentId = digest(
    JSON.stringify([
      node.id,
      version,
      options,
      previousVersion,
      previousHash,
      previousDeploymentId,
    ]),
  );
  const manifestTemplate = JSON.stringify({
    owner: "jetyet",
    protocol: "vless-reality",
    nodeId: node.id,
    hostId: node.hostId,
    address: node.address,
    port: node.port,
    version,
    deploymentId,
    tuning: options.tuning,
    kernelTuning: options.kernelTuning,
    fingerprint: options.fingerprint,
    realityTarget: options.realityTarget,
    phase: "ready",
  });
  const encodedConfig = Buffer.from(configTemplate).toString("base64");
  const candidatesJson = JSON.stringify(DEFAULT_REALITY_CANDIDATES);
  const unit = `[Unit]
Description=Jetyet Xray VLESS REALITY
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/usr/local/bin/xray run -config /etc/jetyet/xray/config.json
Restart=on-failure
RestartSec=3
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
`;

  return `set -Eeuo pipefail
trap 'status=$?; printf "Deployment failed at script line %s (exit %s)\\n" "$LINENO" "$status" >&2; exit "$status"' ERR
umask 077
test "$(id -u)" = 0 || { echo 'Root privileges required' >&2; exit 1; }
exec 9>/run/jetyet-operation.lock
flock -w 15 9 || { echo 'Another remote operation is still running' >&2; exit 1; }
. /etc/os-release
case "$ID" in debian|ubuntu) ;; *) echo 'Debian or Ubuntu required' >&2; exit 1;; esac
test -d /run/systemd/system
for cmd in curl python3 ss ip sha256sum flock; do command -v "$cmd" >/dev/null || { echo "Missing dependency: $cmd" >&2; exit 1; }; done
if ! command -v unzip >/dev/null; then
  echo 'Installing unzip for Xray-core package extraction'
  command -v apt-get >/dev/null || { echo 'Missing apt-get; cannot install unzip' >&2; exit 1; }
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y unzip
fi
if test -e /etc/jetyet/xray/manifest.json; then
  python3 -c ${quote(`import json; m=json.load(open('/etc/jetyet/xray/manifest.json')); assert m.get('owner')=='jetyet' and m.get('protocol')=='vless-reality' and m.get('nodeId')=='${node.id}' and m.get('hostId')=='${node.hostId}', 'Foreign deployment'`)}
  ${
    reapply
      ? "true"
      : `python3 -c ${quote(`import json,hashlib,os
m=json.load(open('/etc/jetyet/xray/manifest.json'))
p='/etc/jetyet/xray/config.json'
def base_hash(path):
 d=json.load(open(path))
 for ib in d.get('inbounds',[]):
  if ib.get('tag')=='${XRAY_INBOUND_TAG}':
   ib.setdefault('settings',{})['clients']=[]
 return hashlib.sha256(json.dumps(d,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()
prev_ver=${JSON.stringify(previousVersion)}
prev_hash=${JSON.stringify(previousHash)}
prev_id=${JSON.stringify(previousDeploymentId)}
next_id=${JSON.stringify(deploymentId)}
cur_ver=m.get('version') or ''
cur_id=m.get('deploymentId') or ''
if m.get('phase')=='ready':
 actual_h=base_hash(p) if os.path.exists(p) else ''
 same_retry=(cur_id==next_id and cur_ver==${JSON.stringify(version)} and actual_h==m.get('configHash'))
 prev_match=(bool(prev_ver) and cur_ver==prev_ver and cur_id==prev_id and (not prev_hash or (m.get('configHash')==prev_hash and actual_h==prev_hash)))
 assert (prev_match or same_retry), 'Configuration drift: explicitly reapply platform configuration'
else:
 assert (m.get('phase')=='installing' and (cur_id==next_id or (not cur_id and not prev_id))), 'Configuration drift: explicitly reapply platform configuration'
`)}`
  }
else
  if test -e /usr/local/etc/xray/config.json || systemctl is-active --quiet xray.service || test -e /etc/jetyet/xray/config.json || command -v xray >/dev/null; then echo 'Existing unmanaged Xray installation; refusing overwrite' >&2; exit 1; fi
  if ss -H -ltn | awk '{print $4}' | grep -Eq ':(${node.port}|${XRAY_API_PORT})$'; then echo 'TCP port conflict' >&2; exit 1; fi
fi
mkdir -p /etc/jetyet/xray /usr/local/bin
selected_target=${quote(options.realityTarget)}
if test -z "$selected_target"; then
  selected_target=$(python3 - <<'PY'
import json, socket, ssl, sys, time
candidates = json.loads(${JSON.stringify(candidatesJson)})
best_host = None
best_ms = None
for host in candidates:
    try:
        ctx = ssl.create_default_context()
        ctx.minimum_version = ssl.TLSVersion.TLSv1_3
        ctx.set_alpn_protocols(['h2'])
        t0 = time.monotonic()
        with socket.create_connection((host, 443), timeout=5) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as ssock:
                if ssock.version() != 'TLSv1.3' or ssock.selected_alpn_protocol() != 'h2':
                    continue
                elapsed = (time.monotonic() - t0) * 1000.0
                if best_ms is None or elapsed < best_ms:
                    best_ms = elapsed
                    best_host = host
    except Exception:
        continue
if not best_host:
    print('No reachable TLS 1.3 REALITY candidate domain found', file=sys.stderr)
    sys.exit(1)
print(best_host)
PY
)
  printf 'Selected REALITY target: %s\\n' "$selected_target"
fi
case "$(uname -m)" in x86_64) arch=64;; aarch64|arm64) arch=arm64-v8a;; *) echo 'Supported architectures: amd64, arm64' >&2; exit 1;; esac
staged_bin=/usr/local/bin/xray
bin_replaced=0
if ! test -x /usr/local/bin/xray || ! /usr/local/bin/xray version | grep -Fwq ${quote(verNumber)}; then
  tmp_dir=$(mktemp -d /tmp/jetyet-xray.XXXXXX)
  trap 'rm -rf "$tmp_dir" /usr/local/bin/xray.next /etc/jetyet/xray/config.json.next' EXIT
  curl -fLsS --retry 2 --max-time 180 ${quote(`https://github.com/XTLS/Xray-core/releases/download/${version}/Xray-linux-`)}"$arch.zip" -o "$tmp_dir/xray.zip"
  unzip -oq "$tmp_dir/xray.zip" xray -d "$tmp_dir"
  chmod 755 "$tmp_dir/xray"
  "$tmp_dir/xray" version | grep -Fw ${quote(verNumber)} >/dev/null
  mv "$tmp_dir/xray" /usr/local/bin/xray.next
  rm -rf "$tmp_dir"
  staged_bin=/usr/local/bin/xray.next
  bin_replaced=1
fi
python3 - "$selected_target" <<'PY'
import base64, hashlib, json, os, sys
target = sys.argv[1]
raw = base64.b64decode(${JSON.stringify(encodedConfig)}).decode('utf-8')
cfg = json.loads(raw)
for ib in cfg.get('inbounds', []):
    if ib.get('tag') == '${XRAY_INBOUND_TAG}':
        rs = ib.get('streamSettings', {}).get('realitySettings', {})
        rs['dest'] = f'{target}:443'
        rs['serverNames'] = [target]
with open('/etc/jetyet/xray/config.json.next', 'w') as f:
    json.dump(cfg, f, indent=2)
os.chmod('/etc/jetyet/xray/config.json.next', 0o600)
PY
"$staged_bin" run -test -format json -config /etc/jetyet/xray/config.json.next >/dev/null
had_prev_manifest=0
if test -f /etc/jetyet/xray/manifest.json; then
  cp /etc/jetyet/xray/manifest.json /etc/jetyet/xray/manifest.previous.json
  had_prev_manifest=1
fi
python3 - "$selected_target" <<'PY'
import json, os, sys
target = sys.argv[1]
m = json.loads(${JSON.stringify(manifestTemplate)})
m['realityTarget'] = target
m['phase'] = 'installing'
with open('/etc/jetyet/xray/manifest.json.next', 'w') as f:
    json.dump(m, f)
os.replace('/etc/jetyet/xray/manifest.json.next', '/etc/jetyet/xray/manifest.json')
PY
had_prev_bin=0
had_prev_cfg=0
if test "$bin_replaced" = 1; then
  if test -f /usr/local/bin/xray; then
    cp /usr/local/bin/xray /usr/local/bin/xray.previous
    had_prev_bin=1
  fi
  mv /usr/local/bin/xray.next /usr/local/bin/xray
fi
if test -f /etc/jetyet/xray/config.json; then
  cp /etc/jetyet/xray/config.json /etc/jetyet/xray/config.previous.json
  chmod 600 /etc/jetyet/xray/config.previous.json
  had_prev_cfg=1
fi
mv /etc/jetyet/xray/config.json.next /etc/jetyet/xray/config.json
trap - EXIT
printf %s ${quote(Buffer.from(unit).toString("base64"))} | base64 -d > /etc/systemd/system/${XRAY_SERVICE}
${options.tuning ? adaptiveTcpTuningScript : ""}
systemctl daemon-reload
systemctl enable ${XRAY_SERVICE} >/dev/null
if ! systemctl restart ${XRAY_SERVICE} || ! (sleep 2 && systemctl is-active --quiet ${XRAY_SERVICE}); then
  echo 'Xray startup verification failed; rolling back previous version if present' >&2
  if test "$had_prev_bin" = 1 && test -f /usr/local/bin/xray.previous; then
    mv /usr/local/bin/xray.previous /usr/local/bin/xray
  fi
  if test "$had_prev_cfg" = 1 && test -f /etc/jetyet/xray/config.previous.json; then
    mv /etc/jetyet/xray/config.previous.json /etc/jetyet/xray/config.json
    chmod 600 /etc/jetyet/xray/config.json
  fi
  if test "$had_prev_manifest" = 1; then
    mv /etc/jetyet/xray/manifest.previous.json /etc/jetyet/xray/manifest.json
  fi
  if test "$had_prev_bin" = 1 || test "$had_prev_cfg" = 1; then
    systemctl restart ${XRAY_SERVICE} || true
  fi
  exit 1
fi
python3 - "$selected_target" <<'PY'
import copy, hashlib, json, os, sys
target = sys.argv[1]
cfg = json.load(open('/etc/jetyet/xray/config.json'))
base = copy.deepcopy(cfg)
for ib in base.get('inbounds', []):
    if ib.get('tag') == '${XRAY_INBOUND_TAG}':
        ib.setdefault('settings', {})['clients'] = []
base_hash = hashlib.sha256(json.dumps(base, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest()
m = json.loads(${JSON.stringify(manifestTemplate)})
m['realityTarget'] = target
m['configHash'] = base_hash
m['phase'] = 'ready'
with open('/etc/jetyet/xray/manifest.json.next', 'w') as f:
    json.dump(m, f)
os.replace('/etc/jetyet/xray/manifest.json.next', '/etc/jetyet/xray/manifest.json')
PY
rm -f /etc/jetyet/xray/manifest.previous.json
${options.tuning && options.kernelTuning ? xanmodKernelTuningScript : ""}
echo 'Deployment verified'
${
  manual && options.tuning && options.kernelTuning
    ? `if test "\${kernel_reboot_required:-0}" = 1; then
  echo 'Rebooting VPS in 3 seconds to activate XanMod LTS (BBRv3) kernel...'
  systemd-run --on-active=3s systemctl reboot >/dev/null 2>&1 || nohup bash -c 'sleep 3 && systemctl reboot' </dev/null >/dev/null 2>&1 9>&- &
fi`
    : ""
}
`;
}

export const xrayDetectionScript = `set -euo pipefail
exec 9>/run/jetyet-operation.lock
flock -w 15 9
python3 - <<'PY'
import copy, hashlib, json, os, subprocess
m = json.load(open('/etc/jetyet/xray/manifest.json'))
cfg = json.load(open('/etc/jetyet/xray/config.json'))
base = copy.deepcopy(cfg)
clients = []
target = ''
for ib in base.get('inbounds', []):
    if ib.get('tag') == '${XRAY_INBOUND_TAG}':
        clients = ib.get('settings', {}).get('clients', [])
        ib.setdefault('settings', {})['clients'] = []
        snames = ib.get('streamSettings', {}).get('realitySettings', {}).get('serverNames', [])
        if snames:
            target = snames[0]
clients_sorted = sorted(
    [{'id': c.get('id',''), 'flow': c.get('flow',''), 'email': c.get('email','')} for c in clients],
    key=lambda x: x['email'],
)
m['actualHash'] = hashlib.sha256(json.dumps(base, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest()
m['usersHash'] = hashlib.sha256(json.dumps(clients_sorted, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest()
m['detectedRealityTarget'] = target
m['active'] = subprocess.run(['systemctl', 'is-active', '--quiet', '${XRAY_SERVICE}']).returncode == 0
m['actualVersion'] = subprocess.check_output(['/usr/local/bin/xray', 'version'], text=True).strip()
print(json.dumps(m))
PY
`;

export function xrayRemoveScript(nodeId: string) {
  return `set -euo pipefail
exec 9>/run/jetyet-operation.lock
flock -w 15 9
if ! test -e /etc/jetyet/xray/manifest.json; then
  if test -e /etc/jetyet/xray/config.json || test -e /etc/systemd/system/${XRAY_SERVICE}; then echo 'Unverified partial installation remains' >&2; exit 1; fi
  exit 0
fi
python3 -c ${quote(`import json; m=json.load(open('/etc/jetyet/xray/manifest.json')); assert m.get('owner')=='jetyet' and m.get('protocol')=='vless-reality' and m.get('nodeId')=='${nodeId}', 'Foreign deployment'`)}
systemctl stop ${XRAY_SERVICE} || true
systemctl disable ${XRAY_SERVICE} || true
rm -f /etc/systemd/system/${XRAY_SERVICE}
rm -rf /etc/jetyet/xray
rm -f /usr/local/bin/xray /usr/local/bin/xray.next /usr/local/bin/xray.previous
systemctl daemon-reload
`;
}

export async function syncXrayUsers(
  s: Store,
  node: Entity,
  opts: { restart?: boolean; stop?: boolean } = {},
  client?: Client,
) {
  const host = s.get(node.hostId)!;
  const clients = opts.stop ? [] : eligibleVlessClients(s, node);
  const desiredB64 = Buffer.from(JSON.stringify(clients)).toString("base64");
  const script = `set -euo pipefail
exec 9>/run/jetyet-operation.lock
flock -w 15 9
test -f /etc/jetyet/xray/config.json || exit 0
python3 - <<'PY'
import base64, json, os, subprocess, tempfile

desired = json.loads(base64.b64decode(${JSON.stringify(desiredB64)}).decode('utf-8'))
cfg_path = '/etc/jetyet/xray/config.json'
cfg = json.load(open(cfg_path))
vless_ib = None
for ib in cfg.get('inbounds', []):
    if ib.get('tag') == '${XRAY_INBOUND_TAG}':
        vless_ib = ib
        break
if vless_ib is None:
    raise SystemExit('Missing vless-in inbound')

new_map = {c['email']: c['id'] for c in desired}

stop = ${opts.stop ? "True" : "False"}
restart = ${opts.restart ? "True" : "False"}
active = subprocess.run(['systemctl', 'is-active', '--quiet', '${XRAY_SERVICE}']).returncode == 0

def list_live_users():
    r = subprocess.run(
        ['/usr/local/bin/xray', 'api', 'inbounduser', '--server=127.0.0.1:${XRAY_API_PORT}', '-tag', '${XRAY_INBOUND_TAG}'],
        capture_output=True,
        text=True,
        timeout=15,
    )
    if r.returncode != 0:
        raise SystemExit('xray api inbounduser failed')
    data = json.loads(r.stdout)
    return {u['email']: u['account']['id'] for u in (data.get('users') or [])}

def persist_config():
    vless_ib.setdefault('settings', {})['clients'] = desired
    tmp_cfg = cfg_path + '.next'
    with open(tmp_cfg, 'w') as f:
        json.dump(cfg, f, indent=2)
    os.chmod(tmp_cfg, 0o600)
    os.replace(tmp_cfg, cfg_path)

if stop:
    persist_config()
    if active:
        subprocess.run(['systemctl', 'stop', '${XRAY_SERVICE}'], check=True)
elif restart:
    persist_config()
    subprocess.run(['systemctl', 'restart', '${XRAY_SERVICE}'], check=True)
else:
    if active:
        live_users = list_live_users()
        to_remove = sorted(email for email, uid in live_users.items() if new_map.get(email) != uid)
        to_add = [c for c in desired if live_users.get(c['email']) != c['id']]
        if to_remove:
            r = subprocess.run(
                ['/usr/local/bin/xray', 'api', 'rmu', '--server=127.0.0.1:${XRAY_API_PORT}', '-tag', '${XRAY_INBOUND_TAG}', *to_remove],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if r.returncode != 0 or 'failed' in (r.stdout + r.stderr).lower():
                raise SystemExit(f'xray api rmu failed: {(r.stderr or r.stdout).strip()}')
            still_present = set(list_live_users()) & set(to_remove)
            if still_present:
                raise SystemExit(f'xray api rmu did not remove users: {sorted(still_present)}')
        if to_add:
            payload = {'inbounds': [{
                'tag': '${XRAY_INBOUND_TAG}',
                'port': vless_ib['port'],
                'protocol': 'vless',
                'settings': {'decryption': 'none', 'clients': to_add},
            }]}
            fd, tmp_add = tempfile.mkstemp(prefix='jetyet-adu-', suffix='.json')
            try:
                with os.fdopen(fd, 'w') as f:
                    json.dump(payload, f)
                r = subprocess.run(
                    ['/usr/local/bin/xray', 'api', 'adu', '--server=127.0.0.1:${XRAY_API_PORT}', tmp_add],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                if r.returncode != 0 or 'failed' in (r.stdout + r.stderr).lower():
                    raise SystemExit(f'xray api adu failed: {(r.stderr or r.stdout).strip()}')
            finally:
                if os.path.exists(tmp_add):
                    os.unlink(tmp_add)
        if list_live_users() != new_map:
            raise SystemExit('Live Xray users do not match the desired credentials')
    persist_config()
PY
`;
  const call = async (c: Client) => {
    await execute(c, script, host.username !== "root", 45000);
  };
  return client ? call(client) : withHost(s, host, call);
}

export async function xrayStatsBatch(
  s: Store,
  node: Entity,
  client?: Client,
): Promise<{
  traffic: Record<string, { tx: number; rx: number }>;
  online: Record<string, number>;
}> {
  const host = s.get(node.hostId)!;
  const script = `set -euo pipefail
python3 - <<'PY'
import json, subprocess

raw = subprocess.check_output(
    ['/usr/local/bin/xray', 'api', 'statsquery', '--server=127.0.0.1:${XRAY_API_PORT}', '--pattern', 'user>>>'],
    text=True,
    timeout=15,
)
data = json.loads(raw) if raw.strip() else {}
traffic = {}
for item in data.get('stat') or []:
    name = item.get('name', '')
    parts = name.split('>>>')
    if len(parts) == 4 and parts[0] == 'user' and parts[2] == 'traffic':
        uid = parts[1]
        if uid == '${XRAY_PROBE_EMAIL}':
            continue
        val = int(item.get('value', 0) or 0)
        entry = traffic.setdefault(uid, {'tx': 0, 'rx': 0})
        if parts[3] == 'uplink':
            entry['tx'] = val
        elif parts[3] == 'downlink':
            entry['rx'] = val

online = {}
try:
    from concurrent.futures import ThreadPoolExecutor
    cfg = json.load(open('/etc/jetyet/xray/config.json'))
    emails = []
    for ib in cfg.get('inbounds', []):
        if ib.get('tag') == '${XRAY_INBOUND_TAG}':
            emails = [c.get('email') for c in ib.get('settings', {}).get('clients', []) if c.get('email') and c.get('email') != '${XRAY_PROBE_EMAIL}']
    def query_online(uid):
        r = subprocess.run(
            ['/usr/local/bin/xray', 'api', 'statsonline', '--server=127.0.0.1:${XRAY_API_PORT}', '-email', uid],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if r.returncode == 0 and r.stdout.strip():
            o = json.loads(r.stdout)
            cnt = int((o.get('stat') or {}).get('value', 0) or 0)
            if cnt > 0:
                return (uid, cnt)
        return None
    if emails:
        with ThreadPoolExecutor(max_workers=8) as ex:
            for res in ex.map(query_online, emails):
                if res:
                    online[res[0]] = res[1]
except Exception:
    pass

print(json.dumps({'traffic': traffic, 'online': online}))
PY
`;
  const call = async (c: Client) => {
    const text = await execute(c, script, host.username !== "root", 30000);
    return JSON.parse(text);
  };
  return client ? call(client) : withHost(s, host, call);
}
