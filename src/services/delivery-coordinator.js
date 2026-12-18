/**
 * Delivery coordinating, on the operation ledger.
 *
 * A delivery is the one place where "did it happen?" cannot be answered
 * locally: the Feishu card either left the machine or it did not, and a second
 * send is a second notification to a real person. So the run and each of its
 * components are operation rows, and the rules the ledger already enforces are
 * the rules a delivery needs.
 *
 * Epoch 2 deleted the three tables this used to keep its own state in
 * (one table of runs, one of receipts and one of jobs).
 * The replacement is the shape the offline migration already writes into
 * `workspace_operations`: a parent row per `(run_id, analysis_hash)` with
 * `kind = 'delivery'` and `action = 'delivery:<pipeline>'`, and one child row
 * per component with `action = 'receipt:<kind>'` linked by
 * `parent_operation_id`. Because the runtime and the migration produce the same
 * rows, which writer created a receipt stops mattering.
 *
 * The receipt's own vocabulary is preserved rather than flattened. The ledger
 * status says whether the work is outstanding, applied, failed or unknown --
 * which is what the crash-safety rules are written against -- while the stored
 * payload keeps the finer status (`sent_unverified` versus `needs_action`) that
 * an operator reads. Mapping a `sent_unverified` receipt onto `succeeded` would
 * make the honest answer unreachable; mapping it onto `failed` would invite the
 * resend the whole design forbids.
 */
import { hashCanonical } from "../workspace/canonical.js";
import { WorkspaceError } from "../workspace/errors.js";
import { assertPublicId } from "../workspace/ids.js";
import { createOperationService } from "../knowledge/operations.js";

const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
const PIPELINES = new Set(["daily", "patrol", "manual"]);
const RECEIPT_KINDS = new Set(["job_registered", "markdown", "action_items", "feishu", "direct_report"]);
const RECEIPT_STATUSES = new Set(["pending", "confirmed", "skipped", "failed", "sent_unverified", "needs_action"]);
const OPERATIONAL_COMPONENTS = ["markdown", "action_items", "feishu", "direct_report"];
const SCOPE = "local";
const PRINCIPAL = "local_user";

function deliveryError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function nowIso(clock) {
  const value = clock();
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError("Delivery clock returned an invalid timestamp");
  return parsed.toISOString();
}

function assertHash(value, field) {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) throw deliveryError("DELIVERY_INPUT_INVALID", `${field} must be a SHA-256 hash`, 422);
  return value;
}

function assertText(value, field, max = 256) {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\0\r\n]/.test(value)) throw deliveryError("DELIVERY_INPUT_INVALID", `${field} is invalid`, 422);
  return value;
}

