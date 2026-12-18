/**
 * Deterministic transformation from the raw export to V2 target rows.
 *
 * The transform is staged rather than table-by-table because V2 merges what the
 * old model split: five tables become `knowledge_sources`, three become
 * citations, five become `workspace_operations`. Ordering it this way is what
 * lets a citation point at a source version that was built a moment earlier,
 * and what makes `attachments.source_version_id` resolvable at all.
 *
 * Two properties are load-bearing:
 *
 * - Every source row gets exactly one disposition and one reconciliation line.
 *   A row that no mapper claims is a bug, not a row that quietly disappears.
 * - Running it twice over the same export produces the same bytes. Records are
 *   sorted before they are written and every generated id is derived from its
 *   input, so the second run's hashes can be compared with the first.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

import { MigrationError } from "./errors.js";
import { decodeValue } from "./export.js";
import { atomicWriteJson } from "./journal.js";
import {
  blockIdFor,
  buildCitations,
  buildEntry,
  buildKnowledgeSources,
  buildReferenceOnlySources,
  buildResources,
  buildRevision,
  buildState,
  citationIdFor,
  locatorRows,
  mapBlockKind,
  namedBlockIdFor,
  parseJson,
} from "./mappers/knowledge.js";
import {
  buildApiIdempotency,
  buildCandidates,
  buildDeliveryReceipts,
  buildDeliveryRuns,
  buildEvents,
  buildExports,
  buildJobs,
  buildProjections,
  buildWorkspaceMeta,
} from "./mappers/operations.js";
import { mapAttachmentRow, requireDisposition } from "./mappers/index.js";

export const TARGET_DIRECTORY = "target";
export const RECONCILIATION_FILE = "reconciliation.jsonl";
export const ID_MAP_FILE = "id-map.json";
export const TRANSFORM_MANIFEST_FILE = "manifest.json";
export const BLOCKERS_FILE = "blockers.json";

const CANONICAL_PREFIX = Buffer.from("source-canonical\0v1\0", "utf8");

function sha256(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** Read one exported NDJSON file as decoded records. */
export async function readExportTable(exportDir, table) {
  const path = resolve(exportDir, `${table}.ndjson`);
  if (!existsSync(path)) return [];
  const records = [];
  const reader = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of reader) {
    if (line === "") continue;
    const parsed = JSON.parse(line);
    const record = {};
    for (const [key, value] of Object.entries(parsed)) record[key] = decodeValue(value);
    // The byte-level archive hash of this row. Non-enumerable so it can never
    // leak into a target row that is written straight through (core tables),
    // but still readable for reconciliation.
    Object.defineProperty(record, "_raw_sha256", {
      value: `sha256:${createHash("sha256").update(line).digest("hex")}`,
      enumerable: false,
    });
    records.push(record);
  }
  return records;
}

/** The archive hash of one exported row, or of nothing when it is unknown. */
export function rawArchiveHashOf(row) {
  return row?._raw_sha256 ?? null;
}

/** Hash a stored object the way the object store does, so the two are comparable. */
export function canonicalHashOfPath(path) {
  if (!existsSync(path)) return null;
  const digest = createHash("sha256");
  digest.update(CANONICAL_PREFIX);
  digest.update(readFileSync(path));
  return `sha256:${digest.digest("hex")}`;
}

/** The stored path for a resource object key: `sha256/ab/cd/<hex>`. */
export function objectPathFor(root, objectKey) {
  if (typeof objectKey !== "string" || objectKey === "" || objectKey.includes("..")) return null;
  return resolve(root, ...objectKey.split("/"));
}

async function writeRecords(path, records) {
  const digest = createHash("sha256");
  const lines = [];
  for (const record of records) {
    const line = `${JSON.stringify(record)}\n`;
    digest.update(line);
    lines.push(line);
  }
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path, lines.join(""), { mode: 0o600 });
  return { rows: records.length, bytes: Buffer.byteLength(lines.join("")), sha256: `sha256:${digest.digest("hex")}` };
}

