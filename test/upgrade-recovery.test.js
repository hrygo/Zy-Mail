import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import { hashSourceValue } from "../src/upgrade/catalog.js";
import { createDatabase } from "../src/db/driver.js";
import { createSchemaV2 } from "../src/db/schema-v2.js";
import { createCurrentSchemaV2 } from "./helpers/v2-current.js";

async function withJournal(callback) {
  const { createUpgradeJournal, readUpgradeJournal, decideRecovery } = await import("../src/upgrade/journal.js");
  const home = mkdtempSync(join(tmpdir(), "zymail-upgrade-journal-"));
  const jobRoot = join(home, "data", "upgrade", "jobs", "up_recovery");
  mkdirSync(jobRoot, { recursive: true });
  const policy = generateSupportedUpgradeSources();
  const build = { build_id: `sha256:${"a".repeat(32)}`, source_revision: "b".repeat(40),
    target_version: policy.target_version, package_sha256: `sha256:${"c".repeat(64)}`,
    policy_hash: policy.policy_hash, migration_bundle_hash: policy.migration_bundle_hash };
  const input = {
    from: { version: null, epoch: 0, migration_head: null, schema_hash: null,
      runtime: null, marker: null, route: "fresh", evidence: [] },
    to: build, job_root: jobRoot, policy_hash: policy.policy_hash, package_sha256: build.package_sha256,
    target_schema: policy.target_schema,
    paths: { home, db: join(home, "data", "mail.db"), config: join(home, "config.toml"),
      activation_marker: join(home, "data", "migration", "activation-marker.json"),
      maintenance_marker: join(home, "data", "upgrade", "maintenance.json"),
      runtime_dir: null, app_root: null, backup_root: join(jobRoot, "backups"), objects_root: join(jobRoot, "objects") },
  };
  const options = { input, policy };
  try { await callback({ createUpgradeJournal, readUpgradeJournal, decideRecovery, options, jobRoot, home, build }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

const PHASES = ["quiesced", "backed_up", "prepared", "verified", "db_switched", "runtime_switched", "accepted"];
const advance = (journal, phase) => { journal.begin(phase); journal.complete(phase); };

test("each file transition has a durable intent before its completion and cannot move backward", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, options, jobRoot, home }) => {
    const journal = createUpgradeJournal(options);
    assert.equal(journal.current().phase, "inspected");
    for (const phase of PHASES) {
      const before = journal.current();
      journal.begin(phase, { asset_hash: hashSourceValue({ phase }) });
      const persisted = readUpgradeJournal({ home, jobRoot });
      assert.equal(persisted.journal.phase, before.phase);
      assert.equal(persisted.journal.intent.phase, phase);
      assert.equal(persisted.journal.intent.evidence.asset_hash, hashSourceValue({ phase }));
      journal.complete(phase, { report_hash: hashSourceValue({ phase, ok: true }) });
      assert.equal(readUpgradeJournal({ home, jobRoot }).journal.phase, phase);
      assert.equal(journal.current().intent, null);
    }
    assert.throws(() => journal.begin("prepared"), { code: "UPGRADE_JOB_CONFLICT" });
    assert.throws(() => journal.begin("completed"), { code: "UPGRADE_JOB_CONFLICT" });
    assert.throws(() => journal.complete("accepted"), { code: "UPGRADE_JOB_CONFLICT" });
    assert.equal(existsSync(join(jobRoot, "write-intent.json")), false);
  });
});

test("write intent survives failure between the independent record and the main journal", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, decideRecovery, options, jobRoot, home, build }) => {
    let fail = false;
    const journal = createUpgradeJournal({ ...options, beforeWrite: ({ kind }) => {
      if (fail && kind === "journal") throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
    } });
    for (const phase of PHASES) advance(journal, phase);
    fail = true;
    assert.throws(() => journal.begin("write_intent"), { code: "ENOSPC" });
    const loaded = readUpgradeJournal({ home, jobRoot });
    assert.equal(loaded.journal.phase, "accepted");
    assert.equal(loaded.journal.write_intent, false);
    assert.equal(loaded.writeIntent.present, true);
    assert.equal(loaded.writeIntent.valid, true);
    const decision = decideRecovery({ journal: loaded.journal, build,
      observed: { writeIntent: loaded.writeIntent, restorePairSafe: true } });
    assert.equal(decision.action, "preserve_active");
    assert.equal(decision.code, "UPGRADE_RECOVERY_REQUIRED");
  });
});

