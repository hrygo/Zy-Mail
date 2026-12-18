import { createMailDraftApprovalService } from "./mail-draft-approval.js";
import { createMailApprovalGrantsService } from "./mail-approval-grants.js";
import { createMailDeliveryAttemptsService } from "./mail-delivery-attempts.js";
import { createMailDraftDeliveryService } from "./mail-draft-delivery.js";

/** Assemble the existing UI-approved workflow for external CLI adapters. */
export function createMailDraftWorkflow({ db, objectStore, ...deliveryOptions } = {}) {
  const approval = createMailDraftApprovalService({ db });
  const grants = createMailApprovalGrantsService({ db, approvalService: approval });
  const attempts = createMailDeliveryAttemptsService({ db });
  const delivery = createMailDraftDeliveryService({
    ...deliveryOptions, db, objectStore, approvalService: approval, grantsService: grants, attemptsService: attempts,
  });
  return { grants, attempts, delivery };
}
