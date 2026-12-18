/**
 * The knowledge-domain mappers: one legacy row in, one V2 row out.
 *
 * Three rules in this file are the whole reason the migration is not a copy:
 *
 * 1. A source version is only called verified when the bytes were re-checked.
 *    `verification_state = 'verified'` in the old database is a claim made at
 *    capture time; the mapping re-hashes the stored object and only then says
 *    `reference_verified`. A fingerprint that moved, or an object that is gone,
 *    becomes `unverifiable`/`missing` -- never a borrowed success.
 * 2. `knowledge_revision_sources` order is data. Its rows have no INTEGER
 *    PRIMARY KEY, so the ordinal is the rowid, and a citation id is derived
 *    from (revision, ordinal). Gaps stay gaps: citation ids encode the ordinal
 *    they came from, so a revision whose sources are ordinals 1, 5 and 9 keeps
 *    exactly that shape instead of being renumbered into 1, 2, 3. The legacy
 *    `paragraphs_json[].source_indexes` are positions in that ordered list
 *    (0-based, dense, validated against `sources.length` in
 *    `src/workspace/knowledge.js`), never ordinals themselves -- the index is
 *    translated through the ordered ordinal list, and an index that lands
 *    outside it is reported, not clamped.
 * 3. Text is never dropped. The old `body_markdown` is the authoritative text
 *    and becomes a block; `paragraphs_json` annotates it, and a paragraph that
 *    cannot be located in the body is still preserved as its own block rather
 *    than being matched by similarity.
 */
import { createHash } from "node:crypto";

import { encodeBase32 } from "../../knowledge/ids.js";
import { maxSensitivity } from "../../knowledge/policy.js";
import { hashCanonical } from "../../workspace/canonical.js";
import { MigrationError } from "../errors.js";

/** V2 block kinds, from contracts/document.schema.json. */
export const BLOCK_KINDS = Object.freeze(["paragraph", "heading", "quote", "list_item", "code"]);
/** Every legacy paragraph kind, mapped explicitly. Anything else is a blocker. */
export const PARAGRAPH_KIND_MAP = Object.freeze({
  quote: "quote",
  observation: "paragraph",
  inference: "paragraph",
  recommendation: "paragraph",
  unclassified: "paragraph",
  paragraph: "paragraph",
  heading: "heading",
  list_item: "list_item",
  code: "code",
});

export function mapBlockKind(kind, where) {
  const mapped = PARAGRAPH_KIND_MAP[kind];
  if (!mapped) {
    throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "paragraph.kind", value: String(kind), where });
  }
  return mapped;
}

