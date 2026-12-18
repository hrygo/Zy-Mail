import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { createDatabase } from "../src/db/driver.js";
import { runDatabaseMigrations } from "../src/db/migrations/service.js";
import { runMigrationPreflight } from "../src/install/migration.js";
import { targetSchemaIdentity } from "../src/upgrade/v2.js";

function writeCandidate(root, source) {
  const versionDir = join(root, "candidate");
  const script = join(versionDir, "node_modules", "zymail", "scripts", "pipeline", "migrate.js");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, source);
  return versionDir;
}

test("database migration service builds a fresh install as epoch 2 exactly once and closes its handle", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-service-"));
  const dbPath = join(root, "data", "mail.db");
  const backupRoot = join(root, "backups");

  const first = runDatabaseMigrations({
    dbPath,
    backupRoot,
    appVersion: "1.6.0",
    now: "2026-08-27T00:00:00.000Z",
  });
  // A fresh install is built as epoch 2 rather than by replaying the V1 chain,
  // so the report names the epoch-2 baseline first and then the increments the
  // epoch has registered up to the head this runtime targets. The V1 chain's
  // id list is deliberately not what a new install records any more.
  assert.equal(first.epoch, 2);
  assert.equal(first.applied_ids[0], "epoch-2-knowledge-v2");
  assert.notEqual(first.applied_ids[0], migrationDefinitions()[0].id);
  assert.equal(first.applied_ids.at(-1), targetSchemaIdentity().migration_head,
    "a fresh install leaves the database at the head this runtime targets");
  assert.equal(first.backup_path, null, "there is no earlier database to back up");
  assert.ok(existsSync(dbPath));

  const second = runDatabaseMigrations({ dbPath, backupRoot, appVersion: "1.6.0" });
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(second.side_effects, []);

  rmSync(root, { recursive: true, force: true });
});

test("database migration dry-run does not create an uninitialized database", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-dry-run-"));
  const dbPath = join(root, "data", "mail.db");

  const report = runDatabaseMigrations({ dbPath, appVersion: "1.6.0", dryRun: true });
  assert.equal(report.status, "not_initialized");
  assert.equal(existsSync(dbPath), false);

  rmSync(root, { recursive: true, force: true });
});

test("installer migration preflight runs the candidate runtime in the requested mode", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-candidate-"));
  const home = join(root, "home");
  const logPath = join(root, "probe.json");
  const versionDir = writeCandidate(root, `
    const fs = require("node:fs");
    const logPath = ${JSON.stringify(logPath)};
    const calls = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];
    calls.push({ args: process.argv.slice(2), home: process.env.ZYMAIL_HOME });
    fs.writeFileSync(logPath, JSON.stringify(calls));
    process.stdout.write(JSON.stringify({ status: "ready", data: { report: { pending_ids: [], repair_ids: [], applied_ids: [], repaired_ids: [] }, state: { status: "current" } } }));
  `);

  try {
    const common = { dbPath: join(home, "data", "mail.db"), backupRoot: join(home, "data", "migration-backups"), versionDir, nodePath: process.execPath, zymailHome: home, spawnImpl: undefined };
    const dryRun = runMigrationPreflight({ ...common, dryRun: true });
    const apply = runMigrationPreflight({ ...common, dryRun: false });
    assert.equal(dryRun.status, "ready");
    assert.equal(apply.status, "ready");
    assert.deepEqual(JSON.parse(readFileSync(logPath, "utf8")), [
      { args: ["--dry-run"], home },
      { args: ["--repair"], home },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installer migration preflight fails closed when the candidate omits migration state", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-state-"));
  const home = join(root, "home");
  const versionDir = writeCandidate(root, `
    process.stdout.write(JSON.stringify({
      status: "ready",
      code: "MIGRATION_PREFLIGHT_READY",
      data: { report: { pending_ids: [], repair_ids: [], applied_ids: [], repaired_ids: [] } },
    }));
  `);

  try {
    const result = runMigrationPreflight({
      dbPath: join(home, "data", "mail.db"),
      backupRoot: join(home, "data", "migration-backups"),
      versionDir,
      nodePath: process.execPath,
      zymailHome: home,
      dryRun: true,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.code, "MIGRATION_RUNTIME_FAILED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installer migration preflight keeps an unknown checksum actionable and unactivated", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-preflight-"));
  const dbPath = join(root, "data", "mail.db");
  const backupRoot = join(root, "data", "migration-backups");
  const versionDir = writeCandidate(root, `
    process.stdout.write(JSON.stringify({
      status: "needs_user_action",
      code: "MIGRATION_CHECKSUM_MISMATCH",
      message: "Database migration identity requires review",
      next_action: { code: "INSPECT_MIGRATION_STATE", command: "zy-mail migrate --dry-run", interactive: false, secret: false },
    }));
    process.exitCode = 10;
  `);
  runDatabaseMigrations({ dbPath, backupRoot, appVersion: "1.6.0" });

  const db = createDatabase(dbPath);
  db.prepare("UPDATE schema_migrations SET checksum = ? WHERE id = ?")
    .run(`sha256:${"f".repeat(64)}`, migrationDefinitions()[0].id);
  db.close();

  const result = runMigrationPreflight({ dbPath, backupRoot, versionDir, nodePath: process.execPath, zymailHome: root });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "MIGRATION_CHECKSUM_MISMATCH");
  assert.equal(result.next_actions[0].command, "zy-mail migrate --dry-run");

  rmSync(root, { recursive: true, force: true });
});

test("installer migration preflight refuses a database or backup path outside the candidate home", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-path-"));
  const home = join(root, "home");
  const versionDir = writeCandidate(root, "process.stdout.write(JSON.stringify({ status: 'ready', data: { report: {} } }));");
  const result = runMigrationPreflight({
    dbPath: join(root, "wrong", "mail.db"),
    backupRoot: join(home, "data", "migration-backups"),
    versionDir,
    nodePath: process.execPath,
    zymailHome: home,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_PATH_MISMATCH");
  assert.equal(result.next_actions[0].code, "RETRY_RUNTIME_INSTALL");
  rmSync(root, { recursive: true, force: true });
});
