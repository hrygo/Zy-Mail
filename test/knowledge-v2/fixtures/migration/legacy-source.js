/**
 * A real legacy source installation for T22.
 *
 * The database is built by the product's own migrations, not by a hand-written
 * stand-in schema: the export has to see the same 82 tables, the same
 * `sqlite_sequence`, the same immutability triggers and the same CHECK
 * constraints a real installation has. The object store is real files on disk,
 * because the whole point of the source mapper is that it re-reads the bytes
 * instead of believing `verification_state`.
 *
 * `knowledge_revision_sources` has no INTEGER PRIMARY KEY, so the fixture
 * writes explicit rowids. That is how a source with gaps (1, 5, 9) is staged
 * without inventing a schema the product does not have -- and it is exactly the
 * shape the transform must map positionally.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createDatabase } from "../../../../src/db/driver.js";
import { initLegacySchema } from "../../../../src/db/index.js";

/** The object store's domain-separated hash prefix (`attachment-content-store`). */
export const CANONICAL_PREFIX = Buffer.from("source-canonical\0v1\0", "utf8");

export const FIXTURE_TIME = "2026-01-01T00:00:00+08:00";

export function canonicalHashOf(bytes) {
  const digest = createHash("sha256");
  digest.update(CANONICAL_PREFIX);
  digest.update(bytes);
  return `sha256:${digest.digest("hex")}`;
}

