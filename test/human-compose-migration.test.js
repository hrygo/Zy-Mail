import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { SCHEMA_V2_MIGRATION_ID, readSchemaState } from "../src/db/schema-v2.js";

test("human compose migration creates an independent, durable schema", () => {
  const db = createDatabase(":memory:");
  try {
    initSchema(db);

    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    assert.ok(tables.has("human_compose_sessions"));
    assert.ok(tables.has("human_compose_attachments"));
    assert.ok(tables.has("human_compose_send_attempts"));
    assert.ok(tables.has("human_compose_events"));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);
    // The V1 chain that used to carry 021/022/024 is not a runtime path any
    // more: a fresh install is born as epoch 2 with the same tables and the
    // same immutability triggers. The provenance to check is therefore the
    // epoch-2 baseline marker, not the retired per-feature ids.
    assert.equal(readSchemaState(db).state, "v2");
    assert.equal(
      db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get(SCHEMA_V2_MIGRATION_ID)?.id,
      SCHEMA_V2_MIGRATION_ID,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id IN ('021-human-compose-sessions', '022-human-compose-send-identity', '024-human-compose-intent-immutability')").get().count,
      0,
    );
    assert.ok(db.prepare("PRAGMA table_info(human_compose_sessions)").all().some((column) => column.name === "last_send_id"));

    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, cc_json, bcc_json, subject, html_body,
        text_body, created_at, updated_at
      ) VALUES (?, 1, 'editing', '[]', '[]', '[]', '', '', '', ?, ?)
    `).run("hc_abcdefghijklmnopqrstuvwxyz234567", "2026-09-13T00:00:00.000Z", "2026-09-13T00:00:00.000Z");
    db.prepare(`
      INSERT INTO human_compose_events (event_id, compose_id, event_type, payload_json, created_at)
      VALUES (?, ?, 'created', '{}', ?)
    `).run("he_abcdefghijklmnopqrstuvwxyz234567", "hc_abcdefghijklmnopqrstuvwxyz234567", "2026-09-13T00:00:00.000Z");

    assert.throws(
      () => db.prepare("UPDATE human_compose_events SET payload_json = '{}' WHERE event_id = ?")
        .run("he_abcdefghijklmnopqrstuvwxyz234567"),
      /HUMAN_COMPOSE_EVENT_IMMUTABLE/,
    );
    assert.throws(
      () => db.prepare("DELETE FROM human_compose_events WHERE event_id = ?")
        .run("he_abcdefghijklmnopqrstuvwxyz234567"),
      /HUMAN_COMPOSE_EVENT_IMMUTABLE/,
    );
    // Flipping a `new` session to `reply` is refused twice over: it changes the
    // reviewed intent, and it is an incomplete reply shape (no source email).
    // SQLite does not promise which BEFORE trigger answers first, so the
    // assertion is that the write cannot land, and the immutability of the
    // intent is proven separately below with a change that is otherwise valid.
    assert.throws(
      () => db.prepare("UPDATE human_compose_sessions SET compose_mode = 'reply' WHERE compose_id = ?")
        .run("hc_abcdefghijklmnopqrstuvwxyz234567"),
      /HUMAN_COMPOSE_INTENT_(IMMUTABLE|INVALID)/,
    );
    assert.throws(
      () => db.prepare("UPDATE human_compose_sessions SET target_snapshot_json = '{\"edited\":true}' WHERE compose_id = ?")
        .run("hc_abcdefghijklmnopqrstuvwxyz234567"),
      /HUMAN_COMPOSE_INTENT_IMMUTABLE/,
    );
    assert.equal(
      db.prepare("SELECT compose_mode, target_snapshot_json FROM human_compose_sessions WHERE compose_id = ?")
        .get("hc_abcdefghijklmnopqrstuvwxyz234567").target_snapshot_json,
      "{}",
    );
  } finally {
    db.close();
  }
});
