import { createHmac, randomBytes, randomUUID } from "node:crypto";

import { searchQuery, searchResult } from "./dsh-transport.js";
import { hash, managedError } from "./lease.js";
import { isIdentityHint, isSharedOwner, matches, SHA256 } from "./protocol.js";
import { sharedConnectionKey, sharedHoldKey } from "./shared-service.js";

const OPERATIONS = new Set(["status", "search"]);
const APPROVAL_LIMIT = 4096;

function needGrant() {
  return managedError("MANAGED_GRANT_REQUIRED", "The Coremail session grant is no longer available");
}

function needConsent() {
  return managedError("MANAGED_CONSENT_REQUIRED", "Approve this host connection in Coremail");
}

function setupExpired() {
  return managedError("MANAGED_SETUP_EXPIRED", "This Coremail setup request has ended");
}

function serviceAuthorization(state) {
  return state.authorization ?? { approvals: {}, setup: {}, grants: {} };
}

function holdIsCurrent(state, hold, instanceId, now) {
  return !state.transition && state.instance?.id === instanceId && state.instance.phase === "running"
    && hold?.instanceId === instanceId && hold.ready && !hold.revoked && hold.expiresAt > now;
}

function ownerIdentity(owner) {
  return hash(JSON.stringify([sharedConnectionKey(owner), owner.session_id, owner.generation]));
}

function sessionIdentity(owner) {
  return hash(JSON.stringify([sharedConnectionKey(owner), owner.session_id]));
}

export function revokeSharedConnection(service, { owner, request_id }) {
  if (!isSharedOwner(owner)) throw needGrant();
  const connection = sharedConnectionKey(owner);
  const holdKey = sharedHoldKey({ owner, request_id, kind: "connection" });
  return service.useSharedState(true, state => {
    const { approvals, setup, grants } = serviceAuthorization(state);
    const hold = state.holds[holdKey];
    const revision = approvals[connection]?.revision;
    if (!hold?.ready || hold.revoked || !revision
      || !Object.values(grants).some(grant => grant.holdKey === holdKey && grant.revision === revision)) {
      return { revoked: false };
    }
    delete approvals[connection];
    for (const records of [setup, grants]) {
      for (const [key, record] of Object.entries(records)) {
        if (record.connection === connection) delete records[key];
      }
    }
    for (const active of Object.values(state.holds)) {
      if (active.connection === connection) active.revoked = true;
    }
    return { revoked: true };
  });
}

