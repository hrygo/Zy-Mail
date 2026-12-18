import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { actionItems } from "../src/services/mail-report.js";

function seed(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  t.after(() => db.close());
  // Source 1: answered and handled — the only row repliedOnly must return.
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (1, '<in1@example.invalid>', 'Need a decision', 'Alice', 'alice@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (2, '<out1@example.invalid>', 'Re: Need a decision', 'Me', 'me@example.invalid', '2026-08-09T11:00:00+08:00', 'outbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (1, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (11, 1, 'Answered but open', 'pending')").run();
  // Source 3: handled but never replied — must not match.
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (3, '<in3@example.invalid>', 'Handled quietly', 'Bob', 'bob@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-3@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (3, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (12, 3, 'Handled without reply', 'pending')").run();
  // Source 4: has an outbound row but the source is still open — must not match.
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (4, '<in4@example.invalid>', 'Still open', 'Carol', 'carol@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-4@example.invalid>')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (5, '<out4@example.invalid>', 'Re: Still open', 'Me', 'me@example.invalid', '2026-08-09T11:00:00+08:00', 'outbound', '<thread-4@example.invalid>')").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (13, 4, 'Open with outbound', 'pending')").run();
  return db;
}

test("mail-report actions with repliedOnly returns only answered handled sources", (t) => {
  const db = seed(t);
  const replied = actionItems({ db, status: "pending", repliedOnly: true });
  assert.deepEqual(replied.items.map((item) => item.action_id), [11]);
  assert.equal(replied.count, 1);
});

test("mail-report actions without repliedOnly keeps the full pending set", (t) => {
  const db = seed(t);
  const all = actionItems({ db, status: "pending" });
  assert.deepEqual(all.items.map((item) => item.action_id).sort((a, b) => a - b), [11, 12, 13]);
});
