import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

export const PROOF_MS = 30_000;
export const START_MS = 5_000;
export const HEARTBEAT_MS = 250;
export const HEARTBEAT_LIMIT_MS = 5_000;
const RETAIN_MS = 10 * 60_000;
const REQUEST_LIMIT = 2048;
const HOLDER_LIMIT = 32;
const GRANT_STORAGE = "sha256-v1";

export function managedError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function ownerKey({ profile_id, session_id, generation }) {
  return hash(JSON.stringify([profile_id, session_id, generation]));
}

function randomToken() {
  return randomBytes(32).toString("hex");
}

function grantFromProof(proof, instance, owner, requestKey) {
  return createHmac("sha256", Buffer.from(proof, "hex"))
    .update(JSON.stringify(["coremail-managed-v1:grant", instance.install_id, instance.id, owner, requestKey]))
    .digest("hex");
}

function matchesGrant(holder, storage, grant, digest) {
  if (!holder || typeof grant !== "string") return false;
  if (storage === GRANT_STORAGE) return holder.grant_sha256 === (digest ?? hash(grant));
  return storage === undefined && holder.grant === grant;
}

export function createLeaseState() {
  return { instance: null, last_exit: null, requests: {}, holders: {}, proofs: {} };
}

function validHolders(state, now) {
  return Object.values(state.holders).filter(holder => holder.expires_at > now);
}

function recordStopIfUnused(state, now) {
  if (state.instance && state.instance.phase !== "stopping" && validHolders(state, now).length === 0) {
    state.instance.phase = "stopping";
    state.instance.stopping_at = now;
  }
}

function sweep(state, now) {
  for (const [key, proof] of Object.entries(state.proofs)) {
    if (proof.expires_at <= now) delete state.proofs[key];
  }
  for (const [key, holder] of Object.entries(state.holders)) {
    if (holder.expires_at <= now) delete state.holders[key];
  }
  for (const [key, request] of Object.entries(state.requests)) {
    if (request.retain_until <= now) delete state.requests[key];
  }
  recordStopIfUnused(state, now);
}

export function recordProof(state, { owner, install_id }, now) {
  sweep(state, now);
  if (Object.keys(state.proofs).length >= REQUEST_LIMIT) {
    throw managedError("MANAGED_CAPACITY", "Coremail probe capacity is exhausted");
  }
  const proof = randomToken();
  const expires_at = now + PROOF_MS;
  state.proofs[hash(proof)] = { owner: ownerKey(owner), install_id, expires_at };
  return { proof, expires_at };
}

function checkRequestCapacity(state) {
  if (Object.keys(state.requests).length >= REQUEST_LIMIT) {
    throw managedError("MANAGED_CAPACITY", "Coremail request capacity is exhausted");
  }
}

function checkRequestOwner(request, owner, installId) {
  if (request.owner !== owner || request.install_id !== installId) {
    throw managedError("MANAGED_REQUEST_CONFLICT", "Coremail request key belongs to a different activation");
  }
}