export function parseJson(text, fallback) {
  if (text === null || text === undefined) return fallback;
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** The citation id for one (revision, ordinal) pair -- stable across runs. */
export function citationIdFor(revisionId, ordinal) {
  return `cite_${revisionId}_${ordinal}`;
}

export function blockIdFor(revisionId, index) {
  return `bk_${revisionId}_${index}`;
}

export function namedBlockIdFor(revisionId, name, index) {
  return `bk_${revisionId}_${name}_${index}`;
}

/** One V2 block may hold at most 32768 characters (document.schema.json). */
export const BLOCK_TEXT_LIMIT = 32768;
/** One stored citation excerpt may hold at most 4096 characters. */
export const EXCERPT_TEXT_LIMIT = 4096;

/**
 * Fit a legacy excerpt into the stored-citation contract.
 *
 * The V2 citation excerpt is capped at 4096 characters; the legacy column is
 * not. The full text stays in the raw export, the citation keeps a truncation
 * of it, and `onTruncate` records that the cut happened rather than letting a
 * reader believe the excerpt is the whole quote.
 */
export function clampExcerpt(text, { citationId = null, onTruncate = null } = {}) {
  const value = typeof text === "string" ? text : "";
  if (value.length <= EXCERPT_TEXT_LIMIT) return value;
  if (typeof onTruncate === "function") onTruncate({ citation_id: citationId, original_length: value.length });
  return value.slice(0, EXCERPT_TEXT_LIMIT);
}

/** Split text into block-sized pieces without dropping or reordering a byte. */
export function chunkText(text, limit = BLOCK_TEXT_LIMIT) {
  if (typeof text !== "string" || text === "") return [];
  const pieces = [];
  for (let offset = 0; offset < text.length; offset += limit) pieces.push(text.slice(offset, offset + limit));
  return pieces;
}

function legacyBlockText(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * The `context` / `facts_json` / `implications_json` columns, each turned into
 * its own named block.
 *
 * The mapping document forbids dropping these three: they are rendered today
 * (`src/workspace/projection.js` reads all of them) and the legacy row is the
 * only copy. They cannot become one opaque JSON blob either, so each entry
 * becomes a block whose id names the column it came from; the original text is
 * kept verbatim in `state_json.origin` for byte-level comparison.
 */
export function legacyNamedBlocks(revisionId, { context, facts, implications }) {
  const blocks = [];
  const counters = new Map();
  const push = (name, kind, pieces) => {
    for (const piece of pieces) {
      const index = counters.get(name) ?? 0;
      counters.set(name, index + 1);
      blocks.push({ id: namedBlockIdFor(revisionId, name, index), kind, text: piece, citation_ids: [] });
    }
  };
  for (const piece of chunkText(typeof context === "string" ? context : "")) push("ctx", "paragraph", [piece]);
  if (Array.isArray(facts)) {
    push("facts", "list_item", facts.map((item) => legacyBlockText(item)).flatMap((text) => chunkText(text)));
  } else if (facts && typeof facts === "object") {
    push("facts", "list_item", Object.entries(facts).map(([key, value]) => `${key}: ${legacyBlockText(value)}`).flatMap((text) => chunkText(text)));
  }
  if (Array.isArray(implications)) {
    for (const item of implications) {
      const kind = typeof item === "string" ? "list_item" : "code";
      push("impl", kind, chunkText(legacyBlockText(item)));
    }
  }
  return blocks;
}

/**
 * Legacy `source_kind` -> V2 `source_kind`.
 *
 * The two enums are close but not identical: `legacy_file` is `file` in V2, and
 * V2 has `user_assertion` which the old schema had no way to write. An unknown
 * value blocks instead of defaulting, because a source with the wrong kind is
 * a source whose locator will be read by the wrong resolver.
 */
export function sourceKindOf(legacyKind, where) {
  switch (legacyKind) {
    case "email": return "email";
    case "attachment": return "attachment";
    case "legacy_file": return "file";
    case "derived": return "derived";
    case "user_assertion": return "user_assertion";
    default:
      throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "workspace_sources.source_kind", value: String(legacyKind), where });
  }
}

/**
 * The verification a migrated source may claim.
 *
 * `bytesMatch` is the answer to "did we re-hash the stored object just now":
 * `true`/`false` when the bytes were read, `"absent"` when the object is gone,
 * and `null` when this run could not check (no object root, or the resource is
 * external). A missing object is never "captured" -- `captured` means we hold
 * the snapshot, and by definition we do not.
 */
export function verificationOf({ verificationState, availability, resourcePresent, bytesMatch }) {
  if (!resourcePresent || availability === "missing" || bytesMatch === "absent") return "missing";
  if (availability === "changed_external" || availability === "unverifiable") return "unverifiable";
  if (verificationState === "pending_fingerprint") return "unverifiable";
  if (bytesMatch === false) return "unverifiable";
  if (verificationState === "verified" && bytesMatch === true) return "reference_verified";
  if ((verificationState === "verified" || verificationState === "superseded") && bytesMatch === null) return "captured";
  return "unverifiable";
}

function locatorFor(kind, row, ctx) {
  const extra = ctx.locators?.bySourceId?.get(row.source_id) ?? {};
  switch (kind) {
    case "email":
      return { kind: "email", account_key: ctx.accountKey ?? "local", ...extra };
    case "attachment":
      return { kind: "attachment", account_key: ctx.accountKey ?? "local", ...extra };
    case "file":
      return { kind: "file", ...extra };
    case "derived":
      return { kind: "derived", ...extra };
    default:
      return { kind: "legacy", ...extra };
  }
}

function sourceKeyFor(kind, row, ctx) {
  const locator = locatorFor(kind, row, ctx);
  switch (kind) {
    case "email":
      return `email:${locator.account_key}:${locator.api_mid ?? locator.message_id ?? locator.email_id ?? row.source_id}`;
    case "attachment":
      return `attachment:${locator.account_key}:${locator.attachment_id ?? row.source_id}`;
    case "file":
      return `file:${locator.root_key ?? "local"}:${locator.relative_path ?? row.source_id}`;
    case "derived":
      return `derived:${row.source_id}`;
    default:
      return `legacy:${row.source_id}`;
  }
}

/**
 * Merge the source head, the version row and the kind-specific locator into one
 * `knowledge_sources` row.
 *
 * The old model split a source across up to five tables; V2 says one row is one
 * source version. The version row is the spine -- a head with no version
 * becomes an explicit `missing` version rather than a row that pretends to have
 * content.
 */
