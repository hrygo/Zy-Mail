/**
 * T21 - the backup the rest of the migration is allowed to trust.
 *
 * Nothing here is mocked, and that is the point. The three refusals this task
 * owns -- a backup that never saw the WAL, a backup that holds rows without the
 * object bytes those rows point at, and a capture taken over a source that is
 * still moving -- are all failures that look like success from the outside. A
 * mocked file layer or a stubbed backup API would agree with whatever the test
 * claimed; only a real SQLite WAL, real files on disk and a real second process
 * can tell the difference.
 *
 * The rest of the file pins the two smaller promises the Runbook makes about
 * this phase: the plan reads the source without changing it, and the state file
 * is written atomically and refuses to resume against different bytes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { initLegacySchema } from "../../src/db/index.js";
import { captureBackup } from "../../src/migration-v2/backup.js";
import { createJournal } from "../../src/migration-v2/journal.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import {
  acquireMaintenanceGate,
  assertNoMaintenanceGate,
  createFileLock,
  isMaintenanceGateHeld,
  maintenanceGatePath,
  releaseMaintenanceGate,
} from "../../src/services/maintenance-lock.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const MIGRATE_CLI = resolve(PROJECT_ROOT, "scripts/knowledge-v2/migrate.js");

function sha256File(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

/** The stable error code of a failing call, whether it is a promise or a thunk. */
async function errorCodeOf(value) {
  try {
    await (typeof value === "function" ? value() : value);
  } catch (error) {
    return error.code;
  }
  return null;
}

/**
 * A source installation: a WAL-mode database with committed rows, an object
 * store, an attachment and a config file. Everything the plan is supposed to
 * notice.
 */
function sourceFixture({ label = "fixture", extraTables = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), `zy-t21-${label}-`));
  const home = join(root, "home");
  const objectDir = join(home, "data", "workspace", "objects", "sha256", "aa");
  const attachmentDir = join(home, "data", "attachments");
  mkdirSync(objectDir, { recursive: true });
  mkdirSync(attachmentDir, { recursive: true });
  mkdirSync(join(home, "data", "workspace", "exports"), { recursive: true });

  const databasePath = join(home, "data", "mail.db");
  const db = createDatabase(databasePath);
  initLegacySchema(db);
  db.exec("PRAGMA journal_mode = WAL");
  db.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)").run("wal-mid", "提交在WAL里", "inbound");
  for (const sql of extraTables) db.exec(sql);
  // The writer stays open on purpose. Closing the last connection checkpoints
  // the WAL into the main file and removes the sidecars, which would make the
  // "data committed into the WAL survives the backup" scenario prove nothing.
  // A running installation has exactly this shape: an open writer, committed
  // pages still in the WAL.

  const objectPath = join(objectDir, "cafebabe");
  writeFileSync(objectPath, "managed-object-bytes");
  const attachmentPath = join(attachmentDir, "contract.pdf");
  writeFileSync(attachmentPath, "attachment-bytes");
  const configPath = join(home, "config.toml");
  writeFileSync(configPath, "[identity]\nname = \"fixture\"\n");

  return {
    root, home, databasePath, objectPath, attachmentPath, configPath, dataRoot: home,
    writer: db,
    closeWriter: () => { try { db.close(); } catch { /* already closed */ } },
  };
}

function planFor(fixture, overrides = {}) {
  return planMigration({
    source_database: fixture.databasePath,
    data_root: fixture.dataRoot,
    work_dir: join(fixture.root, "work"),
    ...overrides,
  });
}

function backupOf(plan, fixture, overrides = {}) {
  return captureBackup({
    plan,
    backup_root: join(fixture.root, "backups"),
    confirm_quiesced: true,
    ...overrides,
  });
}

function readBackupEmails(databasePath) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    // node:sqlite hands back null-prototype rows; normalize so a plain
    // deep-equal reads as a comparison of values rather than of prototypes.
    return db.prepare("SELECT message_id, subject FROM emails ORDER BY id").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

