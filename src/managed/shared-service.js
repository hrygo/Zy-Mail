import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { assertWindowsStoreAccess, canonicalStoreDirectory, STORE_ID } from "../install/store-location.js";
import { hasUpgradeGate } from "../install/upgrade-gate.js";
import { hash, managedError } from "./lease.js";
import { acquireWorkerLock, privateDirectory, processGone, trustedPath, useStoredState, waitForManagedState } from "./local-store.js";

export const SHARED_SERVICE_DIRECTORY = ".coremail-service";
const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;
const SETUP_TTL = 5 * 60_000;
const RETRY_WINDOW = 24 * 60 * 60_000;
const POLL_MS = 25;
const MAX_REQUESTS = 4096;
const LAUNCH_ERRORS = new Set([
  "MANAGED_PRODUCT_START_FAILED", "MANAGED_INSTALLED_RUNTIME_CHANGED",
  "MANAGED_ACTIVATION_EVIDENCE_REQUIRED", "MANAGED_NODE_MISMATCH", "MANAGED_INSTALL_CHANGED",
]);

export function sharedHoldKey({ owner, request_id, kind }) {
  return hash(JSON.stringify([owner.host_installation_id, owner.profile_id, owner.session_id, owner.generation, kind, request_id]));
}

export function sharedConnectionKey(owner) {
  return hash(JSON.stringify([owner.host_installation_id, owner.profile_id]));
}

function deadline(timeout = DEFAULT_TIMEOUT, caller) {
  const expiry = AbortSignal.timeout(Math.min(MAX_TIMEOUT, Math.max(1, timeout)));
  const signal = caller ? AbortSignal.any([caller, expiry]) : expiry;
  return { caller, signal };
}

function pendingHolds(state, now) {
  return Object.values(state.holds).filter(hold => !hold.revoked && hold.instanceId === state.instance?.id && hold.expiresAt > now);
}

function nativeUnavailable() {
  return managedError("MANAGED_INSTANCE_CONFLICT", "Another Coremail service still owns this data directory");
}

function maintenance() {
  return managedError("MANAGED_MAINTENANCE", "The Coremail data directory is under maintenance");
}

