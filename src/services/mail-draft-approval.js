/**
 * Legacy-compatible entry point for the mail draft approval state machine.
 *
 * Orchestration: `src/application/draft/draft-approval-use-case.js`
 * Pure rules:    `src/domain/draft/approval-state-machine.js`
 *
 * This facade keeps the historical `createMailDraftApprovalService` shape and
 * wires the adapters the use case must not import itself.
 */
import {
  contentDigest,
  describeSendPreview,
  normalizeSendRequest,
  previewSendRequest,
  consumeApprovalToken,
} from "../security/approval-token.js";
import { assertRecipientPolicyAvailable } from "../policy/recipient-policy.js";
import { assertNoBlockingDelivery, blockingDeliveryForDraft } from "./mail-delivery-attempts.js";
import { resolveManagedResource, resourceReaderFor } from "./attachment-content-store.js";
import { lookupTargetSubject } from "./thread-subject-advisory.js";
import { createMailDraftApprovalUseCase } from "../application/draft/draft-approval-use-case.js";

export { createMailDraftApprovalUseCase };

export function createMailDraftApprovalService(options = {}) {
  return createMailDraftApprovalUseCase({
    ...options,
    contentDigest,
    describeSendPreview,
    normalizeSendRequest,
    previewSendRequest,
    consumeApprovalToken,
    assertRecipientPolicyAvailable,
    assertNoBlockingDelivery,
    blockingDeliveryForDraft,
    resolveManagedResource,
    resourceReaderFor,
    lookupTargetSubject,
  });
}