export function buildKnowledgeSources({
  versions, heads, locators, resourcesById, emailsById, attachmentsById, evidenceRefs,
  bytesMatchOf, migrationId, accountKey = "local",
}) {
  const records = [];
  const blockers = [];
  const headById = new Map(heads.map((head) => [head.source_id, head]));
  const locatorsBySourceId = new Map();
  for (const [sourceId, extra] of locators) {
    locatorsBySourceId.set(sourceId, { ...(locatorsBySourceId.get(sourceId) ?? {}), ...extra });
  }
  const evidenceByVersion = new Map();
  for (const ref of evidenceRefs) {
    const list = evidenceByVersion.get(ref.source_version_id) ?? [];
    list.push(ref);
    evidenceByVersion.set(ref.source_version_id, list);
  }

  const ctx = { locators: { bySourceId: locatorsBySourceId }, accountKey };

  for (const version of versions) {
    const head = headById.get(version.source_id) ?? null;
    if (!head) {
      blockers.push({ code: "SOURCE_HEAD_MISSING", source_version_id: version.source_version_id, source_id: version.source_id });
      continue;
    }
    const kind = sourceKindOf(head.source_kind, `source_versions:${version.source_version_id}`);
    const resource = version.content_resource_id ? resourcesById.get(version.content_resource_id) ?? null : null;
    const bytesMatch = resource ? bytesMatchOf(resource, version) : null;
    const verification = verificationOf({
      verificationState: version.verification_state,
      availability: version.availability,
      resourcePresent: Boolean(resource),
      bytesMatch,
    });
    const hasEvidence = (evidenceByVersion.get(version.source_version_id) ?? []).length > 0;
    const sensitive = (head.sensitivity === "restricted" ? "restricted" : head.sensitivity) ?? "normal";
    const row = {
      source_version_id: version.source_version_id,
      source_key: sourceKeyFor(kind, { ...version, ...head }, ctx),
      source_kind: kind,
      fingerprint: version.canonical_hash,
      canonicalization_version: String(version.canonicalization_version),
      resource_id: resource?.resource_id ?? null,
      parent_source_version_id: null,
      verification: verification === "reference_verified" && !hasEvidence ? "reference_verified" : verification,
      sensitivity: sensitive,
      locator_json: JSON.stringify(locatorFor(kind, { ...version, ...head }, ctx)),
      provenance_json: JSON.stringify({
        schema_version: 1,
        origin_kind: "migration",
        legacy_source_id: version.source_id,
        legacy_version_no: version.version_no,
        legacy_source_version: head.version ?? null,
        legacy_lifecycle_state: head.lifecycle_state ?? null,
        parser: version.parser_name ?? null,
        parser_version: version.parser_version ?? null,
        source_row_hash: version.canonical_hash,
        migration_id: migrationId,
      }),
      captured_at: verification === "captured" || verification === "reference_verified" ? version.captured_at : null,
      created_by: version.created_by ?? "migration",
      created_at: version.created_at,
    };
    // A `captured` claim requires the snapshot we actually hold.
    if (row.verification === "captured" && row.resource_id === null) {
      row.verification = "missing";
      row.captured_at = null;
    }
    records.push(row);
  }
  return { records, blockers, headById, evidenceByVersion };
}

/**
 * The legacy reference fingerprints, reproduced for the migration only.
 *
 * 1.17.x's default write path stored a citation without a source version:
 * `source_state = 'reference_resolved'` with a `stable_id` and a fingerprint,
 * `source_version_id` NULL. The fingerprint is `hashCanonical` over either the
 * mail's header/body columns or the attachment's metadata under the
 * `source-reference-*` domains -- the exact recipe the deleted
 * `src/workspace/source-reference-resolver.js` used.
 *
 * It is reproduced here rather than taken on faith because the Runbook makes
 * the match the test: a migrated citation may only claim `reference_verified`
 * when the fingerprint recomputed from today's local record equals the stored
 * one. A mismatch downgrades to `unverifiable`; it never invents a capture.
 * The field list is the old resolver's, byte for byte, including the
 * `textValue` treatment: a missing value is `null`, everything else is a
 * string.
 */
function referenceText(value) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : String(value);
}

