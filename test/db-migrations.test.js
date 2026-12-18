import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initLegacySchema } from "../src/db/index.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrations, runMigrationsUnlocked } from "../src/db/migrations/runner.js";

/**
 * The V1 migration chain is no longer a runtime path: a fresh database is born
 * as epoch 2 and a durable V1 database is refused rather than repaired (see
 * `test/knowledge-v2/T02.test.js` for those boundaries). The chain still has
 * to be byte-stable and transactional, because it is what `initLegacySchema`
 * builds when the offline migration's fixtures need a genuine source database
 * and because the checksums recorded in a real V1 installation have to be
 * recognised during conversion. These tests therefore drive the chain through
 * `initLegacySchema`, which is the documented way to ask for the V1 shape.
 */

const FIXED_CHECKSUMS = [
  "sha256:4504e9507644c059286f2ce1cb6535fea42fdc2bdf916fa4da4762536605668b",
  "sha256:059ab0e7ec082e2d5c57629e4f79f42b4d282840e8c85e1863bccddd7d1ee48b",
  "sha256:9b70b6dde8ddd7b0fb7022143a94769d5bab478f174ad51a1bba8d81105827f6",
  "sha256:5ae101996d29cbe95589a7d9a37244ea30c3764e2a903fba58d38d0164874d35",
  "sha256:695c04d8c7ec5d41f8195899e8b88a725e326917dca53bbb9fc672aadee54ade",
  "sha256:7b6d4e9f2a1830c5d7e8f90123456789abcdef0123456789abcdef0123456789",
  "sha256:8c7e5f0a3b2941d6e8f90123456789abcdef0123456789abcdef0123456789ab",
  "sha256:9d8e7f6a5b4c39281716151413121110abcdefabcdefabcdefabcdefabcdefab",
  "sha256:ae9f8e7d6c5b4a39281716151413121100abcdefabcdefabcdefabcdefabcdef",
  "sha256:bfaf9e8d7c6b5a49382716151413121100abcdefabcdefabcdefabcdefabcdef",
  "sha256:c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00",
  "sha256:12accede12accede12accede12accede12accede12accede12accede12accede",
  "sha256:91a8abfac4f171fcd5534e065a2c0fc73a1431b173854bdaa893e01d64116263",
  "sha256:478e2f1023ac2196dcc6b0acf375376f9d8407acfec995b74200930115109c47",
  "sha256:9f9bcedc0f5b8d6f14fbf0a7c2ecf2ab1c22554f4f3cb7536f5a53d3c7eaf28a",
  "sha256:016d9a4c7b8123e5f6a901bcdef234567890abcdef1234567890abcdef123456",
  "sha256:0170ff1ce5f8a9c4e2d6b7a1c3f0e8d9b6a2c4f7e1d3b5a9c8e6f4d2b0a1c7e0",
  "sha256:4d27835eaa319752015435be513e0a735c2bcc9bf837e83a44fc1c11867813a3",
  "sha256:d41c7b0530eb3dca5e58e7428e38542b82f71674edbe99924bd191195e3b78e3",
  "sha256:64cd78d71712dc19ff21ad21f0d5c4b6765ac7ea4f0445634f2258a4038a962c",
  "sha256:05dc3a4c0e8641c926f9f4f2ccf6a3c85274d096913a59e0d021ebbe4921ca20",
  "sha256:35d057c26aefd17d31aa36c2ca454ab2bfe97e17151faa5773400d7ddc572397",
  "sha256:23c9e4a87650d1f0a3b2c4d5e6f7081928374655aabbccddeeff001122334455",
  "sha256:24aabbccddeeff00112233445566778899aabbccddeeff001122334455667788",
  "sha256:32d6b176685ffe46c8003d2a6ecda7dd9dced07d00812b553e9bae980de35a90",
  "sha256:9ba022519efa5418badd9aebe1cb61d48340c2f0b6532e3f0e2b9c70781158eb",
  "sha256:5aebd952a19cbc1a85f242d97a8651d67c783d7a4f80fc4537028c48c3ee83dc",
  "sha256:246bb96769a4b919a1fe1206c963764210f13785584406a32f22259da0991837",
  "sha256:6c1f0a7d4b2e8935c07fa1d6b4e29c835d7104af62e9b3c85a0471fd63b8e2a9",
  "sha256:9f4c1e7b2a68d035c7e4b9f1a6d28c503e7b4f9a1c6d2e83b5f07a4c9d1e6b82",
  "sha256:bf8ffcfa4561db1a4f808170223cab0643d88f0f94ec594d89ee644e176e9132",
];

const LEGACY_CHECKSUMS = [
  "sha256:a57fa24f0791dfa22150edeb0933a0b6bab74c85bdd40694501ccdb45dea0116",
  "sha256:807e8cc231d4fa8dfed8557c5d9f923b7809a02753c10088de2ce4a0d9cdf302",
  "sha256:ee44797ff9e7c975d7aedaa9920b57281e2b6464936642c20c97b81d9bb4639e",
];

function schemaSnapshot(db) {
  return db.prepare(`
    SELECT type, name, sql
      FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%'
     ORDER BY type, name
  `).all();
}

