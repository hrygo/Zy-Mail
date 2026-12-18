/**
 * The ledger mappers: five old "promise" tables collapse into one.
 *
 * `api_idempotency`, `workspace_jobs`, `workspace_delivery_runs`,
 * `workspace_delivery_receipts` and the projection/export tables all answered
 * the same question in different shapes -- "did this already happen, and may I
 * do it again" -- and V2 answers it once, in `workspace_operations`. The
 * mappings below are the enumerated ones from the interface document; nothing
 * is inferred from a name.
 *
 * The one rule that matters more than the shape: a run whose external effect is
 * unknown becomes `needs_action` with `effect_state = 'unknown'` and no retry
 * schedule. A timeout is not a failure, and a migration that turns one into the
 * other is how a sent mail gets sent twice.
 */
import { createHash } from "node:crypto";

import { MigrationError } from "../errors.js";

const PRINCIPAL = "local_user";
const SCOPE = "local";
/** V2 `knowledge_entries.kind`; a candidate proposal outside it becomes `analysis`. */
const ENTRY_KINDS = Object.freeze([
  "analysis", "fact", "decision", "constraint", "rule", "lesson", "relationship", "recipient_group",
]);
/** The legacy three-value sensitivity enum, including the UI spelling of it. */
const SENSITIVITY_MAP = Object.freeze({
  normal: "normal",
  sensitive: "sensitive",
  confidential: "sensitive",
  restricted: "restricted",
});

/**
 * `workspace_jobs.kind` -> V2 operation namespace. Every value of the legacy
 * CHECK constraint is enumerated here, because an unlisted kind is a consumer
 * this migration has not been taught and must block (`UNMAPPED_JOB_KIND`).
 *
 * `retire` marks the kinds whose *work* the V2 model deliberately does not
 * resume: the old index worker is superseded by a rebuild from current
 * revisions, and the shadow auto-apply product is retired. Those jobs stay
 * visible as cancelled history instead of becoming pending work that a V2
 * worker would pick up.
 */
export const JOB_KIND_MAP = Object.freeze({
  candidate_evaluation: Object.freeze({ kind: "knowledge_write", action: "candidate_evaluation", retire: true }),
  candidate_decision: Object.freeze({ kind: "knowledge_write", action: "candidate_decision" }),
  knowledge_revision: Object.freeze({ kind: "knowledge_write", action: "legacy_revision", retirePending: true }),
  resource_capture: Object.freeze({ kind: "resource_write", action: "capture" }),
  resource_verify: Object.freeze({ kind: "resource_write", action: "verify" }),
  operational_delivery: Object.freeze({ kind: "delivery", action: "legacy_delivery" }),
  index_build: Object.freeze({ kind: "maintenance", action: "index_build", retire: true }),
  projection: Object.freeze({ kind: "projection", action: "legacy_projection" }),
  auto_apply_shadow: Object.freeze({ kind: "knowledge_write", action: "auto_apply_shadow", retire: true }),
  migration_fingerprint: Object.freeze({ kind: "migration", action: "fingerprint" }),
});

/**
 * `api_idempotency.operation` -> V2 operation namespace, by prefix.
 *
 * The old product wrote one operation string per consumer rather than a
 * namespace, so the family is the prefix. An operation that matches no family
 * is a consumer this migration has not been taught, and it blocks.
 */
export const OPERATION_FAMILIES = Object.freeze([
  Object.freeze({ prefix: "context", kind: "context_write" }),
  Object.freeze({ prefix: "situation", kind: "situation_write" }),
  Object.freeze({ prefix: "candidate", kind: "knowledge_write" }),
  Object.freeze({ prefix: "knowledge", kind: "knowledge_write" }),
  Object.freeze({ prefix: "projection", kind: "projection" }),
  Object.freeze({ prefix: "draft", kind: "draft_write" }),
  // 1.17.x's draft service wrote `mail_draft_create` / `mail_draft_append`
  // (underscore, not the `draft`/`mail-draft:` prefixes the later paths used),
  // so the family has to be named or every machine that ever drafted a mail
  // blocks the migration.
  Object.freeze({ prefix: "mail_draft", kind: "draft_write" }),
  Object.freeze({ prefix: "human-compose", kind: "compose_write" }),
  Object.freeze({ prefix: "attachment", kind: "resource_write" }),
  Object.freeze({ prefix: "resource", kind: "resource_write" }),
  Object.freeze({ prefix: "recall", kind: "delivery" }),
  Object.freeze({ prefix: "send", kind: "delivery" }),
  Object.freeze({ prefix: "delivery", kind: "delivery" }),
]);