export function activate(state, input, now) {
  sweep(state, now);
  const { request_id, install_id, proof, lease_ms, renew_grant } = input;
  const owner = ownerKey(input.owner);
  const key = hash(request_id);
  const fingerprint = hash(JSON.stringify([hash(proof), lease_ms, renew_grant ?? null]));
  const existing = state.requests[key];
  const currentHolder = state.holders[owner];
  const storage = state.instance?.grant_storage;
  if (storage !== undefined && storage !== GRANT_STORAGE) {
    throw managedError("MANAGED_INSTANCE_CONFLICT", "The active Coremail worker uses a different grant storage format");
  }

  if (existing) {
    checkRequestOwner(existing, owner, install_id);
    if (existing.canceled || currentHolder?.request_key !== key || !state.instance || existing.instance_id !== state.instance.id) {
      throw managedError("MANAGED_REQUEST_REVOKED", "Coremail activation request was revoked, replaced or expired");
    }
    if (existing.fingerprint !== fingerprint) {
      throw managedError("MANAGED_REQUEST_CONFLICT", "Coremail activation request changed");
    }
    // The original proof (or the renewal input) recovers the same bearer for an exact retry.
    const grant = storage === GRANT_STORAGE ? renew_grant ?? grantFromProof(proof, state.instance, owner, key) : currentHolder.grant;
    if (!matchesGrant(currentHolder, storage, grant)) {
      throw managedError("MANAGED_REQUEST_REVOKED", "Coremail cannot recover the current activation grant");
    }
    return { holder: { grant, expires_at: currentHolder.expires_at, request_key: key }, instance: state.instance, start: false };
  }

  const approved = state.proofs[hash(proof)];
  if (!approved || approved.owner !== owner || approved.install_id !== install_id) {
    throw managedError("MANAGED_PROOF_INVALID", "Coremail proof is missing, stale or bound to another session");
  }
  if (state.instance && state.instance.install_id !== install_id) {
    throw managedError("MANAGED_INSTANCE_CONFLICT", "The Coremail instance belongs to a different verified installation");
  }
  if (state.instance?.phase === "stopping") {
    throw managedError("MANAGED_STOP_PENDING", "The Coremail instance is stopping");
  }
  if (state.instance && now >= state.instance.heartbeat_at + HEARTBEAT_LIMIT_MS) {
    throw managedError("MANAGED_START_PENDING", "Coremail is waiting for instance ownership to settle");
  }
  if (currentHolder && !matchesGrant(currentHolder, storage, renew_grant)) {
    throw managedError("MANAGED_RENEWAL_REQUIRED", "Coremail renewal requires the current grant");
  }
  if (renew_grant && !currentHolder) {
    throw managedError("MANAGED_REQUEST_REVOKED", "The Coremail renewal grant has been revoked or expired");
  }
  checkRequestCapacity(state);
  if (!currentHolder && Object.keys(state.holders).length >= HOLDER_LIMIT) {
    throw managedError("MANAGED_CAPACITY", "Coremail holder capacity is exhausted");
  }

  const start = state.instance === null;
  if (start) {
    state.instance = {
      id: randomUUID(), install_id, phase: "starting", heartbeat_at: now, start_deadline: now + START_MS,
      health_token: randomToken(), grant_storage: GRANT_STORAGE,
    };
  }
  delete state.proofs[hash(proof)];
  // A worker already running with the previous format reads its original layout until it exits.
  const digestStorage = state.instance.grant_storage === GRANT_STORAGE;
  const grant = renew_grant ?? (digestStorage ? grantFromProof(proof, state.instance, owner, key) : randomToken());
  const lease = { expires_at: now + lease_ms, request_key: key };
  state.holders[owner] = digestStorage ? { ...lease, grant_sha256: hash(grant) } : { ...lease, grant };
  state.requests[key] = { owner, install_id, instance_id: state.instance.id, fingerprint, retain_until: now + RETAIN_MS };
  return { holder: { ...lease, grant }, instance: state.instance, start };
}

export function deactivate(state, { owner, install_id, activation_request_id }, now) {
  sweep(state, now);
  const ownerId = ownerKey(owner);
  const key = hash(activation_request_id);
  const existing = state.requests[key];
  if (existing) checkRequestOwner(existing, ownerId, install_id);
  if (existing?.canceled) {
    return { revoked: existing.revoked, stopping: Boolean(existing.stop_instance_id), instance_id: existing.stop_instance_id ?? null,
      last_exit: existing.last_exit ?? null };
  }
  if (!existing) {
    checkRequestCapacity(state);
    state.requests[key] = { owner: ownerId, install_id, retain_until: now + RETAIN_MS };
  }
  const revoked = state.holders[ownerId]?.request_key === key;
  if (revoked) delete state.holders[ownerId];
  recordStopIfUnused(state, now);
  const stopping = state.instance?.phase === "stopping" && state.instance.id === existing?.instance_id;
  const instance_id = stopping ? state.instance.id : null;
  Object.assign(state.requests[key], { canceled: true, revoked, stop_instance_id: instance_id });
  return { revoked, stopping, instance_id, last_exit: null };
}

