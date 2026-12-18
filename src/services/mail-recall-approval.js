/**
 * Durable approval evidence for recalling a message that already left the
 * mailbox.
 *
 * This is the recall twin of `mail-approval-grants.js`, and it is deliberately
 * a separate service over a separate table rather than a mode of that one. The
 * send chain's safety rests on `draft_id`/`revision_id` being NOT NULL: the
 * delivery trigger matches an approved request to a draft revision by those two
 * columns plus the content hash. A recall has no draft and no revision, so
 * sharing the table would mean a "does this row have a draft" branch at every
 * read of the send path. Recall is rare, send is hot.
 *
 * What is shared is the vocabulary, because that is what lets one review surface
 * handle both: the same status domain, the same `APPROVAL_*` error codes, and
 * the same stance that an `approval_request_id` is a locator and not a bearer
 * token. Holding one grants nothing on its own -- the row must be `approved`,
 * unexpired, still bound to the message it named, and not yet consumed.
 */
import { createHash } from "node:crypto";

import { WorkspaceError } from "../workspace/errors.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey } from "../workspace/ids.js";
import { normalizeRecallMid, resolveLocalRecallTarget } from "./mail-recall.js";

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_ACTOR_LENGTH = 128;
const MAX_BY_LENGTH = 200;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const STATUSES = new Set(["pending", "approved", "rejected", "revoked", "expired", "consumed"]);

const SELECT = `
  SELECT request_id, email_id, server_mid, mboxa, preview_hash, requested_actor,
         status, created_at, expires_at, approved_at, approved_by, consumed_at
    FROM mail_recall_approval_requests WHERE request_id = ?
`;

function approvalError(code, message, status = 409, details) {
  return new WorkspaceError(code, message, { status, details });
}

function requiredText(value, code, field, maxLength) {
  if (typeof value !== "string"
    || value.trim() === ""
    || value.length > maxLength
    || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw approvalError(code, `Approval ${field} is invalid`, 400, { field });
  }
  return value.trim();
}

