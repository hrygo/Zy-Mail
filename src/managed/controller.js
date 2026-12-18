import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readStoreLocation } from "../install/store-location.js";
import { loadInstallation, prepareInstallation } from "./install.js";
import {
  activate, deactivate, discardAbandonedInstance, hash, HEARTBEAT_LIMIT_MS, managedError, observe, recordProof,
} from "./lease.js";
import { acquireWorkerLock, managedRoot, processGone, useLeaseState } from "./local-store.js";
import { probeCoremail } from "./probe.js";
import { PROTOCOL } from "./protocol.js";
import { readTrust } from "./trust.js";

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const WORKER_ENVIRONMENT = [
  "PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR",
  "XDG_DATA_HOME", "LANG", "LC_ALL", "TZ", "LOCALAPPDATA", "APPDATA",
];
const START_FAILURES = {
  MANAGED_ACTIVATION_EVIDENCE_REQUIRED: "Coremail requires the prepared signed activation evidence",
  MANAGED_INSTALL_CHANGED: "The prepared Coremail installation changed before launch",
  MANAGED_INSTALLED_RUNTIME_CHANGED: "The prepared Coremail or dsh-mail runtime files do not match the signed closure",
  MANAGED_NODE_MISMATCH: "Coremail must run under the exact Node and SQLite capability approved for this target",
  MANAGED_PRODUCT_START_FAILED: "The verified Coremail worker could not start",
};

export function managedScope(timeoutMs, abortSignal) {
  const started = performance.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
  return {
    signal,
    check() {
      signal.throwIfAborted();
      if (performance.now() - started >= timeoutMs) throw managedError("MANAGED_TIMEOUT", "The Coremail request exceeded its deadline");
    },
  };
}

function observeState(root, request, now) {
  return useLeaseState(root, {}, state => ({
    ...observe(state, request.install.install_id, now, request), health_token: state.instance?.health_token,
    exit_pid: state.last_exit?.pid ?? null, exit_failure: state.last_exit?.failure ?? null,
    request_exit: request.activation_request_id ? state.requests[hash(request.activation_request_id)]?.last_exit : null,
  }));
}

