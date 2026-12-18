/**
 * T02 - schema epoch 2 and the seven-table baseline.
 *
 * The claim this file exists to make falsifiable is a count: 38 knowledge and
 * controlled-work-area tables become 7, 44 business tables stay, and the
 * database holds 51 ordinary tables. A count is easy to assert and easy to
 * cheat, so the assertions here are made against a database actually built from
 * src/db/schema-v2.sql, and they check for virtual tables too -- a shadow FTS
 * index would leave the count at 51 while putting the old retrieval machinery
 * straight back.
 *
 * The second half is the direction of refusal. A current revision that belongs
 * to another entry must not commit, a revision must not be edited after the
 * fact, sensitivity must not fall, and an old binary pointed at this database
 * must stop rather than helpfully recreate what was removed.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { initLegacySchema } from "../../src/db/index.js";
import {
  KNOWLEDGE_V2_TABLES,
  SCHEMA_EPOCH_V2,
  SCHEMA_V2_MIGRATION_ID,
  SCHEMA_V2_SQL_PATH,
  SCHEMA_V2_TABLE_COUNT,
  createSchemaV2,
  readSchemaState,
  schemaV2Checksum,
  schemaV2Sql,
  verifySchemaV2,
} from "../../src/db/schema-v2.js";
import {
  migrationStateFrom,
  runMigrations,
  runMigrationsUnlocked,
} from "../../src/db/migrations/runner.js";
import { migrationDefinitions } from "../../src/db/migrations/definitions.js";
import { createCurrentSchemaV2 } from "../helpers/v2-current.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RETAINED_CORE = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "docs/plans/2026-10-03-knowledge-v2/evidence/retained-core-tables.json"), "utf8"),
);
const RETIRED = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "docs/plans/2026-10-03-knowledge-v2/evidence/baseline-schema.json"), "utf8"),
).tables.map((table) => table.name).filter((name) => !RETAINED_CORE.includes(name) && name !== "sqlite_sequence");
// Four of the 38 retired names are reused by the new seven -- the entry, its
// revisions, its events and its resource store kept their names and lost their
// old shape. Those are checked by column and trigger, not by name.
const REUSED_NAMES = new Set(KNOWLEDGE_V2_TABLES);
const RESURRECTED = RETIRED.filter((name) => !REUSED_NAMES.has(name));

const temporaries = [];
after(() => {
  for (const dir of temporaries) rmSync(dir, { recursive: true, force: true });
});

function temporaryDir() {
  const dir = mkdtempSync(join(tmpdir(), "zymail-knowledge-v2-t02-"));
  temporaries.push(dir);
  return dir;
}

function freshV2Database() {
  const db = createDatabase(":memory:");
  createCurrentSchemaV2(db, { appVersion: "test", now: "2026-10-04T00:00:00.000Z" });
  return db;
}

function seedEntry(db, {
  entryId = "ke_alpha",
  revisionId = "kr_alpha_1",
  scopeId = "personal",
  sensitivity = "normal",
  status = "active",
} = {}) {
  // Both rows land in one transaction: the entry points at its current revision
  // and the revision points back at its entry. Only the first half is deferred,
  // so the order is fixed: entry first, then the revision it already names.
  // Split across two transactions neither would ever see the other.
  db.transaction(() => {
    db.prepare(
      `INSERT INTO knowledge_entries
       (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id, version, created_at, updated_at)
     VALUES (?, ?, 'rule', ?, ?, ?, ?, 1, '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')`,
    ).run(entryId, scopeId, `identity-${entryId}`, status, sensitivity, revisionId);
    db.prepare(
      `INSERT INTO knowledge_revisions
       (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
      VALUES (?, ?, 1, NULL, 'create', '标题', '结论',
              '{"schema_version":1,"blocks":[]}', '[]', '{}', 'sha256:content', 'sha256:revision', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run(revisionId, entryId);
  })();
}

describe("T02 the seven-table baseline", () => {
  it("builds 51 ordinary tables from the committed schema file", () => {
    const baselineDb = createDatabase(":memory:");
    try {
      createSchemaV2(baselineDb, { appVersion: "test", now: "2026-10-04T00:00:00.000Z" });
      const baselineTables = baselineDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all().map((row) => row.name);
      assert.equal(baselineTables.length, SCHEMA_V2_TABLE_COUNT);
      assert.equal(verifySchemaV2(baselineDb).ok, true, JSON.stringify(verifySchemaV2(baselineDb).problems));
    } finally {
      baselineDb.close();
    }

    const db = freshV2Database();
    try {
      const verified = verifySchemaV2(db);
      assert.equal(verified.ok, true, JSON.stringify(verified.problems));
      assert.equal(verified.tables, SCHEMA_V2_TABLE_COUNT);
    } finally {
      db.close();
    }
  });

  it("counts all seven knowledge tables and no others in the domain", () => {
    const db = freshV2Database();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name);
    for (const name of KNOWLEDGE_V2_TABLES) assert.ok(tables.includes(name), name);
    assert.deepEqual(KNOWLEDGE_V2_TABLES.length, 7);
    db.close();
  });

  it("retains all 44 business tables", () => {
    const db = freshV2Database();
    const tables = new Set(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    const missing = RETAINED_CORE.filter((name) => !tables.has(name));
    assert.deepEqual(missing, []);
    assert.equal(RETAINED_CORE.length, 44);
    db.close();
  });

  it("creates none of the 38 retired tables", () => {
    const db = freshV2Database();
    const tables = new Set(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    const resurrected = RESURRECTED.filter((name) => tables.has(name));
    assert.deepEqual(resurrected, []);
    assert.equal(RETIRED.length, 38);
    assert.equal(RESURRECTED.length, 34);
    db.close();
  });

  it("creates no virtual table, so no knowledge FTS shadow can hide in the count", () => {
    const db = freshV2Database();
    const virtual = db.prepare(
      "SELECT name FROM sqlite_master WHERE sql IS NOT NULL AND UPPER(sql) LIKE '%VIRTUAL TABLE%'",
    ).all();
    assert.deepEqual(virtual, []);
    db.close();
  });

  it("computes the checksum from the file rather than asserting a transcribed one", () => {
    const onDisk = readFileSync(SCHEMA_V2_SQL_PATH, "utf8");
    assert.equal(schemaV2Sql(), onDisk);
    assert.equal(
      schemaV2Checksum(),
      `sha256:${createHash("sha256").update(onDisk).digest("hex")}`,
    );
  });
});

describe("T02 refuses the wrong current revision", () => {
  it("refuses a current revision that belongs to another entry", () => {
    const db = freshV2Database();
    seedEntry(db, { entryId: "ke_alpha", revisionId: "kr_alpha_1" });
    seedEntry(db, { entryId: "ke_beta", revisionId: "kr_beta_1" });
    assert.throws(
      () => db.prepare(
        "UPDATE knowledge_entries SET current_revision_id = 'kr_beta_1' WHERE entry_id = 'ke_alpha'",
      ).run(),
      /FOREIGN KEY|constraint/i,
    );
    assert.equal(
      db.prepare("SELECT current_revision_id FROM knowledge_entries WHERE entry_id = 'ke_alpha'").get().current_revision_id,
      "kr_alpha_1",
    );
    db.close();
  });

  it("refuses a revision whose citation names a source that does not exist", () => {
    const db = freshV2Database();
    assert.throws(() => db.prepare(
      `INSERT INTO knowledge_revisions
         (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
          document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
       VALUES ('kr_orphan_1', 'ke_orphan', 1, NULL, 'create', 'T', 'C',
               '{"schema_version":1,"blocks":[]}',
               '[{"id":"cite_x","source_version_id":"sv_missing"}]', '{}', 'sha256:c', 'sha256:r', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run(), /CITATION_SOURCE_INVALID/);
    db.close();
  });

  it("refuses a quote block that cites nothing", () => {
    const db = freshV2Database();
    assert.throws(() => db.prepare(
      `INSERT INTO knowledge_revisions
         (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
          document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
       VALUES ('kr_quote_1', 'ke_quote', 1, NULL, 'create', 'T', 'C',
               '{"schema_version":1,"blocks":[{"id":"b1","kind":"quote","text":"q","citation_ids":[]}]}',
               '[]', '{}', 'sha256:c', 'sha256:r', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run(), /QUOTE_CITATION_REQUIRED/);
    db.close();
  });
});

describe("T02 immutability and escalation", () => {
  it("refuses to edit or delete a revision", () => {
    const db = freshV2Database();
    seedEntry(db);
    assert.throws(() => db.prepare("UPDATE knowledge_revisions SET title = '新' WHERE revision_id = 'kr_alpha_1'").run(), /REVISION_IMMUTABLE/);
    assert.throws(() => db.prepare("DELETE FROM knowledge_revisions WHERE revision_id = 'kr_alpha_1'").run(), /REVISION_IMMUTABLE/);
    db.close();
  });

  it("refuses to edit or delete an event", () => {
    const db = freshV2Database();
    db.prepare(
      "INSERT INTO workspace_events (seq, event_id, aggregate_type, aggregate_id, event_type, actor, payload_hash, payload_json, created_at) VALUES (1, 'ev_000001', 'knowledge_entry', 'ke_alpha', 'created', 'tester', 'sha256:p', '{}', '2026-10-04T00:00:00.000Z')",
    ).run();
    assert.throws(() => db.prepare("UPDATE workspace_events SET event_type = 'changed' WHERE seq = 1").run(), /EVENT_IMMUTABLE/);
    assert.throws(() => db.prepare("DELETE FROM workspace_events WHERE seq = 1").run(), /EVENT_IMMUTABLE/);
    db.close();
  });

  it("lets sensitivity rise and refuses to let it fall", () => {
    const db = freshV2Database();
    seedEntry(db, { sensitivity: "sensitive" });
    assert.throws(() => db.prepare("UPDATE knowledge_entries SET sensitivity = 'normal' WHERE entry_id = 'ke_alpha'").run(), /SENSITIVITY_DOWNGRADE_FORBIDDEN/);
    db.prepare("UPDATE knowledge_entries SET sensitivity = 'restricted' WHERE entry_id = 'ke_alpha'").run();
    assert.equal(db.prepare("SELECT sensitivity FROM knowledge_entries WHERE entry_id = 'ke_alpha'").get().sensitivity, "restricted");
    db.close();
  });

  it("refuses to rewrite the identity of an existing operation", () => {
    const db = freshV2Database();
    db.prepare(
      `INSERT INTO workspace_operations
         (operation_id, parent_operation_id, scope_id, principal_id, kind, action, request_key, request_hash,
          status, effect_state, request_json, created_at, updated_at)
       VALUES ('op_alpha', NULL, 'personal', 'local', 'knowledge_write', 'create', 'req_alpha_1', 'sha256:h',
               'succeeded', 'applied', '{}', '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')`,
    ).run();
    assert.throws(() => db.prepare("UPDATE workspace_operations SET request_hash = 'sha256:other' WHERE operation_id = 'op_alpha'").run(), /OPERATION_IDENTITY_IMMUTABLE/);
    db.prepare("UPDATE workspace_operations SET status = 'succeeded' WHERE operation_id = 'op_alpha'").run();
    db.close();
  });

  it("refuses to index a revision that is not the current active one", () => {
    const db = freshV2Database();
    seedEntry(db);
    // A second revision the entry does not point at yet. Indexing it would put
    // a superseded text into current search results, which is the exact failure
    // the trigger exists to stop.
    db.prepare(
      `INSERT INTO knowledge_revisions
         (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
          document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
       VALUES ('kr_alpha_2', 'ke_alpha', 2, 'kr_alpha_1', 'revise', '旧标题', '旧结论',
               '{"schema_version":1,"blocks":[]}', '[]', '{}', 'sha256:c2', 'sha256:r2', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run();
    assert.throws(() => db.prepare(
      "INSERT INTO knowledge_terms (token, entry_id, revision_id, field, tf) VALUES ('审批', 'ke_alpha', 'kr_alpha_2', 'title', 1)",
    ).run(), /INDEX_REVISION_NOT_CURRENT/);
    db.prepare(
      "INSERT INTO knowledge_terms (token, entry_id, revision_id, field, tf) VALUES ('审批', 'ke_alpha', 'kr_alpha_1', 'title', 1)",
    ).run();
    db.close();
  });
});

describe("T02 epoch boundaries", () => {
  it("stamps user_version and an epoch marker a V1 binary cannot recognise", () => {
    const db = freshV2Database();
    assert.equal(readSchemaState(db).state, "v2");
    assert.equal(readSchemaState(db).epoch, SCHEMA_EPOCH_V2);
    const marker = db.prepare("SELECT * FROM schema_migrations WHERE id = ?").get(SCHEMA_V2_MIGRATION_ID);
    assert.ok(marker, "the epoch marker is what makes an old binary stop");
    assert.equal(marker.checksum, schemaV2Checksum());
    db.close();
  });

  it("refuses an unknown migration and creates no old table when a V1 binary opens it", () => {
    const dir = temporaryDir();
    const dbPath = join(dir, "v2.db");
    const db = createDatabase(dbPath);
    createSchemaV2(db, { appVersion: "test" });
    db.close();

    const asV1 = createDatabase(dbPath);
    assert.throws(
      () => runMigrationsUnlocked(asV1, { appVersion: "old", definitions: migrationDefinitions() }),
      (error) => {
        assert.equal(error.code, "UNKNOWN_MIGRATION");
        assert.equal(error.migrationId, SCHEMA_V2_MIGRATION_ID);
        return true;
      },
    );
    const tables = new Set(asV1.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    const resurrected = RESURRECTED.filter((name) => tables.has(name));
    assert.deepEqual(resurrected, [], "the old chain must not have created anything");
    assert.equal(tables.size, SCHEMA_V2_TABLE_COUNT);
    asV1.close();
  });

  it("never loads the V1 chain for a V2 database", () => {
    const db = freshV2Database();
    let loaded = 0;
    const report = runMigrations(db, {
      appVersion: "test",
      definitions: () => { loaded += 1; return migrationDefinitions(); },
    });
    assert.equal(loaded, 0, "the V1 definition chain must not even be constructed");
    assert.equal(report.epoch, 2);
    assert.deepEqual(report.pending_ids, []);
    assert.equal(report.verification[0].ok, true);
    db.close();
  });

  it("reports a V2 database as current rather than as an unknown migration", () => {
    const db = freshV2Database();
    const state = migrationStateFrom(db);
    assert.equal(state.status, "current");
    assert.deepEqual(state.unknown_ids, []);
    db.close();
  });

  it("creates a fresh database as epoch 2 instead of as the shape this epoch deletes", () => {
    const dir = temporaryDir();
    const dbPath = join(dir, "fresh.db");
    const db = createDatabase(dbPath);
    assert.equal(readSchemaState(db).state, "empty");
    const report = runMigrations(db, { appVersion: "test" });
    assert.equal(readSchemaState(db).state, "v2");
    assert.equal(report.epoch, 2);
    assert.equal(verifySchemaV2(db).tables, SCHEMA_V2_TABLE_COUNT);
    const tables = new Set(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all().map((row) => row.name));
    assert.deepEqual(RESURRECTED.filter((name) => tables.has(name)), [], "a fresh install is not born as V1");
    db.close();
  });

  it("refuses a V1 database instead of repairing it, and still answers a dry run", () => {
    const dir = temporaryDir();
    const dbPath = join(dir, "v1.db");
    const db = createDatabase(dbPath);
    initLegacySchema(db, { appVersion: "1.17.14" });
    assert.equal(readSchemaState(db).state, "v1");

    // An operator asking "what would happen" gets a report, not an exception.
    const probe = runMigrations(db, { appVersion: "test", dryRun: true });
    assert.equal(probe.migration_required, true);
    assert.equal(probe.schema_state, "v1");
    assert.equal(probe.next_action, "run_migration");

    // The writable path refuses -- even with nothing pending -- because the V1
    // chain is no longer a runtime path.
    assert.throws(
      () => runMigrations(db, { appVersion: "test" }),
      (error) => {
        assert.equal(error.code, "MIGRATION_REQUIRED");
        assert.equal(error.next_action, "run_migration");
        return true;
      },
    );
    assert.equal(readSchemaState(db).state, "v1", "the refused database keeps the shape it had");
    db.close();
  });
});