export function emailReferenceFingerprint(row) {
  return hashCanonical("source-reference-email", 1, {
    schema_version: 1,
    api_mid: referenceText(row.api_mid),
    message_id: referenceText(row.message_id),
    subject: referenceText(row.subject),
    from_addr: referenceText(row.from_addr),
    from_name: referenceText(row.from_name),
    to_addr: referenceText(row.to_addr),
    cc_addr: referenceText(row.cc_addr),
    to_list: referenceText(row.to_list),
    cc_list: referenceText(row.cc_list),
    date: referenceText(row.date),
    direction: referenceText(row.direction),
    thread_id: referenceText(row.thread_id),
    thread_source: referenceText(row.thread_source),
    thread_root_api_mid: referenceText(row.thread_root_api_mid),
    thread_updated_at: referenceText(row.thread_updated_at),
    in_reply_to: referenceText(row.in_reply_to),
    references_hdr: referenceText(row.references_hdr),
    text_body: referenceText(row.text_body),
    html_body: referenceText(row.html_body),
  });
}

export function attachmentReferenceFingerprint(row) {
  return hashCanonical("source-reference-attachment", 1, {
    schema_version: 1,
    api_mid: referenceText(row.api_mid),
    remote_id: referenceText(row.remote_id),
    filename: referenceText(row.filename),
    mime_type: referenceText(row.mime_type),
    size: row.size === undefined ? null : row.size,
    content_summary: referenceText(row.content_summary),
    category: referenceText(row.category),
    object_hash: referenceText(row.object_hash),
  });
}

/** The legacy three-value sensitivity enum, as the entry mapper reads it. */
const LEGACY_SENSITIVITY_MAP = Object.freeze({
  normal: "normal",
  sensitive: "sensitive",
  confidential: "sensitive",
  restricted: "restricted",
});

/**
 * A deterministic version id of the shape every public id has.
 *
 * `newKnowledgeId("sv")` is random by contract, and a migration may not be:
 * two runs over the same archive have to produce the same target bytes, and
 * the Runbook asks for "明确、确定性的迁移 ID". So the 16 bytes are a hash of
 * the reference rather than a random draw, and the encoding is the same one.
 */
function deterministicSourceVersionId(seed) {
  return `sv_${encodeBase32(createHash("sha256").update(seed).digest().subarray(0, 16))}`;
}

/**
 * Give every reference-only citation an explainable source version.
 *
 * The inputs are the `knowledge_revision_sources` rows and the sources the
 * version mapper already produced. A row that carries a materialized version
 * is passed straight through; a row whose version is absent (1.17.x's
 * `reference_resolved` shape, and 20 of 20 rows on a real machine) gets a
 * synthesized one:
 *
 * - `reference_verified` only when the recomputed legacy fingerprint matches
 *   the stored one and the row says it was resolved;
 * - `unverifiable` when the local record exists but the fingerprint moved, or
 *   when the citation itself was already `reference_unavailable`;
 * - `missing` when the stable id no longer names any local record.
 *
 * One row per reference, deduplicated by (kind, stable id, fingerprint), so
 * two revisions citing the same unchanged mail share one version. `captured`
 * and a `captured_at` are never synthesized.
 */
