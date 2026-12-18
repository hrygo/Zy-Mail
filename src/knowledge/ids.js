/**
 * Identity for knowledge objects, and stable identity for their parts.
 *
 * Two different questions live here. A knowledge id is minted once and never
 * changes, and it is deliberately looser than the base32 public ids elsewhere
 * in this codebase -- the V2 schema accepts any `^[A-Za-z][A-Za-z0-9_-]{2,127}$`
 * so an id that arrives from a conversion keeps its identity instead of being
 * rejected for not looking native.
 *
 * A block or citation id is the other question: it has to come out the same
 * twice. A caller may bring its own, but one that arrives blank is filled in
 * from the content, so re-serialising an unchanged document produces unchanged
 * ids. That is what lets a citation keep pointing at the same block after a
 * round trip, and what keeps a content hash stable across a no-op edit.
 */
import { createHash, randomBytes } from "node:crypto";

import { KnowledgeError } from "./errors.js";

export const KNOWLEDGE_ID_PATTERN_SOURCE = "^[A-Za-z][A-Za-z0-9_-]{2,127}$";
const KNOWLEDGE_ID_PATTERN = new RegExp(KNOWLEDGE_ID_PATTERN_SOURCE);

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

export function isKnowledgeId(value) {
  return typeof value === "string" && KNOWLEDGE_ID_PATTERN.test(value);
}

export function assertKnowledgeId(value, field = "id") {
  if (!isKnowledgeId(value)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

export function assertPublicStyleId(value, expectedPrefix) {
  if (!isKnowledgeId(value)) throw new KnowledgeError("INVALID_ARGUMENT");
  if (expectedPrefix !== undefined && !value.startsWith(`${expectedPrefix}_`)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

/**
 * 16 bytes to the 26-character base32 shape everything public uses.
 *
 * Exported so the offline migration can mint a *deterministic* id of the same
 * shape: a synthesized version id has to look native to every reader that
 * validates one, and has to come out the same on every run.
 */
export function encodeBase32(bytes) {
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

/** Mint a native-looking id. Callers that already have one keep theirs. */
export function newKnowledgeId(prefix, randomBytesImpl = randomBytes) {
  if (!/^[a-z][a-z0-9]{1,15}$/.test(prefix)) throw new TypeError("Invalid knowledge id prefix");
  const bytes = randomBytesImpl(16);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 16) throw new TypeError("Random source must return 16 bytes");
  return `${prefix}_${encodeBase32(bytes)}`;
}

/**
 * Derive a part id from what the part is.
 *
 * The document key is part of the input so the same paragraph appearing in two
 * entries does not collide, and the index is part of it so two identical
 * paragraphs in one document still get different ids. Truncating to 16 base32
 * characters keeps ids readable in a URL while staying far outside the range
 * where a collision is plausible.
 */
export function stablePartId(prefix, documentKey, index, value, canonicalize) {
  const digest = createHash("sha256")
    .update(`${prefix}\0${documentKey}\0${index}\0`, "utf8")
    .update(canonicalize(value), "utf8")
    .digest();
  return `${prefix}_${encodeBase32(digest.subarray(0, 10))}`;
}

/**
 * Fill in missing part ids and refuse duplicates.
 *
 * A caller-supplied id that repeats is a conflict, not something to rename: the
 * second block would silently inherit the first one's citation list, and the
 * resulting document would still satisfy the schema while saying something
 * untrue.
 */
export function assignPartIds(parts, { prefix, documentKey, idOf, valueOf, canonicalize, label }) {
  const seen = new Set();
  return parts.map((part, index) => {
    const supplied = idOf(part);
    const id = supplied === undefined || supplied === null || supplied === ""
      ? stablePartId(prefix, documentKey, index, valueOf(part), canonicalize)
      : assertKnowledgeId(supplied, `${label}.id`);
    if (seen.has(id)) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
    seen.add(id);
    return { ...part, id };
  });
}
