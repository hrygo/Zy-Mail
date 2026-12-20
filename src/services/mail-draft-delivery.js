/**
 * Legacy-compatible entry point for mail draft delivery.
 *
 * Orchestration: `src/application/draft/draft-delivery-use-case.js`
 *
 * The facade keeps the historical `createMailDraftDeliveryService` shape, the
 * `deliveryWarnings` helper and the optional collaborator overrides some
 * callers pass (e.g. a fake session factory in tests).
 */
import { ApiSession } from "../auth/api-session.js";
import {
  cleanupManagedDraftAttachmentStage,
  stageManagedDraftAttachments,
} from "./mail-draft-attachments.js";
import { finalizeSentAttachments } from "./send-attachments.js";
import {
  composeVerifiedStatus,
  normalizeSentIdentity,
  threadIndexWarning,
  verifyAndPersistSentMessage,
} from "./send-verification.js";
import { assertNoBlockingDelivery } from "./mail-delivery-attempts.js";
import { deliveryResultForStage } from "./mail-delivery-result.js";
import {
  SUBJECT_BREAKS_THREAD,
  SUBJECT_BREAKS_THREAD_REFUSED,
  replySubjectDrift,
} from "./thread-subject-advisory.js";
import {
  createMailDraftDeliveryUseCase,
  deliveryWarningsFor,
} from "../application/draft/draft-delivery-use-case.js";

export { createMailDraftDeliveryUseCase };

/**
 * Advisory warnings for a settled delivery result.
 * Kept on the legacy entry point; the pure rule is `deliveryWarningsFor`.
 */
export function deliveryWarnings(result = {}) {
  return deliveryWarningsFor(result, threadIndexWarning);
}

export function createMailDraftDeliveryService(options = {}) {
  return createMailDraftDeliveryUseCase({
    sessionFactory: () => new ApiSession(),
    verifyAndPersist: verifyAndPersistSentMessage,
    stageAttachments: stageManagedDraftAttachments,
    cleanupStage: cleanupManagedDraftAttachmentStage,
    finalizeAttachments: finalizeSentAttachments,
    composeVerifiedStatus,
    normalizeSentIdentity,
    threadIndexWarning,
    assertNoBlockingDelivery,
    deliveryResultForStage,
    replySubjectDrift,
    SUBJECT_BREAKS_THREAD,
    SUBJECT_BREAKS_THREAD_REFUSED,
    ...options,
  });
}
