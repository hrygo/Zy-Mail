import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { createSearchIndexSchema, initSchema, rebuildEmailsFts, setSearchIndexStatus } from "../src/db/index.js";

function runQuery(home, command, args) {
  const result = spawnSync(process.execPath, [
    join(process.cwd(), "scripts", "pipeline", "query-emails.js"),
    command,
    ...args,
  ], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("query search finds historical and short-keyword matches through the shared search plan", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-query-search-"));
  const dbPath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(dbPath);
    initSchema(db);
    db.prepare(`
      INSERT INTO emails(subject, from_addr, date, text_body, direction)
      VALUES ('张三通知', 'archive@example.com', '2026-08-27T09:00:00+08:00', '历史正文', 'inbound')
    `).run();
    if (createSearchIndexSchema(db)) {
      assert.equal(rebuildEmailsFts(db), true);
      setSearchIndexStatus(db, "ready");
    }
    db.close();

    for (const keyword of ["历史正文", "张三"]) {
      const json = runQuery(home, "search", ["--keyword", keyword]);
      assert.equal(json.count, 1);
      assert.equal(json.results[0].subject, "张三通知");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query search exposes explicit all-words mode without changing phrase defaults", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-query-keyword-mode-"));
  const dbPath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(dbPath);
    initSchema(db);
    const insert = db.prepare(`
      INSERT INTO emails(subject, from_addr, date, text_body, direction)
      VALUES (?, 'sender@example.com', ?, ?, 'inbound')
    `);
    const splitId = Number(insert.run("预算审批", "2026-08-28T10:00:00+08:00", "等待最终审核").lastInsertRowid);
    insert.run("只有预算", "2026-08-28T11:00:00+08:00", "没有第二个词");
    insert.run("预算审批最终审核", "2026-08-28T12:00:00+08:00", "连续正文");
    if (createSearchIndexSchema(db)) {
      assert.equal(rebuildEmailsFts(db), true);
      setSearchIndexStatus(db, "ready");
    }
    db.close();

    const phrase = runQuery(home, "search", ["--keyword", "预算审批 最终审核"]);
    assert.equal(phrase.count, 1);
    assert.equal(phrase.search.keyword_mode, "phrase");

    const allWords = runQuery(home, "search", [
      "--keyword", "预算审批 最终审核",
      "--keyword-mode", "all_words",
    ]);
    // Both tokens in one subject outranks the same tokens split across a
    // subject and a body: field evidence is now summed with weights instead of
    // collapsed to a single winning field.
    assert.deepEqual(allWords.results.map((row) => row.id), [3, splitId]);
    assert.equal(allWords.search.keyword_mode, "all_words");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query search strictly ranks five fields and deduplicates multi-field attachment matches", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-query-ranking-"));
  const dbPath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(dbPath);
    initSchema(db);
    const insertEmail = ({ subject, fromName, body, date }) => Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, to_addr, date, text_body, direction)
      VALUES (?, ?, 'sender@example.com', 'recipient@example.com', ?, ?, 'inbound')
    `).run(subject, fromName, date, body).lastInsertRowid);

    const summaryId = insertEmail({
      subject: "摘要",
      fromName: "普通发件人",
      body: "普通正文",
      date: "2026-08-28T13:00:00+08:00",
    });
    const filenameId = insertEmail({
      subject: "附件",
      fromName: "普通发件人",
      body: "普通正文",
      date: "2026-08-28T12:00:00+08:00",
    });
    const bodyId = insertEmail({
      subject: "正文",
      fromName: "普通发件人",
      body: "rankneedle 正文",
      date: "2026-08-28T11:00:00+08:00",
    });
    const subjectId = insertEmail({
      subject: "rankneedle 主题",
      fromName: "普通发件人",
      body: "普通正文",
      date: "2026-08-28T10:00:00+08:00",
    });
    const senderId = insertEmail({
      subject: "发件人",
      fromName: "rankneedle 发件人",
      body: "普通正文",
      date: "2026-08-28T09:00:00+08:00",
    });
    db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'rankneedle 摘要')")
      .run(summaryId);
    db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'rankneedle.pdf', '普通摘要')")
      .run(filenameId);
    for (const id of [summaryId, filenameId, bodyId, subjectId, senderId]) {
      db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P1', 'test')").run(id);
    }

    if (createSearchIndexSchema(db)) {
      assert.equal(rebuildEmailsFts(db), true);
      setSearchIndexStatus(db, "ready");
    }
    db.close();

    // Same-day mail, so recency is flat and the soft field prior decides: an
    // attachment filename is a deliberate label and outranks ambient body text.
    const expected = [senderId, subjectId, filenameId, bodyId, summaryId];
    const ranked = runQuery(home, "search", [
      "--keyword", "rankneedle",
      "--from", "sender@example.com",
      "--to", "recipient@example.com",
      "--since", "2026-08-28",
      "--until", "2026-08-28",
      "--level", "P1",
      "--direction", "inbound",
      "--include-body",
      "--limit", "5",
    ]);
    assert.equal(ranked.count, 5);
    assert.deepEqual(ranked.results.map((row) => row.id), expected);
    assert.equal(ranked.results.every((row) => Object.hasOwn(row, "text_body")), true);
    assert.equal(ranked.results.some((row) => Object.hasOwn(row, "match_priority")), false);
    assert.equal(ranked.results.some((row) => Object.hasOwn(row, "match_score")), false);

    const updateDb = createDatabase(dbPath);
    updateDb.prepare("UPDATE emails SET subject = 'rankneedle 同时命中主题', text_body = 'rankneedle 同时命中正文' WHERE id = ?")
      .run(senderId);
    updateDb.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'rankneedle-one.pdf', 'rankneedle 摘要一')")
      .run(senderId);
    updateDb.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'rankneedle-two.pdf', 'rankneedle 摘要二')")
      .run(senderId);
    updateDb.close();

    const deduplicated = runQuery(home, "search", ["--keyword", "rankneedle", "--limit", "10"]);
    assert.equal(deduplicated.count, 5);
    assert.deepEqual(deduplicated.results.map((row) => row.id), expected);
    assert.equal(deduplicated.results.filter((row) => row.id === senderId).length, 1);

    const statusDb = createDatabase(dbPath);
    setSearchIndexStatus(statusDb, "disabled");
    statusDb.close();

    const likeFallback = runQuery(home, "search", ["--keyword", "rankneedle", "--limit", "10"]);
    assert.equal(likeFallback.count, 5);
    assert.deepEqual(likeFallback.results.map((row) => row.id), expected);
    assert.equal(likeFallback.results.filter((row) => row.id === senderId).length, 1);

    const senders = runQuery(home, "senders", ["--keyword", "rankneedle", "--limit", "10"]);
    assert.equal(senders.count, 1);
    assert.equal(senders.senders[0].from_addr, "sender@example.com");
    assert.equal(senders.senders[0].total, 5);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("search rows carry the api_mid a reply is anchored on", () => {
  // `reply_to_api_mid` accepts nothing else: a local id, a message_id and a
  // thread_id all fail. So a search that omitted api_mid made every reply and
  // every forward pay a second round trip on `query show` to recover one
  // identifier, and the agent had no way to know that from the product.
  const home = mkdtempSync(join(tmpdir(), "zymail-search-mid-"));
  const dbPath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(dbPath);
    initSchema(db);
    const inserted = db.prepare(`
      INSERT INTO emails(api_mid, thread_id, subject, from_addr, date, text_body, direction)
      VALUES ('mid-anchor-0001', 'thread-anchor-0001', '项目评审：议程与结论', 'peer@example.com',
              '2026-08-27T09:00:00+08:00', '正文', 'inbound')
    `).run();
    const emailId = Number(inserted.lastInsertRowid);
    if (createSearchIndexSchema(db)) {
      assert.equal(rebuildEmailsFts(db), true);
      setSearchIndexStatus(db, "ready");
    }
    db.close();

    const found = runQuery(home, "search", ["--keyword", "议程", "--limit", "5"]);
    const row = found.results.find((item) => item.id === emailId);
    assert.ok(row, "the seeded mail should be searchable");
    assert.equal(row.api_mid, "mid-anchor-0001");

    // The value has to be the one the reply path actually resolves, not merely
    // a field that exists.
    const shown = runQuery(home, "show", [String(emailId)]);
    assert.equal(row.api_mid, shown.email.api_mid);

    // A thread is where an agent reads before deciding which message to answer,
    // so the same anchor has to be there. Both surfaces were missing it, which
    // is what forced the extra read in the first place.
    const thread = runQuery(home, "thread", [String(emailId)]);
    const inThread = thread.emails.find((item) => item.id === emailId);
    assert.ok(inThread, "the seeded mail should appear in its own thread");
    assert.equal(inThread.api_mid, shown.email.api_mid);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
