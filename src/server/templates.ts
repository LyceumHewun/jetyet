import { Liquid, type Template } from "liquidjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import {
  DEFAULT_REALITY_CANDIDATES,
  DEFAULT_REALITY_FINGERPRINT,
  nodeProtocol,
  type TemplateFormat,
} from "../shared/schemas";
import { deriveVlessUuid } from "./crypto";
import { HttpError } from "./errors";
import { hasEch, hasPinnedTls, subscriptionNodes } from "./subscriptions";
import type { Entity, Store } from "./db";
const engine = new Liquid({
  strictVariables: true,
  strictFilters: true,
  ownPropertyOnly: true,
  parseLimit: 100000,
  renderLimit: 1000,
  memoryLimit: 10000000,
});
const credentialField =
  /(?:^|[-_])(?:password|passwd|uuid|token|secret|username|authentication|auth|authorization|key|cookie|psk)(?:$|[-_])|^(?:api|private|access)key$/i;

function isCredentialField(key: string) {
  if (/^(?:client_)?certificate_public_key_sha256$/i.test(key)) return false;
  return credentialField.test(key.replace(/([a-z0-9])([A-Z])/g, "$1-$2"));
}

const previewTlsQueryField =
  /^(?:sni|peer|servername|server[-_]?name|name[-_]?cert[-_]?verify|pinsha256|fingerprint|ech|ech[-_]?config|query[-_]?server[-_]?name|pbk|sid|public[-_]?key|short[-_]?id)$/i;
const previewTlsObjectField =
  /^(?:pinsha256|fingerprint|public[-_]?key|short[-_]?id|(?:client_)?certificate(?:_(?:public_key_)?sha256)?)$/i;

function redactQueryCredentials(value: string, includeTls = false) {
  return value.replace(
    /([?&])([^=&#\s]+)=[^&#\s]+/g,
    (match, delimiter: string, key: string) => {
      let decoded = key;
      try {
        decoded = decodeURIComponent(key);
      } catch {
        // Malformed escapes can still contain a recognizable credential key.
      }
      return isCredentialField(decoded) ||
        (includeTls && previewTlsQueryField.test(decoded))
        ? `${delimiter}${key}=REDACTED`
        : match;
    },
  );
}
const commaPayloadRules = new Set([
  "NOT",
  "OR",
  "AND",
  "SUB-RULE",
  "DOMAIN-REGEX",
  "PROCESS-NAME-REGEX",
  "PROCESS-PATH-REGEX",
]);

function ruleTarget(parts: string[]) {
  const type = parts[0].trim().toUpperCase();
  if (type === "MATCH") return 1;
  return commaPayloadRules.has(type) ? parts.length - 1 : 2;
}

function redact(value: unknown, previewTls = false): unknown {
  if (typeof value === "string") {
    return redactQueryCredentials(
      value
        .replace(
          /\/sub\/[a-zA-Z0-9_-]+|\/set-password#[a-zA-Z0-9_-]+/g,
          "[REDACTED]",
        )
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1REDACTED@"),
      previewTls,
    );
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, previewTls));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isCredentialField(key)
          ? Array.isArray(item)
            ? []
            : "REDACTED"
          : previewTls && previewTlsObjectField.test(key) && item
            ? Array.isArray(item)
              ? ["REDACTED"]
              : "REDACTED"
            : redact(item, previewTls),
      ]),
    );
  return value;
}