export function buildReferenceOnlySources({
  citations = [],
  sources = [],
  emailsById = new Map(),
  attachmentsById = new Map(),
  sensitivityByRevision = new Map(),
  migrationId = null,
  accountKey = "local",
} = {}) {
  const records = [];
  const blockers = [];
  const idByCitation = new Map();
  const blockedCitations = new Set();
  const recordsByReference = new Map();
  const knownIds = new Set(sources.map((row) => row.source_version_id));
  // Reuse an existing row when the reference mapper already produced the same
  // (source key, fingerprint): a second version of the same bytes would split
  // one citation edge into two identities.
  const reusableByReference = new Map(
    sources.map((row) => [`${row.source_key}\u0000${row.fingerprint}`, row.source_version_id]),
  );
  const emailByApiMid = new Map();
  for (const email of emailsById.values()) {
    if (email?.api_mid) emailByApiMid.set(email.api_mid, email);
  }
  const attachmentByKey = new Map();
  for (const attachment of attachmentsById.values()) {
    if (attachment?.remote_id) attachmentByKey.set(`${attachment.email_id}\u0000${attachment.remote_id}`, attachment);
  }

  const resolveReference = (row) => {
    if (row.source_type === "email") {
      const email = emailByApiMid.get(row.stable_id) ?? null;
      const matches = Boolean(email) && emailReferenceFingerprint(email) === row.fingerprint;
      return {
        kind: "email",
        found: Boolean(email),
        matches,
        key: `email:${accountKey}:${row.stable_id}`,
        locator: {
          kind: "email",
          account_key: accountKey,
          api_mid: row.stable_id,
          email_id: email?.id ?? null,
          message_id: email?.message_id ?? null,
          thread_id: email?.thread_id ?? null,
        },
        details: { api_mid: row.stable_id, email_id: email?.id ?? null, reference_check: matches ? "fingerprint_match" : (email ? "fingerprint_mismatch" : "record_absent") },
      };
    }
    if (row.source_type === "attachment") {
      const parsed = parseJson(row.stable_id, null);
      const apiMid = typeof parsed?.api_mid === "string" ? parsed.api_mid : null;
      const remoteId = typeof parsed?.remote_id === "string" ? parsed.remote_id : null;
      if (apiMid === null || remoteId === null) return null;
      const email = emailByApiMid.get(apiMid) ?? null;
      const attachment = email ? attachmentByKey.get(`${email.id}\u0000${remoteId}`) ?? null : null;
      const matches = Boolean(attachment)
        && attachmentReferenceFingerprint({ ...attachment, api_mid: apiMid }) === row.fingerprint;
      return {
        kind: "attachment",
        found: Boolean(attachment),
        matches,
        key: `attachment:${accountKey}:${attachment?.id ?? remoteId}`,
        locator: {
          kind: "attachment",
          account_key: accountKey,
          api_mid: apiMid,
          remote_id: remoteId,
          attachment_id: attachment?.id ?? null,
          email_id: email?.id ?? null,
        },
        details: { api_mid: apiMid, remote_id: remoteId, attachment_id: attachment?.id ?? null, reference_check: matches ? "fingerprint_match" : (attachment ? "fingerprint_mismatch" : "record_absent") },
      };
    }
    return null;
  };

  for (const row of citations) {
    const citationKey = `${row.revision_id}\u0000${row._source_ordinal}`;
    const claimedVersion = typeof row.source_version_id === "string" && row.source_version_id !== ""
      ? row.source_version_id
      : null;
    if (claimedVersion !== null) {
      // A row that *names* a version the source does not have is a dangling
      // claim, not the reference-only shape below: it stays a blocker, because
      // inventing a version for it would hide an integrity failure.
      if (knownIds.has(claimedVersion)) {
        idByCitation.set(citationKey, claimedVersion);
        continue;
      }
      blockers.push({
        code: "SOURCE_FINGERPRINT_MISMATCH",
        source: "knowledge_revision_sources",
        id: `${row.revision_id}:${row._source_ordinal}`,
        details: { revision_id: row.revision_id, source_version_id: claimedVersion },
      });
      blockedCitations.add(citationKey);
      continue;
    }
    if (row.source_state !== "reference_resolved" && row.source_state !== "reference_unavailable") {
      // No version and no reference state: nothing says this row can be
      // explained as a reference, so it is not synthesized.
      blockers.push({
        code: "SOURCE_FINGERPRINT_MISMATCH",
        source: "knowledge_revision_sources",
        id: `${row.revision_id}:${row._source_ordinal}`,
        details: { revision_id: row.revision_id, source_version_id: null, source_state: row.source_state ?? null },
      });
      blockedCitations.add(citationKey);
      continue;
    }
    const resolved = resolveReference(row);
    if (!resolved) {
      blockers.push({
        code: "UNMAPPED_SOURCE_VALUE",
        source: "knowledge_revision_sources",
        id: `${row.revision_id}:${row._source_ordinal}`,
        details: { field: "knowledge_revision_sources.source_type", value: String(row.source_type), stable_id: row.stable_id ?? null },
      });
      blockedCitations.add(citationKey);
      continue;
    }
    const referenceKey = `${row.source_type}\u0000${row.stable_id}\u0000${row.fingerprint}`;
    const sensitivity = LEGACY_SENSITIVITY_MAP[sensitivityByRevision.get(row.revision_id)] ?? "normal";
    const reusableId = reusableByReference.get(`${resolved.key}\u0000${row.fingerprint}`) ?? null;
    if (reusableId) {
      idByCitation.set(citationKey, reusableId);
      continue;
    }
    const existing = recordsByReference.get(referenceKey) ?? null;
    if (existing) {
      existing.sensitivity = maxSensitivity([existing.sensitivity, sensitivity]);
      idByCitation.set(citationKey, existing.source_version_id);
      continue;
    }
    const verification = row.source_state === "reference_resolved" && resolved.matches
      ? "reference_verified"
      : (resolved.found ? "unverifiable" : "missing");
    const record = {
      source_version_id: deterministicSourceVersionId(`${resolved.key}\u0000${row.fingerprint}`),
      source_key: resolved.key,
      source_kind: resolved.kind,
      fingerprint: row.fingerprint,
      canonicalization_version: "1",
      resource_id: null,
      parent_source_version_id: null,
      verification,
      sensitivity,
      locator_json: JSON.stringify(resolved.locator),
      provenance_json: JSON.stringify({
        schema_version: 1,
        origin_kind: "migration_reference",
        legacy_source_id: null,
        legacy_source_type: row.source_type,
        legacy_stable_id: row.stable_id,
        legacy_source_state: row.source_state,
        legacy_fingerprint: row.fingerprint,
        reference_check: resolved.details.reference_check,
        legacy_detail: resolved.details,
        migration_id: migrationId,
      }),
      captured_at: null,
      created_by: "migration",
      created_at: row.created_at,
    };
    recordsByReference.set(referenceKey, record);
    records.push(record);
    knownIds.add(record.source_version_id);
    idByCitation.set(citationKey, record.source_version_id);
  }
  return { records, blockers, idByCitation, blockedCitations };
}

