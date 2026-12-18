import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createTestDb, insertEmail } from "./helpers/pipeline-fixtures.js";

const classifyMock = mock.fn(() => "P0");

mock.module("../src/constants.js", {
  namedExports: {
    classify: classifyMock,
    htmlToText: (html) => html || "",
    MY_NAME: "Test User",
    normalizeSubject: (subject) => String(subject || "").replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, "").trim().toLowerCase(),
    extractEmail: (address) => {
      const match = String(address || "").match(/<([^>]+)>/);
      return (match ? match[1] : String(address || "")).toLowerCase().trim();
    },
  },
});
const {
  buildCanonicalEnvelope,
  buildDailyBriefing,
  buildPatrolBriefing,
  loadLocalInboundEmails,
  loadLocalReplySignals,
} = await import("../src/services/local-briefing.js");

test("local loader returns full recipients and attachment summaries", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, {
    message_id: "local-1",
    subject: "P0 mail",
    from_addr: "sender@example.com",
    to_list: JSON.stringify(["me@example.com", "team@example.com"]),
    cc_list: JSON.stringify(["copy@example.com"]),
    text_body: "Please respond by 2026-08-30",
    direction: "inbound",
  });
  db.prepare(`
    INSERT INTO attachments(email_id, filename, mime_type, size, content_summary, category)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(emailId, "plan.pdf", "application/pdf", 42, "预算摘要", "budget");

  const [mail] = loadLocalInboundEmails(db, { startIndex: 0, endIndex: emailId });
  assert.deepEqual(mail.to_list, ["me@example.com", "team@example.com"]);
  assert.deepEqual(mail.cc_list, ["copy@example.com"]);
  assert.equal(mail.attachments[0].contentSummary, "预算摘要");
  assert.equal(mail.mail_index, emailId);
  assert.equal(mail.db_id, emailId);
  db.close();
});

test("daily and patrol envelopes share cursor metadata and local source", () => {
  const run = { runId: "daily-run", startIndex: 10, endIndex: 12 };
  const envelope = buildCanonicalEnvelope({
    pipeline: "daily",
    run,
    payload: { emails: [{ message_id: "m" }], dates: [] },
    generatedAt: "2026-08-27T08:00:00+08:00",
  });
  assert.deepEqual(envelope.cursor, {
    start_exclusive: 10,
    end_inclusive: 12,
    committed: false,
  });
  assert.equal(envelope.schema_version, 2);
  assert.equal(envelope.source, "local-db");
  assert.equal(envelope.run_id, "daily-run");
  assert.equal(envelope.new_count, 1);
});

test("missing DB classification stays P2 without reading new rules and preserves user override", () => {
  const db = createTestDb();
  const id = insertEmail(db, {
    message_id: "classified",
    subject: "new-rule-hit",
    from_addr: "new-rule-sender@example.com",
    to_list: JSON.stringify(["me@example.com"]),
    direction: "inbound",
  });

  classifyMock.mock.resetCalls();
  assert.equal(loadLocalInboundEmails(db, { startIndex: 0, endIndex: id })[0].level, "P2");
  assert.equal(classifyMock.mock.callCount(), 0);

  db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P1', 'rule')").run(id);
  assert.equal(loadLocalInboundEmails(db, { startIndex: 0, endIndex: id })[0].level, "P1");
  assert.equal(classifyMock.mock.callCount(), 0);

  db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P0', 'user')").run(id);
  assert.equal(loadLocalInboundEmails(db, { startIndex: 0, endIndex: id })[0].level, "P0");
  assert.equal(classifyMock.mock.callCount(), 0);
  db.close();
});

test("patrol treats missing and invalid input levels as P2 without reclassification", () => {
  classifyMock.mock.resetCalls();
  const envelope = buildPatrolBriefing({
    emails: [
      {
        db_id: 1,
        mail_index: 1,
        subject: "new-rule-hit",
        from: "new-rule-sender@example.com",
        to: "someone@example.com",
        cc: "",
        date: "2026-08-27T08:00:00+08:00",
        text: "historical body",
        attachments: [],
        level: "P9",
      },
      {
        db_id: 2,
        mail_index: 2,
        subject: "new-rule-hit",
        from: "new-rule-sender@example.com",
        to: "someone@example.com",
        cc: "",
        date: "2026-08-27T08:01:00+08:00",
        text: "historical body",
        attachments: [],
      },
    ],
    run: { runId: "patrol-run", startIndex: 0, endIndex: 2 },
    generatedAt: "2026-08-27T08:02:00+08:00",
  });

  assert.deepEqual(envelope.emails.map((email) => email.level), ["P2", "P2"]);
  assert.deepEqual(envelope.level_counts, { P0: 0, P1: 0, P2: 2 });
  assert.equal(classifyMock.mock.callCount(), 0);
});

test("reply signals stay local and do not expand the inbound window", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "inbound", direction: "inbound" });
  insertEmail(db, { message_id: "outbound-in-window", direction: "outbound", source: "sent" });
  insertEmail(db, { message_id: "outbound-after-window", direction: "outbound", source: "sent" });
  const signals = loadLocalReplySignals(db, {
    endIndex: 2,
    sinceDate: "2026-08-01",
  });
  assert.deepEqual(signals.map((mail) => mail.message_id), ["outbound-in-window"]);
  const briefing = buildDailyBriefing({
    emails: loadLocalInboundEmails(db, { startIndex: 0, endIndex: 1 }),
    sentEmails: signals,
    attAnalysis: [],
    date: "2026-08-27",
    run: { runId: "daily-run", startIndex: 0, endIndex: 2 },
  });
  assert.deepEqual(briefing.emails.map((mail) => mail.message_id), ["inbound"]);
  assert.equal(briefing.run_id, "daily-run");
  db.close();
});
