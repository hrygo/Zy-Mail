/**
 * ApproveDraft — the UI-only use case that grants human approval for a bound
 * draft revision.
 *
 * The durable approval state machine (content hash, policy binding, expiry)
 * remains the authority's job. This use case adds the orchestration seam:
 * it checks that the caller is approving the draft's current revision and
 * that the content hash still matches the bound revision before asking the
 * ApprovalAuthorityPort to record the grant. Later PRs (#22) will move the
 * full state machine behind the port and wire the existing services to it;
 * until then the legacy services stay untouched and this module is the only
 * new approval-grant surface.
 *
 * Dependency rule: only domain ports and application modules may be imported.
 */
import { ApprovalAuthorityPort } from "../../domain/ports/approval-authority-port.js";
import { DraftStorePort } from "../../domain/ports/draft-store-port.js";

export const APPROVE_DRAFT_USE_CASE = "ApproveDraft";

function useCaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeApproveDraftInput(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw useCaseError("APPROVE_DRAFT_INPUT_INVALID", "ApproveDraft input must be an object");
  }
  const { draftId, revisionId, contentHash, actor, force, approvalRequestId } = input;
  for (const [field, value] of [["draftId", draftId], ["revisionId", revisionId], ["contentHash", contentHash], ["actor", actor]]) {
    if (typeof value !== "string" || value.trim() === "") {
      throw useCaseError("APPROVE_DRAFT_INPUT_INVALID", `ApproveDraft.${field} must be a non-empty string`);
    }
  }
  if (force !== undefined && typeof force !== "boolean") {
    throw useCaseError("APPROVE_DRAFT_INPUT_INVALID", "ApproveDraft.force must be a boolean");
  }
  if (approvalRequestId !== undefined && (typeof approvalRequestId !== "string" || approvalRequestId.trim() === "")) {
    throw useCaseError("APPROVE_DRAFT_INPUT_INVALID", "ApproveDraft.approvalRequestId must be a non-empty string when present");
  }
  return {
    draftId: draftId.trim(),
    revisionId: revisionId.trim(),
    contentHash: contentHash.trim(),
    actor: actor.trim(),
    force: force === true,
    approvalRequestId: approvalRequestId === undefined ? undefined : approvalRequestId.trim(),
  };
}

/**
 * Build the ApproveDraft use case.
 *
 * @param {{ draftStore: import("../../domain/ports/draft-store-port.js").DraftStorePortContract,
 *   approvalAuthority: import("../../domain/ports/approval-authority-port.js").ApprovalAuthorityPortContract,
 *   clock?: () => number|Date }} dependencies
 */
export function createApproveDraftUseCase({ draftStore, approvalAuthority, clock = () => Date.now() } = {}) {
  DraftStorePort.assert(draftStore, "ApproveDraft.draftStore");
  ApprovalAuthorityPort.assert(approvalAuthority, "ApproveDraft.approvalAuthority");
  if (typeof clock !== "function") throw new TypeError("ApproveDraft.clock must be a function");

  /**
   * Grant approval for the draft's current revision.
   *
   * @param {{ draftId: string, revisionId: string, contentHash: string, actor: string, force?: boolean, approvalRequestId?: string }} input
   */
  async function execute(input) {
    const normalized = normalizeApproveDraftInput(input);
    const draft = await draftStore.getDraft(normalized.draftId);
    if (!draft) {
      throw useCaseError("DRAFT_NOT_FOUND", `Draft ${normalized.draftId} is not available`);
    }
    if (draft.currentRevisionId !== normalized.revisionId) {
      throw useCaseError("DRAFT_REVISION_STALE", "Approval must target the draft's current revision");
    }
    const revision = await draftStore.getRevision(normalized.revisionId);
    if (!revision || revision.draftId !== normalized.draftId) {
      throw useCaseError("DRAFT_REVISION_NOT_FOUND", `Revision ${normalized.revisionId} is not available`);
    }
    if (revision.contentHash !== normalized.contentHash) {
      throw useCaseError("APPROVAL_CONTENT_MISMATCH", "Approval content hash does not match the bound revision");
    }
    const binding = await approvalAuthority.describeCurrentBinding(normalized.draftId);
    if (!binding || binding.draftId !== normalized.draftId
      || binding.revisionId !== normalized.revisionId || binding.contentHash !== normalized.contentHash) {
      throw useCaseError("APPROVAL_BINDING_MISMATCH", "Approval request does not match the current draft binding");
    }
    const grant = {
      draftId: normalized.draftId,
      revisionId: normalized.revisionId,
      contentHash: normalized.contentHash,
      actor: normalized.actor,
      force: normalized.force,
    };
    if (normalized.approvalRequestId !== undefined) grant.approvalRequestId = normalized.approvalRequestId;
    return approvalAuthority.grantApproval(grant);
  }

  return Object.freeze({
    name: APPROVE_DRAFT_USE_CASE,
    execute,
    requiresApprovalAuthority: true,
  });
}

/** Named alias for code that reads clean-architecture use cases as classes. */
export const ApproveDraft = createApproveDraftUseCase;
