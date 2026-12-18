import { createDatabase } from "../../src/db/driver.js";
import { initSchema } from "../../src/db/index.js";

let nextMessageNumber = 1;

export function createTestDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

export function insertEmail(db, values = {}) {
  const row = {
    message_id: values.message_id || `test-mail-${nextMessageNumber++}`,
    subject: values.subject || "subject",
    from_addr: values.from_addr || "sender@example.com",
    from_name: values.from_name || "Sender",
    to_addr: values.to_addr || "me@example.com",
    cc_addr: values.cc_addr || "",
    date: values.date || "2026-08-27T08:00:00+08:00",
    text_body: values.text_body || "body",
    to_list: values.to_list ?? JSON.stringify(["me@example.com"]),
    cc_list: values.cc_list ?? JSON.stringify([]),
    is_read: values.is_read ?? 0,
    archived_at: values.archived_at ?? null,
    source: values.source || "webui",
    direction: values.direction || "inbound",
  };
  const result = db.prepare(`
    INSERT INTO emails
      (message_id, subject, from_addr, from_name, to_addr, cc_addr, date,
       text_body, to_list, cc_list, is_read, archived_at, source, direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.message_id,
    row.subject,
    row.from_addr,
    row.from_name,
    row.to_addr,
    row.cc_addr,
    row.date,
    row.text_body,
    row.to_list,
    row.cc_list,
    row.is_read,
    row.archived_at,
    row.source,
    row.direction,
  );
  return Number(result.lastInsertRowid);
}