test("migration checksums are immutable and published legacy checksums remain compatible", () => {
  const definitions = migrationDefinitions();
  assert.deepEqual(definitions.map((definition) => definition.checksum), FIXED_CHECKSUMS);
  assert.deepEqual(
    definitions.slice(0, LEGACY_CHECKSUMS.length).map((definition) => definition.legacy_checksums),
    LEGACY_CHECKSUMS.map((checksum) => [checksum]),
  );

  const db = createDatabase(":memory:");
  initLegacySchema(db, { appVersion: "1.6.0" });
  const update = db.prepare("UPDATE schema_migrations SET checksum = ? WHERE id = ?");
  definitions.slice(0, LEGACY_CHECKSUMS.length).forEach((definition, index) => update.run(LEGACY_CHECKSUMS[index], definition.id));

  const report = initLegacySchema(db, { appVersion: "1.6.0" });
  assert.deepEqual(report.legacy_checksum_ids, definitions.slice(0, LEGACY_CHECKSUMS.length).map((definition) => definition.id));
  assert.deepEqual(report.applied_ids, []);
  assert.deepEqual(report.repaired_ids, []);
  assert.deepEqual(report.side_effects, []);
  assert.deepEqual(
    db.prepare("SELECT checksum FROM schema_migrations ORDER BY rowid").all().map((row) => row.checksum),
    [...LEGACY_CHECKSUMS, ...FIXED_CHECKSUMS.slice(LEGACY_CHECKSUMS.length)],
  );
  db.close();
});

test("migrations create metadata, apply once, and become no-ops on repeat", () => {
  const db = createDatabase(":memory:");
  const first = initLegacySchema(db, { appVersion: "1.6.0", now: "2026-08-27T00:00:00.000Z" });
  const ids = migrationDefinitions().map((definition) => definition.id);

  assert.deepEqual(first.applied_ids, ids);
  assert.equal(first.verification.every((entry) => entry.ok), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get().count, ids.length);

  const second = initLegacySchema(db, { appVersion: "1.6.0", now: "2026-08-27T00:01:00.000Z" });
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(second.pending_ids, []);
  assert.equal(second.side_effects.length, 0);
  db.close();
});

test("checksum mismatch fails closed before applying pending migrations", () => {
  const db = createDatabase(":memory:");
  const first = migrationDefinitions()[0];
  db.exec(`
    CREATE TABLE schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL,
      app_version TEXT NOT NULL
    )
  `);
  db.prepare("INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?, ?, ?, ?)")
    .run(first.id, "2026-08-27T00:00:00.000Z", "sha256:wrong", "1.5.5");

  assert.throws(
    () => runMigrations(db, { appVersion: "1.6.0" }),
    (error) => error.code === "MIGRATION_CHECKSUM_MISMATCH" && error.migrationId === first.id,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'emails'").get().count, 0);
  db.close();
});

test("dry-run does not create schema, mutate data, or record migrations", () => {
  const db = createDatabase(":memory:");
  const before = schemaSnapshot(db);
  const report = runMigrations(db, {
    appVersion: "1.6.0",
    dryRun: true,
    now: "2026-08-27T00:00:00.000Z",
  });

  assert.equal(report.dry_run, true);
  assert.ok(report.pending_ids.length > 0);
  assert.deepEqual(schemaSnapshot(db), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get().count, 0);
  db.close();
});

test("a failed migration rolls back its schema and data changes", () => {
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions();
  initLegacySchema(db, { appVersion: "1.6.0" });
  const failing = {
    id: "999-test-failure",
    checksum: `sha256:${"0".repeat(64)}`,
    up(database) {
      database.exec("CREATE TABLE should_rollback (value TEXT)");
      database.prepare("INSERT INTO should_rollback (value) VALUES (?)").run("must disappear");
      throw new Error("injected migration failure");
    },
    verify() { return { ok: true }; },
  };

  assert.throws(
    () => runMigrationsUnlocked(db, { appVersion: "1.6.0", definitions: [...definitions, failing] }),
    /injected migration failure/,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'should_rollback'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = ?").get(failing.id).count, 0);
  db.close();
});

test("a synthetic 1.5.5-style schema upgrades without losing local mail data", () => {
  const db = createDatabase(":memory:");
  db.exec(`
    CREATE TABLE emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT UNIQUE,
      subject TEXT NOT NULL,
      from_addr TEXT,
      from_name TEXT,
      to_addr TEXT,
      cc_addr TEXT,
      date TEXT,
      text_body TEXT,
      batch_id TEXT,
      eml_file TEXT,
      in_reply_to TEXT,
      references_hdr TEXT,
      thread_id TEXT,
      created_at TEXT
    );
    CREATE TABLE attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_id INTEGER NOT NULL,
      filename TEXT,
      parsed_path TEXT
    );
    INSERT INTO emails (message_id, subject) VALUES ('legacy-1', 'retain me');
  `);

  const report = runMigrations(db, { appVersion: "1.6.0" });
  const email = db.prepare("SELECT subject, direction, archived_at FROM emails WHERE message_id = ?").get("legacy-1");
  const attachmentColumns = db.prepare("PRAGMA table_info(attachments)").all().map((column) => column.name);
  assert.deepEqual(report.applied_ids, migrationDefinitions().map((definition) => definition.id));
  assert.equal(email.subject, "retain me");
  assert.equal(email.direction, "inbound");
  assert.equal(email.archived_at, null);
  assert.ok(attachmentColumns.includes("remote_id"));
  assert.equal(db.prepare("SELECT committed_index FROM pipeline_cursors WHERE pipeline = 'daily'").get().committed_index, 1);
  db.close();
});
