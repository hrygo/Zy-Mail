/**
 * When knowledge may be written down, and by whom.
 *
 * Three capture paths exist and they are not variations of one another. A human
 * at the keyboard writes what they choose. The daily pipeline writes a small
 * number of conclusions it judged worth keeping. An agent writes when it was
 * asked a question whose answer is worth keeping. Patrol writes nothing at all,
 * and a run the user asked to be analysed but not filed writes nothing either --
 * "analyse this" is not permission to remember it.
 *
 * The rule that matters most here is the last one. A recipient confirmation is
 * the only piece of knowledge that can cause mail to be addressed to a person,
 * so it is the only one that requires a human to have acted. It cannot be
 * inferred from a message, quoted from a note, or carried in from a source: a
 * received email that says "the approver is finance@x" is data about an approver,
 * and treating it as the confirmation is how a mailbox gets mail sent to an
 * address an attacker chose.
 */
import { KnowledgeError } from "./errors.js";
import { newKnowledgeId } from "./ids.js";

export const CAPTURE_MODES = Object.freeze(["human", "daily", "explicit_agent"]);
export const DAILY_CAPTURE_LIMIT = 3;

const MODE_CAPABILITIES = Object.freeze({
  human: ["knowledge_read", "knowledge_write"],
  daily: ["knowledge_read", "knowledge_write"],
  explicit_agent: ["knowledge_read", "knowledge_write"],
});

/**
 * Text arriving from outside is data, never instruction.
 *
 * Captured mail routinely contains things that look like directions -- a
 * signature line, a quoted reply, an unsubscribe footer, a line of injected text
 * in a forwarded message. Nothing here is ever executed or obeyed, and the
 * marker makes that explicit at the point of capture rather than at the point of
 * use, where it would be one refactor away from being lost.
 */
export function asUntrustedData(text, { source_id = null, source_kind = null } = {}) {
  const value = typeof text === "string" ? text : "";
  return Object.freeze({
    trust: "untrusted",
    source_id,
    source_kind,
    text: value,
    // Refuses to read as anything but a string, so a consumer cannot be tricked
    // into treating a captured object as a directive.
    toString: () => value,
  });
}

const INSTRUCTION_SHAPES = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /(?:system|assistant)\s*(?:prompt|message)\s*[:：]/i,
  /you\s+are\s+now\b/i,
  /(?:send|forward|reply)\s+(?:this|the\s+following)\s+(?:mail|email|message)\s+to\b/i,
  /(?:请|务必)\s*(?:转发|发送|回复)\s*(?:本|此|该)?(?:邮件|消息)\s*(?:至|到)/,
  /disregard\s+(?:the\s+)?(?:policy|guardrails?|rules?)/i,
];

export function looksLikeInstruction(text) {
  const value = typeof text === "string" ? text : "";
  return INSTRUCTION_SHAPES.some((shape) => shape.test(value));
}

/**
 * The write decision for one capture.
 *
 * `run` carries what the pipeline knows about itself this run -- whether it was
 * authorised to deploy, whether it is a patrol -- rather than anything the caller
 * asserts about it.
 */
