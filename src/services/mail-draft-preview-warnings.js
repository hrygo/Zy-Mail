/**
 * Preview-time advisories for a local mail draft.
 *
 * These warnings never block a send; they exist so a caller can fix a message
 * before it leaves, instead of discovering the problem from the recipient's
 * mailbox afterwards.
 */
import { lookupTargetSubject, replySubjectDrift, subjectBreaksThreadWarning } from "./thread-subject-advisory.js";

/**
 * Warnings for one draft preview payload (`data.preview` of `draft preview`).
 * A reply or forward whose subject left the target thread would be shown to
 * the recipient as a separate conversation, because Coremail groups by
 * subject (see ./thread-subject.js).
 */
export function draftPreviewWarnings({ db, preview } = {}) {
  if (!db || typeof db.prepare !== "function") return [];
  const drift = replySubjectDrift({
    db,
    mode: preview?.mode,
    subject: preview?.subject,
    replyTo: preview?.reply_to,
  });
  if (!drift) return [];
  const warning = subjectBreaksThreadWarning({
    targetSubject: drift.targetSubject,
    candidateSubject: drift.candidateSubject,
  });
  return warning ? [warning] : [];
}
