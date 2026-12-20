#!/usr/bin/env node
import { lstatSync, readFileSync } from "node:fs";

import { ApiSession } from "../../src/auth/api-session.js";
import { createAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { recallReviewUrl } from "../../src/cli/approval-links.js";
import { closeDb, getDb } from "../../src/db/index.js";
import { assertCurrentSchema, openReadOnlyDb } from "../../src/db/read-only.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { createMailRecallApprovalService } from "../../src/services/mail-recall-approval.js";
import { normalizeRecallMid, recallWithApproval } from "../../src/services/mail-recall.js";
import { isIdempotencyKey, newPublicId } from "../../src/workspace/ids.js";

const options = {
  "--preview": { type: "boolean" },
  "--mid": { type: "string", maxLength: 998 },
  "--id": { type: "integer", min: 1 },
  "--mboxa": { type: "string", maxLength: 998 },
  "--input": { type: "string" },
  "--actor": { type: "string", maxLength: 128 },
  "--request-id": { type: "string", maxLength: 132 },
  "--approval-request": { type: "string", maxLength: 132 },
  "--preview-hash": { type: "string", maxLength: 71 },
  "--status": { type: "string", maxLength: 132 },
  "--agent-json": { type: "boolean" },
};

function fail(message, code = "INPUT_INVALID") {
  throw Object.assign(new Error(message), { code });
}

function readSelector(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("invalid file");
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("Recall input must be a regular JSON file of at most 64 KiB");
  }
}

function normalizeSelector(input) {
  const allowed = ["mid", "id", "emailId", "email_id", "mboxa"];
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => !allowed.includes(key))) {
    fail("Recall input must contain a target selector and optional mboxa");
  }
  const selectors = allowed.slice(0, -1).filter((key) => Object.hasOwn(input, key));
  if (selectors.length !== 1) fail("Recall requires exactly one Coremail MID or local email ID");
  const key = selectors[0];
  const mboxa = input.mboxa ?? "";
  if (typeof mboxa !== "string" || mboxa.length > 998 || /[\u0000-\u001f\u007f]/u.test(mboxa)) {
    fail("Recall mailbox context is invalid");
  }
  if (key === "mid") {
    const mid = normalizeRecallMid(input.mid);
    if (!mid || mid.length > 998 || /\s/u.test(mid)) fail("Coremail MID is invalid");
    return { mid, mboxa };
  }
  const raw = input[key];
  const emailId = typeof raw === "string" && /^\d+$/u.test(raw) ? Number(raw) : raw;
  if (!Number.isSafeInteger(emailId) || emailId < 1) fail("Local email ID must be a positive integer");
  return { emailId, mboxa };
}

function parseInvocation(args) {
  for (const flag of ["--preview", "--agent-json"]) {
    if (args.filter((arg) => arg === flag || arg.startsWith(flag + "=")).length > 1) fail("Duplicate recall option");
  }
  const { values, provided } = parseStrictArgs(args, { options });
  const preview = values["--preview"];
  const statusId = values["--status"];
  const approvalId = values["--approval-request"];
  const previewHash = values["--preview-hash"];
  const requestId = values["--request-id"];
  const actor = (values["--actor"] ?? "cli").trim();
  if (!actor || /[\u0000-\u001f\u007f-\u009f]/u.test(actor)) fail("Recall actor is invalid");

  for (const key of ["--request-id", "--approval-request", "--status"]) {
    if (provided.has(key) && !isIdempotencyKey(values[key], "req")) fail("Recall request ID is invalid");
  }
  const hasSelector = ["--mid", "--id", "--mboxa", "--input"].some((key) => provided.has(key));
  if (statusId) {
    if (provided.size > (provided.has("--agent-json") ? 2 : 1)) fail("--status must be used alone");
    return { operation: "status", requestId: statusId };
  }
  if (approvalId) {
    if (provided.has("--preview") || hasSelector || requestId || !/^sha256:[a-f0-9]{64}$/u.test(previewHash ?? "")) {
      fail("Execution requires --approval-request and --preview-hash, with the original actor");
    }
    return { operation: "execute", requestId: approvalId, previewHash, actor };
  }
  if (provided.has("--preview-hash")) fail("--preview-hash requires --approval-request");
  if (!preview) {
    if (!hasSelector) fail("Use --preview with --mid or --id (or --input), or read an approval with --status");
    fail("Start with a recall preview and approve it in the Zy-Mail UI", "APPROVAL_PREVIEW_REQUIRED");
  }
  let input;
  if (provided.has("--input")) {
    if (["--mid", "--id", "--mboxa"].some((key) => provided.has(key))) fail("--input cannot be combined with selectors");
    input = readSelector(values["--input"]);
  } else {
    input = Object.fromEntries(
      ["--mid", "--id", "--mboxa"].filter((key) => provided.has(key)).map((key) => [key.slice(2), values[key]]),
    );
  }
  return { operation: "preview", target: normalizeSelector(input), actor, requestId: requestId ?? newPublicId("req") };
}

