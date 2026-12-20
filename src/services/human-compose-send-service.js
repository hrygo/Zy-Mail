/**
 * Legacy-compatible entry point for the human compose send service.
 *
 * Orchestration: `src/application/draft/human-compose-send-use-case.js`
 *
 * Wiring-only facade: every adapter the use case must not import is passed in
 * here, preserving the historical factory options and overrides.
 */
import { ApiSession } from "../auth/api-session.js";
import { isProtectedRecipient } from "../constants.js";
import { assertRecipientPolicyAvailable } from "../policy/recipient-policy.js";
import {
  composeVerifiedStatus,
  persistObservedSentMessage,
  settleReplyTargetAfterSend,
  verifySentDelivery,
} from "./send-verification.js";
import {
  cleanupAttachmentSourceStage,
  finalizeSentAttachments,
  stageAttachmentSources,
} from "./send-attachments.js";
import { createOperationIdempotencyAdapter } from "../workspace/operation-idempotency.js";
import { authoredMailHtml, authoredSignatureBlocks } from "./mail-signature.js";
import { createHumanComposeSendUseCase } from "../application/draft/human-compose-send-use-case.js";

export { createHumanComposeSendUseCase };

export function createHumanComposeSendService(options = {}) {
  return createHumanComposeSendUseCase({
    sessionFactory: () => new ApiSession(),
    policyLoader: assertRecipientPolicyAvailable,
    verifySentDelivery,
    persistObservedSentMessage,
    stageAttachments: stageAttachmentSources,
    cleanupStage: cleanupAttachmentSourceStage,
    finalizeAttachments: finalizeSentAttachments,
    isProtectedRecipient,
    createOperationIdempotencyAdapter,
    authoredMailHtml,
    authoredSignatureBlocks,
    composeVerifiedStatus,
    settleReplyTargetAfterSend,
    ...options,
  });
}