export function observe(state, installId, now, { owner, activation_request_id } = {}) {
  const instance = state.instance?.install_id === installId ? state.instance : null;
  const holders = instance ? validHolders(state, now).length : 0;
  const lastExit = state.last_exit?.install_id === installId ? state.last_exit : null;
  const row = activation_request_id ? state.requests[hash(activation_request_id)] : null;
  let request = null;
  if (activation_request_id) {
    const ownerId = ownerKey(owner);
    if (row) checkRequestOwner(row, ownerId, installId);
    const holder = state.holders[ownerId];
    const live = !row?.canceled && holder?.request_key === hash(activation_request_id) && holder.expires_at > now;
    if (!row) request = "unknown";
    else if (!live) request = "revoked";
    else if (instance?.phase === "starting") request = "pending";
    else request = instance?.heartbeat_at + HEARTBEAT_LIMIT_MS > now ? "held" : "unknown";
  }
  return {
    instance: instance ? {
      id: instance.id,
      phase: instance.phase === "stopping" || holders === 0 ? "stopping"
        : instance.heartbeat_at + HEARTBEAT_LIMIT_MS <= now ? "unresponsive" : instance.phase,
      pid: instance.pid ?? null,
      port: instance.port ?? null,
    } : null,
    last_exit: lastExit ? { instance_id: lastExit.instance_id, stopped_at: lastExit.stopped_at } : null,
    holders,
    request,
  };
}

export function authorize(state, instanceId, grant, now, owner) {
  const { instance } = state;
  if (typeof grant !== "string" || !instance || instance.id !== instanceId || instance.phase !== "running"
    || instance.heartbeat_at + HEARTBEAT_LIMIT_MS <= now) return false;
  const storage = instance.grant_storage;
  if (!owner) {
    const digest = storage === GRANT_STORAGE ? hash(grant) : undefined;
    return validHolders(state, now).some(holder => matchesGrant(holder, storage, grant, digest));
  }
  const holder = state.holders[ownerKey(owner)];
  return Boolean(holder && holder.expires_at > now && matchesGrant(holder, storage, grant));
}

/** A caller holding the OS-backed worker lock can drop an abandoned reservation. */
export function discardAbandonedInstance(state, expectedId, now) {
  if (state.instance?.id !== expectedId || state.instance.heartbeat_at + HEARTBEAT_LIMIT_MS > now) return false;
  state.instance = null;
  state.holders = {};
  return true;
}

export function serviceReady(state, instanceId, { pid, port }, now) {
  sweep(state, now);
  const instance = state.instance;
  if (instance?.id !== instanceId || instance.phase !== "starting" || now >= instance.start_deadline) return false;
  Object.assign(instance, { phase: "running", pid, port, heartbeat_at: now });
  return true;
}

export function servicePulse(state, instanceId, now) {
  sweep(state, now);
  if (state.instance?.id !== instanceId || state.instance.phase !== "running") return false;
  state.instance.heartbeat_at = now;
  return true;
}

export function serviceExited(state, instanceId, now, pid = state.instance?.pid ?? null, failure = null) {
  if (state.instance?.id !== instanceId) return false;
  const exit = { instance_id: instanceId, stopped_at: now, pid };
  state.last_exit = { ...exit, install_id: state.instance.install_id, ...(failure ? { failure } : {}) };
  for (const request of Object.values(state.requests)) {
    if (request.stop_instance_id === instanceId) request.last_exit = exit;
  }
  state.holders = {};
  state.instance = null;
  return true;
}
