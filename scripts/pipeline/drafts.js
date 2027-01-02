#!/usr/bin/env node
/**
 * Local mail draft commands for the public `zy-mail draft` CLI.
 *
 * This adapter owns command parsing, safe JSON input loading, pagination and
 * the command-result-v1 envelope. Draft state and validation remain in the
 * mail draft service. Preview and delivery are delegated to the local approval
 * and delivery services; this script never schedules an Agent or implements
 * remote mail delivery itself.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { TextDecoder } from "node:util";

import {
  createAgentResult,
  errorAgentResult,
  safeErrorMessage,
  writeAgentResult,
} from "../../src/cli/agent-result.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { recordAgentRunArtifact } from "../../src/services/agent-artifact-recorder.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { paths } from "../../src/paths.js";
import { config } from "../../src/config.js";
import { createMailDraftService } from "../../src/services/mail-draft-service.js";
import {
  DRAFT_READ_SUBCOMMANDS,
  draftEventPage,
  draftListPage,
  draftReadResultFor,
} from "../../src/services/draft-reads.js";
import { derivedRequestId, prepareDraft } from "../../src/services/draft-preparation.js";
import { resolveContactQuery } from "../../src/services/contact-directory.js";
import { deliveryWarnings } from "../../src/services/mail-draft-delivery.js";
import { deliveryStageOutcome, isDeliveryStage } from "../../src/services/mail-delivery-result.js";
import { canInheritDraftSubject } from "../../src/services/thread-subject-advisory.js";
import { draftPreviewWarnings } from "../../src/services/mail-draft-preview-warnings.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey, isPublicId, newPublicId } from "../../src/workspace/ids.js";
import { createObjectStore } from "../../src/workspace/object-store.js";
import { createMailDraftWorkflow } from "../../src/services/mail-draft-workflow.js";
import { readConfiguredIdentity } from "../../src/cli/identity.js";
import { readStdinBytesSync, StdinInputTooLargeError } from "../../src/cli/read-stdin.js";
import { draftReviewPath, draftReviewUrl } from "../../src/cli/approval-links.js";
import { draftApprovalDeepLink } from "../../src/cli/native-app.js";
import { draftApprovalHandoff } from "../../src/cli/draft-approval-handoff.js";
import { emailTemplateStore } from "../../src/services/email-template-profile.js";
import {
  detectEmailSourceFormat,
  renderEmailTemplate,
} from "../../src/services/email-template-render.js";

const COMMAND = "draft";
const MAX_INPUT_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 50;
const COMMANDS = new Set(["list", "show", "revision", "events", "prepare", "prepare-template", "create", "revise", "preview", "send", "cancel"]);
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const SOURCE_FORMATS = new Set(["markdown", "text", "html"]);
const MAX_TEMPLATE_SOURCE_BYTES = 512 * 1024;
const STATUSES = new Set(["draft", "awaiting_confirmation", "sending", "sent", "sent_unverified", "failed", "cancelled"]);
const AGENT_JSON = process.argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = process.argv.slice(2).filter((value) => value !== "--agent-json");

const SAFE_ERROR_MESSAGES = Object.freeze({
  DRAFT_ARGUMENT_INVALID: "draft command arguments are invalid",
  UI_APPROVAL_REQUIRED: "Approve this draft in the Zy-Mail UI; flags and file tokens cannot authorize sending",
  DELIVERY_PREPARED_FENCED: "The delivery lost its prepared lease; read the original delivery",
  DRAFT_DELIVERY_ALREADY_ATTEMPTED: "This draft already has a delivery record. Read the original delivery before taking another action.",
  DRAFT_DELIVERY_APPROVAL_REQUIRED: "Approve this draft in the Zy-Mail UI before sending",
  DRAFT_DELIVERY_APPROVAL_EXPIRED: "UI approval has expired; preview again and ask for UI approval",
  DRAFT_DELIVERY_APPROVAL_MISMATCH: "UI approval belongs to another draft",
  DRAFT_DELIVERY_APPROVAL_ACTOR_MISMATCH: "UI approval belongs to another sender",
  DRAFT_DELIVERY_REQUEST_CONFLICT: "Delivery request ID is bound to another draft, approval or actor; read the original delivery record",
  DRAFT_DELIVERY_REVISION_MISMATCH: "UI approval belongs to another revision",
  APPROVAL_REQUEST_NOT_FOUND: "UI approval request is not available",
  APPROVAL_REQUEST_SUPERSEDED: "A newer preview replaced this approval request",
  APPROVAL_REQUEST_CONFLICT: "UI approval request ID is bound to another request",
  APPROVAL_EXPIRED: "UI approval has expired",
  APPROVAL_NOT_GRANTED: "Approve this draft in the Zy-Mail UI before sending",
  DRAFT_COMMAND_INVALID: "draft subcommand is invalid",
  DRAFT_INPUT_REQUIRED: "draft input file is required",
  DRAFT_INPUT_UNREADABLE: "draft input file could not be read",
  DRAFT_INPUT_SYMLINK: "draft input cannot be a symbolic link",
  DRAFT_INPUT_INVALID: "draft input must be a JSON object",
  DRAFT_INPUT_TOO_LARGE: "draft input exceeds the size limit",
  DRAFT_INPUT_UTF8_INVALID: "draft input must be UTF-8 JSON",
  DRAFT_INPUT_JSON_INVALID: "draft input is not valid JSON",
  DRAFT_TEMPLATE_ID_REQUIRED: "draft prepare-template requires a template ID",
  DRAFT_TEMPLATE_ID_INVALID: "template ID is invalid",
  DRAFT_TEMPLATE_SOURCE_REQUIRED: "a template source file is required",
  DRAFT_TEMPLATE_SOURCE_UNREADABLE: "template source file could not be read",
  DRAFT_TEMPLATE_SOURCE_SYMLINK: "template source cannot be a symbolic link",
  DRAFT_TEMPLATE_SOURCE_FORBIDDEN: "template source path is outside the allowed working directory",
  DRAFT_TEMPLATE_SOURCE_INVALID: "template source must be a regular file",
  DRAFT_TEMPLATE_SOURCE_TOO_LARGE: "template source exceeds the 512 KiB limit",
  DRAFT_TEMPLATE_SOURCE_ENCODING_INVALID: "template source must be UTF-8",
  DRAFT_TEMPLATE_FORMAT_INVALID: "template source format must be markdown, text, or html",
  DRAFT_TEMPLATE_FORMAT_REQUIRED: "source format cannot be inferred; provide --format markdown, text, or html",
  DRAFT_TEMPLATE_RENDER_FAILED: "email template could not be rendered",
  DRAFT_OPTION_REQUIRED: "required draft option is missing",
  DRAFT_RECIPIENT_REQUIRED: "at least one To recipient is required",
  DRAFT_ID_INVALID: "Draft ID is invalid",
  DRAFT_REVISION_ID_INVALID: "Draft revision ID is invalid",
  DRAFT_CURSOR_INVALID: "Draft cursor is invalid",
  DRAFT_PAGE_SIZE_INVALID: "Draft page size is invalid",
  DRAFT_STATUS_INVALID: "Draft status is invalid",
  DRAFT_REQUEST_ID_INVALID: "Draft request_id is invalid",
  DRAFT_ACTOR_INVALID: "Draft actor is invalid",
  DRAFT_REVISION_CONFLICT: "Draft revision is stale",
  DRAFT_NOT_FOUND: "Draft is not available",
  DRAFT_REVISION_NOT_FOUND: "Draft revision is not available",
  DRAFT_NOT_EDITABLE: "Draft cannot be edited in its current state",
  DRAFT_NOT_CANCELLABLE: "Draft cannot be cancelled while sending",
  DRAFT_CONFLICT: "Draft was updated by another operation",
  DRAFT_REASON_INVALID: "Draft reason is invalid",
  DRAFT_INPUT_CONFLICT: "Draft input conflicts with the current state",
  DRAFT_RECIPIENTS_INVALID: "Draft recipients are invalid",
  DRAFT_SUBJECT_INVALID: "Draft subject is invalid",
  DRAFT_BODY_INVALID: "Draft html_body is invalid",
  DRAFT_SUBJECT_REQUIRED: "Draft subject is required for a new message",
  DRAFT_MODE_INVALID: "Draft mode is invalid",
  SUBJECT_BREAKS_THREAD: 'A reply or forward must keep the original thread subject (only add "Re:/回复：/转发：" in front); use mode: "new" to start a new conversation',
  REPLY_SUBJECT_REQUIRED: "This machine has no local copy of the reply target, so subject cannot be inherited; read the target first or pass the original subject explicitly",
  DRAFT_REPLY_TARGET_INVALID: "Draft reply target is invalid",
  DRAFT_REPLY_TARGET_REQUIRED: "Draft reply target is required",
  DRAFT_ATTACHMENTS_INVALID: "Draft attachments are invalid",
  DRAFT_ATTACHMENT_ID_INVALID: 'Draft attachment must be "rs_<resource-id>" or "email_attachment:<attachment-id>"; upload local files from the compose screen',
  DRAFT_ATTACHMENT_DUPLICATE: "Draft attachments contain a duplicate resource",
  DRAFT_ATTACHMENT_NOT_FOUND: 'Draft attachment was not found; use "rs_<resource-id>" or "email_attachment:<attachment-id>" (local files must be uploaded from the compose screen)',
  DRAFT_ATTACHMENT_UNAVAILABLE: 'Draft attachment is unavailable; use "rs_<resource-id>" or "email_attachment:<attachment-id>" (local files must be uploaded from the compose screen)',
  // `draft prepare` imports local files, and every refusal it raises comes from
  // the import service. Those codes were absent here, so a caller that named a
  // local path saw every failure collapse into DRAFT_COMMAND_FAILED — no cause,
  // no `details`, nothing to act on. The measured cost was not one wasted call:
  // an agent with nothing actionable brute-forced the cause (copying the file
  // elsewhere, writing random bytes, rewriting config) and spent 24 calls on a
  // single attachment. A refusal the caller cannot interpret is not a safe
  // error message, it is a dead end that invites guessing.
  IMPORT_SCOPE_REQUIRED: "no authorized import root is configured, so no local file can be imported; set attachments.import_roots in config.toml (see `zy-mail configure --help`) and retry with the same request_id",
  ATTACHMENT_IMPORT_INPUT_INVALID: "attachment import input is invalid",
  ATTACHMENT_IMPORT_FILE_NOT_FOUND: "the local file to import does not exist; check the exact path",
  ATTACHMENT_IMPORT_PATH_UNREADABLE: "the local file path could not be resolved",
  ATTACHMENT_IMPORT_SYMLINK_REFUSED: "the local file path is a symbolic link; import the real file instead",
  ATTACHMENT_IMPORT_TOO_LARGE: "the local file exceeds the attachment size limit",
  ATTACHMENT_IMPORT_IN_PROGRESS: "the same attachment import is already running; wait for it instead of retrying",
  ATTACHMENT_IMPORT_DB_REQUIRED: "attachment import needs the local database",
  ATTACHMENT_NAME_CONFLICT: "these exact bytes are already imported under a different filename; reuse the existing resource id instead of importing the same content again",
  DRAFT_TTL_INVALID: "Draft approval lifetime is invalid",
  DRAFT_APPROVAL_REQUIRED: "Draft preview is ready; explicit confirmation is required",
  DRAFT_APPROVAL_PREVIEW_FAILED: "Draft approval preview failed",
  DRAFT_APPROVAL_CONFIRM_FAILED: "Draft approval confirmation failed",
  DRAFT_APPROVAL_TOKEN_INVALID: "Approval token is invalid",
  DRAFT_APPROVAL_EXPIRED: "Approval token has expired",
  DRAFT_APPROVAL_NOT_PENDING: "Draft is not awaiting confirmation",
  DRAFT_APPROVAL_ALREADY_CONFIRMED: "Draft approval has already been confirmed",
  DRAFT_APPROVAL_BINDING_INVALID: "Draft approval binding is invalid",
  DRAFT_CLAIM_NOT_ALLOWED: "Draft is not confirmed for sending",
  DRAFT_STATE_CONFLICT: "Draft state changed; please preview again",
  DRAFT_STORAGE_ERROR: "Draft approval state could not be updated",
  APPROVAL_TOKEN_INVALID: "Approval token is invalid",
  APPROVAL_TOKEN_EXPIRED: "Approval token has expired",
  APPROVAL_CONTENT_MISMATCH: "UI approval does not match the current draft revision",
  APPROVAL_FORCE_REQUIRED: "Explicit force confirmation is required",
  APPROVAL_STORE_INVALID: "Approval store is invalid",
  APPROVAL_STORE_WRITE_FAILED: "Approval store could not be updated",
  APPROVAL_STORE_BUSY: "Approval store is busy",
  APPROVAL_STORE_LOCK_FAILED: "Approval store could not be locked",
  INPUT_INVALID: "Draft approval request is invalid",
  DRAFT_DELIVERY_INPUT_INVALID: "Draft delivery request is invalid",
  DRAFT_DELIVERY_CLAIM_FAILED: "Draft could not be claimed for delivery",
  DRAFT_DELIVERY_CLAIM_INVALID: "Draft delivery claim is invalid",
  DRAFT_DELIVERY_PREPARE_FAILED: "Draft delivery could not be prepared",
  DRAFT_DELIVERY_REPLY_TARGET_INVALID: "Draft reply target is invalid",
  DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE: "Cloud reply target is unavailable (deleted or missing on server)",
  DRAFT_DELIVERY_REPLY_TARGET_CHANGED: "Draft reply target changed; please review and preview again",
  DRAFT_DELIVERY_ATTACHMENT_STAGE_FAILED: "Draft attachments could not be staged",
  DRAFT_DELIVERY_SEND_FAILED: "Draft delivery failed before server acceptance",
  DRAFT_DELIVERY_ATTACHMENTS_UNVERIFIED: "Message accepted but attachment verification is incomplete",
  DRAFT_DELIVERY_VERIFY_IDENTITY_MISSING: "Message accepted but sent identity is incomplete",
  DRAFT_DELIVERY_VERIFY_FAILED: "Message accepted but post-send verification failed",
  DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED:
    "Draft delivery outcome could not be recorded; the draft is left in \"sending\" and must be reconciled, not resent",
  IDEMPOTENCY_CONFLICT: "Draft request was already used with different input",
  IDEMPOTENCY_IN_PROGRESS: "Draft request is already in progress",
  ATTACHMENT_NOT_FOUND: 'Draft attachment was not found; use "rs_<resource-id>" or "email_attachment:<attachment-id>"',
  ATTACHMENT_FILE_UNAVAILABLE: "The source attachment file is unavailable in the local cache",
  ATTACHMENT_FILE_READ_FAILED: "Draft attachment file could not be read",
  ATTACHMENT_RESOURCE_DB_REQUIRED: "Draft attachment operation requires database access",
  ATTACHMENT_OUTSIDE_ROOT: "Draft attachment is outside approved local root",
  ATTACHMENT_MISSING: "Draft attachment extracted file is missing",
  ATTACHMENT_UNAVAILABLE: "Draft attachment resource is unavailable",
  ATTACHMENT_UNVERIFIABLE: "Draft attachment path cannot be verified",
  ATTACHMENT_RANGE_INVALID: "Requested attachment range is invalid",
  ATTACHMENT_NOT_EXTRACTED: "Draft attachment has not been extracted",
  DRAFT_ATTACHMENT_TOO_LARGE: "Draft attachment exceeds the permitted size",
  DRAFT_ATTACHMENT_SNAPSHOT_MISMATCH: "Draft attachment resource no longer matches its immutable revision",
  DRAFT_ATTACHMENT_RESOURCE_LOOKUP_FAILED: "Managed attachment resource lookup failed",
  DRAFT_ATTACHMENT_STAGE_FAILED: "Managed attachment staging failed",
  DRAFT_ATTACHMENT_STAGE_INVALID: "Managed attachment stage is invalid",
  DRAFT_ATTACHMENT_STORAGE_UNAVAILABLE: "Managed attachment storage is unavailable",
  DRAFT_ATTACHMENT_CONTENT_CORRUPTED: "Managed attachment content failed verification",
  DRAFT_ATTACHMENT_STREAM_FAILED: "Managed attachment stream failed",
  DRAFT_ATTACHMENT_INPUT_INVALID: "Draft attachment input is invalid",
  DRAFT_PREPARATION_REQUEST_INVALID: "Draft preparation request is invalid",
  DRAFT_PREPARATION_REQUEST_ID_REQUIRED: "A request_id is required so an interrupted preparation can be retried as a replay",
  DRAFT_PREPARATION_SERVICE_MISSING: "A draft creation service is required",
  DRAFT_PREPARATION_RESOLVER_MISSING: "A recipient resolver is required",
  DRAFT_RECIPIENT_AMBIGUOUS: "A recipient matches more than one person",
  APPROVAL_ALREADY_CONSUMED: "UI approval token has already been consumed",
  APPROVAL_POLICY_CHANGED: "Approval policy or configuration has changed; preview again",
  APPROVAL_REQUEST_ID_INVALID: "UI approval request ID is invalid",
  APPROVAL_REQUEST_NOT_PENDING: "UI approval request is not pending",
  APPROVAL_REQUEST_STATE_INVALID: "UI approval request is in an invalid state",
  APPROVAL_ACTOR_INVALID: "UI approval actor is invalid",
  DRAFT_NOT_PREVIEWABLE: "Draft cannot be previewed in its current state",
  DRAFT_DELIVERY_AUTHORIZATION_UNAVAILABLE: "Draft delivery authorization is unavailable",
  SPAM_BLOCKED: "Blocked: target email or attachment is classified as spam",
  DB_NOT_INITIALIZED: "Local database is not initialized; run zy-mail doctor",
  DB_SCHEMA_NOT_READY: "Local database schema is not ready; run zy-mail migrate --dry-run",
  DB_OPEN_FAILED: "Cannot open the local database for reading",
  DB_READONLY: "Local database is read-only",
  SQLITE_BUSY: "Database is busy; another operation may be in progress",
  SQLITE_LOCKED: "Database table is locked",
  SQLITE_CORRUPT: "Database image is malformed; run zy-mail doctor to verify",
  EACCES: "Permission denied accessing local file or database",
  EPERM: "Operation not permitted by system permissions",
});

class DraftCliError extends Error {
  constructor(code, message, { blocked = false, details } = {}) {
    super(message);
    this.name = "DraftCliError";
    this.code = code;
    this.blocked = blocked;
    if (details) this.details = details;
  }
}

function sideEffects({ localRead = false, localWrite = false, remoteRead = false, remoteWrite = false } = {}) {
  return {
    localRead,
    localWrite,
    remoteRead,
    remoteWrite,
    externalNotification: false,
    destructiveRemote: false,
  };
}

function emit(result, exitCode, { forceAgent = false } = {}) {
  if (AGENT_JSON || forceAgent) {
    writeAgentResult(result, { exitCode });
    return result;
  }
  process.stdout.write(`${JSON.stringify(result.data ?? result, null, 2)}\n`);
  process.exitCode = exitCode;
  return result;
}

function fail(error, effects = {}, { status = "failed", nextAction = null, exitCode = 1 } = {}) {
  const safe = safeError(error);
  if (process.env.ZYMAIL_DEBUG === "1") {
    try {
      const rawMsg = error?.stack || error?.message || String(error);
      const sanitizedDiag = safeErrorMessage(rawMsg);
      process.stderr.write(`[zy-mail draft] ${sanitizedDiag}\n`);
    } catch {
      // Diagnostic stderr reporting must fail open
    }
  }
  return emit(errorAgentResult({
    command: COMMAND,
    error: safe,
    status,
    sideEffects: sideEffects(effects),
    nextAction,
    // `errorAgentResult` projects code/message/retryable only. Without this
    // the redacted cause computed above would be computed and then dropped,
    // which is the same information loss one layer up.
    data: safe.details ? { details: safe.details } : {},
  }), exitCode, { forceAgent: true });
}

function argumentError(code, message) {
  return new DraftCliError(code, message);
}

const DRAFT_REPAIR_HINTS = Object.freeze({
  prepare: "zy-mail draft prepare --input <request.json>",
  "prepare-template": "zy-mail draft prepare-template <template-id> --input <body.md> --to <address>",
  create: "zy-mail draft create --input <request.json>",
  revise: "zy-mail draft revise <dr_id> --input <request.json>",
  show: "zy-mail draft show <dr_id>",
  revision: "zy-mail draft revision <dv_id>",
  events: "zy-mail draft events <dr_id>",
  preview: "zy-mail draft preview <dr_id> --actor <actor>",
  send: "zy-mail draft send <dr_id> --actor <actor> --approval-request <req_id> --request-id <req_id>",
  cancel: "zy-mail draft cancel <dr_id> --actor <actor>",
});

// SAFE_ERROR_MESSAGES intentionally sanitizes error text; restore only a static
// repair path so no internal detail is ever echoed back.
function repairHintFor(error, subcommand) {
  const code = String(error?.code || "");
  if (code === "DRAFT_DELIVERY_ALREADY_ATTEMPTED") {
    const { delivery_id, request_id, draft_id, stage } = error.details;
    return { code: "READ_DELIVERY_STATUS", args: { delivery_id, request_id, draft_id, stage } };
  }
  if (code === "DELIVERY_PREPARED_FENCED" && error.details?.delivery_id) {
    return { code: "READ_DELIVERY_STATUS", args: { delivery_id: error.details.delivery_id } };
  }
  if (code === "APPROVAL_POLICY_CHANGED") {
    return { code: "PREVIEW_CURRENT_RECIPIENT_POLICY", retry_with: DRAFT_REPAIR_HINTS.preview };
  }
  if (["APPROVAL_CONTENT_MISMATCH", "APPROVAL_REQUEST_SUPERSEDED"].includes(code)) {
    return { code: "READ_CURRENT_REVISION_FIRST" };
  }
  if (code === "DRAFT_COMMAND_INVALID") {
    return { code: "CHOOSE_DRAFT_SUBCOMMAND", retry_with: "zy-mail draft list" };
  }
  if (code === "DRAFT_ARGUMENT_INVALID") {
    return {
      code: "MISSING_ARGUMENT",
      retry_with: DRAFT_REPAIR_HINTS[subcommand] || "zy-mail help draft",
    };
  }
  // The agent dispatcher runs pipeline scripts from the package root, so a
  // relative --input path can miss even though the file exists in the caller's
  // directory. Point at the absolute form rather than leaving the caller to
  // guess (see ISS-048 C4).
  if (code === "DRAFT_INPUT_UNREADABLE") {
    return {
      code: "USE_ABSOLUTE_INPUT_PATH",
      retry_with: "zy-mail draft <create|revise> --input <absolute request.json path>",
    };
  }
  if (code === "DRAFT_REVISION_ID_INVALID") {
    return {
      code: "READ_CURRENT_REVISION_FIRST",
      retry_with: "zy-mail draft show <dr_id>",
    };
  }
  if (code === "DRAFT_DELIVERY_INPUT_INVALID") {
    return {
      code: "PROVIDE_UI_APPROVAL_AND_DELIVERY_ID",
      retry_with: "zy-mail draft send <dr_id> --actor <actor> --approval-request <req_id> --request-id <req_id>",
    };
  }
  // The caller cannot see the target's subject from the refusal alone, so point
  // at the read that supplies it instead of leaving them to guess (ISS-048 C17).
  if (code === "SUBJECT_BREAKS_THREAD") {
    return {
      code: "KEEP_ORIGINAL_SUBJECT",
      retry_with: "zy-mail query show <mail_id> --agent-json",
    };
  }
  // Omitting subject is the safe path, so a refusal to inherit one has to say
  // which read supplies it instead of looking like a missing-argument error.
  if (code === "REPLY_SUBJECT_REQUIRED") {
    return {
      code: "READ_TARGET_SUBJECT_FIRST",
      retry_with: "zy-mail query show <mail_id> --agent-json",
    };
  }
  // Every other cause is guesswork for the caller: the only way to find out
  // that the machine has no authorized import root is to be told, and the fix
  // is configuration rather than another attempt at the same request.
  if (code === "IMPORT_SCOPE_REQUIRED") {
    return {
      code: "CONFIGURE_IMPORT_ROOTS",
      retry_with: "zy-mail configure --help",
    };
  }
  // A missing or unusable file is a fact about the path, not about the request,
  // so retrying the same request_id can only fail the same way.
  if (code.startsWith("ATTACHMENT_IMPORT_") && code !== "ATTACHMENT_IMPORT_IN_PROGRESS") {
    return {
      code: "CHECK_ATTACHMENT_PATH",
      retry_with: "ls -l <absolute path> && zy-mail draft prepare --input <request.json>",
    };
  }
  // Content-addressed dedup refuses identical bytes under a new name. No
  // amount of retrying finds this out: the path is fine, the bytes are fine,
  // and the request is unchanged. Only the name differs, so the repair is to
  // reuse the resource that already holds those bytes.
  if (code === "ATTACHMENT_NAME_CONFLICT") {
    return {
      code: "REUSE_EXISTING_ATTACHMENT",
      retry_with: "zy-mail draft prepare --input <request.json>  # same bytes: keep the original filename",
    };
  }
  if (code === "ATTACHMENT_NOT_FOUND" || code === "DRAFT_ATTACHMENT_NOT_FOUND") {
    return {
      code: "CHECK_ATTACHMENT_ID",
      retry_with: "zy-mail query show <mail_id> --agent-json",
    };
  }
  if (code === "ATTACHMENT_FILE_UNAVAILABLE" || code === "DRAFT_ATTACHMENT_UNAVAILABLE") {
    return {
      code: "VERIFY_ATTACHMENT_DOWNLOADED",
      retry_with: "zy-mail query show <source_mail_id> --include-attachments --agent-json",
      instruction: "Check the original attachment metadata. If the file is still missing, wait for authorized recovery or ask the user for an authorized local copy.",
    };
  }
  if (code === "DRAFT_PREPARATION_REQUEST_ID_REQUIRED") {
    return {
      code: "PROVIDE_REQUEST_ID",
      retry_with: "zy-mail draft prepare --input <request.json>",
    };
  }
  if (code === "DRAFT_OPTION_REQUIRED" || code === "DRAFT_RECIPIENT_REQUIRED") {
    return {
      code: "PROVIDE_REQUIRED_OPTION",
      retry_with: DRAFT_REPAIR_HINTS[subcommand] || "zy-mail help draft",
    };
  }
  if (code === "DRAFT_SUBJECT_REQUIRED") {
    return {
      code: "PROVIDE_SUBJECT",
      retry_with: "zy-mail draft prepare-template <template-id> --input <body.md> --to <address> --subject <text>",
    };
  }
  if (code === "DRAFT_TEMPLATE_FORMAT_REQUIRED" || code === "DRAFT_TEMPLATE_FORMAT_INVALID") {
    return {
      code: "PROVIDE_SOURCE_FORMAT",
      retry_with: "zy-mail draft prepare-template <template-id> --input <file> --format markdown --to <address>",
    };
  }
  if (code === "DRAFT_TEMPLATE_ID_REQUIRED" || code === "DRAFT_TEMPLATE_ID_INVALID") {
    return {
      code: "CHOOSE_TEMPLATE",
      retry_with: "zy-mail template list --agent-json",
    };
  }
  if (code.startsWith("DRAFT_TEMPLATE_SOURCE_")) {
    return {
      code: "CHECK_TEMPLATE_SOURCE_FILE",
      retry_with: "zy-mail draft prepare-template <template-id> --input <absolute source path> --to <address>",
    };
  }
  if (code === "DRAFT_TEMPLATE_RENDER_FAILED") {
    return {
      code: "CHECK_TEMPLATE",
      retry_with: "zy-mail template list --agent-json",
    };
  }
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
    return {
      code: "WAIT_FOR_LOCK",
      retry_with: DRAFT_REPAIR_HINTS[subcommand] || "zy-mail draft list",
    };
  }
  if (code === "EACCES" || code === "EPERM") {
    return {
      code: "CHECK_FILE_PERMISSIONS",
      retry_with: "zy-mail doctor",
    };
  }
  // A policy refusal is a fact about this machine's configuration, not about
  // the draft. The wrapper code alone (`..._PREVIEW_FAILED`) reads like a bug,
  // and the cause sits in details, so without this the caller retries a request
  // that cannot succeed until a human installs or refreshes the package.
  const causeCode = String(error?.details?.cause_code || "");
  if (["POLICY_UNAVAILABLE", "POLICY_INVALID", "POLICY_EXPIRED"].includes(causeCode)) {
    return {
      code: "CHECK_RECIPIENT_POLICY",
      retry_with: "zy-mail policy status --agent-json",
    };
  }
  if (code === "DRAFT_INPUT_INVALID" && Array.isArray(error?.details?.fields)) {
    return {
      code: "REMOVE_UNEXPECTED_FIELDS",
      retry_with: DRAFT_REPAIR_HINTS[subcommand] || "zy-mail help draft",
    };
  }
  return null;
}

function requireValue(values, index, option) {
  const value = values[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw argumentError("DRAFT_ARGUMENT_INVALID", `${option} requires a value`);
  }
  return value;
}

function parseOptions(values, allowedOptions, booleanOptions = new Set()) {
  const options = {};
  const positional = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value.startsWith("--actor=") && allowedOptions.has("--actor")) {
      if (Object.hasOwn(options, "--actor")) throw argumentError("DRAFT_ARGUMENT_INVALID", "duplicate draft option");
      options["--actor"] = value.slice("--actor=".length);
      continue;
    }
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    if (!allowedOptions.has(value) && !booleanOptions.has(value)) {
      throw argumentError("DRAFT_ARGUMENT_INVALID", "unknown draft option");
    }
    if (Object.hasOwn(options, value)) throw argumentError("DRAFT_ARGUMENT_INVALID", "duplicate draft option");
    if (booleanOptions.has(value)) {
      options[value] = true;
      continue;
    }
    options[value] = requireValue(values, index, value);
    index += 1;
  }
  return { options, positional };
}

function splitListOption(value) {
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePrepareTemplateInvocation(rest) {
  const lists = { to: [], cc: [], bcc: [], attachments: [] };
  const options = {};
  const positional = [];
  const repeatable = new Map([
    ["--to", "to"],
    ["--cc", "cc"],
    ["--bcc", "bcc"],
    ["--attach", "attachments"],
  ]);
  const scalar = new Set([
    "--template", "--input", "--subject", "--actor", "--format", "--mode",
    "--reply-to", "--request-id",
  ]);
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag.startsWith("--")) {
      positional.push(flag);
      continue;
    }
    if (flag === "--preview") {
      if (Object.hasOwn(options, flag)) throw argumentError("DRAFT_ARGUMENT_INVALID", "duplicate draft option");
      options[flag] = true;
      continue;
    }
    if (repeatable.has(flag)) {
      const values = splitListOption(requireValue(rest, index, flag));
      if (values.length === 0) throw argumentError("DRAFT_ARGUMENT_INVALID", `${flag} requires a value`);
      lists[repeatable.get(flag)].push(...values);
      index += 1;
      continue;
    }
    if (!scalar.has(flag)) throw argumentError("DRAFT_ARGUMENT_INVALID", "unknown draft prepare-template option");
    if (Object.hasOwn(options, flag)) throw argumentError("DRAFT_ARGUMENT_INVALID", "duplicate draft option");
    options[flag] = requireValue(rest, index, flag);
    index += 1;
  }

  if (positional.length > 1) throw argumentError("DRAFT_ARGUMENT_INVALID", "draft prepare-template accepts one template ID");
  if (positional.length === 1 && options["--template"] !== undefined) {
    throw argumentError("DRAFT_ARGUMENT_INVALID", "provide the template ID once");
  }
  const templateId = positional[0] ?? options["--template"];
  if (!templateId) throw new DraftCliError("DRAFT_TEMPLATE_ID_REQUIRED", "draft prepare-template requires a template ID");
  if (!TEMPLATE_ID.test(templateId)) throw new DraftCliError("DRAFT_TEMPLATE_ID_INVALID", "template ID is invalid");
  if (!options["--input"]) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_REQUIRED", "a template source file is required");
  }
  if (lists.to.length === 0) throw new DraftCliError("DRAFT_RECIPIENT_REQUIRED", "at least one To recipient is required");
  const format = options["--format"] === undefined ? null : options["--format"].trim().toLowerCase();
  if (format !== null && !SOURCE_FORMATS.has(format)) {
    throw new DraftCliError("DRAFT_TEMPLATE_FORMAT_INVALID", "template source format must be markdown, text, or html");
  }
  const mode = options["--mode"] ?? "new";
  if (!["new", "reply", "threaded-forward"].includes(mode)) {
    throw new DraftCliError("DRAFT_MODE_INVALID", "Draft mode is invalid");
  }
  if (options["--request-id"] !== undefined && !isIdempotencyKey(options["--request-id"])) {
    throw new DraftCliError("DRAFT_REQUEST_ID_INVALID", "request-id must be a req_ idempotency key");
  }
  return {
    subcommand: "prepare-template",
    templateId,
    inputPath: requireInputPath(options["--input"]),
    to: lists.to,
    cc: lists.cc,
    bcc: lists.bcc,
    attachments: lists.attachments,
    subject: options["--subject"] ?? null,
    actor: options["--actor"] ?? null,
    format,
    mode,
    replyTo: options["--reply-to"] ?? null,
    requestId: options["--request-id"] ?? null,
    preview: options["--preview"] === true,
  };
}

function parseLimit(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw argumentError("DRAFT_ARGUMENT_INVALID", "draft limit is invalid");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw argumentError("DRAFT_ARGUMENT_INVALID", "draft limit is invalid");
  }
  return limit;
}

function requireDraftId(value) {
  if (!isPublicId(value, "dr")) throw argumentError("DRAFT_ID_INVALID", "Draft ID is invalid");
  return value;
}

function requireRevisionId(value) {
  if (!isPublicId(value, "dv")) throw argumentError("DRAFT_REVISION_ID_INVALID", "Draft revision ID is invalid");
  return value;
}

function requireEventId(value) {
  if (!isPublicId(value, "de")) throw argumentError("DRAFT_CURSOR_INVALID", "Draft event cursor is invalid");
  return value;
}

function requireStatus(value) {
  if (!STATUSES.has(value)) throw argumentError("DRAFT_STATUS_INVALID", "Draft status is invalid");
  return value;
}

function requireInputPath(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw argumentError("DRAFT_INPUT_REQUIRED", "draft input file is required");
  }
  return value;
}

function requireActor(value) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 128) {
    throw argumentError("DRAFT_ACTOR_INVALID", "Draft actor is invalid");
  }
  return value.trim();
}

function requireReason(value) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
    throw argumentError("DRAFT_REASON_INVALID", "Draft reason is invalid");
  }
  return value.trim();
}

function parseInvocation() {
  const subcommand = args[0] || "list";
  if (!COMMANDS.has(subcommand)) {
    throw argumentError("DRAFT_COMMAND_INVALID", "use list, show, revision, events, prepare, prepare-template, create, revise, preview, send, or cancel");
  }
  const rest = args.slice(1);

  if (subcommand === "prepare-template") return parsePrepareTemplateInvocation(rest);

  if (subcommand === "list") {
    const { options, positional } = parseOptions(rest, new Set(["--status", "--limit", "--after"]));
    if (positional.length > 0) throw argumentError("DRAFT_ARGUMENT_INVALID", "draft list does not accept positional arguments");
    return {
      subcommand,
      status: options["--status"] === undefined ? null : requireStatus(options["--status"]),
      limit: options["--limit"] === undefined ? DEFAULT_LIMIT : parseLimit(options["--limit"]),
      after: options["--after"] === undefined ? null : requireDraftId(options["--after"]),
    };
  }

  if (subcommand === "show" || subcommand === "revision") {
    const { options, positional } = parseOptions(rest, new Set());
    if (Object.keys(options).length > 0 || positional.length !== 1) {
      throw argumentError("DRAFT_ARGUMENT_INVALID", `draft ${subcommand} expects one public ID`);
    }
    return {
      subcommand,
      ...(subcommand === "show"
        ? { draftId: requireDraftId(positional[0]) }
        : { revisionId: requireRevisionId(positional[0]) }),
    };
  }

  if (subcommand === "events") {
    const { options, positional } = parseOptions(rest, new Set(["--limit", "--after"]));
    if (positional.length !== 1) throw argumentError("DRAFT_ARGUMENT_INVALID", "draft events expects one draft ID");
    return {
      subcommand,
      draftId: requireDraftId(positional[0]),
      limit: options["--limit"] === undefined ? DEFAULT_LIMIT : parseLimit(options["--limit"]),
      after: options["--after"] === undefined ? null : requireEventId(options["--after"]),
    };
  }

  if (subcommand === "preview" || subcommand === "send") {
    const isSend = subcommand === "send";
    const valueOptions = isSend
      ? new Set(["--actor", "--approval-token", "--approval-handle", "--input", "--approval-request", "--request-id"])
      : new Set(["--actor", "--request-id"]);
    const booleanOptions = isSend ? new Set(["--force", "--confirm"]) : new Set();
    const { options, positional } = parseOptions(rest, valueOptions, booleanOptions);
    if (isSend && ["--input", "--confirm", "--approval-token", "--approval-handle", "--force"].some(key => Object.hasOwn(options, key))) {
      throw new DraftCliError("UI_APPROVAL_REQUIRED", "UI approval is required", { blocked: true });
    }

    if (positional.length !== 1) {
      throw argumentError("DRAFT_ARGUMENT_INVALID", `draft ${subcommand} expects one draft ID`);
    }
    if (!Object.hasOwn(options, "--actor")) {
      throw argumentError("DRAFT_ARGUMENT_INVALID", `${subcommand} requires --actor`);
    }
    const result = {
      subcommand,
      draftId: requireDraftId(positional[0]),
      actor: requireActor(options["--actor"]),
    };
    if (options["--request-id"] !== undefined && !isIdempotencyKey(options["--request-id"])) {
      throw argumentError("DRAFT_REQUEST_ID_INVALID", "request-id must be a req_ idempotency key");
    }
    result.requestId = options["--request-id"] ?? newPublicId("req");
    if (subcommand === "send") {
      if (!isIdempotencyKey(options["--approval-request"]) || options["--request-id"] === undefined) {
        throw argumentError("DRAFT_ARGUMENT_INVALID", "send requires --approval-request and a stable --request-id");
      }
      result.approvalRequest = options["--approval-request"];
    }
    return result;
  }

  if (subcommand === "cancel") {
    const { options, positional } = parseOptions(rest, new Set(["--actor", "--reason"]));
    if (positional.length !== 1) throw argumentError("DRAFT_ARGUMENT_INVALID", "draft cancel expects one draft ID");
    if (!Object.hasOwn(options, "--actor")) throw argumentError("DRAFT_ARGUMENT_INVALID", "cancel requires --actor");
    const result = {
      subcommand,
      draftId: requireDraftId(positional[0]),
      actor: requireActor(options["--actor"]),
    };
    if (options["--reason"] !== undefined) result.reason = requireReason(options["--reason"]);
    return result;
  }

  const { options, positional } = parseOptions(rest, new Set(["--input"]));
  const needsDraftId = subcommand === "revise";
  if (positional.length !== (needsDraftId ? 1 : 0)) {
    throw argumentError("DRAFT_ARGUMENT_INVALID", `draft ${subcommand} has invalid positional arguments`);
  }
  if (!Object.hasOwn(options, "--input")) throw argumentError("DRAFT_INPUT_REQUIRED", "--input is required");
  const result = { subcommand, inputPath: requireInputPath(options["--input"]) };
  if (needsDraftId) result.draftId = requireDraftId(positional[0]);
  return result;
}

function parseInputFile(inputPath) {
  let stat;
  try {
    stat = lstatSync(inputPath);
  } catch {
    throw new DraftCliError("DRAFT_INPUT_UNREADABLE", "draft input file could not be read");
  }
  if (stat.isSymbolicLink()) throw new DraftCliError("DRAFT_INPUT_SYMLINK", "draft input cannot be a symbolic link");
  if (!stat.isFile()) throw new DraftCliError("DRAFT_INPUT_INVALID", "draft input must be a regular file");
  if (stat.size > MAX_INPUT_BYTES) throw new DraftCliError("DRAFT_INPUT_TOO_LARGE", "draft input exceeds the size limit");

  let bytes;
  try {
    bytes = readFileSync(inputPath);
  } catch {
    throw new DraftCliError("DRAFT_INPUT_UNREADABLE", "draft input file could not be read");
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw new DraftCliError("DRAFT_INPUT_TOO_LARGE", "draft input exceeds the size limit");

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DraftCliError("DRAFT_INPUT_UTF8_INVALID", "draft input must be UTF-8 JSON");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new DraftCliError("DRAFT_INPUT_JSON_INVALID", "draft input is not valid JSON");
  }
}

function resolveCanonicalPath(rawPath) {
  const abs = resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      trailing.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...trailing);
      } catch {
        // Walk up to nearest existing ancestor.
      }
    }
  }
}

function isWithinOrEqual(candidate, rootDir) {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isStrictlyInside(candidate, rootDir) {
  const rel = relative(rootDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function hasSymlinkSegmentInsideCwd(realCwd, absTarget) {
  let cursor = absTarget;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return true;
    try {
      if (lstatSync(cursor).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    cursor = parent;
    try {
      if (realpathSync(cursor) === realCwd) return false;
    } catch {
      return true;
    }
  }
}

function assertAgentTemplateSourcePathAllowed(inputPath) {
  if (!isAgentHandoffCaller() || !inputPath || inputPath === "-") return;

  let realCwd;
  try {
    realCwd = realpathSync(process.cwd());
  } catch {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_FORBIDDEN", "template source path could not be verified against working directory");
  }
  const zymailHomeCanonical = resolveCanonicalPath(paths.home);
  const absTarget = resolve(inputPath);

  let stat;
  try {
    stat = lstatSync(absTarget);
  } catch {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_UNREADABLE", "template source file could not be read");
  }
  if (stat.isSymbolicLink()) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_SYMLINK", "template source cannot be a symbolic link");
  }

  let realTarget;
  try {
    realTarget = realpathSync(absTarget);
  } catch {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_UNREADABLE", "template source file could not be read");
  }

  if (!isStrictlyInside(realTarget, realCwd)) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_FORBIDDEN", "template source path must stay strictly inside the working directory");
  }
  if (isWithinOrEqual(realTarget, zymailHomeCanonical)) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_FORBIDDEN", "template source path inside ZYMAIL_HOME is forbidden");
  }
  if (hasSymlinkSegmentInsideCwd(realCwd, absTarget)) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_FORBIDDEN", "template source path must stay inside the working directory without symlinks");
  }
}

function readTemplateSource(inputPath) {
  let bytes;
  let inferredFormat = null;
  if (inputPath === "-") {
    try {
      bytes = readStdinBytesSync(MAX_TEMPLATE_SOURCE_BYTES);
    } catch (error) {
      if (error instanceof StdinInputTooLargeError) {
        throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_TOO_LARGE", "template source exceeds the 512 KiB limit");
      }
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_UNREADABLE", "template source file could not be read");
    }
  } else {
    assertAgentTemplateSourcePathAllowed(inputPath);
    let stat;
    try {
      stat = lstatSync(inputPath);
    } catch {
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_UNREADABLE", "template source file could not be read");
    }
    if (stat.isSymbolicLink()) {
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_SYMLINK", "template source cannot be a symbolic link");
    }
    if (!stat.isFile()) {
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_INVALID", "template source must be a regular file");
    }
    if (stat.size > MAX_TEMPLATE_SOURCE_BYTES) {
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_TOO_LARGE", "template source exceeds the 512 KiB limit");
    }
    try {
      bytes = readFileSync(inputPath);
    } catch {
      throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_UNREADABLE", "template source file could not be read");
    }
    inferredFormat = detectEmailSourceFormat(inputPath);
  }
  if (bytes.byteLength > MAX_TEMPLATE_SOURCE_BYTES) {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_TOO_LARGE", "template source exceeds the 512 KiB limit");
  }
  try {
    return {
      source: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      inferredFormat,
    };
  } catch {
    throw new DraftCliError("DRAFT_TEMPLATE_SOURCE_ENCODING_INVALID", "template source must be UTF-8");
  }
}

function stableTemplateRequestId(value) {
  const digest = createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return `req_${digest.slice(0, 40)}`;
}

function buildTemplateRequest(invocation, identity, rendered) {
  const actor = invocation.actor || identity.email;
  if (!actor) throw new DraftCliError("DRAFT_ACTOR_INVALID", "Draft actor is invalid");
  const request = {
    actor,
    to: invocation.to,
    cc: invocation.cc,
    bcc: invocation.bcc,
    ...(invocation.subject === null ? {} : { subject: invocation.subject }),
    html_body: rendered.html,
    mode: invocation.mode,
    ...(invocation.replyTo === null ? {} : { reply_to_api_mid: invocation.replyTo }),
    attachments: invocation.attachments,
  };
  if (!canInheritDraftSubject(invocation.mode) && !request.subject?.trim()) {
    throw new DraftCliError("DRAFT_SUBJECT_REQUIRED", "Draft subject is required for a new message");
  }
  request.request_id = invocation.requestId || stableTemplateRequestId({
    template_id: invocation.templateId,
    actor: request.actor,
    to: request.to,
    cc: request.cc,
    bcc: request.bcc,
    subject: request.subject ?? null,
    html_body: request.html_body,
    mode: request.mode,
    reply_to_api_mid: request.reply_to_api_mid ?? null,
    attachments: request.attachments,
  });
  return prevalidateRequest("create", request);
}

function requireInputObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new DraftCliError("DRAFT_INPUT_INVALID", "draft input must be a JSON object");
  }
  return input;
}

function prevalidateRequest(subcommand, rawInput) {
  const input = requireInputObject(rawInput);
  // An idempotency key, not one of this product's minted public ids. The
  // service has always accepted `req_` plus 8 to 128 characters and says so
  // in its own refusal; this pre-check demanded a 26-character base32 suffix
  // instead, so the two accepted nearly disjoint sets and a caller who
  // followed the documented shape — a UUID, say — was rejected here with a
  // message that named neither pattern.
  if (!isIdempotencyKey(input.request_id, "req")) {
    throw new DraftCliError(
      "DRAFT_REQUEST_ID_INVALID",
      `Draft request_id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores. Any such value works; a UUID is fine.`,
    );
  }
  if (typeof input.actor !== "string" || input.actor.trim() === "") {
    throw new DraftCliError("DRAFT_ACTOR_INVALID", "Draft actor is invalid");
  }
  if (subcommand === "revise" && !isPublicId(input.expected_revision_id, "dv")) {
    throw new DraftCliError("DRAFT_REVISION_ID_INVALID", "Draft expected_revision_id is invalid");
  }
  return input;
}

function previewDraftAction(draftId, actor) {
  const action = { code: "PREVIEW_DRAFT", args: { draft_id: draftId, actor } };
  // A shell command is retained for simple actors for older clients. All
  // callers can pass the original actor as one argument from the structured data.
  if (typeof actor === "string" && /^[A-Za-z0-9_@:][A-Za-z0-9_@:. -]*$/u.test(actor)) {
    const shellActor = actor.includes(" ") ? `"${actor}"` : actor;
    action.command = `zy-mail draft preview ${draftId} --actor ${shellActor} --agent-json`;
  }
  return action;
}

function resultFor(subcommand, data, { write = false } = {}) {
  // The read receipts come from the shared module. The write receipts stay
  // here: they are the ones with approval and delivery
  // semantics attached, and nothing outside this script performs them.
  if (DRAFT_READ_SUBCOMMANDS.has(subcommand)) {
    return draftReadResultFor(subcommand, data);
  }
  const descriptors = {
    prepare: ["DRAFT_PREPARED", "Draft prepared"],
    "prepare-template": ["DRAFT_TEMPLATE_PREPARED", "Templated draft prepared"],
    create: ["DRAFT_CREATED", "Draft created"],
    revise: ["DRAFT_REVISED", "Draft revision created"],
    cancel: ["DRAFT_CANCELLED", "Draft cancelled"],
  };
  const [code, message] = descriptors[subcommand];
  const nextAction = subcommand === "prepare-template" && data?.draft?.draft_id
    ? previewDraftAction(data.draft.draft_id, data.draft.current_revision.created_by)
    : null;
  return createAgentResult({
    command: COMMAND,
    code,
    message,
    data,
    sideEffects: sideEffects({ localRead: true, localWrite: write }),
    nextAction,
    retryable: false,
  });
}

function previewResult(data, warnings = [], localWrite = data?.replayed !== true) {
  const safeData = { ...(data ?? {}) };
  delete safeData.approval_token;
  const deepLink = draftApprovalDeepLink(safeData.draft_id);
  if (deepLink) safeData.deep_link = deepLink;
  return createAgentResult({
    command: COMMAND,
    status: safeData.blocking_delivery && safeData.status !== "consumed" ? "blocked" : "needs_user_action",
    ...draftApprovalHandoff(safeData),
    data: safeData,
    warnings,
    sideEffects: sideEffects({ localRead: true, localWrite }),
    retryable: false,
  });
}

function createResult(data, actor, code = "DRAFT_CREATED", message = "Draft created") {
  return createAgentResult({
    command: COMMAND,
    code,
    message,
    data,
    sideEffects: sideEffects({ localRead: true, localWrite: true }),
    nextAction: previewDraftAction(data.draft_id, data.current_revision?.created_by ?? actor),
    retryable: false,
  });
}

const REPLY_TARGET_FALLBACK_RETRY_HINT =
  '云端原邮件已删除或无法定位，已自动生成新邮件修订（mode: "new"），请重新预览并在 UI 确认后发送';

function deliveryResult(data, actor = null) {
  const attempt = data?.delivery ?? data;
  const stage = attempt?.stage;
  const outcome = isDeliveryStage(stage) ? deliveryStageOutcome(stage) : null;
  const status = outcome?.status ?? (data?.status === "sent_unverified"
    ? "sent_unverified" : ["sent", "ready"].includes(data?.status) ? "ready" : "failed");
  const recoverable = status === "failed" && data?.recoverable === true;
  const fallbackApplied = status === "failed" && data?.fallback?.applied === true;
  const fallbackNeedsPreview = fallbackApplied
    && data?.fallback?.approval_status === "reconfirmation_required"
    && typeof data?.draft_id === "string";
  const locator = attempt?.delivery_id ? { delivery_id: attempt.delivery_id }
    : attempt?.request_id ? { request_id: attempt.request_id } : { draft_id: data?.draft_id };
  return createAgentResult({
    command: COMMAND,
    status,
    code: status === "ready"
      ? "DRAFT_SENT_VERIFIED"
      : status === "sent_unverified" ? "SENT_UNVERIFIED" : status === "blocked" ? outcome.code : "DRAFT_SEND_FAILED",
    message: status === "ready"
      ? "Draft sent and verified"
      : status === "sent_unverified"
        ? "Server accepted the draft but post-send verification is incomplete"
        : status === "blocked"
          ? "Inspect the original delivery record before taking another action"
          : fallbackApplied
            ? (data?.retry_hint || REPLY_TARGET_FALLBACK_RETRY_HINT)
            : (data?.retry_hint || "Draft delivery failed"),
    data: outcome ? { ...data, stage, server_accepted: outcome.server_accepted } : data,
    warnings: deliveryWarnings(data),
    sideEffects: sideEffects({ localRead: true, localWrite: !data?.replayed, remoteRead: !data?.replayed,
      remoteWrite: !data?.replayed && (outcome?.side_effects.remote_write ?? true) }),
    nextAction: status === "sent_unverified"
      ? { code: "READ_ONLY_VERIFY_SENT_MID", args: locator }
      : status === "blocked" || recoverable
        ? { code: "READ_DELIVERY_STATUS", args: locator }
        : fallbackNeedsPreview
          ? {
            ...(actor ? previewDraftAction(data.draft_id, actor) : { code: "PREVIEW_DRAFT", args: { draft_id: data.draft_id } }),
            fallback_revision_id: data.fallback.revision_id,
          }
          : null,
    retryable: recoverable,
  });
}

function safeError(error) {
  const rawCode = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)
    ? error.code
    : "";
  const code = Object.hasOwn(SAFE_ERROR_MESSAGES, rawCode) ? rawCode : "DRAFT_COMMAND_FAILED";
  let message = SAFE_ERROR_MESSAGES[code] || "Draft command failed";
  if (code === "DRAFT_INPUT_INVALID" && Array.isArray(error?.details?.fields) && error.details.fields.length > 0) {
    message = `Draft input contains unknown fields: ${error.details.fields.join(", ")}`;
  }
  const safe = Object.assign(new Error(message), {
    code,
    retryable: error?.retryable === true || code === "IDEMPOTENCY_IN_PROGRESS",
  });
  // The static table exists so no raw storage or path text reaches an agent,
  // and that stays true. Structured, safe details (such as cause codes, unknown
  // field names, or missing attachment IDs) are carried over, and in the fallback
  // DRAFT_COMMAND_FAILED case, safe diagnostics are synthesized so an agent or
  // caller can distinguish permission, database, or validation failures.
  const details = errorDetails(error, { fallback: code === "DRAFT_COMMAND_FAILED", rawCode });
  if (details) safe.details = details;
  return safe;
}

const PUBLIC_ERROR_DETAIL_KEYS = Object.freeze([
  "delivery_id",
  "request_id",
  "draft_id",
  "stage",
  "cause_code",
  "cause_message",
  "cause_name",
  "fields",
  "field",
  "reason",
  "attachment_id",
  "resource_id",
  "max_bytes",
  "existing_filename",
  "authorized_root_count",
  "status",
  "target_status",
  "current_revision_id",
  "current_version",
]);

function errorDetails(error, { fallback = false, rawCode = "" } = {}) {
  const result = {};
  if (error?.details && typeof error.details === "object") {
    for (const key of PUBLIC_ERROR_DETAIL_KEYS) {
      const value = error.details[key];
      if (typeof value === "string" && value !== "") {
        result[key] = value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        result[key] = value;
      } else if (Array.isArray(value)) {
        result[key] = value.map((item) => (typeof item === "string" ? item : String(item)));
      }
    }
  }
  if (fallback) {
    if (!result.cause_code) {
      result.cause_code = rawCode
        || (typeof error?.code === "string" && error.code ? error.code : "")
        || (error?.name && error.name !== "Error" ? error.name : "UNKNOWN_ERROR");
    }
    if (!result.cause_message) {
      result.cause_message = safeErrorMessage(error?.message || error || "Unknown error");
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function invocationWrites(subcommand) {
  return ["prepare", "prepare-template", "create", "revise", "preview", "send", "cancel"].includes(subcommand);
}

function recordDraftArtifactIfPersisted(db, draftId) {
  recordAgentRunArtifact(db, { kind: "draft", ids: draftId ? [draftId] : [] });
}

async function run() {
  let invocation;
  try {
    invocation = parseInvocation();
  } catch (error) {
    if (error?.blocked) {
      return fail(
        error,
        { localRead: false, localWrite: false },
        {
          status: "blocked",
          exitCode: 2,
          nextAction: {
            code: "PREVIEW_DRAFT_AND_WAIT_FOR_CONFIRMATION",
            command: "zy-mail draft create --input <request.json> && zy-mail draft preview <dr_id> --actor <actor>",
          },
        },
      );
    }
    return fail(error, { localRead: false, localWrite: false }, { nextAction: repairHintFor(error, args[0]) });
  }

  let input = null;
  if (invocation.inputPath && ["prepare", "create", "revise"].includes(invocation.subcommand)) {
    try {
      input = prevalidateRequest(invocation.subcommand, parseInputFile(invocation.inputPath));
    } catch (error) {
      return fail(error, { localRead: true, localWrite: false });
    }
  }

  let templateArtifact = null;
  if (invocation.subcommand === "prepare-template") {
    try {
      const sourceInput = readTemplateSource(invocation.inputPath);
      const format = invocation.format || sourceInput.inferredFormat;
      if (!format) {
        throw new DraftCliError(
          "DRAFT_TEMPLATE_FORMAT_REQUIRED",
          "source format cannot be inferred; provide --format markdown, text, or html",
        );
      }
      const profile = emailTemplateStore.load(invocation.templateId);
      let rendered;
      try {
        rendered = renderEmailTemplate({ profile, source: sourceInput.source, format });
      } catch (error) {
        throw new DraftCliError("DRAFT_TEMPLATE_RENDER_FAILED", "email template could not be rendered", {
          details: {
            cause_code: String(error?.code || "EMAIL_TEMPLATE_RENDER_FAILED"),
            cause_message: String(error?.message || "template rendering failed").replace(/^[A-Z_]+:\s*/, ""),
          },
        });
      }
      input = buildTemplateRequest(invocation, readConfiguredIdentity(), rendered);
      templateArtifact = {
        id: invocation.templateId,
        format,
        source_bytes: Buffer.byteLength(sourceInput.source, "utf8"),
        html_bytes: Buffer.byteLength(rendered.html, "utf8"),
        warnings: rendered.validation.warnings,
        capabilities: rendered.capabilities,
      };
    } catch (error) {
      return fail(error, { localRead: true, localWrite: false }, { nextAction: repairHintFor(error, invocation.subcommand) });
    }
  }

  let databaseStarted = false;
  let preparationReplayed = false;
  let db;
  const readOnly = DRAFT_READ_SUBCOMMANDS.has(invocation.subcommand);
  try {
    databaseStarted = true;
    db = readOnly ? openReadOnlyDb() : getDb();
    if (!readOnly) initSchema(db);
    const service = createMailDraftService({ db });
    let data;
    let write = invocationWrites(invocation.subcommand);
    if (invocation.subcommand === "list") {
      data = draftListPage(service, { status: invocation.status, limit: invocation.limit, after: invocation.after });
    } else if (invocation.subcommand === "show") {
      data = service.getDraft(invocation.draftId);
      write = false;
    } else if (invocation.subcommand === "revision") {
      data = service.getRevision(invocation.revisionId);
      write = false;
    } else if (invocation.subcommand === "events") {
      data = draftEventPage(service, invocation.draftId, { limit: invocation.limit, after: invocation.after });
      write = false;
    } else if (invocation.subcommand === "create") {
      data = await service.createDraft(input);
      recordDraftArtifactIfPersisted(db, data?.draft_id);
      return emit(createResult(data, input.actor), 0);
    } else if (invocation.subcommand === "prepare") {
      // Validation, local-file import and creation as one keyed operation, so
      // an interrupted attempt replays on the same request_id instead of
      // importing the same file twice under two names. It resolves names
      // through the shared resolver, refuses an ambiguous one before any
      // durable work, and neither approves nor sends.
      const prepared = await prepareDraft({
        request: input,
        createDraft: service.createDraft,
        findDraftCreation: service.findDraftCreation,
        // Import roots are a deployment policy. The agent names the path, so
        // an import with no configured roots is an arbitrary local read that
        // ends up in an outgoing message; the CLI entry honours the same list
        // the config declares, and refuses rather than
        // defaulting to the whole disk. `requireImportRoots` is the operator's
        // explicit opt-out, not an accident of an empty list.
        importOptions: {
          db,
          objectStore: createObjectStore(),
          importRoots: config.attachments.importRoots,
          requireImportRoots: config.attachments.requireImportRoots,
        },
        resolveRecipient: ({ name }) => resolveContactQuery({ db, query: name }),
      });
      if (prepared.status === "needs_recipient") {
        return emit(createAgentResult({
          command: COMMAND,
          status: "needs_user_action",
          code: "DRAFT_RECIPIENT_AMBIGUOUS",
          message: "A recipient matches more than one person",
          data: prepared,
          retryable: false,
          sideEffects: sideEffects({ localRead: true, localWrite: false }),
        }), 10);
      }
      data = prepared;
      recordDraftArtifactIfPersisted(db, prepared?.draft?.draft_id);
      return emit(resultFor("prepare", prepared, { write: !prepared.replayed }), 0);
    } else if (invocation.subcommand === "prepare-template") {
      const prepared = await prepareDraft({
        request: input,
        createDraft: service.createDraft,
        findDraftCreation: service.findDraftCreation,
        importOptions: {
          db,
          objectStore: createObjectStore(),
          importRoots: config.attachments.importRoots,
          requireImportRoots: config.attachments.requireImportRoots,
        },
        resolveRecipient: ({ name }) => resolveContactQuery({ db, query: name }),
      });
      if (prepared.status === "needs_recipient") {
        return emit(createAgentResult({
          command: COMMAND,
          status: "needs_user_action",
          code: "DRAFT_RECIPIENT_AMBIGUOUS",
          message: "A recipient matches more than one person",
          data: prepared,
          retryable: false,
          sideEffects: sideEffects({ localRead: true, localWrite: false }),
        }), 10);
      }
      recordDraftArtifactIfPersisted(db, prepared?.draft?.draft_id);
      preparationReplayed = prepared.replayed === true;
      if (!invocation.preview) {
        return emit(resultFor("prepare-template", { ...prepared, template: templateArtifact }, { write: !prepared.replayed }), 0);
      }
      const { grants } = createMailDraftWorkflow({ db, objectStore: createObjectStore() });
      const preview = grants.previewForApprovalRequest({
        draft_id: prepared.draft.draft_id,
        expected_revision_id: prepared.draft.revision_id,
        expected_content_hash: prepared.draft.current_revision.content_hash,
        actor: input.actor,
        request_id: derivedRequestId(input.request_id, "ui-approval", prepared.draft.revision_id),
        purpose: "cli_send",
      });
      preview.review_path = draftReviewPath(preview.draft_id, preview.approval_request_id);
      preview.review_url = draftReviewUrl(preview.draft_id, preview.approval_request_id);
      const data = {
        ...preview,
        preparation: {
          template: templateArtifact,
          attachments: prepared.attachments,
          recipients: prepared.recipients,
        },
      };
      return emit(previewResult(data, draftPreviewWarnings({ db, preview: preview.preview }), !prepared.replayed || !preview.replayed), 0);
    } else if (invocation.subcommand === "revise") {
      data = await service.appendRevision(invocation.draftId, input);
      recordDraftArtifactIfPersisted(db, data?.draft_id ?? invocation.draftId);
      return emit(createResult(data, input.actor, "DRAFT_REVISED", "Draft revision created"), 0);
    } else if (invocation.subcommand === "cancel") {
      data = service.cancelDraft(invocation.draftId, {
        actor: invocation.actor,
        ...(invocation.reason === undefined ? {} : { reason: invocation.reason }),
      });
    } else if (invocation.subcommand === "preview") {
      const { grants } = createMailDraftWorkflow({ db, objectStore: createObjectStore() });
      data = grants.previewForApprovalRequest({
        draft_id: invocation.draftId, actor: invocation.actor,
        request_id: invocation.requestId, purpose: "cli_send",
      });
      data.review_path = draftReviewPath(data.draft_id, data.approval_request_id);
      data.review_url = draftReviewUrl(data.draft_id, data.approval_request_id);
      return emit(previewResult(data, draftPreviewWarnings({ db, preview: data?.preview })), 0);
    } else {
      const { delivery } = createMailDraftWorkflow({ db, objectStore: createObjectStore() });
      data = await delivery.sendAuthorizedDraft({
        draft_id: invocation.draftId,
        actor: invocation.actor,
        request_id: invocation.requestId,
        approval_request_id: invocation.approvalRequest,
      });
      const result = deliveryResult(data, invocation.actor);
      return emit(result, ["ready", "sent_unverified"].includes(result.status) ? 0 : 1);
    }
    return emit(resultFor(invocation.subcommand, data, { write }), 0);
  } catch (error) {
    const deliveryBlocked = error?.code === "DRAFT_DELIVERY_ALREADY_ATTEMPTED";
    const readOnlyFailure = error?.preparationUnchanged === true || deliveryBlocked || (preparationReplayed && error?.code === "APPROVAL_CONTENT_MISMATCH");
    return fail(error, { localRead: databaseStarted, localWrite: !readOnlyFailure && databaseStarted && invocationWrites(invocation.subcommand) }, {
      ...(deliveryBlocked ? { status: "blocked" } : {}),
      nextAction: repairHintFor(error, invocation?.subcommand ?? args[0]),
    });
  } finally {
    if (readOnly) db?.close();
    else if (databaseStarted) closeDb();
  }
}

run().catch((error) => {
  fail(error, { localRead: false, localWrite: false }, { nextAction: repairHintFor(error, args[0]) });
});
