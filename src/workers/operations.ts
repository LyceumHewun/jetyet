import {
  deploymentOptionsSchema,
  deploymentRequestSchema,
  deploymentVersionSchema,
  nodeProtocol,
  type DeploymentOptions,
  type HysteriaDeploymentOptions,
  type VlessDeploymentOptions,
} from "../shared/schemas";
import { loadWorkerConfig } from "../server/config";
import { digest } from "../server/crypto";
import { storage, strip, type Entity, type Store } from "../server/db";
import {
  controlledProbeScript,
  deploymentScript,
  detectionScript,
  nodeDeploymentOptions,
  nodeVerifiedRevision,
  removeScript,
  serverConfig,
  validateDeploymentVersion,
} from "../server/deployment";
import { safeError } from "../server/errors";
import { execute, withHost } from "../server/ssh";
import { beat, claim, finish, queueXraySync, type Task } from "../server/tasks";
import {
  XRAY_SERVICE,
  xrayBaseConfigHash,
  xrayDetectionScript,
} from "../server/xray";

type LiveAttestation = {
  certSha256: string;
  certSpkiSha256: string;
  echConfig: string;
  configHash: string;
  version: string;
  deploymentId: string;
};

function extractSecurityFields(
  options: HysteriaDeploymentOptions,
  actual: Record<string, unknown>,
) {
  const pinned = options.tlsSecurity === "pinned";
  return {
    certSha256:
      pinned && typeof actual.certSha256 === "string" ? actual.certSha256 : "",
    certSpkiSha256:
      pinned && typeof actual.certSpkiSha256 === "string"
        ? actual.certSpkiSha256
        : "",
    echConfig:
      options.ech && typeof actual.echConfig === "string"
        ? actual.echConfig
        : "",
    deploymentId:
      typeof actual.deploymentId === "string" ? actual.deploymentId : "",
  };
}

function extractAttestation(
  options: HysteriaDeploymentOptions,
  actual: Record<string, unknown>,
): LiveAttestation | null {
  if (actual.runtimeFresh !== true || actual.liveTlsVerified !== true)
    return null;
  if (
    typeof actual.configHash !== "string" ||
    typeof actual.version !== "string"
  )
    return null;
  const fields = extractSecurityFields(options, actual);
  if (
    options.tlsSecurity === "pinned" &&
    (!fields.certSha256 || !fields.certSpkiSha256)
  )
    return null;
  if (options.ech && !fields.echConfig) return null;
  return {
    ...fields,
    configHash: actual.configHash,
    version: actual.version,
  };
}

function matchesAttestation(
  options: HysteriaDeploymentOptions,
  actual: Record<string, unknown>,
  attested: LiveAttestation,
) {
  const fields = extractSecurityFields(options, actual);
  return (
    actual.configHash === attested.configHash &&
    actual.version === attested.version &&
    fields.deploymentId === attested.deploymentId &&
    fields.certSha256 === attested.certSha256 &&
    fields.certSpkiSha256 === attested.certSpkiSha256 &&
    fields.echConfig === attested.echConfig
  );
}

function matchesVlessDeployment(
  s: Store,
  node: Entity,
  actual: Record<string, unknown>,
  options: VlessDeploymentOptions,
  version: string,
): string | null {
  const resolvedTarget =
    typeof actual.detectedRealityTarget === "string" &&
    actual.detectedRealityTarget
      ? actual.detectedRealityTarget
      : typeof actual.realityTarget === "string"
        ? actual.realityTarget
        : "";
  if (!resolvedTarget) return null;
  if (options.realityTarget && options.realityTarget !== resolvedTarget)
    return null;
  const expectedHash = xrayBaseConfigHash(s, node, resolvedTarget);
  const verNumber = version.slice(1);
  const ok =
    actual.owner === "jetyet" &&
    actual.protocol === "vless-reality" &&
    actual.phase === "ready" &&
    actual.nodeId === node.id &&
    actual.hostId === node.hostId &&
    actual.address === node.address &&
    actual.port === node.port &&
    actual.tuning === options.tuning &&
    (actual.kernelTuning === true) === options.kernelTuning &&
    actual.fingerprint === options.fingerprint &&
    actual.realityTarget === resolvedTarget &&
    actual.version === version &&
    typeof actual.actualVersion === "string" &&
    actual.actualVersion.includes(verNumber) &&
    actual.configHash === expectedHash &&
    actual.actualHash === expectedHash;
  return ok ? resolvedTarget : null;
}

