/**
 * Legacy-compatible entry point for the mail draft service.
 *
 * Orchestration: `src/application/draft/draft-service-use-case.js`
 *
 * This facade keeps the historical `createMailDraftService` shape and the
 * `normalizeDraftRecipientEntries` export, wiring the adapters the use case
 * must not import itself.
 */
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
  });
}
