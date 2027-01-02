import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { createSchemaV2, SCHEMA_V2_MIGRATION_ID, verifySchemaV2 } from "../src/db/schema-v2.js";
import { runMigrations, migrationStateFrom } from "../src/db/migrations/runner.js";
import { createSearchIndexSchema } from "../src/db/index.js";
import { createAuxiliaryTables } from "../src/db/auxiliary-tables.js";
import { hashSourceValue } from "../src/upgrade/catalog.js";
import { generateSupportedUpgradeSources, SUPPORTED_UPGRADE_SOURCES } from "../src/db/migrations/supported-upgrade-sources.js";
import { runV2Migrations, targetSchemaIdentity, v2MigrationDefinitions, v2MigrationState } from "../src/upgrade/v2.js";

const FIRST_SQL = "CREATE TABLE v2_test_one (id INTEGER PRIMARY KEY)";
const SECOND_SQL = "CREATE TABLE v2_test_two (id INTEGER PRIMARY KEY)";
const definition = (id, sql, verify = () => true) =>
  ({ id, checksum: hashSourceValue({ id, sql }), up: (db) => db.exec(sql), verify });
const one = definition("v2-001-test-one", FIRST_SQL);
const two = definition("v2-002-test-two", SECOND_SQL);
function fixture(callback) {
  const db = createDatabase(":memory:");
  try { createSchemaV2(db, { appVersion: "1.18.1" }); return callback(db); }
  finally { db.close(); }
}

test("the shipped V2 chain preserves the baseline and all published migration checksums", () => {
  assert.deepEqual(v2MigrationDefinitions().map(({ id, checksum }) => [id, checksum]), [
    ["v2-001-daily-capture-quota", "sha256:71e977efda797841bc9cbc08db0576dd1a7a4c6541e4548181f9a3bb3b1e44a2"],
    ["v2-002-action-admission-identity", "sha256:17e4dcab574d0cb8a5615e3e41e3ed1c3540d0c95ad272ca2900e2f3fad58c10"],
    ["v2-003-daily-reports", "sha256:66486dd7243520628c0a4d4dceeedf7e685205e9853968b004d55a50f309a014"],
    ["v2-004-classifications-effective-index", "sha256:9b5f2c4e8a1d7c3f6e0b4a9d2f7c1e8b5a3d6f9c2e4b7a1d8f3c6e9b2a5d4f1c"],
    ["v2-005-priority-rule-history", "sha256:3aca0979beb05562cc9e19832460d7d963a5a9ac2c91384ec52ec38675ef0317"],
    ["v2-006-agent-handoff-runtime", "sha256:c0c19c64e38494f9e04444458021635c566bd49d07ea628159e917558a807c98"],
  ]);
  assert.equal(Object.isFrozen(v2MigrationDefinitions()), true);
  const identity = targetSchemaIdentity();
  assert.deepEqual(SUPPORTED_UPGRADE_SOURCES.target_schema, identity);
  assert.deepEqual(generateSupportedUpgradeSources(), SUPPORTED_UPGRADE_SOURCES);
  assert.equal(identity.epoch, 2);
  assert.equal(identity.migration_head, "v2-006-agent-handoff-runtime");
  assert.match(identity.schema_fingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.match(identity.schema_hash, /^sha256:[a-f0-9]{64}$/);
  fixture((db) => {
    assert.equal(runV2Migrations(db).verification.every((row) => row.ok), true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n, 59);
  });
});

test("upgrading an existing V2 database preserves triage and adds empty priority history receipts", () => fixture((db) => {
  runV2Migrations(db, { definitions: v2MigrationDefinitions().slice(0, -2) });
  db.exec(`
    INSERT INTO emails (id, message_id, subject) VALUES (1, 'triage-open', 'Open'), (2, 'triage-spam', 'Spam');
    INSERT INTO email_triage (email_id, state, version) VALUES (1, 'open', 2), (2, 'spam', 3);
  `);
  const before = db.prepare("SELECT * FROM email_triage ORDER BY email_id").all();
  assert.deepEqual(runV2Migrations(db).applied_ids, [
    "v2-005-priority-rule-history",
    "v2-006-agent-handoff-runtime",
  ]);
  const schema = verifySchemaV2(db);
  assert.equal(schema.ok, true, schema.problems.join("; "));
  assert.ok(schema.incremental_tables.includes("priority_rule_history_receipts"));
  const rows = db.prepare("SELECT * FROM email_triage ORDER BY email_id").all();
  assert.deepEqual(rows.map((row) => ({ ...row })), before.map((row) => ({ ...row, restored_from_spam: 0 })));
  assert.throws(() => db.exec("UPDATE email_triage SET restored_from_spam = 2"), /CHECK constraint failed/);

  assert.equal(db.prepare("SELECT count(*) AS n FROM priority_rule_history_receipts").get().n, 0);
  const record = db.prepare("INSERT INTO priority_rule_history_receipts VALUES (?, 1, NULL, 5000, 3, 1, ?)");
  record.run("first-hash", "first-backup.sqlite");
  assert.throws(() => record.run("first-hash", "second-backup.sqlite"), /token_hash/);
  assert.throws(() => record.run("second-hash", "first-backup.sqlite"), /backup_name/);
  record.run("second-hash", null);
  assert.deepEqual(db.prepare("SELECT token_hash FROM priority_rule_history_receipts ORDER BY rowid").all()
    .map((row) => row.token_hash), ["first-hash", "second-hash"]);
}));

test("each V2 migration executes and registers exactly once in order", () => fixture((db) => {
  const args = { definitions: [one, two], appVersion: "1.18.2" };
  assert.deepEqual(v2MigrationState(db, args).pending_ids, [one.id, two.id]);
  const before = db.prepare("SELECT * FROM schema_migrations").all();
  const report = runV2Migrations(db, args);
  assert.deepEqual(report.applied_ids, [one.id, two.id]);
  assert.deepEqual(db.prepare("SELECT id FROM schema_migrations ORDER BY rowid").all().map((row) => row.id),
    [SCHEMA_V2_MIGRATION_ID, one.id, two.id]);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id=?").all(SCHEMA_V2_MIGRATION_ID), before);
  assert.deepEqual(runV2Migrations(db, args).applied_ids, []);
  assert.equal(v2MigrationState(db, args).status, "current");
}));

test("failed up and failed verify roll back schema, data and success ledger", () => {
  for (const upFails of [false, true]) fixture((db) => {
    const failed = { ...two,
      up: (handle) => { handle.exec(SECOND_SQL); if (upFails) throw new Error("injected-up-failure"); },
      verify: () => ({ ok: false }),
    };
    assert.throws(() => runV2Migrations(db, { definitions: [one, failed] }));
    assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE id=?").get(one.id).n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE id=?").get(two.id).n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='v2_test_two'").get().n, 0);
    assert.deepEqual(runV2Migrations(db, { definitions: [one, two] }).applied_ids, [two.id]);
  });
});

