import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { archiveBriefingEmails, loadPendingInbound } from "../src/services/daily-pending.js";

test("ordinary daily includes older durable pending inbound mail", () => {
  // Given an unarchived inbound message older than the daily lookback window.
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("old-pending", "Old pending", "2026-08-01T08:00:00+08:00", "webui");

  // When an ordinary daily briefing loads its durable queue.
  const pending = loadPendingInbound(db, { date: "2026-08-12" });

  // Then the old unarchived message remains eligible for processing.
  assert.deepEqual(pending.map((email) => email.message_id), ["old-pending"]);
  db.close();
});

test("daily archives only its durable snapshot", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const add = (id, source = "webui") => db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run(id, id, "2026-08-12T08:00:00+08:00", source);
  add("fetch", "fetch");
  add("before");
  const snapshot = loadPendingInbound(db, { date: "2026-08-12" });
  add("during");
  archiveBriefingEmails(db, snapshot.map((email) => email.message_id));
  assert.equal(db.prepare("SELECT archived_at FROM emails WHERE message_id='during'").get().archived_at, null);
  assert.equal(db.prepare("SELECT count(*) c FROM emails WHERE archived_at IS NOT NULL").get().c, 2);
  db.close();
});