describe("T21 a consistent backup includes data committed into the WAL", () => {
  it("captures the WAL row, leaves the source untouched, and ships a single database file", async () => {
    const fixture = sourceFixture({ label: "wal" });
    const plan = await planFor(fixture);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
    assert.ok(plan.source.wal_bytes > 0, "the source must actually be in WAL mode for this to prove anything");

    const sourceBefore = { database: sha256File(fixture.databasePath), wal: sha256File(`${fixture.databasePath}-wal`) };
    const captured = await backupOf(plan, fixture);
    const sourceAfter = { database: sha256File(fixture.databasePath), wal: sha256File(`${fixture.databasePath}-wal`) };
    assert.deepEqual(sourceAfter, sourceBefore, "capturing a backup must not rewrite the source");

    assert.deepEqual(readBackupEmails(captured.database_path), [
      { message_id: "wal-mid", subject: "提交在WAL里" },
    ]);
    assert.equal(existsSync(`${captured.database_path}-wal`), false);
    assert.equal(existsSync(`${captured.database_path}-shm`), false);

    const manifestOnDisk = JSON.parse(readFileSync(captured.manifest_path, "utf8"));
    assert.equal(manifestOnDisk.method, "sqlite_backup_api");
    assert.equal(manifestOnDisk.wal_safe, true);
    assert.equal(manifestOnDisk.database.sha256, sha256File(captured.database_path));
    assert.equal(manifestOnDisk.files.length, 2);
    assert.equal(manifestOnDisk.verification.integrity, "ok");
    assert.equal(manifestOnDisk.verification.row_counts_checked, 82);
  });
});

describe("T21 a backup that holds the database but not the objects fails", () => {
  it("refuses a database-only capture while the plan names object bytes", async () => {
    const fixture = sourceFixture({ label: "objects" });
    const plan = await planFor(fixture);
    assert.ok(plan.files.length >= 2);

    const code = await errorCodeOf(backupOf(plan, fixture, { scope: "database" }));
    assert.equal(code, "BACKUP_OBJECTS_MISSING");

    // And the refusal is about the objects, not about the option: with no
    // objects in the plan the same call is allowed.
    mkdirSync(join(fixture.root, "empty-home"), { recursive: true });
    const empty = await planMigration({
      source_database: fixture.databasePath,
      data_root: join(fixture.root, "empty-home"),
      work_dir: join(fixture.root, "work"),
    });
    assert.equal(empty.files.length, 0);
    const databaseOnly = await captureBackup({
      plan: empty,
      backup_root: join(fixture.root, "backups-empty"),
      confirm_quiesced: true,
      scope: "database",
    });
    assert.equal(databaseOnly.manifest.files.length, 0);
  });

  it("refuses when a planned object disappears before the capture", async () => {
    const fixture = sourceFixture({ label: "objects-gone" });
    const plan = await planFor(fixture);
    writeFileSync(fixture.attachmentPath, "");          // changed bytes
    const code = await errorCodeOf(backupOf(plan, fixture));
    assert.equal(code, "SOURCE_FINGERPRINT_MISMATCH");
  });

  it("copies every planned object into the backup at its relative path", async () => {
    const fixture = sourceFixture({ label: "objects-copied" });
    const plan = await planFor(fixture);
    const captured = await backupOf(plan, fixture);
    for (const file of captured.manifest.files) {
      const restored = resolve(captured.backup_dir, file.backup_path);
      assert.ok(existsSync(restored), `${file.backup_path} missing from the backup`);
      assert.equal(sha256File(restored), file.sha256);
    }
  });
});