export function createSharedAuthorization({ service, installation, instanceId, currentPolicy, currentSetupPolicy = currentPolicy,
  mailboxStatus, hasVerifiedSession = async () => await mailboxStatus() === "authenticated",
  search, identityReady, configureIdentity, startLogin }) {
  const { storeId } = installation;
  const closing = new AbortController();
  const instanceSecret = randomBytes(32);
  const token = (purpose, facts) => createHmac("sha256", instanceSecret)
    .update(JSON.stringify([purpose, storeId, instanceId, ...facts])).digest("hex");

  function policyId(read = currentPolicy) {
    const policy = read();
    if (!matches(SHA256, policy)) {
      throw managedError("MANAGED_PROFILE_CONFLICT", "The active Coremail organization policy cannot be verified");
    }
    return policy;
  }

  function changeState(operation, activePolicy = policyId()) {
    return service.useSharedState(true, (state, now) => {
      const auth = state.authorization = serviceAuthorization(state);
      for (const records of [auth.setup, auth.grants]) {
        for (const [key, item] of Object.entries(records)) {
          if (item.expiresAt <= now || item.instanceId !== instanceId) delete records[key];
        }
      }
      return operation(state, auth, now, activePolicy);
    });
  }

  function issueSetup(input) {
    const { owner } = input;
    if (!isSharedOwner(owner)) throw setupExpired();
    const holdKey = sharedHoldKey({ ...input, kind: "setup" });
    return changeState((state, { setup }, now, policy) => {
      const hold = state.holds[holdKey];
      if (!holdIsCurrent(state, hold, instanceId, now)) throw setupExpired();
      const browserToken = token("setup", [holdKey, policy]);
      const key = hash(browserToken);
      const existing = setup[key];
      if (existing?.used) throw setupExpired();
      const identityHint = input.identity_hint && isIdentityHint(input.identity_hint)
        ? { ...(input.identity_hint.name ? { name: input.identity_hint.name.trim() } : {}),
          ...(input.identity_hint.email ? { email: input.identity_hint.email.trim() } : {}) }
        : undefined;
      setup[key] ??= { connection: sharedConnectionKey(owner), profile: owner.profile_id, policy,
        expiresAt: hold.expiresAt, instanceId, holdKey, used: false,
        ...(identityHint ? { identityHint } : {}) };
      return { token: browserToken, expires_at: hold.expiresAt };
    }, policyId(currentSetupPolicy));
  }

  function findSetup(state, setup, browserToken, now, policy) {
    const pending = matches(SHA256, browserToken) ? setup[hash(browserToken)] : null;
    if (!pending || pending.used || pending.policy !== policy || pending.expiresAt <= now
      || !holdIsCurrent(state, state.holds[pending.holdKey], instanceId, now)) throw setupExpired();
    return pending;
  }

  function readSetup(browserToken) {
    const policy = policyId(currentSetupPolicy);
    return service.useSharedState(false, (state, now) => {
      const { approvals, setup } = serviceAuthorization(state);
      const pending = findSetup(state, setup, browserToken, now, policy);
      const approval = approvals[pending.connection];
      return { profile: pending.profile, expires_at: pending.expiresAt,
        connection_approved: Boolean(approval && approval.policy === policyId()),
        ...(pending.identityHint ? { identity_hint: pending.identityHint } : {}) };
    });
  }

  async function setupStatus(browserToken) {
    let details = readSetup(browserToken);
    if (!identityReady) return details;
    let identity_ready = identityReady();
    let account_conflict = false;
    if (!identity_ready && configureIdentity && details.identity_hint?.name && details.identity_hint?.email) {
      try {
        configureIdentity(details.identity_hint);
        identity_ready = identityReady();
        details = readSetup(browserToken);
      } catch (error) {
        if (error?.code === "MANAGED_PROFILE_CONFLICT") account_conflict = true;
        else throw error;
      }
    }
    const { identity_hint, ...rest } = details;
    return {
      ...rest,
      identity_ready,
      login_required: await mailboxStatus() !== "authenticated",
      ...(account_conflict ? { account_conflict: true } : {}),
      ...(!identity_ready && identity_hint ? { identity_hint } : {}),
    };
  }

  function setSetupIdentity(browserToken, identity) {
    readSetup(browserToken);
    if (!configureIdentity) throw setupExpired();
    configureIdentity(identity);
    return setupStatus(browserToken);
  }

  async function loginForSetup(browserToken) {
    const details = readSetup(browserToken);
    if (!startLogin || !identityReady?.()) throw setupExpired();
    const expiry = AbortSignal.timeout(Math.max(1, details.expires_at - Date.now()));
    await startLogin(AbortSignal.any([expiry, closing.signal]));
    return setupStatus(browserToken);
  }

  function approveSetup(browserToken) {
    return changeState((state, { approvals, setup }, now, policy) => {
      const pending = findSetup(state, setup, browserToken, now, policy);
      if (!approvals[pending.connection] && Object.keys(approvals).length >= APPROVAL_LIMIT) {
        throw managedError("MANAGED_CAPACITY", "Coremail reached its connection approval limit");
      }
      if (identityReady && !identityReady()) throw setupExpired();
      const accountPolicy = policyId();
      pending.used = true;
      const approval = approvals[pending.connection];
      if (approval?.policy !== accountPolicy) {
        approvals[pending.connection] = { policy: accountPolicy, revision: randomUUID() };
      }
      return { approved: true };
    }, policyId(currentSetupPolicy));
  }

  async function completeNativeSetup(input) {
    const { token: browserToken, expires_at } = issueSetup(input);
    const alreadyAuthenticated = (!identityReady || identityReady()) && await mailboxStatus() === "authenticated";
    if (!alreadyAuthenticated) {
      if (!startLogin) throw setupExpired();
      const accountHint = !identityReady?.() ? input.identity_hint?.email?.trim() : undefined;
      const loginSignal = AbortSignal.any([AbortSignal.timeout(Math.max(1, expires_at - Date.now())), closing.signal]);
      await startLogin(loginSignal, { accountHint, identityHint: input.identity_hint });
      if (identityReady && !identityReady()) {
        throw managedError("MANAGED_LOGIN_REQUIRED", "Coremail account identity could not be confirmed");
      }
      if (await mailboxStatus() !== "authenticated") {
        throw managedError("MANAGED_LOGIN_REQUIRED", "Coremail requires an authenticated mailbox session");
      }
    }
    return approveSetup(browserToken);
  }

  function issueGrant(input) {
    const { owner } = input;
    if (!isSharedOwner(owner)) throw needGrant();
    const holdKey = sharedHoldKey({ ...input, kind: "connection" });
    const connection = sharedConnectionKey(owner);
    return changeState((state, { approvals, grants, setup }, now, policy) => {
      const approval = approvals[connection];
      if (approval?.policy !== policy) throw needConsent();
      const hold = state.holds[holdKey];
      if (!holdIsCurrent(state, hold, instanceId, now)) throw needGrant();
      const identity = ownerIdentity(owner);
      const session = sessionIdentity(owner);
      const grant = token("grant", [holdKey, approval.revision, policy, identity]);
      const verifier = hash(grant);
      if (input.renew_grant !== undefined && !grants[verifier]) {
        const renewal = matches(SHA256, input.renew_grant) ? grants[hash(input.renew_grant)] : null;
        if (!renewal || renewal.identity !== identity || renewal.revision !== approval.revision
          || !holdIsCurrent(state, state.holds[renewal.holdKey], instanceId, now)) throw needGrant();
      }
      for (const [key, previous] of Object.entries(grants)) {
        if (previous.session !== session || key === verifier) continue;
        if (previous.generation > owner.generation) throw needGrant();
        const oldHold = state.holds[previous.holdKey];
        if (oldHold) oldHold.revoked = true;
        delete grants[key];
      }
      grants[verifier] ??= { identity, session, connection, policy, instanceId, holdKey,
        generation: owner.generation, revision: approval.revision, expiresAt: hold.expiresAt };
      // Grant renewal must leave an in-progress sign-in open.
      for (const pending of Object.values(setup)) {
        if (pending.used && pending.connection === connection && state.holds[pending.holdKey]) {
          state.holds[pending.holdKey].revoked = true;
        }
      }
      return { grant, expires_at: hold.expiresAt };
    });
  }

  function assertGrant({ owner, grant, operation }) {
    if (!isSharedOwner(owner) || !matches(SHA256, grant) || !OPERATIONS.has(operation)) throw needGrant();
    const policy = policyId();
    service.useSharedState(false, (state, now) => {
      const { approvals, grants } = serviceAuthorization(state);
      const connection = sharedConnectionKey(owner);
      const approved = approvals[connection];
      const candidate = grants[hash(grant)];
      if (!candidate || approved?.policy !== policy || candidate.policy !== policy
        || candidate.revision !== approved.revision || candidate.identity !== ownerIdentity(owner)
        || candidate.expiresAt <= now || !holdIsCurrent(state, state.holds[candidate.holdKey], instanceId, now)) throw needGrant();
    });
  }

  function hasConnection() {
    return service.useSharedState(false, (state, now) => {
      const { approvals, grants } = serviceAuthorization(state);
      let policy;
      return Object.values(grants).some(grant => {
        if (approvals[grant.connection]?.revision !== grant.revision || grant.expiresAt <= now
          || !holdIsCurrent(state, state.holds[grant.holdKey], instanceId, now)) return false;
        try { policy ??= policyId(); }
        catch { return false; }
        return grant.policy === policy;
      });
    });
  }

  async function perform(input) {
    assertGrant(input);
    const mailbox = await mailboxStatus();
    assertGrant(input);
    if (input.operation === "status") return { mailbox };
    if (mailbox !== "authenticated") throw managedError("MANAGED_LOGIN_REQUIRED", "Coremail requires an authenticated mailbox session");
    const result = searchResult(await search(searchQuery(input.query)));
    if (await mailboxStatus() !== "authenticated") throw managedError("MANAGED_LOGIN_REQUIRED", "The Coremail mailbox session ended");
    assertGrant(input);
    return result;
  }

  return { issueSetup, readSetup, setupStatus, setSetupIdentity, loginForSetup, approveSetup, completeNativeSetup, issueGrant,
    assertGrant, revokeConnection: input => revokeSharedConnection(service, input), perform, mailboxStatus, hasVerifiedSession, hasConnection,
    close: () => closing.abort() };
}
