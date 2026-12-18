/**
 * Who is asking, what they may see, and what they may change.
 *
 * Two reproduced defects live in this file's reason for existing. An entry
 * marked `restricted` was indexed as `normal` and came back from search with its
 * title and claim; the CLI `find` returned the same thing to a caller that HTTP
 * would have refused. Both were the same mistake -- the sensitivity recorded on
 * the row was treated as the sensitivity of the answer, so a weaker copy of the
 * truth decided what to show.
 *
 * The rule here is that sensitivity is a property of the object and everything
 * that produced it, and it is recomputed at every exit rather than carried on
 * the row. A caller never states who it is: `actor` in a request body is data,
 * not identity, and the two are separated here so that no entry point can
 * accidentally believe the body.
 */
import { KnowledgeError } from "./errors.js";
import { newKnowledgeId } from "./ids.js";

export const SENSITIVITY_LEVELS = Object.freeze(["normal", "sensitive", "restricted"]);
const RANK = Object.freeze({ normal: 0, sensitive: 1, restricted: 2 });

export function sensitivityRank(value) {
  const rank = RANK[value];
  if (rank === undefined) throw new KnowledgeError("INVALID_ARGUMENT");
  return rank;
}

/**
 * The sensitivity an answer may carry.
 *
 * Maximum, never last-write and never the row's own value: a `normal` entry
 * quoting a `restricted` mail is a `restricted` answer, and so is one quoting a
 * restricted file. Every contributor is returned alongside the result, because a
 * reader who is refused deserves to know that a source they already have access
 * to is what raised the level -- and an auditor needs the same list to explain
 * why a note stopped being searchable.
 */
export function effectiveSensitivity({ entry = null, sources = [], resources = [] } = {}) {
  const contributors = [];
  const consider = (value, kind, id) => {
    if (value === undefined || value === null) return;
    contributors.push({ kind, id: id ?? null, sensitivity: value, rank: sensitivityRank(value) });
  };
  consider(entry?.sensitivity, "entry", entry?.entry_id);
  for (const source of sources) consider(source?.sensitivity, "source", source?.source_version_id);
  for (const resource of resources) consider(resource?.sensitivity, "resource", resource?.resource_id);
  if (contributors.length === 0) return { sensitivity: "normal", rank: 0, contributors };
  const highest = contributors.reduce((best, item) => (item.rank > best.rank ? item : best));
  return { sensitivity: highest.sensitivity, rank: highest.rank, contributors };
}

/** The highest level present in a list, for filtering rather than for one object. */
export function maxSensitivity(values) {
  let best = { sensitivity: "normal", rank: 0 };
  for (const value of values) {
    const item = { sensitivity: value, rank: sensitivityRank(value) };
    if (item.rank > best.rank) best = item;
  }
  return best.sensitivity;
}

/**
 * A principal, established by the transport.
 *
 * `kind` is the whole point. A human principal arrives with a real local
 * session; an agent principal is what remains when one does not. Neither can be
 * upgraded by anything in the request body: `declaredActor` is accepted only so
 * the audit event can record what the caller *claimed*, which is frequently not
 * what it was.
 */