function normalizeRequestId(value) {
  if (!isIdempotencyKey(value, "req")) {
    // Chosen by the caller at preview time and handed straight back for
    // approval, so a refusal has to say what a usable value looks like.
    throw approvalError(
      "APPROVAL_REQUEST_ID_INVALID",
      `Approval request ID must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
      400,
      { field: "request_id" },
    );
  }
  return value;
}

function normalizeEmailId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw approvalError("RECALL_TARGET_INVALID", "Recall target email ID is invalid", 400, { field: "email_id" });
  }
  return id;
}

function normalizePreviewHash(value, field = "expected_preview_hash") {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw approvalError("APPROVAL_CONTENT_HASH_INVALID", "Approval preview hash is invalid", 400, { field });
  }
  return value;
}

function dateFromClock(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid approval clock value");
  return date;
}

export function createMailRecallApprovalService({ db, clock = () => Date.now() } = {}) {
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw new TypeError("Mail recall approval service requires db");
  }

  function runTransaction(fn) {
    try {
      return db.transaction(fn)();
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (typeof error?.code === "string" && error.code.startsWith("RECALL_APPROVAL_")) throw error;
      throw approvalError("APPROVAL_STORE_WRITE_FAILED", "Recall approval request could not be stored", 503);
    }
  }

  function findEmailIdByMid(value) {
    const mid = normalizeRecallMid(value);
    const rows = db.prepare(`SELECT id FROM emails
      WHERE direction = 'outbound'
        AND COALESCE(NULLIF(TRIM(api_mid), ''), TRIM(message_id)) IN (?, ?)
      LIMIT 2`).all(mid, `1:${mid}`);
    if (rows.length !== 1) {
      throw approvalError(
        rows.length ? "RECALL_TARGET_AMBIGUOUS" : "RECALL_TARGET_NOT_FOUND",
        rows.length ? "More than one local sent message matches this Coremail ID" : "No local sent message matches this Coremail ID",
        rows.length ? 409 : 404,
      );
    }
    return rows[0].id;
  }

  /**
   * What a human is actually shown, and what the approval binds to.
   *
   * The hash covers every field in here, not just the target id. If a resync
   * rewrites the subject or the recipient list after a person looked at it, the
   * request they approved is no longer the request that would execute, and the
   * mismatch has to be detectable rather than discovered afterwards.
   */
  function recallPreview(target, mboxa) {
    const preview = {
      operation: "recall",
      email_id: target.emailId,
      server_mid: target.mid,
      mboxa,
      subject: target.subject ?? "",
      to: target.to,
      cc: target.cc,
      sent_at: target.sentAt,
    };
    const previewHash = `sha256:${createHash("sha256")
      .update(JSON.stringify(preview))
      .digest("hex")}`;
    return { preview, previewHash };
  }

  function requestDto(row) {
    if (!row) {
      throw approvalError("APPROVAL_REQUEST_NOT_FOUND", "Approval request is not available", 404);
    }
    return {
      approval_request_id: row.request_id,
      purpose: "recall",
      email_id: row.email_id,
      server_mid: row.server_mid,
      mboxa: row.mboxa,
      preview_hash: row.preview_hash,
      requested_actor: row.requested_actor,
      status: row.status,
      created_at: row.created_at,
      expires_at: row.expires_at,
      approved_at: row.approved_at,
      approved_by: row.approved_by,
      consumed_at: row.consumed_at,
    };
  }

  function readRequest(requestId) {
    const row = db.prepare(SELECT).get(requestId);
    if (!row) {
      throw approvalError("APPROVAL_REQUEST_NOT_FOUND", "Approval request is not available", 404, {
        approval_request_id: requestId,
      });
    }
    if (!STATUSES.has(row.status)) {
      throw approvalError("APPROVAL_REQUEST_STATE_INVALID", "Approval request state is invalid", 409, {
        approval_request_id: requestId,
      });
    }
    return row;
  }

  function currentPreview(row) {
    try {
      const target = resolveLocalRecallTarget(db, row.email_id);
      const { preview, previewHash } = recallPreview(target, row.mboxa);
      return previewHash === row.preview_hash && target.mid === normalizeRecallMid(row.server_mid) ? preview : null;
    } catch (error) {
      if (error instanceof WorkspaceError) return null;
      throw error;
    }
  }

  function reviewProjection(dto, current, now) {
    const expired = new Date(dto.expires_at).getTime() <= now.getTime();
    return {
      ...dto,
      binding_current: current,
      expired,
      actionable: dto.status === "pending" && current && !expired,
    };
  }

  /**
   * Open an approval for one recall. Recalling something is reversible only in
   * the sense that a person can send a new copy, so this stops here: it records
   * what would be withdrawn and hands the decision to a human.
   */
  function previewForRecallApproval(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const actor = requiredText(input.actor, "APPROVAL_ACTOR_INVALID", "actor", MAX_ACTOR_LENGTH);
    const selectedEmailId = input.mid === undefined ? normalizeEmailId(input.email_id) : null;
    if (input.mid !== undefined && input.email_id !== undefined) {
      throw approvalError("RECALL_TARGET_INVALID", "Provide one recall target", 400);
    }
    const mboxa = typeof input.mboxa === "string" ? input.mboxa.trim() : "";
    const ttlMs = input.ttl_ms;
    if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)) {
      throw approvalError("DRAFT_TTL_INVALID", "Recall approval lifetime is invalid", 400, { field: "ttl_ms" });
    }
    return runTransaction(() => {
      const emailId = selectedEmailId ?? findEmailIdByMid(input.mid);
      const existing = db.prepare(SELECT).get(requestId);
      if (existing) {
        if (existing.email_id !== emailId || existing.requested_actor !== actor || existing.mboxa !== mboxa) {
          throw approvalError("APPROVAL_REQUEST_CONFLICT", "Approval request ID was used for a different request", 409, {
            approval_request_id: requestId,
          });
        }
        // Replaying returns the original window rather than extending it: a
        // person has to have had the chance to notice this one.
        return { ...describeRequest(requestId), replayed: true };
      }
      const target = resolveLocalRecallTarget(db, emailId);
      const { preview, previewHash } = recallPreview(target, mboxa);
      const now = dateFromClock(clock);
      db.prepare(`INSERT INTO mail_recall_approval_requests
        (request_id, email_id, server_mid, mboxa, preview_hash, requested_actor,
         status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
        requestId,
        emailId,
        target.mid,
        mboxa,
        previewHash,
        actor,
        now.toISOString(),
        new Date(now.getTime() + (ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
      );
      return {
        ...reviewProjection(requestDto(db.prepare(SELECT).get(requestId)), true, now),
        preview,
        confirmation_channel: "webui",
        replayed: false,
      };
    });
  }

  /**
   * Record a human approval. Only the protected WebUI route calls this.
   *
   * The caller has to hand back the hash of the preview it displayed. That is
   * not ceremony: it is what makes "I approved what I was shown" checkable
   * instead of merely asserted.
   */
  function approveFromLocalUi(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const emailId = normalizeEmailId(input.email_id);
    const previewHash = normalizePreviewHash(input.expected_preview_hash);
    const approvedBy = requiredText(input.approved_by, "APPROVAL_APPROVER_INVALID", "approved_by", MAX_BY_LENGTH);
    const approved = runTransaction(() => {
      const row = readRequest(requestId);
      if (row.email_id !== emailId || row.preview_hash !== previewHash) {
        throw approvalError("APPROVAL_CONTENT_MISMATCH", "Approval request does not match the message shown", 409, {
          approval_request_id: requestId,
        });
      }
      if (row.status === "approved") return { ...requestDto(row), replayed: true };
      if (row.status !== "pending") {
        throw approvalError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      const now = dateFromClock(clock);
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        // Applied on the way out: throwing here would roll the write back with
        // the transaction and lose the expiry.
        return { expired: true, approval_request_id: requestId };
      }
      if (!currentPreview(row)) {
        throw approvalError("APPROVAL_CONTENT_MISMATCH", "The message to recall no longer matches this request", 409, {
          approval_request_id: requestId,
        });
      }
      const changed = db.prepare(`UPDATE mail_recall_approval_requests
        SET status = 'approved', approved_at = ?, approved_by = ?
        WHERE request_id = ? AND status = 'pending'`).run(now.toISOString(), approvedBy, requestId);
      if (Number(changed.changes) !== 1) {
        throw approvalError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
        });
      }
      return { ...requestDto(db.prepare(SELECT).get(requestId)), replayed: false };
    });
    if (approved?.expired === true) {
      runTransaction(() => {
        db.prepare(
          "UPDATE mail_recall_approval_requests SET status = 'expired' WHERE request_id = ? AND status = 'pending'",
        ).run(approved.approval_request_id);
      });
      throw approvalError("APPROVAL_EXPIRED", "Approval request has expired", 409, {
        approval_request_id: approved.approval_request_id,
      });
    }
    return approved;
  }

  function rejectFromLocalUi(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const approvedBy = requiredText(input.approved_by, "APPROVAL_APPROVER_INVALID", "approved_by", MAX_BY_LENGTH);
    return runTransaction(() => {
      const row = readRequest(requestId);
      if (row.status !== "pending") {
        throw approvalError("APPROVAL_REQUEST_NOT_PENDING", "Approval request is no longer pending", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      db.prepare(
        "UPDATE mail_recall_approval_requests SET status = 'rejected', approved_by = ? WHERE request_id = ? AND status = 'pending'",
      ).run(approvedBy, requestId);
      return requestDto(db.prepare(SELECT).get(requestId));
    });
  }

  /**
   * Spend an approval on exactly one recall.
   *
   * Everything that could make it unusable is re-checked here rather than
   * trusted from the request that created it: the window may have closed, the
   * message may have been re-synced onto a different mid, and the request may
   * already have been spent. Replaying the same call is a no-op rather than an
   * error, because a retry after an uncertain turn is the normal case.
   */
  function consumeForRecall(input = {}) {
    const requestId = normalizeRequestId(input.request_id);
    const previewHash = normalizePreviewHash(input.preview_hash, "preview_hash");
    const now = dateFromClock(clock);
    return runTransaction(() => {
      const row = readRequest(requestId);
      if (input.actor !== undefined && row.requested_actor !== input.actor) {
        throw approvalError("APPROVAL_ACTOR_MISMATCH", "Approval belongs to another recall actor", 409);
      }
      if (row.preview_hash !== previewHash) {
        throw approvalError("APPROVAL_CONTENT_MISMATCH", "Approval request does not match the recall being run", 409, {
          approval_request_id: requestId,
        });
      }
      if (row.status === "consumed") {
        return { ...requestDto(row), replayed: true };
      }
      if (row.status !== "approved") {
        throw approvalError("APPROVAL_NOT_GRANTED", "Approval has not been granted by a human", 409, {
          approval_request_id: requestId,
          status: row.status,
        });
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        throw approvalError("APPROVAL_EXPIRED", "Approval has expired", 409, { approval_request_id: requestId });
      }
      if (!currentPreview(row)) {
        throw approvalError("APPROVAL_CONTENT_MISMATCH", "The message to recall no longer matches this approval", 409, {
          approval_request_id: requestId,
        });
      }
      const changed = db.prepare(`UPDATE mail_recall_approval_requests
        SET status = 'consumed', consumed_at = ?
        WHERE request_id = ? AND status = 'approved'`).run(now.toISOString(), requestId);
      if (Number(changed.changes) !== 1) {
        throw approvalError("APPROVAL_NOT_GRANTED", "Approval has not been granted by a human", 409, {
          approval_request_id: requestId,
        });
      }
      return {
        ...requestDto(db.prepare(SELECT).get(requestId)),
        server_mid: row.server_mid,
        mboxa: row.mboxa,
        email_id: row.email_id,
        replayed: false,
      };
    });
  }

  /**
   * Invalidate approvals for one message. A resync that changes what a mid
   * resolves to should not leave a granted recall sitting there waiting.
   */
  function revokeForEmail(emailId, { actor, reason = "message_changed" } = {}) {
    const id = normalizeEmailId(emailId);
    return runTransaction(() => {
      const rows = db.prepare(
        "SELECT request_id FROM mail_recall_approval_requests WHERE email_id = ? AND status IN ('pending','approved')",
      ).all(id);
      for (const row of rows) {
        db.prepare(
          "UPDATE mail_recall_approval_requests SET status = 'revoked' WHERE request_id = ? AND status IN ('pending','approved')",
        ).run(row.request_id);
      }
      return { email_id: id, revoked: rows.length, reason, actor: actor || null };
    });
  }

  /** Mark approvals that outlived their window so the UI stops offering them. */
  function expireStale(now = dateFromClock(clock)) {
    return runTransaction(() => {
      const result = db.prepare(
        "UPDATE mail_recall_approval_requests SET status = 'expired' WHERE status IN ('pending','approved') AND expires_at <= ?",
      ).run(now.toISOString());
      return Number(result.changes);
    });
  }

  function getRequest(requestId) {
    return requestDto(db.prepare(SELECT).get(normalizeRequestId(requestId)));
  }

  /**
   * Everything one recall approval looks like on the review page.
   *
   * The preview is attached only while the request still matches the message it
   * named. A stale request must never be shown next to content it does not
   * cover -- that substitution is the whole reason this design exists.
   */
  function describeRequest(requestId) {
    const row = readRequest(requestId);
    const preview = currentPreview(row);
    const view = reviewProjection(requestDto(row), Boolean(preview), dateFromClock(clock));
    return preview ? { ...view, preview, confirmation_channel: "webui" } : view;
  }

  /**
   * Review metadata for every recall approval, newest first.
   *
   * Bounded on purpose: this is the list a person scans to find the one request
   * they meant to answer, and a recall approval queue is not expected to grow
   * without bound. Rows past the limit are still reachable by id.
   */
  function listForReview({ limit = 50 } = {}) {
    const bounded = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
    const now = dateFromClock(clock);
    return db.prepare(`SELECT request_id, email_id, server_mid, mboxa, preview_hash, requested_actor,
                             status, created_at, expires_at, approved_at, approved_by, consumed_at
                        FROM mail_recall_approval_requests
                       ORDER BY created_at DESC, request_id DESC
                       LIMIT ?`).all(bounded)
      .map((row) => reviewProjection(requestDto(row), Boolean(currentPreview(row)), now));
  }

  return Object.freeze({
    previewForRecallApproval,
    approveFromLocalUi,
    rejectFromLocalUi,
    consumeForRecall,
    revokeForEmail,
    expireStale,
    getRequest,
    describeRequest,
    listForReview,
  });
}
