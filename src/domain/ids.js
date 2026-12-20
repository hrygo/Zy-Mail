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

import { randomBytes } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function encodeBase32(bytes) {
  let buffer = 0;
  let bits = 0;
  let output = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) output += ALPHABET[(buffer << (5 - bits)) & 31];
  return output;
}

export function newPublicId(prefix, randomBytesImpl = randomBytes) {
  if (!/^[a-z][a-z0-9]{1,15}$/.test(prefix)) {
    throw new TypeError("Invalid public id prefix");
  }
  const bytes = randomBytesImpl(16);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 16) throw new TypeError("Random source must return 16 bytes");
  return `${prefix}_${encodeBase32(bytes)}`;
}

export function assertPublicId(value, expectedPrefix) {
  if (!isPublicId(value, expectedPrefix)) throw new TypeError("Invalid public id");
  return value;
}

/**
 * `knowledge_entries.entry_id` is minted by two writers that are both live:
 * the workspace knowledge service mints `kn_`, the knowledge write service
 * mints `ke_`. Both write into the same table, and `context_knowledge.entry_id`
 * points at it.
 *
 * So a reader that validates the prefix has to accept both. Pinning it to one
 * prefix does not reject malformed input -- it rejects links the product
 * itself created, which is how a context that was saved fine comes back
 * unreadable.
 */
export const KNOWLEDGE_ENTRY_ID_PREFIXES = ["kn", "ke"];

export function isKnowledgeEntryId(value) {
  return KNOWLEDGE_ENTRY_ID_PREFIXES.some((prefix) => isPublicId(value, prefix));
}

/**
 * Ids the *caller* chooses, as opposed to ids this product mints.
 *
 * `PUBLIC_ID_PATTERN_SOURCE` is the shape of everything under `dr_` / `dv_` /
 * delivery ids: 26 characters of base32 (`a-z2-7`). That alphabet is right for
 * a value the product generates and then embeds in URLs, logs and rows — it is
 * short, uniform and impossible to confuse with anything else.
 *
 * It is the wrong contract for an idempotency key the agent has to invent. An
 * agent asked for a `request_id` reaches for a UUID, and a UUID hex string
 * contains `0`, `1`, `8` and `9`, which base32 does not have. Every such
 * attempt was rejected, and the rejection did not say what the shape was, so
 * the only way out was to guess again. Measured: 6 of 6 plausible ids refused,
 * and `zymail_preview_draft` / `zymail_send_draft` published the weaker `^req_`
 * while enforcing the strict one — so the contract actively invited the retry.
 *
 * What an idempotency key actually needs is narrower than a public id: stable,
 * bounded, and safe to store in a row and write to a log. Uniqueness — the
 * property that makes replay work at all — is enforced by the database's
 * UNIQUE / PRIMARY KEY constraint, not by the character set. So this accepts a
 * deliberately wide but inert alphabet, and leaves the minted-id shape alone.
 */
export function assertIdempotencyKey(value, expectedPrefix = "req") {
  if (!isIdempotencyKey(value, expectedPrefix)) {
    throw new TypeError(`Invalid ${expectedPrefix} idempotency key`);
  }
  return value;
}