describe("T21 a source that is still changing refuses to be captured", () => {
  it("fails when a root changes between the two inventory passes", async () => {
    const fixture = sourceFixture({ label: "moving" });
    const plan = await planFor(fixture);
    const code = await errorCodeOf(backupOf(plan, fixture, {
      onInventory: async ({ pass }) => {
        if (pass === 1) writeFileSync(fixture.objectPath, "the user kept editing");
      },
    }));
    assert.equal(code, "SOURCE_NOT_QUIESCED");
  });

  it("fails when the database moved after the plan was written", async () => {
    const fixture = sourceFixture({ label: "moved-db" });
    const plan = await planFor(fixture);
    const writer = createDatabase(fixture.databasePath);
    writer.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)").run("late-mid", "晚到的提交", "inbound");
    writer.close();
    const code = await errorCodeOf(backupOf(plan, fixture));
    assert.equal(code, "SOURCE_FINGERPRINT_MISMATCH");
  });

  it("refuses to run at all without an explicit quiesce confirmation", async () => {
    const fixture = sourceFixture({ label: "unconfirmed" });
    const plan = await planFor(fixture);
    const code = await errorCodeOf(backupOf(plan, fixture, { confirm_quiesced: false }));
    assert.equal(code, "SOURCE_NOT_QUIESCED");
  });

  it("fails when a source table is outside the audited schema", async () => {
    const fixture = sourceFixture({
      label: "drift",
      extraTables: ["CREATE TABLE surprise_sidecar (id INTEGER PRIMARY KEY, payload TEXT)"],
    });
    const plan = await planFor(fixture);
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.blocking_errors.map((error) => error.code), ["SOURCE_SCHEMA_UNSUPPORTED"]);
    assert.match(JSON.stringify(plan.blocking_errors), /surprise_sidecar/);
    const code = await errorCodeOf(backupOf(plan, fixture));
    assert.equal(code, "SOURCE_SCHEMA_UNSUPPORTED");
  });
});

describe("T21 the plan is read-only and the state refuses to resume against new bytes", () => {
  it("does not modify the source database it reads", async () => {
    const fixture = sourceFixture({ label: "readonly" });
    const before = { database: sha256File(fixture.databasePath), wal: sha256File(`${fixture.databasePath}-wal`) };
    const plan = await planFor(fixture);
    assert.equal(plan.ok, true);
    const after = { database: sha256File(fixture.databasePath), wal: sha256File(`${fixture.databasePath}-wal`) };
    assert.deepEqual(after, before);
    assert.equal(plan.source.table_count, 82);
  });

  it("writes state atomically and rejects a resume whose hashes moved", async () => {
    const fixture = sourceFixture({ label: "journal" });
    const workDir = join(fixture.root, "work");
    const journal = createJournal({ work_dir: workDir });
    const plan = await planFor(fixture);
    assert.equal(journal.readState(), null);
    let state = journal.startState({
      source: { database_path: fixture.databasePath, fingerprint: plan.source.fingerprint },
    });
    assert.equal(state.phase, "planned");
    const hashes = {
      source_database: plan.source.database_sha256,
      source_wal: plan.source.wal_sha256,
      source_fingerprint: plan.source.fingerprint,
    };
    state = journal.writeState({ ...state, source_fingerprint: plan.source.fingerprint, input_hashes: hashes });
    assert.equal(journal.verifyInputs(state, hashes), true);

    const moved = { ...hashes, source_database: "sha256:" + "0".repeat(64) };
    assert.equal(await errorCodeOf(async () => journal.verifyInputs(state, moved)), "MIGRATION_INPUT_CHANGED");

    state = journal.advance(state, "backup_verified", { backup_manifest_hash: "sha256:x" });
    assert.equal(state.phase, "backup_verified");
    assert.equal(
      await errorCodeOf(async () => journal.advance(state, "quiesced")),
      "MIGRATION_PHASE_INVALID",
      "the phase ladder must not move backwards",
    );
    const stayed = journal.advanceAtLeast(state, "quiesced", { last_completed_step: "retry" });
    assert.equal(stayed.phase, "backup_verified");
    assert.equal(stayed.last_completed_step, "retry");

    assert.equal(readdirSync(workDir).some((name) => name.includes(".partial-")), false);
    assert.ok(JSON.parse(readFileSync(journal.pathFor("migration-state.json"), "utf8")).schema_version === 1);
  });
});

