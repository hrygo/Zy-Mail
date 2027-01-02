/**
 * The one place that decides whether a reply or forward still belongs to its
 * target's conversation, and the one place that words the consequence.
 *
 * Coremail groups conversations by subject (see ./thread-subject.js for the
 * measurement), and our own view of the server thread index lags delivery by an
 * unbounded amount, so a subject the caller retyped cannot be treated as a
 * cosmetic difference: it decides which conversation the recipient sees.  Both
 * the advisory (`draft preview`, `send --preview`) and the refusals at draft
 * creation and delivery read the wording and the lookup from here, so the two
 * surfaces cannot drift apart the way they did before 1.15.11.
 */
import { addThreadSubjectPrefix, threadSubjectDrift } from "../domain/draft/thread-subject.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";

export const SUBJECT_BREAKS_THREAD = "SUBJECT_BREAKS_THREAD";

// A reply or forward whose target this machine has not synced cannot inherit a
// subject: the caller has to supply the original one, so say which read does.
export const REPLY_SUBJECT_REQUIRED = "REPLY_SUBJECT_REQUIRED";
export const REPLY_SUBJECT_REQUIRED_MESSAGE = "本机没有这封原邮件的主题，无法自动继承 subject：请显式传入原主题（只在前面加 Re:/回复：/转发：即可被识别为同一会话），或先用 zy-mail query show <mail_id> --agent-json 读到原主题后再传。";

// The index lag is observed, not guaranteed: never promise what the recipient
// will see.  See ISS-048 C17 and the 1.15.10 probe.
const THREAD_INDEX_NOTE = "收件人可能看到一个新的会话，服务端会话索引也可能长期查不到这封";
const KEEP_THREAD_REMEDY = "如需保持同一会话，请沿用原主题（只在前面加 Re:/回复：/转发：）";

export const SUBJECT_BREAKS_THREAD_MESSAGE = `本封主题已离开原邮件线程主题（Coremail 按主题归并会话）：${THREAD_INDEX_NOTE}。${KEEP_THREAD_REMEDY}。`;
export const SUBJECT_BREAKS_THREAD_REFUSED = `回复或转发的主题必须沿用原邮件主题（Coremail 按主题归并会话）：${THREAD_INDEX_NOTE}。保持同一会话只需在原主题前加 Re:/回复：/转发：；确需另起会话请改用 mode: "new"。`;

/** Which prefix family each reply-like mode adds when the subject is omitted. */
const MODE_INTENT = Object.freeze({ reply: "reply", "threaded-forward": "forward" });
const REPLY_MODES = new Set(Object.keys(MODE_INTENT));

export function canInheritDraftSubject(mode) {
  return REPLY_MODES.has(mode);
}

/**
 * The subject a reply or forward carries when the caller omits it: the target's
 * subject, labelled for the mode.  Callers that retype the subject are the
 * observed source of drift (ISS-048 C17), so the shortest correct call is the
 * one that never types it.  Null when the mode is not a reply, or when the
 * target subject is unknown and nothing can be inherited.
 */
export function deriveReplySubject({ targetSubject, mode } = {}) {
  const intent = MODE_INTENT[mode];
  if (!intent) return null;
  return addThreadSubjectPrefix(targetSubject, intent);
}

/** Same, reading the target's subject from the local mailbox when unnamed. */
export function deriveReplySubjectFromTarget({ db, mode, replyTo, targetSubject } = {}) {
  if (!canInheritDraftSubject(mode)) return null;
  const target = typeof targetSubject === "string" && targetSubject.trim()
    ? targetSubject
    : lookupTargetSubject(db, replyTo);
  return deriveReplySubject({ targetSubject: target, mode });
}

/** Look up the replied-to subject the same way local thread settling does. */
export function lookupTargetSubject(db, apiMid) {
  if (!db || typeof db.prepare !== "function") return null;
  const raw = String(apiMid || "").trim();
  if (!raw) return null;
  const bare = raw.replace(/^\d+:/, "");
  const spamFilter = isAgentHandoffCaller() ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";
  const row = db.prepare(`
    SELECT e.subject
      FROM emails e
     WHERE (
       e.api_mid = ?
       OR e.api_mid = ?
       OR (instr(e.api_mid, ':') > 0 AND substr(e.api_mid, instr(e.api_mid, ':') + 1) = ?)
     )${spamFilter}
     ORDER BY e.id ASC
     LIMIT 1
  `).get(raw, bare, bare);
  return typeof row?.subject === "string" && row.subject.trim() ? row.subject : null;
}

/**
 * The only drift that matters: a reply or forward whose subject left its target
 * thread.  Returns null when the subject is still in-thread — or when the target
 * subject is unknown locally, because then nothing can be judged here and the
 * caller's own preview is the last line of defence.
 */
export function replySubjectDrift({ db, mode, subject, replyTo, targetSubject } = {}) {
  if (!canInheritDraftSubject(mode)) return null;
  const candidate = typeof subject === "string" ? subject.trim() : "";
  if (!candidate) return null;
  // A caller that already read the target from the server can pass its subject
  // in; that is the only way to judge a target this machine has not synced yet.
  const target = typeof targetSubject === "string" && targetSubject.trim()
    ? targetSubject
    : lookupTargetSubject(db, replyTo);
  if (!target) return null;
  if (!threadSubjectDrift({ targetSubject: target, candidateSubject: candidate })) return null;
  return { targetSubject: target, candidateSubject: candidate };
}

/** The advisory shared by every preview surface; null when the subject fits. */
export function subjectBreaksThreadWarning({ targetSubject, candidateSubject } = {}) {
  if (!threadSubjectDrift({ targetSubject, candidateSubject })) return null;
  return { code: SUBJECT_BREAKS_THREAD, message: SUBJECT_BREAKS_THREAD_MESSAGE };
}
