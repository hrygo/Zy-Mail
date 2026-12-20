/**
 * Sidecar adapter for the protected UI composition root.
 *
 * The sidecar is the protected WebUI transport; its approve action must go
 * through the ApproveDraft use case assembled only by
 * src/composition/ui-container.js. The legacy services remain the durable
 * approval state machine — the ports below translate them into the domain
 * port contracts (camelCase DTOs, promise-returning methods).
 */
import { createUiContainer } from "../../composition/ui-container.js";
import { applicationError } from "../../application/errors.js";

/** Map the legacy draft DTO (snake_case) onto the DraftStorePort DraftRecord. */
function draftRecord(dto) {
  return {
    draftId: dto.draft_id,
    version: dto.version,
    currentRevisionId: dto.current_revision_id ?? null,
    status: dto.status,
    approvedRevisionId: dto.approved_revision_id ?? null,
    approvedContentHash: dto.approved_content_hash ?? null,
    approvalExpiresAt: dto.approval_expires_at ?? null,
    sentApiMid: dto.sent_api_mid ?? null,
    sentRfcMessageId: dto.sent_rfc_message_id ?? null,
    createdAt: dto.created_at,
    updatedAt: dto.updated_at,
  };
}

function draftRevision(dto) {
  return {
    revisionId: dto.revision_id,
    draftId: dto.draft_id,
    revisionNo: dto.revision_no,
    contentHash: dto.content_hash,
    to: dto.to ?? [],
    cc: dto.cc ?? [],
    bcc: dto.bcc ?? [],
    subject: dto.subject,
    htmlBody: dto.html_body,
    mode: dto.mode,
    replyToApiMid: dto.reply_to_api_mid ?? null,
    replyTargetRfcMessageId: dto.reply_target_rfc_message_id ?? null,
    attachmentIds: Array.isArray(dto.attachments) ? dto.attachments.map((item) => item.resource_id).filter(Boolean) : [],
    createdBy: dto.created_by,
    createdAt: dto.created_at,
  };
}

/** ApprovalGrant (domain port shape) from a legacy approval request DTO. */
function approvalGrant(dto) {
  return {
    requestId: dto.approval_request_id,
    draftId: dto.draft_id,
    revisionId: dto.revision_id,
    contentHash: dto.content_hash,
    status: dto.status,
    approvedAt: dto.approved_at ?? null,
    approvedBy: dto.approved_by ?? null,
    forceApproved: dto.force_approved === true,
  };
}

function notWired(method) {
  return () => {
    throw new Error(`Sidecar DraftStorePort.${method} is not wired: ApproveDraft only reads getDraft/getRevision`);
  };
}

/**
 * DraftStorePort backed by the legacy mail draft service. Only the two reads
 * the ApproveDraft use case performs are wired; write methods are explicit
 * failures so a future caller cannot silently believe a write happened.
 */
export function createSidecarDraftStorePort({ draftService } = {}) {
  return {
    async getDraft(draftId) {
      try {
        return draftRecord(draftService.getDraft(draftId));
      } catch (error) {
        if (error?.code === "DRAFT_NOT_FOUND") return null;
        throw error;
      }
    },
    async getRevision(revisionId) {
      try {
        return draftRevision(draftService.getRevision(revisionId));
      } catch (error) {
        if (error?.code === "DRAFT_REVISION_NOT_FOUND") return null;
        throw error;
      }
    },
    listDrafts: notWired("listDrafts"),
    listEvents: notWired("listEvents"),
    saveDraft: notWired("saveDraft"),
    appendRevision: notWired("appendRevision"),
    recordEvent: notWired("recordEvent"),
  };
}

/**
 * ApprovalAuthorityPort backed by the legacy approval grants + draft approval
 * services. grantApproval is the same approveFromLocalUi call the route made
 * before this seam existed; the legacy state machine still decides expiry,
 * policy binding and force-approval.
 */