function matchesDeployment(
  s: Store,
  node: Entity,
  actual: Record<string, unknown>,
  options: HysteriaDeploymentOptions,
  version: string,
) {
  const expectedHash = digest(serverConfig(s, node, options));
  const actualTlsSecurity =
    actual.tlsSecurity === "pinned" ? "pinned" : "legacy";
  const actualSni = typeof actual.sni === "string" ? actual.sni : "";
  const actualEch = actual.ech === true;
  const actualEchPublicName =
    typeof actual.echPublicName === "string" ? actual.echPublicName : "";
  const legacyCertOk =
    options.tlsSecurity !== "legacy" ||
    !Array.isArray(actual.certDnsSans) ||
    actual.certDnsSans.length === 0;
  const pinnedOk =
    options.tlsSecurity !== "pinned" ||
    (typeof actual.certSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(actual.certSha256) &&
      typeof actual.certSpkiSha256 === "string" &&
      /^[A-Za-z0-9+/]{43}=$/.test(actual.certSpkiSha256) &&
      Array.isArray(actual.certDnsSans) &&
      actual.certDnsSans.includes(options.sni));
  const echNames = Array.isArray(actual.echDetectedPublicNames)
    ? actual.echDetectedPublicNames
    : typeof actual.echDetectedPublicName === "string"
      ? [actual.echDetectedPublicName]
      : [];
  const echOk =
    !options.ech ||
    (typeof actual.echConfig === "string" &&
      actual.echConfig.length > 0 &&
      echNames.length > 0 &&
      echNames.every((name) => name === options.echPublicName));
  const runtimeOk =
    actual.active !== true
      ? actual.runtimeFresh !== false && actual.liveTlsVerified !== false
      : options.tlsSecurity === "pinned"
        ? actual.runtimeFresh === true && actual.liveTlsVerified === true
        : actual.runtimeFresh !== false && actual.liveTlsVerified !== false;
  return (
    actual.owner === "jetyet" &&
    actual.phase === "ready" &&
    actual.nodeId === node.id &&
    actual.hostId === node.hostId &&
    actual.address === node.address &&
    actual.hopping === node.hopping &&
    actual.port === node.port &&
    actual.protocol === options.protocol &&
    actual.congestion === options.congestion &&
    actual.tuning === options.tuning &&
    actualTlsSecurity === options.tlsSecurity &&
    actualSni === options.sni &&
    actualEch === options.ech &&
    actualEchPublicName === options.echPublicName &&
    legacyCertOk &&
    pinnedOk &&
    echOk &&
    runtimeOk &&
    actual.version === version &&
    typeof actual.actualVersion === "string" &&
    actual.actualVersion.split(/[^\w.-]+/).includes(version) &&
    actual.configHash === expectedHash &&
    actual.actualHash === expectedHash
  );
}

function verifiedSecurityFields(
  options: HysteriaDeploymentOptions,
  actual: Record<string, unknown>,
  attested: LiveAttestation | null,
) {
  const fields = attested ?? extractSecurityFields(options, actual);
  return {
    certSha256: fields.certSha256,
    certSpkiSha256: fields.certSpkiSha256,
    echConfig: fields.echConfig,
    ...(fields.deploymentId ? { deploymentId: fields.deploymentId } : {}),
  };
}