function sortRecords(records, key) {
  return [...records].sort((left, right) => {
    const a = String(left[key] ?? "");
    const b = String(right[key] ?? "");
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Transform an export into V2 target rows.
 *
 * `object_root` is optional: with it, a source version's stored bytes are
 * re-hashed and only a real match earns `reference_verified`. Without it the
 * best honest claim is `captured` (we hold a snapshot whose bytes we have not
 * just compared), never `reference_verified`.
 */
export async function transformSource({
  export_dir,
  output_dir,
  object_root = null,
  migration_id = "mig_unknown",
  scope_id = "personal",
  clock = () => new Date(),
} = {}) {
  if (typeof export_dir !== "string") throw new TypeError("transformSource needs the export directory");
  if (typeof output_dir !== "string") throw new TypeError("transformSource needs an output directory");
  const rawDir = resolve(export_dir, "raw");
  if (!existsSync(resolve(rawDir, "manifest.json"))) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { reason: "export_manifest_missing", export_dir });
  }
  const exportManifest = JSON.parse(readFileSync(resolve(rawDir, "manifest.json"), "utf8"));
  const targetDir = resolve(output_dir, TARGET_DIRECTORY);
  if (existsSync(resolve(output_dir, TRANSFORM_MANIFEST_FILE))) {
    throw new MigrationError("BACKUP_TARGET_EXISTS", "a transform already exists here", { path: output_dir });
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const read = (table) => readExportTable(rawDir, table);
  const reconciliation = [];
  const blockers = [];
  const handledTables = new Set();
  const idMap = { source_version: {}, entry: {}, resource: {}, note: "legacy id -> V2 id" };

  const record = (table, row, disposition, targets, extra = {}) => {
    // Every line names the row it is about. Rows that have a natural public id
    // pass it in; the rest fall back to the implicit rowid the export kept, so
    // two archived rows can never collapse into one unidentifiable line.
    const sourcePk = extra.source_pk
      ?? (row && typeof row === "object" && row._source_rowid !== undefined ? { rowid: row._source_rowid } : null);
    reconciliation.push({
      source_table: table,
      source_pk: sourcePk,
      // Every line carries a real digest: the mapper's semantic value when it
      // has one, otherwise the byte hash of the archived source row.
      source_row_hash: extra.source_row_hash ?? rawArchiveHashOf(row),
      disposition,
      targets,
      raw_archive_hash: extra.raw_archive_hash ?? rawArchiveHashOf(row),
      semantic_checks: extra.semantic_checks ?? [],
    });
  };

  // ---- Stage 1: resources -------------------------------------------------
  const resourceRows = await read("workspace_resources");
  const resourceBuild = buildResources(resourceRows);
  const resources = resourceBuild.records;
  for (const blocker of resourceBuild.blockers) blockers.push(blocker);
  const resourcesById = new Map(resources.map((row) => [row.resource_id, row]));
  for (const row of resources) idMap.resource[row.resource_id] = row.resource_id;
  for (const row of resourceRows) {
    record("workspace_resources", row, "imported", [{ table: "workspace_resources", id: row.resource_id }], {
      source_pk: { resource_id: row.resource_id },
      source_row_hash: row.object_hash ?? null,
      semantic_checks: ["size_bytes_mapped", "object_hash_preserved"],
    });
  }
  handledTables.add("workspace_resources");

  /**
   * Re-hash the stored object and compare it with the source's recorded
   * canonical hash.
   *
   * Returns `true`/`false` when the bytes were read, `"absent"` when the object
   * the row points at is not on disk, and `null` when this run cannot check at
   * all (no object root, or a resource whose bytes live outside the object
   * store). Only `true` may become `reference_verified`.
   */
  const bytesMatchOf = (resource, version) => {
    if (!object_root) return null;
    if (resource.storage_class !== "object") return null;
    const path = objectPathFor(object_root, resource.object_key);
    if (!path) return "absent";
    const actual = canonicalHashOfPath(path);
    if (actual === null) return "absent";
    return actual === version.canonical_hash;
  };

  // ---- Stage 2: sources ---------------------------------------------------
  const [sourceVersions, workspaceSources, emailSources, attachmentSources, legacyFileSources, derivedSources, evidenceRefs, emails, attachments] = await Promise.all([
    read("source_versions"), read("workspace_sources"), read("email_sources"),
    read("attachment_sources"), read("legacy_file_sources"), read("derived_sources"),
    read("evidence_refs"), read("emails"), read("attachments"),
  ]);
  const emailsById = new Map(emails.map((row) => [row.id, row]));
  const attachmentsById = new Map(attachments.map((row) => [row.id, row]));
  const sourceBuild = buildKnowledgeSources({
    versions: sourceVersions,
    heads: workspaceSources,
    locators: locatorRows({ emailSources, attachmentSources, legacyFileSources, derivedSources, emailsById, attachmentsById }),
    resourcesById,
    emailsById,
    attachmentsById,
    evidenceRefs,
    bytesMatchOf,
    migrationId: migration_id,
  });
  const sourceRecords = sortRecords(sourceBuild.records, "source_version_id");
  const sourceIds = new Set(sourceRecords.map((row) => row.source_version_id));
  for (const row of sourceRecords) idMap.source_version[row.provenance_json ? JSON.parse(row.provenance_json).legacy_source_id : row.source_version_id] = row.source_version_id;
  for (const row of sourceRecords) {
    const provenance = JSON.parse(row.provenance_json);
    const legacy = sourceVersions.find((version) => version.source_version_id === row.source_version_id) ?? {};
    record("source_versions", legacy, "imported", [{ table: "knowledge_sources", id: row.source_version_id }], {
      source_pk: { source_version_id: row.source_version_id },
      source_row_hash: row.fingerprint,
      semantic_checks: [`verification:${row.verification}`, `provenance:${provenance.legacy_source_id}`],
    });
  }
  for (const row of workspaceSources) {
    record("workspace_sources", row, "imported", [{ table: "knowledge_sources", id: row.current_source_version_id ?? null }], {
      source_pk: { source_id: row.source_id },
      semantic_checks: ["source_head_expanded"],
    });
  }
  for (const row of emailSources) {
    record("email_sources", row, "imported", [{ table: "knowledge_sources", id: null }], { source_pk: { source_id: row.source_id }, semantic_checks: ["email_locator_preserved"] });
  }
  for (const row of attachmentSources) {
    record("attachment_sources", row, "imported", [{ table: "knowledge_sources", id: null }], { source_pk: { source_id: row.source_id }, semantic_checks: ["attachment_locator_preserved"] });
  }
  for (const row of legacyFileSources) {
    record("legacy_file_sources", row, "imported", [{ table: "knowledge_sources", id: null }], { source_pk: { source_id: row.source_id }, semantic_checks: ["file_locator_preserved"] });
  }
  for (const row of derivedSources) {
    record("derived_sources", row, "imported", [{ table: "knowledge_sources", id: null }], { source_pk: { source_id: row.source_id }, semantic_checks: ["parent_version_linked"] });
  }
  for (const row of evidenceRefs) {
    record("evidence_refs", row, "imported", [{ table: "knowledge_sources", id: row.source_version_id }], {
      source_pk: { evidence_id: row.evidence_id },
      source_row_hash: row.source_hash,
      semantic_checks: ["locator_preserved", "excerpt_preserved"],
    });
  }
  for (const blocker of sourceBuild.blockers) blockers.push(blocker);
  for (const table of ["source_versions", "workspace_sources", "email_sources", "attachment_sources", "legacy_file_sources", "derived_sources", "evidence_refs"]) {
    handledTables.add(table);
  }

  // ---- Stage 3: citations -------------------------------------------------
  const [revisionSourceRows, knowledgeEvidenceRows] = await Promise.all([
    read("knowledge_revision_sources"), read("knowledge_evidence"),
  ]);
  // A real 1.17.x citation is not always a materialized version. The default
  // write path stores `reference_resolved` with a stable id and a fingerprint
  // and leaves `source_version_id` NULL; only `snapshot_fixed` rows hold a
  // version. V2 has one row per source version, so those citations get an
  // explainable, deterministic reference version -- `reference_verified` only
  // when the legacy fingerprint recomputes to the stored one -- instead of
  // blocking a migration of knowledge that was never captured.
  const [revisionRowsForCitations, entryRowsForCitations] = await Promise.all([
    read("knowledge_revisions"), read("knowledge_entries"),
  ]);
  const sensitivityByRevision = new Map(revisionRowsForCitations.map((revision) => [
    revision.revision_id,
    entryRowsForCitations.find((entry) => entry.entry_id === revision.entry_id)?.sensitivity ?? "normal",
  ]));
  const referenceBuild = buildReferenceOnlySources({
    citations: revisionSourceRows,
    sources: sourceRecords,
    emailsById,
    attachmentsById,
    sensitivityByRevision,
    migrationId: migration_id,
  });
  sourceRecords.push(...referenceBuild.records);
  for (const blocker of referenceBuild.blockers) blockers.push(blocker);
  const citedSourceIds = new Set(sourceRecords.map((row) => row.source_version_id));
  // Ordinal order, as exported. Sorting here would be sorting by rowid again,
  // which is exactly what the Runbook forbids reconstructing.
  const ordinalsByRevision = new Map();
  for (const row of revisionSourceRows.sort((a, b) => a._source_ordinal - b._source_ordinal)) {
    const list = ordinalsByRevision.get(row.revision_id) ?? [];
    ordinalsByRevision.set(row.revision_id, list);
    const citationKey = `${row.revision_id}\u0000${row._source_ordinal}`;
    const sourceVersionId = referenceBuild.idByCitation.get(citationKey) ?? null;
    if (!sourceVersionId || !citedSourceIds.has(sourceVersionId)) {
      // The builder already named the failure for a row it refused; this is
      // the fallback for a row it did not account for at all.
      if (!referenceBuild.blockedCitations.has(citationKey)) {
        blockers.push({
          code: "SOURCE_FINGERPRINT_MISMATCH",
          source: "knowledge_revision_sources",
          id: `${row.revision_id}:${row._source_ordinal}`,
          details: { revision_id: row.revision_id, source_version_id: row.source_version_id ?? null },
        });
      }
      // The slot is kept so that the positional `source_indexes` of this
      // revision still line up with the rows they were written against.
      list.push({ ordinal: row._source_ordinal, source_version_id: row.source_version_id ?? null, resolved: false });
      continue;
    }
    list.push({
      ordinal: row._source_ordinal,
      source_version_id: sourceVersionId,
      excerpt: row.excerpt ?? "",
      selector: null,
      resolved: true,
    });
    record("knowledge_revision_sources", row, "imported", [
      { table: "knowledge_revisions", id: row.revision_id },
      // Every citation names the version it resolved to, synthesized or not,
      // so the ledger proves the edge exists in the target instead of only
      // proving the revision does.
      { table: "knowledge_sources", id: sourceVersionId },
    ], {
      source_pk: { revision_id: row.revision_id, ordinal: row._source_ordinal },
      source_row_hash: row.fingerprint ?? null,
      semantic_checks: ["ordinal_preserved"],
    });
  }
  handledTables.add("knowledge_revision_sources");
  const evidenceByRevision = new Map();
  const evidenceLocatorsByRevision = new Map();
  for (const row of knowledgeEvidenceRows) {
    const ref = evidenceRefs.find((candidate) => candidate.evidence_id === row.evidence_id) ?? null;
    const sourceVersionId = ref?.source_version_id ?? null;
    if (!sourceVersionId || !sourceIds.has(sourceVersionId)) {
      blockers.push({
        code: "SOURCE_FINGERPRINT_MISMATCH",
        source: "knowledge_evidence",
        id: `${row.revision_id}:${row.evidence_id}`,
        details: { revision_id: row.revision_id, evidence_id: row.evidence_id },
      });
      continue;
    }
    const list = evidenceByRevision.get(row.revision_id) ?? [];
    list.push({
      // The evidence namespace is the evidence id itself, so the citation id
      // stays `cite_<revision>_<evidence_id>` instead of double-prefixing.
      ordinal: row.evidence_id,
      source_version_id: sourceVersionId,
      display_excerpt: ref?.display_excerpt ?? "",
      // A legacy locator (`message_header`, `file_byte_range`, ...) has no
      // equivalent in `citation-stored.schema.json`, whose selector is only
      // text_quote/line_range/whole. Inventing one would produce a selector the
      // boundary checks would later reject, so it is preserved verbatim on the
      // revision origin instead of being guessed at.
      selector: null,
    });
    evidenceByRevision.set(row.revision_id, list);
    const locators = evidenceLocatorsByRevision.get(row.revision_id) ?? [];
    locators.push({
      evidence_id: row.evidence_id,
      citation_id: citationIdFor(row.revision_id, row.evidence_id),
      locator_type: ref?.locator_type ?? null,
      locator_json: ref?.locator_json ?? null,
      source_hash: ref?.source_hash ?? null,
      sensitivity: ref?.sensitivity ?? null,
      availability: ref?.availability ?? null,
      mappable_selector: false,
    });
    evidenceLocatorsByRevision.set(row.revision_id, locators);
    record("knowledge_evidence", row, "imported", [{ table: "knowledge_revisions", id: row.revision_id }], {
      source_pk: { revision_id: row.revision_id, evidence_id: row.evidence_id },
      source_row_hash: ref?.source_hash ?? null,
      semantic_checks: ["evidence_citation_linked", "locator_preserved_in_origin"],
    });
  }
  handledTables.add("knowledge_evidence");

  // ---- Stage 4: entries and revisions ------------------------------------
  const [entryRows, revisionRows] = await Promise.all([read("knowledge_entries"), read("knowledge_revisions")]);
  const entryIds = new Set(entryRows.map((row) => row.entry_id));
  const citationSets = new Map();
  for (const revision of revisionRows) {
    const slots = ordinalsByRevision.get(revision.revision_id) ?? [];
    const resolvedOrdinals = slots.filter((entry) => entry.resolved);
    const evidence = evidenceByRevision.get(revision.revision_id) ?? [];
    const truncations = [];
    citationSets.set(revision.revision_id, {
      citations: buildCitations({
        revisionId: revision.revision_id,
        ordinals: resolvedOrdinals,
        evidence,
        onTruncate: (entry) => truncations.push(entry),
      }),
      // One entry per legacy source row, in ordinal order, so `source_indexes`
      // are positions here. An unresolved slot has no citation id and turns any
      // reference to it into an ORDINAL_AMBIGUOUS blocker.
      sourceOrdinals: slots.map((entry) => ({
        ordinal: entry.ordinal,
        citation_id: entry.resolved ? citationIdFor(revision.revision_id, entry.ordinal) : null,
      })),
      truncations,
    });
  }

  const entryRecords = [];
  const draftEntries = [];
  const draftRevisions = [];
  for (const entry of entryRows) {
    const revisionsForEntry = revisionRows.filter((revision) => revision.entry_id === entry.entry_id);
    const hasCurrent = revisionsForEntry.some((revision) => revision.revision_id === entry.current_revision_id);
    if (!hasCurrent) {
      blockers.push({
        code: "CURRENT_REVISION_UNRESOLVED",
        source: "knowledge_entries",
        id: entry.entry_id,
        details: { current_revision_id: entry.current_revision_id },
      });
      continue;
    }
    const mergedIntoId = entry.status === "merged" ? null : null;
    entryRecords.push(buildEntry({ entry, scopeId: scope_id, mergedIntoId }));
    idMap.entry[entry.entry_id] = entry.entry_id;
    record("knowledge_entries", entry, "imported", [{ table: "knowledge_entries", id: entry.entry_id }], {
      source_pk: { entry_id: entry.entry_id },
      semantic_checks: ["status_preserved", "current_revision_preserved"],
    });
  }
  handledTables.add("knowledge_entries");
  for (const entry of entryRows) {
    if (entry.status === "merged" && !entryIds.has(entry.entry_id)) {
      blockers.push({ code: "MERGE_TARGET_UNRESOLVED", source: "knowledge_entries", id: entry.entry_id, details: {} });
    }
  }

  const revisionRecords = [];
  for (const revision of revisionRows) {
    const set = citationSets.get(revision.revision_id);
    if (!set) {
      blockers.push({ code: "REVISION_CITATIONS_UNRESOLVED", source: "knowledge_revisions", id: revision.revision_id, details: {} });
      continue;
    }
    const entry = entryRows.find((candidate) => candidate.entry_id === revision.entry_id);
    if (!entry) {
      blockers.push({ code: "REVISION_ENTRY_MISSING", source: "knowledge_revisions", id: revision.revision_id, details: { entry_id: revision.entry_id } });
      continue;
    }
    const state = buildState({
      entry,
      entryId: entry.entry_id,
      scopeId: scope_id,
      originNotes: {
        legacy_revision_id: revision.revision_id,
        source_ordinals: (ordinalsByRevision.get(revision.revision_id) ?? []).map((item) => item.ordinal),
        legacy_evidence_locators: evidenceLocatorsByRevision.get(revision.revision_id) ?? [],
        legacy_excerpt_truncations: set.truncations,
      },
    });
    const row = buildRevision({
      revision,
      entry,
      citations: set.citations,
      state,
      sourceOrdinals: set.sourceOrdinals,
      onUnresolvedCitation: (details) => {
        blockers.push({
          code: details.code,
          source: "knowledge_revisions",
          id: revision.revision_id,
          details: {
            revision_id: details.revision_id,
            source_index: details.source_index,
            source_count: details.source_count,
            ordinals: details.ordinals,
          },
        });
      },
      action: "migrate",
    });
    revisionRecords.push(row);
    record("knowledge_revisions", revision, "imported", [{ table: "knowledge_revisions", id: revision.revision_id }], {
      source_pk: { revision_id: revision.revision_id },
      source_row_hash: revision.content_hash,
      semantic_checks: ["body_preserved", "paragraphs_preserved", "citations_resolved", "author_time_preserved"],
    });
  }
  handledTables.add("knowledge_revisions");

  // ---- Stage 5: candidates ------------------------------------------------
  const [candidateRows, candidateBatchRows] = await Promise.all([read("knowledge_candidates"), read("knowledge_candidate_batches")]);
  const candidateBuild = buildCandidates(candidateRows, { knownEntryIds: entryIds });
  for (const blocker of candidateBuild.blockers) blockers.push(blocker);
  for (const row of candidateRows) {
    const produced = (row.status === "accepted" || row.status === "auto_applied") && row.target_entry_id && entryIds.has(row.target_entry_id);
    record("knowledge_candidates", row, produced ? "archived" : "imported", produced
      ? [{ table: "knowledge_entries", id: row.target_entry_id }]
      : [{ table: "knowledge_entries", id: `ke_draft_${row.candidate_id}` }], {
      source_pk: { candidate_id: row.candidate_id },
      source_row_hash: row.fingerprint,
      semantic_checks: [`candidate_status:${row.status}`],
    });
  }
  handledTables.add("knowledge_candidates");
  for (const row of candidateBatchRows) {
    record("knowledge_candidate_batches", row, "archived", [], { source_pk: { candidate_batch_id: row.candidate_batch_id }, semantic_checks: ["batch_archived"] });
  }
  handledTables.add("knowledge_candidate_batches");
  // Undecided candidates stay visible as draft entries with one revision each;
  // V2 has no candidate table and a draft still needs a current revision (FK).
  for (const draft of candidateBuild.drafts) {
    const revisionId = `kr_draft_${draft.candidate_id}`;
    const text = [draft.claim, draft.body].filter((value) => typeof value === "string" && value !== "").join("\n\n") || draft.title;
    const revisionNo = 1;
    const draftRevision = {
      revision_id: revisionId,
      entry_id: draft.entry_id,
      revision_no: revisionNo,
      parent_revision_id: null,
      action: "migrate",
      title: draft.title.slice(0, 4000) || draft.candidate_id,
      claim: draft.claim ?? "",
      document_json: JSON.stringify({
        schema_version: 1,
        blocks: [{ id: namedBlockIdFor(revisionId, "body", 0), kind: "paragraph", text, citation_ids: [] }],
      }),
      citations_json: "[]",
      state_json: JSON.stringify({
        schema_version: 1,
        scope_id: scope_id,
        kind: draft.kind,
        status: "draft",
        identity_key: null,
        sensitivity: draft.sensitivity,
        tags: [],
        origin: {
          schema_version: 1,
          migration: true,
          legacy_candidate_id: draft.candidate_id,
          legacy_status: draft.status,
          legacy_kind: draft.legacyKind,
          target_entry_id: draft.target_entry_id,
        },
      }),
      created_by: "migration",
      created_at: draft.created_at,
      content_hash: draft.content_hash,
      revision_hash: draft.content_hash,
    };
    draftEntries.push({
      entry_id: draft.entry_id,
      scope_id: scope_id,
      kind: draft.kind,
      identity_key: null,
      status: "draft",
      sensitivity: draft.sensitivity,
      current_revision_id: revisionId,
      version: 1,
      merged_into_id: null,
      verified_at: null,
      review_due_at: null,
      valid_until: null,
      index_version: 0,
      created_at: draft.created_at,
      updated_at: draft.updated_at,
    });
    draftRevisions.push(draftRevision);
  }

  // ---- Stage 6: the ledger ------------------------------------------------
  const [apiRows, jobRows, deliveryRunRows, deliveryReceiptRows, exportRows, projectionRows, projectionFileRows] = await Promise.all([
    read("api_idempotency"), read("workspace_jobs"), read("workspace_delivery_runs"),
    read("workspace_delivery_receipts"), read("workspace_exports"), read("workspace_projections"),
    read("workspace_projection_files"),
  ]);
  const apiBuild = buildApiIdempotency(apiRows);
  const jobBuild = buildJobs(jobRows);
  for (const blocker of apiBuild.blockers) blockers.push(blocker);
  for (const blocker of jobBuild.blockers) blockers.push(blocker);
  const runBuild = buildDeliveryRuns(deliveryRunRows);
  for (const blocker of runBuild.blockers) blockers.push(blocker);
  const runRecords = runBuild.records;
  const parentIdOf = (deliveryId) => runRecords.find((row) => row.operation_id === `op_delivery_${deliveryId}`)?.operation_id ?? null;
  const receiptBuild = buildDeliveryReceipts(deliveryReceiptRows, parentIdOf);
  for (const blocker of receiptBuild.blockers) blockers.push(blocker);
  const receiptRecords = receiptBuild.records;
  const filesByProjectionId = new Map();
  for (const row of projectionFileRows) {
    const list = filesByProjectionId.get(row.projection_id) ?? [];
    list.push(row);
    filesByProjectionId.set(row.projection_id, list);
  }
  const operationRecords = [
    ...apiBuild.records, ...jobBuild.records, ...runRecords, ...receiptRecords,
    ...buildExports(exportRows), ...buildProjections(projectionRows, { filesByProjectionId }),
  ];
  // `workspace_operations.operation_id` is the primary key: two legacy rows that
  // collide here would silently replace one another on import.
  const seenOperationIds = new Set();
  const REQUIRED_OPERATION_FIELDS = ["operation_id", "scope_id", "principal_id", "kind", "action", "request_key", "request_hash", "status", "effect_state", "request_json", "created_at", "updated_at"];
  for (const row of operationRecords) {
    if (seenOperationIds.has(row.operation_id)) {
      blockers.push({ code: "OPERATION_ID_CONFLICT", source: "workspace_operations", id: row.operation_id, details: {} });
    }
    seenOperationIds.add(row.operation_id);
    const missing = REQUIRED_OPERATION_FIELDS.filter((field) => row[field] === null || row[field] === undefined);
    if (missing.length > 0) {
      blockers.push({ code: "OPERATION_FIELD_INVALID", source: "workspace_operations", id: row.operation_id, details: { missing } });
    }
  }
  for (const row of apiRows) record("api_idempotency", row, "imported", [{ table: "workspace_operations", id: row.operation_id }], { source_pk: { operation_id: row.operation_id }, source_row_hash: row.request_hash, semantic_checks: ["request_hash_preserved"] });
  for (const row of jobRows) record("workspace_jobs", row, "imported", [{ table: "workspace_operations", id: row.job_id }], { source_pk: { job_id: row.job_id }, source_row_hash: row.payload_hash, semantic_checks: [`job_kind:${row.kind}`] });
  for (const row of deliveryRunRows) record("workspace_delivery_runs", row, "imported", [{ table: "workspace_operations", id: `op_delivery_${row.delivery_id}` }], { source_pk: { delivery_id: row.delivery_id }, source_row_hash: row.snapshot_hash, semantic_checks: ["parent_run_preserved"] });
  for (const row of deliveryReceiptRows) record("workspace_delivery_receipts", row, "imported", [{ table: "workspace_operations", id: `op_receipt_${row.delivery_id}_${row.kind}` }], { source_pk: { delivery_id: row.delivery_id, kind: row.kind }, source_row_hash: row.receipt_hash ?? null, semantic_checks: ["receipt_channel_preserved"] });
  for (const row of exportRows) record("workspace_exports", row, "imported", [{ table: "workspace_operations", id: `op_export_${row.export_id}` }], { source_pk: { export_id: row.export_id }, semantic_checks: ["export_resource_linked"] });
  for (const row of projectionRows) record("workspace_projections", row, "imported", [{ table: "workspace_operations", id: `op_projection_${row.projection_id}` }], { source_pk: { projection_id: row.projection_id }, source_row_hash: row.base_hash ?? null, semantic_checks: ["projection_not_auto_executed"] });
  for (const row of projectionFileRows) record("workspace_projection_files", row, "imported", [{ table: "workspace_operations", id: `op_projection_${row.projection_id}` }], { source_pk: { projection_id: row.projection_id }, semantic_checks: ["external_change_guard_preserved"] });
  handledTables.add("api_idempotency");
  handledTables.add("workspace_jobs");
  handledTables.add("workspace_delivery_runs");
  handledTables.add("workspace_delivery_receipts");
  handledTables.add("workspace_exports");
  handledTables.add("workspace_projections");
  handledTables.add("workspace_projection_files");

  // ---- Stage 7: events and meta ------------------------------------------
  const eventRows = await read("workspace_events");
  const eventRecords = buildEvents(eventRows);
  for (const row of eventRows) record("workspace_events", row, "imported", [{ table: "workspace_events", id: row.event_id }], { source_pk: { event_id: row.event_id }, source_row_hash: row.payload_hash, semantic_checks: ["event_preserved"] });
  const metaRows = await read("workspace_meta");
  const metaBuild = buildWorkspaceMeta(metaRows);
  for (const blocker of metaBuild.blockers) blockers.push(blocker);
  // Only the three generation counters become events. A key that moved to
  // configuration has no `workspace_events` row, so claiming one would make the
  // reconciliation ledger point at a target that was never written -- the
  // verifier's job is to catch exactly that, so the ledger must not say it.
  const metaEventIds = new Set(metaBuild.events.map((row) => row.event_id));
  for (const row of metaRows) {
    const eventId = `evt_meta_${row.key}`;
    if (metaEventIds.has(eventId)) {
      record("workspace_meta", row, "imported", [{ table: "workspace_events", id: eventId }], {
        source_pk: { key: row.key },
        semantic_checks: ["meta_key_enumerated", "generation_counter_becomes_event"],
      });
    } else {
      record("workspace_meta", row, "imported", [], {
        source_pk: { key: row.key },
        semantic_checks: ["meta_key_enumerated", "meta_key_moved_to_config"],
      });
    }
  }
  idMap.meta = { events: metaBuild.events.map((row) => row.event_id), config: metaBuild.archived.map((row) => ({ key: row.key, fate: row.fate })) };
  handledTables.add("workspace_events");
  handledTables.add("workspace_meta");
  const metaEventRecords = metaBuild.events.map((row, index) => ({ ...row, seq: eventRecords.length + index + 1 }));
  const seenEventIds = new Set();
  for (const row of [...eventRecords, ...metaEventRecords]) {
    if (seenEventIds.has(row.event_id)) {
      blockers.push({ code: "EVENT_ID_CONFLICT", source: "workspace_events", id: row.event_id, details: {} });
    }
    seenEventIds.add(row.event_id);
  }

  // ---- Everything else: archived or passed through ------------------------
  const targetRecords = new Map([
    ["workspace_resources", resources],
    ["knowledge_sources", sourceRecords],
    ["knowledge_entries", [...entryRecords, ...draftEntries]],
    ["knowledge_revisions", [...revisionRecords, ...draftRevisions]],
    ["workspace_operations", operationRecords],
    ["workspace_events", [...eventRecords, ...metaEventRecords]],
  ]);
  const coreRows = [];
  const attachmentRows = [];
  for (const entry of exportManifest.tables) {
    const disposition = requireDisposition(entry.table);
    // A table an earlier stage already claimed is not reconsidered here; the
    // stages own their rows and their reconciliation lines.
    if (handledTables.has(entry.table)) continue;
    if (disposition.disposition === "archived" || disposition.disposition === "rebuilt") {
      // `rebuilt` rows are archived too: the V2 rows are produced by rebuilding
      // from current revisions, and the legacy row is still one archive line.
      for (const row of await read(entry.table)) {
        record(entry.table, row, disposition.disposition, [], {
          semantic_checks: [disposition.disposition === "rebuilt" ? "rebuilt_from_current_revision" : "archived_verbatim"],
        });
      }
      continue;
    }
    if (disposition.mapper === "corePassthrough") {
      const rows = await read(entry.table);
      coreRows.push(...rows);
      for (const row of rows) record(entry.table, row, "imported", [{ table: entry.table, id: null }], { semantic_checks: ["core_row_preserved"] });
      continue;
    }
    if (disposition.mapper === "attachment") {
      const rows = await read(entry.table);
      for (const row of rows) {
        const mapped = mapAttachmentRow(row, {
          sourceVersionIdOf: (legacySourceId) => {
            const head = workspaceSources.find((candidate) => candidate.source_id === legacySourceId);
            if (!head) return null;
            return head.current_source_version_id ?? null;
          },
        });
        attachmentRows.push(mapped);
        record(entry.table, row, "imported", [{ table: entry.table, id: row.id ?? null }], { semantic_checks: ["source_version_id_mapped"] });
      }
      continue;
    }
    // An `imported` table with no stage of its own is a mapper this transform
    // does not have. Dropping its rows silently is the failure mode this guard
    // exists for.
    blockers.push({
      code: "TRANSFORM_MAPPER_MISSING",
      source: entry.table,
      id: null,
      details: { mapper: disposition.mapper, targets: disposition.targets },
    });
  }

  targetRecords.set("attachments", attachmentRows);

  // ---- Write ---------------------------------------------------------------
  const manifestTables = [];
  for (const [table, records] of [...targetRecords.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (table === "workspace_resources") {
      const written = await writeRecords(resolve(targetDir, `${table}.ndjson`), records);
      manifestTables.push({ table, ...written });
      continue;
    }
    const key = table === "workspace_operations" ? "operation_id"
      : table === "workspace_events" ? "seq"
        : table === "attachments" ? "id"
          : table === "knowledge_entries" ? "entry_id"
            : table === "knowledge_revisions" ? "revision_id"
              : table === "knowledge_sources" ? "source_version_id" : "id";
    const written = await writeRecords(resolve(targetDir, `${table}.ndjson`), sortRecords(records, key));
    manifestTables.push({ table, ...written });
  }

  const reconciliationPath = resolve(output_dir, RECONCILIATION_FILE);
  const reconciliationSorted = [...reconciliation].sort((left, right) => {
    const a = `${left.source_table}\u0000${JSON.stringify(left.source_pk)}`;
    const b = `${right.source_table}\u0000${JSON.stringify(right.source_pk)}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const reconciliationWritten = await writeRecords(reconciliationPath, reconciliationSorted);

  const blockersPath = resolve(output_dir, BLOCKERS_FILE);
  const createdAt = (() => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  })();
  if (blockers.length > 0) {
    atomicWriteJson(blockersPath, { schema_version: 1, created_at: createdAt, blockers });
    const first = blockers[0];
    throw new MigrationError(first.code, null, { source: first.source, id: first.id, details: first.details, blocker_count: blockers.length });
  }

  const idMapPath = resolve(output_dir, ID_MAP_FILE);
  atomicWriteJson(idMapPath, { schema_version: 1, migration_id, ...idMap });
  const manifest = {
    schema_version: 1,
    transform_id: `trf_${randomUUID().slice(0, 12)}`,
    created_at: createdAt,
    migration_id,
    export_hash: exportManifest.export_hash,
    scope_id,
    tables: manifestTables,
    reconciliation: { file: RECONCILIATION_FILE, rows: reconciliationWritten.rows, sha256: reconciliationWritten.sha256 },
    blockers: [],
    counts: {
      source_tables: exportManifest.table_count,
      target_tables: manifestTables.length,
      reconciled_rows: reconciliationWritten.rows,
    },
  };
  manifest.transform_hash = sha256(JSON.stringify({
    tables: manifestTables.map((entry) => ({ table: entry.table, rows: entry.rows, sha256: entry.sha256 })),
    reconciliation: manifest.reconciliation.sha256,
  }));
  atomicWriteJson(resolve(output_dir, TRANSFORM_MANIFEST_FILE), manifest);
  return Object.freeze({
    output_dir,
    target_dir: targetDir,
    manifest,
    transform_hash: manifest.transform_hash,
    reconciliation_path: reconciliationPath,
    id_map_path: idMapPath,
    blockers: Object.freeze([]),
  });
}

export { blockIdFor, mapBlockKind, parseJson };
