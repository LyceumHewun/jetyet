import { rmSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import {
  DEFAULT_REALITY_FINGERPRINT,
  MIN_ECH_VERSION,
  MIN_PINNED_TLS_VERSION,
  compareHysteriaVersion,
  nodeProtocol,
} from "../shared/tls";
import { deriveVlessUuid } from "../server/crypto";
import { hasEch, hasPinnedTls } from "../server/subscriptions";
import type { Entity, Store } from "../server/db";

type CachedProbeBinary = {
  snapshotPath: string;
  snapshotDir: string | null;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  version: string;
};

const probeBinaryCache = new Map<string, CachedProbeBinary>();
const inFlightPrepare = new Map<string, Promise<CachedProbeBinary>>();
const ownedSnapshotDirs = new Set<string>();
let cleanupRegistered = false;

function registerProbeCacheCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on("exit", () => {
    for (const dir of ownedSnapshotDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    ownedSnapshotDirs.clear();
    probeBinaryCache.clear();
  });
}

async function checkBinaryVersion(binaryPath: string): Promise<string> {
  const proc = Bun.spawn([binaryPath, "version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const outPromise = new Response(proc.stdout).text();
  const errPromise = new Response(proc.stderr).text();
  const timedOut = await Promise.race([
    proc.exited.then(() => false),
    Bun.sleep(5000).then(() => true),
  ]);
  if (timedOut) {
    await stopChild(proc);
    await Promise.allSettled([outPromise, errPromise]);
    throw Error(
      "Timed out checking management host Hysteria 2 binary version",
    );
  }
  const [out] = await Promise.all([outPromise, errPromise]);
  const match = proc.exitCode === 0 ? out.match(/\bv2\.\d+\.\d+\b/) : null;
  if (!match)
    throw Error("Unable to determine management host Hysteria 2 binary version");
  const version = match[0];
  if (compareHysteriaVersion(version, MIN_PINNED_TLS_VERSION) < 0)
    throw Error(
      "Management host Hysteria 2 binary must be v2.6.4 or later to probe pinned nodes",
    );
  return version;
}

function assertEchVersion(version: string, ech: boolean) {
  if (ech && compareHysteriaVersion(version, MIN_ECH_VERSION) < 0)
    throw Error(
      "Management host Hysteria 2 binary must be v2.12.3 or later to probe ECH nodes",
    );
}

async function preparePinnedProbeBinary(
  binary: string,
  ech: boolean,
): Promise<string> {
  const located = binary.includes("/") ? binary : Bun.which(binary);
  if (!located) throw Error("Management host Hysteria 2 binary was not found");
  const resolved = await realpath(located);
  const st = await stat(resolved);
  const cached = probeBinaryCache.get(resolved);
  if (
    cached &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.size === st.size &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs
  ) {
    let exists = false;
    try {
      await stat(cached.snapshotPath);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      probeBinaryCache.delete(resolved);
    }
    if (exists) {
      assertEchVersion(cached.version, ech);
      return cached.snapshotPath;
    }
  }

  let pending = inFlightPrepare.get(resolved);
  if (!pending) {
    pending = (async () => {
      registerProbeCacheCleanup();
      const snapshotDir = await mkdtemp(join(tmpdir(), "jetyet-probe-bin-"));
      const snapshot = join(snapshotDir, "hysteria");
      let snapshotPath = resolved;
      let ownedDir: string | null = null;
      let version: string;
      try {
        try {
          await copyFile(resolved, snapshot);
          await chmod(snapshot, 0o500);
          version = await checkBinaryVersion(snapshot);
          snapshotPath = snapshot;
          ownedDir = snapshotDir;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          const message = err instanceof Error ? err.message : "";
          const isNoExec =
            code === "EACCES" ||
            code === "EPERM" ||
            /EACCES|permission denied/i.test(message);
          await rm(snapshotDir, { recursive: true, force: true }).catch(
            () => {},
          );
          if (!isNoExec) throw err;
          version = await checkBinaryVersion(resolved);
        }
      } catch (err) {
        await rm(snapshotDir, { recursive: true, force: true }).catch(
          () => {},
        );
        throw err;
      }

      if (ownedDir) ownedSnapshotDirs.add(ownedDir);
      const entry: CachedProbeBinary = {
        snapshotPath,
        snapshotDir: ownedDir,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        version,
      };
      probeBinaryCache.set(resolved, entry);
      return entry;
    })().finally(() => {
      inFlightPrepare.delete(resolved);
    });
    inFlightPrepare.set(resolved, pending);
  }

  const entry = await pending;
  assertEchVersion(entry.version, ech);
  return entry.snapshotPath;
}

async function waitForPort(
  port: number,
  child: ReturnType<typeof Bun.spawn>,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return;
    const ready = await new Promise<boolean>((resolve) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      const done = (ok: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(ok);
      };
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
      sock.setTimeout(100, () => done(false));
    });
    if (ready || child.exitCode !== null) return;
    await Bun.sleep(50);
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", res);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((res) => server.close(() => res()));
  return port;
}
async function stopChild(child: ReturnType<typeof Bun.spawn>) {
  if (child.exitCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(3000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill(9);
    await child.exited;
  }
}
async function probeVlessNode(s: Store, n: Entity) {
  const target = typeof n.realityTarget === "string" ? n.realityTarget : "";
  const publicKey =
    typeof n.realityPublicKey === "string" ? n.realityPublicKey : "";
  const shortId = typeof n.realityShortId === "string" ? n.realityShortId : "";
  if (!target || !publicKey || !shortId)
    throw Error("VLESS REALITY settings are incomplete");
  const fingerprint =
    typeof n.fingerprint === "string" && n.fingerprint
      ? n.fingerprint
      : DEFAULT_REALITY_FINGERPRINT;
  const located = s.config.xrayBinary.includes("/")
    ? s.config.xrayBinary
    : Bun.which(s.config.xrayBinary);
  if (!located) throw Error("Management host Xray binary was not found");
  const dir = await mkdtemp(join(tmpdir(), "jetyet-probe-"));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const path = join(dir, "config.json");
    let port = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      port = await freePort();
      await writeFile(
        path,
        JSON.stringify({
          log: { loglevel: "none" },
          inbounds: [
            {
              tag: "socks-in",
              listen: "127.0.0.1",
              port,
              protocol: "socks",
              settings: { udp: false },
            },
          ],
          outbounds: [
            {
              tag: "proxy",
              protocol: "vless",
              settings: {
                vnext: [
                  {
                    address: n.address,
                    port: n.port,
                    users: [
                      {
                        id: deriveVlessUuid(s.secrets(n.id).probeToken),
                        encryption: "none",
                        flow: "xtls-rprx-vision",
                      },
                    ],
                  },
                ],
              },
              streamSettings: {
                network: "tcp",
                security: "reality",
                realitySettings: {
                  fingerprint,
                  serverName: target,
                  publicKey,
                  shortId,
                },
              },
            },
          ],
        }),
        { mode: 0o600 },
      );
      child = Bun.spawn([located, "run", "-config", path], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await waitForPort(port, child);
      if (child.exitCode === null) break;
      await stopChild(child);
      child = undefined;
      if (attempt === 1) throw Error("Probe client exited");
    }
    let ok = false;
    for (let i = 0; i < 5; i++) {
      if (i > 0) await Bun.sleep(700);
      if (!child || child.exitCode !== null) throw Error("Probe client exited");
      const req = Bun.spawn(
        [
          "curl",
          "--fail",
          "--silent",
          "--show-error",
          "--max-time",
          "8",
          "--socks5-hostname",
          "127.0.0.1:" + port,
          "--noproxy",
          "",
          s.config.probeUrl,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      if ((await req.exited) === 0) {
        ok = true;
        break;
      }
    }
    if (!ok) throw Error("Proxy HTTPS probe failed");
  } finally {
    if (child) await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
}

export async function probeNode(s: Store, n: Entity) {
  if (nodeProtocol(n) === "vless-reality") return probeVlessNode(s, n);
  const pinned = hasPinnedTls(n);
  const ech = hasEch(n);
  const dir = await mkdtemp(join(tmpdir(), "jetyet-probe-"));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const executable = pinned
      ? await preparePinnedProbeBinary(s.config.hysteriaBinary, ech)
      : s.config.hysteriaBinary;
    const path = join(dir, "config.yaml"),
      address = n.address.includes(":") ? `[${n.address}]` : n.address;
    const tls = pinned
      ? {
          sni: n.sni,
          insecure: true,
          pinSHA256: n.certSha256,
          ...(ech ? { ech: n.echConfig } : {}),
        }
      : { insecure: true };
    let port = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      port = await freePort();
      await writeFile(
        path,
        YAML.stringify({
          server: `${address}:${n.port}`,
          auth: s.secrets(n.id).probeToken,
          tls,
          socks5: { listen: `127.0.0.1:${port}` },
        }),
        { mode: 0o600 },
      );
      child = Bun.spawn([executable, "client", "-c", path], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await waitForPort(port, child);
      if (child.exitCode === null) break;
      await stopChild(child);
      child = undefined;
      if (attempt === 1) throw Error("Probe client exited");
    }
    let ok = false;
    for (let i = 0; i < 5; i++) {
      if (i > 0) await Bun.sleep(700);
      if (!child || child.exitCode !== null) throw Error("Probe client exited");
      const req = Bun.spawn(
        [
          "curl",
          "--fail",
          "--silent",
          "--show-error",
          "--max-time",
          "8",
          "--socks5-hostname",
          "127.0.0.1:" + port,
          "--noproxy",
          "",
          s.config.probeUrl,
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      if ((await req.exited) === 0) {
        ok = true;
        break;
      }
    }
    if (!ok) throw Error("Proxy HTTPS probe failed");
  } finally {
    if (child) await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
}
