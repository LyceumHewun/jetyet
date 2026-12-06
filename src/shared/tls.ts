export const NODE_PROTOCOLS = ["hysteria2", "vless-reality"] as const;
export type NodeProtocol = (typeof NODE_PROTOCOLS)[number];

export const DEFAULT_HYSTERIA_VERSION = "v2.14.0";
export const DEFAULT_XRAY_VERSION = "v25.10.15";
export const DEFAULT_TLS_SNI = "bing.com";
export const DEFAULT_ECH_PUBLIC_NAME = "cloudflare-ech.com";
export const DEFAULT_REALITY_CANDIDATES = [
  "news.stanford.edu",
  "www.washington.edu",
  "developer.nvidia.com",
] as const;
export const REALITY_FINGERPRINTS = [
  "chrome",
  "firefox",
  "safari",
  "ios",
  "android",
  "edge",
  "random",
  "randomized",
] as const;
export type RealityFingerprint = (typeof REALITY_FINGERPRINTS)[number];
export const DEFAULT_REALITY_FINGERPRINT: RealityFingerprint = "chrome";

export const MIN_PINNED_TLS_VERSION = "v2.6.4";
export const MIN_BBR_VERSION = "v2.8.0";
export const MIN_ECH_VERSION = "v2.12.3";

export type TlsSecurityMode = "legacy" | "pinned";

export function nodeProtocol(node: Record<string, any>): NodeProtocol {
  return node.protocol === "vless-reality" ? "vless-reality" : "hysteria2";
}

const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ipv4Pattern = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function isValidDnsName(value: string) {
  if (
    !value ||
    value.length > 253 ||
    !value.includes(".") ||
    value.includes(":") ||
    ipv4Pattern.test(value)
  )
    return false;
  return value.split(".").every((label) => dnsLabelPattern.test(label));
}

export function compareHysteriaVersion(a: string, b: string) {
  const pa = a.slice(1).split(".").map(Number);
  const pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}
