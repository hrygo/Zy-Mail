import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

test("human compose sessions expose additive intent binding columns and checks", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    const columns = db.prepare("PRAGMA table_info(human_compose_sessions)").all().map((row) => row.name);
    assert.deepEqual(columns.slice(-6), [
      "compose_mode",
      "reply_scope",
      "source_email_id",
      "reply_to_api_mid",
      "reply_target_rfc_message_id",
      "target_snapshot_json",
    ]);
    const sessionSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'human_compose_sessions'").get().sql;
    assert.match(sessionSql, /compose_mode/);
    assert.match(sessionSql, /reply_scope/);
    assert.match(sessionSql, /target_snapshot_json/);
  } finally {
    db.close();
  }
});