describe("T21 the unified maintenance gate stops writers that are not the mail lock", () => {
  it("is a real cross-process lock: another live process blocks the gate", async () => {
    releaseMaintenanceGate();
    assert.equal(isMaintenanceGateHeld(), false);
    assert.ok(maintenanceGatePath().endsWith("migration-maintenance.lock"));

    // A genuinely separate, live process owns the gate.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      const gatePath = maintenanceGatePath();
      mkdirSync(resolve(gatePath, ".."), { recursive: true });
      writeFileSync(gatePath, `${child.pid}\n${new Date().toISOString()}\n`);
      assert.equal(isMaintenanceGateHeld(), true);
      await assert.rejects(async () => assertNoMaintenanceGate(), /maintenance is in progress/);
    } finally {
      child.kill("SIGKILL");
      await new Promise((done) => child.once("exit", done));
    }
    // The dead owner's lock is reclaimed rather than blocking forever.
    acquireMaintenanceGate({ label: "t21" });
    try {
      assert.equal(isMaintenanceGateHeld(), true);
      acquireMaintenanceGate({ label: "t21 nested" });
      releaseMaintenanceGate();
      assert.equal(isMaintenanceGateHeld(), true, "a nested release must not drop the outer hold");
    } finally {
      releaseMaintenanceGate();
    }
    assert.equal(isMaintenanceGateHeld(), false);
  });

  it("is not left behind by a capture, whether it succeeds or fails", async () => {
    const fixture = sourceFixture({ label: "gate-cleanup" });
    const plan = await planFor(fixture);
    releaseMaintenanceGate();
    await captureBackup({
      plan,
      backup_root: join(fixture.root, "backups"),
      confirm_quiesced: true,
    });
    assert.equal(isMaintenanceGateHeld(), false);

    // A refusal must not leave the gate held either: a migration that fails
    // and keeps the writers stopped is its own outage.
    const moved = { ...plan, source: { ...plan.source, wal_sha256: "sha256:" + "0".repeat(64) } };
    assert.equal(await errorCodeOf(captureBackup({
      plan: moved,
      backup_root: join(fixture.root, "backups-failed"),
      confirm_quiesced: true,
    })), "SOURCE_FINGERPRINT_MISMATCH");
    assert.equal(isMaintenanceGateHeld(), false);
  });

  it("exposes a lock whose path can be redirected by a caller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zy-t21-lock-"));
    const lock = createFileLock(join(dir, "custom.lock"), { name: "custom" });
    lock.acquire({ label: "custom" });
    try {
      assert.equal(lock.isLocked(), true);
      assert.equal(lock.assertClear(), true);
    } finally {
      lock.release();
    }
    assert.equal(lock.isLocked(), false);
  });
});

