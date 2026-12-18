/**
 * Durable approval evidence for Agent sends.
 *
 * The draft state machine in `mail-draft-approval` remains the only thing that
 * decides whether a draft may be sent. This service records *who* approved
 * *which* immutable revision, so that a human decision made in the protected
 * WebUI can later be consumed exactly once by a delivery attempt — and so that
 * a restart cannot turn "approved" into "not approved" or, worse, into
 * "approved again".
 *
 * An `approval_request_id` is a locator, not a bearer token. Holding one grants
 * nothing: the row must be `approved`, unexpired, bound to the draft's current
 * revision and content hash, and the policy binding must still match.
 */
import { assertNoBlockingDelivery } from "./mail-delivery-attempts.js";
import { WorkspaceError } from "../workspace/errors.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey, isPublicId } from "../workspace/ids.js";

const MAX_ACTOR_LENGTH = 128;
const MAX_BY_LENGTH = 200;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
// Historical requests retain their purpose so they can still be reviewed.
const PURPOSES = new Set(["mcp_send", "cli_send"]);
const STATUSES = new Set(["pending", "approved", "rejected", "revoked", "expired", "consumed"]);

const SELECT = `
  SELECT request_id, draft_id, revision_id, content_hash, policy_fingerprint,
         requested_actor, purpose, status, created_at, expires_at,
         approved_at, approved_by, force_approved, consumed_delivery_id
    FROM mail_approval_requests WHERE request_id = ?
`;

function grantError(code, message, status = 409, details) {
  return new WorkspaceError(code, message, { status, details });
}

function requiredText(value, code, field, maxLength) {
  if (typeof value !== "string"
    || value.trim() === ""
    || value.length > maxLength
    || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw grantError(code, `Approval ${field} is invalid`, 400, { field });
  }
  return value.trim();
}