export function operationKindOf(operation, where) {
  for (const family of OPERATION_FAMILIES) {
    if (String(operation).startsWith(family.prefix)) return family.kind;
  }
  throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "api_idempotency.operation", value: String(operation), where });
}

export function jobKindOf(kind, where) {
  const mapped = JOB_KIND_MAP[kind];
  if (!mapped) throw new MigrationError("UNMAPPED_JOB_KIND", null, { value: String(kind), where });
  return mapped;
}

/** `workspace_jobs.status` -> the V2 status/effect pair. Enumerated, not guessed. */
export function statusOfJob({ status, attempt, outcome }) {
  switch (status) {
    case "succeeded": return { status: "succeeded", effect_state: "applied" };
    case "pending": return { status: "pending", effect_state: "none" };
    case "retry_wait": return { status: "pending", effect_state: "none" };
    case "cancelled": return { status: "cancelled", effect_state: "none" };
    case "dead_letter": return { status: "failed", effect_state: "none", error_code: "COMMAND_FAILED" };
    case "sent_unverified":
    case "needs_action":
      return { status: "needs_action", effect_state: "unknown", error_code: "UNKNOWN_EXTERNAL_EFFECT" };
    case "leased":
      // A lease that was never attempted had not started; one that had been
      // attempted may have reached the outside world, and that is unknown.
      return attempt > 0
        ? { status: "needs_action", effect_state: "unknown", error_code: "UNKNOWN_EXTERNAL_EFFECT" }
        : { status: "pending", effect_state: "none" };
    default:
      throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "workspace_jobs.status", value: String(status), outcome });
  }
}

function baseOperation(overrides) {
  return {
    parent_operation_id: null,
    scope_id: SCOPE,
    principal_id: PRINCIPAL,
    kind: "legacy_pending",
    action: "migrated",
    request_key: null,
    request_hash: "sha256:unknown",
    target_id: null,
    expected_version: null,
    status: "succeeded",
    effect_state: "applied",
    request_json: "{}",
    response_json: null,
    error_code: null,
    lease_token: null,
    lease_expires_at: null,
    attempt: 0,
    max_attempts: 3,
    next_run_at: null,
    retain_until: null,
    created_at: null,
    updated_at: null,
    ...overrides,
  };
}

