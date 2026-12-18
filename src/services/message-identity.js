/**
 * Canonical local-vs-server message identity rule.
 *
 * A locally stored `message_id` can only be compared with a server-returned
 * RFC Message-ID when it is a real one.  Three cases are explicitly NOT a
 * mismatch:
 *   - the local row is missing or blank;
 *   - the server omitted the identity;
 *   - the local value is a synthetic dedup id (`synthetic-<hash>`), minted by
     `syntheticId()` when Coremail returned no RFC Message-ID.
 *
 * Keeping this in one place is deliberate: the reply-target guard and the
 * attachment metadata backfill both refuse to write on a mismatch, and two
 * independent copies of this rule already drifted once.
 */
export const SYNTHETIC_MESSAGE_ID_PREFIX = "synthetic-";

export function isSyntheticMessageId(value) {
  return String(value || "").trim().startsWith(SYNTHETIC_MESSAGE_ID_PREFIX);
}

/**
 * @returns {"equal"|"changed"|"uncomparable"}
 */
export function classifyMessageIdentity(expected, actual) {
  const left = String(expected || "").trim();
  const right = String(actual || "").trim();
  if (!left || !right) return "uncomparable";
  if (isSyntheticMessageId(left)) return "uncomparable";
  return left === right ? "equal" : "changed";
}

/**
 * Guard a historical metadata write against a stale/reused Coremail UID.
 * Synthetic local IDs cannot be compared with the server's message-id, and
 * some legacy API responses omit hmid; both cases remain explicitly allowed.
 */
export function assertMessageIdentity(row = {}, message = {}) {
  if (classifyMessageIdentity(row?.message_id, message?.messageId) !== "changed") return;
  throw new Error(
    "readMessage message identity mismatch: expected "
    + String(row.message_id).slice(0, 80)
    + " but received " + String(message.messageId).slice(0, 80),
  );
}
