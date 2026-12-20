/** Bind local attachment preparation before reading any source file. */
import { createHash } from "node:crypto";

import { normalizeRecipientAddress } from "../../domain/text.js";
import { isRegisteredDraftAttachmentReference } from "../../domain/draft/attachment-reference.js";
import { hashCanonical } from "../../domain/canonical.js";
import { isIdempotencyKey } from "../../domain/ids.js";
import { normalizeDraftRecipientEntries } from "./draft-service-use-case.js";

/**
 * Draft preparation use case (application layer) — 审阅准备.
 *
 * Resolves ambiguous recipient names (via the injected resolver) and imports
 * named local attachments before a draft is created. Filesystem import and the
 * operation-binding store are injected by the legacy facade
 * `src/services/draft-preparation.js`.
 */

function preparationError(code, message, status = 400, details) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.details = details;
  return error;
}

/**
 * A child id that is a pure function of the parent and what it acts on.
 *
 * The draft service requires `req_` plus 8 to 128 letters, digits, hyphens or
 * underscores, so the hex digest is used directly rather than reshaped.
 */
export function derivedRequestId(parentRequestId, kind, material) {
  const digest = createHash("sha256")
    .update(String(parentRequestId))
    .update("\u0000")
    .update(String(kind))
    .update("\u0000")
    .update(String(material))
    .digest("hex");
  return `req_${digest.slice(0, 40)}`;
}

/**
 * Decide the address for one recipient entry, or refuse to.
 *
 * An entry that is already an address is used as written. Anything else is a
 * name, and a name that matches more than one person is a question for the
 * user, not a coin flip. The candidates come back with the refusal so the
 * caller can show what the choice actually is.
 */
function resolveRecipients(request, resolveRecipient) {
  const resolved = [];
  const ambiguous = [];
  for (const field of ["to", "cc", "bcc"]) {
    for (const raw of request[field]) {
      const explicit = normalizeRecipientAddress(raw);
      if (explicit !== null) {
        resolved.push({ field, name: raw, email: explicit });
        continue;
      }
      const found = resolveRecipient({ field, name: raw });
      // The vocabulary here is `resolveContactQuery`'s, which is what the one
      // caller injects. That function renames the inner `resolveContact`
      // result on the way out: `status` becomes `resolution_status` and
      // `contact` becomes `default_contact`. Reading the inner names instead
      // found nothing on either field, so *every* recipient looked
      // unresolvable and preparation refused all of them — `prepare_draft`
      // could not create a draft for a recipient that was bound and sitting
      // in the database. The unit tests could not see it because their
      // doubles were hand-written in the inner shape, which no real resolver
      // emits.
      const contact = found?.default_contact ?? null;
      if (found?.ambiguous === true || found?.resolution_status === "ambiguous") {
        ambiguous.push({
          field,
          name: raw,
          candidates: found.contacts ?? [],
          resolution_status: found.resolution_status ?? "ambiguous",
        });
        continue;
      }
      const email = contact?.email ?? null;
      if (!email) {
        // Not the same failure as a duplicate, and the entry now says which it
        // was. Both stop the same way — nothing durable happens and the user
        // is asked — but "matches more than one person" over an empty
        // candidate list is a sentence the user cannot act on.
        ambiguous.push({
          field,
          name: raw,
          candidates: found?.contacts ?? [],
          resolution_status: found?.resolution_status ?? "missing",
        });
        continue;
      }
      resolved.push({ field, name: contact?.name ?? raw, email });
    }
  }
  return { resolved, ambiguous };
}

function requestedEntries(values) {
  return Array.isArray(values) ? values.map((value) => String(value ?? "").trim()).filter(Boolean) : [];
}

function trimOptional(value) {
  return typeof value === "string" ? value.trim() || null : value ?? null;
}

function preparationBinding(request, { filename, sensitivity = "normal" }) {
  // Normalize the same list entries and scalar whitespace used by preparation
  // and the draft service. Keep the body exact, list order, and original path
  // spellings. Lexical path rewrites could conflate different symlink targets.
  return hashCanonical("mail-draft-preparation", 1, {
    ...request,
    actor: typeof request.actor === "string" ? request.actor.trim() : request.actor,
    subject: trimOptional(request.subject),
    reply_to_api_mid: trimOptional(request.reply_to_api_mid),
    reply_target_rfc_message_id: trimOptional(request.reply_target_rfc_message_id),
    mode: request.mode === undefined ? "new" : typeof request.mode === "string" ? request.mode.trim().toLowerCase() : request.mode,
    attachments: requestedEntries(request.attachments),
    import_filename: filename ?? null,
    import_sensitivity: sensitivity,
  });
}

function boundRecipients(db, requestKey, preparationHash, resolve, hasHistoricalDraft, { createOperationService }) {
  const operations = createOperationService({ db });
  const bind = db.transaction(() => {
    const existing = db.prepare(`SELECT 1 FROM workspace_operations
      WHERE scope_id = 'local' AND principal_id = 'local_user'
        AND kind = 'draft_write' AND action = 'prepare' AND request_key = ?`).get(requestKey);
    const resolved = existing ? null : resolve();
    if (!existing && (hasHistoricalDraft || resolved.ambiguous.length)) return resolved;

    const state = operations.begin({
      scope_id: "local", principal_id: "local_user", kind: "draft_write", action: "prepare",
      request_key: requestKey, request: { preparation_hash: preparationHash },
    });
    if (state.status === "replay" && Array.isArray(state.response?.recipients)) {
      return { resolved: state.response.recipients, ambiguous: [] };
    }
    if (state.status !== "new") {
      throw preparationError("IDEMPOTENCY_STATE_CONFLICT", "The draft preparation binding is no longer available", 409);
    }

    // The binding pins the request and resolved recipients. The create and
    // import receipts separately record the actual draft and file effects.
    const lease = operations.claimLease(state.operation.operation_id);
    operations.succeed(lease.operation_id, lease.lease_token, {
      result: { recipients: resolved.resolved }, effect_state: "none",
    });
    return resolved;
  });
  try {
    return bind();
  } catch (error) {
    if (error?.code === "IDEMPOTENCY_CONFLICT" || error?.code === "IDEMPOTENCY_STATE_CONFLICT") {
      // The binding transaction rolled back before any attachment or draft work.
      error.preparationUnchanged = true;
    }
    throw error;
  }
}