/**
 * Turn the per-table locator rows into the small objects the source mapper
 * spreads into `locator_json`.
 */
export function locatorRows({ emailSources, attachmentSources, legacyFileSources, derivedSources, emailsById, attachmentsById }) {
  const list = [];
  for (const row of emailSources) {
    const email = emailsById.get(row.email_id);
    list.push([row.source_id, {
      email_id: row.email_id,
      api_mid: email?.message_id ?? null,
      message_id: email?.message_id ?? null,
      thread_id: email?.thread_id ?? null,
    }]);
  }
  for (const row of attachmentSources) {
    const attachment = attachmentsById.get(row.attachment_id);
    list.push([row.source_id, {
      attachment_id: row.attachment_id,
      email_id: attachment?.email_id ?? null,
      remote_id: attachment?.remote_id ?? attachment?.part_id ?? null,
    }]);
  }
  for (const row of legacyFileSources) {
    list.push([row.source_id, {
      root_key: row.root_key,
      relative_path: row.relative_path,
      identity: parseJson(row.identity_json, null),
    }]);
  }
  for (const row of derivedSources) {
    list.push([row.source_id, { parent_source_version_id: row.parent_source_version_id }]);
  }
  return list;
}

/**
 * The four resource columns whose vocabulary changed, decided once.
 *
 * This is the same mapping the product already agreed on in
 * `src/services/attachment-content-store.js`: `size` -> `size_bytes`,
 * `managed_object` -> `object`, `trashed`/`purged` -> `archived`, and
 * `unverifiable` -> `unverified`. Re-deriving it here would be a second
 * opinion about the same column, which is how two halves of a system end up
 * disagreeing about whether an attachment exists.
 *
 * `database_native` and `derived_cache` have no managed object behind them, so
 * they become `external` -- the same reading the consumer takes when it refuses
 * to send from a resource whose bytes the store does not vouch for. An unknown
 * value blocks.
 */
export const STORAGE_CLASS_MAP = Object.freeze({
  managed_object: "object",
  external_legacy: "external",
  database_native: "external",
  derived_cache: "external",
  object: "object",
  external: "external",
  missing: "missing",
});
export const AVAILABILITY_MAP = Object.freeze({
  available: "available",
  missing: "missing",
  changed_external: "unverified",
  unverifiable: "unverified",
  unverified: "unverified",
});
export const LIFECYCLE_MAP = Object.freeze({
  active: "active",
  quarantined: "quarantined",
  trashed: "archived",
  purged: "archived",
  archived: "archived",
});

