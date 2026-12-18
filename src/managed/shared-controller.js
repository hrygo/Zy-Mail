import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { installPreparedSharedRelease, ownsInstalledSetup, upgradePreparedSharedRelease } from "../install/shared-release-install.js";
import { inspectInstallation } from "../install/shared-installation.js";
import { callSharedService } from "./shared-channel.js";
import { revokeSharedConnection } from "./shared-authorization.js";
import { managedScope } from "./controller.js";
import { loadInstallation, prepareInstallation } from "./install.js";
import { hash, managedError } from "./lease.js";
import { managedRoot, privateDirectory, useStoredState, waitForManagedState } from "./local-store.js";
import { probeCoremail } from "./probe.js";
import { SHARED_PROTOCOL } from "./protocol.js";
import { hasLegacyManagedData, legacyManagedConflict } from "./shared-legacy.js";
import { createSharedService } from "./shared-service.js";
import { readSharedRelease, verifySharedCandidate } from "./shared-release.js";
import { readTrust } from "./trust.js";

const PROOF_TTL = 4 * 60_000;
const MAX_ACTIVE_PROOFS = 4096;
const WORKER_ENV = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "LOCALAPPDATA", "APPDATA",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "COREMAIL_MANAGED_FIXTURE", "COREMAIL_LOCAL_DIR"];

function activeReferenceMatches(left, right) {
  return left?.version === right?.version && left?.install_id === right?.install_id;
}

function proofBinding(owner, reference, storeId, policyId) {
  return hash(JSON.stringify([owner.host_installation_id, owner.profile_id, owner.session_id, owner.generation,
    reference.version, reference.install_id, storeId, policyId]));
}

function useProofState(root, write, run) {
  if (write) privateDirectory(root);
  return useStoredState(root, { write, file: "shared-proofs.sqlite3", initial: () => ({ proofs: {} }) }, run);
}

function saveProof(root, binding) {
  const now = Date.now();
  const proof = randomBytes(32).toString("hex");
  const expires_at = now + PROOF_TTL;
  useProofState(root, true, state => {
    for (const [key, item] of Object.entries(state.proofs)) {
      if (item.expires_at <= now) delete state.proofs[key];
    }
    if (Object.keys(state.proofs).length >= MAX_ACTIVE_PROOFS) {
      throw managedError("MANAGED_CAPACITY", "Coremail has too many outstanding connection proofs");
    }
    state.proofs[hash(proof)] = { binding, expires_at };
  });
  return { proof, expires_at };
}

function verifyProof(root, proof, binding) {
  const current = useProofState(root, false, state => state.proofs[hash(proof)]);
  if (current?.binding !== binding || current.expires_at <= Date.now()) {
    throw managedError("MANAGED_PROOF_INVALID", "The Coremail proof expired or belongs to another connection");
  }
}

function descriptor(inspection) {
  return { storeId: inspection.location.store_id, dataHome: inspection.location.data_home,
    runtimeId: inspection.active_install.install_id };
}