function emit(code, message, { status = "ready", data = {}, sideEffects = {}, nextAction = null } = {}) {
  const result = createAgentResult({ command: "recall", status, code, message, data, sideEffects, nextAction, retryable: false });
  const exitCode = status === "ready" || status === "sent_unverified" ? 0 : status === "needs_user_action" ? 10 : 1;
  writeAgentResult(result, { exitCode });
}

function describe(approval) {
  return { ...approval, review_url: recallReviewUrl(approval.approval_request_id) };
}

function emitPreview(approval) {
  const options = {
    status: "needs_user_action",
    data: describe(approval),
    sideEffects: { localRead: true, localWrite: !approval.replayed },
  };
  if (approval.actionable) {
    emit("RECALL_APPROVAL_REQUIRED", "Approve this sent message in the Zy-Mail UI, then confirm continuation in the original chat", {
      ...options, nextAction: { code: "AWAIT_HUMAN_APPROVAL", review_url: options.data.review_url },
    });
    return;
  }
  if (approval.status === "approved" && approval.binding_current && !approval.expired) {
    emit("RECALL_APPROVAL_GRANTED", "The UI approved this recall. Continue only after the user confirms in the original chat.", {
      ...options, nextAction: { code: "CONTINUE_AFTER_USER_CONFIRMATION" },
    });
    return;
  }
  emit("RECALL_APPROVAL_INACTIVE", "The approval can no longer be used. Inspect the original request before opening a new one.", {
    ...options, nextAction: { code: "READ_RECALL_STATUS", request_id: approval.approval_request_id },
  });
}

function emitError(error) {
  const code = error?.code === "INVALID_ARGUMENT" ? "INPUT_INVALID" : error?.code;
  if (code === "RECALL_UNVERIFIED") {
    emit(code, error.message, {
      status: "sent_unverified",
      data: error.details,
      sideEffects: { localRead: true, localWrite: !error.details.replayed, remoteRead: !error.details.replayed, remoteWrite: !error.details.replayed, destructiveRemote: !error.details.replayed },
      nextAction: { code: "VERIFY_ORIGINAL_RECALL_IN_COREMAIL" },
    });
    return;
  }
  const isKnown = /^(INPUT_INVALID$|APPROVAL_|RECALL_|DB_)/u.test(code ?? "");
  const safeMessage = error?.code === "INVALID_ARGUMENT"
    ? "Recall arguments are invalid; see zy-mail help recall"
    : error?.message;
  emit(isKnown ? code : "RECALL_FAILED", isKnown ? safeMessage : "Recall could not proceed", {
    status: isKnown ? "needs_user_action" : "failed",
    sideEffects: {
      localRead: code !== "INPUT_INVALID" && code !== "APPROVAL_PREVIEW_REQUIRED",
      localWrite: code === "RECALL_SESSION_UNAVAILABLE",
    },
    nextAction: { code: "REVIEW_RECALL_REQUEST" },
  });
}

async function main() {
  try {
    const invocation = parseInvocation(process.argv.slice(2));
    if (invocation.operation === "status") {
      const db = openReadOnlyDb();
      try {
        const approval = createMailRecallApprovalService({ db }).describeRequest(invocation.requestId);
        emit("RECALL_STATUS_READY", "Recall approval status", { data: describe(approval), sideEffects: { localRead: true } });
      } finally {
        db.close();
      }
      return;
    }
    // Use the existing mailbox and migration ledger before opening a write connection.
    openReadOnlyDb().close();
    const db = getDb();
    assertCurrentSchema(db);
    const approvals = createMailRecallApprovalService({ db });
    if (invocation.operation === "preview") {
      const { target, actor, requestId } = invocation;
      emitPreview(approvals.previewForRecallApproval({
        request_id: requestId, actor, email_id: target.emailId, mid: target.mid, mboxa: target.mboxa,
      }));
      return;
    }
    const recalled = await recallWithApproval({
      approvals,
      request_id: invocation.requestId,
      preview_hash: invocation.previewHash,
      actor: invocation.actor,
      sessionFactory: () => {
        const session = new ApiSession();
        if (!session.loadPersisted()) throw new Error("No persisted Coremail session");
        return session;
      },
    });
    emit("RECALL_COMPLETED", "Coremail returned the per-recipient recall results", {
      data: recalled,
      sideEffects: { localRead: true, localWrite: true, remoteRead: true, remoteWrite: true, destructiveRemote: true },
    });
  } catch (error) {
    emitError(error);
  } finally {
    closeDb();
  }
}

await main();