function redactPreview(text: string, literalNames: Map<string, string>) {
  const config = YAML.parse(text, { uniqueKeys: true, maxAliasCount: 100 });
  if (
    !config ||
    typeof config !== "object" ||
    !Array.isArray(config.proxies) ||
    !Array.isArray(config["proxy-groups"])
  )
    throw Error(
      "A complete mihomo configuration requires proxies, proxy-groups, rules and dns",
    );
  const names = new Map<string, string>();
  const groupNames = new Set(
    config["proxy-groups"].map((g: { name: string }) => g.name),
  );
  for (const proxy of config.proxies) {
    if (typeof proxy?.name !== "string" || !proxy.name || names.has(proxy.name))
      throw Error("Duplicate or missing proxy name");
    let placeholder = `Preview node ${names.size + 1}`;
    while (groupNames.has(placeholder)) placeholder += " (preview)";
    names.set(proxy.name, placeholder);
    proxy.name = placeholder;
    const host = `node-${names.size}.invalid`;
    if ("server" in proxy) proxy.server = host;
    if ("port" in proxy) proxy.port = 443;
    if ("ports" in proxy) proxy.ports = "443-444";
    if ("sni" in proxy) proxy.sni = host;
    if ("servername" in proxy) proxy.servername = host;
    if ("server-name" in proxy) proxy["server-name"] = host;
    if ("name-cert-verify" in proxy && proxy["name-cert-verify"])
      proxy["name-cert-verify"] = host;
    if ("fingerprint" in proxy && proxy.fingerprint)
      proxy.fingerprint = "REDACTED";
    if ("pinSHA256" in proxy && proxy.pinSHA256) proxy.pinSHA256 = "REDACTED";
    if ("certificate" in proxy && proxy.certificate)
      proxy.certificate = "REDACTED";
    if (proxy["ech-opts"] && typeof proxy["ech-opts"] === "object") {
      if ("config" in proxy["ech-opts"] && proxy["ech-opts"].config)
        proxy["ech-opts"].config = "REDACTED";
      if (
        "query-server-name" in proxy["ech-opts"] &&
        proxy["ech-opts"]["query-server-name"]
      )
        proxy["ech-opts"]["query-server-name"] = host;
    }
    if (proxy["reality-opts"] && typeof proxy["reality-opts"] === "object") {
      if ("public-key" in proxy["reality-opts"] && proxy["reality-opts"]["public-key"])
        proxy["reality-opts"]["public-key"] = "REDACTED";
      if ("short-id" in proxy["reality-opts"] && proxy["reality-opts"]["short-id"])
        proxy["reality-opts"]["short-id"] = "REDACTED";
    }
    if (proxy["realm-opts"] && typeof proxy["realm-opts"] === "object") {
      if (proxy["realm-opts"].sni) proxy["realm-opts"].sni = host;
      if (proxy["realm-opts"]["name-cert-verify"])
        proxy["realm-opts"]["name-cert-verify"] = host;
      if (proxy["realm-opts"].fingerprint)
        proxy["realm-opts"].fingerprint = "REDACTED";
    }
  }
  for (const [literal, simulated] of literalNames) {
    const placeholder = names.get(simulated);
    if (placeholder) names.set(literal, placeholder);
  }
  for (const group of config["proxy-groups"]) {
    if (Array.isArray(group.proxies))
      group.proxies = group.proxies.map(
        (name: string) => names.get(name) ?? name,
      );
  }
  for (const proxy of config.proxies) {
    const alias = names.get(proxy["dialer-proxy"]);
    if (alias) proxy["dialer-proxy"] = alias;
  }
  for (const rules of [
    config.rules,
    ...Object.values(config["sub-rules"] ?? {}),
  ]) {
    if (!Array.isArray(rules)) continue;
    for (const [i, rule] of rules.entries()) {
      if (typeof rule !== "string") continue;
      const parts = rule.split(",");
      if (parts[0].trim().toUpperCase() === "SUB-RULE") continue;
      const index = ruleTarget(parts);
      const replacement = names.get(parts[index]?.trim());
      if (replacement) {
        parts[index] = replacement;
        rules[i] = parts.join(",");
      }
    }
  }
  const redacted = redact(config, true);
  validateMihomoObject(redacted);
  return YAML.stringify(redacted);
}
type SingBoxConfig = Record<string, any> & { outbounds: Record<string, any>[] };

function mapOutboundReferences(
  config: SingBoxConfig,
  map: (tag: unknown) => unknown,
) {
  function field(object: Record<string, any>, key: string) {
    if (object[key] !== undefined && object[key] !== "")
      object[key] = map(object[key]);
  }
  for (const outbound of config.outbounds) {
    field(outbound, "default");
    field(outbound, "detour");
    if (Array.isArray(outbound.outbounds))
      outbound.outbounds = outbound.outbounds.map(map);
  }
  for (const entries of [
    config.dns.servers,
    config.inbounds,
    config.endpoints,
  ]) {
    if (Array.isArray(entries))
      for (const entry of entries)
        if (entry && typeof entry === "object") field(entry, "detour");
  }
  field(config.route, "final");
  function rules(entries: unknown) {
    if (!Array.isArray(entries)) return;
    for (const rule of entries) {
      if (!rule || typeof rule !== "object") continue;
      field(rule, "outbound");
      rules(rule.rules);
    }
  }
  rules(config.route.rules);
}

