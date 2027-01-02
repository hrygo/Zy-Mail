/**
 * Legacy-compatible entry point for the mail draft service.
 *
 * Orchestration: `src/application/draft/draft-service-use-case.js`
 *
 * This facade keeps the historical `createMailDraftService` shape and the
 * `normalizeDraftRecipientEntries` export, wiring the adapters the use case
 * must not import itself.
 */
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { isApiMidOrThreadSpam } from "../infrastructure/sqlite/mail-query-sql.js";
import { isEmailSpam, isThreadSpam } from "./agent-spam-guard.js";
import { createOperationIdempotencyAdapter } from "../workspace/operation-idempotency.js";
import { RESOURCE_BLOCK_REASONS, resolveManagedResource, resourceReaderFor } from "./attachment-content-store.js";
import {
  REPLY_SUBJECT_REQUIRED,
  REPLY_SUBJECT_REQUIRED_MESSAGE,
  SUBJECT_BREAKS_THREAD,
  SUBJECT_BREAKS_THREAD_REFUSED,
  canInheritDraftSubject,
  deriveReplySubjectFromTarget,
  replySubjectDrift,
} from "./thread-subject-advisory.js";
import { registerEmailAttachmentResource } from "./email-attachment-resource.js";
import { withInstalledMailSignature } from "./mail-signature.js";
import { normalizeAuthoredHtml } from "./mail-html-text.js";
import {
  createMailDraftServiceUseCase,
  normalizeDraftRecipientEntries,
} from "../application/draft/draft-service-use-case.js";

export { createMailDraftServiceUseCase, normalizeDraftRecipientEntries };

function isAttachmentResourceSpam(db, resourceId) {
  if (!db || typeof db.prepare !== "function" || typeof resourceId !== "string" || !resourceId) {
    return false;
  }
  const rows = db.prepare(`
    SELECT e.id, e.thread_id
    FROM attachments a
    JOIN emails e ON e.id = a.email_id
    WHERE a.resource_id = ?
  `).all(resourceId);
  for (const row of rows) {
    if (isEmailSpam(db, row.id)) return true;
    if (typeof row.thread_id === "string" && row.thread_id.trim() && isThreadSpam(db, row.thread_id)) {
      return true;
    }
  }
  return false;
}

export function createMailDraftService(options = {}) {
  return createMailDraftServiceUseCase({
    ...options,
    createOperationIdempotencyAdapter,
    RESOURCE_BLOCK_REASONS,
    resolveManagedResource,
    resourceReaderFor,
    canInheritDraftSubject,
    deriveReplySubjectFromTarget,
    replySubjectDrift,
    REPLY_SUBJECT_REQUIRED,
    REPLY_SUBJECT_REQUIRED_MESSAGE,
    SUBJECT_BREAKS_THREAD,
    SUBJECT_BREAKS_THREAD_REFUSED,
    registerEmailAttachmentResource,
    withInstalledMailSignature,
    normalizeAuthoredHtml,
    isAgentHandoffCaller,
    isAttachmentResourceSpam,
    isReplyTargetSpam: isApiMidOrThreadSpam,
  });
}