function normalizeRequestId(value) {
  if (!isIdempotencyKey(value, "req")) {
    // This id is chosen by the caller at preview time and handed straight back
    // for approval, so a refusal has to say what a usable value looks like.
    throw grantError(
      "APPROVAL_REQUEST_ID_INVALID",
      `Approval request ID must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
      400,
      { field: "request_id" },
    );
  }
  return value;
}

function normalizeDraftId(value) {
  if (!isPublicId(value, "dr")) {
    throw grantError("DRAFT_ID_INVALID", "Draft ID is invalid", 400, { field: "draft_id" });
  }
  return value;
}

function normalizeRevisionId(value) {
  if (!isPublicId(value, "dv")) {
    throw grantError("DRAFT_REVISION_INVALID", "Draft revision is invalid", 400, { field: "expected_revision_id" });
  }
  return value;
}

function normalizeContentHash(value, field = "expected_content_hash") {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw grantError("APPROVAL_CONTENT_HASH_INVALID", "Approval content hash is invalid", 400, { field });
  }
  return value;
}

function dateFromClock(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid approval clock value");
  return date;
}

export function createMailApprovalGrantsService({ db, clock = () => Date.now(), approvalService } = {}) {
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw new TypeError("Mail approval grants service requires db");
  }
  if (!approvalService || typeof approvalService.bindPreview !== "function"
    || typeof approvalService.confirmBinding !== "function"
    || typeof approvalService.currentPolicyBinding !== "function"
    || typeof approvalService.describeCurrentBinding !== "function") {
    throw new TypeError("Mail approval grants service requires an approval service");
  }

  function runTransaction(fn) {
    try {
      return db.transaction(fn)();
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw grantError("APPROVAL_STORE_WRITE_FAILED", "Approval request could not be stored", 503);
    }
  }

  function requestDto(row) {
    if (!row) throw grantError("APPROVAL_REQUEST_NOT_FOUND", "Approval request is not available", 404);
    return {
      approval_request_id: row.request_id,
      draft_id: row.draft_id,
      revision_id: row.revision_id,
      content_hash: row.content_hash,
      policy_fingerprint: row.policy_fingerprint,
      requested_actor: row.requested_actor,
      purpose: row.purpose,
      status: row.status,
      created_at: row.created_at,
      expires_at: row.expires_at,
      approved_at: row.approved_at,
      approved_by: row.approved_by,
      force_approved: Number(row.force_approved) === 1,
      consumed_delivery_id: row.consumed_delivery_id,
    };
  }

  function readRequest(requestId) {
    const row = db.prepare(SELECT).get(requestId);
    if (!row) {
      throw grantError("APPROVAL_REQUEST_NOT_FOUND", "Approval request is not available", 404, { request_id: requestId });
    }
    if (!STATUSES.has(row.status)) {
      throw grantError("APPROVAL_REQUEST_STATE_INVALID", "Approval request state is invalid", 409, { request_id: requestId });
    }
    return row;
  }

  function assertDraftBinding(row, { draftId, revisionId, contentHash }) {
    if (row.draft_id !== draftId || row.revision_id !== revisionId || row.content_hash !== contentHash) {
      throw grantError("APPROVAL_CONTENT_MISMATCH", "Approval request does not match the current draft revision", 409, {
        approval_request_id: row.request_id,
      });
    }
  }

  function currentBindingOrNull(draftId) {
    try {
      return approvalService.describeCurrentBinding(draftId);
    } catch (error) {
      // A draft that has been removed, or whose revision no longer parses, has
      // no current binding. That is a fact about the approval, not a failure of
      // the read, so it is reported as "not current" instead of thrown.
      if (error instanceof WorkspaceError) return null;
      throw error;
    }
  }

  /**
   * Add what the approval page needs to decide whether a click would even be
   * allowed, without loading anything the list view does not need.
   */
  function reviewProjection(dto, current, now) {
    const bindingCurrent = Boolean(current)
      && current.approval_request_id === dto.approval_request_id
      && (dto.status === "approved" ? current.approval_confirmed_at === dto.approved_at : !current.approval_confirmed_at)
      && current.revision_id === dto.revision_id
      && current.content_hash === dto.content_hash
      && current.policy_fingerprint === dto.policy_fingerprint;
    const expired = new Date(dto.expires_at).getTime() <= now.getTime();
    return {
      ...dto,
      binding_current: bindingCurrent,
      expired,
      actionable: dto.status === "pending" && bindingCurrent && !expired,
      ...(current?.blocking_delivery ? { blocking_delivery: current.blocking_delivery } : {}),
    };
  }

  /**
   * Bind a pending approval request to the draft's current revision.
   *
   * Replaying the same `request_id` returns the original request and its
   * original expiry: re-previewing must not silently extend the window a human
   * has to notice and approve.
   */
  function previewForApprovalRequest(input = {}) {
    const draftId = normalizeDraftId(input.draft_id);
    const actor = requiredText(input.actor, "APPROVAL_ACTOR_INVALID", "actor", MAX_ACTOR_LENGTH);
    const requestId = normalizeRequestId(input.request_id);
    if (input.purpose !== undefined && !PURPOSES.has(input.purpose)) {
      throw grantError("APPROVAL_PURPOSE_INVALID", "Approval purpose is invalid", 400, { field: "purpose" });
    }
    const ttlMs = input.ttl_ms;
    if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)) {
      throw grantError("DRAFT_TTL_INVALID", "Draft approval lifetime is invalid", 400, { field: "ttl_ms" });
    }
    const pinned = input.expected_revision_id !== undefined || input.expected_content_hash !== undefined;
    const expected = pinned ? {
      draftId,
      revisionId: normalizeRevisionId(input.expected_revision_id),
      contentHash: normalizeContentHash(input.expected_content_hash),
    } : null;
    return runTransaction(() => {
      const existing = db.prepare(SELECT).get(requestId);
      if (expected) {
        const current = approvalService.currentPolicyBinding(draftId);
        assertDraftBinding({ ...current, draft_id: draftId, request_id: requestId }, expected);
        if (existing) assertDraftBinding(existing, expected);
      }
      // New requests use the CLI purpose; an implicit replay preserves the
      // purpose already bound to the historical request.
      const purpose = input.purpose ?? existing?.purpose ?? "cli_send";
      if (existing) {
        if (existing.draft_id !== draftId || existing.requested_actor !== actor || existing.purpose !== purpose) {
          throw grantError("APPROVAL_REQUEST_CONFLICT", "Approval request ID was used for a different request", 409, {
            request_id: requestId,
          });
        }
        // A replay is also a preview response. Returning only the locator
        // forces the caller to issue another read just to show the user what
        // the request covers. Rebuild the same read-only projection from the
        // current binding, but keep the original expiry and status exactly.
        const current = currentBindingOrNull(draftId);
        const view = reviewProjection(requestDto(existing), current, dateFromClock(clock));
        if (!view.binding_current) return { ...view, replayed: true };
        return {
          ...view,
          content_digest: current.content_digest,
          force_required: current.force_required,
          preview: current.preview,
          confirmation_channel: "webui",
          replayed: true,
        };
      }
      const bound = approvalService.bindPreview(
        { draft_id: draftId, actor, ...(ttlMs === undefined ? {} : { ttl_ms: ttlMs }) },
        { ttlMs, approvalRequestId: requestId },
      );
      db.prepare(`INSERT INTO mail_approval_requests
        (request_id, draft_id, revision_id, content_hash, policy_fingerprint,
         requested_actor, purpose, status, created_at, expires_at, force_approved)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)`).run(
        requestId,
        draftId,
        bound.revisionId,
        bound.contentHash,
        bound.policyFingerprint,
        actor,
        purpose,
        bound.now.toISOString(),
        bound.expiresAt,
      );
      const row = db.prepare(SELECT).get(requestId);
      return {
        ...reviewProjection(requestDto(row), {
          approval_request_id: requestId,
          revision_id: bound.revisionId,
          content_hash: bound.contentHash,
          policy_fingerprint: bound.policyFingerprint,
        }, bound.now),
        content_digest: bound.contentDigest,
        force_required: bound.forceRequired,
        preview: bound.safePreview,
        confirmation_channel: "webui",
        replayed: false,
      };
    });
  }

  /**
   * Record a human approval. Only the protected WebUI route calls this.
   *
   * The domain approval and the evidence row are written in one transaction:
   * a crash cannot leave an approved draft with no evidence, nor an approved
   * evidence row for a draft the domain still considers unconfirmed.
   */
  function approveFromLocalUi(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const draftId = normalizeDraftId(input.draft_id);
    const revisionId = normalizeRevisionId(input.expected_revision_id);
    const contentHash = normalizeContentHash(input.expected_content_hash);
    const approvedBy = requiredText(input.approved_by, "APPROVAL_APPROVER_INVALID", "approved_by", MAX_BY_LENGTH);
    const forceApproved = input.force_approved === true;
    const approved = runTransaction(() => {
      const row = readRequest(requestId);
      assertDraftBinding(row, { draftId, revisionId, contentHash });
      assertNoBlockingDelivery(db, draftId);
      if (row.status !== "pending" && row.status !== "approved") {
        throw grantError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      if (new Date(row.expires_at).getTime() <= dateFromClock(clock).getTime()) {
        // Throwing here would roll the write back with the transaction, so the
        // expiry is applied on the way out instead of being lost.
        return { expired: true, approval_request_id: requestId };
      }
      const current = approvalService.currentPolicyBinding(draftId);
      if (current.revision_id !== row.revision_id || current.content_hash !== row.content_hash) {
        throw grantError("APPROVAL_CONTENT_MISMATCH", "Approval request no longer matches the draft", 409, {
          approval_request_id: requestId,
        });
      }
      if (current.policy_fingerprint !== row.policy_fingerprint) {
        throw grantError("APPROVAL_POLICY_CHANGED", "Approval no longer matches the current recipient policy", 409, {
          approval_request_id: requestId,
        });
      }
      if (row.status === "approved") return { ...requestDto(row), replayed: true };
      if (current.force_required && !forceApproved) {
        throw grantError("APPROVAL_FORCE_REQUIRED", "This recipient needs an explicit force approval", 409, {
          approval_request_id: requestId,
        });
      }
      const confirmed = approvalService.confirmBinding({
        draft_id: draftId,
        actor: approvedBy,
        force: forceApproved,
      }, { approvalRequestId: requestId });
      const changed = db.prepare(`UPDATE mail_approval_requests
        SET status = 'approved', approved_at = ?, approved_by = ?, force_approved = ?
        WHERE request_id = ? AND status = 'pending'`).run(
        confirmed.approval_confirmed_at,
        approvedBy,
        forceApproved ? 1 : 0,
        requestId,
      );
      if (Number(changed.changes) !== 1) {
        throw grantError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
        });
      }
      return { ...requestDto(db.prepare(SELECT).get(requestId)), replayed: false };
    });
    if (approved?.expired === true) {
      runTransaction(() => {
        db.prepare("UPDATE mail_approval_requests SET status = 'expired' WHERE request_id = ? AND status = 'pending'")
          .run(approved.approval_request_id);
      });
      throw grantError("APPROVAL_EXPIRED", "Approval request has expired", 409, {
        approval_request_id: approved.approval_request_id,
      });
    }
    return approved;
  }

  function rejectFromLocalUi(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const draftId = normalizeDraftId(input.draft_id);
    const approvedBy = requiredText(input.approved_by, "APPROVAL_APPROVER_INVALID", "approved_by", MAX_BY_LENGTH);
    return runTransaction(() => {
      const row = readRequest(requestId);
      if (row.draft_id !== draftId) {
        throw grantError("APPROVAL_CONTENT_MISMATCH", "Approval request does not match the draft", 409, {
          approval_request_id: requestId,
        });
      }
      if (row.status !== "pending") {
        throw grantError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      db.prepare("UPDATE mail_approval_requests SET status = 'rejected', approved_by = ? WHERE request_id = ? AND status = 'pending'")
        .run(approvedBy, requestId);
      return requestDto(db.prepare(SELECT).get(requestId));
    });
  }

  /**
   * Invalidate approvals that a later revision, a cancellation, or a policy
   * change has made unsendable. Revoking is what keeps a stale "approved" row
   * from being consumable after the content it named is gone.
   */
  function revokeForDraft(draftId, { actor, reason = "draft_changed" } = {}) {
    const id = normalizeDraftId(draftId);
    return runTransaction(() => {
      const rows = db.prepare(
        "SELECT request_id FROM mail_approval_requests WHERE draft_id = ? AND status IN ('pending','approved')",
      ).all(id);
      for (const row of rows) {
        db.prepare("UPDATE mail_approval_requests SET status = 'revoked' WHERE request_id = ? AND status IN ('pending','approved')")
          .run(row.request_id);
      }
      return { draft_id: id, revoked: rows.length, reason, actor: actor || null };
    });
  }

  /**
   * Atomically consume an approval for one delivery.
   *
   * Everything that could make the approval unusable is re-checked here rather
   * than trusted from the request that created it: the draft may have been
   * revised, cancelled or already claimed, the window may have closed, and the
   * recipient policy may have changed since the human looked at it.
   */
  function consumeForDelivery(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const draftId = normalizeDraftId(input.draft_id);
    const revisionId = normalizeRevisionId(input.revision_id);
    const contentHash = normalizeContentHash(input.content_hash, "content_hash");
    const deliveryId = input.delivery_id;
    if (!isPublicId(deliveryId, "req")) {
      throw grantError("DELIVERY_ID_INVALID", "Delivery ID is invalid", 400, { field: "delivery_id" });
    }
    const now = dateFromClock(clock);
    return runTransaction(() => {
      const row = readRequest(requestId);
      assertDraftBinding(row, { draftId, revisionId, contentHash });
      if (row.status === "consumed") {
        if (row.consumed_delivery_id !== deliveryId) {
          throw grantError("APPROVAL_ALREADY_CONSUMED", "Approval was already consumed by another delivery", 409, {
            approval_request_id: requestId,
          });
        }
        return { ...requestDto(row), replayed: true };
      }
      if (row.status !== "approved") {
        throw grantError("APPROVAL_NOT_GRANTED", "Approval has not been granted by a human", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        throw grantError("APPROVAL_EXPIRED", "Approval has expired", 409, { approval_request_id: requestId });
      }
      const current = approvalService.currentPolicyBinding(draftId);
      if (current.policy_fingerprint !== row.policy_fingerprint) {
        throw grantError("APPROVAL_POLICY_CHANGED", "Approval no longer matches the current recipient policy", 409, {
          approval_request_id: requestId,
        });
      }
      const changed = db.prepare(
        "UPDATE mail_approval_requests SET status = 'consumed', consumed_delivery_id = ? WHERE request_id = ? AND status = 'approved'",
      ).run(deliveryId, requestId);
      if (Number(changed.changes) !== 1) {
        throw grantError("APPROVAL_NOT_GRANTED", "Approval has not been granted by a human", 409, {
          approval_request_id: requestId,
        });
      }
      return { ...requestDto(db.prepare(SELECT).get(requestId)), replayed: false };
    });
  }

  /** Mark approvals that outlived their window so the UI stops offering them. */
  function expireStale(now = dateFromClock(clock)) {
    return runTransaction(() => {
      const result = db.prepare(
        "UPDATE mail_approval_requests SET status = 'expired' WHERE status IN ('pending','approved') AND expires_at <= ?",
      ).run(now.toISOString());
      return Number(result.changes);
    });
  }

  function getRequest(requestId) {
    return requestDto(db.prepare(SELECT).get(normalizeRequestId(requestId)));
  }

  /**
   * Everything one approval request looks like on the review page, including
   * the immutable revision content the human is being asked to approve.
   *
   * The preview is attached only while the request still matches the draft's
   * current revision and policy. A stale request must not be shown next to
   * content it does not cover — that is exactly the substitution this whole
   * design exists to prevent.
   */
  function describeRequest(requestId) {
    const row = readRequest(requestId);
    const current = currentBindingOrNull(row.draft_id);
    const view = reviewProjection(requestDto(row), current, dateFromClock(clock));
    if (!view.binding_current) return view;
    return {
      ...view,
      content_digest: current.content_digest,
      force_required: current.force_required,
      preview: current.preview,
      confirmation_channel: "webui",
    };
  }

  /**
   * Review metadata for every approval request on a draft.
   *
   * The list stays small on purpose: the human opens one request to see its
   * content, so the panel never has to carry a full body per row.
   */
  function listForReview(draftId) {
    const id = normalizeDraftId(draftId);
    const now = dateFromClock(clock);
    const current = currentBindingOrNull(id);
    return db.prepare("SELECT request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by, force_approved, consumed_delivery_id FROM mail_approval_requests WHERE draft_id = ? ORDER BY created_at DESC, request_id DESC")
      .all(id)
      .map((row) => reviewProjection(requestDto(row), current, now));
  }

  function listForDraft(draftId) {
    return db.prepare("SELECT request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by, force_approved, consumed_delivery_id FROM mail_approval_requests WHERE draft_id = ? ORDER BY created_at DESC, request_id DESC")
      .all(normalizeDraftId(draftId))
      .map(requestDto);
  }

  return Object.freeze({
    previewForApprovalRequest,
    approveFromLocalUi,
    rejectFromLocalUi,
    revokeForDraft,
    consumeForDelivery,
    expireStale,
    getRequest,
    describeRequest,
    listForReview,
    listForDraft,
  });
}