export function createSharedService({ installation, launch, clock = Date.now, isProcessGone = processGone }) {
  const { dataHome, runtimeId, storeId } = installation;
  if (!STORE_ID.test(storeId) || (runtimeId !== undefined && !/^[a-f0-9]{64}$/u.test(runtimeId))
    || canonicalStoreDirectory(dataHome) !== dataHome) {
    throw managedError("MANAGED_INSTALLATION_CONFLICT", "Coremail could not bind the service to the installed data directory");
  }
  const controlRoot = join(dataHome, SHARED_SERVICE_DIRECTORY);
  const upgrading = () => hasUpgradeGate(join(dataHome, "data"));
  const initial = () => ({ schema: 1, storeId, generation: 0, instance: null, holds: {} });
  let windowsAccessVerified = false;

  function verifyControlAccess() {
    if (!windowsAccessVerified && process.platform === "win32") {
      assertWindowsStoreAccess([controlRoot]);
      windowsAccessVerified = true;
    }
  }

  function update(write, operation) {
    if (write) privateDirectory(controlRoot);
    else if (!trustedPath(controlRoot, { directory: true, privateDirectory: true, missing: true })) return operation(initial(), clock());
    verifyControlAccess();
    return useStoredState(controlRoot, { write, file: "shared-state.sqlite3", initial }, state => {
      if (state.schema !== 1 || state.storeId !== storeId) {
        throw managedError("MANAGED_INSTALLATION_CONFLICT", "The Coremail service belongs to another installation");
      }
      const now = clock();
      if (state.transition && isProcessGone(state.transition.pid)) delete state.transition;
      const current = state.instance;
      if (current && current.phase !== "exited") {
        if (current.pid !== null && isProcessGone(current.pid)) {
          current.failure ??= current.phase === "starting" ? "MANAGED_PRODUCT_START_FAILED" : null;
          current.phase = "exited";
          current.stoppedAt = now;
        } else if (current.pid === null && now >= current.startDeadline) {
          current.failure = "MANAGED_PRODUCT_START_FAILED";
          current.phase = "exited";
          current.stoppedAt = now;
        } else if (current.mode === "on_demand" && pendingHolds(state, now).length === 0) {
          current.phase = "stopping";
        }
      }
      if (write) {
        for (const [key, hold] of Object.entries(state.holds)) {
          if (hold.retainUntil <= now) delete state.holds[key];
        }
      }
      const result = operation(state, now);
      if (write && state.instance?.mode === "on_demand" && ["starting", "running"].includes(state.instance.phase)
        && pendingHolds(state, now).length === 0) state.instance.phase = "stopping";
      return result;
    });
  }

  function completed(instance) {
    return !instance || (instance.phase === "exited" && (instance.pid === null || isProcessGone(instance.pid)));
  }

  function writerAvailable() {
    const release = acquireWorkerLock(controlRoot);
    if (!release) return false;
    release();
    return true;
  }

  function startInstance(state, mode, pid, now) {
    state.generation = (state.generation ?? 0) + 1;
    state.instance = { id: randomUUID(), generation: state.generation, runtimeId, mode, pid, startDeadline: now + MAX_TIMEOUT, phase: "starting", failure: null };
    return state.instance;
  }

  function reserve(input) {
    if (!runtimeId) throw nativeUnavailable();
    const key = sharedHoldKey(input);
    const fingerprint = hash(JSON.stringify([input.lease_ms ?? null, runtimeId, input.proof ?? null, input.renew_grant ?? null]));
    return update(true, (state, now) => {
      if (state.transition || upgrading()) throw maintenance();
      const existing = state.holds[key];
      if (existing) {
        if (existing.fingerprint !== null && existing.fingerprint !== fingerprint) {
          throw managedError("MANAGED_REQUEST_CONFLICT", "The Coremail request inputs changed");
        }
        if (existing.revoked || existing.instanceId !== state.instance?.id || existing.expiresAt <= now) {
          throw managedError("MANAGED_REQUEST_REVOKED", "The Coremail request ended");
        }
        return { instance: state.instance, start: false };
      }
      let instance = state.instance;
      const start = completed(instance);
      if (start) {
        if (!launch) throw managedError("MANAGED_PRODUCT_START_FAILED", "The Coremail runtime has no on-demand launcher");
        if (!writerAvailable()) throw nativeUnavailable();
        instance = startInstance(state, "on_demand", null, now);
      } else if (instance.runtimeId !== runtimeId) {
        throw managedError("MANAGED_UPDATE_REQUIRED", "The running Coremail release is different");
      } else if (instance.phase === "stopping" || instance.phase === "exited") {
        return null;
      }
      if (Object.keys(state.holds).length >= MAX_REQUESTS) {
        throw managedError("MANAGED_CAPACITY", "Coremail reached its pending request limit");
      }
      const expiresAt = now + (input.kind === "setup" ? SETUP_TTL : MAX_TIMEOUT);
      state.holds[key] = { fingerprint, instanceId: instance.id, kind: input.kind, expiresAt,
        connection: sharedConnectionKey(input.owner),
        ready: false, retainUntil: expiresAt + RETRY_WINDOW, revoked: false, stoppedByRelease: false };
      return { instance, start };
    });
  }

  function publishLaunch(instance, pid, failure) {
    update(true, (state, now) => {
      const current = state.instance;
      if (current?.id !== instance.id || current.phase === "exited") return;
      if (failure) {
        current.phase = "exited";
        current.failure = LAUNCH_ERRORS.has(failure) ? failure : "MANAGED_PRODUCT_START_FAILED";
        current.stoppedAt = now;
      } else if (current.pid === null) {
        current.pid = pid;
      } else if (current.pid !== pid) {
        throw nativeUnavailable();
      }
    });
  }

  function connected(input, instance) {
    const key = sharedHoldKey(input);
    return update(true, (state, now) => {
      if (state.transition || upgrading()) throw maintenance();
      const current = state.instance;
      if (current?.id === instance.id && current.failure) {
        throw managedError(current.failure, "The verified Coremail service could not start");
      }
      const hold = state.holds[key];
      if (current?.id !== instance.id || current.phase === "exited" || !hold || hold.revoked || hold.expiresAt <= now) {
        throw managedError("MANAGED_REQUEST_REVOKED", "The Coremail request ended before readiness was confirmed");
      }
      if (current.phase !== "running") return null;
      if (!hold.ready) {
        hold.ready = true;
        if (hold.kind === "connection") hold.expiresAt = now + input.lease_ms;
        hold.retainUntil = hold.expiresAt + RETRY_WINDOW;
      }
      return { store_id: storeId, instance_id: current.id, service_mode: current.mode, expires_at: hold.expiresAt };
    });
  }

  function revoke(input) {
    const key = sharedHoldKey(input);
    return update(true, (state, now) => {
      const hold = state.holds[key];
      if (!hold) {
        if (Object.keys(state.holds).length < MAX_REQUESTS) {
          state.holds[key] = { fingerprint: null, instanceId: null, revoked: true, expiresAt: now, retainUntil: now + RETRY_WINDOW };
        }
        return { stop_state: "not_owned", revoked: false };
      }
      if (hold.instanceId === null) return { stop_state: "not_owned", revoked: false };
      hold.revoked = true;
      const instance = state.instance;
      if (instance?.id !== hold.instanceId || completed(instance)) {
        return { stop_state: hold.stoppedByRelease ? "stopped" : "not_owned", revoked: true };
      }
      if (instance.mode === "standalone" || pendingHolds(state, now).length > 0) {
        return { stop_state: "still_in_use", revoked: true };
      }
      if (instance.phase !== "exited") instance.phase = "stopping";
      hold.stoppedByRelease = true;
      return { stop_state: "stopping", revoked: true };
    });
  }

  async function acquireService(input, caller) {
    const scope = deadline(input.timeout_ms, caller);
    const waitForState = operation => waitForManagedState(operation, scope.signal);
    try {
      let reserved;
      while (!reserved) {
        reserved = await waitForState(() => reserve(input));
        if (!reserved) await delay(POLL_MS, undefined, { signal: scope.signal });
      }
      if (reserved.start) {
        let pid = null;
        let failure;
        try {
          const launched = launch({ instance_id: reserved.instance.id });
          if (!Number.isSafeInteger(launched) || launched <= 0) throw managedError("MANAGED_PRODUCT_START_FAILED", "The Coremail worker could not start");
          pid = launched;
        } catch (error) {
          failure = error.code ?? "MANAGED_PRODUCT_START_FAILED";
        }
        await waitForState(() => publishLaunch(reserved.instance, pid, failure));
      }
      while (true) {
        const result = await waitForState(() => connected(input, reserved.instance));
        scope.signal.throwIfAborted();
        if (result) return result;
        await delay(POLL_MS, undefined, { signal: scope.signal });
      }
    } catch (error) {
      if (!scope.signal.aborted) throw error;
      revoke(input);
      throw scope.caller?.aborted
        ? managedError("MANAGED_CANCELED", "The Coremail request was cancelled")
        : managedError("MANAGED_TIMEOUT", "The Coremail request exceeded its deadline");
    }
  }

  async function releaseService(input, caller) {
    const { signal } = deadline(input.timeout_ms, caller);
    let result = revoke(input);
    while (!signal.aborted && result.stop_state === "stopping") {
      try { await delay(POLL_MS, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
      result = revoke(input);
    }
    return result;
  }

  function readStopEvidence(input) {
    return update(false, (state, now) => {
      const hold = state.holds[sharedHoldKey(input)];
      if (!hold?.stoppedByRelease || !hold.instanceId
        || (state.instance?.id === hold.instanceId && !completed(state.instance))) return null;
      const stopped_at = state.instance?.id === hold.instanceId ? state.instance.stoppedAt ?? now : now;
      return { instance_id: hold.instanceId, stopped_at };
    });
  }

  function readServiceStatus(input) {
    return update(false, (state, now) => {
      const current = state.instance;
      const holders = current?.phase === "running" || current?.phase === "starting" ? pendingHolds(state, now) : [];
      const requested = input && state.holds[sharedHoldKey(input)];
      return {
        store_id: storeId,
        state: state.transition || upgrading() ? "maintenance"
          : !current || completed(current) ? "stopped" : current.phase === "exited" ? "stopping" : current.phase,
        instance_id: current?.id ?? null,
        generation: current?.generation ?? null,
        service_mode: current?.mode ?? null,
        holders: holders.length,
        connection_holders: holders.filter(hold => hold.kind === "connection").length,
        request: requested ? holders.includes(requested) ? "held" : "revoked" : "unknown",
      };
    });
  }

  function beginTransition(kind) {
    const id = randomUUID();
    update(true, state => {
      if (state.transition) throw maintenance();
      state.transition = { id, kind, pid: process.pid, allowNative: false };
      const current = state.instance;
      if (current && current.phase !== "exited" && (kind === "upgrade" || current.mode === "on_demand")) {
        current.phase = "stopping";
      }
    });
    return {
      async drain(signal = AbortSignal.timeout(DEFAULT_TIMEOUT)) {
        update(true, state => {
          if (state.transition?.id !== id) throw maintenance();
          const current = state.instance;
          if (kind === "upgrade" && current && !completed(current) && current.phase !== "exited") current.phase = "stopping";
        });
        while (true) {
          signal.throwIfAborted();
          const gone = update(true, state => {
            if (state.transition?.id !== id) throw maintenance();
            const current = state.instance;
            return (kind === "native" && current?.mode === "standalone" && current.phase === "running")
              || (completed(current) && writerAvailable());
          });
          if (gone) return;
          await delay(POLL_MS, undefined, { signal });
        }
      },
      release() {
        update(true, state => {
          if (state.transition?.id === id) delete state.transition;
        });
      },
    };
  }

  async function withNativeStart(run, { stopUntrackedNative } = {}) {
    const ownsUpgrade = update(false, state => state.transition?.kind === "upgrade" && state.transition.pid === process.pid);
    if (!ownsUpgrade && upgrading()) throw maintenance();
    const transition = ownsUpgrade ? null : beginTransition("native");
    let authorization;
    try {
      // A setup workbench can start before the store has a registered instance.
      if (transition && stopUntrackedNative &&
          update(false, state => completed(state.instance) && !writerAvailable())) {
        await stopUntrackedNative();
      }
      await transition?.drain();
      authorization = update(true, state => {
        if (state.transition?.pid !== process.pid || state.transition.allowNative) throw maintenance();
        state.transition.allowNative = true;
        return state.transition.id;
      });
      return await run();
    } finally {
      if (transition) transition.release();
      else if (authorization) update(true, state => {
        if (state.transition?.id === authorization) state.transition.allowNative = false;
      });
    }
  }

  function enterRuntime({ mode, instanceId, pid = process.pid }) {
    if (!runtimeId) throw nativeUnavailable();
    privateDirectory(controlRoot);
    verifyControlAccess();
    const release = acquireWorkerLock(controlRoot);
    if (!release) throw nativeUnavailable();
    let id;
    try {
      id = update(true, (state, now) => {
        const current = state.instance;
        if (state.transition && (mode !== "standalone" || !state.transition.allowNative)) throw maintenance();
        if (mode === "standalone" && completed(current)) {
          return startInstance(state, mode, pid, now).id;
        }
        if (mode !== "on_demand" || current?.mode !== mode || current?.runtimeId !== runtimeId
          || current?.id !== instanceId || current.phase !== "starting" || (current.pid !== null && current.pid !== pid)) {
          throw nativeUnavailable();
        }
        current.pid = pid;
        return current.id;
      });
    } catch (error) {
      release();
      throw error;
    }

    let exited = false;
    return {
      instanceId: id,
      ready() {
        update(true, state => {
          if (state.instance?.id !== id || state.instance.phase !== "starting") throw nativeUnavailable();
          state.instance.phase = "running";
        });
      },
      shouldStop() {
        return update(false, state => state.instance?.id !== id || state.instance.phase === "stopping");
      },
      exit(failure) {
        if (exited) return;
        exited = true;
        try {
          update(true, (state, now) => {
            if (state.instance?.id !== id) return;
            state.instance.phase = "exited";
            state.instance.stoppedAt = now;
            state.instance.failure = failure ? LAUNCH_ERRORS.has(failure) ? failure : "MANAGED_PRODUCT_START_FAILED" : null;
          });
        } finally { release(); }
      },
    };
  }

  return { acquireService, releaseService, readServiceStatus, readStopEvidence, enterRuntime,
    beginUpgradeDrain: () => beginTransition("upgrade"), withNativeStart, useSharedState: update };
}
