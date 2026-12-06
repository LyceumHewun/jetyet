import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
export const token = () => randomBytes(32).toString("base64url");
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function same(a: string, b: string) {
  return timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
}
export function deriveVlessUuid(vpnToken: string): string {
  const bytes = createHash("sha256")
    .update("jetyet:vless:uuid:v1:")
    .update(vpnToken)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
export function generateRealityKeyPair(): {
  privateKey: string;
  publicKey: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey: privDer.subarray(privDer.length - 32).toString("base64url"),
    publicKey: pubDer.subarray(pubDer.length - 32).toString("base64url"),
  };
}
export function generateRealityShortId(): string {
  return randomBytes(8).toString("hex");
}
export function vault(key: string) {
  const bytes = Buffer.from(key, "hex");
  return {
    seal(value: string) {
      const iv = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", bytes, iv);
      const encrypted = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
        "base64",
      );
    },
    open(value: string) {
      const b = Buffer.from(value, "base64"),
        decipher = createDecipheriv("aes-256-gcm", bytes, b.subarray(0, 12));
      decipher.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([
        decipher.update(b.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