/**
 * Prepare a draft in one step.
 *
 * `createDraft` and `importAttachment` are injected rather than imported so
 * each entry passes the service instance it already owns, and so a test can
 * drive the composition without a database. `resolveRecipient` is injected
 * for the same reason: both entries resolve a name through the same
 * `resolveContactQuery`, and this function must not become a third
 * implementation of that rule.
 *
 * Returns the draft plus what it did with each attachment. On an ambiguous
 * recipient nothing is imported and no draft is created — the request is
 * refused before any durable work, so a later retry with the user's answer
 * starts from the same place.
 */
export async function prepareDraft({
  request,
  createDraft,
  findDraftCreation,
  importAttachment,
  resolveRecipient,
  importOptions = {},
  // Injected collaborators (adapters). The legacy facade wires them.
  readPreparedAttachmentImport,
  createOperationService,
} = {}) {
  if (!request || typeof request !== "object") {
    throw preparationError("DRAFT_PREPARATION_REQUEST_INVALID", "A draft request is required");
  }
  const parentRequestId = String(request.request_id ?? "").trim();
  if (parentRequestId === "") {
    throw preparationError(
      "DRAFT_PREPARATION_REQUEST_ID_REQUIRED",
      "A request_id is required so an interrupted preparation can be retried as a replay",
    );
  }
  if (typeof createDraft !== "function") {
    throw preparationError("DRAFT_PREPARATION_SERVICE_MISSING", "A draft creation service is required", 500);
  }
  if (typeof resolveRecipient !== "function") {
    throw preparationError(
      "DRAFT_PREPARATION_RESOLVER_MISSING",
      "A recipient resolver is required; this function will not choose an address",
      500,
    );
  }

  if (!isIdempotencyKey(parentRequestId, "req")) {
    throw preparationError("DRAFT_REQUEST_ID_INVALID", "Draft request_id is invalid");
  }
  const db = importOptions.db;
  const replayDraft = findDraftCreation?.(parentRequestId) ?? null;
  const normalizedRequest = {
    ...request,
    request_id: parentRequestId,
    to: normalizeDraftRecipientEntries(request.to, "to", { required: true }),
    cc: normalizeDraftRecipientEntries(request.cc, "cc"),
    bcc: normalizeDraftRecipientEntries(request.bcc, "bcc"),
  };
  const preparationHash = db ? preparationBinding(normalizedRequest, importOptions) : null;
  const resolve = () => resolveRecipients(normalizedRequest, resolveRecipient);
  const { resolved, ambiguous } = db
    ? boundRecipients(db, parentRequestId, preparationHash, resolve, Boolean(replayDraft), { createOperationService })
    : resolve();
  if (ambiguous.length > 0) {
    return {
      status: "needs_recipient",
      draft: null,
      attachments: [],
      recipients: resolved,
      // Nothing was imported and no draft exists. That is deliberate: refusing
      // before durable work is what lets the retry be a clean first attempt.
      pending: ambiguous,
      reason: "recipient_ambiguous",
    };
  }

  const attachments = [];
  const registered = [];
  for (const raw of requestedEntries(request.attachments)) {
    if (isRegisteredDraftAttachmentReference(raw)) {
      registered.push(raw);
      attachments.push({ reference: raw, source: "already_registered" });
      continue;
    }
    // Anything else is a local path the caller named explicitly. Directories
    // are never expanded: the caller said one file, so one file is imported.
    const importInput = {
      ...importOptions,
      path: raw,
      requestId: derivedRequestId(parentRequestId, "attachment", raw),
      actor: request.actor,
      preparationHash,
    };
    let imported = db ? readPreparedAttachmentImport({ ...importInput, allowHistorical: Boolean(replayDraft) }) : null;
    if (!imported) {
      if (replayDraft) {
        throw preparationError("IDEMPOTENCY_CONFLICT", "Draft request was already used with different attachments", 409);
      }
      imported = await importAttachment(importInput);
    }
    registered.push(imported.resource_id);
    attachments.push({
      reference: imported.resource_id,
      source: "imported",
      source_path: raw,
      filename: imported.filename,
      size: imported.size,
      content_hash: imported.content_hash,
      replayed: imported.replayed === true,
    });
  }

  const draftInput = {
    ...request,
    request_id: parentRequestId,
    to: resolved.filter((item) => item.field === "to").map((item) => item.email),
    cc: resolved.filter((item) => item.field === "cc").map((item) => item.email),
    bcc: resolved.filter((item) => item.field === "bcc").map((item) => item.email),
    attachments: registered,
  };
  const draft = replayDraft ? replayDraft(draftInput) : await createDraft(draftInput);

  return {
    status: "prepared",
    ...(replayDraft ? { replayed: true } : {}),
    draft,
    attachments,
    recipients: resolved,
    pending: [],
    // Stated rather than implied: this call prepared and stopped. An approval
    // is a human action and a send is a separate, separately confirmed step.
    approved: false,
    sent: false,
  };
}