/** `workspace_resources` -> `workspace_resources`, enums mapped explicitly. */
export function buildResources(rows) {
  const records = [];
  const blockers = [];
  for (const row of rows) {
    const storageClass = STORAGE_CLASS_MAP[row.storage_class];
    const availability = AVAILABILITY_MAP[row.availability];
    const lifecycle = LIFECYCLE_MAP[row.lifecycle_state];
    if (!storageClass || !availability || !lifecycle) {
      blockers.push({
        code: "UNMAPPED_SOURCE_VALUE",
        source: "workspace_resources",
        id: row.resource_id,
        details: { storage_class: row.storage_class, availability: row.availability, lifecycle_state: row.lifecycle_state },
      });
      continue;
    }
    if (storageClass === "object" && (!row.object_hash || !row.object_key)) {
      blockers.push({
        code: "UNMAPPED_SOURCE_VALUE",
        source: "workspace_resources",
        id: row.resource_id,
        details: { reason: "managed_object_without_object_identity" },
      });
      continue;
    }
    records.push({
      resource_id: row.resource_id,
      version: row.version,
      kind: row.kind,
      storage_class: storageClass,
      object_hash: row.object_hash ?? null,
      object_key: row.object_key ?? null,
      media_type: row.media_type,
      size_bytes: row.size,
      display_name: row.display_name ?? "",
      sensitivity: row.sensitivity,
      availability,
      lifecycle_state: lifecycle,
      retention_json: JSON.stringify({
        schema_version: 1,
        policy: row.retention_policy ?? null,
        pinned_at: row.pinned_at ?? null,
        pin_reason: row.pin_reason ?? null,
        retain_until: null,
      }),
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }
  return { records, blockers };
}

/**
 * Build the citation list for one revision.
 *
 * `ordinals` are the exported `_source_ordinal` values, so the citation ids
 * follow the old order exactly. `evidence` adds the evidence-derived citations
 * that hung off `knowledge_evidence`.
 */
export function buildCitations({ revisionId, ordinals, evidence, onTruncate = null }) {
  const citations = [];
  for (const entry of ordinals) {
    const id = citationIdFor(revisionId, entry.ordinal);
    citations.push({
      id,
      source_version_id: entry.source_version_id,
      excerpt: clampExcerpt(entry.excerpt, { citationId: id, onTruncate }),
      selector: entry.selector ?? null,
    });
  }
  for (const item of evidence) {
    const id = citationIdFor(revisionId, item.ordinal);
    citations.push({
      id,
      source_version_id: item.source_version_id,
      excerpt: clampExcerpt(item.display_excerpt, { citationId: id, onTruncate }),
      selector: item.selector ?? null,
    });
  }
  return citations;
}

/**
 * `knowledge_revisions` -> `knowledge_revisions`.
 *
 * The body is preserved as one block, then every legacy paragraph becomes its
 * own block with the citations its `source_indexes` pointed at, then the
 * `context` / `facts_json` / `implications_json` columns become named blocks.
 * Nothing is matched by similarity: a paragraph that is not literally in the
 * body is still written out, because losing it would lose evidence.
 *
 * `sourceOrdinals` is the revision's ordered source list -- index *i* of the
 * legacy `source_indexes` array is the *i*-th row of
 * `knowledge_revision_sources` ordered by ordinal. The list is positional, so an
 * entry whose citation could not be built still occupies its slot; an index
 * that resolves to nothing, or to nothing citable, is handed to
 * `onUnresolvedCitation` (the transform records it as a blocker) instead of
 * being dropped or shifted onto a neighbouring source.
 */
export function buildRevision({
  revision,
  entry,
  citations,
  state,
  sourceOrdinals = [],
  onUnresolvedCitation = null,
  action,
}) {
  const paragraphs = parseJson(revision.paragraphs_json, []);
  if (!Array.isArray(paragraphs)) {
    throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "knowledge_revisions.paragraphs_json", value: typeof revision.paragraphs_json });
  }
  const blocks = [];
  const body = typeof revision.body_markdown === "string" ? revision.body_markdown : "";
  chunkText(body).forEach((piece, index) => {
    blocks.push({ id: namedBlockIdFor(revision.revision_id, "body", index), kind: "paragraph", text: piece, citation_ids: [] });
  });
  const degraded = [];
  let paragraphIndex = 0;
  for (const paragraph of paragraphs) {
    const currentIndex = paragraphIndex;
    paragraphIndex += 1;
    let kind = mapBlockKind(paragraph?.kind, `knowledge_revisions:${revision.revision_id}`);
    const sourceIndexes = Array.isArray(paragraph?.source_indexes) ? paragraph.source_indexes : [];
    const citationIds = [];
    for (const sourceIndex of sourceIndexes) {
      const slot = Number.isSafeInteger(sourceIndex) && sourceIndex >= 0 ? sourceOrdinals[sourceIndex] : undefined;
      const citationId = slot?.citation_id ?? null;
      if (!citationId) {
        const blocker = {
          code: "ORDINAL_AMBIGUOUS",
          revision_id: revision.revision_id,
          source_index: sourceIndex,
          source_count: sourceOrdinals.length,
          ordinals: sourceOrdinals.map((entry) => entry.ordinal),
        };
        if (typeof onUnresolvedCitation === "function") onUnresolvedCitation(blocker);
        else throw new MigrationError("ORDINAL_AMBIGUOUS", null, blocker);
        continue;
      }
      citationIds.push(citationId);
    }
    // The V2 contract refuses a quote block with no citation, and there is no
    // honest citation to invent here. The text stays; the block kind drops to
    // the neutral one and the downgrade is recorded on the revision origin.
    if (kind === "quote" && citationIds.length === 0) {
      degraded.push({ paragraph_index: currentIndex, from: "quote", to: "paragraph" });
      kind = "paragraph";
    }
    const paragraphText = typeof paragraph?.text === "string" ? paragraph.text : "";
    const pieces = chunkText(paragraphText);
    const uniqueCitationIds = [...new Set(citationIds)].sort();
    // A long legacy paragraph becomes several blocks; every part keeps the
    // citations, so the reference is never stranded on the first chunk only.
    pieces.forEach((piece, part) => {
      const id = pieces.length === 1
        ? namedBlockIdFor(revision.revision_id, "p", currentIndex)
        : namedBlockIdFor(revision.revision_id, "p", `${currentIndex}_${part}`);
      blocks.push({ id, kind, text: piece, citation_ids: uniqueCitationIds });
    });
    if (pieces.length === 0) {
      blocks.push({
        id: namedBlockIdFor(revision.revision_id, "p", currentIndex),
        kind,
        text: "",
        citation_ids: uniqueCitationIds,
      });
    }
  }
  blocks.push(...legacyNamedBlocks(revision.revision_id, {
    context: revision.context,
    facts: parseJson(revision.facts_json, null),
    implications: parseJson(revision.implications_json, null),
  }));
  if (blocks.length === 0) {
    blocks.push({ id: blockIdFor(revision.revision_id, 0), kind: "paragraph", text: revision.claim ?? "", citation_ids: [] });
  }
  const document = { schema_version: 1, blocks };
  const storedCitations = citations.map((citation) => (citation.selector
    ? citation
    : { id: citation.id, source_version_id: citation.source_version_id, excerpt: citation.excerpt }));
  return {
    revision_id: revision.revision_id,
    entry_id: revision.entry_id,
    revision_no: revision.revision_no,
    parent_revision_id: null,
    action,
    title: typeof revision.title === "string" && revision.title.trim() !== "" ? revision.title : (revision.claim || "legacy revision"),
    claim: typeof revision.claim === "string" ? revision.claim : "",
    document_json: JSON.stringify(document),
    citations_json: JSON.stringify(storedCitations),
    state_json: JSON.stringify({
      ...state,
      origin: {
        ...state.origin,
        legacy_context: typeof revision.context === "string" ? revision.context : null,
        legacy_facts_json: typeof revision.facts_json === "string" ? revision.facts_json : null,
        legacy_implications_json: typeof revision.implications_json === "string" ? revision.implications_json : null,
        legacy_paragraph_count: paragraphs.length,
        legacy_body_bytes: body.length,
        degraded_blocks: degraded,
      },
    }),
    content_hash: revision.content_hash,
    revision_hash: revision.content_hash,
    created_by: revision.created_by ?? "migration",
    created_at: revision.created_at,
  };
}

/** The state block V2 keeps on every revision, rebuilt from the legacy entry. */
export function buildState({ entry, entryId, scopeId, mergedIntoId = null, originNotes = {} }) {
  return {
    schema_version: 1,
    scope_id: scopeId,
    kind: entry.kind,
    status: entry.status,
    identity_key: entry.identity_key ?? null,
    sensitivity: entry.sensitivity,
    tags: [],
    verified_at: null,
    review_due_at: null,
    valid_until: null,
    merged_into_id: mergedIntoId,
    origin: { schema_version: 1, migration: true, legacy_entry_id: entry.entry_id, ...originNotes },
  };
}

/** `knowledge_entries` -> `knowledge_entries`. */
export function buildEntry({ entry, scopeId, mergedIntoId, verifiedAt = null }) {
  return {
    entry_id: entry.entry_id,
    scope_id: scopeId,
    kind: entry.kind,
    identity_key: entry.identity_key ?? null,
    status: entry.status,
    sensitivity: entry.sensitivity,
    current_revision_id: entry.current_revision_id,
    version: entry.version,
    merged_into_id: mergedIntoId,
    verified_at: verifiedAt,
    review_due_at: null,
    valid_until: null,
    index_version: 0,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
  };
}
