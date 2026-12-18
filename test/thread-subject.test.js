import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { buildEmailRecord, initSchema, prepareUpsertEmail } from "../src/db/index.js";
import { draftPreviewWarnings } from "../src/services/mail-draft-preview-warnings.js";
import {
  deriveReplySubject,
  replySubjectDrift,
  subjectBreaksThreadWarning,
} from "../src/services/thread-subject-advisory.js";
import { normalizeThreadSubject, threadSubjectDrift } from "../src/services/thread-subject.js";

test("normalizeThreadSubject strips repeated reply and forward prefixes", () => {
  assert.equal(normalizeThreadSubject("关于开展季度专题学习的通知"), "关于开展季度专题学习的通知");
  assert.equal(normalizeThreadSubject("转发：关于开展季度专题学习的通知"), "关于开展季度专题学习的通知");
  assert.equal(normalizeThreadSubject("Re: 关于开展季度专题学习的通知"), "关于开展季度专题学习的通知");
  assert.equal(normalizeThreadSubject("回复：  RE: 关于开展季度专题学习的通知"), "关于开展季度专题学习的通知");
  assert.equal(normalizeThreadSubject(""), "");
  assert.equal(normalizeThreadSubject(undefined), "");
  assert.equal(normalizeThreadSubject("Topic"), "topic");
});

test("threadSubjectDrift only reports a real subject change", () => {
  assert.equal(threadSubjectDrift({
    targetSubject: "关于开展季度专题学习的通知",
    candidateSubject: "转发：关于开展季度专题学习的通知",
  }), false);
  // The 2026-09-16 probes: a marker prefix is not a recognised reply prefix, so
  // the message leaves the thread.
  assert.equal(threadSubjectDrift({
    targetSubject: "关于开展季度专题学习的通知",
    candidateSubject: "【投递机制探针】转发：关于开展季度专题学习的通知",
  }), true);
  assert.equal(threadSubjectDrift({
    targetSubject: "Quarterly review",
    candidateSubject: "Re: quarterly REVIEW",
  }), false);
  assert.equal(threadSubjectDrift({ targetSubject: null, candidateSubject: "Re: x" }), false);
  assert.equal(threadSubjectDrift({ targetSubject: "x", candidateSubject: null }), false);
});

function seedTarget(db, { apiMid = "1:target-api", subject = "关于开展季度专题学习的通知" } = {}) {
  prepareUpsertEmail(db)(buildEmailRecord({
    mid: apiMid,
    messageId: "<target@example.test>",
    subject,
    from: "Other <other@example.test>",
    fromAddr: "other@example.test",
    fromName: "Other",
    to: ["Me <me@example.test>"],
    cc: [],
    date: "2026-09-07T15:31:56+08:00",
    htmlBody: "<p>Original</p>",
    textBody: "Original",
    threadId: "<target@example.test>",
    threadSource: "provisional",
    flags: { read: true },
    attachments: [],
  }, {
    message_id: "<target@example.test>",
    source: "webui",
    direction: "inbound",
    batchId: "target",
  }));
}

test("a reply whose subject left the thread carries a preview warning", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedTarget(db);

  const drifted = draftPreviewWarnings({
    db,
    preview: {
      mode: "threaded-forward",
      reply_to: "1:target-api",
      subject: "【投递机制探针】转发：关于开展季度专题学习的通知",
    },
  });
  assert.deepEqual(drifted.map((warning) => warning.code), ["SUBJECT_BREAKS_THREAD"]);
  // The index is slow in general and the subject rule is observed, not
  // enforced: the hint must stay a possibility, never a promise about what the
  // recipient will see.
  assert.match(drifted[0].message, /可能/);

  const faithful = draftPreviewWarnings({
    db,
    preview: {
      mode: "threaded-forward",
      reply_to: "1:target-api",
      subject: "转发：关于开展季度专题学习的通知",
    },
  });
  assert.deepEqual(faithful, []);

  // A brand-new message is not a reply: nothing to compare against.
  assert.deepEqual(draftPreviewWarnings({
    db,
    preview: { mode: "new", reply_to: null, subject: "Quarterly review" },
  }), []);

  // The bare api_mid alias resolves the same target.
  assert.equal(
    draftPreviewWarnings({
      db,
      preview: { mode: "reply", reply_to: "target-api", subject: "Re: 别的主题" },
    }).length,
    1,
  );
  db.close();
});

test("an unknown reply target produces no subject claim", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  assert.deepEqual(draftPreviewWarnings({
    db,
    preview: { mode: "reply", reply_to: "1:missing-api", subject: "Re: 任意主题" },
  }), []);
  assert.deepEqual(draftPreviewWarnings({ preview: { mode: "reply", reply_to: "1:x", subject: "y" } }), []);
  db.close();
});