/** `api_idempotency` -> `workspace_operations`. */
export function buildApiIdempotency(rows) {
  const records = [];
  const blockers = [];
  for (const row of rows) {
    let kind;
    try {
      kind = operationKindOf(row.operation, `api_idempotency:${row.operation_id}`);
    } catch (error) {
      blockers.push({ code: error.code, source: "api_idempotency", id: row.operation_id, details: error.details });
      continue;
    }
    const status = row.state === "completed"
      ? { status: "succeeded", effect_state: "applied" }
      : row.state === "tombstoned"
        ? { status: "succeeded", effect_state: "applied" }
        : { status: "needs_action", effect_state: "unknown", error_code: "UNKNOWN_EXTERNAL_EFFECT" };
    records.push(baseOperation({
      operation_id: row.operation_id,
      kind,
      action: row.operation,
      request_key: row.operation_id,
      request_hash: row.request_hash,
      status: status.status,
      effect_state: status.effect_state,
      error_code: status.error_code ?? null,
      request_json: JSON.stringify({ schema_version: 1, migration: "api_idempotency", result_type: row.result_type ?? null }),
      response_json: row.response_json ?? null,
      target_id: row.result_id ?? null,
      retain_until: row.tombstone_until ?? row.expires_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }
  return { records, blockers };
}

/** `workspace_jobs` -> `workspace_operations`. */
export function buildJobs(rows) {
  const records = [];
  const blockers = [];
  for (const row of rows) {
    let mapped;
    try {
      mapped = jobKindOf(row.kind, `workspace_jobs:${row.job_id}`);
    } catch (error) {
      blockers.push({ code: error.code, source: "workspace_jobs", id: row.job_id, details: error.details });
      continue;
    }
    let status;
    try {
      status = statusOfJob({ status: row.status, attempt: row.attempt, outcome: row.outcome });
    } catch (error) {
      blockers.push({ code: error.code, source: "workspace_jobs", id: row.job_id, details: error.details });
      continue;
    }
    const retired = Boolean(mapped.retire) || (Boolean(mapped.retirePending) && status.status === "pending");
    records.push(baseOperation({
      operation_id: row.job_id,
      kind: mapped.kind,
      action: mapped.action,
      request_key: row.dedupe_key,
      request_hash: row.payload_hash,
      target_id: row.aggregate_id,
      expected_version: row.aggregate_version,
      status: retired ? "cancelled" : status.status,
      effect_state: retired ? "none" : status.effect_state,
      error_code: retired ? null : (status.error_code ?? row.last_error_code ?? null),
      request_json: row.payload_json,
      attempt: row.attempt,
      max_attempts: row.max_attempts,
      next_run_at: !retired && status.status === "pending" ? row.run_after : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }
  return { records, blockers };
}

/** `workspace_delivery_runs.status` -> V2 status/effect pair. Enumerated. */
export function statusOfDeliveryRun(status) {
  switch (status) {
    case "completed": return { status: "succeeded", effect_state: "applied" };
    case "registered":
    case "partial": return { status: "pending", effect_state: "none" };
    case "failed": return { status: "failed", effect_state: "none" };
    case "sent_unverified":
    case "needs_action":
      return { status: "needs_action", effect_state: "unknown", error_code: "UNKNOWN_EXTERNAL_EFFECT" };
    default:
      throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "workspace_delivery_runs.status", value: String(status) });
  }
}

/** `workspace_delivery_runs` -> parent delivery operations. */
export function buildDeliveryRuns(rows) {
  const records = [];
  const blockers = [];
  for (const row of rows) {
    let status;
    try {
      status = statusOfDeliveryRun(row.status);
    } catch (error) {
      blockers.push({ code: error.code, source: "workspace_delivery_runs", id: row.delivery_id, details: error.details });
      continue;
    }
    records.push(baseOperation({
      operation_id: `op_delivery_${row.delivery_id}`,
      kind: "delivery",
      action: `delivery:${row.pipeline}`,
      // Legacy allows the same run_id twice with a different analysis_hash, so
      // the run_id alone is not a V2 request key (UNIQUE(scope,principal,kind,
      // action,request_key) would reject the second row).
      request_key: `${row.run_id}:${row.analysis_hash}`,
      request_hash: row.snapshot_hash,
      target_id: row.run_id,
      status: status.status,
      effect_state: status.effect_state,
      error_code: status.error_code ?? null,
      request_json: JSON.stringify({ schema_version: 1, run_id: row.run_id, pipeline: row.pipeline, snapshot_hash: row.snapshot_hash, analysis_hash: row.analysis_hash }),
      response_json: JSON.stringify({ schema_version: 1, markdown_status: row.markdown_status, pipeline_status: row.pipeline_status }),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }
  return { records, blockers };
}

/** `workspace_delivery_receipts.status` -> V2 status/effect pair. Enumerated. */
export function statusOfDeliveryReceipt(status) {
  switch (status) {
    case "confirmed": return { status: "succeeded", effect_state: "applied" };
    case "skipped": return { status: "succeeded", effect_state: "none" };
    case "pending": return { status: "pending", effect_state: "none" };
    case "failed": return { status: "failed", effect_state: "none" };
    case "sent_unverified":
    case "needs_action":
      return { status: "needs_action", effect_state: "unknown", error_code: "UNKNOWN_EXTERNAL_EFFECT" };
    default:
      throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "workspace_delivery_receipts.status", value: String(status) });
  }
}

/** `workspace_delivery_receipts` -> child operations of the parent run. */
export function buildDeliveryReceipts(rows, parentIdOf) {
  const records = [];
  const blockers = [];
  for (const row of rows) {
    let status;
    try {
      status = statusOfDeliveryReceipt(row.status);
    } catch (error) {
      blockers.push({ code: error.code, source: "workspace_delivery_receipts", id: `${row.delivery_id}:${row.kind}`, details: error.details });
      continue;
    }
    records.push(baseOperation({
      operation_id: `op_receipt_${row.delivery_id}_${row.kind}`,
      parent_operation_id: parentIdOf(row.delivery_id),
      kind: "delivery",
      action: `receipt:${row.kind}`,
      request_key: `${row.delivery_id}:${row.kind}`,
      request_hash: row.receipt_hash ?? "sha256:unknown",
      target_id: row.delivery_id,
      status: status.status,
      effect_state: status.effect_state,
      error_code: status.error_code ?? null,
      request_json: JSON.stringify({ schema_version: 1, channel: row.kind, reason_code: row.reason_code ?? null }),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }
  return { records, blockers };
}

/** `workspace_exports` -> export operations; the output resource stays linked. */
export function buildExports(rows) {
  return rows.map((row) => baseOperation({
    operation_id: `op_export_${row.export_id}`,
    kind: "export",
    action: "legacy_export",
    request_key: row.export_id,
    request_hash: row.source_resource_id,
    target_id: row.source_resource_id,
    status: row.status === "succeeded" ? "succeeded" : row.status === "needs_action" ? "needs_action" : "pending",
    effect_state: row.status === "succeeded" ? "applied" : "none",
    request_json: JSON.stringify({ schema_version: 1, source_resource_id: row.source_resource_id, version: row.version, sensitivity: row.sensitivity }),
    response_json: row.resource_id ? JSON.stringify({ schema_version: 1, resource_id: row.resource_id }) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

/** `workspace_projections` -> one explicit projection operation each. */
export function buildProjections(rows, { filesByProjectionId = new Map() } = {}) {
  return rows.map((row) => baseOperation({
    operation_id: `op_projection_${row.projection_id}`,
    kind: "projection",
    action: "legacy_projection",
    request_key: row.projection_id,
    request_hash: row.base_hash ?? row.last_projected_hash ?? row.semantic_hash ?? "sha256:unknown",
    target_id: row.entry_id,
    status: row.status === "pending" ? "pending" : "succeeded",
    effect_state: row.status === "pending" ? "none" : "applied",
    request_json: JSON.stringify({
      schema_version: 1,
      entry_id: row.entry_id,
      revision_id: row.revision_id,
      relative_path: row.relative_path,
      instance_id: row.instance_id,
      // The old per-file rows are what detect a user's external edit
      // (base_hash / last_projected_hash), so they travel with the operation
      // that owns them rather than being archived away.
      files: (filesByProjectionId.get(row.projection_id) ?? []).map((file) => ({
        relative_path: file.relative_path,
        file_state: file.file_state,
        base_hash: file.base_hash ?? null,
        last_projected_hash: file.last_projected_hash ?? null,
        last_semantic_hash: file.last_semantic_hash ?? null,
      })),
    }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

/** `workspace_events` -> `workspace_events`, renumbered but never dropped. */
export function buildEvents(rows, { idOf = (row) => row.event_id } = {}) {
  const ordered = [...rows].sort((left, right) => {
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
    return String(left.event_id) < String(right.event_id) ? -1 : 1;
  });
  return ordered.map((row, index) => ({
    seq: index + 1,
    event_id: idOf(row),
    aggregate_type: row.aggregate_type,
    aggregate_id: row.aggregate_id,
    event_type: row.event_type,
    operation_id: null,
    actor: row.actor ?? "system",
    payload_hash: row.payload_hash,
    payload_json: row.payload_json,
    created_at: row.created_at,
  }));
}

/**
 * `workspace_meta` is a key/value table, so it is mapped key by key.
 *
 * The Runbook allows three fates and requires every key to be decided: a
 * generation counter becomes an event, a policy value moves to configuration,
 * and anything else is archived. An unrecognised key blocks rather than being
 * copied into a generic blob.
 */
export const META_KEY_MAP = Object.freeze({
  // The three generation counters the product actually maintains.
  knowledge_generation: Object.freeze({ fate: "event" }),
  source_generation: Object.freeze({ fate: "event" }),
  workspace_generation: Object.freeze({ fate: "event" }),
  // The old phase marker becomes the V2 migration journal, not a copied value.
  migration_phase: Object.freeze({ fate: "config", note: "migration_journal" }),
  // Capability switches move to V2 static policy; the legacy string is never
  // re-read as authority (mapping document #15/#20).
  "capability.workspace_catalog": Object.freeze({ fate: "config" }),
  "capability.workspace_resources": Object.freeze({ fate: "config" }),
  "capability.knowledge_candidates": Object.freeze({ fate: "config" }),
  "capability.delivery_coordinator": Object.freeze({ fate: "config" }),
  "capability.workspace_search": Object.freeze({ fate: "config" }),
  "capability.knowledge_auto_apply_shadow": Object.freeze({ fate: "config" }),
  "capability.knowledge_auto_apply": Object.freeze({ fate: "config" }),
  "capability.projection_obsidian": Object.freeze({ fate: "config" }),
  "capability.historical_fingerprint": Object.freeze({ fate: "config" }),
  "capability.legacy_files_contract": Object.freeze({ fate: "config" }),
});

export function buildWorkspaceMeta(rows) {
  const events = [];
  const archived = [];
  const blockers = [];
  for (const row of rows) {
    const mapped = META_KEY_MAP[row.key];
    if (!mapped) {
      blockers.push({ code: "UNMAPPED_SOURCE_VALUE", source: "workspace_meta", id: row.key, details: { field: "workspace_meta.key", value: row.key } });
      continue;
    }
    if (mapped.fate === "event") {
      events.push({
        seq: null,
        event_id: `evt_meta_${row.key}`,
        aggregate_type: "knowledge",
        aggregate_id: row.key,
        event_type: "generation_migrated",
        operation_id: null,
        actor: "migration",
        payload_hash: "sha256:legacy_meta",
        payload_json: JSON.stringify({ schema_version: 1, key: row.key, value: row.value }),
        created_at: row.updated_at ?? null,
      });
      continue;
    }
    archived.push({ key: row.key, value: row.value, fate: mapped.fate, note: mapped.note ?? null });
  }
  return { events, archived, blockers };
}

/**
 * Candidates: undecided become drafts, decided never produce a second entry.
 *
 * The legacy status enum is fixed -- generated, evaluating, operational_only,
 * rejected, pending_review, accepted, deferred, auto_applied -- and every value
 * has an explicit fate here. `accepted` and `auto_applied` already produced
 * their knowledge, so re-creating them would duplicate an active entry; they
 * are archived and pointed at the entry that exists. An accepted candidate
 * whose target cannot be found blocks, because the alternative is guessing
 * which entry it produced.
 */
export const CANDIDATE_STATUS_MAP = Object.freeze({
  generated: "draft",
  evaluating: "draft",
  pending_review: "draft",
  deferred: "draft",
  accepted: "produced",
  auto_applied: "produced",
  rejected: "archived",
  operational_only: "archived",
});

export function buildCandidates(rows, { knownEntryIds }) {
  const drafts = [];
  const archived = [];
  const blockers = [];
  const seen = new Set();
  for (const row of rows) {
    const fate = CANDIDATE_STATUS_MAP[row.status];
    if (!fate) {
      blockers.push({
        code: "UNMAPPED_SOURCE_VALUE",
        source: "knowledge_candidates",
        id: row.candidate_id,
        details: { field: "knowledge_candidates.status", value: String(row.status) },
      });
      continue;
    }
    if (fate === "produced") {
      if (!row.target_entry_id || !knownEntryIds.has(row.target_entry_id)) {
        blockers.push({
          code: "CANDIDATE_TARGET_UNRESOLVED",
          source: "knowledge_candidates",
          id: row.candidate_id,
          details: { target_entry_id: row.target_entry_id ?? null, status: row.status },
        });
        continue;
      }
      archived.push({ candidate_id: row.candidate_id, status: row.status, produced_entry_id: row.target_entry_id });
      continue;
    }
    if (fate === "archived") {
      archived.push({ candidate_id: row.candidate_id, status: row.status });
      continue;
    }
    const proposal = safeJson(row.proposal_json);
    const entryId = `ke_draft_${row.candidate_id}`;
    if (seen.has(entryId)) continue;
    seen.add(entryId);
    const title = typeof proposal.title === "string" && proposal.title.trim() !== "" ? proposal.title : `候选 ${row.candidate_id}`;
    const claim = typeof proposal.claim === "string" ? proposal.claim : "";
    const body = typeof proposal.body_markdown === "string" ? proposal.body_markdown : "";
    drafts.push({
      entry_id: entryId,
      candidate_id: row.candidate_id,
      kind: ENTRY_KINDS.includes(proposal.kind) ? proposal.kind : "analysis",
      legacyKind: proposal.kind ?? null,
      title,
      claim,
      body,
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at ?? row.created_at,
      sensitivity: SENSITIVITY_MAP[proposal.sensitivity] ?? "normal",
      target_entry_id: row.target_entry_id ?? null,
      content_hash: `sha256:${createHash("sha256").update(JSON.stringify({
        schema_version: 1,
        candidate_id: row.candidate_id,
        proposal_json: row.proposal_json,
        status: row.status,
      })).digest("hex")}`,
    });
  }
  return { drafts, archived, blockers };
}

function safeJson(text) {
  if (text === null || text === undefined) return {};
  if (typeof text === "object") return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new MigrationError("UNMAPPED_SOURCE_VALUE", null, { field: "knowledge_candidates.proposal_json", value: "malformed_json" });
  }
}
