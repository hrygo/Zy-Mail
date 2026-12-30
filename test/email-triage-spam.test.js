import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { runMigrations } from "../src/db/migrations/runner.js";
import { setTriageState, listEmails, getEmail } from "../src/webui/services/email-query.js";
import { getBayesStats } from "../src/services/spam-bayes-store.js";

test("triage state spam updates read status, trains Bayes, and hides from default mail lists", () => {
  const db = createDatabase(":memory:");
  runMigrations(db, { appVersion: "1.15.21" });

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body, direction, is_read)
    VALUES (1001, 'mid-1001', 'Firco WatchList Update', 'noreply@marketing.example.com', 'user@example.com', '2026-09-17T04:48:22+08:00', 'Click here to unsubscribe or view as web page.', 'inbound', 0)
  `).run();

  // Initially unread and no spam triage
  const initial = getEmail(db, 1001);
  assert.equal(initial.email.is_read, 0);
  assert.equal(initial.email.triage_state, null);

  // Normal listing includes it
  const listBefore = listEmails(db, { direction: "inbound" });
  assert.ok(listBefore.results.some((m) => m.id === 1001));

  // Mark as spam
  const triage = setTriageState(db, { emailId: 1001, state: "spam", version: 0 });
  assert.equal(triage.state, "spam");

  // Verify email is marked read
  const updatedEmail = getEmail(db, 1001);
  assert.equal(updatedEmail.email.is_read, 1);
  assert.equal(updatedEmail.email.triage_state, "spam");

  // Verify Bayes stats updated
  const statsAfterSpam = getBayesStats(db);
  assert.equal(statsAfterSpam.totalSpamDocs, 1);
  assert.ok(statsAfterSpam.totalTokens > 0);

  // Default listEmails hides it
  const listAfter = listEmails(db, { direction: "inbound" });
  assert.ok(!listAfter.results.some((m) => m.id === 1001));
  assert.ok(listEmails(db, { direction: "inbound", include_spam: "true" }).results.some((m) => m.id === 1001));
  assert.ok(!listEmails(db, { direction: "inbound", include_spam: "false" }).results.some((m) => m.id === 1001));

  // Explicit triage_state: 'spam' lists it
  const spamList = listEmails(db, { triage_state: "spam" });
  assert.equal(spamList.total, 1);
  assert.equal(spamList.results[0].id, 1001);

  // User corrects/unmarks spam back to open
  const untriaged = setTriageState(db, { emailId: 1001, state: "open", version: 1 });
  assert.equal(untriaged.state, "open");

  const statsAfterRevert = getBayesStats(db);
  assert.equal(statsAfterRevert.totalSpamDocs, 0);
  assert.equal(statsAfterRevert.totalHamDocs, 1);

  // Once reverted, it appears back in listEmails
  const listReverted = listEmails(db, { direction: "inbound" });
  assert.ok(listReverted.results.some((m) => m.id === 1001));

  db.close();
});

test("algorithm-classified intent=spam email is automatically isolated from inbox, threads, and dashboard unread", async () => {
  const db = createDatabase(":memory:");
  runMigrations(db, { appVersion: "1.15.21" });

  // Insert inbound email with algorithm intent='spam' in classifications
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body, direction, is_read, thread_id)
    VALUES (2001, 'mid-2001', 'Newsletter Promo', 'ads@promo.example.com', 'user@example.com', '2026-09-17T05:00:00+08:00', 'Big sale unsubscribe now', 'inbound', 0, 'thread-spam-auto')
  `).run();

  db.prepare(`
    INSERT INTO classifications (email_id, level, intent, classified_by)
    VALUES (2001, 'P2', 'spam', 'rule')
  `).run();

  // Also insert a normal email
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body, direction, is_read, thread_id)
    VALUES (2002, 'mid-2002', 'Work Discussion', 'colleague@example.com', 'user@example.com', '2026-09-17T05:30:00+08:00', 'Meeting at 2pm', 'inbound', 0, 'thread-work')
  `).run();

  // 1. Dashboard: only normal unread counted in unreadTotal; spam counted in spamCount
  const { getDashboard, listThreads } = await import("../src/webui/services/email-query.js");
  const dash = getDashboard(db);
  assert.equal(dash.total, 2);
  assert.equal(dash.unreadTotal, 1); // email 2001 excluded from unread
  assert.equal(dash.spamCount, 1);
  assert.equal(dash.spamUnread, 1);

  // 2. Normal listEmails excludes spam
  const normalEmails = listEmails(db, { direction: "inbound" });
  assert.equal(normalEmails.total, 1);
  assert.equal(normalEmails.results[0].id, 2002);

  // 3. Spam listEmails includes spam
  const spamEmails = listEmails(db, { triage_state: "spam" });
  assert.equal(spamEmails.total, 1);
  assert.equal(spamEmails.results[0].id, 2001);

  // 4. listThreads in normal inbox excludes thread-spam-auto
  const normalThreads = listThreads(db, { direction: "inbound" });
  assert.equal(normalThreads.total, 1);
  assert.equal(normalThreads.results[0].thread_id, "thread-work");

  // 5. listThreads in spam view includes thread-spam-auto
  const spamThreads = listThreads(db, { triage_state: "spam" });
  assert.equal(spamThreads.total, 1);
  assert.equal(spamThreads.results[0].thread_id, "thread-spam-auto");

  db.close();
});

test("batch triage snoozed persists snoozed_until, preserves read state, clears on transition, and validates timestamps", async () => {
  const { setEmailsTriageState } = await import("../src/adapters/sidecar/services/email-query.js");
  const db = createDatabase(":memory:");
  runMigrations(db, { appVersion: "1.15.21" });

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body, direction, is_read)
    VALUES
      (3001, 'mid-3001', 'Snooze A', 'a@example.com', 'user@example.com', '2026-12-30T09:00:00+08:00', 'Body A', 'inbound', 0),
      (3002, 'mid-3002', 'Snooze B', 'b@example.com', 'user@example.com', '2026-12-30T09:30:00+08:00', 'Body B', 'inbound', 0)
  `).run();

  assert.throws(
    () => setEmailsTriageState(db, [3001, 3002], "snoozed"),
    (err) => err?.code === "INVALID_PARAMS",
  );
  assert.throws(
    () => setEmailsTriageState(db, [3001, 3002], "snoozed", { snoozedUntil: "2026-12-31T09:00:00" }),
    (err) => err?.code === "INVALID_SNOOZE_UNTIL",
  );

  const until = "2026-12-31T09:00:00+08:00";
  const snoozed = setEmailsTriageState(db, [3001, 3002], "snoozed", { snoozedUntil: until });
  assert.deepEqual(snoozed, { ids: [3001, 3002], state: "snoozed", snoozed_until: until, count: 2 });

  const row1 = db.prepare("SELECT is_read FROM emails WHERE id = 3001").get();
  const triage1 = db.prepare("SELECT state, snoozed_until FROM email_triage WHERE email_id = 3001").get();
  assert.equal(row1.is_read, 0);
  assert.equal(triage1.state, "snoozed");
  assert.equal(triage1.snoozed_until, until);

  setEmailsTriageState(db, [3001], "open");
  const reopened = db.prepare("SELECT state, snoozed_until FROM email_triage WHERE email_id = 3001").get();
  assert.equal(reopened.state, "open");
  assert.equal(reopened.snoozed_until, null);

  setEmailsTriageState(db, [3002], "handled");
  const handled = db.prepare("SELECT state, snoozed_until FROM email_triage WHERE email_id = 3002").get();
  assert.equal(handled.state, "handled");
  assert.equal(handled.snoozed_until, null);
  assert.equal(db.prepare("SELECT is_read FROM emails WHERE id = 3002").get().is_read, 1);

  db.close();
});