test("a completed task tolerates changed database content and never loses write intent", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, decideRecovery, options, home, jobRoot, build }) => {
    const journal = createUpgradeJournal(options);
    for (const phase of PHASES) advance(journal, phase);
    advance(journal, "write_intent");
    advance(journal, "completed");
    const loaded = readUpgradeJournal({ home, jobRoot });
    assert.equal(loaded.journal.write_intent, true);
    assert.equal(loaded.writeIntent.valid, true);
    assert.equal(decideRecovery({ journal: loaded.journal, build,
      observed: { writeIntent: loaded.writeIntent, completionMatches: true,
        activatedDatabaseMatches: true, targetRuntimeMatches: true,
        databaseFileHashMatchesCandidate: false } }).action, "no_op");
    for (const broken of ["completionMatches", "activatedDatabaseMatches", "targetRuntimeMatches"]) {
      const observed = { writeIntent: loaded.writeIntent, completionMatches: true,
        activatedDatabaseMatches: true, targetRuntimeMatches: true, [broken]: false };
      assert.equal(decideRecovery({ journal: loaded.journal, build, observed }).action, "preserve_active");
    }
  });
});

test("original open marker alone cannot prove the target database received writes", async () => {
  await withJournal(({ createUpgradeJournal, decideRecovery, options, build }) => {
    const journal = createUpgradeJournal(options);
    const observed = { marker: { status: "writes_enabled" }, activatedDatabaseMatches: false,
      sourceMatches: true, sourceRuntimeMatches: true, writesClosed: true };
    assert.equal(decideRecovery({ journal: journal.current(), build, observed }).action, "resume");
    observed.activatedDatabaseMatches = true;
    assert.equal(decideRecovery({ journal: journal.current(), build, observed }).action, "preserve_active");
  });
});

test("a switched database never resumes onto an unverified candidate or old runtime", async () => {
  await withJournal(({ createUpgradeJournal, decideRecovery, options, build }) => {
    const journal = createUpgradeJournal(options);
    for (const phase of PHASES.slice(0, 4)) advance(journal, phase);
    journal.begin("db_switched");
    const observed = { writesClosed: true, activatedDatabaseMatches: true,
      targetCandidateMatches: true, originalAssetsMatch: true };
    assert.deepEqual(decideRecovery({ journal: journal.current(), build, observed }),
      { action: "resume", phase: "db_switched", code: "OK" });
    observed.targetCandidateMatches = false;
    assert.equal(decideRecovery({ journal: journal.current(), build, observed }).action, "refuse");
    observed.restorePairSafe = true;
    assert.equal(decideRecovery({ journal: journal.current(), build, observed }).action, "restore_pair");
  });
});

test("missing, torn, tampered or foreign logs cannot authorize restoration", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, decideRecovery, options, jobRoot, home, build }) => {
    const journal = createUpgradeJournal(options);
    const original = journal.current();
    for (const invalid of [null, {}, { ...original, phase: "accepted" },
      { ...original, checksum: `sha256:${"0".repeat(64)}` }]) {
      assert.equal(decideRecovery({ journal: invalid, build,
        observed: { restorePairSafe: true, writesClosed: true } }).action, "preserve_active");
    }
    const path = join(jobRoot, "journal.json");
    writeFileSync(path, '{"schema_version":');
    const loaded = readUpgradeJournal({ home, jobRoot });
    assert.equal(loaded.journal, null);
    assert.equal(loaded.code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(readFileSync(path, "utf8"), '{"schema_version":', "inspection is read-only");
    assert.equal(decideRecovery({ journal: original, build: { ...build, build_id: "different" },
      observed: { sourceMatches: true, sourceRuntimeMatches: true, writesClosed: true } }).code, "UPGRADE_JOB_CONFLICT");
  });
});

test("an unreadable or foreign write-intent record remains an irreversible warning", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, decideRecovery, options, jobRoot, home, build }) => {
    const journal = createUpgradeJournal(options);
    writeFileSync(join(jobRoot, "write-intent.json"), "torn intent");
    const loaded = readUpgradeJournal({ home, jobRoot });
    assert.equal(loaded.writeIntent.present, true);
    assert.equal(loaded.writeIntent.valid, false);
    assert.equal(decideRecovery({ journal: journal.current(), build,
      observed: { writeIntent: loaded.writeIntent, sourceMatches: true,
        sourceRuntimeMatches: true, writesClosed: true, restorePairSafe: true } }).action, "preserve_active");
    for (const phase of PHASES) advance(journal, phase);
    assert.throws(() => journal.begin("write_intent"), { code: "UPGRADE_RECOVERY_REQUIRED" });
    assert.equal(readFileSync(join(jobRoot, "write-intent.json"), "utf8"), "torn intent");
  });
});

test("journal writers reject altered input and stale competing handles", async () => {
  await withJournal(({ createUpgradeJournal, options }) => {
    const first = createUpgradeJournal(options);
    const second = createUpgradeJournal(options);
    first.begin("quiesced");
    assert.throws(() => second.begin("quiesced"), { code: "UPGRADE_JOB_CONFLICT" });
    assert.throws(() => createUpgradeJournal({ ...options,
      input: { ...options.input, from: { ...options.input.from, evidence: ["changed source"] } },
    }), { code: "UPGRADE_JOB_CONFLICT" });
  });
});

