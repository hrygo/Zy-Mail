/**
 * What a request means, and what a revision is.
 *
 * The idempotency hash used to be assembled by listing the fields that mattered
 * at the time: title, body, sensitivity, sources. `claim` was not on that list,
 * so two different requests carrying the same request_id hashed identically, the
 * second was answered with the first one's receipt, and a caller who had
 * changed the substance of a note was told it had been stored. That is the whole
 * bug, and listing fields by hand is what allows it to come back.
 *
 * So the hash is derived from the validated command itself rather than from a
 * selection of it. A field that is not in the schema cannot reach this function;
 * a field that is in the schema cannot be left out of the hash without someone
 * deliberately removing it from the object being hashed. The rule is structural
 * now, not a matter of remembering.
 */
import { canonicalJson, hashCanonical } from "../workspace/canonical.js";
import { KnowledgeError } from "./errors.js";
import { normalizeDocument } from "./document.js";

export const REQUEST_HASH_VERSION = 2;
export const CONTENT_HASH_VERSION = 2;
export const REVISION_HASH_VERSION = 2;
export const STATE_HASH_VERSION = 2;
const DOCUMENT_VERSION = 1;

/**
 * Fields that identify the request rather than describe it.
 *
 * `request_id` is the lookup key itself -- hashing it would make every replay a
 * different request. Nothing else is excluded: an added field is a semantic
 * change until proven otherwise, and the safe default for an idempotency key is
 * to report a conflict rather than to silently treat two requests as one.
 */
const TRANSPORT_ONLY_FIELDS = Object.freeze(["request_id"]);

function semanticCommand(command, { scopeId, principalId }) {
  const semantic = {};
  for (const key of Object.keys(command).sort()) {
    if (TRANSPORT_ONLY_FIELDS.includes(key)) continue;
    semantic[key] = command[key];
  }
  // Scope and principal come from the authorized transport context, never from
  // the caller: a request that reached two scopes under one key is two
  // requests, and letting the client assert its own scope would hide that.
  semantic.scope_id = scopeId;
  semantic.principal_id = principalId;
  return semantic;
}

/**
 * The fingerprint that decides replay versus conflict.
 *
 * Key order cannot change it and array order is preserved, because two arrays
 * in this system carry meaning in their order: the blocks of a document read in
 * sequence, and the citations of a block in the order they were gathered.
 */
export function requestHash(command, { scopeId, principalId } = {}) {
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return hashCanonical("knowledge-request", REQUEST_HASH_VERSION, semanticCommand(command, { scopeId, principalId }));
}

export function canonicalCommand(command, context = {}) {
  return canonicalJson(semanticCommand(command, context));
}

/**
 * The content of a revision.
 *
 * `claim` and the citations are inside this hash, not beside it. They are the
 * two things that decide whether two revisions say the same thing, and a
 * content hash that omitted them would call a rewritten conclusion unchanged.
 */
export function contentHash({ title, claim, document, citations = [] } = {}) {
  const normalized = normalizeDocument(document, {
    documentKey: typeof title === "string" ? title : "document",
    citations,
  });
  return hashCanonical("knowledge-content", CONTENT_HASH_VERSION, {
    schema_version: DOCUMENT_VERSION,
    title: title ?? null,
    claim: claim ?? null,
    document: normalized.document,
    citations: normalized.citations.map((citation) => ({
      id: citation.id,
      excerpt: citation.excerpt ?? "",
      selector: citation.selector ?? null,
      source_ref: citation.source_ref ?? null,
      source_version_id: citation.source_version_id ?? null,
    })),
  });
}

/**
 * The revision: its content plus everything that is true of it but not of the
 * text. Kept separate so an unchanged claim under a new lifecycle state is a
 * new revision rather than a duplicate.
 */
export function revisionHash({ content_hash, state = {}, kind = null, action = null } = {}) {
  if (typeof content_hash !== "string" || !content_hash.startsWith("sha256:")) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return hashCanonical("knowledge-revision", REVISION_HASH_VERSION, {
    content_hash,
    state,
    kind,
    action,
  });
}

/** State changes alone -- verified, archived, restored -- without a new body. */
export function stateHash(state = {}) {
  return hashCanonical("knowledge-state", STATE_HASH_VERSION, state);
}

const NULLABLE_PATCH_FIELDS = Object.freeze(["identity_key", "review_due_at", "valid_until"]);
const LIST_PATCH_FIELDS = Object.freeze(["citations", "tags"]);

/**
 * Merge a patch without losing what the patch did not mention.
 *
 * Three things are different and used to be one: a field the patch omits keeps
 * what it had, a field set to null clears nullable metadata, and a field set to
 * `[]` empties a list. An edit that mentioned one title used to arrive as a
 * full replacement, so the conclusion became the title and the paragraphs became
 * zero -- not because anything asked for that, but because "absent" was the only
 * signal the code had.
 *
 * A patch that would leave a block pointing at a citation the patch also
 * removed is refused. Applying it would produce a document that still passes the
 * schema and no longer says what it claims to.
 */
export function applyPatch(stored, patch) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) throw new KnowledgeError("INVALID_ARGUMENT");

  const result = { ...stored };
  const cleared = [];
  const emptied = [];
  const changed = [];

  for (const key of keys) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) {
      if (!NULLABLE_PATCH_FIELDS.includes(key)) throw new KnowledgeError("INVALID_ARGUMENT");
      result[key] = null;
      cleared.push(key);
      continue;
    }
    if (LIST_PATCH_FIELDS.includes(key) && Array.isArray(value) && value.length === 0) {
      result[key] = [];
      emptied.push(key);
      continue;
    }
    result[key] = value;
    changed.push(key);
  }

  assertReferencesResolve(result);
  return {
    value: result,
    change: {
      changed: changed.sort(),
      cleared: cleared.sort(),
      emptied: emptied.sort(),
      preserved: Object.keys(stored).filter((key) => !keys.includes(key)).sort(),
    },
  };
}

/**
 * Every citation a block names must exist in the result.
 *
 * Checked against the merged object rather than the patch, because the two are
 * what the caller means together: a patch that drops a citation and leaves a
 * block referring to it is broken even though neither half looks wrong alone.
 */
export function assertReferencesResolve(candidate) {
  const citations = Array.isArray(candidate.citations) ? candidate.citations : [];
  const known = new Set(citations.map((citation) => citation?.id).filter(Boolean));
  for (const block of candidate.document?.blocks ?? []) {
    for (const citationId of block.citation_ids ?? []) {
      if (!known.has(citationId)) {
        throw new KnowledgeError("INVALID_ARGUMENT");
      }
    }
  }
  return candidate;
}

/**
 * What actually changed, for a receipt that has to say so honestly.
 *
 * A no-op edit reports no changed fields rather than claiming every field it
 * was sent, which is what lets a caller tell "stored" from "nothing to store".
 */
export function diffFields(before, after) {
  const fields = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...fields].filter((field) => (
    canonicalJson(before?.[field] ?? null) !== canonicalJson(after?.[field] ?? null)
  )).sort();
}