async function health(snapshot, reference, signal) {
  const instance = snapshot?.instance;
  if (!instance || instance.phase !== "running" || !Number.isInteger(instance.port)
    || instance.port < 1 || instance.port > 65535 || !snapshot.health_token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${instance.port}/managed/health`, {
      redirect: "error",
      headers: { "x-coremail-health": snapshot.health_token },
      signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body.instance_id === instance.id && body.install_id === reference.install_id && body.version === reference.version
      && ["login_required", "authenticated"].includes(body.mailbox) ? body : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

async function readStatus(root, request, scope) {
  const { health_token, exit_pid: _exitPid, exit_failure: _failure, request_exit: _requestExit, ...snapshot } = observeState(root, request, Date.now());
  const live = await health({ instance: snapshot.instance, health_token }, request.install, scope.signal);
  return {
    state: snapshot.instance?.phase ?? "stopped",
    ...snapshot,
    health: live ? "healthy" : snapshot.instance?.phase === "running" ? "unreachable" : "offline",
    mailbox: live?.mailbox ?? null,
  };
}

function cleanOrphan(root, effects) {
  const stale = useLeaseState(root, {}, state => {
    const instance = state.instance;
    return instance && instance.heartbeat_at + HEARTBEAT_LIMIT_MS <= Date.now() ? instance.id : null;
  });
  if (!stale) return;
  const release = acquireWorkerLock(root);
  if (!release) return;
  try {
    useLeaseState(root, { write: true }, state => discardAbandonedInstance(state, stale, Date.now()));
    effects.local_write = true;
  } finally {
    release();
  }
}

function startWorker(env, root, trust, instance, receipt, mount) {
  const workerEnv = Object.fromEntries(WORKER_ENVIRONMENT.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  Object.assign(workerEnv, {
    DSH_HOME: env.DSH_HOME, COREMAIL_MANAGED_TRUST_DIR: trust.directory,
    ZYMAIL_HOME: join(root, "data", receipt.install_id), ZYMAIL_NO_CONFIG_WARNING: "1",
    ZYMAIL_POLICY_TEST: "0", ZYMAIL_PROFILE_TEST: "0",
  });
  if (trust.fixture || trust.releaseFixture) workerEnv.COREMAIL_MANAGED_FIXTURE = trust.fixture ? "1" : "release";
  if (trust.releaseFixture && trust.ca) workerEnv.NODE_EXTRA_CA_CERTS = join(trust.directory, "probe-ca.pem");
  const child = spawn(mount?.nodePath ?? process.execPath, [WORKER, instance.id, receipt.version, receipt.install_id], {
    env: workerEnv, detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", () => {}); // A missing worker is reconciled from its fenced reservation.
  child.unref();
}

async function acquire(root, request, install, scope, effects, env, trust) {
  let mount;
  if (!trust.fixture) {
    if (readStoreLocation()) {
      throw managedError("MANAGED_UPDATE_REQUIRED", "Use the Coremail shared managed interface for the existing standard installation");
    }
    const { describeManagedReleaseMount } = await import("./release.js");
    mount = await describeManagedReleaseMount(install, trust, scope.signal);
  }
  scope.check();
  cleanOrphan(root, effects);
  const input = { ...request, install_id: request.install.install_id };
  const acquired = useLeaseState(root, { write: true }, state => activate(state, input, Date.now()));
  effects.local_write = true;
  if (acquired.start) startWorker(env, root, trust, acquired.instance, install.receipt, mount);

  const watched = { ...request, activation_request_id: request.request_id };
  while (true) {
    scope.check();
    const snapshot = observeState(root, watched, Date.now());
    if (snapshot.request === "revoked" || snapshot.instance?.id !== acquired.instance.id) {
      if (snapshot.last_exit?.instance_id === acquired.instance.id && Object.hasOwn(START_FAILURES, snapshot.exit_failure)) {
        throw managedError(snapshot.exit_failure, START_FAILURES[snapshot.exit_failure]);
      }
      throw managedError("MANAGED_REQUEST_REVOKED", "The Coremail activation ended before health was confirmed");
    }
    const live = await health(snapshot, request.install, scope.signal);
    if (live && snapshot.request === "held") {
      const current = observeState(root, watched, Date.now());
      if (current.request !== "held" || current.instance?.id !== acquired.instance.id) {
        throw managedError("MANAGED_REQUEST_REVOKED", "The Coremail activation ended before it could be returned");
      }
      return { state: "running", instance: current.instance, health: "healthy", mailbox: live.mailbox,
        grant: acquired.holder.grant, expires_at: acquired.holder.expires_at, ...(mount && { dsh_mail: mount }) };
    }
    await delay(50, undefined, { signal: scope.signal });
  }
}

async function release(root, request, scope, effects) {
  scope.check();
  const result = useLeaseState(root, { write: true }, state => deactivate(state, {
    ...request, install_id: request.install.install_id,
  }, Date.now()));
  effects.local_write = true;
  if (result.stopping) {
    while (true) {
      scope.check();
      const { instance, last_exit, exit_pid, request_exit } = observeState(root, request, Date.now());
      const stop = result.last_exit ?? request_exit ?? (last_exit?.instance_id === result.instance_id ? { ...last_exit, pid: exit_pid } : null);
      if (stop) {
        if (processGone(stop.pid)) {
          const { pid: _pid, ...evidence } = stop;
          return { state: "released", revoked: result.revoked, stopped: true, last_exit: evidence };
        }
        await delay(50, undefined, { signal: scope.signal });
        continue;
      }
      if (instance?.id !== result.instance_id) {
        throw managedError("MANAGED_STOP_UNCONFIRMED", "Coremail released the grant and could not confirm the worker exit");
      }
      cleanOrphan(root, effects);
      await delay(50, undefined, { signal: scope.signal });
    }
  }
  return { state: "released", revoked: result.revoked, stopped: false, last_exit: null };
}

export async function runManaged(action, request, { env, signal, effects, loadRelease }) {
  const scope = managedScope(request.timeout_ms ?? (action === "prepare" ? 120_000 : 6_000), signal);
  scope.check();
  effects.local_read = true;
  const root = managedRoot(env.DSH_HOME);
  if (action === "status" && !request.install) {
    return { protocol: PROTOCOL, action, state: "install_reference_required" };
  }
  const trust = readTrust(env);
  if (action === "prepare") return { protocol: PROTOCOL, action,
    ...await prepareInstallation(root, request.materials_dir, trust, scope, effects, loadRelease) };
  let install;
  try {
    install = loadInstallation(root, request.install, trust);
  } catch (error) {
    if (action === "status" && error.code === "MANAGED_INSTALL_MISSING") return { protocol: PROTOCOL, action, state: "missing" };
    throw error;
  }
  let data;
  if (action === "probe") {
    effects.remote_read = true;
    await probeCoremail(install.profile, { signal: scope.signal, ca: trust.ca });
    scope.check();
    loadInstallation(root, request.install, readTrust(env));
    data = useLeaseState(root, { write: true }, state => recordProof(state, {
      owner: request.owner, install_id: request.install.install_id,
    }, Date.now()));
    effects.local_write = true;
    data.state = "reachable";
  } else if (action === "status") {
    data = await readStatus(root, request, scope);
  } else if (action === "deactivate") {
    data = await release(root, request, scope, effects);
  } else {
    data = await acquire(root, request, install, scope, effects, env, trust);
  }
  return { protocol: PROTOCOL, action, installation: install.receipt, ...data };
}
