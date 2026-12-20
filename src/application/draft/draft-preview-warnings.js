/**
 * Preview-time advisories for a local mail draft (application layer).
 *
 * These warnings never block a send; they exist so a caller can fix a message
 * before it leaves, instead of discovering the problem from the recipient's
 * mailbox afterwards.
 */
/**
 * Warnings for one draft preview payload (`data.preview` of `draft preview`).
 * A reply or forward whose subject left the target thread would be shown to
 * the recipient as a separate conversation, because Coremail groups by
 * subject.
 *
 * `replySubjectDrift` (thread lookup) and `subjectBreaksThreadWarning` (pure
 * wording) are injected by the legacy facade so this module stays dependency
 * free.
 */
export function collectDraftPreviewWarnings({ db, preview } = {}, { replySubjectDrift, subjectBreaksThreadWarning } = {}) {
  if (!db || typeof db.prepare !== "function") return [];
  if (typeof replySubjectDrift !== "function" || typeof subjectBreaksThreadWarning !== "function") {
    throw new TypeError("collectDraftPreviewWarnings requires the thread-subject advisory collaborators");
  }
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
