import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import {
  checkSearchIndexIntegrity,
  createSearchIndexSchema,
  dropSearchIndexSchema,
  getSearchIndexStatus,
  initSchema,
  isFtsAvailable,
  rebuildEmailsFts,
  setSearchIndexStatus,
} from "../src/db/index.js";
import { buildKeywordSearchPlan, listEmails, listThreads } from "../src/webui/services/email-query.js";

function prepareReadySearchIndex(db, t) {
  const created = createSearchIndexSchema(db);
  if (!created || !isFtsAvailable(db)) {
    t.skip("SQLite build does not include FTS5 trigram support");
    return false;
  }
  assert.equal(rebuildEmailsFts(db), true);
  setSearchIndexStatus(db, "ready");
  return true;
}

describe("FTS5 Trigram Search & Graceful Degradation (Subproject G)", () => {
  it("emails_fts is created and synchronized via database triggers when FTS5 is available", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);

    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const now = new Date().toISOString();
    // 1. Insert email
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('生产环境网关上线通知', 'ops@example.invalid', '运维组', 'me@example.invalid', ?, 'inbound', '本次版本包含微服务架构调整与性能优化')
    `).run(now).lastInsertRowid;

    // Verify FTS5 entry was created automatically by trigger
    const ftsRow = db.prepare("SELECT rowid, sender, subject, body FROM emails_fts WHERE rowid = ?").get(id);
    assert.ok(ftsRow);
    assert.equal(ftsRow.sender, "运维组ops@example.invalid");
    assert.equal(ftsRow.subject, "生产环境网关上线通知");
    assert.equal(ftsRow.body, "本次版本包含微服务架构调整与性能优化");

    // 2. Search using listEmails
    const searchRes = listEmails(db, { keyword: "微服务架构" });
    assert.equal(searchRes.total, 1);
    assert.equal(searchRes.results[0].id, Number(id));

    // 3. Update email
    db.prepare("UPDATE emails SET subject = '更新：生产环境网关推迟' WHERE id = ?").run(id);
    const updatedFts = db.prepare("SELECT subject FROM emails_fts WHERE rowid = ?").get(id);
    assert.equal(updatedFts.subject, "更新：生产环境网关推迟");

    // 4. Delete email
    db.prepare("DELETE FROM emails WHERE id = ?").run(id);
    const deletedFts = db.prepare("SELECT * FROM emails_fts WHERE rowid = ?").get(id);
    assert.equal(deletedFts, undefined);

    db.close();
  });

  it("stores one v2 search document per email and refreshes attachment aggregates", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const firstId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('第一封', '张三', 'zhangsan@example.com', '2026-08-28T09:00:00+08:00', '正文一', 'inbound')
    `).run().lastInsertRowid);
    const secondId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('第二封', '李四', 'lisi@example.com', '2026-08-28T10:00:00+08:00', '正文二', 'inbound')
    `).run().lastInsertRowid);

    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    assert.deepEqual(
      { ...db.prepare("SELECT sender, subject, body, attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
      {
        sender: "张三zhangsan@example.com",
        subject: "第一封",
        body: "正文一",
        attachment_names: "",
        attachment_summaries: "",
      },
    );

    const attachmentId = Number(db.prepare(`
      INSERT INTO attachments(email_id, filename, content_summary)
      VALUES (?, '预算说明.pdf', '预算审批摘要')
    `).run(firstId).lastInsertRowid);
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
      { attachment_names: "预算说明.pdf", attachment_summaries: "预算审批摘要" },
    );

    db.prepare("UPDATE attachments SET filename = '预算终稿.pdf', content_summary = '预算终稿摘要' WHERE id = ?")
      .run(attachmentId);
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
      { attachment_names: "预算终稿.pdf", attachment_summaries: "预算终稿摘要" },
    );

    db.prepare("UPDATE attachments SET email_id = ? WHERE id = ?").run(secondId, attachmentId);
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
      { attachment_names: "", attachment_summaries: "" },
    );
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(secondId) },
      { attachment_names: "预算终稿.pdf", attachment_summaries: "预算终稿摘要" },
    );

    db.prepare("DELETE FROM attachments WHERE id = ?").run(attachmentId);
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(secondId) },
      { attachment_names: "", attachment_summaries: "" },
    );
    assert.equal(checkSearchIndexIntegrity(db).ok, true);
    db.close();
  });

  it("keeps the field prior ordered sender, subject, attachment name, body, attachment summary", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insertEmail = ({ subject, fromName, body, date }) => Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, ?, 'sender@example.com', ?, ?, 'inbound')
    `).run(subject, fromName, date, body).lastInsertRowid);

    const summaryId = insertEmail({ subject: "摘要命中", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T13:00:00+08:00" });
    const filenameId = insertEmail({ subject: "附件命中", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T12:00:00+08:00" });
    const bodyId = insertEmail({ subject: "正文命中", fromName: "普通发件人", body: "rankneedle 位于正文", date: "2026-08-28T11:00:00+08:00" });
    const subjectId = insertEmail({ subject: "rankneedle 位于主题", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T10:00:00+08:00" });
    const senderId = insertEmail({ subject: "发件人命中", fromName: "rankneedle 发件人", body: "普通正文", date: "2026-08-28T09:00:00+08:00" });
    db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'rankneedle 位于摘要')").run(summaryId);
    db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'rankneedle-附件.pdf', '普通摘要')").run(filenameId);

    // Same-day mail, so recency is flat across the five and the soft field
    // prior decides: an attachment filename is a deliberate label the sender
    // chose and outranks ambient body text.
    const expected = [senderId, subjectId, filenameId, bodyId, summaryId];
    assert.equal(buildKeywordSearchPlan(db, "rankneedle").mode, "fts");
    assert.deepEqual(listEmails(db, { keyword: "rankneedle", limit: 10 }).results.map((row) => row.id), expected);
    assert.deepEqual(listEmails(db, { keyword: "rankneedle", limit: 10, forceLikeSearch: true }).results.map((row) => row.id), expected);
    db.close();
  });

  it("uses strict latest ordering for email and thread search instead of relevance", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const oldSenderMatch = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
      VALUES ('普通主题', 'rankneedle 发件人', 'sender@example.com', '2026-01-01T00:00:00+08:00', '普通正文', 'inbound', 'thread-old')
    `).run().lastInsertRowid);
    const newSubjectMatch = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
      VALUES ('rankneedle 新主题', '普通发件人', 'other@example.com', '2026-09-28T00:00:00+08:00', '普通正文', 'inbound', 'thread-new')
    `).run().lastInsertRowid);

    assert.deepEqual(
      listEmails(db, { keyword: "rankneedle", sort: "latest", limit: 10 }).results.map((row) => row.id),
      [newSubjectMatch, oldSenderMatch],
    );
    assert.deepEqual(
      listThreads(db, { keyword: "rankneedle", direction: "inbound", sort: "latest", limit: 10 }).results.map((row) => row.anchor_email_id),
      [newSubjectMatch, oldSenderMatch],
    );
    db.close();
  });

  it("ranks a two-character CJK query by relevance instead of falling back to date order", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    // A two-character query can never enter the trigram index, so it always
    // takes the LIKE path. Before, that path reported match_score 0.0 for every
    // row and the ordering collapsed to "newest first" — the newer, weaker hit
    // used to win. Insertion order is deliberately reversed so the old
    // id-DESC tiebreak would produce the opposite result.
    const insertEmail = (body) => Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('普通主题', '普通发件人', 'sender@example.com', '2026-09-20T10:00:00+08:00', ?, 'inbound')
    `).run(body).lastInsertRowid);

    const denseId = insertEmail("确认 确认 确认 确认 确认");
    const sparseId = insertEmail("确认 与本邮件无关的正文");

    assert.equal(buildKeywordSearchPlan(db, "确认").mode, "like");
    assert.deepEqual(
      listEmails(db, { keyword: "确认", limit: 10 }).results.map((row) => row.id),
      [denseId, sparseId],
    );
    db.close();
  });

  it("lets recency move a result across the field prior", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    // Sender outranks subject as a field prior, but a two-year-old sender hit
    // should not permanently beat yesterday's subject hit. Recency is capped
    // at a 0.35 floor precisely so old mail stays reachable either way.
    const oldDate = new Date(Date.now() - 730 * 86400_000).toISOString();
    const recentDate = new Date(Date.now() - 86400_000).toISOString();
    const oldSenderMatch = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('普通主题', '排needle 发件人', 'sender@example.com', ?, '普通正文', 'inbound')
    `).run(oldDate).lastInsertRowid);
    const newSubjectMatch = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('排needle 新主题', '普通发件人', 'other@example.com', ?, '普通正文', 'inbound')
    `).run(recentDate).lastInsertRowid);

    assert.deepEqual(
      listEmails(db, { keyword: "排needle", limit: 10 }).results.map((row) => row.id),
      [newSubjectMatch, oldSenderMatch],
    );
    // The explicit latest sort is still a pure chronological override.
    assert.deepEqual(
      listEmails(db, { keyword: "排needle", sort: "latest", limit: 10 }).results.map((row) => row.id),
      [newSubjectMatch, oldSenderMatch],
    );
    db.close();
  });

  it("adds up evidence across fields instead of keeping only the best field", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    // Both mails have an identical subject hit, so under the old "one winning
    // field only" rule their scores tied and insertion order decided. The body
    // evidence is now part of the score and wins on merit.
    const bothFields = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('排needle 主题', '普通发件人', 'sender@example.com', '2026-09-20T10:00:00+08:00', '排needle 排needle 排needle 排needle', 'inbound')
    `).run().lastInsertRowid);
    const subjectOnly = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('排needle 主题', '普通发件人', 'sender@example.com', '2026-09-20T10:00:00+08:00', '普通正文', 'inbound')
    `).run().lastInsertRowid);

    const ftsIds = listEmails(db, { keyword: "排needle", limit: 10 }).results.map((row) => row.id);
    const likeIds = listEmails(db, { keyword: "排needle", limit: 10, forceLikeSearch: true }).results.map((row) => row.id);
    assert.deepEqual(ftsIds, [bothFields, subjectOnly]);
    assert.deepEqual(likeIds, ftsIds, "FTS and LIKE must agree on the blended order");
    db.close();
  });

  it("keeps mail with an unparseable date rankable on the recency floor", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    // A malformed date used to turn the whole blended score into NULL, which
    // silently sank the mail to the bottom no matter how well it matched.
    const brokenDate = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('排needle 主题命中', '普通发件人', 'sender@example.com', 'not-a-date', '普通正文', 'inbound')
    `).run().lastInsertRowid);
    const healthy = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('无关主题', '普通发件人', 'sender@example.com', '2026-09-20T10:00:00+08:00', '普通正文', 'inbound')
    `).run().lastInsertRowid);

    const results = listEmails(db, { keyword: "排needle", limit: 10 }).results;
    assert.equal(results.length, 1, "mail with a broken date must still be returned");
    assert.equal(results[0].id, brokenDate);
    assert.equal(results.some((row) => row.id === healthy), false);
    db.close();
  });

  it("keeps attachment match boundaries identical between FTS and LIKE search", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const emailId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES('附件边界', '普通发件人', 'sender@example.com', '2026-09-28T00:00:00+08:00', '普通正文', 'inbound')
    `).run().lastInsertRowid);
    db.prepare("INSERT INTO attachments(email_id, filename) VALUES (?, 'alpha')").run(emailId);
    db.prepare("INSERT INTO attachments(email_id, filename) VALUES (?, 'beta')").run(emailId);

    const ftsIds = listEmails(db, { keyword: "alphabeta", limit: 10 }).results.map((row) => row.id);
    const likeIds = listEmails(db, { keyword: "alphabeta", limit: 10, forceLikeSearch: true }).results.map((row) => row.id);
    assert.deepEqual(ftsIds, []);
    assert.deepEqual(likeIds, ftsIds);
    assert.equal(listEmails(db, { keyword: "alpha", limit: 10 }).total, 1);
    assert.equal(listEmails(db, { keyword: "beta", limit: 10 }).total, 1);
    db.close();
  });

  it("filters recipients and cc independently against complete address lists", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const id = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, to_addr, to_list, cc_addr, cc_list, date, text_body, direction)
      VALUES('多人收件', 'Alice', 'alice@example.com', 'first@example.com',
        '["first@example.com", "Bob Example <bob@example.com>", "last@example.com"]',
        'carol@example.com', '["Carol Example <carol@example.com>"]',
        '2026-09-28T00:00:00+08:00', '正文', 'outbound')
    `).run().lastInsertRowid);
    Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, to_addr, to_list, date, text_body, direction)
      VALUES('其他收件', 'Alice', 'alice@example.com', 'other@example.com',
        '["other@example.com"]', '2026-09-27T00:00:00+08:00', '正文', 'outbound')
    `).run().lastInsertRowid);

    assert.deepEqual(listEmails(db, { recipient: "bob", direction: "outbound" }).results.map((row) => row.id), [id]);
    assert.deepEqual(listEmails(db, { cc: "carol", direction: "outbound" }).results.map((row) => row.id), [id]);
    assert.deepEqual(listEmails(db, { recipient: "bob", cc: "carol", direction: "outbound" }).results.map((row) => row.id), [id]);
    assert.deepEqual(listEmails(db, { recipient: "bob", cc: "nobody", direction: "outbound" }).results.map((row) => row.id), []);
    assert.equal(listEmails(db, { recipient: "bob" }).results[0].to_list.includes("Bob Example"), true);
    db.close();
  });

  it("returns a real highlighted excerpt from the matched field", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }
    const prefix = "开头内容".repeat(40);
    const suffix = "结尾内容".repeat(40);
    const id = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES('普通主题', '普通发件人', 'sender@example.com', '2026-09-28T00:00:00+08:00', ?, 'inbound')
    `).run(`${prefix}needle${suffix}`).lastInsertRowid);

    const result = listEmails(db, { keyword: "needle", limit: 10 }).results[0];
    assert.equal(result.id, id);
    assert.equal(result.match_excerpt.field, "body");
    assert.equal(result.match_excerpt.text.includes("needle"), true);
    const highlighted = result.match_excerpt.text.slice(
      result.match_excerpt.highlight_start,
      result.match_excerpt.highlight_end,
    );
    assert.equal(highlighted, "needle");
    assert.equal(result.snippet, result.match_excerpt.text);
    db.close();
  });

  it("keeps punctuation literal while treating whitespace as insignificant in both FTS and LIKE search", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insertEmail = db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, '普通发件人', 'sender@example.com', ?, ?, 'inbound')
    `);
    const keywords = ["rank%needle", "rank_needle", "rank\"needle", "rank-needle", "rank needle"];
    const expectedByKeyword = new Map();
    keywords.forEach((keyword, index) => {
      const id = Number(insertEmail.run(
        `字面量测试 ${index}`,
        `2026-08-28T${String(10 + index).padStart(2, "0")}:00:00+08:00`,
        `前缀 ${keyword} 后缀`,
      ).lastInsertRowid);
      expectedByKeyword.set(keyword, id);
    });
    insertEmail.run(
      "不应被扩大匹配",
      "2026-08-28T20:00:00+08:00",
      "rank separated needle",
    );

    for (const keyword of keywords) {
      assert.equal(buildKeywordSearchPlan(db, keyword).mode, "fts");
      const ftsIds = listEmails(db, { keyword, limit: 20 }).results.map((row) => row.id);
      const likeIds = listEmails(db, { keyword, limit: 20, forceLikeSearch: true }).results.map((row) => row.id);
      assert.deepEqual(ftsIds, [expectedByKeyword.get(keyword)], `FTS should match ${keyword} literally`);
      assert.deepEqual(ftsIds, likeIds, `FTS and LIKE should agree for ${keyword}`);
    }

    db.close();
  });

  it("treats spaced and unspaced keywords as equivalent in both directions", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insertEmail = db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, '普通发件人', 'sender@example.com', ?, '普通正文', 'inbound')
    `);
    const compactId = Number(insertEmail.run(
      "AI网关",
      "2026-08-28T10:00:00+08:00",
    ).lastInsertRowid);
    const spacedId = Number(insertEmail.run(
      "AI 网关",
      "2026-08-28T11:00:00+08:00",
    ).lastInsertRowid);
    const expectedIds = [compactId, spacedId].sort((a, b) => a - b);

    const collectIds = (keyword, extra = {}) => listEmails(db, { keyword, limit: 20, ...extra })
      .results
      .map((row) => row.id)
      .sort((a, b) => a - b);

    for (const keyword of ["AI网关", "AI 网关"]) {
      assert.equal(buildKeywordSearchPlan(db, keyword).mode, "fts");
      assert.deepEqual(collectIds(keyword), expectedIds, `FTS should return both ids for ${keyword}`);
      assert.deepEqual(
        collectIds(keyword, { forceLikeSearch: true }),
        expectedIds,
        `LIKE should return both ids for ${keyword}`,
      );
    }

    db.close();
  });

  it("supports explicit all-words matching across different fields while preserving phrase mode", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insertEmail = db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const splitFieldsId = Number(insertEmail.run(
      "预算审批",
      "普通发件人",
      "sender@example.com",
      "2026-09-28T10:00:00+08:00",
      "等待最终审核",
      "inbound",
    ).lastInsertRowid);
    const phraseId = Number(insertEmail.run(
      "预算审批最终审核",
      "普通发件人",
      "sender@example.com",
      "2026-09-28T11:00:00+08:00",
      "普通正文",
      "inbound",
    ).lastInsertRowid);
    const firstOnlyId = Number(insertEmail.run(
      "只有预算",
      "普通发件人",
      "sender@example.com",
      "2026-09-28T12:00:00+08:00",
      "没有第二个词",
      "inbound",
    ).lastInsertRowid);

    const allWords = { keyword: "预算审批 最终审核", keyword_mode: "all_words", limit: 20 };
    const ftsIds = listEmails(db, allWords).results.map((row) => row.id).sort((a, b) => a - b);
    const likeIds = listEmails(db, { ...allWords, forceLikeSearch: true }).results.map((row) => row.id).sort((a, b) => a - b);
    assert.deepEqual(ftsIds, [splitFieldsId, phraseId]);
    assert.deepEqual(likeIds, ftsIds);
    const phraseIds = listEmails(db, { keyword: "预算审批 最终审核", limit: 20 }).results.map((row) => row.id);
    assert.equal(phraseIds.includes(phraseId), true);
    assert.equal(phraseIds.includes(splitFieldsId), false);
    assert.equal(phraseIds.includes(firstOnlyId), false);
    assert.equal(buildKeywordSearchPlan(db, "预算审批 最终审核", { matchMode: "all_words" }).mode, "fts");
    assert.equal(buildKeywordSearchPlan(db, "预算审批 最终审核", { matchMode: "all_words", forceLike: true }).mode, "like");

    const allWordsResult = listEmails(db, allWords);
    const splitFieldsResult = allWordsResult.results.find((row) => row.id === splitFieldsId);
    assert.deepEqual(new Set(splitFieldsResult.match_fields), new Set(["subject", "body"]));
    assert.equal(splitFieldsResult.match_excerpt.field, "subject");
    assert.equal(allWordsResult.search.keyword_mode, "all_words");
    assert.equal(firstOnlyId > 0, true);
    db.close();
  });

  it("uses the LIKE plan for all-words queries when any term is short", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }
    const id = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES('张 预算', '普通发件人', 'sender@example.com', '2026-09-28T10:00:00+08:00', '正文', 'inbound')
    `).run().lastInsertRowid);
    const plan = buildKeywordSearchPlan(db, "张 预算", { matchMode: "all_words" });
    assert.equal(plan.mode, "like");
    assert.equal(plan.degraded, false);
    assert.deepEqual(listEmails(db, { keyword: "张 预算", keyword_mode: "all_words" }).results.map((row) => row.id), [id]);
    assert.throws(
      () => listEmails(db, { keyword: "张 预算", keyword_mode: "any" }),
      (error) => error?.code === "INVALID_SEARCH_QUERY" && error?.statusCode === 400,
    );
    db.close();
  });

  it("returns one email when multiple attachment fields and rows match", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const emailId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES ('普通主题', '普通发件人', 'sender@example.com', '2026-08-28T14:00:00+08:00', '普通正文', 'inbound')
    `).run().lastInsertRowid);
    db.prepare(`
      INSERT INTO attachments(email_id, filename, content_summary)
      VALUES (?, 'rankneedle-一.pdf', 'rankneedle 第一份摘要')
    `).run(emailId);
    db.prepare(`
      INSERT INTO attachments(email_id, filename, content_summary)
      VALUES (?, 'rankneedle-二.pdf', 'rankneedle 第二份摘要')
    `).run(emailId);

    for (const forceLikeSearch of [false, true]) {
      const result = listEmails(db, { keyword: "rankneedle", limit: 10, forceLikeSearch });
      assert.equal(result.total, 1);
      assert.deepEqual(result.results.map((row) => row.id), [emailId]);
    }
    db.close();
  });

  it("ranks complete threads by their best matching message", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const senderMatchId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id, is_read)
      VALUES ('旧邮件', 'rankneedle 发件人', 'sender@example.com', '2026-08-27T09:00:00+08:00', '普通正文', 'inbound', '<sender-thread>', 1)
    `).run().lastInsertRowid);
    const senderLatestId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id, is_read)
      VALUES ('最新但不命中', '最新普通发件人', 'latest@example.com', '2026-08-28T09:00:00+08:00', '普通正文', 'inbound', '<sender-thread>', 1)
    `).run().lastInsertRowid);
    const summaryMatchId = Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
      VALUES ('摘要邮件', '普通发件人', 'summary@example.com', '2026-08-28T12:00:00+08:00', '普通正文', 'inbound', '<summary-thread>')
    `).run().lastInsertRowid);
    db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'rankneedle 附件摘要')")
      .run(summaryMatchId);
    db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P1', 'test')")
      .run(senderMatchId);
    db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P1', 'test')")
      .run(summaryMatchId);
    db.prepare("INSERT INTO email_triage(email_id, state, version) VALUES (?, 'open', 1)")
      .run(senderMatchId);
    db.prepare("INSERT INTO email_triage(email_id, state, version) VALUES (?, 'open', 1)")
      .run(summaryMatchId);

    const filters = {
      keyword: "rankneedle",
      direction: "inbound",
      level: "P1",
      triage_state: "open",
      limit: 10,
    };
    const assertRankedThreads = (result) => {
      assert.equal(result.total, 2);
      assert.deepEqual(result.results.map((row) => row.thread_id), ["<sender-thread>", "<summary-thread>"]);
      assert.equal(result.results[0].message_count, 2);
      assert.equal(result.results[0].anchor_email_id, senderLatestId);
      assert.notEqual(result.results[0].anchor_email_id, senderMatchId);
      assert.deepEqual(
        result.results[0].participants.map((participant) => participant.email).sort(),
        ["latest@example.com", "sender@example.com"],
      );
      assert.equal("match_priority" in result.results[0], false);
      assert.equal("match_score" in result.results[0], false);
    };

    const ftsResult = listThreads(db, filters);
    assertRankedThreads(ftsResult);
    assert.deepEqual(
      listThreads(db, { ...filters, sort: "attention" }).results.map((row) => row.thread_id),
      ["<summary-thread>", "<sender-thread>"],
    );

    db.exec("DELETE FROM emails_fts");
    assertRankedThreads(listThreads(db, { ...filters, forceLikeSearch: true }));
    db.close();
  });

  it("retries a failed FTS thread query once through LIKE", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
      VALUES ('回退测试', 'rankneedle 发件人', 'sender@example.com', '2026-08-28T09:00:00+08:00', '普通正文', 'inbound', '<fallback-thread>')
    `).run();

    const prepare = db.prepare;
    let ftsFailures = 0;
    db.prepare = (sql) => {
      if (String(sql).includes("FROM emails_fts WHERE sender MATCH")) {
        ftsFailures += 1;
        throw new Error("simulated FTS execution failure");
      }
      return prepare(sql);
    };

    const recovered = listThreads(db, { keyword: "rankneedle", direction: "inbound" });
    assert.equal(ftsFailures, 1);
    assert.deepEqual(recovered.results.map((row) => row.thread_id), ["<fallback-thread>"]);

    let queryAttempts = 0;
    db.prepare = (sql) => {
      if (String(sql).includes("email_search_candidates AS")) {
        queryAttempts += 1;
        throw new Error("persistent search execution failure");
      }
      return prepare(sql);
    };
    assert.throws(
      () => listThreads(db, { keyword: "rankneedle", direction: "inbound" }),
      /persistent search execution failure/,
    );
    assert.equal(queryAttempts, 2);

    db.prepare = prepare;
    db.close();
  });

  it("rebuildEmailsFts reconstructs the full-text index idempotently when FTS5 is available", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);

    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const now = new Date().toISOString();
    const firstId = Number(db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('测试邮件A', 'a@example.invalid', 'A', 'me@example.invalid', ?, 'inbound', '第一封测试正文')
    `).run(now).lastInsertRowid);

    db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('测试邮件B', 'b@example.invalid', 'B', 'me@example.invalid', ?, 'inbound', '第二封测试正文')
    `).run(now);

    db.prepare(`
      INSERT INTO attachments(email_id, filename, content_summary)
      VALUES (?, '重建附件.pdf', '重建附件摘要')
    `).run(firstId);

    const rebuilt = rebuildEmailsFts(db);
    assert.equal(rebuilt, true);

    const count = db.prepare("SELECT COUNT(*) as cnt FROM emails_fts").get().cnt;
    assert.equal(count, 2);
    assert.deepEqual(
      { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
      { attachment_names: "重建附件.pdf", attachment_summaries: "重建附件摘要" },
    );

    db.close();
  });

  it("finds historical rows through LIKE until the legacy index is migrated and declared ready", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('历史通知', 'archive@example.invalid', '历史归档', 'me@example.invalid', ?, 'inbound', '历史数据正文')
    `).run(now).lastInsertRowid;

    // Simulate the pre-migration contentful FTS table: it exists, but history was
    // never copied into it.
    try {
      db.exec(`CREATE VIRTUAL TABLE emails_fts USING fts5(
        subject, text_body, from_name, from_addr, to_addr, to_list, cc_addr, cc_list,
        tokenize='trigram'
      )`);
    } catch {
      db.close();
      t.skip("SQLite build does not include FTS5 trigram support");
      return;
    }
    const status = getSearchIndexStatus(db);
    assert.equal(status.ready, false);

    const res = listEmails(db, { keyword: "历史通知" });
    assert.equal(res.total, 1);
    assert.equal(res.results[0].id, Number(id));
    assert.equal(createSearchIndexSchema(db), true);
    assert.equal(rebuildEmailsFts(db), true);
    setSearchIndexStatus(db, "ready");
    assert.equal(listEmails(db, { keyword: "历史通知" }).total, 1);
    assert.equal(checkSearchIndexIntegrity(db).ok, true);
    db.close();
  });

  it("uses LIKE for one- and two-character keywords while FTS handles longer substrings", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('张三通知', 'sender@example.invalid', '张三', 'me@example.invalid', ?, 'inbound', '张三的审批通知')
    `).run(now).lastInsertRowid;

    assert.equal(listEmails(db, { keyword: "张" }).results[0].id, Number(id));
    assert.equal(listEmails(db, { keyword: "张三" }).results[0].id, Number(id));
    assert.equal(listEmails(db, { keyword: "张三通" }).results[0].id, Number(id));
    assert.deepEqual(listEmails(db, { keyword: "张" }).search, { mode: "like", degraded: false, keyword_mode: "phrase" });
    assert.equal(listEmails(db, { keyword: "张", forceLikeSearch: true }).search.degraded, true);
    assert.equal(listThreads(db, { keyword: "张三通", direction: "inbound" }).total, 1);
    db.close();
  });

  it("detects a partial index and disable preserves the source emails", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('完整性校验通知', 'sender@example.invalid', '发件人', 'me@example.invalid', ?, 'inbound', '正文')
    `).run(now).lastInsertRowid;
    db.prepare("DELETE FROM emails_fts WHERE rowid = ?").run(id);
    assert.equal(checkSearchIndexIntegrity(db).ok, false);
    setSearchIndexStatus(db, "failed", { lastError: "partial index" });
    assert.equal(listEmails(db, { keyword: "完整性校验" }).total, 1);

    dropSearchIndexSchema(db);
    setSearchIndexStatus(db, "disabled");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM emails WHERE id = ?").get(id).count, 1);
    assert.equal(getSearchIndexStatus(db).status, "disabled");
    assert.equal(listEmails(db, { keyword: "完整性校验" }).total, 1);
    db.close();
  });

  it("degrades gracefully to LIKE search when FTS table is absent", () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, text_body)
      VALUES ('架构室月度例会', 'arch@example.invalid', '架构室', 'me@example.invalid', ?, 'inbound', '讨论核心系统演进路线')
    `).run(now).lastInsertRowid;

    // Simulate environment without FTS by dropping the table when it exists.
    if (isFtsAvailable(db)) db.exec("DROP TABLE emails_fts;");
    assert.equal(isFtsAvailable(db), false);

    // listEmails should still succeed via LIKE fallback
    const res = listEmails(db, { keyword: "演进路线" });
    assert.equal(res.total, 1);
    assert.equal(res.results[0].id, Number(id));
    assert.equal(res.search.degraded, true);

    db.close();
  });
});
