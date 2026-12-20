/**
 * Pure public-id and idempotency-key predicates shared by the application and
 * adapter layers. The legacy src/workspace/ids.js mints ids and re-exports
 * these predicates so the pattern sources stay in one place.
 */
export const PUBLIC_ID_PATTERN_SOURCE = "^[a-z][a-z0-9]{1,15}_[a-z2-7]{26}$";
const PUBLIC_ID_PATTERN = new RegExp(PUBLIC_ID_PATTERN_SOURCE);

export function isPublicId(value, expectedPrefix) {
  if (typeof value !== "string" || !PUBLIC_ID_PATTERN.test(value)) return false;
  return expectedPrefix === undefined || value.startsWith(`${expectedPrefix}_`);
}

/**
 * Caller-chosen idempotency key: wide but inert alphabet (see
 * src/workspace/ids.js for the contract history).
 */
export const IDEMPOTENCY_KEY_PATTERN_SOURCE = "^req_[A-Za-z0-9_-]{8,128}$";
const IDEMPOTENCY_KEY_PATTERN = new RegExp(IDEMPOTENCY_KEY_PATTERN_SOURCE);

export function isIdempotencyKey(value, expectedPrefix = "req") {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(value)) return false;
  return expectedPrefix === undefined || value.startsWith(`${expectedPrefix}_`);
}
