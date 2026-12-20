#!/usr/bin/env node
/** Legacy content adapter: prepare a local draft and request UI approval.
 * Delivery is exclusively `draft send` through the shared persisted workflow.
 */
import { lstatSync, readFileSync } from "node:fs";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { createMailDraftService } from "../../src/services/mail-draft-service.js";
import { createMailDraftWorkflow } from "../../src/services/mail-draft-workflow.js";
import { prepareDraft, derivedRequestId } from "../../src/services/draft-preparation.js";
import { draftReviewPath, draftReviewUrl } from "../../src/cli/approval-links.js";
import { draftApprovalDeepLink } from "../../src/cli/native-app.js";
import { draftApprovalHandoff } from "../../src/cli/draft-approval-handoff.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { newPublicId, isIdempotencyKey } from "../../src/workspace/ids.js";
import { normalizeSendRequest } from "../../src/security/approval-token.js";
import { createAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { config } from "../../src/config.js";
import { resolveContactQuery } from "../../src/services/contact-directory.js";
import { draftPreviewWarnings } from "../../src/services/mail-draft-preview-warnings.js";
import { normalizeRecipientAddress } from "../../src/constants.js";

const argv = process.argv.slice(2);
const VALUE_OPTIONS = new Set(["--to", "--cc", "--bcc", "--subject", "--body", "--attach", "--json", "--reply-to", "--mode", "--input", "--approval-token", "--actor", "--request-id"]);
const BOOLEAN_OPTIONS = new Set(["--force", "--approved", "--preview", "--agent-json"]);
function inputError(message) {
  return Object.assign(new Error(message), { code: "INPUT_INVALID" });
}
function optionsFor(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (Object.hasOwn(options, key)) throw inputError("duplicate option");
    if (BOOLEAN_OPTIONS.has(key)) options[key] = true;
    else if (VALUE_OPTIONS.has(key) && args[i + 1] !== undefined && !args[i + 1].startsWith("--")) options[key] = args[++i];
    else throw inputError("unknown option or missing option value");
  }
  return options;
}
function readInput(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw inputError("input must be a bounded regular file");
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw inputError("input must be valid JSON"); }
}
function list(value) {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(",").map(s => s.trim()).filter(Boolean);
  throw inputError("attachments must be strings");
}
function contentFor(options) {
  const jsonSources = ["--input", "--json"].filter(key => options[key] !== undefined);
  if (jsonSources.length > 1) throw inputError("choose one content input");
  if (jsonSources.length && ["--to", "--cc", "--bcc", "--subject", "--body", "--reply-to", "--mode"].some(key => options[key] !== undefined)) throw inputError("JSON input cannot be combined with content options");
  let content;
  if (options["--input"]) content = readInput(options["--input"]);
  else if (options["--json"]) {
    try { content = JSON.parse(options["--json"]); }
    catch { throw inputError("invalid JSON input"); }
  } else {
    const body = options["--body"] || "";
    const html = body.trim().startsWith("<") ? body : `<p>${body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>\n")}</p>`;
    content = { to: list(options["--to"]), cc: list(options["--cc"]), bcc: list(options["--bcc"]), html };
    if (options["--subject"] !== undefined) content.subject = options["--subject"];
    if (options["--mode"] !== undefined) content.mode = options["--mode"];
    if (options["--reply-to"] !== undefined) content.replyTo = options["--reply-to"];
  }
  if (!content || typeof content !== "object" || Array.isArray(content)) throw inputError("input must be an object");
  const replyTo = content.replyTo ?? content.reply_to;
  const mode = content.mode ?? (replyTo ? "reply" : "new");
  // Subject inheritance belongs to the shared draft domain, which reads the
  // exact local reply target. Legacy normalization still validates the DTO.
  const inheritSubject = !content.subject && ["reply", "threaded-forward"].includes(mode);
  const recipients = Object.fromEntries(["to", "cc", "bcc"].map(field => [field, list(content[field]).map(value => {
    const address = typeof value === "string" ? normalizeRecipientAddress(value) : null;
    if (!address) throw inputError("invalid recipient address");
    return address;
  })]));
  const normalized = normalizeSendRequest({
    ...content, ...recipients, ...(inheritSubject ? { subject: "Re: pending subject inheritance" } : {}),
    attachments: [...new Set([...list(content.attachments), ...list(options["--attach"])])],
  });
  return {
    to: normalized.to, cc: normalized.cc, bcc: normalized.bcc,
    ...(inheritSubject ? {} : { subject: normalized.subject }),
    html_body: normalized.html, mode: normalized.mode,
    ...(normalized.replyTo ? { reply_to_api_mid: normalized.replyTo } : {}),
    attachments: normalized.attachments,
  };
}
async function main() {
  let started = false;
  let preparationReplayed = false;
  try {
    const options = optionsFor(argv);
    if (["--approved", "--approval-token", "--force"].some(key => Object.hasOwn(options, key))) {
      writeAgentResult(createAgentResult({
        command: "send", status: "needs_user_action", code: "UI_APPROVAL_REQUIRED",
        message: "Flags and file tokens cannot approve mail. Create a draft, preview it and approve it in the Zy-Mail UI.",
        sideEffects: {}, nextAction: { code: "PREPARE_DRAFT_FOR_UI_APPROVAL" }, retryable: false,
      }), { exitCode: 10 });
      return;
    }
    const requestId = options["--request-id"] ?? newPublicId("req");
    if (!isIdempotencyKey(requestId)) throw inputError("request-id must be a req_ idempotency key");
    const actor = options["--actor"] ?? "cli:send";
    const request = { ...contentFor(options), request_id: requestId, actor };
    started = true;
    const db = getDb();
    initSchema(db);
    const drafts = createMailDraftService({ db });
    const objectStore = createObjectStore();
    const prepared = await prepareDraft({
      request, createDraft: drafts.createDraft, findDraftCreation: drafts.findDraftCreation,
      resolveRecipient: ({ name }) => resolveContactQuery({ db, query: name }),
      importOptions: { db, objectStore, importRoots: config.attachments.importRoots, requireImportRoots: config.attachments.requireImportRoots },
    });
    preparationReplayed = prepared.replayed === true;
    const { grants } = createMailDraftWorkflow({ db, objectStore });
    const data = grants.previewForApprovalRequest({
      draft_id: prepared.draft.draft_id, actor, purpose: "cli_send",
      expected_revision_id: prepared.draft.revision_id,
      expected_content_hash: prepared.draft.current_revision.content_hash,
      request_id: derivedRequestId(requestId, "ui-approval", prepared.draft.revision_id),
    });
    data.review_path = draftReviewPath(data.draft_id, data.approval_request_id);
    data.review_url = draftReviewUrl(data.draft_id, data.approval_request_id);
    const deepLink = draftApprovalDeepLink(data.draft_id);
    if (deepLink) data.deep_link = deepLink;
    const handoff = draftApprovalHandoff(data, { pendingCode: "APPROVAL_PENDING" });
    writeAgentResult(createAgentResult({
      command: "send", status: handoff.code === "DRAFT_DELIVERY_ALREADY_ATTEMPTED" ? "blocked" : "needs_user_action",
      ...handoff,
      data, warnings: draftPreviewWarnings({ db, preview: data.preview }),
      sideEffects: { localRead: true, localWrite: !prepared.replayed || !data.replayed }, retryable: false,
    }), { exitCode: 10 });
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]+$/.test(error?.code || "") ? error.code : "INPUT_INVALID";
    const blocked = code === "DRAFT_DELIVERY_ALREADY_ATTEMPTED";
    const readOnlyFailure = error?.preparationUnchanged === true || blocked || (preparationReplayed && code === "APPROVAL_CONTENT_MISMATCH");
    writeAgentResult(createAgentResult({
      command: "send", status: blocked ? "blocked" : "failed", code,
      message: blocked ? "This draft already has a delivery record" : "Mail request could not be prepared for UI approval",
      sideEffects: { localRead: started, localWrite: started && !readOnlyFailure }, retryable: false,
      nextAction: blocked ? { code: "READ_DELIVERY_STATUS", args: error.details }
        : code === "APPROVAL_CONTENT_MISMATCH" ? { code: "READ_CURRENT_REVISION_FIRST" }
          : { code: "CHECK_DRAFT_INPUT" },
    }), { exitCode: 1 });
  } finally { if (started) closeDb(); }
}
await main();