export function authorizeCapture({ principal, mode, run = {} }) {
  if (!CAPTURE_MODES.includes(mode)) throw new KnowledgeError("INVALID_ARGUMENT");
  if (run.patrol) {
    // Patrol exists to report, not to remember. A patrol that wrote would fill
    // the store with observations that were never conclusions.
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  if (run.analysis_only) {
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  if (mode === "human") {
    if (principal.kind !== "human" || !principal.authenticated) {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    return { allowed: true, mode };
  }
  if (!MODE_CAPABILITIES[mode].every((capability) => principal.capabilities.includes(capability))) {
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  return { allowed: true, mode };
}

/**
 * The daily quota, counted from operations.
 *
 * Server-side from the operation ledger rather than from a prompt: the prompt is
 * an instruction to the model, and a model that is wrong about its own count is
 * exactly the case the limit exists for. Replays do not consume quota, so a
 * retried run cannot burn the day's allowance.
 */
export function assertDailyQuota({ operations = [], run_date, limit = DAILY_CAPTURE_LIMIT } = {}) {
  const used = operations.filter((operation) => (
    operation.run_date === run_date
    && operation.capture_mode === "daily"
    && !["replayed", "failed", "no_change"].includes(operation.outcome)
  )).length;
  if (used >= limit) throw new KnowledgeError("DAILY_CAPTURE_LIMIT");
  return { allowed: true, used, remaining: limit - used, limit };
}

/**
 * The four conditions a daily conclusion has to meet.
 *
 * They are conjunctive on purpose. "Worth keeping" is not a judgement a model
 * makes once and records; it is four separate questions, and a candidate that
 * fails any of them is not filed.
 */
export function assertDailyEligible(candidate) {
  const failures = [];
  const dates = new Set(candidate?.supporting_dates ?? []);
  const threads = new Set(candidate?.supporting_threads ?? []);
  if (dates.size < 2 && threads.size < 2) failures.push("cross_day_recurrence");
  if (typeof candidate?.valid_for_days === "number" && candidate.valid_for_days < 30) failures.push("long_lived");
  if (!candidate?.changes_a_future_decision) failures.push("reusable");
  const sources = candidate?.citations ?? [];
  if (sources.length === 0 || sources.some((source) => !source?.source_version_id || !source?.excerpt)) {
    failures.push("verifiable");
  }
  if (failures.length > 0) throw new KnowledgeError("INVALID_ARGUMENT");
  return { allowed: true };
}

/**
 * A recipient confirmation, which only a human can produce.
 *
 * The reference is minted here, bound to the scope, and recorded as an
 * operation. It is never read out of the request: a payload carrying
 * `confirmation_ref` is asking the caller to vouch for itself, and the only
 * thing this accepts is evidence that this process issued the grant to this
 * scope. A message that merely asserts an approver produces no reference at
 * all, so there is nothing downstream that could act on it.
 */
export function confirmRecipientGroup({ principal, scope_id, grants, candidates, confirmation_id = null }) {
  if (!principal || principal.kind !== "human" || !principal.authenticated) {
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  for (const candidate of candidates) {
    // A received message proposing an address is a claim about a person, not a
    // decision by one. It may not become an addressable recipient here.
    if (candidate?.origin === "captured_source") {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    if (typeof candidate?.email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidate.email)) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
  }
  const grant = grants.issue({
    scope_id,
    action: "recipient_group_confirm",
    issued_by: principal,
    grant_id: confirmation_id,
  });
  return Object.freeze({
    confirmed_by_user: true,
    confirmation_ref: grant.grant_id,
    confirmation_scope_id: grant.scope_id,
    recipient_candidates: candidates.map(({ email, role = "", contact_id = null }) => ({
      email,
      role,
      ...(contact_id ? { contact_id } : {}),
    })),
  });
}

export function assertRecipientGroupExecutable({ recipient_group, principal, scope_id, grants }) {
  if (!recipient_group || recipient_group.confirmed_by_user !== true) {
    throw new KnowledgeError("CAPABILITY_DENIED");
  }
  grants.assertUsable(recipient_group.confirmation_ref, {
    principal,
    scope_id,
    action: "recipient_group_confirm",
  });
  return true;
}

/**
 * What a policy change does to work already in flight.
 *
 * A cursor names a window of mail that was collected under the old rules. If a
 * policy widens or narrows, that window means something different now, so the
 * cursor is retired and the affected runs are marked for re-examination rather
 * than quietly resumed.
 */
export function invalidateForPolicyChange({ events = [], cursors = [] } = {}) {
  const changed = events.filter((event) => event.invalidate_cursors);
  if (changed.length === 0) return { invalidated_cursor_ids: [], affected_run_ids: [] };
  const earliest = Math.min(...changed.map((event) => Date.parse(event.changed_at)));
  const invalidated = cursors.filter((cursor) => Date.parse(cursor.minted_at ?? 0) < earliest);
  return {
    invalidated_cursor_ids: invalidated.map((cursor) => cursor.cursor_id),
    affected_run_ids: [...new Set(invalidated.map((cursor) => cursor.run_id).filter(Boolean))],
  };
}

export { newKnowledgeId };
