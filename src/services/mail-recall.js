/**
 * Withdrawing a message that already left the mailbox.
 *
 * The shared recall service decides what gets withdrawn and how the server is
 * asked, including the durable human-approval path used by the CLI.
 *
 * The ordering here is the whole safety argument. The approval is spent before
 * the server is contacted, never after: a crash in the gap then leaves a spent
 * approval and no recall, which is recoverable, rather than an unspent approval
 * and an unknown remote state, which is not.
 */
import { WorkspaceError } from "../workspace/errors.js";

function recallError(code, message, status = 409, details) {
  return new WorkspaceError(code, message, { status, details });
}

/** Coremail prefixes mids with `1:` on the wire but stores some without it. */
export function normalizeRecallMid(value) {
  return typeof value === "string" ? value.trim().replace(/^1:/u, "") : "";
}

function addressList(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry).trim()).filter(Boolean);
  if (typeof value !== "string" || value.trim() === "") return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return addressList(parsed);
  } catch {
    // Older cache rows store addresses as a delimited string.
  }
  return value.split(/[;,]/u).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Resolve a local message id to the thing the server can actually be asked
 * about.
 *
 * `api_mid` is preferred because it is what Coremail issued; `message_id` is the
 * fallback for older rows, which is also why the database trigger on
 * `mail_recall_approval_requests` compares against the same pair. If the two
 * ever disagree, the mismatch is caught at approval time rather than becoming a
 * recall aimed at the wrong message.
 */
export function resolveLocalRecallTarget(db, emailId) {
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw recallError("RECALL_TARGET_INVALID", "Recall target email ID is invalid", 400, { field: "email_id" });
  }
  const row = db.prepare(
    "SELECT id, api_mid, message_id, subject, to_list, to_addr, cc_list, cc_addr, date, direction FROM emails WHERE id = ?",
  ).get(id);
  if (!row) {
    throw recallError("RECALL_TARGET_NOT_FOUND", "The message to recall is not in the local mailbox", 404, {
      email_id: id,
    });
  }
  if (row.direction !== "outbound") {
    throw recallError("RECALL_TARGET_NOT_SENT", "Only a message this mailbox sent can be recalled", 409, {
      email_id: id,
      direction: row.direction,
    });
  }
  const apiMid = normalizeRecallMid(row.api_mid);
  const mid = apiMid || normalizeRecallMid(row.message_id);
  if (!mid || (!apiMid && /^<.*>$/u.test(mid))) {
    throw recallError(
      "RECALL_TARGET_NO_MID",
      "The message has no Coremail ID, so the server cannot be asked to recall it",
      409,
      { email_id: id },
    );
  }
  const to = addressList(row.to_list);
  const cc = addressList(row.cc_list);
  return { mid, emailId: row.id, subject: row.subject || null,
    to: to.length ? to : addressList(row.to_addr), cc: cc.length ? cc : addressList(row.cc_addr), sentAt: row.date || null };
}

/**
 * Ask Coremail to withdraw one message.
 *
 * The per-recipient numeric statuses are passed through rather than collapsed
 * into a boolean: they differ by deployment and the UI's labels do not map onto
 * them, so a caller that wants to know whether a particular person got it back
 * has to be able to see the raw value.
 */
export async function recallMessageWithSession({ session, mid, mboxa = "" }) {
  const normalizedMid = normalizeRecallMid(mid);
  if (!normalizedMid) {
    throw recallError("RECALL_TARGET_NO_MID", "The message has no Coremail ID to recall", 400, { field: "mid" });
  }
  if (!session || typeof session.recallMessage !== "function") {
    throw new TypeError("recallMessageWithSession requires a session that can recall");
  }
  const result = await session.recallMessage(normalizedMid, mboxa || "");
  return {
    status: "recalled",
    mid: normalizedMid,
    recipients: Array.isArray(result?.recipients) ? result.recipients : [],
  };
}

/**
 * Spend an approval and withdraw the message it named.
 *
 * The caller gets three possible endings, and the difference between the last
 * two is the whole point:
 *
 *   - `recalled`         the server answered, and the per-recipient statuses are
 *                        in `recipients`.
 *   - `recall_unverified` the approval was spent but the server never answered.
 *                        This is not a failure: the recall may well have
 *                        happened, and reporting it as "failed" would invite the
 *                        one action that makes it worse.
 *   - throws             nothing was spent. The approval is still there to be
 *                        spent once the cause is dealt with.
 *
 * `preview_hash` must be the caller's own copy, taken from the preview it
 * received. Re-reading it from the row here and handing it straight back to the
 * check that compares against that same row would be circular: it could never
 * fail, and would look like a guard while guarding nothing.
 */
export async function recallWithApproval({
  approvals,
  sessionFactory,
  request_id: approvalRequestId,
  preview_hash: previewHash,
  actor,
}) {
  if (!approvals || typeof approvals.consumeForRecall !== "function") {
    throw new TypeError("recallWithApproval requires a recall approval service");
  }
  if (typeof sessionFactory !== "function") {
    throw new TypeError("recallWithApproval requires a session factory");
  }
  // Spent first. The alternative orders these two so that a crash leaves an
  // approval nobody can explain and a recall whose outcome nobody knows.
  const approval = approvals.consumeForRecall({
    request_id: approvalRequestId,
    preview_hash: previewHash,
    actor,
  });
  if (approval.replayed) throw new RecallUnverifiedError({ ...approval, replayed: true });
  // And opened only after that succeeds. A caller with no valid approval must
  // not be able to make this product read its profile, touch a credential
  // store or launch a browser by asking for a recall that was always going to
  // be refused -- so the session is a factory, not a session, and evaluating it
  // eagerly would have put that cost back in front of the check.
  let session;
  try {
    session = await sessionFactory();
  } catch {
    throw recallError("RECALL_SESSION_UNAVAILABLE", "Run a new preview after restoring the Coremail session. This approval was consumed before the recall call.", 503, {
      approval_request_id: approval.approval_request_id,
      email_id: approval.email_id,
    });
  }
  try {
    const recalled = await recallMessageWithSession({
      session,
      mid: approval.server_mid,
      mboxa: approval.mboxa,
    });
    return {
      ...recalled,
      approval_request_id: approval.approval_request_id,
      email_id: approval.email_id,
    };
  } catch (error) {
    throw new RecallUnverifiedError({
      approval_request_id: approval.approval_request_id,
      email_id: approval.email_id,
      server_mid: approval.server_mid,
      cause: error,
    });
  }
}

/**
 * The recall may or may not have reached the server. Deliberately its own error
 * type: a caller that catches this must not treat it as "it did not happen".
 */
export class RecallUnverifiedError extends Error {
  constructor({ approval_request_id: approvalRequestId, email_id: emailId, server_mid: serverMid, cause, replayed = false }) {
    super(replayed
      ? "This approval was consumed. Check the original recall in Coremail before making another request."
      : "Coremail did not confirm the recall outcome. Check the original recall before making another request.");
    this.name = "RecallUnverifiedError";
    this.code = "RECALL_UNVERIFIED";
    this.status = 502;
    this.details = {
      approval_request_id: approvalRequestId,
      email_id: emailId,
      server_mid: serverMid,
      safe_error_code: "RECALL_UNVERIFIED",
      replayed,
    };
    this.cause = cause;
  }
}