function parseJson(value) {
  if (typeof value !== "string" || value === "") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function validateInput(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw deliveryError("DELIVERY_INPUT_INVALID", "Delivery input is invalid", 422);
  const runId = assertText(input.run_id, "run_id");
  const pipeline = input.pipeline || "daily";
  if (!PIPELINES.has(pipeline)) throw deliveryError("DELIVERY_INPUT_INVALID", "pipeline is invalid", 422);
  const snapshotHash = assertHash(input.snapshot_hash, "snapshot_hash");
  const analysisHash = assertHash(input.analysis_hash, "analysis_hash");
  for (const key of ["staged_markdown", "has_action_items", "feishu_enabled"]) {
    if (typeof input[key] !== "boolean") throw deliveryError("DELIVERY_INPUT_INVALID", `${key} must be boolean`, 422);
  }
  if (input.candidate_job !== undefined && input.candidate_job !== null && typeof input.candidate_job !== "object") {
    throw deliveryError("DELIVERY_INPUT_INVALID", "candidate_job is invalid", 422);
  }
  return { runId, pipeline, snapshotHash, analysisHash, stagedMarkdown: input.staged_markdown, hasActionItems: input.has_action_items, feishuEnabled: input.feishu_enabled, candidateJob: input.candidate_job || null };
}

/** Receipt statuses the aggregate can report, computed exactly as before. */
function statusForReceipts(receipts) {
  const statuses = receipts.map((receipt) => receipt.status);
  if (statuses.some((status) => ["failed", "needs_action"].includes(status))) return "needs_action";
  if (statuses.some((status) => status === "sent_unverified")) return "sent_unverified";
  if (statuses.length > 0 && statuses.every((status) => ["confirmed", "skipped"].includes(status))) return "completed";
  if (statuses.some((status) => status === "confirmed")) return "partial";
  return "registered";
}

function pipelineStatusForDelivery(status) {
  if (status === "needs_action") return "needs_action";
  if (status === "sent_unverified") return "sent_unverified";
  if (status === "completed") return "completed";
  return "registered";
}

/** The ledger status/effect pair that says what a receipt status means. */
function ledgerStateOfReceipt(status) {
  switch (status) {
    case "confirmed": return { status: "succeeded", effect_state: "applied", code: null };
    case "skipped": return { status: "succeeded", effect_state: "none", code: null };
    case "failed": return { status: "failed", effect_state: "none", code: "COMMAND_FAILED" };
    case "sent_unverified":
    case "needs_action": return { status: "needs_action", effect_state: "unknown", code: "UNKNOWN_EXTERNAL_EFFECT" };
    default: return { status: "pending", effect_state: "none", code: null };
  }
}

/** The ledger status/effect pair for a whole run. */
function ledgerStateOfDelivery(status) {
  switch (status) {
    case "completed": return { status: "succeeded", effect_state: "applied", code: null };
    case "failed": return { status: "failed", effect_state: "none", code: "COMMAND_FAILED" };
    case "sent_unverified":
    case "needs_action": return { status: "needs_action", effect_state: "unknown", code: "UNKNOWN_EXTERNAL_EFFECT" };
    default: return { status: "pending", effect_state: "none", code: null };
  }
}

export function createDeliveryCoordinator({
  db,
  clock = () => Date.now(),
  operationService = null,
  runLegacyMarkdown = null,
  runActionItems = null,
  runFeishu = null,
  runDirectReport = null,
} = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("DeliveryCoordinator requires db");
  const operations = operationService || createOperationService({ db, clock });

  function parentOperationFor(deliveryId) {
    assertPublicId(deliveryId, "op");
    const row = operations.get(deliveryId);
    if (!row || row.kind !== "delivery" || !String(row.action).startsWith("delivery:")) {
      throw deliveryError("DELIVERY_NOT_FOUND", "Delivery record is not available", 404);
    }
    return row;
  }

  function receiptOperationFor(deliveryId, kind) {
    return db.prepare(`SELECT * FROM workspace_operations
      WHERE parent_operation_id = ? AND kind = 'delivery' AND action = ?
      ORDER BY created_at ASC, operation_id ASC LIMIT 1`).get(deliveryId, `receipt:${kind}`) ?? null;
  }

  function receiptOperations(deliveryId) {
    return db.prepare(`SELECT * FROM workspace_operations
      WHERE parent_operation_id = ? AND kind = 'delivery' AND action LIKE 'receipt:%'
      ORDER BY action`).all(deliveryId);
  }

  function deliveryDto(deliveryId) {
    const parent = parentOperationFor(deliveryId);
    const request = parseJson(parent.request_json) || {};
    const byKind = {};
    for (const row of receiptOperations(deliveryId)) {
      const kind = String(row.action).slice("receipt:".length);
      const payload = parseJson(row.response_json) || {};
      const requestPayload = parseJson(row.request_json) || {};
      byKind[kind] = {
        status: payload.status || (row.status === "succeeded" ? "confirmed" : row.status === "needs_action" ? "needs_action" : row.status === "failed" ? "failed" : "pending"),
        receipt_hash: payload.receipt_hash || null,
        reason_code: payload.reason_code ?? requestPayload.reason_code ?? null,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    }
    const markdownStatus = byKind.markdown?.status || (request.staged_markdown ? "pending" : "skipped");
    const actionItemsStatus = byKind.action_items?.status || (request.has_action_items ? "pending" : "skipped");
    const feishuStatus = byKind.feishu?.status || (request.feishu_enabled ? "pending" : "skipped");
    const directReportStatus = byKind.direct_report?.status || "pending";
    const receipts = [
      { kind: "markdown", status: markdownStatus },
      { kind: "action_items", status: actionItemsStatus },
      { kind: "feishu", status: feishuStatus },
      { kind: "direct_report", status: directReportStatus },
    ];
    const status = statusForReceipts(receipts);
    return {
      schema_version: 1,
      delivery_id: parent.operation_id,
      run_id: request.run_id || parent.target_id || null,
      pipeline: request.pipeline || String(parent.action).slice("delivery:".length),
      snapshot_hash: request.snapshot_hash || parent.request_hash,
      analysis_hash: request.analysis_hash || null,
      status,
      pipeline_status: pipelineStatusForDelivery(status),
      markdown: byKind.markdown || { status: markdownStatus },
      action_items: byKind.action_items || { status: actionItemsStatus },
      feishu: byKind.feishu || { status: feishuStatus },
      direct_report: byKind.direct_report || { status: directReportStatus },
      created_at: parent.created_at,
      updated_at: parent.updated_at,
    };
  }

  /**
   * File one component row, and settle it when the component is not enabled.
   *
   * A skipped component is recorded as succeeded/none rather than left
   * pending: "we deliberately did not send this" and "we have not got to it"
   * are different states, and the second one keeps a run open forever.
   */
  function openReceipt(deliveryId, kind, status, timestamp) {
    const request = { schema_version: 1, channel: kind, reason_code: null };
    const state = operations.begin({
      scope_id: SCOPE,
      principal_id: PRINCIPAL,
      kind: "delivery",
      action: `receipt:${kind}`,
      request_key: `${deliveryId}:${kind}`,
      request,
      parent_operation_id: deliveryId,
      target_id: deliveryId,
    });
    if (state.status !== "new") return;
    if (status === "skipped") {
      const payload = { schema_version: 1, status: "skipped", reason_code: null, receipt_hash: null };
      const lease = operations.claimLease(state.operation.operation_id);
      operations.succeed(state.operation.operation_id, lease.lease_token, { result: payload, effect_state: "none" });
    }
    void timestamp;
  }

  function registerAnalysis(input = {}) {
    const value = validateInput(input);
    const requestKey = `${value.runId}:${value.analysisHash}`;
    const request = {
      schema_version: 1,
      run_id: value.runId,
      pipeline: value.pipeline,
      snapshot_hash: value.snapshotHash,
      analysis_hash: value.analysisHash,
      staged_markdown: value.stagedMarkdown,
      has_action_items: value.hasActionItems,
      feishu_enabled: value.feishuEnabled,
    };
    const state = operations.begin({
      scope_id: SCOPE,
      principal_id: PRINCIPAL,
      kind: "delivery",
      action: `delivery:${value.pipeline}`,
      request_key: requestKey,
      request,
      target_id: value.runId,
    });
    if (state.status !== "new") return deliveryDto(state.operation.operation_id);

    const deliveryId = state.operation.operation_id;
    const timestamp = nowIso(clock);
    const components = [
      { kind: "markdown", status: value.stagedMarkdown ? "pending" : "skipped" },
      { kind: "action_items", status: value.hasActionItems ? "pending" : "skipped" },
      { kind: "feishu", status: value.feishuEnabled ? "pending" : "skipped" },
      { kind: "direct_report", status: "pending" },
    ];
    db.transaction(() => {
      for (const component of components) {
        // The old shape had no markdown receipt row when nothing was staged;
        // keeping that avoids a component that says "pending" for a file the
        // pipeline never writes.
        if (component.kind === "markdown" && component.status === "skipped") continue;
        openReceipt(deliveryId, component.kind, component.status, timestamp);
      }
    })();
    return deliveryDto(deliveryId);
  }

  function settleReceiptRow(row, lease, mapped, payload, receiptHash, timestamp) {
    if (row.status === "pending" || row.status === "running") {
      const token = lease && lease.operation_id === row.operation_id ? lease.lease_token : operations.claimLease(row.operation_id).lease_token;
      if (mapped.status === "succeeded") {
        operations.succeed(row.operation_id, token, { result: payload, effect_state: mapped.effect_state });
      } else if (mapped.status === "failed") {
        operations.fail(row.operation_id, token, { code: mapped.code, effect_state: mapped.effect_state, retryable: false });
        db.prepare("UPDATE workspace_operations SET response_json = ?, updated_at = ? WHERE operation_id = ?")
          .run(JSON.stringify(payload), timestamp, row.operation_id);
      } else if (mapped.status === "needs_action") {
        operations.fail(row.operation_id, token, { code: mapped.code, effect_state: mapped.effect_state, retryable: false });
        db.prepare("UPDATE workspace_operations SET response_json = ?, updated_at = ? WHERE operation_id = ?")
          .run(JSON.stringify(payload), timestamp, row.operation_id);
      }
      return;
    }
    // Already terminal: the ledger status recorded the first outcome, so a
    // later confirmation may refine the stored receipt but not rewrite history.
    // `request_hash` is immutable by trigger (the ledger's identity rule), so
    // the receipt hash travels in the payload rather than in that column.
    db.prepare("UPDATE workspace_operations SET response_json = ?, updated_at = ? WHERE operation_id = ?")
      .run(JSON.stringify(payload), timestamp, row.operation_id);
  }

  function confirmReceipt(deliveryId, kind, receipt = {}, lease = null) {
    parentOperationFor(deliveryId);
    if (!RECEIPT_KINDS.has(kind) || kind === "job_registered") throw deliveryError("DELIVERY_RECEIPT_INVALID", "Receipt kind is invalid", 422);
    if (!receipt || typeof receipt !== "object" || !RECEIPT_STATUSES.has(receipt.status)) throw deliveryError("DELIVERY_RECEIPT_INVALID", "Receipt status is invalid", 422);
    const reasonCode = receipt.reason_code === undefined || receipt.reason_code === null ? null : assertText(receipt.reason_code, "reason_code", 120);
    const receiptId = receipt.receipt_id === undefined || receipt.receipt_id === null ? null : assertText(receipt.receipt_id, "receipt_id", 256);
    const timestamp = nowIso(clock);
    const receiptHash = hashCanonical("delivery-receipt", 1, { kind, status: receipt.status, receipt_id: receiptId, reason_code: reasonCode });
    const payload = { schema_version: 1, status: receipt.status, reason_code: reasonCode, receipt_hash: receiptHash, receipt_id: receiptId };
    const row = receiptOperationFor(deliveryId, kind);
    if (!row) throw deliveryError("DELIVERY_RECEIPT_NOT_FOUND", "Delivery receipt is not available", 404);
    settleReceiptRow(row, lease, ledgerStateOfReceipt(receipt.status), payload, receiptHash, timestamp);
    return deliveryDto(deliveryId);
  }

  function execute(deliveryId, kind) {
    if (!OPERATIONAL_COMPONENTS.includes(kind)) throw deliveryError("DELIVERY_COMPONENT_INVALID", "Delivery component is invalid", 422);
    const current = deliveryDto(deliveryId);
    if (["confirmed", "skipped", "sent_unverified", "needs_action"].includes(current[kind].status)) return current;
    const row = receiptOperationFor(deliveryId, kind);
    const callback = { markdown: runLegacyMarkdown, action_items: runActionItems, feishu: runFeishu, direct_report: runDirectReport }[kind];
    if (!row) return confirmReceipt(deliveryId, kind, { status: "needs_action", reason_code: "DELIVERY_JOB_UNAVAILABLE" });
    if (typeof callback !== "function") {
      return confirmReceipt(deliveryId, kind, { status: "needs_action", reason_code: "DELIVERY_HANDLER_UNAVAILABLE" });
    }
    let lease;
    try {
      lease = operations.claimLease(row.operation_id);
    } catch (error) {
      // Somebody else owns it, or an unknown effect forbids touching it. Either
      // way the honest answer is the stored state, not a second attempt.
      if (["IDEMPOTENCY_IN_PROGRESS", "UNKNOWN_EXTERNAL_EFFECT", "OPERATION_FENCED"].includes(error?.code)) return deliveryDto(deliveryId);
      throw error;
    }
    try {
      const receipt = callback({ delivery_id: deliveryId, kind });
      const normalizedReceipt = receipt && typeof receipt === "object" ? receipt
        : kind === "feishu" ? { status: "needs_action", reason_code: "PROVIDER_RECEIPT_MISSING" } : { status: "confirmed" };
      return confirmReceipt(deliveryId, kind, normalizedReceipt, lease);
    } catch {
      if (kind === "feishu") {
        return confirmReceipt(deliveryId, kind, { status: "needs_action", reason_code: "PROVIDER_RECEIPT_MISSING" }, lease);
      }
      return confirmReceipt(deliveryId, kind, { status: "failed", reason_code: "DELIVERY_HANDLER_FAILED" }, lease);
    }
  }

  function complete(deliveryId) {
    const dto = deliveryDto(deliveryId);
    const mapped = ledgerStateOfDelivery(dto.status);
    const payload = { schema_version: 1, markdown_status: dto.markdown.status, pipeline_status: dto.pipeline_status, status: dto.status };
    const parent = parentOperationFor(deliveryId);
    const timestamp = nowIso(clock);
    if (parent.status === "pending" || parent.status === "running") {
      const lease = operations.claimLease(deliveryId);
      if (mapped.status === "succeeded") {
        operations.succeed(deliveryId, lease.lease_token, { result: payload, effect_state: mapped.effect_state });
      } else if (mapped.status === "needs_action" || mapped.status === "failed") {
        operations.fail(deliveryId, lease.lease_token, { code: mapped.code, effect_state: mapped.effect_state, retryable: false });
        db.prepare("UPDATE workspace_operations SET response_json = ?, updated_at = ? WHERE operation_id = ?")
          .run(JSON.stringify(payload), timestamp, deliveryId);
      } else {
        // Still outstanding: release the lease so a later run can settle it
        // rather than leaving a running row nobody owns.
        db.prepare("UPDATE workspace_operations SET status = 'pending', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE operation_id = ?")
          .run(timestamp, deliveryId);
      }
    } else {
      db.prepare("UPDATE workspace_operations SET response_json = ?, updated_at = ? WHERE operation_id = ?")
        .run(JSON.stringify(payload), timestamp, deliveryId);
    }
    return deliveryDto(deliveryId);
  }

  return Object.freeze({ registerAnalysis, confirmReceipt, execute, complete, get: (deliveryId) => deliveryDto(deliveryId) });
}

export { validateInput as validateDeliveryInput, statusForReceipts };
