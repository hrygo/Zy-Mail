import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { createDatabase } from "../src/db/driver.js";
import { clearMigrationMarker, getWebuiDataVersion, initSchema, migrationWriteBlockReason, readMigrationMarker, writeMigrationMarker } from "../src/db/index.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { newPublicId } from "../src/workspace/ids.js";
import {
  getDashboard,
  getEmail,
  getThread,
  listThreads,
  listEmails,
  sanitizeSnippet,
  setEmailReadState,
  setEmailsReadState,
  setTriageState,
  setEmailsTriageState,
} from "../src/webui/services/email-query.js";

let dir;
let db;

function insertEmail(values) {
  db.prepare(`
    INSERT INTO emails (
      id, message_id, subject, from_addr, from_name, to_addr, date,
      text_body, thread_id, source, html_body, to_list, has_attachment, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(...values);
}

function approvalFixture(t) {
  const previousPolicyFile = process.env.ZYMAIL_POLICY_FILE;
  const previousTestPolicy = process.env.ZYMAIL_POLICY_TEST;
  process.env.ZYMAIL_POLICY_FILE = join(dir, "missing-policy.json");
  process.env.ZYMAIL_POLICY_TEST = "1";
  t.after(() => {
    if (previousPolicyFile === undefined) delete process.env.ZYMAIL_POLICY_FILE;
    else process.env.ZYMAIL_POLICY_FILE = previousPolicyFile;
    if (previousTestPolicy === undefined) delete process.env.ZYMAIL_POLICY_TEST;
    else process.env.ZYMAIL_POLICY_TEST = previousTestPolicy;
  });
  const drafts = createMailDraftService({ db });
  const approval = createMailDraftApprovalService({ db, approvalStorePath: join(dir, "approval-tokens.json") });
  const grants = createMailApprovalGrantsService({ db, approvalService: approval });
  return { drafts, approval, grants };
}

async function createPendingApproval({ drafts, grants }) {
  const draft = await drafts.createDraft({
    request_id: newPublicId("req"), actor: "agent:test", to: ["recipient@example.test"],
    cc: [], bcc: [], subject: "Review", html_body: "<p>Review</p>",
  });
  const request = grants.previewForApprovalRequest({
    draft_id: draft.draft_id, actor: "agent:test", request_id: newPublicId("req"),
  });
  return { draft, request };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-webui-query-"));
  db = createDatabase(join(dir, randomUUID() + ".db"));
  initSchema(db);

  insertEmail([7, "<inbound-1>", "Project update", "alice@example.com", "Alice", "me@example.com", "2026-08-07T09:00:00+08:00", "First project update", "thread-project", "fetch", "<p>First project update</p>", '["me@example.com"]', 1, "inbound"]);
  insertEmail([8, "<inbound-2>", "Re: Project update", "bob@example.com", "Bob", "me@example.com", "2026-08-07T10:00:00+08:00", "Second project update", "thread-project", "fetch", "<p>Second project update</p>", '["me@example.com"]', 0, "inbound"]);
  insertEmail([9, "<sent-1>", "Sent proposal", "me@example.com", "Me", "team@example.com", "2026-08-07T11:00:00+08:00", "Proposal body", "thread-proposal", "sent", "<p>Proposal body</p>", '["team@example.com"]', 0, "outbound"]);
  insertEmail([10, "<reply-1>", "Re: Project update", "me@example.com", "Me", "alice@example.com", "2026-08-07T12:00:00+08:00", "Latest outbound answer", "thread-project", "sent", "<p>Latest outbound answer</p>", '["Alice <alice@example.com>"]', 1, "outbound"]);
  insertEmail([11, "<single-1>", "Repeated subject", "carol@example.com", "Carol", "me@example.com", "2026-08-07T08:00:00+08:00", "Standalone one", null, "fetch", null, '["me@example.com"]', 0, "inbound"]);
  insertEmail([12, "<single-2>", "Repeated subject", "dave@example.com", "Dave", "me@example.com", "2026-08-07T08:30:00+08:00", "Standalone two", null, "fetch", null, '["me@example.com"]', 0, "inbound"]);
  db.prepare("UPDATE emails SET cc_list=?, is_read=? WHERE id=?").run('["Reviewer <reviewer@example.com>"]', 0, 7);
  db.prepare("UPDATE emails SET is_read=? WHERE id=?").run(1, 8);
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, ?, ?)").run(7, "P0", "rule");
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, ?, ?)").run(8, "P1", "rule");
  db.prepare("INSERT INTO action_items (email_id, description, deadline, priority) VALUES (?, ?, ?, ?)").run(7, "Reply to Alice", "2026-08-08", "high");
  db.prepare("UPDATE action_items SET status='done' WHERE email_id=7").run();
  db.prepare("INSERT INTO action_items (email_id, description, status, priority) VALUES (8, 'Pending review', 'pending', 'normal')").run();
  db.prepare("INSERT INTO attachments (email_id, filename, mime_type, size, content_summary, category) VALUES (?, ?, ?, ?, ?, ?)").run(7, "update.pdf", "application/pdf", 42, "Update summary", "document");
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("WebUI mail query service", () => {
  it("lists outbound mail with its consumer-facing direction", () => {
    const rows = listEmails(db, { direction: "outbound", limit: 20 });

    assert.equal(rows.count, 2);
    assert.equal(rows.results[0].id, 10);
    assert.equal(rows.results[0].direction, "outbound");
  });

  it("lists both directions for an explicit global-search direction", () => {
    const rows = listEmails(db, { direction: "all", limit: 20 });

    assert.equal(rows.total, 6);
    assert.deepEqual(new Set(rows.results.map((item) => item.direction)), new Set(["inbound", "outbound"]));
  });

  it("combines sender, date, attachment, read, and level filters with keyword search", () => {
    const rows = listEmails(db, {
      direction: "all",
      keyword: "Project",
      sender: "Alice",
      level: "P0",
      read_status: "unread",
      has_attachment: "true",
      since: "2026-08-07",
      until: "2026-08-08",
      limit: 20,
    });

    assert.deepEqual(rows.results.map((item) => item.id), [7]);
  });

  it("returns safe match-field and fallback metadata for keyword results", () => {
    const rows = listEmails(db, { direction: "all", keyword: "Project", limit: 20 });

    assert.ok(rows.search);
    assert.ok(["fts", "like"].includes(rows.search.mode));
    assert.equal(rows.search.degraded, rows.search.mode === "like");
    assert.ok(rows.results[0].match_fields.includes("subject") || rows.results[0].match_fields.includes("body"));
    assert.equal(rows.results[0].match_priority, undefined);
    assert.equal(rows.results[0].match_score, undefined);
  });

  it("searches sender fields but excludes recipient metadata from generic keyword matches", () => {
    const senderRows = listEmails(db, { keyword: "Alice" });
    const recipientRows = listEmails(db, { keyword: "team@example.com" });

    assert.deepEqual(senderRows.results.map((item) => item.id), [7]);
    assert.deepEqual(recipientRows.results.map((item) => item.id), []);
  });

  it("preserves JSON and code in plain-text snippets", () => {
    assert.equal(
      sanitizeSnippet('API response: {"status":"failed","code":500}'),
      'API response: {"status":"failed","code":500}',
    );
    assert.equal(
      sanitizeSnippet("function build() { return { ok: true }; }"),
      "function build() { return { ok: true }; }",
    );
    assert.equal(
      sanitizeSnippet("function identity<T>(value: T): T { return value; }"),
      "function identity<T>(value: T): T { return value; }",
    );
  });

  it("returns one mail with actions, attachments, and its thread summary", () => {
    const result = getEmail(db, 7);

    assert.equal(result.email.subject, "Project update");
    assert.equal(result.email.level, "P0");
    assert.equal(result.email.triage_state, null);
    assert.equal(result.email.triage_version, 0);
    assert.equal(result.email.html_body, "<p>First project update</p>");
    assert.deepEqual(result.actions.map((item) => item.description), ["Reply to Alice"]);
    assert.deepEqual(result.attachments.map((item) => item.filename), ["update.pdf"]);
    assert.deepEqual(result.threadMails.map((item) => item.id), [8, 10]);
  });

  it("shows the saved priority decision across the inbox and detail, preserving manual and legacy ordering", () => {
    const put = db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, ?, ?)");
    put.run(7, "P1", "agent");
    db.prepare("UPDATE classifications SET intent = 'action', confidence = 0.8 WHERE email_id = 7 AND classified_by = 'agent'").run();
    assert.equal(getEmail(db, 7).email.level, "P1");

    db.prepare(`UPDATE classifications SET level = 'P2', rule_version = 'priority-v2',
      reason_code = 'priority_fixed', reasoning = '固定为 P2，系统默认 P0' WHERE email_id = 7 AND classified_by = 'rule'`).run();
    const result = getEmail(db, 7);
    assert.equal(result.email.level, "P2");
    assert.equal(result.email.reason_code, "priority_fixed");
    assert.equal(result.email.reasoning, "固定为 P2，系统默认 P0");
    assert.equal(result.email.intent, "action");
    assert.equal(getThread(db, 8).emails.find(row => row.id === 7).level, "P2");

    put.run(7, "P0", "user");
    assert.equal(getEmail(db, 7).email.classified_by, "user");
    assert.equal(getEmail(db, 7).email.level, "P0");
  });

  it("keeps an inferred spam disposition independent of a manual priority-only correction", () => {
    db.prepare("UPDATE classifications SET level='P2', intent='spam' WHERE email_id=7").run();
    db.prepare("INSERT INTO classifications (email_id, level, classified_by, reason_code) VALUES (7, 'P1', 'user', 'user_override')").run();
    const { email } = getEmail(db, 7);
    assert.equal(email.level, "P1");
    assert.equal(email.triage_state, "spam");
  });

  it("returns triage_state and triage_version when triage record exists in getEmail and getThread", () => {
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (?, 'handled', 2)").run(7);
    const resultEmail = getEmail(db, 7);
    assert.equal(resultEmail.email.triage_state, "handled");
    assert.equal(resultEmail.email.triage_version, 2);

    const resultThread = getThread(db, 7);
    const email7 = resultThread.emails.find((e) => e.id === 7);
    assert.equal(email7.triage_state, "handled");
    assert.equal(email7.triage_version, 2);

    db.prepare("DELETE FROM email_triage WHERE email_id = ?").run(7);
  });

  it("treats whitespace-only thread IDs as singleton mail in getEmail", () => {
    db.prepare("UPDATE emails SET thread_id=? WHERE id IN (11, 12)").run("   ");

    const result = getEmail(db, 11);

    assert.deepEqual(result.threadMails.map((item) => item.id), []);
  });

  it("returns all messages in the requested thread with the latest mail first", () => {
    const result = getThread(db, 7);

    assert.equal(result.thread_id, "thread-project");
    assert.equal(result.count, 3);
    assert.deepEqual(result.emails.map((item) => item.id), [10, 8, 7]);
    assert.equal(result.emails[0].direction, "outbound");
    assert.equal(result.emails[2].to_list, '["me@example.com"]');
    assert.equal(result.emails[2].text_body, "First project update");
    assert.equal(result.emails[2].attachment_count, 1);
    assert.equal(result.emails[2].action_count, 1);
    assert.equal(result.emails[1].attachment_count, 0);
    assert.equal(result.emails[1].action_count, 1);
    assert.equal(result.summary.subject, "Project update");
    assert.equal(result.summary.highest_level, "P0");
    assert.equal(result.summary.first_date, "2026-08-07T09:00:00+08:00");
    assert.equal(result.summary.latest_date, "2026-08-07T12:00:00+08:00");
    assert.equal(result.summary.attachment_count, 1);
    assert.equal(result.summary.pending_action_count, 1);
  });

  it("orders mixed UTC and CST timestamps by their actual instants", () => {
    insertEmail([20, "<mixed-cst>", "Mixed dates", "alice@example.com", "Alice", "me@example.com", "2026-08-10T00:30:00+08:00", "Earlier actual instant", "thread-mixed", "fetch", null, '["me@example.com"]', 0, "inbound"]);
    insertEmail([21, "<mixed-utc>", "Re: Mixed dates", "bob@example.com", "Bob", "me@example.com", "2026-08-09T17:00:00.000Z", "Later actual instant", "thread-mixed", "fetch", null, '["me@example.com"]', 0, "inbound"]);

    const result = getThread(db, 20);

    assert.deepEqual(result.emails.map((item) => item.id), [21, 20]);
    assert.equal(result.summary.first_date, "2026-08-10T00:30:00+08:00");
    assert.equal(result.summary.latest_date, "2026-08-09T17:00:00.000Z");
  });

  it("aggregates authoritative thread summaries across directions and singleton emails", () => {
    const inbound = listThreads(db, { direction: "inbound", limit: 20 });
    const project = inbound.results.find((item) => item.thread_id === "thread-project");

    assert.equal(project.anchor_email_id, 10);
    assert.equal(project.subject, "Project update");
    assert.equal(project.latest_direction, "outbound");
    assert.equal(project.latest_snippet, "Latest outbound answer");
    assert.equal(project.highest_level, "P0");
    assert.equal(project.message_count, 3);
    assert.equal(project.inbound_count, 2);
    assert.equal(project.outbound_count, 1);
    assert.equal(project.unread_count, 1);
    assert.equal(project.attachment_count, 1);
    assert.equal(project.pending_action_count, 1);
    assert.equal(inbound.results.filter((item) => item.subject === "Repeated subject").length, 2);
    assert.equal(project.participants.some((item) => item.email === "reviewer@example.com"), true);

    assert.deepEqual(listThreads(db, { direction: "outbound" }).results.map((item) => item.thread_id), ["thread-project", "thread-proposal"]);
    assert.deepEqual(listThreads(db, { direction: "inbound", level: "P0" }).results.map((item) => item.thread_id), ["thread-project"]);
    assert.equal(listThreads(db, { direction: "inbound", keyword: "Latest outbound answer" }).total, 1);
    assert.equal(listThreads(db, { direction: "inbound", limit: 1, page: 1 }).results.length, 1);
    assert.notEqual(listThreads(db, { direction: "inbound", limit: 1, page: 1 }).results[0].anchor_email_id, listThreads(db, { direction: "inbound", limit: 1, page: 2 }).results[0].anchor_email_id);
  });

  it("filters thread summaries by inbound read and triage state", () => {
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (7, 'handled', 1)").run();
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (8, 'open', 1)").run();

    const unread = listThreads(db, { direction: "inbound", read_status: "unread", limit: 20 });
    const read = listThreads(db, { direction: "inbound", read_status: "read", limit: 20 });
    const handled = listThreads(db, { direction: "inbound", triage_state: "handled", limit: 20 });

    assert.ok(unread.results.some((item) => item.thread_id === "thread-project"));
    assert.ok(!read.results.some((item) => item.thread_id === "thread-project"));
    assert.ok(handled.results.some((item) => item.thread_id === "thread-project"));
  });

  it("preserves the first participant name after address deduplication", () => {
    db.prepare("UPDATE emails SET thread_id=?, from_addr=?, from_name=? WHERE id=?").run("thread-names", "alice@example.com", null, 11);
    db.prepare("UPDATE emails SET thread_id=?, from_addr=?, from_name=? WHERE id=?").run("thread-names", "alice@example.com", "Later Alice", 12);

    const thread = listThreads(db, { direction: "inbound" }).results.find((item) => item.thread_id === "thread-names");
    const alice = thread.participants.find((item) => item.email === "alice@example.com");

    assert.equal(alice.name, "alice");
  });

  it("returns a singleton thread containing the selected email", () => {
    db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-singleton", 9);
    const result = getThread(db, 9);

    assert.equal(result.thread_id, "thread-singleton");
    assert.equal(result.count, 1);
    assert.deepEqual(result.emails.map((item) => item.id), [9]);
  });

  it("counts inbound and outbound mail for the dashboard", () => {
    const result = getDashboard(db);

    assert.equal(result.total, 6);
    assert.equal(result.unreadTotal, 3);
    const inbound = result.byDirection.find((item) => item.direction === "inbound");
    const outbound = result.byDirection.find((item) => item.direction === "outbound");
    assert.equal(inbound.cnt, 4);
    assert.equal(inbound.unread_cnt, 3);
    assert.equal(outbound.cnt, 2);
    assert.equal(typeof result.priorityMail, "number");
    assert.equal(typeof result.approvedDraftsCount, "number");
  });

  it("accurately distinguishes awaiting-approval vs human-approved drafts and counts unread P1 in priorityMail", () => {
    // Email 8 is P1: make it unread with no explicit triage row
    db.prepare("UPDATE emails SET is_read = 0 WHERE id = 8").run();
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    const pastIso = new Date(Date.now() - 600_000).toISOString();

    function seedDraft(draftId, revId, extraRevId = null) {
      db.prepare(`
        INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
        VALUES (?, 1, 'draft', ?, ?)
      `).run(draftId, nowIso, nowIso);
      db.prepare(`
        INSERT INTO mail_draft_revisions (
          revision_id, draft_id, revision_no, content_hash, subject, html_body, mode, created_by, created_at
        ) VALUES (?, ?, 1, 'sha256:1111', 'Subj', '<p>Body</p>', 'new', 'agent', ?)
      `).run(revId, draftId, nowIso);
      if (extraRevId) {
        db.prepare(`
          INSERT INTO mail_draft_revisions (
            revision_id, draft_id, revision_no, content_hash, subject, html_body, mode, created_by, created_at
          ) VALUES (?, ?, 2, 'sha256:2222', 'Subj 2', '<p>Body 2</p>', 'new', 'agent', ?)
        `).run(extraRevId, draftId, nowIso);
      }
    }

    // 1. Previewed but NOT yet approved by human (approval_confirmed_at IS NULL)
    seedDraft("d-awaiting", "rev-1");
    db.prepare(`
      UPDATE mail_drafts
         SET status = 'awaiting_confirmation',
             current_revision_id = 'rev-1',
             approved_revision_id = 'rev-1',
             approved_content_hash = 'sha256:1111',
             approval_confirmed_at = NULL,
             approval_expires_at = ?
       WHERE draft_id = 'd-awaiting'
    `).run(futureIso);

    // 2. Confirmed by human in WebUI and not expired (approval_confirmed_at IS NOT NULL)
    seedDraft("d-approved", "rev-2");
    db.prepare(`
      UPDATE mail_drafts
         SET status = 'awaiting_confirmation',
             current_revision_id = 'rev-2',
             approved_revision_id = 'rev-2',
             approved_content_hash = 'sha256:1111',
             approval_confirmed_at = ?,
             approval_expires_at = ?
       WHERE draft_id = 'd-approved'
    `).run(nowIso, futureIso);

    // 3. Expired approval (should not count as awaiting or approved)
    seedDraft("d-expired", "rev-3");
    db.prepare(`
      UPDATE mail_drafts
         SET status = 'awaiting_confirmation',
             current_revision_id = 'rev-3',
             approved_revision_id = 'rev-3',
             approved_content_hash = 'sha256:1111',
             approval_confirmed_at = ?,
             approval_expires_at = ?
       WHERE draft_id = 'd-expired'
    `).run(nowIso, pastIso);

    // 4. Stale revision after edit (current_revision_id != approved_revision_id)
    seedDraft("d-stale-rev", "rev-4a", "rev-4b");
    db.prepare(`
      UPDATE mail_drafts
         SET status = 'awaiting_confirmation',
             current_revision_id = 'rev-4b',
             approved_revision_id = 'rev-4a',
             approved_content_hash = 'sha256:1111',
             approval_confirmed_at = ?,
             approval_expires_at = ?
       WHERE draft_id = 'd-stale-rev'
    `).run(nowIso, futureIso);

    const dash = getDashboard(db);
    assert.equal(dash.awaitingDraftsCount, 1);
    assert.equal(dash.approvedDraftsCount, 1);
    // Email 7 (unread P0) + Email 8 (unread P1) = 2 priority mails
    assert.equal(dash.priorityMail, 2);
  });

  it("stops counting a rejected or expired approval request as awaiting review", async (t) => {
    const fixture = approvalFixture(t);
    const rejected = await createPendingApproval(fixture);
    const expired = await createPendingApproval(fixture);
    assert.equal(getDashboard(db).awaitingDraftsCount, 2);

    fixture.grants.rejectFromLocalUi({
      request_id: rejected.request.approval_request_id,
      draft_id: rejected.draft.draft_id,
      approved_by: "local_user",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);

    const past = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE mail_approval_requests SET expires_at = ? WHERE request_id = ?")
      .run(past, expired.request.approval_request_id);
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);
  });

  it("stops counting an approved request after its grant is revoked", async (t) => {
    const fixture = approvalFixture(t);
    const { draft, request } = await createPendingApproval(fixture);
    fixture.grants.approveFromLocalUi({
      request_id: request.approval_request_id,
      draft_id: draft.draft_id,
      expected_revision_id: draft.revision_id,
      expected_content_hash: request.content_hash,
      approved_by: "local_user",
    });
    assert.equal(getDashboard(db).approvedDraftsCount, 1);

    fixture.grants.revokeForDraft(draft.draft_id, { actor: "local_user" });
    assert.equal(getDashboard(db).approvedDraftsCount, 0);
  });

  it("does not count an approved request after its own expiry", async (t) => {
    const fixture = approvalFixture(t);
    const { draft, request } = await createPendingApproval(fixture);
    fixture.grants.approveFromLocalUi({
      request_id: request.approval_request_id, draft_id: draft.draft_id,
      expected_revision_id: draft.revision_id, expected_content_hash: request.content_hash,
      approved_by: "local_user",
    });
    assert.equal(getDashboard(db).approvedDraftsCount, 1);
    db.prepare("UPDATE mail_approval_requests SET expires_at = ? WHERE request_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), request.approval_request_id);
    assert.equal(getDashboard(db).approvedDraftsCount, 0);
  });

  it("counts a draft once while at least one matching request is pending", async (t) => {
    const fixture = approvalFixture(t);
    const { draft, request } = await createPendingApproval(fixture);
    const second = fixture.grants.previewForApprovalRequest({
      draft_id: draft.draft_id, actor: "local_user", request_id: newPublicId("req"),
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);

    fixture.grants.rejectFromLocalUi({
      request_id: request.approval_request_id, draft_id: draft.draft_id, approved_by: "local_user",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);
    fixture.grants.rejectFromLocalUi({
      request_id: second.approval_request_id, draft_id: draft.draft_id, approved_by: "local_user",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);
  });

  it("keeps counting a new local preview after an agent request was rejected", async (t) => {
    const fixture = approvalFixture(t);
    const { draft, request } = await createPendingApproval(fixture);
    fixture.grants.rejectFromLocalUi({
      request_id: request.approval_request_id, draft_id: draft.draft_id, approved_by: "local_user",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);

    fixture.approval.preview({ draft_id: draft.draft_id, actor: "local_user" });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);
  });

  it("keeps counting a same-millisecond local preview after the same actor rejected a grant request", async (t) => {
    const previousPolicyFile = process.env.ZYMAIL_POLICY_FILE;
    const previousTestPolicy = process.env.ZYMAIL_POLICY_TEST;
    process.env.ZYMAIL_POLICY_FILE = join(dir, "missing-policy.json");
    process.env.ZYMAIL_POLICY_TEST = "1";
    t.after(() => {
      if (previousPolicyFile === undefined) delete process.env.ZYMAIL_POLICY_FILE;
      else process.env.ZYMAIL_POLICY_FILE = previousPolicyFile;
      if (previousTestPolicy === undefined) delete process.env.ZYMAIL_POLICY_TEST;
      else process.env.ZYMAIL_POLICY_TEST = previousTestPolicy;
    });

    const fixedNow = new Date();
    const clock = () => fixedNow;
    const drafts = createMailDraftService({ db, clock });
    const approval = createMailDraftApprovalService({
      db,
      clock,
      approvalStorePath: join(dir, "approval-tokens-fixed-clock.json"),
    });
    const grants = createMailApprovalGrantsService({ db, clock, approvalService: approval });

    const draft = await drafts.createDraft({
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "Same-ms review",
      html_body: "<p>Review</p>",
    });
    const request = grants.previewForApprovalRequest({
      draft_id: draft.draft_id,
      actor: "local_user",
      request_id: newPublicId("req"),
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);

    grants.rejectFromLocalUi({
      request_id: request.approval_request_id,
      draft_id: draft.draft_id,
      approved_by: "local_user",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);

    // Same actor and exact same millisecond: a direct local UI preview must still count.
    approval.preview({ draft_id: draft.draft_id, actor: "local_user" });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);
  });

  it("counts only current approval bindings and excludes a changed policy", async (t) => {
    const fixture = approvalFixture(t);
    const { draft } = await createPendingApproval(fixture);
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);

    const revised = await fixture.drafts.appendRevision(draft.draft_id, {
      request_id: newPublicId("req"), actor: "agent:test", expected_revision_id: draft.revision_id,
      to: ["recipient@example.test"], cc: [], bcc: [], subject: "Revised", html_body: "<p>Revised</p>",
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);
    const current = fixture.grants.previewForApprovalRequest({
      draft_id: revised.draft_id, actor: "agent:test", request_id: newPublicId("req"),
    });
    assert.equal(getDashboard(db).awaitingDraftsCount, 1);
    db.prepare("UPDATE mail_approval_requests SET policy_fingerprint = ? WHERE request_id = ?")
      .run(`sha256:${"0".repeat(64)}`, current.approval_request_id);
    assert.equal(fixture.grants.listForReview(revised.draft_id).find((row) => row.approval_request_id === current.approval_request_id).binding_current, false);
    assert.equal(getDashboard(db).awaitingDraftsCount, 0);
  });

  it("evaluates reply_status and attention/date sorting accurately across mixed UTC and CST timestamps", () => {
    insertEmail([30, "<tz-in-1>", "Cross-TZ inbound", "alice@example.com", "Alice", "me@example.com", "2026-08-11T09:00:00+08:00", "Question", "thread-tz-reply", "fetch", null, '["me@example.com"]', 0, "inbound"]);
    insertEmail([31, "<tz-out-1>", "Re: Cross-TZ inbound", "me@example.com", "Me", "alice@example.com", "2026-08-11T02:00:00.000Z", "Answer", "thread-tz-reply", "sent", null, '["alice@example.com"]', 0, "outbound"]);

    const repliedCheck = listEmails(db, { direction: "inbound", reply_status: "replied", limit: 20 });
    const email30 = repliedCheck.results.find((r) => r.id === 30);
    assert.ok(email30, "inbound CST email replied by a later UTC outbound email must match reply_status=replied");
    assert.equal(email30.reply_status, "replied");

    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (30, 'P1', 'rule')").run();
    db.prepare("UPDATE emails SET is_read = 0 WHERE id = 30").run();
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (7, 'handled', 1)").run();

    const attentionRows = listEmails(db, { direction: "inbound", sort: "attention", limit: 20 }).results;
    const idx30 = attentionRows.findIndex((r) => r.id === 30);
    const idx7 = attentionRows.findIndex((r) => r.id === 7);
    assert.ok(idx30 !== -1 && idx7 !== -1 && idx30 < idx7, "unread actionable P1 ranks ahead of handled P0 in sort=attention");
  });

  it("batch triage bumps webui dataVersion, clears snooze, updates read override, and rejects missing or snoozed states", () => {
    insertEmail([40, "<batch-1>", "Batch One", "sender1@example.com", "Sender1", "me@example.com", "2026-08-12T09:00:00+08:00", "First batch email", "thread-b1", "fetch", null, '["me@example.com"]', 0, "inbound"]);
    insertEmail([41, "<batch-2>", "Batch Two", "sender2@example.com", "Sender2", "me@example.com", "2026-08-12T10:00:00+08:00", "Second batch email", "thread-b2", "fetch", null, '["me@example.com"]', 0, "inbound"]);
    db.prepare("UPDATE emails SET is_read = 0, local_read_override = 0 WHERE id IN (40, 41)").run();

    const v0 = getWebuiDataVersion(db);
    setEmailReadState(db, 40, 1);
    const v1 = getWebuiDataVersion(db);
    assert.ok(v1 > v0);

    setEmailsReadState(db, [40, 41], 0);
    const v2 = getWebuiDataVersion(db);
    assert.ok(v2 > v1);

    setTriageState(db, { emailId: 40, state: "snoozed", snoozedUntil: "2026-08-20T09:00:00+08:00", version: 0 });
    const v3 = getWebuiDataVersion(db);
    assert.ok(v3 > v2);

    const res = setEmailsTriageState(db, [40, 41], "handled");
    const v4 = getWebuiDataVersion(db);
    assert.ok(v4 > v3);
    assert.deepEqual(res, { ids: [40, 41], state: "handled", count: 2 });

    const row40 = db.prepare("SELECT state, snoozed_until, version FROM email_triage WHERE email_id = 40").get();
    const row41 = db.prepare("SELECT state, snoozed_until, version FROM email_triage WHERE email_id = 41").get();
    assert.equal(row40.state, "handled");
    assert.equal(row40.snoozed_until, null);
    assert.equal(row40.version, 2);
    assert.equal(row41.state, "handled");
    assert.equal(row41.version, 1);

    const mails = db.prepare("SELECT id, is_read, local_read_override FROM emails WHERE id IN (40, 41) ORDER BY id").all();
    assert.deepEqual(
      mails.map((row) => ({ ...row })),
      [
        { id: 40, is_read: 1, local_read_override: 1 },
        { id: 41, is_read: 1, local_read_override: 1 },
      ],
    );

    assert.throws(() => setEmailsTriageState(db, [40], "archived"), /Invalid batch triage state/);
    assert.throws(() => setEmailsTriageState(db, [40], "snoozed"), /snoozed_until is required/);
    assert.throws(() => setEmailsTriageState(db, [], "spam"), /non-empty array/);
    assert.throws(() => setEmailsTriageState(db, [40, 999999], "spam"), /Email not found/);

    // Classifier-inferred spam (c.intent = 'spam', no email_triage row yet) rescued to 'open'
    // must trainHam because its prior effective state was 'spam'.
    insertEmail([42, "<inferred-spam-1>", "Promo Newsletter", "promo@example.com", "Promo", "me@example.com", "2026-08-12T11:00:00+08:00", "Special discount voucher", "thread-b3", "fetch", null, '["me@example.com"]', 0, "inbound"]);
    db.prepare("INSERT INTO classifications (email_id, level, intent, classified_by) VALUES (42, 'P2', 'spam', 'rule')").run();
    const hamBefore = Number(db.prepare("SELECT value FROM spam_stats WHERE key = 'total_ham_docs'").get()?.value || 0);
    setEmailsTriageState(db, [42], "open");
    const hamAfter = Number(db.prepare("SELECT value FROM spam_stats WHERE key = 'total_ham_docs'").get()?.value || 0);
    assert.equal(hamAfter, hamBefore + 1);
  });

  it("batch triage of 500 emails updates existing and new rows with at most 50 maintenance checks", () => {
    let checks = 0;
    const guarded = createDatabase(":memory:", { writeBlockReason: () => { checks += 1; return null; } });
    try {
      initSchema(guarded);
      guarded.exec(`
        WITH RECURSIVE ids(id) AS (
          VALUES (1) UNION ALL SELECT id + 1 FROM ids WHERE id < 500
        )
        INSERT INTO emails (id, message_id, subject, is_read, local_read_override)
        SELECT id, 'batch-' || id, 'Batch fixture', 0, 0 FROM ids;
        INSERT INTO email_triage (email_id, state, snoozed_until, version, created_at)
        SELECT id, 'snoozed', '2026-08-20T09:00:00+08:00', 10, '2026-08-19 01:00:00' FROM emails WHERE id % 2 = 0
      `);
      const ids = Array.from({ length: 500 }, (_, index) => index + 1);
      const versionBefore = getWebuiDataVersion(guarded);
      checks = 0;
      assert.deepEqual(setEmailsTriageState(guarded, ids, "handled"), { ids, state: "handled", count: 500 });
      assert.ok(checks <= 50, `maintenance checks: ${checks}`);
      assert.equal(getWebuiDataVersion(guarded), versionBefore + 1);
      const rows = guarded.prepare(`
        SELECT t.*, e.is_read, e.local_read_override FROM email_triage t
        JOIN emails e ON e.id = t.email_id ORDER BY t.email_id
      `).all();
      assert.equal(rows.length, 500);
      for (const row of rows) {
        assert.equal(row.state, "handled");
        assert.equal(row.snoozed_until, null);
        assert.equal(row.version, row.email_id % 2 === 0 ? 11 : 1);
        assert.equal(row.is_read, 1);
        assert.equal(row.local_read_override, 1);
        assert.ok(row.updated_at);
        assert.equal(row.created_at, row.email_id % 2 === 0 ? "2026-08-19 01:00:00" : row.updated_at);
      }
    } finally {
      guarded.close();
    }
  });

  it("batch triage rejects a maintenance marker published after the transaction begins", () => {
    const markerPath = join(dir, "triage-migration-marker.json");
    const guarded = createDatabase(":memory:", {
      writeBlockReason: () => migrationWriteBlockReason(readMigrationMarker({ markerPath })),
    });
    try {
      initSchema(guarded);
      guarded.exec("INSERT INTO emails (id, message_id, subject, is_read) VALUES (1, 'gate-1', 'Gate fixture', 0)");
      const publishDuringTransaction = {
        ...guarded,
        transaction(fn) {
          return guarded.transaction(() => {
            writeMigrationMarker({ status: "activating" }, { markerPath });
            return fn();
          });
        },
      };
      const version = getWebuiDataVersion(guarded);
      assert.throws(() => setEmailsTriageState(publishDuringTransaction, [1], "handled"), {
        code: "MIGRATION_MARKER_ACTIVATING",
      });
      assert.equal(guarded.prepare("SELECT COUNT(*) AS n FROM email_triage").get().n, 0);
      assert.equal(guarded.prepare("SELECT is_read FROM emails WHERE id = 1").get().is_read, 0);
      assert.equal(getWebuiDataVersion(guarded), version);
    } finally {
      clearMigrationMarker({ markerPath });
      guarded.close();
    }
  });

  it("batch triage rolls back when a second connection deletes a validated ID", () => {
    db.exec("INSERT INTO email_triage (email_id, state, version) VALUES (7, 'open', 4)");
    const racing = createDatabase(db.path);
    try {
      const afterValidation = {
        ...db,
        transaction(fn) {
          assert.equal(racing.prepare("DELETE FROM emails WHERE id = 8").run().changes, 1);
          return db.transaction(fn);
        },
      };
      const version = getWebuiDataVersion(db);
      const before = db.prepare("SELECT * FROM email_triage WHERE email_id = 7").get();
      assert.throws(() => setEmailsTriageState(afterValidation, [7, 8], "handled"), {
        code: "ERR_SQLITE_ERROR", errcode: 787,
      });
      assert.deepEqual(db.prepare("SELECT * FROM email_triage WHERE email_id = 7").get(), before);
      assert.equal(getWebuiDataVersion(db), version);
      assert.equal(db.prepare("SELECT id FROM emails WHERE id = 8").get(), undefined);
    } finally {
      racing.close();
    }
  });

  it("batch triage rolls back updated and inserted rows when the read override fails", () => {
    db.exec(`
      INSERT INTO email_triage (email_id, state, version) VALUES (7, 'open', 4);
      UPDATE emails SET is_read = 0, local_read_override = 0 WHERE id IN (7, 8);
      CREATE TRIGGER fail_read_override BEFORE UPDATE OF local_read_override ON emails
      BEGIN SELECT RAISE(ABORT, 'fixture read override failure'); END
    `);
    const before = db.prepare("SELECT * FROM email_triage ORDER BY email_id").all();
    const version = getWebuiDataVersion(db);
    assert.throws(() => setEmailsTriageState(db, [7, 8], "handled"), /fixture read override failure/);
    assert.deepEqual(db.prepare("SELECT * FROM email_triage ORDER BY email_id").all(), before);
    assert.equal(getWebuiDataVersion(db), version);
  });
});

