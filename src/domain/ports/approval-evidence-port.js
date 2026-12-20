import { definePort } from "./contract.js";

/**
 * ApprovalEvidencePort — read/consume-only counterpart of
 * ApprovalAuthorityPort, split out by ISP so headless delivery paths can
 * verify and consume an existing human approval without ever being able to
 * grant another one.
 *
 * @typedef {object} ApprovalEvidencePortContract
 * @property {(draftId: string) => Promise<{ draftId: string, revisionId: string, contentHash: string, policyFingerprint: string, forceRequired: boolean }>} describeCurrentBinding
 * @property {(request: { draftId: string, revisionId: string, contentHash: string, deliveryId: string }) => Promise<{ approvalRequestId: string, consumedDeliveryId: string, approvedAt: string|null, approvedBy: string|null }>} consumeApproval
 */
export const ApprovalEvidencePort = definePort("ApprovalEvidencePort", [
  "describeCurrentBinding",
  "consumeApproval",
]);