test("a failed journal write leaves the previous intent recoverable at every transition", async () => {
  await withJournal(({ createUpgradeJournal, readUpgradeJournal, options, jobRoot, home }) => {
    let fail = false;
    const journal = createUpgradeJournal({ ...options, beforeWrite: () => {
      if (fail) throw Object.assign(new Error("synthetic write failure"), { code: "ENOSPC" });
    } });
    for (const phase of [...PHASES, "write_intent", "completed"]) {
      const before = readFileSync(join(jobRoot, "journal.json"), "utf8");
      fail = true;
      assert.throws(() => journal.begin(phase), { code: "ENOSPC" });
      assert.equal(readFileSync(join(jobRoot, "journal.json"), "utf8"), before);
      fail = false;
      journal.begin(phase);
      const withIntent = readFileSync(join(jobRoot, "journal.json"), "utf8");
      fail = true;
      assert.throws(() => journal.complete(phase), { code: "ENOSPC" });
      const recovered = readUpgradeJournal({ home, jobRoot });
      assert.equal(recovered.journal.intent.phase, phase);
      assert.equal(readFileSync(join(jobRoot, "journal.json"), "utf8"), withIntent);
      fail = false;
      journal.complete(phase);
    }
  });
});

test("actual activated file identity permits normal writes and rejects same-schema replacement", async () => {
  const { captureUpgradeDatabaseIdentity, verifyUpgradeDatabaseIdentity } =
    await import("../src/upgrade/database-identity.js");
  await withJournal(({ options, jobRoot, home }) => {
    const dbPath = options.input.paths.db;
    const args = { home, dbPath, jobId: "up_recovery", targetSchema: options.policy.target_schema };
    const db = createDatabase(dbPath);
    createCurrentSchemaV2(db);
    db.close();
    const beforeHash = hashSourceValue(readFileSync(dbPath).toString("base64"));
    const identity = captureUpgradeDatabaseIdentity(args);
    const writable = createDatabase(dbPath);
    try {
      const email = writable.prepare("INSERT INTO emails(subject) VALUES('synthetic post-upgrade email')").run();
      writable.prepare(`INSERT INTO action_items
        (email_id,description,status) VALUES(?,'synthetic post-upgrade action','pending')`).run(email.lastInsertRowid);
    } finally { writable.close(); }
    assert.notEqual(hashSourceValue(readFileSync(dbPath).toString("base64")), beforeHash);
    assert.deepEqual(verifyUpgradeDatabaseIdentity({ ...args, identity }), { ok: true, code: "OK" });
    const replacement = join(jobRoot, "replacement.db");
    copyFileSync(dbPath, replacement);
    renameSync(dbPath, join(jobRoot, "original.db"));
    renameSync(replacement, dbPath);
    assert.equal(verifyUpgradeDatabaseIdentity({ ...args, identity }).ok, false);
    assert.equal(verifyUpgradeDatabaseIdentity({ ...args, identity, jobId: "foreign_job" }).ok, false);
  });
});

test("future schema, missing active file and altered journal flags fail closed", async () => {
  const { captureUpgradeDatabaseIdentity, verifyUpgradeDatabaseIdentity } =
    await import("../src/upgrade/database-identity.js");
  await withJournal(({ createUpgradeJournal, decideRecovery, options, home, build }) => {
    const journal = createUpgradeJournal(options);
    const state = journal.current();
    const { checksum, ...body } = { ...state, write_intent: true };
    const forged = { ...body, checksum: hashSourceValue(body) };
    assert.equal(decideRecovery({ journal: forged, build,
      observed: { restorePairSafe: true, writesClosed: true } }).action, "preserve_active");
    const args = { home, dbPath: options.input.paths.db, jobId: "up_recovery",
      targetSchema: options.policy.target_schema };
    assert.equal(verifyUpgradeDatabaseIdentity({ ...args, identity: {} }).ok, false);
    const db = createDatabase(args.dbPath);
    createCurrentSchemaV2(db);
    db.exec("PRAGMA user_version=99");
    db.close();
    assert.throws(() => captureUpgradeDatabaseIdentity(args), { code: "UPGRADE_RECOVERY_REQUIRED" });
  });
});

test("database identity inspection refuses linked WAL and SHM sidecars before opening SQLite", async () => {
  const { verifyUpgradeDatabaseIdentity } = await import("../src/upgrade/database-identity.js");
  await withJournal(({ options, home, jobRoot }) => {
    const args = { home, dbPath: options.input.paths.db, jobId: "up_recovery",
      targetSchema: options.policy.target_schema };
    const db = createDatabase(args.dbPath);
    createCurrentSchemaV2(db);
    db.close();
    const target = join(jobRoot, "unrelated-file");
    writeFileSync(target, "must not be interpreted as a SQLite sidecar");
    for (const suffix of ["-wal", "-shm"]) {
      symlinkSync(target, `${args.dbPath}${suffix}`);
      assert.equal(verifyUpgradeDatabaseIdentity({ ...args, identity: {} }).ok, false);
      assert.equal(readFileSync(target, "utf8"), "must not be interpreted as a SQLite sidecar");
      rmSync(`${args.dbPath}${suffix}`);
    }
  });
});