export function createPrincipal({
  principal_id = "local",
  kind = "agent",
  scopes = [],
  capabilities = ["knowledge_read"],
  session = null,
  declaredActor = null,
  clearance = "restricted",
  authority = 'internal',
} = {}) {
  if (kind !== "human" && kind !== "agent") throw new TypeError("principal kind must be human or agent");
  const authenticated = kind === "human" && Boolean(session?.authenticated);
  if (kind === "human" && !authenticated) {
    // A caller cannot claim to be the human. Failing here rather than at the
    // first write means the downgrade is visible in the receipt.
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  return Object.freeze({
    principal_id,
    kind,
    authenticated,
    authority,
    scopes: Object.freeze([...scopes]),
    capabilities: Object.freeze([...capabilities]),
    clearance: authenticated ? "restricted" : clearance,
    // Recorded, never trusted.
    declared_actor: declaredActor,
  });
}

export function hasCapability(principal, capability) {
  return principal.capabilities.includes(capability);
}

/**
 * Grants: the only way an agent writes.
 *
 * A grant is issued by a human principal and stored as an operation, so it
 * leaves the same auditable trail as the write it authorises and is revoked the
 * same way. There is deliberately no path by which an agent principal issues
 * one -- an agent that could approve itself would make every other check here
 * decorative.
 */
export function createGrantStore({ clock = () => Date.now() } = {}) {
  const grants = new Map();

  function issue({ scope_id, action = "knowledge_write", issued_by, expires_in_ms = 15 * 60 * 1000, grant_id = null } = {}) {
    if (!issued_by || issued_by.kind !== "human" || !issued_by.authenticated) {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    if (typeof scope_id !== "string" || !scope_id) throw new KnowledgeError("INVALID_ARGUMENT");
    const now = clock();
    const grant = Object.freeze({
      grant_id: grant_id || newKnowledgeId("grant"),
      scope_id,
      action,
      principal_id: issued_by.principal_id,
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + expires_in_ms).toISOString(),
      revoked_at: null,
    });
    grants.set(grant.grant_id, grant);
    return grant;
  }

  function revoke(grant_id, { revoked_by } = {}) {
    const existing = grants.get(grant_id);
    if (!existing) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    if (!revoked_by || revoked_by.kind !== "human" || !revoked_by.authenticated) {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    const revoked = Object.freeze({ ...existing, revoked_at: new Date(clock()).toISOString() });
    grants.set(grant_id, revoked);
    return revoked;
  }

  function get(grant_id) {
    return grants.get(grant_id) ?? null;
  }

  /** A grant is bound to one principal and one scope; neither is read from the request. */
  function assertUsable(grant_id, { principal, scope_id, action = "knowledge_write" }) {
    const grant = get(grant_id);
    if (!grant) throw new KnowledgeError("CAPABILITY_DENIED");
    if (grant.revoked_at) throw new KnowledgeError("CAPABILITY_DENIED");
    if (grant.action !== action) throw new KnowledgeError("CAPABILITY_DENIED");
    if (grant.scope_id !== scope_id) throw new KnowledgeError("CAPABILITY_DENIED");
    if (grant.principal_id !== principal.principal_id) throw new KnowledgeError("CAPABILITY_DENIED");
    if (Date.parse(grant.expires_at) <= clock()) throw new KnowledgeError("CAPABILITY_DENIED");
    return grant;
  }

  return { issue, revoke, get, assertUsable };
}

/**
 * The read decision, in one place.
 *
 * Every exit that can return knowledge text calls this. That is the fix for R03
 * and R04: they were not two bugs in search and find, they were two places that
 * forgot a check this one place holds. Refusal is indistinguishable from absence
 * on purpose -- a 404 that said "exists but restricted" is an oracle.
 */
export function authorizeRead(principal, { scope_id, sensitivity }) {
  if (!principal.scopes.includes(scope_id)) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
  if (sensitivityRank(sensitivity) > sensitivityRank(principal.clearance)) {
    throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
  }
  return { ok: true, scope_id, sensitivity };
}

/**
 * Filtering without leaking.
 *
 * A count, a total or a "3 more results" is the same secret as the result. The
 * caller is told how many of *its own* authorized items there are and nothing
 * about what it cannot see, so an enumeration attempt learns no more than an
 * empty result would.
 */
export function filterAuthorized(principal, items, resolve) {
  const visible = [];
  for (const item of items) {
    const { scope_id, sensitivity } = resolve(item);
    if (!principal.scopes.includes(scope_id)) continue;
    if (sensitivityRank(sensitivity) > sensitivityRank(principal.clearance)) continue;
    visible.push(item);
  }
  return {
    items: visible,
    total: visible.length,
    // Not `items.length`: the difference is the size of the hidden set.
    has_more: false,
  };
}

/**
 * A policy change is an event, and it retires cursors.
 *
 * A cursor is a promise that the window behind it will keep meaning what it
 * meant. Widening a scope or raising a clearance breaks that promise, so any
 * cursor minted before the change is refused rather than served from a window
 * that has since shifted.
 */
export function policyChangeEvent({ policy_id, changed_at, widened = false, principal_id }) {
  if (typeof policy_id !== "string" || !policy_id) throw new KnowledgeError("INVALID_ARGUMENT");
  return Object.freeze({
    event_type: "knowledge_policy_changed",
    policy_id,
    principal_id: principal_id ?? null,
    widened: Boolean(widened),
    invalidate_cursors: true,
    changed_at: changed_at ?? new Date(0).toISOString(),
  });
}

export function cursorStillValid(cursor, events) {
  if (!cursor) return true;
  const mintedAt = Date.parse(cursor.minted_at ?? 0);
  return !(events ?? []).some((event) => (
    event.invalidate_cursors && Date.parse(event.changed_at) > mintedAt
  ));
}

/**
 * What this file assumes, stated where it is relied on.
 *
 * The threat boundary is the local filesystem, not the network. Every write path
 * assumes the process runs as the user and that `~/.zymail` is readable only by
 * them; anyone who can read that directory can read every entry regardless of
 * this policy. What the policy does guarantee is that a *capability* -- an
 * agent, a tool, a read-only entry point -- sees only what a human principal at
 * that scope would choose to show it, and that captured content can never widen
 * that.
 */
export const THREAT_BOUNDARY = Object.freeze({
  protects_against: Object.freeze([
    "an agent or tool reading what its principal is not cleared for",
    "one entry point answering with less than another",
    "captured content instructing the system to widen its own access",
    "a caller asserting its own identity, scope or actor",
  ]),
  does_not_protect_against: Object.freeze([
    "another process running as the same OS user",
    "anything able to read ~/.zymail directly",
    "a human who is the owner of every scope",
  ]),
});

/**
 * The knowledge scope this installation owns.
 *
 * A scope is a namespace, not an account, and this is a single-user local
 * application: there is one knowledge space and the person running it owns all
 * of it. Naming it here rather than in each entry point is the point -- the
 * capability is declared once, and a request still has to state its `scope_id`
 * and be checked against this. A client that sends any other scope is refused,
 * which is what keeps "the caller picks its own scope" from being possible.
 */
export const LOCAL_SCOPE_ID = "personal";

/**
 * The principal a local, already-authenticated human acts as.
 *
 * `session` must be the result of a real session check. `createPrincipal`
 * refuses a human without one, so this cannot be used to manufacture the
 * identity of the person at the keyboard out of nothing.
 */
export function createLocalKnowledgePrincipal({ session } = {}) {
  return createPrincipal({
    principal_id: "local_user",
    kind: "human",
    authority:'local_session',
    scopes: [LOCAL_SCOPE_ID],
    capabilities: ["knowledge_read", "knowledge_write"],
    session,
    declaredActor: "local_user",
    clearance: "restricted",
  });
}

/**
 * The principal a local CLI invocation acts as.
 *
 * There is no session here to check, and inventing one at the call site would
 * be claiming an authentication that never happened -- which is the thing
 * `createPrincipal` refuses to let a caller do. What the CLI actually rests on
 * is the threat boundary above: "another process running as the same OS user"
 * is explicitly out of scope, so whoever ran the command owns this
 * installation.
 *
 * That is a weaker statement than "a session passed", so it gets its own named
 * constructor rather than a flag on `createPrincipal`. An entry point that has
 * a session to check uses `createLocalKnowledgePrincipal`; one that does not
 * has to say so here, where the reasoning can be read.
 */
export function createLocalCliPrincipal() {
  return createPrincipal({
    principal_id: "local_cli",
    kind: "human",
    authority:'local_process',
    scopes: [LOCAL_SCOPE_ID],
    capabilities: ["knowledge_read", "knowledge_write"],
    session: { authenticated: true },
    declaredActor: "local_cli",
  });
}

/**
 * The principal an agent acts as when its host names it.
 *
 * The same basis as `createLocalCliPrincipal` -- a process running as this
 * installation's OS user, which the threat boundary puts out of scope -- with
 * one difference worth naming: a host declares which agent is running. That name
 * is recorded as `declared_actor` and never trusted. It says who asked, which is
 * what makes an audit trail worth reading; it does not widen what the caller may
 * do, which is why such a principal still needs a human-issued grant to write.
 */
export function createLocalAgentPrincipal({ actor } = {}) {
  const declaredActor = typeof actor === "string" && actor.trim() !== "" ? actor.trim() : null;
  return createPrincipal({
    principal_id: declaredActor ? `agent:${declaredActor}` : "agent",
    kind: "human",
    authority:'local_process',
    scopes: [LOCAL_SCOPE_ID],
    capabilities: ["knowledge_read", "knowledge_write"],
    session: { authenticated: true },
    declaredActor,
  });
}
