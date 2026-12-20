/**
 * Legacy-compatible entry point for public id and idempotency key helpers.
 * Implementation: `src/domain/ids.js`.
 */
export {
  PUBLIC_ID_PATTERN_SOURCE,
  IDEMPOTENCY_KEY_PATTERN_SOURCE,
  isPublicId,
  isIdempotencyKey,
  newPublicId,
  assertPublicId,
  KNOWLEDGE_ENTRY_ID_PREFIXES,
  isKnowledgeEntryId,
  assertIdempotencyKey,
} from "../domain/ids.js";