test("subjectBreaksThreadWarning stays silent when the subject still fits the thread", () => {
  assert.equal(subjectBreaksThreadWarning({
    targetSubject: "关于开展季度专题学习的通知",
    candidateSubject: "回复：关于开展季度专题学习的通知",
  }), null);
  assert.equal(subjectBreaksThreadWarning({ targetSubject: "x", candidateSubject: null }), null);
  assert.equal(subjectBreaksThreadWarning({}), null);
  assert.equal(subjectBreaksThreadWarning({
    targetSubject: "关于开展季度专题学习的通知",
    candidateSubject: "【标记】转发：关于开展季度专题学习的通知",
  })?.code, "SUBJECT_BREAKS_THREAD");
});

// Omitting the subject is the path that cannot drift, so the derived subject
// must always normalise back to the target: that is what keeps the reply in the
// thread, whatever the target already carried.
test("deriveReplySubject labels the target subject for the mode exactly once", () => {
  const target = "关于开展季度专题学习的通知";
  assert.equal(deriveReplySubject({ targetSubject: target, mode: "reply" }), `Re: ${target}`);
  assert.equal(deriveReplySubject({ targetSubject: target, mode: "threaded-forward" }), `转发：${target}`);

  // A label of the same family is kept, so the second reply is not "Re: Re: x".
  assert.equal(deriveReplySubject({ targetSubject: `回复：${target}`, mode: "reply" }), `回复：${target}`);
  assert.equal(deriveReplySubject({ targetSubject: `Fwd: ${target}`, mode: "threaded-forward" }), `Fwd: ${target}`);
  // A label of the other family is kept and prefixed, as a client does when a
  // reply answers a forwarded message.
  assert.equal(deriveReplySubject({ targetSubject: `转发：${target}`, mode: "reply" }), `Re: 转发：${target}`);

  assert.equal(deriveReplySubject({ targetSubject: "   ", mode: "reply" }), null);
  assert.equal(deriveReplySubject({ targetSubject: target, mode: "new" }), null);
  assert.equal(deriveReplySubject({}), null);

  for (const mode of ["reply", "threaded-forward"]) {
    for (const source of [target, `Re: ${target}`, `转发：${target}`]) {
      assert.equal(threadSubjectDrift({
        targetSubject: source,
        candidateSubject: deriveReplySubject({ targetSubject: source, mode }),
      }), false, `${mode} of ${source}`);
    }
  }
});

// The wording lived in two files before 1.15.10 narrowed it in one of them; the
// legacy `send --preview` path must import it instead of keeping a copy.
test("the subject-drift hint has exactly one source of truth", () => {
  const root = resolve(import.meta.dirname, "..");
  const shared = readFileSync(resolve(root, "src/services/thread-subject-advisory.js"), "utf8");
  const legacySend = readFileSync(resolve(root, "scripts/pipeline/send-mail.js"), "utf8");

  assert.match(shared, /Coremail 按主题归并会话/);
  assert.doesNotMatch(legacySend, /Coremail 按主题归并会话/);
  assert.match(legacySend, /draftPreviewWarnings/);
});

// The agent-facing rule is the copy that actually shapes behaviour, and it is
// the copy that kept the retracted certainty after 1.15.10 narrowed the CLI.
test("the skill never states the retracted certainty about a new conversation", () => {
  const skill = readFileSync(resolve(import.meta.dirname, "..", "skill/references/send-and-reply.md"), "utf8");

  assert.doesNotMatch(skill, /会让收件人看到一个新的会话/);
  assert.match(skill, /主题改变会被 `SUBJECT_BREAKS_THREAD` 拒绝/);
  assert.match(skill, /会话索引可能滞后/);
  assert.match(skill, /不能仅凭界面聚合结果判定回复头是否正确/);
});

test("replySubjectDrift judges replies and forwards, and stays quiet otherwise", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedTarget(db);

  assert.equal(replySubjectDrift({
    db,
    mode: "reply",
    subject: "回复：关于开展季度专题学习的通知",
    replyTo: "1:target-api",
  }), null);
  assert.equal(replySubjectDrift({
    db,
    mode: "new",
    subject: "完全不同的主题",
    replyTo: "1:target-api",
  }), null, "a deliberate new message has no thread to break");
  assert.equal(replySubjectDrift({
    db,
    mode: "threaded-forward",
    subject: "【标记】转发：关于开展季度专题学习的通知",
    replyTo: "1:target-api",
  })?.targetSubject, "关于开展季度专题学习的通知");
  // Nothing to compare against, or nothing to judge: stay silent.
  assert.equal(replySubjectDrift({ db, mode: "reply", subject: "", replyTo: "1:target-api" }), null);
  assert.equal(replySubjectDrift({ db, mode: "reply", subject: "Re: x", replyTo: "1:unknown" }), null);
  db.close();
});