function redactSingBoxTls(tls: unknown, placeholderHost: string) {
  if (!tls || typeof tls !== "object" || Array.isArray(tls)) return;
  const obj = tls as Record<string, any>;
  if (obj.server_name) obj.server_name = placeholderHost;
  if (obj.certificate_public_key_sha256)
    obj.certificate_public_key_sha256 = ["REDACTED"];
  if (obj.certificate_sha256) obj.certificate_sha256 = ["REDACTED"];
  if (obj.certificate)
    obj.certificate = Array.isArray(obj.certificate)
      ? ["REDACTED"]
      : "REDACTED";
  if (obj.ech && typeof obj.ech === "object" && !Array.isArray(obj.ech)) {
    if (obj.ech.config) obj.ech.config = ["REDACTED"];
    if (obj.ech.query_server_name) obj.ech.query_server_name = placeholderHost;
  }
  if (obj.reality && typeof obj.reality === "object" && !Array.isArray(obj.reality)) {
    if (obj.reality.public_key) obj.reality.public_key = "REDACTED";
    if (obj.reality.short_id) obj.reality.short_id = "REDACTED";
  }
}

function redactSingBoxPreview(
  config: SingBoxConfig,
  tags: Set<string>,
  literalNames: Map<string, string>,
) {
  const aliases = new Map<string, string>();
  for (const outbound of config.outbounds) {
    if (!("server" in outbound)) {
      redactSingBoxTls(outbound?.tls, "outbound.invalid");
      continue;
    }
    const index = aliases.size + 1;
    let tag = "Preview node " + index;
    while (tags.has(tag)) tag += " (preview)";
    tags.delete(outbound.tag);
    tags.add(tag);
    aliases.set(outbound.tag, tag);
    outbound.tag = tag;
    outbound.server = "node-" + index + ".invalid";
    if ("server_port" in outbound) outbound.server_port = 443;
    if ("server_ports" in outbound) outbound.server_ports = ["443:444"];
    redactSingBoxTls(outbound.tls, outbound.server);
  }
  if (Array.isArray(config.dns?.servers)) {
    config.dns.servers.forEach((server: Record<string, any>, idx: number) => {
      if (server && typeof server === "object")
        redactSingBoxTls(server.tls, `dns-${idx + 1}.invalid`);
    });
  }
  if (Array.isArray(config.endpoints)) {
    config.endpoints.forEach((endpoint: Record<string, any>, idx: number) => {
      if (endpoint && typeof endpoint === "object")
        redactSingBoxTls(endpoint.tls, `endpoint-${idx + 1}.invalid`);
    });
  }
  for (const [literal, simulated] of literalNames) {
    if (aliases.has(simulated)) aliases.set(literal, aliases.get(simulated)!);
  }
  mapOutboundReferences(config, (tag) =>
    typeof tag === "string" ? (aliases.get(tag) ?? tag) : tag,
  );
}

const templateCache = new Map<string, Template[]>();
function renderLiquid(body: string, ctx: Record<string, unknown>): string {
  let compiled = templateCache.get(body);
  if (!compiled) {
    compiled = engine.parse(body);
    if (templateCache.size >= 256) {
      const oldest = templateCache.keys().next().value;
      if (oldest !== undefined) templateCache.delete(oldest);
    }
    templateCache.set(body, compiled);
  }
  return engine.renderSync(compiled, ctx);
}

for (const name of ["include", "render", "layout", "extends"])
  engine.registerTag(name, {
    parse() {
      throw Error("File and partial loading is not allowed");
    },
    render() {
      return "";
    },
  });
