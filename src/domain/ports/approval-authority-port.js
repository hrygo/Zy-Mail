import { definePort } from "./contract.js";

/**
 * ApprovalAuthorityPort — the human approval authority for a draft revision.
 *
 * This is the UI-only port: `grantApproval` is the ApproveDraft use case's
 * write edge. Only `src/composition/ui-container.js` may assemble it; the
 * headless CLI / dsh-mail composition root must never reach this module or
 * the use case that consumes it (enforced by scripts/check-imports.js).
 * Delivery code that only needs to verify/consume approval uses the narrower
 * `ApprovalEvidencePort` from approval-evidence-port.js.
 *
 * @typedef {object} DraftApprovalBinding
 * @property {string} draftId
 * @property {string} revisionId
 * @property {string} contentHash
 * @property {string} contentDigest
 * @property {string} policyFingerprint
 * @property {boolean} forceRequired
 *
 * @typedef {object} ApproveDraftRequest
 * @property {string} draftId
 * @property {string} revisionId The currently bound revision.
 * @property {string} contentHash The bound revision's content hash.
 * @property {string} actor Human actor recorded on the approval.
 * @property {boolean} [force] Whether policy force-approval is requested.
 * @property {string} [approvalRequestId] Bound request id, when one exists.
 *
 * @typedef {object} ApprovalGrant
 * @property {string} requestId
 * @property {string} draftId
 * @property {string} revisionId
 * @property {string} contentHash
 * @property {"pending"|"approved"|"rejected"|"revoked"|"expired"|"consumed"} status
 * @property {string|null} approvedAt
 * @property {string|null} approvedBy
 * @property {boolean} [forceApproved]
 *
 * @typedef {object} ApprovalAuthorityPortContract
 * @property {(draftId: string) => Promise<DraftApprovalBinding>} describeCurrentBinding
 * @property {(request: ApproveDraftRequest) => Promise<ApprovalGrant>} grantApproval
 * @property {(request: { draftId: string, revisionId: string, actor: string, reason?: string }) => Promise<ApprovalGrant>} rejectApproval
 * @property {(draftId: string, options: { actor: string, reason?: string }) => Promise<{ revoked: number }>} revokeForDraft
 * @property {(requestId: string) => Promise<ApprovalGrant|null>} getApprovalRequest
 * @property {(draftId: string) => Promise<ApprovalGrant[]>} listApprovalRequests
 */
export const ApprovalAuthorityPort = definePort("ApprovalAuthorityPort", [
  "describeCurrentBinding",
  "grantApproval",
  "rejectApproval",
  "revokeForDraft",
  "getApprovalRequest",
  "listApprovalRequests",
]);