export function createSidecarApprovalAuthorityPort({ approvalGrantsService, draftApprovalService } = {}) {
  function currentBinding(draftId) {
    try {
      const binding = draftApprovalService.describeCurrentBinding(draftId);
      return {
        draftId: binding.draft_id,
        revisionId: binding.revision_id,
        contentHash: binding.content_hash,
        contentDigest: binding.content_digest,
        policyFingerprint: binding.policy_fingerprint,
        forceRequired: binding.force_required === true,
        approvalRequestId: binding.approval_request_id ?? null,
        status: binding.status,
      };
    } catch {
      return null;
    }
  }

  return {
    async describeCurrentBinding(draftId) {
      return currentBinding(draftId);
    },
    async grantApproval(grant) {
      const result = approvalGrantsService.approveFromLocalUi({
        request_id: grant.approvalRequestId,
        draft_id: grant.draftId,
        expected_revision_id: grant.revisionId,
        expected_content_hash: grant.contentHash,
        force_approved: grant.force === true,
        approved_by: grant.actor,
      });
      return approvalGrant(result);
    },
    async rejectApproval({ draftId, revisionId, actor, reason } = {}) {
      const candidates = approvalGrantsService.listForReview(draftId)
        .filter((item) => item.status === "pending" && (revisionId === undefined || item.revision_id === revisionId));
      const target = candidates[0];
      if (!target) {
        const error = new Error("No pending approval request matches this draft revision");
        error.code = "APPROVAL_REQUEST_NOT_FOUND";
        throw error;
      }
      const result = approvalGrantsService.rejectFromLocalUi({
        request_id: target.approval_request_id,
        draft_id: draftId,
        approved_by: actor,
        ...(reason === undefined ? {} : { reason }),
      });
      return approvalGrant(result);
    },
    async revokeForDraft(draftId, { actor, reason } = {}) {
      const result = approvalGrantsService.revokeForDraft(draftId, { actor, reason });
      return { revoked: Number.isSafeInteger(result?.revoked) ? result.revoked : 0 };
    },
    async getApprovalRequest(requestId) {
      try {
        return approvalGrant(approvalGrantsService.getRequest(requestId));
      } catch (error) {
        if (error?.code === "APPROVAL_REQUEST_NOT_FOUND") return null;
        throw error;
      }
    },
    async listApprovalRequests(draftId) {
      return approvalGrantsService.listForDraft(draftId).map(approvalGrant);
    },
  };
}

/**
 * Build the protected UI container for the sidecar: shared headless ports
 * stay unwired (the sidecar keeps its existing service graph), while the
 * ApproveDraft use case is assembled here — and only here for this transport.
 */
export function createSidecarUiContainer({ draftService, approvalGrantsService, draftApprovalService, clock } = {}) {
  const draftStore = createSidecarDraftStorePort({ draftService });
  const approvalAuthority = createSidecarApprovalAuthorityPort({ approvalGrantsService, draftApprovalService });
  return createUiContainer({
    ports: { draftStore },
    approvalAuthority,
    ...(clock === undefined ? {} : { clock }),
  });
}

/**
 * Translate ApproveDraft use-case failures onto the approval route contract.
 * The pre-existing route reported a revision that moved as 409
 * APPROVAL_CONTENT_MISMATCH; the use case names the same fact
 * DRAFT_REVISION_STALE, so the adapter translates without changing the
 * browser-visible contract. Errors from the legacy authority (WorkspaceError)
 * pass through untouched.
 */
export function approvalUseCaseError(error) {
  if (!error || typeof error !== "object") return error;
  switch (error.code) {
    case "APPROVAL_CONTENT_MISMATCH":
      return applicationError("APPROVAL_CONTENT_MISMATCH", error.message, 409);
    case "DRAFT_REVISION_STALE":
    case "DRAFT_REVISION_NOT_FOUND":
    case "APPROVAL_BINDING_MISMATCH":
      return applicationError("APPROVAL_CONTENT_MISMATCH", "Approval content hash does not match the bound revision", 409);
    case "DRAFT_NOT_FOUND":
      return applicationError("DRAFT_NOT_FOUND", "Draft is not available", 404);
    case "APPROVE_DRAFT_INPUT_INVALID":
      return applicationError("APPROVAL_INPUT_INVALID", "Approval input is invalid", 400);
    default:
      return error;
  }
}