export async function runOperation(
  s: Store,
  t: Task,
  runner?: (script: string) => Promise<string>,
) {
  const p = JSON.parse(t.payload),
    h = s.get(t.host);
  if (!h || h.deleted) throw Error("VPS removed");
  const n = p.nodeId
    ? s.get(p.nodeId)
    : s.list("node").find((n) => n.hostId === h.id);
  function checkpoint(step: number, message: string) {
    const row = s.db
      .query<{ cancel: number; owner: string }, [string]>(
        "SELECT cancel,owner FROM tasks WHERE id=?",
      )
      .get(t.id);
    if (row?.cancel) throw Error("Cancelled at safe step boundary");
    if (row?.owner !== t.owner) throw Error("Operation lease lost");
    s.db
      .query("UPDATE tasks SET step=?,updated=? WHERE id=?")
      .run(step, Date.now(), t.id);
    s.db
      .query("INSERT INTO task_logs(task,message,at) VALUES(?,?,?)")
      .run(t.id, message, Date.now());
  }
  checkpoint(0, "Inspecting remote host");
  const execRemote = async (run: (script: string) => Promise<string>) => {
    if (["deploy", "upgrade", "reapply"].includes(t.kind)) {
      if (!n || n.deleted || n.deleting) throw Error("Node removed");
      if (
        typeof p.expectedRevision === "string" &&
        p.expectedRevision &&
        nodeVerifiedRevision(s, n, h) !== p.expectedRevision
      )
        throw Error(
          "Node state changed since this operation was queued; retry with current settings",
        );
      const version = deploymentVersionSchema.parse(p.version);
      const options =
        t.kind === "deploy"
          ? deploymentOptionsSchema.parse(p)
          : t.kind === "upgrade" && "protocol" in p
            ? deploymentOptionsSchema.parse(p)
            : nodeDeploymentOptions(n);
      if (options.protocol === "vless-reality") {
        checkpoint(
          1,
          "Applying native Xray VLESS + REALITY + Vision deployment; existing connections may be interrupted",
        );
        const output = await run(
          deploymentScript(s, n, version, t.kind === "reapply", options),
        );
        let rebootRequired = false;
        for (const line of output.split("\n")) {
          if (line.trim() === "KERNEL_REBOOT_REQUIRED=1") {
            rebootRequired = true;
          } else if (
            line.startsWith("Adaptive tuning: ") ||
            line.startsWith("Selected REALITY target: ")
          )
            checkpoint(1, safeError(s, Error(line)));
        }
        checkpoint(2, "Verifying deployment");
        let actual = JSON.parse(await run(xrayDetectionScript));
        const curHost = s.get(h.id);
        const curNode = s.get(n.id);
        if (!curHost || curHost.deleted || !curNode || curNode.deleted)
          throw Error("Entity removed during deployment");
        let resolvedTarget = matchesVlessDeployment(
          s,
          curNode,
          actual,
          options,
          version,
        );
        if (!resolvedTarget || actual.active !== true)
          throw Error("Deployed configuration verification failed");
        if (
          !curNode.enabled ||
          !curHost.enabled ||
          curNode.deleting ||
          curHost.deleting
        ) {
          await run(
            `set -e\nexec 9>/run/jetyet-operation.lock\nflock -w 15 9\nsystemctl stop ${XRAY_SERVICE}\n`,
          );
          actual = JSON.parse(await run(xrayDetectionScript));
        }
        s.db
          .transaction(() => {
            const latestHost = s.get(h.id);
            const latestNode = s.get(n.id);
            if (
              !latestHost ||
              latestHost.deleted ||
              latestHost.deleting ||
              !latestNode ||
              latestNode.deleted ||
              latestNode.deleting
            )
              throw Error("Entity removed during deployment");
            resolvedTarget = matchesVlessDeployment(
              s,
              latestNode,
              actual,
              options,
              version,
            );
            if (
              !resolvedTarget ||
              actual.active !== Boolean(latestNode.enabled && latestHost.enabled)
            )
              throw Error("Deployed configuration verification failed");
            s.put(
              "node",
              {
                ...strip(latestNode),
                ...options,
                realityTarget: resolvedTarget,
                ...(typeof actual.deploymentId === "string" &&
                actual.deploymentId
                  ? { deploymentId: actual.deploymentId }
                  : {}),
                status: "ready",
                version,
                configHash: actual.configHash,
              },
              undefined,
              latestNode.id,
            );
          })
          .immediate();
        if (rebootRequired) {
          checkpoint(
            2,
            "Rebooting VPS to activate XanMod LTS (BBRv3) kernel",
          );
          await run(
            "systemd-run --on-active=2s systemctl reboot >/dev/null 2>&1 || nohup bash -c 'sleep 2 && systemctl reboot' </dev/null >/dev/null 2>&1 &",
          );
        }
      } else {
        checkpoint(
          1,
          "Applying native Hysteria 2 deployment; existing connections may be interrupted",
        );
        const output = await run(
          deploymentScript(s, n, version, t.kind === "reapply", options),
        );
        for (const line of output.split("\n")) {
          if (line.startsWith("Adaptive tuning: "))
            checkpoint(1, safeError(s, Error(line)));
        }
        checkpoint(2, "Verifying deployment");
        let actual = JSON.parse(await run(detectionScript));
        const curHost = s.get(h.id);
        const curNode = s.get(n.id);
        if (!curHost || curHost.deleted || !curNode || curNode.deleted)
          throw Error("Entity removed during deployment");
        if (
          !matchesDeployment(s, curNode, actual, options, version) ||
          actual.active !== true
        )
          throw Error("Deployed configuration verification failed");
        const needsLiveTlsProof =
          options.tlsSecurity === "pinned" || options.ech === true;
        const attested = extractAttestation(options, actual);
        if (needsLiveTlsProof && !attested)
          throw Error("Live TLS verification failed for deployment");
        if (
          !curNode.enabled ||
          !curHost.enabled ||
          curNode.deleting ||
          curHost.deleting
        ) {
          await run(
            "set -e\nexec 9>/run/jetyet-operation.lock\nflock -w 15 9\nsystemctl stop jetyet-hysteria.service\n",
          );
          actual = JSON.parse(await run(detectionScript));
        }
        s.db
          .transaction(() => {
            const latestHost = s.get(h.id);
            const latestNode = s.get(n.id);
            if (
              !latestHost ||
              latestHost.deleted ||
              latestHost.deleting ||
              !latestNode ||
              latestNode.deleted ||
              latestNode.deleting
            )
              throw Error("Entity removed during deployment");
            if (
              !matchesDeployment(s, latestNode, actual, options, version) ||
              actual.active !==
                Boolean(latestNode.enabled && latestHost.enabled) ||
              (attested && !matchesAttestation(options, actual, attested))
            )
              throw Error("Deployed configuration verification failed");
            s.put(
              "node",
              {
                ...strip(latestNode),
                ...options,
                ...verifiedSecurityFields(options, actual, attested),
                status: "ready",
                version,
                configHash: actual.configHash,
              },
              undefined,
              latestNode.id,
            );
          })
          .immediate();
      }
    } else if (t.kind === "detect") {
      if (!n || n.deleted || n.deleting)
        throw Error("Plan a node before detection");
      checkpoint(1, "Detecting platform-owned deployment");
      if (nodeProtocol(n) === "vless-reality") {
        let actual = JSON.parse(await run(xrayDetectionScript));
        const detected = deploymentRequestSchema.safeParse(actual);
        const current = () => {
          const host = s.get(t.host);
          const node = s.get(n.id);
          if (
            !host ||
            host.deleted ||
            host.deleting ||
            !node ||
            node.deleted ||
            node.deleting ||
            node.hostId !== host.id
          )
            throw Error("Entity removed during detection");
          return { node, active: Boolean(host.enabled && node.enabled) };
        };
        const planned = current();
        if (
          !detected.success ||
          detected.data.protocol !== "vless-reality" ||
          !matchesVlessDeployment(
            s,
            planned.node,
            actual,
            detected.data,
            detected.data.version,
          )
        )
          throw Error("Remote deployment does not match the planned node");
        const { version, ...options } = detected.data;
        validateDeploymentVersion(version, options);
        if (actual.active !== planned.active) {
          await run(
            `set -e\nexec 9>/run/jetyet-operation.lock\nflock -w 15 9\nsystemctl ${planned.active ? "start" : "stop"} ${XRAY_SERVICE}\n`,
          );
          actual = JSON.parse(await run(xrayDetectionScript));
        }
        s.db
          .transaction(() => {
            const latest = current();
            const resolvedTarget = matchesVlessDeployment(
              s,
              latest.node,
              actual,
              options,
              version,
            );
            if (!resolvedTarget || actual.active !== latest.active)
              throw Error("Planned node configuration changed during detection");
            s.put(
              "node",
              {
                ...strip(latest.node),
                ...options,
                realityTarget: resolvedTarget,
                ...(typeof actual.deploymentId === "string" &&
                actual.deploymentId
                  ? { deploymentId: actual.deploymentId }
                  : {}),
                status: "ready",
                version,
                configHash: actual.configHash,
              },
              undefined,
              latest.node.id,
            );
          })
          .immediate();
      } else {
        let actual = JSON.parse(await run(detectionScript));
        const detected = deploymentRequestSchema.safeParse(actual);
        const current = () => {
          const host = s.get(t.host);
          const node = s.get(n.id);
          if (
            !host ||
            host.deleted ||
            host.deleting ||
            !node ||
            node.deleted ||
            node.deleting ||
            node.hostId !== host.id
          )
            throw Error("Entity removed during detection");
          return { node, active: Boolean(host.enabled && node.enabled) };
        };
        const planned = current();
        if (
          !detected.success ||
          detected.data.protocol !== "hysteria2" ||
          !matchesDeployment(
            s,
            planned.node,
            actual,
            detected.data,
            detected.data.version,
          )
        )
          throw Error("Remote deployment does not match the planned node");
        const { version, ...options } = detected.data;
        validateDeploymentVersion(version, options);
        const needsLiveTlsProof =
          options.tlsSecurity === "pinned" || options.ech === true;
        let attested =
          actual.active === true ? extractAttestation(options, actual) : null;
        const runServiceState = async (wantActive: boolean) => {
          if (actual.active === wantActive) return;
          await run(
            `set -e\nexec 9>/run/jetyet-operation.lock\nflock -w 15 9\nsystemctl ${wantActive ? "start" : "stop"} jetyet-hysteria.service\n`,
          );
          actual = JSON.parse(await run(detectionScript));
          if (
            !matchesDeployment(s, planned.node, actual, options, version) ||
            actual.active !== wantActive
          )
            throw Error(
              wantActive
                ? "Remote deployment failed to start with verified rules"
                : "Remote deployment failed to stop",
            );
          if (wantActive) {
            const nextAttested = extractAttestation(options, actual);
            if (needsLiveTlsProof && !nextAttested)
              throw Error("Live TLS verification failed for started deployment");
            if (nextAttested) attested = nextAttested;
          }
        };
        if (needsLiveTlsProof && !attested) {
          if (actual.active === true)
            throw Error("Live TLS verification failed for running deployment");
          if (planned.active) {
            await runServiceState(true);
          } else {
            actual = JSON.parse(await run(controlledProbeScript));
            const probeAttested = extractAttestation(options, actual);
            if (
              !matchesDeployment(s, planned.node, actual, options, version) ||
              actual.active !== false ||
              !probeAttested
            )
              throw Error("Live TLS verification failed for stopped deployment");
            attested = probeAttested;
          }
        }
        await runServiceState(planned.active);
        const beforePublish = current();
        if (
          !matchesDeployment(s, beforePublish.node, actual, options, version) ||
          (attested && !matchesAttestation(options, actual, attested))
        )
          throw Error("Planned node configuration changed during detection");
        await runServiceState(beforePublish.active);
        if (
          needsLiveTlsProof &&
          (!attested || !matchesAttestation(options, actual, attested))
        )
          throw Error("Live TLS verification failed for detected deployment");
        s.db
          .transaction(() => {
            const latest = current();
            if (
              !matchesDeployment(s, latest.node, actual, options, version) ||
              actual.active !== latest.active ||
              (attested && !matchesAttestation(options, actual, attested))
            )
              throw Error("Planned node configuration changed during detection");
            s.put(
              "node",
              {
                ...strip(latest.node),
                ...options,
                ...verifiedSecurityFields(options, actual, attested),
                status: "ready",
                version,
                configHash: actual.configHash,
              },
              undefined,
              latest.node.id,
            );
          })
          .immediate();
      }
    } else if (t.kind === "host-state" || t.kind === "node-state") {
      const curHost = s.get(h.id);
      const targetNodes = p.nodeId
        ? [s.get(p.nodeId)].filter((x): x is Entity => !!x)
        : s.list("node").filter((node) => node.hostId === h.id);
      if (curHost && !curHost.deleted && !curHost.deleting) {
        for (const curNode of targetNodes) {
          if (
            curNode.deleted ||
            curNode.deleting ||
            curNode.status === "draft"
          )
            continue;
          const isVless = nodeProtocol(curNode) === "vless-reality";
          const unit = isVless ? XRAY_SERVICE : "jetyet-hysteria.service";
          checkpoint(1, `Applying administrator service state (${unit})`);
          await run(
            `set -e\nexec 9>/run/jetyet-operation.lock\nflock -w 15 9\nsystemctl ${curHost.enabled && curNode.enabled ? "start" : "stop"} ${unit}\n`,
          );
          if (isVless && curHost.enabled && curNode.enabled) {
            queueXraySync(s, curHost.id, curNode.id);
          }
        }
      }
    } else if (t.kind === "delete") {
      const target = s.get(p.entityId);
      if (!target) throw Error("Deletion target missing");
      const nodesToRemove =
        target.kind === "host"
          ? s.list("node").filter((node) => node.hostId === target.id)
          : target.kind === "node"
            ? [target]
            : [];
      checkpoint(1, "Removing platform-owned VPN service and credentials");
      for (const node of nodesToRemove) {
        await run(removeScript(node.id, nodeProtocol(node)));
      }
      checkpoint(2, "Remote cleanup confirmed");
      s.db
        .transaction(() => {
          for (const node of nodesToRemove)
            s.db.query("UPDATE entities SET deleted=1 WHERE id=?").run(node.id);
          s.db.query("UPDATE entities SET deleted=1 WHERE id=?").run(target.id);
          s.event(target.id, "deletion.completed", {
            remoteCleanup: "confirmed",
          });
        })
        .immediate();
    } else throw Error("Unknown remote operation");
    checkpoint(3, "Completed");
  };
  if (runner) await execRemote(runner);
  else
    await withHost(s, h, (c) =>
      execRemote((script) => execute(c, script, h.username !== "root", 300000)),
    );
}
if (import.meta.main) {
  const s = storage(await loadWorkerConfig()),
    owner = crypto.randomUUID();
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let active: Task | null = null;
  const heartbeat = setInterval(() => {
    beat(s, "operations");
    if (active)
      s.db
        .query("UPDATE tasks SET lease=? WHERE id=? AND owner=?")
        .run(Date.now() + 90000, active.id, owner);
  }, 10000);
  beat(s, "operations");
  while (!stopping) {
    const t = claim(s, false, owner);
    if (!t) {
      await Bun.sleep(1500);
      continue;
    }
    active = t;
    try {
      await runOperation(s, t);
      finish(s, t, "succeeded");
      s.resolveAlert(t.host, "operation-failed");
    } catch (error) {
      const cancelled = !!s.db
        .query<{ cancel: number }, [string]>(
          "SELECT cancel FROM tasks WHERE id=?",
        )
        .get(t.id)?.cancel;
      const message = cancelled
        ? "Cancelled at a safe boundary; completed changes are retained."
        : safeError(s, error);
      finish(s, t, cancelled ? "cancelled" : "failed", message);
      if (!cancelled) s.alert(t.host, "operation-failed", message);
    } finally {
      active = null;
    }
  }
  clearInterval(heartbeat);
  s.db.close();
}