test("unknown IDs, changed checksums, gaps and reordered definitions fail before any migration", () => {
  const cases = [
    ["INSERT INTO schema_migrations VALUES('legacy-031','x','sha256:unknown','1.17.0')", "UNKNOWN_MIGRATION"],
    ["UPDATE schema_migrations SET checksum='sha256:unknown'", "MIGRATION_CHECKSUM_MISMATCH"],
    [`INSERT INTO schema_migrations VALUES('${two.id}','x','${two.checksum}','1.18.1')`, "MIGRATION_ORDER_CONFLICT"],
  ];
  for (const [sql, code] of cases) fixture((db) => {
    db.exec(sql);
    const before = db.prepare("SELECT * FROM schema_migrations").all();
    assert.throws(() => runV2Migrations(db, { definitions: [one, two] }), { code });
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations").all(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='v2_test_one'").get().n, 0);
  });
  fixture((db) => assert.throws(() => runV2Migrations(db, { definitions: [two, one] }),
    { code: "MIGRATION_ORDER_CONFLICT" }));
});

test("unknown structure is refused even if epoch, baseline marker and table count match", () => fixture((db) => {
  db.exec("ALTER TABLE emails ADD COLUMN unknown_business_field TEXT");
  assert.equal(migrationStateFrom(db).status, "unknown_schema");
  assert.throws(() => runMigrations(db), { code: "UPGRADE_SOURCE_CONFLICT" });
  assert.throws(() => runV2Migrations(db, { definitions: [one] }), { code: "UPGRADE_SOURCE_CONFLICT" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='v2_test_one'").get().n, 0);
}));

test("fresh and already-migrated V2 databases share one runtime migration path", () => {
  const fresh = createDatabase(":memory:");
  try {
    runMigrations(fresh);
    assert.equal(migrationStateFrom(fresh).status, "current");
    assert.equal(runMigrations(fresh).verification.every((row) => row.ok), true);
    assert.deepEqual(runMigrations(fresh, { dryRun: true }).applied_ids, []);
    fresh.prepare("UPDATE schema_migrations SET checksum='unknown'").run();
    assert.equal(migrationStateFrom(fresh).status, "checksum_mismatch");
    assert.throws(() => runMigrations(fresh), { code: "MIGRATION_CHECKSUM_MISMATCH" });
  } finally { fresh.close(); }
});

test("target fingerprint includes normalized DDL and the ordered incremental checksums", () => {
  const first = targetSchemaIdentity({ definitions: [one] });
  const second = targetSchemaIdentity({ definitions: [one, two] });
  assert.equal(first.migration_head, one.id);
  assert.notEqual(first.schema_hash, second.schema_hash);
  assert.notEqual(first.schema_fingerprint, second.schema_fingerprint);
  assert.notEqual(first.schema_fingerprint,
    targetSchemaIdentity({ definitions: [{ ...one, checksum: `sha256:${"f".repeat(64)}` }] }).schema_fingerprint);
});

test("lawful optional mail index and OAB cache are validated outside the core fingerprint", () => fixture((db) => {
  createSearchIndexSchema(db);
  createAuxiliaryTables(db);
  assert.equal(runV2Migrations(db).verification.every((row) => row.ok), true);
  for (const name of ["knowledge_fts_custom", "evidence_fts", "emails_fts_unknown"]) {
    db.exec(`CREATE TABLE ${name}(id INTEGER)`);
    assert.throws(() => runV2Migrations(db), { code: "UPGRADE_SOURCE_CONFLICT" });
    db.exec(`DROP TABLE ${name}`);
  }
  db.exec("ALTER TABLE oab_contacts ADD COLUMN private_business TEXT");
  assert.throws(() => runV2Migrations(db), { code: "UPGRADE_SOURCE_CONFLICT" });
}));
