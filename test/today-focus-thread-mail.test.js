import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { getTodayFocus } from "../src/services/today-focus.js";
import { createAuditService } from "../src/workspace/audit.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createSituationService } from "../src/workspace/situations.js";

const AS_OF = "2026-09-11T10:00:00+08:00";
const NOW = "2026-09-11T02:00:00.000Z";

function fixture(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const audit = createAuditService({ db, clock: () => NOW });
  const service = createSituationService({ db, audit, clock: () => NOW });
  t.after(() => db.close());
  return { db, service };
}

function insertEmail(db, { messageId, subject, direction, threadId, date }) {
  return db.prepare(`
    INSERT INTO emails (message_id, subject, direction, thread_id, date)
    VALUES (?, ?, ?, ?, ?)
  `).run(messageId, subject, direction, threadId, date).lastInsertRowid;
}

function insertSituation(db, situationId, { reviewedInboundId = 0 } = {}) {
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, reviewed_inbound_id, created_at, updated_at)
    VALUES (?, 1, ?, '', 'P1', 'active', ?, ?, ?)
  `).run(situationId, `跟踪事项 ${situationId}`, reviewedInboundId, NOW, NOW);
}

function findReviewCard(result, situationId) {
  return result.items.find((card) => card.key === `situation:${situationId}`);
}

test("ISS-032: new inbound reply on a linked thread auto-promotes the situation to review with new_mail", (t) => {
  const { db } = fixture(t);

  const rootMail = insertEmail(db, { messageId: "root-1", subject: "项目排期", direction: "inbound", threadId: "thread-alpha", date: "2026-09-09T10:00:00+08:00" });
  insertSituation(db, "sit_thread", { reviewedInboundId: rootMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_thread", "thread-alpha", NOW);

  // Before the reply arrives: stays in tracking, no new_mail.
  const before = getTodayFocus(db, { asOf: AS_OF, section: "tracking" });
  const beforeCard = before.items.find((card) => card.key === "situation:sit_thread");
  assert.ok(beforeCard, "situation must be in tracking before the reply");
  assert.ok(!beforeCard.reasons.includes("new_mail"), "no new_mail before a reply arrives");

  // A reply lands on the linked thread without any manual association.
  const replyMail = insertEmail(db, { messageId: "reply-1", subject: "Re: 项目排期", direction: "inbound", threadId: "thread-alpha", date: "2026-09-11T09:00:00+08:00" });

  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const card = findReviewCard(review, "sit_thread");
  assert.ok(card, "situation must appear in review after a linked-thread reply");
  assert.ok(card.reasons.includes("new_mail"), `reasons must include new_mail, got ${JSON.stringify(card.reasons)}`);
  assert.equal(card.situation.latest_inbound_id, replyMail);
  assert.equal(card.situation.reviewed_inbound_id, rootMail);

  // Read-time expansion must not fabricate situation_emails rows.
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_emails").get().count, 0, "focus query must stay read-only");
});

test("ISS-032: repeated focus queries are idempotent and create no duplicate situation_emails rows", (t) => {
  const { db } = fixture(t);

  const rootMail = insertEmail(db, { messageId: "root-1", subject: "合同评审", direction: "inbound", threadId: "thread-beta", date: "2026-09-09T10:00:00+08:00" });
  insertSituation(db, "sit_idem", { reviewedInboundId: rootMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_idem", "thread-beta", NOW);
  const replyMail = insertEmail(db, { messageId: "reply-1", subject: "Re: 合同评审", direction: "inbound", threadId: "thread-beta", date: "2026-09-10T09:00:00+08:00" });

  const first = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const second = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const third = getTodayFocus(db, { asOf: AS_OF, section: "review" });

  assert.equal(first.snapshot_version, second.snapshot_version);
  assert.equal(second.snapshot_version, third.snapshot_version);
  assert.deepEqual(
    second.items.map((card) => card.key),
    third.items.map((card) => card.key),
  );
  const card = findReviewCard(second, "sit_idem");
  assert.ok(card?.reasons.includes("new_mail"));
  assert.equal(card.situation.latest_inbound_id, replyMail);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_emails").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM situation_threads WHERE situation_id = 'sit_idem'").get().count, 1);
});

test("ISS-032: mail on an unrelated thread does not trigger new_mail for the situation", (t) => {
  const { db } = fixture(t);

  const rootMail = insertEmail(db, { messageId: "root-1", subject: "预算方案", direction: "inbound", threadId: "thread-gamma", date: "2026-09-09T10:00:00+08:00" });
  insertSituation(db, "sit_unrelated", { reviewedInboundId: rootMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_unrelated", "thread-gamma", NOW);

  // New inbound mail, but on a different thread and with no shared ids.
  insertEmail(db, { messageId: "other-1", subject: "无关通知", direction: "inbound", threadId: "thread-delta", date: "2026-09-11T09:00:00+08:00" });

  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  assert.equal(findReviewCard(review, "sit_unrelated"), undefined, "unrelated thread mail must not promote the situation");

  const tracking = getTodayFocus(db, { asOf: AS_OF, section: "tracking" });
  const card = tracking.items.find((c) => c.key === "situation:sit_unrelated");
  assert.ok(card, "situation must stay in tracking");
  assert.ok(!card.reasons.includes("new_mail"));
  assert.equal(card.situation.latest_inbound_id, rootMail);
});

test("ISS-032: outbound mail on a linked thread never raises latest_inbound_id", (t) => {
  const { db } = fixture(t);

  const rootMail = insertEmail(db, { messageId: "root-1", subject: "供应商沟通", direction: "inbound", threadId: "thread-eps", date: "2026-09-09T10:00:00+08:00" });
  insertSituation(db, "sit_outbound", { reviewedInboundId: rootMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_outbound", "thread-eps", NOW);

  // My own sent reply on the same thread (higher rowid, direction=outbound).
  insertEmail(db, { messageId: "sent-1", subject: "Re: 供应商沟通", direction: "outbound", threadId: "thread-eps", date: "2026-09-11T09:30:00+08:00" });

  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  assert.equal(findReviewCard(review, "sit_outbound"), undefined, "outbound thread mail must not trigger new_mail");

  const tracking = getTodayFocus(db, { asOf: AS_OF, section: "tracking" });
  const card = tracking.items.find((c) => c.key === "situation:sit_outbound");
  assert.equal(card.situation.latest_inbound_id, rootMail);
});

test("ISS-032: review watermark advances over thread-expanded mail so new_mail clears", (t) => {
  const { db, service } = fixture(t);

  const rootMail = insertEmail(db, { messageId: "root-1", subject: "验收流程", direction: "inbound", threadId: "thread-zeta", date: "2026-09-09T10:00:00+08:00" });
  const created = service.create({
    request_id: newPublicId("req"),
    actor: "local_user",
    title: "跟踪验收流程",
    description: "",
    email_ids: [rootMail],
    thread_ids: ["thread-zeta"],
  });
  const situationId = created.situation.situation_id;

  const replyMail = insertEmail(db, { messageId: "reply-1", subject: "Re: 验收流程", direction: "inbound", threadId: "thread-zeta", date: "2026-09-11T09:00:00+08:00" });

  const review1 = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const card = findReviewCard(review1, situationId);
  assert.ok(card?.reasons.includes("new_mail"), "reply on linked thread must promote to review");
  assert.equal(card.situation.latest_inbound_id, replyMail);

  // The Today UI confirms with observed_inbound_id = latest_inbound_id; the cap
  // must cover thread-expanded mail, otherwise the situation could never leave review.
  const reviewed = service.review(situationId, {
    request_id: newPublicId("req"),
    actor: "local_user",
    expected_version: card.situation.version,
    observed_inbound_id: card.situation.latest_inbound_id,
  });
  assert.equal(reviewed.situation.reviewed_inbound_id, replyMail, "watermark must reach the thread-expanded inbound id");

  const review2 = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  assert.equal(findReviewCard(review2, situationId), undefined, "confirmed situation must leave review");
  const tracking = getTodayFocus(db, { asOf: AS_OF, section: "tracking" });
  assert.ok(tracking.items.some((c) => c.key === `situation:${situationId}`), "confirmed situation must return to tracking");
});

test("ISS-032: creating a situation with a thread link seeds the watermark over existing thread mail", (t) => {
  const { db, service } = fixture(t);

  insertEmail(db, { messageId: "root-1", subject: "历史线程", direction: "inbound", threadId: "thread-old", date: "2026-09-08T10:00:00+08:00" });
  const newerMail = insertEmail(db, { messageId: "root-2", subject: "历史线程后续", direction: "inbound", threadId: "thread-old", date: "2026-09-09T10:00:00+08:00" });

  const created = service.create({
    request_id: newPublicId("req"),
    actor: "local_user",
    title: "跟踪历史线程",
    description: "",
    email_ids: [],
    thread_ids: ["thread-old"],
  });
  assert.equal(created.situation.reviewed_inbound_id, newerMail, "creation must seed the watermark from linked thread mail");

  // Already-read thread mail must not show as new_mail right after creation.
  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  assert.equal(findReviewCard(review, created.situation.situation_id), undefined);

  // A genuinely new reply afterwards does promote it.
  const reply = insertEmail(db, { messageId: "reply-1", subject: "Re: 历史线程后续", direction: "inbound", threadId: "thread-old", date: "2026-09-11T09:00:00+08:00" });
  const review2 = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const card = findReviewCard(review2, created.situation.situation_id);
  assert.ok(card?.reasons.includes("new_mail"));
  assert.equal(card.situation.latest_inbound_id, reply);
});

test("latest_inbound_id takes the max across direct links and thread-expanded mail in both orders", (t) => {
  const { db } = fixture(t);

  // Situation A: the direct situation_emails link carries the highest id.
  const lowThreadMail = insertEmail(db, { messageId: "a-thread", subject: "低水位线程邮件", direction: "inbound", threadId: "thread-max-a", date: "2026-09-09T10:00:00+08:00" });
  const highDirectMail = insertEmail(db, { messageId: "a-direct", subject: "高水位直连邮件", direction: "inbound", threadId: null, date: "2026-09-10T10:00:00+08:00" });
  insertSituation(db, "sit_max_direct", { reviewedInboundId: lowThreadMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_max_direct", "thread-max-a", NOW);
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)").run("sit_max_direct", highDirectMail, NOW);

  // Situation B: thread-expanded mail has the highest id.
  const lowDirectMail = insertEmail(db, { messageId: "b-direct", subject: "直连低水位", direction: "inbound", threadId: null, date: "2026-09-09T12:00:00+08:00" });
  insertSituation(db, "sit_max_thread", { reviewedInboundId: lowDirectMail });
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)").run("sit_max_thread", lowDirectMail, NOW);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_max_thread", "thread-max-b", NOW);
  const highThreadMail = insertEmail(db, { messageId: "b-thread", subject: "Re: 线程高水位", direction: "inbound", threadId: "thread-max-b", date: "2026-09-11T09:00:00+08:00" });

  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const cardA = findReviewCard(review, "sit_max_direct");
  assert.ok(cardA, "direct inbound above the watermark must promote to review");
  assert.equal(cardA.situation.latest_inbound_id, highDirectMail, "direct link id must win when it is the maximum");

  const cardB = findReviewCard(review, "sit_max_thread");
  assert.ok(cardB, "thread-expanded inbound above the watermark must promote to review");
  assert.equal(cardB.situation.latest_inbound_id, highThreadMail, "thread-expanded id must win when it is the maximum");
});

test("huge linked threads exceed the old spread argument ceiling without RangeError", (t) => {
  const { db } = fixture(t);

  const BULK = 150000; // above V8's ~131k spread-argument limit that Math.max/push spread hit
  const rootMail = insertEmail(db, { messageId: "huge-root", subject: "巨型线程根", direction: "inbound", threadId: "thread-huge", date: "2026-09-08T10:00:00+08:00" });
  insertSituation(db, "sit_huge", { reviewedInboundId: rootMail });
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run("sit_huge", "thread-huge", NOW);

  db.prepare(`
    INSERT INTO emails (message_id, subject, direction, thread_id, date)
    WITH RECURSIVE cnt(x) AS (
      SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < ${BULK}
    )
    SELECT 'huge-' || x, '巨型线程回信', 'inbound', 'thread-huge', '2026-09-10T09:00:00+08:00' FROM cnt
  `).run();
  const lastId = Number(db.prepare("SELECT MAX(id) AS max_id FROM emails").get().max_id);
  assert.equal(lastId, Number(rootMail) + BULK, "bulk seed must land the highest rowid in the linked thread");

  const review = getTodayFocus(db, { asOf: AS_OF, section: "review" });
  const card = findReviewCard(review, "sit_huge");
  assert.ok(card?.reasons.includes("new_mail"), "150k-row thread must still promote via new_mail");
  assert.equal(card.situation.latest_inbound_id, lastId, "loop reduction must find the max without spreading args");
});
