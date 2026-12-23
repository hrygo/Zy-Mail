import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-desktop-events-home-"));
const originalEnv = {
  HOME: process.env.HOME,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
process.env.HOME = isolatedHome;
process.env.ZYMAIL_HOME = isolatedHome;
process.env.XDG_DATA_HOME = isolatedHome;

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { createRealtimeBus } = await import("../src/adapters/sidecar/realtime-bus.js");
const {
  DESKTOP_EVENT_TYPES,
  MAX_DESKTOP_EVENT_SUBJECT_CHARS,
  createDesktopEventPublisher,
  normalizeDesktopEvent,
} = await import("../src/adapters/sidecar/desktop-events.js");

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolatedHome, { recursive: true, force: true });
});

function createFakeClient() {
  const writes = [];
  const raw = new EventEmitter();
  raw.destroyed = false;
  raw.writableEnded = false;
  raw.writeHead = () => {};
  raw.flushHeaders = () => {};
  raw.write = (chunk) => {
    writes.push(String(chunk));
    return true;
  };
  raw.end = () => {
    raw.writableEnded = true;
  };
  const request = { raw: new EventEmitter() };
  const reply = {
    raw,
    hijack: () => {},
    code: () => ({ send: () => {} }),
  };
  return { request, reply, writes };
}

function parseEvents(writes, type) {
  return writes
    .filter((frame) => frame.startsWith(`event: ${type}\n`))
    .map((frame) => {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
      return dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
    })
    .filter(Boolean);
}

function createFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-desktop-events-"));
  const db = createDatabase(join(dir, "mailbox.db"));
  initSchema(db);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db };
}

test("desktop event projection is allowlisted and rejects body or credential fields", () => {
  assert.deepEqual(DESKTOP_EVENT_TYPES, [
    "new_mail_batch",
    "draft_approval_needed",
    "draft_resolved",
    "mail_read",
    "auth_required",
  ]);

  const clean = normalizeDesktopEvent({
    type: "new_mail_batch",
    count: 2,
    priority_count: 1,
    unread_total: 7,
    unread_priority: 2,
    awaiting_approvals: 1,
    items: [
      { thread_id: "thr_01", sender: "客户甲", subject: "请确认交付时间", extra: "drop" },
      { thread_id: "invalid thread id", subject: "无安全线程标识" },
    ],
  });
  assert.ok(clean);
  assert.equal(clean.items.length, 2);
  assert.equal(clean.items[0].extra, undefined);
  assert.equal(clean.items[1].thread_id, undefined);
  const cleanText = JSON.stringify(clean);
  for (const forbidden of ["html_body", "text_body", "sid", "cookie", "token"]) {
    assert.equal(cleanText.includes(forbidden), false);
  }

  for (const leaked of [
    { html_body: "<p>secret</p>" },
    { text_body: "secret" },
    { sid: "secret" },
    { cookie: "secret" },
    { token: "secret" },
    { nested: { session_token: "secret" } },
  ]) {
    assert.equal(
      normalizeDesktopEvent({ type: "mail_read", unread_total: 1, ...leaked }),
      null,
      `must reject ${Object.keys(leaked)[0]}`,
    );
  }
  assert.equal(normalizeDesktopEvent({
    type: "draft_approval_needed",
    draft_id: "../not-a-draft",
  }), null);
});

test("desktop event text limits count Unicode code points", () => {
  const subject = "中".repeat(MAX_DESKTOP_EVENT_SUBJECT_CHARS + 20);
  const event = normalizeDesktopEvent({
    type: "draft_approval_needed",
    draft_id: "dr_unicode_1",
    subject,
  });
  assert.ok(event);
  assert.equal(event.subject, "中".repeat(MAX_DESKTOP_EVENT_SUBJECT_CHARS));
  assert.equal(Array.from(event.subject).length, MAX_DESKTOP_EVENT_SUBJECT_CHARS);
  assert.equal(event.subject.includes("\uFFFD"), false);
});