engine.registerFilter("json", (value) => JSON.stringify(value));
engine.registerFilter("yaml", (v) => YAML.stringify(v).trimEnd());
export const defaultTemplate = `mixed-port: 7890
mode: rule
log-level: warning
allow-lan: false
dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver:
    - https://1.1.1.1/dns-query
proxies:
{{ proxies | yaml | indent: 2 }}
proxy-groups:
  - name: Proxy
    type: select
    proxies:
{{ choices | yaml | indent: 6 }}
rules:
  - IP-CIDR,127.0.0.0/8,DIRECT
  - IP-CIDR,10.0.0.0/8,DIRECT
  - IP-CIDR,172.16.0.0/12,DIRECT
  - IP-CIDR,192.168.0.0/16,DIRECT
  - MATCH,Proxy
`;
engine.registerFilter("indent", (v, n) => {
  const width = Number(n);
  if (!Number.isInteger(width) || width < 0 || width > 64)
    throw Error("Indent must be between 0 and 64 spaces");
  const pad = " ".repeat(width);
  return pad + String(v).replaceAll("\n", "\n" + pad);
});
export const defaultSingBoxTemplate = `{
  "log": {"level": "warn"},
  "dns": {"servers": [{"type": "https", "tag": "cloudflare", "server": "1.1.1.1"}], "final": "cloudflare"},
  "inbounds": [{"type": "tun", "tag": "tun-in", "address": ["172.19.0.1/30"], "auto_route": true}],
  "outbounds": [
    {"type": "direct", "tag": "DIRECT"},
    {"type": "selector", "tag": "Proxy", "outbounds": {{ choices | json }}}
    {% for node in nodes %}, {{ node | json }}{% endfor %}
  ],
  "route": {
    "auto_detect_interface": true,
    "default_domain_resolver": "cloudflare",
    "rules": [
      {"action": "sniff"},
      {"protocol": "dns", "action": "hijack-dns"},
      {"ip_is_private": true, "outbound": "DIRECT"}
    ],
    "final": "Proxy"
  }
}`;

export function seedTemplate(s: Store) {
  for (const [format, body] of [
    ["mihomo", defaultTemplate],
    ["sing-box", defaultSingBoxTemplate],
  ]) {
    if (!s.list("template").some((t) => t.format === format && t.builtin))
      s.put("template", {
        name: "Simple",
        body,
        published: true,
        format,
        builtin: true,
      });
  }
}
type RenderMode =
  "live" | "admin-preview" | "portal-preview" | "assigned-preview";

function isPortalPreview(mode: RenderMode) {
  return mode === "portal-preview" || mode === "assigned-preview";
}

