/**
 * Turning a reference into one immutable source version.
 *
 * The account is part of the identity, not a decoration on it. The same
 * `api_mid` can exist in two accounts -- a forwarded copy, a second mailbox,
 * a test instance pointed at the same server -- and a key built from the message
 * id alone merges them. Two notes then cite "the same" mail and a reader who is
 * cleared for one gets the other. So `source_key` is built from the account
 * first, and a locator that omits an account is refused rather than defaulted.
 *
 * The second thing this file is careful about is time. A version captured during
 * a migration has no honest capture date, and writing the migration's date into
 * `captured_at` invents a fact: later, "when was this actually received?" has an
 * answer, and it is wrong. An unknown capture time stays null and the version is
 * marked unverifiable, which is a weaker claim that is at least true.
 */
import { createHash } from "node:crypto";

import { KnowledgeError } from "./errors.js";
import { isKnowledgeId, newKnowledgeId } from "./ids.js";

export const SOURCE_KINDS = Object.freeze(["email", "attachment", "file", "derived", "user_assertion"]);
export const VERIFICATION_STATES = Object.freeze(["captured", "reference_verified", "unverifiable", "missing"]);

const LOCATOR_FIELDS = Object.freeze({
  email: Object.freeze(["account_key", "api_mid"]),
  attachment: Object.freeze(["account_key", "api_mid", "remote_id"]),
  file: Object.freeze(["account_key", "relative_path"]),
  derived: Object.freeze(["parent_source_version_id"]),
  user_assertion: Object.freeze(["assertion_id"]),
});

const IDENTIFIER_LIMITS = Object.freeze({
  account_key: 256,
  api_mid: 512,
  remote_id: 512,
  relative_path: 1024,
});

function requireText(value, field) {
  const limit = IDENTIFIER_LIMITS[field] ?? 256;
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
  }
  if (value.includes("\0") || /[\r\n]/.test(value)) throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
  return value;
}

/**
 * Validate a locator and derive the key it names.
 *
 * Strict per kind, and strict about extra fields: a locator carrying an
 * `api_mid` on a `file` source is not a file locator with extra data, it is a
 * request to resolve something else, and accepting it would let a caller aim a
 * file citation at a message.
 */
export function resolveLocator(sourceRef) {
  const sourceKind = sourceRef?.source_kind;
  if (!SOURCE_KINDS.includes(sourceKind)) throw new KnowledgeError("SOURCE_KIND_UNSUPPORTED");
  const locator = sourceRef?.locator;
  const allowed = LOCATOR_FIELDS[sourceKind];
  if (!locator || typeof locator !== "object" || Array.isArray(locator)) {
    throw new KnowledgeError("SOURCE_LOCATOR_INVALID", { details: { missing_fields: [...allowed] } });
  }
  const missing = allowed.filter((field) => !Object.hasOwn(locator, field));
  const unexpected = Object.keys(locator).filter((field) => !allowed.includes(field));
  const invalid = allowed.filter((field) => {
    if (!Object.hasOwn(locator, field)) return false;
    try { requireText(locator[field], field); return false; } catch { return true; }
  });
  if (sourceKind === "derived" && !missing.includes("parent_source_version_id")
    && !isKnowledgeId(locator.parent_source_version_id) && !invalid.includes("parent_source_version_id")) invalid.push("parent_source_version_id");
  if (sourceKind === "user_assertion" && !missing.includes("assertion_id")
    && !isKnowledgeId(locator.assertion_id) && !invalid.includes("assertion_id")) invalid.push("assertion_id");
  if (missing.length || unexpected.length || invalid.length) {
    throw new KnowledgeError("SOURCE_LOCATOR_INVALID", { details: {
      ...(missing.length ? { missing_fields: missing } : {}),
      ...(unexpected.length ? { unexpected_fields: unexpected } : {}),
      ...(invalid.length ? { invalid_fields: invalid } : {}),
    } });
  }
  return Object.freeze({
    source_kind: sourceKind,
    locator: Object.freeze({ ...locator }),
    source_key: buildSourceKey(sourceKind, locator),
  });
}

/**
 * The identity of a source.
 *
 * Account-scoped for everything that lives on a server, and content-addressed
 * only for derived sources, whose parent already carries the account. Two
 * accounts' identical `api_mid` therefore produce two different keys, which is
 * the entire point.
 */
export function buildSourceKey(sourceKind, locator) {
  switch (sourceKind) {
    case "email":
      return `email\0${locator.account_key}\0${locator.api_mid}`;
    case "attachment":
      return `attachment\0${locator.account_key}\0${locator.api_mid}\0${locator.remote_id}`;
    case "file":
      return `file\0${locator.account_key}\0${locator.relative_path}`;
    case "derived":
      return `derived\0${locator.parent_source_version_id}`;
    case "user_assertion":
      return `assertion\0${locator.assertion_id}`;
    default:
      throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
  }
}

/**
 * How to select a stored key so JavaScript can read it back.
 *
 * `node:sqlite` returns TEXT through a NUL-terminated C string, so a plain
 * `SELECT source_key` hands back `"email"` for `"email\0account\0mid"`. The
 * bytes in the database are intact and `WHERE source_key = ?` still matches —
 * SQL compares the stored bytes — but a consumer that reads the column and
 * feeds the value back into a query matches nothing, and two sources whose keys
 * share a prefix look identical. Reading as a BLOB and decoding keeps the
 * identity whole. Measured on Node 22.22.2: `length(k)` is 5 while
 * `hex(k)` is the full `65 6D 61 69 6C 00 …`.
 */