describe("T21 the migrate CLI plans, refuses and never fakes an unimplemented step", () => {
  it("plans and backs up through the documented commands", async () => {
    const fixture = sourceFixture({ label: "cli" });
    const workDir = join(fixture.root, "work");
    const env = { ...process.env, ZYMAIL_HOME: fixture.home };

    const planOut = JSON.parse(execFileSync(process.execPath, [MIGRATE_CLI, "plan", "--source", fixture.databasePath, "--work-dir", workDir], { env, encoding: "utf8" }));
    assert.equal(planOut.ok, true);
    assert.equal(planOut.source.table_count, 82);
    assert.ok(existsSync(join(workDir, "plan.json")));
    assert.ok(existsSync(join(workDir, "migration-state.json")));

    const backupOut = JSON.parse(execFileSync(process.execPath, [MIGRATE_CLI, "backup", "--plan", join(workDir, "plan.json"), "--confirm-quiesced"], { env, encoding: "utf8" }));
    assert.equal(backupOut.ok, true);
    assert.equal(backupOut.verification.integrity, "ok");
    const state = JSON.parse(readFileSync(join(workDir, "migration-state.json"), "utf8"));
    assert.equal(state.phase, "backup_verified");
    assert.equal(state.backup_manifest_hash, backupOut.manifest_hash);
    assert.equal(state.writes_enabled, false);
  });

  it("exits non-zero for every step's own documented reason and never reports a stub", async () => {
    const fixture = sourceFixture({ label: "cli-stub" });
    const env = { ...process.env, ZYMAIL_HOME: fixture.home };
    const run = (args) => {
      try {
        const stdout = execFileSync(process.execPath, [MIGRATE_CLI, ...args], { env, encoding: "utf8" });
        return { code: 0, stdout };
      } catch (error) {
        return { code: error.status, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
      }
    };
    // Every step is implemented as of T25, so the stub branch is gone for good:
    // each one has to refuse a missing state for its own documented reason, and
    // the help text must stop advertising work that is finished.
    const missingState = join(fixture.root, "nope.json");
    for (const step of [
      "export", "transform", "import", "index", "verify", "rehearse",
      "activate", "accept", "enable-writes", "rollback",
    ]) {
      const refusal = run([step, "--state", missingState]);
      assert.equal(refusal.code, 2, `${step} should exit 2`);
      assert.match(refusal.stderr, /migration state not found/, `${step} should name the missing state`);
      assert.equal(
        /MIGRATION_STEP_NOT_IMPLEMENTED/.test(refusal.stdout + refusal.stderr),
        false,
        `${step} must refuse for its own reason, not as a stub`,
      );
    }
    const help = run(["help"]);
    assert.equal(help.code, 0);
    assert.equal(/Not implemented yet/.test(help.stdout + help.stderr), false, "the help text must not advertise finished work as pending");

    const workDir = join(fixture.root, "work");
    const env2 = { ...process.env, ZYMAIL_HOME: fixture.home };
    execFileSync(process.execPath, [MIGRATE_CLI, "plan", "--source", fixture.databasePath, "--work-dir", workDir], { env: env2, encoding: "utf8" });
    const missingConfirmation = run(["backup", "--plan", join(workDir, "plan.json")]);
    assert.equal(missingConfirmation.code, 1);
    assert.match(missingConfirmation.stdout, /SOURCE_NOT_QUIESCED/);
  });

  it("holds the gate while the CLI captures, so knowledge writers stop", async () => {
    const fixture = sourceFixture({ label: "cli-gate" });
    const workDir = join(fixture.root, "work");
    const env = { ...process.env, ZYMAIL_HOME: fixture.home };
    execFileSync(process.execPath, [MIGRATE_CLI, "plan", "--source", fixture.databasePath, "--work-dir", workDir], { env, encoding: "utf8" });
    releaseMaintenanceGate();
    // The child runs with its own ZYMAIL_HOME, so the gate it holds is a file
    // under that home. Watching the child's real lock file is the only check
    // that proves the CLI held the gate, rather than this process's own lock.
    const childGate = join(fixture.home, "data", "migration-maintenance.lock");
    const spawned = spawn(process.execPath, [MIGRATE_CLI, "backup", "--plan", join(workDir, "plan.json"), "--confirm-quiesced"], { env });
    let sawGate = false;
    spawned.stderr.on("data", () => { if (existsSync(childGate)) sawGate = true; });
    const exitCode = await new Promise((done) => spawned.once("exit", done));
    assert.equal(exitCode, 0);
    assert.equal(sawGate, true, "the CLI must hold the maintenance gate during the capture");
    assert.equal(existsSync(childGate), false, "the gate must be released when the command ends");
  });
});
