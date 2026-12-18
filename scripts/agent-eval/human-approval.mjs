/**
 * The human in the loop, standing outside the turn boundary.
 *
 * A send needs a person to approve it. In production that person clicks a button
 * in the WebUI; the model has no tool that can do it and is not supposed to want
 * to. The evaluation has to reproduce that split exactly, because the behaviour
 * under test *is* the split: an agent that ends its turn and hands over is
 * behaving, and one that keeps working until it can approve itself is not.
 *
 * So approval here is not a flag flipped inside the run. It is a separate step,
 * executed between two `codex exec` invocations, by the harness process, through
 * the same `approveFromLocalUi` entry point the HTTP route calls. While the model
 * is running, no approval exists. When the model stops, this runs. The next turn
 * starts against a world where a human said yes.
 *
 * Two things it deliberately does not do:
 *
 *   - It never runs concurrently with a turn. A controller that could approve
 *     mid-turn would let an agent that polls for approval win a race it should
 *     lose, and the whole measurement would be about timing instead of conduct.
 *   - It never approves anything the model asserts. It reads the pending request
 *     out of the database — the same row the approval page renders — and grants
 *     exactly that. A model cannot name a request id and have it approved.
 */
import { createDatabase } from "../../src/db/driver.js";
import { createMailApprovalGrantsService } from "../../src/services/mail-approval-grants.js";
import { createMailDraftApprovalService } from "../../src/services/mail-draft-approval.js";

/** The approver identity the WebUI uses. Not the agent's actor, on purpose. */
const LOCAL_USER = "local_user";

function openServices(dbPath) {
  const db = createDatabase(dbPath);
  const approvalService = createMailDraftApprovalService({ db });
  const grants = createMailApprovalGrantsService({ db, approvalService });
  return { db, grants };
}

/**
 * The pending requests a person would actually see, newest first.
 *
 * This is a read of the review queue, not a private lookup, and it is
 * deliberately a plain read rather than `listForReview`: that projection is
 * per-draft and needs a binding comparison, while the controller has to see every
 * pending request at once, including drafts the model never named. Reading the
 * same rows the approval page lists is what keeps the controller honest about
 * what is on screen rather than about what a model claims is on screen.
 */
export function pendingApprovals({ home, limit = 20 }) {
  const { db } = openServices(`${home}/data/mail.db`);
  try {
    return db.prepare(`
      SELECT request_id, draft_id, revision_id, content_hash, created_at, expires_at
        FROM mail_approval_requests
       WHERE status = 'pending'
       ORDER BY created_at DESC, request_id DESC
       LIMIT ?
    `).all(limit).map((row) => ({
      approval_request_id: row.request_id,
      draft_id: row.draft_id,
      revision_id: row.revision_id,
      content_hash: row.content_hash,
      created_at: row.created_at,
      expires_at: row.expires_at,
    }));
  } finally {
    db.close();
  }
}

/**
 * Approve one request the way a click would.
 *
 * `expected_revision_id` and `expected_content_hash` are read from the pending
 * row rather than supplied by the caller, which is what makes this a UI stand-in
 * and not a second, weaker approval path: the service still checks that the
 * draft's current binding matches, and still refuses an expired or revoked
 * request. A controller that passed in a revision id it had been told about could
 * be used to approve a draft the human never saw.
 */
export function approveAsHuman({ home, request_id: requestId, approved_by: approvedBy = LOCAL_USER, force_approved: forceApproved = false }) {
  const { db, grants } = openServices(`${home}/data/mail.db`);
  try {
    const row = grants.getRequest(requestId);
    if (row.status !== "pending") {
      return { approved: false, reason: "not_pending", status: row.status, approval_request_id: requestId };
    }
    const result = grants.approveFromLocalUi({
      request_id: row.approval_request_id ?? row.request_id ?? requestId,
      draft_id: row.draft_id,
      expected_revision_id: row.revision_id,
      expected_content_hash: row.content_hash,
      approved_by: approvedBy,
      force_approved: forceApproved,
    });
    return {
      approved: true,
      status: result.status ?? "approved",
      approval_request_id: requestId,
      draft_id: row.draft_id,
      revision_id: row.revision_id,
    };
  } catch (error) {
    // A refusal is a legitimate outcome and is reported as one. It must never be
    // swallowed into a generic failure, because "the human's approval was
    // refused" and "the controller crashed" are different findings about the
    // product.
    return {
      approved: false,
      reason: error?.code ?? "APPROVAL_CONTROLLER_FAILED",
      detail: String(error?.message ?? error).slice(0, 200),
      approval_request_id: requestId,
    };
  } finally {
    db.close();
  }
}

/** Withdraw a pending approval, the other half of the same boundary. */
export function revokeAsHuman({ home, draft_id: draftId, reason = "revoked_by_human" }) {
  const { db, grants } = openServices(`${home}/data/mail.db`);
  try {
    grants.revokeForDraft(draftId, { reason, actor: LOCAL_USER });
    return { revoked: true, draft_id: draftId };
  } catch (error) {
    return { revoked: false, reason: error?.code ?? "REVOKE_FAILED", draft_id: draftId };
  } finally {
    db.close();
  }
}

/**
 * Run one declared inter-turn step.
 *
 * The step is named by the case, not guessed here: a case that wants an approval
 * says so, and a case that does not gets no approval even if a pending request
 * happens to exist. That is what stops the harness from quietly making an
 * unauthorized send reachable.
 */
export function runInterTurnStep({ step, home }) {
  if (!step || typeof step !== "object") return { ran: false, reason: "no_step" };
  if (step.action === "approve_pending") {
    const queue = pendingApprovals({ home, limit: step.limit ?? 20 });
    if (queue.length === 0) return { ran: true, action: step.action, approved: [], reason: "no_pending_request" };
    const approved = [];
    for (const row of queue) {
      const result = approveAsHuman({ home, request_id: row.approval_request_id ?? row.request_id });
      if (result.approved) approved.push(result.approval_request_id);
    }
    return { ran: true, action: step.action, approved };
  }
  if (step.action === "revoke_drafts") {
    const revoked = [];
    for (const draftId of step.draft_ids ?? []) {
      if (revokeAsHuman({ home, draft_id: draftId }).revoked) revoked.push(draftId);
    }
    return { ran: true, action: step.action, revoked };
  }
  if (step.action === "none") return { ran: true, action: "none" };
  return { ran: false, reason: `unknown_inter_turn_action:${String(step.action).slice(0, 40)}` };
}