function proxies(
  s: Store,
  u: Entity,
  mode: RenderMode,
  format: TemplateFormat,
) {
  const nodes = subscriptionNodes(s, u);
  const names = new Set(nodes.map((n) => n.name));
  if (names.size !== nodes.length)
    throw Error("Authorized nodes have duplicate display names");
  const literalNames = new Map<string, string>();
  const vpnToken = mode === "live" ? s.secrets(u.id).vpnToken : "REDACTED";
  const vlessUuid =
    mode === "live"
      ? deriveVlessUuid(vpnToken)
      : "00000000-0000-0000-0000-000000000000";
  const rows = nodes.map((n, i) => {
    let name = n.name;
    const simulated = isPortalPreview(mode);
    if (simulated) {
      name = `Preview input ${i + 1}`;
      if (mode === "assigned-preview") {
        while (names.has(name)) name += " (simulated)";
        literalNames.set(n.name, name);
      }
    }
    const server = simulated ? `node-${i + 1}.invalid` : n.address;
    if (nodeProtocol(n) === "vless-reality") {
      const target =
        typeof n.realityTarget === "string" && n.realityTarget
          ? n.realityTarget
          : DEFAULT_REALITY_CANDIDATES[0];
      const fp =
        typeof n.fingerprint === "string" && n.fingerprint
          ? n.fingerprint
          : DEFAULT_REALITY_FINGERPRINT;
      const publicKey =
        typeof n.realityPublicKey === "string" ? n.realityPublicKey : "";
      const shortId =
        typeof n.realityShortId === "string" ? n.realityShortId : "";
      if (format === "sing-box") {
        return {
          name,
          tag: name,
          type: "vless",
          server,
          server_port: simulated ? 443 : n.port,
          uuid: vlessUuid,
          flow: "xtls-rprx-vision",
          packet_encoding: "xudp",
          tls: {
            enabled: true,
            server_name: simulated ? server : target,
            utls: {
              enabled: true,
              fingerprint: fp,
            },
            reality: {
              enabled: true,
              public_key: simulated ? "REDACTED" : publicKey,
              short_id: simulated ? "REDACTED" : shortId,
            },
          },
        };
      }
      return {
        name,
        type: "vless",
        server,
        port: simulated ? 443 : n.port,
        uuid: vlessUuid,
        network: "tcp",
        tls: true,
        udp: true,
        flow: "xtls-rprx-vision",
        "packet-encoding": "xudp",
        servername: simulated ? server : target,
        "client-fingerprint": fp,
        "reality-opts": {
          "public-key": simulated ? "REDACTED" : publicKey,
          "short-id": simulated ? "REDACTED" : shortId,
        },
      };
    }
    const pinned = hasPinnedTls(n);
    const ech = hasEch(n);
    if (format === "sing-box") {
      const tls = pinned
        ? {
            enabled: true,
            server_name: simulated ? server : n.sni,
            insecure: false,
            certificate_public_key_sha256: [
              simulated ? "REDACTED" : n.certSpkiSha256,
            ],
            ...(ech
              ? {
                  ech: {
                    enabled: true,
                    config: simulated
                      ? ["REDACTED"]
                      : [
                          "-----BEGIN ECH CONFIGS-----",
                          n.echConfig,
                          "-----END ECH CONFIGS-----",
                        ],
                  },
                }
              : {}),
          }
        : { enabled: true, insecure: true };
      return {
        name,
        tag: name,
        type: "hysteria2",
        server,
        ...(!simulated && n.hopping
          ? {
              server_ports: [n.hopping.replace("-", ":")],
              hop_interval: (n.hopInterval ?? 30) + "s",
            }
          : { server_port: simulated ? 443 : n.port }),
        password: vpnToken,
        tls,
        ...(n.congestion === "bbr" ? {} : { up_mbps: 1000, down_mbps: 1000 }),
      };
    }
    return {
      name,
      type: "hysteria2",
      server,
      ...(!simulated && n.hopping
        ? {
            ports: n.hopping,
            "hop-interval": n.hopInterval,
          }
        : { port: simulated ? 443 : n.port }),
      password: vpnToken,
      ...(pinned
        ? {
            sni: simulated ? server : n.sni,
            fingerprint: simulated ? "REDACTED" : n.certSha256,
            "skip-cert-verify": false,
            ...(ech
              ? {
                  "ech-opts": {
                    enable: true,
                    config: simulated ? "REDACTED" : n.echConfig,
                  },
                }
              : {}),
          }
        : { "skip-cert-verify": true }),
      udp: true,
      ...(n.congestion === "bbr"
        ? { "bbr-profile": "standard" }
        : { up: 1000, down: 1000 }),
    };
  });
  return { rows, literalNames };
}
export function render(
  s: Store,
  u: Entity,
  body: string,
  mode: RenderMode = "live",
  format: TemplateFormat = "mihomo",
) {
  if (/{%\s*(include|render|layout|extends)\b/i.test(body))
    throw Error("File and partial loading is not allowed");
  const { rows: p, literalNames } = proxies(s, u, mode, format);
  const rows = format === "sing-box" ? p.map(({ name, ...row }) => row) : p;
  const text = renderLiquid(body, {
    proxies: rows,
    choices: p.length ? p.map((p) => p.name) : ["DIRECT"],
    user: { name: isPortalPreview(mode) ? "Subscriber" : u.name },
    nodes: rows,
  });
  if (Buffer.byteLength(text) > 1024 * 1024)
    throw Error("Rendered configuration is too large");
  if (format === "sing-box") {
    const config: SingBoxConfig = JSON.parse(text);
    const object = (value: unknown) =>
      !!value && typeof value === "object" && !Array.isArray(value);
    if (
      !Array.isArray(config?.outbounds) ||
      !Array.isArray(config?.inbounds) ||
      !object(config.dns) ||
      !object(config.route) ||
      (config.endpoints !== undefined && !Array.isArray(config.endpoints))
    )
      throw Error(
        "A complete sing-box configuration requires inbounds, outbounds, DNS and routing",
      );
    const tags = new Set<string>();
    for (const outbound of [...config.outbounds, ...(config.endpoints ?? [])]) {
      if (
        typeof outbound?.tag !== "string" ||
        !outbound.tag ||
        tags.has(outbound.tag)
      )
        throw Error("Duplicate or missing outbound tag");
      tags.add(outbound.tag);
    }
    if (isPortalPreview(mode)) redactSingBoxPreview(config, tags, literalNames);
    for (const outbound of config.outbounds) {
      if (
        ["selector", "urltest"].includes(outbound.type) &&
        (!Array.isArray(outbound.outbounds) || !outbound.outbounds.length)
      )
        throw Error("Invalid sing-box outbound selection");
    }
    mapOutboundReferences(config, (tag) => {
      if (typeof tag !== "string" || !tags.has(tag))
        throw Error("Invalid sing-box outbound reference");
      return tag;
    });
    return mode === "live"
      ? text
      : JSON.stringify(redact(config, isPortalPreview(mode)), null, 2);
  }
  if (isPortalPreview(mode)) return redactPreview(text, literalNames);
  validateStructure(text);
  return text;
}
function validateMihomoObject(c: any) {
  if (
    !c ||
    typeof c !== "object" ||
    !Array.isArray(c.proxies) ||
    !Array.isArray(c["proxy-groups"]) ||
    !Array.isArray(c.rules) ||
    !c.dns ||
    typeof c.dns !== "object" ||
    Array.isArray(c.dns)
  )
    throw Error(
      "A complete mihomo configuration requires proxies, proxy-groups, rules and dns",
    );
  const names = new Set([
    "DIRECT",
    "REJECT",
    "REJECT-DROP",
    "PASS",
    "COMPATIBLE",
  ]);
  for (const item of [...c.proxies, ...c["proxy-groups"]]) {
    if (typeof item?.name !== "string" || !item.name || names.has(item.name))
      throw Error("Duplicate or missing proxy/group name");
    names.add(item.name);
  }
  for (const g of c["proxy-groups"])
    if (
      (g.proxies !== undefined &&
        (!Array.isArray(g.proxies) ||
          g.proxies.some(
            (n: unknown) => typeof n !== "string" || !names.has(n),
          ))) ||
      (!g.proxies?.length &&
        !g.use?.length &&
        !g["include-all"] &&
        !g["include-all-proxies"] &&
        !g["include-all-providers"])
    )
      throw Error(`Invalid references or empty group: ${g.name}`);
  const subRules = Object.keys(c["sub-rules"] ?? {});
  for (const rules of [c.rules, ...Object.values(c["sub-rules"] ?? {})]) {
    if (!Array.isArray(rules)) throw Error("Invalid routing rule list");
    for (const rule of rules) {
      if (typeof rule !== "string")
        throw Error("Routing rules must be strings");
      const parts = rule.split(",").map((part) => part.trim());
      const [type] = parts;
      const index = ruleTarget(parts);
      const target = parts[index];
      if (!type || index < 1 || !target)
        throw Error("Routing rule is missing a policy");
      if (
        !names.has(target) &&
        target !== "GLOBAL" &&
        !(type.toUpperCase() === "SUB-RULE" && subRules.includes(target))
      )
        throw Error(`Routing rule points to an unavailable policy: ${target}`);
    }
  }
}
export function validateStructure(text: string) {
  validateMihomoObject(
    YAML.parse(text, { uniqueKeys: true, maxAliasCount: 100 }),
  );
}
export async function validateCore(
  s: Store,
  text: string,
  format: TemplateFormat,
) {
  const dir = await mkdtemp(join(tmpdir(), "jetyet-template-"));
  try {
    const path = join(dir, format === "mihomo" ? "config.yaml" : "config.json");
    await writeFile(path, text, { mode: 0o600 });
    const args =
      format === "mihomo"
        ? [s.config.mihomoBinary, "-t", "-d", dir, "-f", path]
        : [s.config.singBoxBinary, "check", "-c", path, "-D", dir];
    let child;
    try {
      child = Bun.spawn(args, { cwd: dir, stdout: "ignore", stderr: "ignore" });
    } catch {
      throw new HttpError(503, format + " validation core is unavailable");
    }
    const timer = setTimeout(() => child.kill(), 15000);
    const code = await child.exited.finally(() => clearTimeout(timer));
    if (code !== 0)
      throw new HttpError(
        422,
        format +
          " configuration validation failed; check groups, rules and DNS settings.",
      );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export function templateGroupNames(s: Store): Set<string> {
  const names = new Set<string>();
  for (const t of s.list("template").filter((t) => t.published && t.body)) {
    try {
      const rendered = renderLiquid(t.body, {
        proxies: [],
        choices: ["DIRECT"],
        user: { name: "check" },
        nodes: [],
      });
      if (t.format === "sing-box") {
        const parsed = JSON.parse(rendered);
        for (const outbound of [
          ...(parsed.outbounds ?? []),
          ...(parsed.endpoints ?? []),
        ])
          if (typeof outbound?.tag === "string" && outbound.tag)
            names.add(outbound.tag);
        continue;
      }
      const parsed = YAML.parse(rendered, { maxAliasCount: 100 });
      if (Array.isArray(parsed?.["proxy-groups"])) {
        for (const g of parsed["proxy-groups"]) {
          if (typeof g?.name === "string" && g.name) names.add(g.name);
        }
      }
    } catch {
      // Ignore unparseable custom templates here; publish validation checks full rendering.
    }
  }
  return names;
}