function startSharedWorker(verified, inspection, env, instanceId) {
  const workerEnv = Object.fromEntries(WORKER_ENV.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  workerEnv.PLAYWRIGHT_BROWSERS_PATH = join(inspection.runtime.versionDir, "browser-cache");
  workerEnv.ZYMAIL_HOME = inspection.location.data_home;
  workerEnv.ZYMAIL_NO_CONFIG_WARNING = "1";
  const child = spawn(verified.mount.nodePath, [join(verified.verified.appRoot, "src", "managed", "shared-worker.js"), instanceId], {
    detached: true, stdio: "ignore", windowsHide: true, env: workerEnv,
  });
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

function holdRequest(request) {
  const setup = Boolean(request.setup_request_id);
  const requestId = request.setup_request_id ?? request.activation_request_id;
  if (!requestId) return undefined;
  return { owner: request.owner, request_id: requestId, kind: setup ? "setup" : "connection", timeout_ms: request.timeout_ms };
}

export async function runSharedManaged(action, request, { env, signal, effects, loadRelease }) {
  const defaultTimeout = action === "begin_setup" && request.mode === "native" ? 300_000
    : (["prepare", "upgrade"].includes(action) || (action === "begin_setup" && request.candidate_install) ? 120_000 : 30_000);
  const scope = managedScope(request.timeout_ms ?? defaultTimeout, signal);
  const waitForState = operation => waitForManagedState(operation, scope.signal);
  scope.check();
  effects.local_read = true;
  const output = { protocol: SHARED_PROTOCOL, action };
  if (action === "prepare") {
    const root = managedRoot(env.DSH_HOME, SHARED_PROTOCOL);
    const prepared = await prepareInstallation(root, request.materials_dir, readTrust(env), scope, effects,
      (...args) => loadRelease(...args, { retainBrowserArchive: true }));
    const { version, install_id } = prepared.installation;
    return { ...output, ...prepared, candidate_install: { version, install_id } };
  }

  const candidate = request.candidate_install;
  if (candidate && action === "status") {
    try { loadInstallation(managedRoot(env.DSH_HOME, SHARED_PROTOCOL), candidate, readTrust(env)); }
    catch (error) {
      if (error.code === "MANAGED_INSTALL_MISSING") return { ...output, state: "missing" };
      throw error;
    }
    output.candidate_install = candidate;
  }

  let inspected = inspectInstallation();
  if (action !== "deactivate" && hasLegacyManagedData(env.DSH_HOME, inspected.location?.data_home)) {
    if (action === "status") return { ...output, state: "installation_conflict" };
    throw legacyManagedConflict();
  }
  let firstSetup = false;
  if (candidate && ["probe", "begin_setup", "upgrade"].includes(action)) {
    const root = managedRoot(env.DSH_HOME, SHARED_PROTOCOL);
    const trust = readTrust(env);
    const staged = loadInstallation(root, candidate, trust);
    const verified = await verifySharedCandidate(staged, trust, scope.signal);
    const orgPolicy = hash(JSON.stringify([staged.profile.profile_sha256, staged.profile.policy_sha256]));
    const binding = proofBinding(request.owner, candidate, null, orgPolicy);
    if (action === "probe") {
      effects.remote_read = true;
      await probeCoremail(staged.profile, { signal: scope.signal, ca: trust.ca });
      scope.check();
      effects.local_write = true;
      const receipt = await waitForState(() => saveProof(root, binding));
      return { ...output, state: "reachable", candidate_install: candidate, ...receipt };
    }
    await waitForState(() => verifyProof(root, request.proof, binding));
    scope.check();
    effects.local_write = true;
    if (action === "upgrade") {
      return { ...output, ...await upgradePreparedSharedRelease({ staged, candidate, expectedActive: request.active_install,
        trust, verified, signal: scope.signal, check: scope.check }) };
    }
    inspected = await installPreparedSharedRelease({ staged, candidate, trust, verified, signal: scope.signal });
    firstSetup = true;
  }

  const active = inspected.active_install;
  if (active) output.active_install = active;
  if (action === "status") {
    if (inspected.state === "absent") return { ...output, state: candidate ? "prepared" : "missing" };
    if (inspected.state === "conflict") return { ...output, state: "installation_conflict" };
    if (inspected.state === "update_required" || (request.active_install && !activeReferenceMatches(request.active_install, active))) {
      return { ...output, state: "update_required" };
    }
    if (!inspected.location) return { ...output, state: "setup_required" };
    const installation = descriptor(inspected);
    const service = createSharedService({ installation });
    const observed = service.readServiceStatus(holdRequest(request));
    const result = { ...output, state: observed.state, store_id: observed.store_id,
      ...(observed.service_mode && { service_mode: observed.service_mode }),
      ...(observed.instance_id && { instance_id: observed.instance_id }),
      ...(observed.generation && { instance_generation: observed.generation }),
      ...(request.owner && { request: observed.request }),
    };
    if (observed.state !== "running") return { ...result, health: "offline" };
    try {
      await callSharedService({ installation, instanceId: observed.instance_id, method: "health", signal: scope.signal });
      return { ...result, health: "healthy" };
    } catch (error) {
      scope.check();
      if (error.code !== "MANAGED_SERVICE_UNVERIFIED" && error.code !== "MANAGED_STOP_PENDING") throw error;
      return { ...result, health: "unreachable" };
    }
  }

  if (inspected.state === "conflict") {
    throw managedError("MANAGED_INSTALLATION_CONFLICT", "Coremail could not identify its existing installation");
  }
  const releasingSetup = candidate && action === "deactivate";
  if (releasingSetup && !ownsInstalledSetup(inspected.location, candidate)) {
    return { protocol: SHARED_PROTOCOL, action, state: "released", stop_state: "not_owned", revoked: false };
  }
  const targetsCurrent = activeReferenceMatches(request.active_install, active) || firstSetup || releasingSetup;
  if (inspected.state !== "matched" || !inspected.location || !targetsCurrent) {
    throw managedError("MANAGED_UPDATE_REQUIRED", "The signed Coremail shared runtime is unavailable");
  }
  const installation = descriptor(inspected);
  if (action === "deactivate") {
    const held = holdRequest(request);
    const service = createSharedService({ installation });
    effects.local_write = true;
    const disconnected = request.disconnect && revokeSharedConnection(service, held).revoked;
    const result = await service.releaseService(held, scope.signal);
    result.revoked ||= Boolean(disconnected);
    const lastExit = result.stop_state === "stopped" ? service.readStopEvidence(held) : null;
    return { protocol: SHARED_PROTOCOL, action, state: "released", ...result,
      ...(lastExit && { last_exit: lastExit }),
      ...(!lastExit && result.stop_state === "stopped" && { stop_state: "stopping" }),
    };
  }
  const verified = await readSharedRelease(inspected, { env, signal: scope.signal });
  scope.check();
  const root = managedRoot(env.DSH_HOME, SHARED_PROTOCOL);
  const service = createSharedService({
    installation, launch: ({ instance_id }) => startSharedWorker(verified, inspected, env, instance_id),
  });
  const binding = proofBinding(request.owner, active, installation.storeId, verified.policyId);
  if (action === "probe") {
    effects.remote_read = true;
    await probeCoremail(verified.approved, { signal: scope.signal, ca: verified.trust.ca });
    scope.check();
    if (verified.checkPolicy() !== verified.policyId) throw managedError("MANAGED_PROFILE_CONFLICT", "Coremail policy changed");
    effects.local_write = true;
    const receipt = await waitForState(() => saveProof(root, binding));
    return { ...output, active_install: active, state: "reachable", ...receipt };
  }

  if (!firstSetup) await waitForState(() => verifyProof(root, request.proof, binding));
  const isSetup = action === "begin_setup";
  const held = { ...request, kind: isSetup ? "setup" : "connection" };
  const rpcInput = { owner: request.owner, request_id: request.request_id,
    ...(request.renew_grant && { renew_grant: request.renew_grant }),
    ...(isSetup && request.identity_hint && { identity_hint: request.identity_hint }),
  };
  effects.local_write = true;
  try {
    const lease = await service.acquireService(held, scope.signal);
    const rpc = (method, value = null) => callSharedService({ installation, instanceId: lease.instance_id, method, value, signal: scope.signal });
    const instance = await rpc("identity");
    if (isSetup) {
      if (request.mode === "native") {
        await rpc("complete_native_setup", rpcInput);
        return { ...output, active_install: active, state: "connected", setup_request_id: request.request_id };
      }
      const setup = await rpc("issue_setup", rpcInput);
      return { ...output, active_install: active, state: "setup_required", setup_request_id: request.request_id,
        setup_url: "http://127.0.0.1:" + instance.port + "/coremail/connect#" + setup.token,
        expires_at: setup.expires_at,
      };
    }
    const grant = await rpc("issue_grant", rpcInput);
    const { mailbox } = await rpc("operate", { owner: request.owner, grant: grant.grant, operation: "status" });
    scope.check();
    return { ...output, active_install: active, state: "running", store_id: lease.store_id, service_mode: lease.service_mode,
      instance, health: "healthy", mailbox, ...grant, dsh_mail: verified.mount,
    };
  } catch (error) {
    // Reconcile this request once. Other profiles retain their own holds.
    await service.releaseService({ ...held, timeout_ms: 1 }).catch(() => {});
    throw error;
  }
}
