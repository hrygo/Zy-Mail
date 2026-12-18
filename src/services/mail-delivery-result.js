/**
 * The one place a delivery stage becomes an outcome an agent can act on.
 *
 * A delivery attempt is durable and its stage is the only evidence that
 * outlives a process. Every surface — the CLI envelope, the MCP tool result,
 * a replay receipt, the recovery query — has to read that stage the same way,
 * because the failure this exists to prevent is an agent that sees
 * "sent_unverified" on a `prepared` record and concludes the mail went out.
 *
 * Three rules hold for every stage:
 *
 *   1. `server_accepted` is three-valued. `false` is a positive claim that the
 *      server did not take it, `true` a positive claim that it did, and `null`
 *      the only honest answer once a remote call may have started. Collapsing
 *      `null` into `true` is what turns a timeout into a duplicate send.
 *   2. Nothing here is retryable. A delivery is never re-sent by re-running
 *      the same call; the next action is always to read the same request.
 *   3. Side effects describe *this* call. A replay reads local state and
 *      touched no server, so claiming `remote_write` for it is a lie that
 *      makes a correct recovery look like a fresh send.
 */

export const DELIVERY_STAGES = Object.freeze([
  "prepared",
  "remote_started",
  "accepted",
  "verified",
  "not_sent",
  "unknown",
]);

const STAGE_OUTCOMES = Object.freeze({
  prepared: Object.freeze({
    status: "blocked",
    code: "DELIVERY_PENDING",
    server_accepted: false,
    next_action: "READ_SAME_REQUEST",
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: false, remote_write: false }),
  }),
  remote_started: Object.freeze({
    status: "blocked",
    code: "DELIVERY_OUTCOME_UNKNOWN",
    server_accepted: null,
    next_action: "READ_SAME_REQUEST_AND_RECONCILE",
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: true, remote_write: true }),
  }),
  unknown: Object.freeze({
    status: "blocked",
    code: "DELIVERY_OUTCOME_UNKNOWN",
    server_accepted: null,
    next_action: "DO_NOT_RESEND",
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: true, remote_write: true }),
  }),
  not_sent: Object.freeze({
    status: "failed",
    code: "DELIVERY_NOT_SENT",
    server_accepted: false,
    next_action: "HUMAN_DECISION_REQUIRED",
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: true, remote_write: false }),
  }),
  accepted: Object.freeze({
    status: "sent_unverified",
    code: "SENT_UNVERIFIED",
    server_accepted: true,
    next_action: "BOUNDED_VERIFICATION",
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: true, remote_write: true }),
  }),
  verified: Object.freeze({
    status: "ready",
    code: "DRAFT_SENT_VERIFIED",
    server_accepted: true,
    next_action: null,
    side_effects: Object.freeze({ local_read: true, remote_read: false, local_write: true, remote_write: true }),
  }),
});

export function isDeliveryStage(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(STAGE_OUTCOMES, value);
}

/**
 * Read one durable stage as an agent-facing outcome.
 *
 * An unknown or missing stage is not a pass and not a failure: it means the
 * record cannot be interpreted, and the only safe reading of a delivery whose
 * state is unreadable is "unknown, do not resend". Mapping it to `verified`
 * would claim a send nobody can prove; mapping it to `not_sent` would invite
 * the duplicate this whole module exists to prevent.
 */
export function deliveryStageOutcome(stage) {
  if (isDeliveryStage(stage)) return STAGE_OUTCOMES[stage];
  return STAGE_OUTCOMES.unknown;
}

/**
 * The full result for a stage, with the attempt's identity attached.
 *
 * `replayed` is explicit rather than inferred: a caller that re-reads a
 * settled request must be able to tell the agent that nothing new happened
 * remotely, which is the difference between "recovered" and "sent again".
 */
export function deliveryResultForStage(stage, {
  delivery_id = null,
  request_id = null,
  draft_id = null,
  revision_id = null,
  replayed = false,
  safe_error_code = null,
  verification = null,
} = {}) {
  const outcome = deliveryStageOutcome(stage);
  return {
    status: outcome.status,
    code: outcome.code,
    server_accepted: outcome.server_accepted,
    stage: isDeliveryStage(stage) ? stage : "unknown",
    delivery_id,
    request_id,
    draft_id,
    revision_id,
    replayed,
    safe_error_code,
    verification,
    next_action: outcome.next_action,
    // A replay only reads the local record. It cannot have written remotely,
    // and saying so would make a correct recovery indistinguishable from a
    // fresh send in the agent's own audit trail.
    side_effects: {
      ...outcome.side_effects,
      ...(replayed ? { local_read: true, local_write: false, remote_read: false, remote_write: false } : {}),
    },
  };
}

/**
 * The envelope text a human or agent reads.
 *
 * Kept here so the CLI and MCP cannot drift into two different sentences for
 * one stage, which is how a caller ends up believing a `prepared` record was
 * accepted.
 */
export function deliveryOutcomeMessage(stage) {
  const outcome = deliveryStageOutcome(stage);
  switch (outcome.code) {
    case "DRAFT_SENT_VERIFIED":
      return "Draft sent and verified";
    case "SENT_UNVERIFIED":
      return "Server accepted the message; local verification is incomplete";
    case "DELIVERY_PENDING":
      return "Delivery was prepared but no remote call was made";
    case "DELIVERY_OUTCOME_UNKNOWN":
      return "A remote call was started; whether the server accepted it is unknown";
    case "DELIVERY_NOT_SENT":
      return "Nothing was sent";
    default:
      return "Delivery state could not be interpreted";
  }
}