test("publisher emits sanitized mail, approval, read and auth summaries over SSE", (t) => {
  const { db } = createFixture(t);
  let bus;
  const publisher = createDesktopEventPublisher({
    db,
    clock: () => Date.parse("2026-12-23T12:00:00.000Z"),
    onEvent: (event) => assert.equal(bus.publish("desktop_event", event), true),
  });
  bus = createRealtimeBus({
    db,
    pollIntervalMs: 60_000,
    desktopSnapshot: () => publisher.snapshot(),
  });
  const client = createFakeClient();
  assert.equal(bus.subscribe(client.request, client.reply), true);

  const [snapshot] = parseEvents(client.writes, "desktop_snapshot");
  assert.deepEqual({
    unread_total: snapshot.unread_total,
    unread_priority: snapshot.unread_priority,
    awaiting_approvals: snapshot.awaiting_approvals,
    auth_required: snapshot.auth_required,
  }, {
    unread_total: 0,
    unread_priority: 0,
    awaiting_approvals: 0,
    auth_required: false,
  });

  db.prepare(`
    INSERT INTO emails
      (id, message_id, subject, from_name, thread_id, direction, is_read, html_body, text_body)
    VALUES (?, ?, ?, ?, ?, 'inbound', 0, ?, ?)
  `).run(10, "<evt-1@test>", "合同确认", "客户甲", "thr_10", "<p>SECRET_BODY</p>", "SECRET_BODY");
  db.prepare(`
    INSERT INTO emails
      (id, message_id, subject, from_addr, thread_id, direction, is_read, text_body)
    VALUES (?, ?, ?, ?, ?, 'inbound', 0, ?)
  `).run(11, "<evt-2@test>", "付款安排", "client@example.invalid", "thr_11", "SECRET_BODY_2");
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (10, 'P0', 'rule')").run();
  publisher.poll();

  let events = parseEvents(client.writes, "desktop_event");
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "new_mail_batch");
  assert.equal(events[0].count, 2);
  assert.equal(events[0].priority_count, 1);
  assert.equal(events[0].unread_total, 2);
  assert.deepEqual(events[0].items.map((item) => item.mail_id).sort(), ["10", "11"]);
  const newMailFrame = client.writes.find((frame) => frame.includes('"type":"new_mail_batch"'));
  for (const forbidden of ["SECRET_BODY", "html_body", "text_body", "sid", "cookie", "token"]) {
    assert.equal(newMailFrame.includes(forbidden), false);
  }

  db.prepare("UPDATE emails SET is_read = 1 WHERE id IN (10, 11)").run();
  publisher.poll();
  events = parseEvents(client.writes, "desktop_event");
  assert.equal(events.at(-1).type, "mail_read");
  assert.equal(events.at(-1).unread_total, 0);
  assert.equal(events.at(-1).unread_priority, 0);
  assert.deepEqual(events.at(-1).read_thread_ids.sort(), ["thr_10", "thr_11"]);

  const now = "2026-12-23T12:00:00.000Z";
  db.prepare(`
    INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
    VALUES ('dr_review_1', 1, 'awaiting_confirmation', ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, subject, html_body, mode, created_by, created_at)
    VALUES ('rev_review_1', 'dr_review_1', 1, 'sha256:review', '回复客户报价', '<p>SECRET_DRAFT</p>', 'new', 'local_user', ?)
  `).run(now);
  db.prepare("UPDATE mail_drafts SET current_revision_id = 'rev_review_1' WHERE draft_id = 'dr_review_1'").run();
  db.prepare(`
    INSERT INTO mail_approval_requests
      (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at)
    VALUES ('req_review_1', 'dr_review_1', 'rev_review_1', 'sha256:review', 'fp', 'agent', 'mcp_send', 'pending', ?, ?)
  `).run(now, "2026-12-24T12:00:00.000Z");
  publisher.poll();
  events = parseEvents(client.writes, "desktop_event");
  const approval = events.at(-1);
  assert.equal(approval.type, "draft_approval_needed");
  assert.equal(approval.draft_id, "dr_review_1");
  assert.equal(approval.subject, "回复客户报价");
  assert.equal(JSON.stringify(approval).includes("SECRET_DRAFT"), false);
  assert.equal(JSON.stringify(approval).includes("html_body"), false);

  db.prepare("UPDATE mail_approval_requests SET status = 'approved' WHERE request_id = 'req_review_1'").run();
  publisher.poll();
  events = parseEvents(client.writes, "desktop_event");
  assert.equal(events.at(-1).type, "draft_resolved");
  assert.equal(events.at(-1).draft_id, "dr_review_1");

  db.prepare(`
    INSERT INTO webui_sync_state (kind, consecutive_failures, last_error, updated_at)
    VALUES ('session', 1, 'refresh-invalid', ?)
  `).run(now);
  publisher.poll();
  events = parseEvents(client.writes, "desktop_event");
  assert.equal(events.at(-1).type, "auth_required");
  assert.equal(events.at(-1).reason_code, "refresh_invalid");
  assert.equal(JSON.stringify(events.at(-1)).includes("refresh-invalid"), false);

  assert.equal(bus.publish("desktop_event", {
    type: "mail_read",
    unread_total: 2,
    cookie: "SECRET_COOKIE",
  }), false);
});
