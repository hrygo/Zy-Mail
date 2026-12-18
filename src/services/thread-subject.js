/**
 * Coremail conversation grouping is subject-based.
 *
 * Measured on the deployed XT5 mailbox on 2026-09-16: across 140 multi-message
 * threads returned by `mbox:listThreads` + `mbox:getThreadMessageInfos`, every
 * thread had members whose subjects agreed once the usual Re:/Fw:/转发：/
 * 回复： prefixes were stripped — zero exceptions.  Two forwards that changed
 * the subject beyond those prefixes were still absent from their target thread
 * 45-60 minutes later, while the index is generally slow to catch up (a
 * subject-preserving control forward was also absent after 5 minutes).
 *
 * The helpers here compare subjects the same way, so a reply or forward can be
 * warned about before it is sent instead of surprising the recipient with a
 * new conversation.
 */
/**
 * The only two families of prefix a mail client adds when it keeps a message in
 * its conversation, with the label we add back when a caller omits the subject.
 * Normalisation strips both families and `addThreadSubjectPrefix` adds one, so
 * a prefix cannot be recognised in one direction and forgotten in the other.
 */
const REPLY_PREFIX_TOKENS = ["re", "回复", "答复"];
const FORWARD_PREFIX_TOKENS = ["fw", "fwd", "转发", "转"];

const prefixPattern = (tokens) => new RegExp(`^(?:${tokens.join("|")})\\s*[:：]\\s*`, "iu");

export const THREAD_SUBJECT_PREFIXES = Object.freeze({
  reply: Object.freeze({ label: "Re: ", pattern: prefixPattern(REPLY_PREFIX_TOKENS) }),
  forward: Object.freeze({ label: "转发：", pattern: prefixPattern(FORWARD_PREFIX_TOKENS) }),
});

const THREAD_SUBJECT_PREFIX = prefixPattern([...REPLY_PREFIX_TOKENS, ...FORWARD_PREFIX_TOKENS]);

/** Strip repeated reply/forward prefixes and collapse presentation noise. */
export function normalizeThreadSubject(value) {
  let text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  for (let index = 0; index < 6 && THREAD_SUBJECT_PREFIX.test(text); index++) {
    text = text.replace(THREAD_SUBJECT_PREFIX, "").trim();
  }
  return text.replace(/\s+/g, " ").toLowerCase();
}

/**
 * True when the outgoing subject no longer belongs to the target's thread.
 * Returns false whenever either subject is missing: an unknown subject is not
 * evidence of drift.
 */
export function threadSubjectDrift({ targetSubject, candidateSubject } = {}) {
  const target = normalizeThreadSubject(targetSubject);
  const candidate = normalizeThreadSubject(candidateSubject);
  if (!target || !candidate) return false;
  return target !== candidate;
}

/**
 * Label a subject the way a client does when it keeps the message in its
 * thread: add the intent's prefix once.  A label of the same family is left
 * alone, so the second reply in a thread does not become "Re: Re: x"; a label
 * of the other family is kept and prefixed, which is what a client produces
 * when a reply answers a forwarded message.  Either result normalises back to
 * the target subject, which is what actually keeps the message in the thread.
 */
export function addThreadSubjectPrefix(subject, intent) {
  const text = typeof subject === "string" ? subject.trim() : "";
  const family = THREAD_SUBJECT_PREFIXES[intent];
  if (!text || !family) return null;
  return family.pattern.test(text) ? text : `${family.label}${text}`;
}