export const SOURCE_KEY_SELECT = "CAST(source_key AS BLOB) AS source_key";

export function decodeSourceKey(value) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return typeof value === "string" ? value : "";
}

/**
 * The fingerprint is over the canonicalised content, not the reference.
 *
 * Two captures of the same unchanged mail produce the same fingerprint and
 * collapse to one version; a mail that was edited in the server produces a
 * different one and becomes a second version beside the first, leaving the old
 * revision still pointing at what it originally cited.
 */
export function canonicalFingerprint(sourceKind, canonicalValue) {
  return `sha256:${createHash("sha256")
    .update(`knowledge-source\0v1\0${sourceKind}\0`, "utf8")
    .update(JSON.stringify(sortDeep(canonicalValue)), "utf8")
    .digest("hex")}`;
}

/**
 * The one definition of what an email snapshot is.
 *
 * Both halves come from the same object on purpose. The serialised form is what
 * goes into the object store; the object itself is what a citation fingerprints.
 * Building the two separately is how a system ends up with a citation that
 * verifies against bytes nobody stored -- and because the field list is frozen,
 * a snapshot taken today has to serialise identically to one taken last year, or
 * every historical citation would read as a mismatch.
 */
export const EMAIL_SNAPSHOT_SCHEMA_VERSION = 1;
export const EMAIL_SNAPSHOT_MEDIA_TYPE = "application/vnd.zymail.email-snapshot+json";

const EMAIL_SNAPSHOT_FIELDS = Object.freeze([
  "api_mid",
  "message_id",
  "subject",
  "from_addr",
  "from_name",
  "to_addr",
  "cc_addr",
  "date",
  "direction",
  "to_list",
  "cc_list",
  "in_reply_to",
  "references_hdr",
  "thread_id",
  "thread_source",
  "thread_root_api_mid",
  "thread_updated_at",
  "text_body",
  "html_body",
]);

const snapshotText = (value) => {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : String(value);
};

export function emailSnapshotPayload(row, index) {
  const hasBody = [row?.text_body, row?.html_body]
    .some((value) => typeof value === "string" && value.trim() !== "");
  if (!hasBody) throw new KnowledgeError("SOURCE_NOT_AVAILABLE", { details: { index } });

  const snapshot = { schema_version: EMAIL_SNAPSHOT_SCHEMA_VERSION, source_type: "email" };
  for (const field of EMAIL_SNAPSHOT_FIELDS) snapshot[field] = snapshotText(row[field]);
  return Object.freeze({
    snapshot: Object.freeze(snapshot),
    bytes: Buffer.from(stableStringify(snapshot), "utf8"),
  });
}

/** Key order fixed, so the same object always produces the same bytes. */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]));
  }
  return value;
}

/**
 * Find the version this reference resolves to.
 *
 * Deduplication happens here, inside the caller's transaction, and it is a
 * lookup rather than a constraint: the table carries no uniqueness on
 * (source_key, fingerprint) because the rows that arrived during a conversion
 * are history and deleting them to satisfy a constraint would delete the only
 * record that some old revision cites. Duplicates are therefore kept, and a
 * second one is simply not chosen again.
 */
export function findReusableVersion(db, { sourceKey, fingerprint }) {
  return db.prepare(
    `SELECT source_version_id, verification, resource_id, captured_at
       FROM knowledge_sources
      WHERE source_key = ? AND fingerprint = ?
      ORDER BY created_at ASC, source_version_id ASC
      LIMIT 1`,
  ).get(sourceKey, fingerprint) ?? null;
}

export function versionsForSource(db, sourceKey) {
  return db.prepare(
    "SELECT * FROM knowledge_sources WHERE source_key = ? ORDER BY created_at ASC, source_version_id ASC",
  ).all(sourceKey);
}

/**
 * Insert one immutable version.
 *
 * `captured_at` is passed in only when it is genuinely known. The column is
 * nullable for exactly this reason, and filling it with the time a conversion
 * happened would turn an unknown into a confident wrong answer.
 */
export function insertVersion(db, {
  sourceKind,
  sourceKey,
  fingerprint,
  locator,
  provenance = {},
  sensitivity = "normal",
  verification = "reference_verified",
  resourceId = null,
  capturedAt = null,
  parentSourceVersionId = null,
  createdBy,
  now,
  randomBytes,
}) {
  if (!VERIFICATION_STATES.includes(verification)) throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
  if (verification === "captured" && (resourceId === null || capturedAt === null)) {
    throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
  }
  const sourceVersionId = newKnowledgeId("sv", randomBytes);
  db.prepare(
    `INSERT INTO knowledge_sources
       (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
        resource_id, parent_source_version_id, verification, sensitivity, locator_json,
        provenance_json, captured_at, created_by, created_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sourceVersionId,
    sourceKey,
    sourceKind,
    fingerprint,
    resourceId,
    parentSourceVersionId,
    verification,
    sensitivity,
    JSON.stringify(locator),
    JSON.stringify(provenance),
    capturedAt,
    createdBy,
    now,
  );
  return { source_version_id: sourceVersionId, verification, captured_at: capturedAt };
}

export { LOCATOR_FIELDS };