export function sha256Of(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** An isolated home with a WAL-mode legacy database and an empty object store. */
export function createLegacySource({ label = "t22" } = {}) {
  const root = mkdtempSync(join(tmpdir(), `zy-${label}-`));
  const home = join(root, "home");
  const objectsRoot = join(home, "data", "workspace", "objects");
  mkdirSync(objectsRoot, { recursive: true });
  mkdirSync(join(home, "data", "attachments"), { recursive: true });
  mkdirSync(join(home, "data", "workspace", "exports"), { recursive: true });
  const databasePath = join(home, "data", "mail.db");
  const db = createDatabase(databasePath);
  initLegacySchema(db);
  db.exec("PRAGMA journal_mode = WAL");
  writeFileSync(join(home, "config.toml"), "[identity]\nname = \"t22-fixture\"\n");
  return {
    root,
    home,
    dataRoot: home,
    objectsRoot,
    databasePath,
    workDir: join(root, "work"),
    db,
    close() {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
}

/** Store bytes the way the object store does and return every identity of them. */
export function putManagedObject(ctx, bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const objectHash = sha256Of(buffer);
  const hex = objectHash.slice("sha256:".length);
  const objectKey = `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
  const absolutePath = join(ctx.objectsRoot, ...objectKey.split("/"));
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, buffer);
  return { objectHash, objectKey, canonicalHash: canonicalHashOf(buffer), absolutePath, bytes: buffer };
}

/** One `workspace_resources` row, optionally backed by a real object. */
export function addResource(ctx, {
  resourceId,
  object = null,
  kind = "attachment",
  storageClass = object ? "managed_object" : "external_legacy",
  mediaType = "text/plain",
  size = object ? object.bytes.length : 0,
  sensitivity = "normal",
  availability = "available",
  lifecycleState = "active",
  displayName = "",
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO workspace_resources (resource_id, version, kind, storage_class, object_hash, object_key, media_type, size, sensitivity, availability, lifecycle_state, retention_policy, pinned_at, pin_reason, created_at, updated_at, display_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(resourceId, 1, kind, storageClass, object?.objectHash ?? null, object?.objectKey ?? null, mediaType,
      size, sensitivity, availability, lifecycleState, null, null, null, createdAt, createdAt, displayName);
  return resourceId;
}

/**
 * A source head, its version row, an email row and the email locator -- the
 * tables the source mapper merges into one `knowledge_sources` row.
 */
export function addEmailSource(ctx, {
  sourceId,
  sourceVersionId,
  resourceId,
  object = null,
  messageId = `<${sourceId}@example.test>`,
  subject = "fixture 邮件",
  sensitivity = "normal",
  canonicalHash = object?.canonicalHash ?? sha256Of(Buffer.from(sourceId)),
  verificationState = "verified",
  availability = "available",
  createdAt = FIXTURE_TIME,
} = {}) {
  const email = ctx.db.prepare("INSERT INTO emails (message_id, subject, from_addr, to_addr, direction, date, api_mid, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(messageId, subject, "sender@example.test", "me@example.test", "inbound", createdAt, `mid:${sourceId}`, createdAt);
  const emailId = Number(email.lastInsertRowid);
  ctx.db.prepare("INSERT INTO workspace_sources (source_id, source_kind, version, current_source_version_id, lifecycle_state, sensitivity, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(sourceId, "email", 1, sourceVersionId, "active", sensitivity, createdAt, createdAt);
  ctx.db.prepare("INSERT INTO source_versions (source_version_id, source_id, version_no, canonical_hash, canonicalization_version, content_resource_id, verification_state, availability, captured_at, created_by, parser_name, parser_version, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(sourceVersionId, sourceId, 1, canonicalHash, 1, resourceId, verificationState, availability, createdAt,
      "local_user", "email", "1", createdAt);
  ctx.db.prepare("INSERT INTO email_sources (source_id, email_id, created_at) VALUES (?,?,?)")
    .run(sourceId, emailId, createdAt);
  return { emailId, sourceId, sourceVersionId, canonicalHash };
}

/** One `knowledge_entries` row. */
export function addEntry(ctx, {
  entryId,
  kind = "analysis",
  status = "active",
  sensitivity = "normal",
  identityKey = null,
  currentRevisionId = null,
  version = 1,
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO knowledge_entries (entry_id, version, kind, identity_key, sensitivity, status, current_revision_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(entryId, version, kind, identityKey, sensitivity, status, currentRevisionId, createdAt, createdAt);
  return entryId;
}

/**
 * A revision plus its `knowledge_revision_sources` rows.
 *
 * Each source carries the explicit ordinal (rowid) its row must keep, so the
 * fixture can stage gaps: `ordinal: 1, 5, 9` is written as exactly those rowids.
 */
export function addRevision(ctx, {
  revisionId,
  entryId,
  revisionNo = 1,
  title = "fixture 修订",
  claim = "fixture claim",
  context = "",
  factsJson = "{}",
  implicationsJson = "[]",
  body = "",
  paragraphs = [],
  sources = [],
  contentHash = `sha256:content_${revisionId}`,
  createdBy = "local_user",
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO knowledge_revisions (revision_id, entry_id, revision_no, content_hash, title, claim, context, implications_json, facts_json, created_by, created_at, body_markdown, paragraphs_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(revisionId, entryId, revisionNo, contentHash, title, claim, context, implicationsJson, factsJson,
      createdBy, createdAt, body, JSON.stringify(paragraphs));
  for (const source of sources) {
    ctx.db.prepare("INSERT INTO knowledge_revision_sources (rowid, revision_id, source_type, stable_id, fingerprint, excerpt, source_state, source_version_id, evidence_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(source.ordinal, revisionId, source.sourceType ?? "email",
        source.stableId ?? `stable_${revisionId}_${source.ordinal}`,
        source.fingerprint ?? "sha256:fixture", source.excerpt ?? "", source.sourceState ?? "reference_resolved",
        source.sourceVersionId ?? null, source.evidenceId ?? null, createdAt);
  }
  return revisionId;
}

export function addEvidence(ctx, {
  evidenceId,
  sourceId,
  sourceVersionId,
  resourceId,
  sourceHash,
  displayExcerpt = "",
  sensitivity = "normal",
  availability = "available",
  locatorJson = '{"field":"subject"}',
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO evidence_refs (evidence_id, source_id, source_version_id, resource_id, locator_type, locator_json, source_hash, display_excerpt, sensitivity, availability, derivation_json, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(evidenceId, sourceId, sourceVersionId, resourceId, "message_header", locatorJson, sourceHash,
      displayExcerpt, sensitivity, availability, "{}", "local_user", createdAt);
  return evidenceId;
}

export function addCandidateBatch(ctx, {
  batchId = "kcb_1",
  status = "succeeded",
  expectedCount = 1,
  acceptedCount = 0,
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO knowledge_candidate_batches (candidate_batch_id, fingerprint, run_id, pipeline, proposal_schema_version, expected_count, accepted_count, rejected_count, failed_count, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(batchId, `fp_${batchId}`, "run_1", "daily", 1, expectedCount, acceptedCount, 0, 0, status, createdAt, createdAt);
  return batchId;
}

export function addCandidate(ctx, {
  candidateId,
  batchId = "kcb_1",
  status = "pending_review",
  targetEntryId = null,
  proposal = {},
  operation = "create_entry",
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO knowledge_candidates (candidate_id, candidate_batch_id, fingerprint, version, run_id, pipeline, operation, target_entry_id, expected_revision, proposal_schema_version, proposal_json, evaluation_schema_version, policy_version, evaluation_json, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(candidateId, batchId, `fp_${candidateId}`, 1, "run_1", "daily", operation, targetEntryId, null, 1,
      JSON.stringify(proposal), 1, "policy_1", "{}", status, createdAt, createdAt);
  return candidateId;
}

export function addJob(ctx, {
  jobId,
  kind,
  status = "pending",
  outcome = null,
  aggregateType = "knowledge",
  aggregateId = "ke_1",
  attempt = 0,
  payloadJson = "{}",
  createdAt = FIXTURE_TIME,
} = {}) {
  ctx.db.prepare("INSERT INTO workspace_jobs (job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version, payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner, lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(jobId, kind, status, outcome, aggregateType, aggregateId, 1, `sha256:payload_${jobId}`, payloadJson,
      `dedupe_${jobId}`, attempt, 3, null, null, createdAt, null, null, createdAt, createdAt);
  return jobId;
}

export function addMeta(ctx, key, value, updatedAt = FIXTURE_TIME) {
  ctx.db.prepare("INSERT OR REPLACE INTO workspace_meta (key, value, updated_at) VALUES (?,?,?)").run(key, value, updatedAt);
  return key;
}

/** The join table that hangs an evidence reference off a revision. */
export function linkEvidence(ctx, revisionId, evidenceId) {
  ctx.db.prepare("INSERT INTO knowledge_evidence (revision_id, evidence_id) VALUES (?,?)").run(revisionId, evidenceId);
  return { revisionId, evidenceId };
}

/** The email row an attachment belongs to (needed to stage `attachments`). */
export function emailIdOf(ctx, messageId) {
  const row = ctx.db.prepare("SELECT id FROM emails WHERE message_id = ?").get(messageId);
  return row ? Number(row.id) : null;
}

/**
 * Run a write with foreign keys off.
 *
 * A source upgraded across several releases can hold a row whose FK target no
 * longer exists; the Runbook expects exactly those to be reported rather than
 * silently dropped, so a fixture has to be able to stage one.
 */
export function withForeignKeysOff(ctx, run) {
  ctx.db.exec("PRAGMA foreign_keys = OFF");
  try {
    return run();
  } finally {
    ctx.db.exec("PRAGMA foreign_keys = ON");
  }
}
