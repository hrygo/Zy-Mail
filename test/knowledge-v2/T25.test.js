/**
 * T25 -- putting the verified database where the application reads it.
 *
 * Three failures live here and none of them is visible from the happy path.
 *
 * The first is a database nobody wrote: replacing the main file while the old
 * `-wal` stays beside it. SQLite replays that journal on the next open, so the
 * new file silently acquires the old file's frames -- the crash drills below
 * stage a row that exists *only* in the old journal and then prove it never
 * reaches the new database, before and after the rename.
 *
 * The second is a half-open installation: the file is swapped, the marker says
 * something other than `writes_enabled`, and every process that opens the
 * database has to refuse business writes. That is checked from a second
 * process, because the writers are the WebUI, the MCP server and the pipelines,
 * not this test.
 *
 * The third is a rollback that deletes the only copy of new knowledge. Once a
 * V2 row has been written, restoring the V1 backup is refused; the operator
 * gets a snapshot of what would have been destroyed and an explicit stop.
 *
 * Nothing is mocked: real SQLite files, a real WAL with committed frames, real
 * subprocesses.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { createDatabase } from "../../src/db/driver.js";
import { readMigrationMarker } from "../../src/db/index.js";
import { migrationDefinitions } from "../../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../../src/db/migrations/runner.js";
import { SCHEMA_V2_MIGRATION_ID, SCHEMA_V2_TABLE_COUNT, readSchemaState } from "../../src/db/schema-v2.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { acceptActivation, activateMigration, enableWrites, verifyActivatedDatabase } from "../../src/migration-v2/activate.js";
import { captureBackup } from "../../src/migration-v2/backup.js";
import { exportSource } from "../../src/migration-v2/export.js";
import { importSource } from "../../src/migration-v2/import.js";
import { buildKnowledgeIndex } from "../../src/migration-v2/index.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import { ROLLBACK_SNAPSHOT_FILE, detectV2Writes, rollbackMigration } from "../../src/migration-v2/rollback.js";
import { transformSource } from "../../src/migration-v2/transform.js";
import { verifyMigration } from "../../src/migration-v2/verify.js";
import {
  FIXTURE_TIME,
  addEmailSource,
  addEntry,
  addEvidence,
  addResource,
  addRevision,
  createLegacySource,
  emailIdOf,
  linkEvidence,
  putManagedObject,
} from "./fixtures/migration/legacy-source.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const MIGRATE_CLI = resolve(PROJECT_ROOT, "scripts/knowledge-v2/migrate.js");
const DB_INDEX_MODULE = pathToFileURL(resolve(PROJECT_ROOT, "src/db/index.js")).href;
const MIGRATION_ID = "mig_T25";
const SCOPE = "personal";

/**
 * The activation clock is deliberately in the future and the "somebody wrote
 * this" clock is later still. The rollback detector compares timestamps as
 * strings, so the two stamps have to be far enough apart that no fixture row --
 * and no row a service stamped with the real clock -- can land between them.
 */
const ACTIVATION_STAMP = "2030-01-01T00:00:00.000Z";
const WRITE_STAMP = "2035-01-01T00:00:00.000Z";

function sha256File(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function countTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().length;
}

/** What the file at this path claims to be, read without trusting a marker. */
function inspectDatabase(path) {
  const db = createDatabase(path, { readonly: true });
  try {
    const state = readSchemaState(db);
    return {
      state: state.state,
      epoch: state.epoch,
      tables: countTables(db),
      migrations: db.prepare("SELECT id FROM schema_migrations").all().map((row) => row.id),
      hasKnowledgeCandidates: Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_candidates'").get()),
    };
  } finally {
    db.close();
  }
}

function emailIds(path, messageId) {
  const db = createDatabase(path, { readonly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS total FROM emails WHERE message_id = ?").get(messageId).total;
  } finally {
    db.close();
  }
}

/**
 * Read the main file alone.
 *
 * Copying it somewhere with no `-wal` beside it is the honest way to ask "does
 * this file, by itself, hold the committed rows?" -- which is the question the
 * crash drills turn on.
 */
function readStandalone(path) {
  const dir = mkdtempSync(join(tmpdir(), "zy-t25-standalone-"));
  const copy = join(dir, "mail.db");
  copyFileSync(path, copy);
  return { path: copy, inspect: () => inspectDatabase(copy), emailIds: (messageId) => emailIds(copy, messageId) };
}

function markerPathOf(ctx) {
  return join(ctx.home, "data", "migration", "activation-marker.json");
}

/**
 * One managed object, one email source with an evidence excerpt and one active
 * entry -- the smallest installation that has something real to migrate.
 */
function seedKnowledge(ctx) {
  const object = putManagedObject(ctx, "t25 managed object bytes");
  addResource(ctx, { resourceId: "rs_1", object, kind: "attachment", size: object.bytes.length });
  addEmailSource(ctx, {
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    object,
    canonicalHash: object.canonicalHash,
  });
  addEvidence(ctx, {
    evidenceId: "ev_1",
    sourceId: "src_1",
    sourceVersionId: "sv_1",
    resourceId: "rs_1",
    sourceHash: object.canonicalHash,
    displayExcerpt: "发布只在工作日进行。",
  });
  addEntry(ctx, { entryId: "ke_1", kind: "rule", status: "active", currentRevisionId: "kr_1" });
  addRevision(ctx, {
    revisionId: "kr_1",
    entryId: "ke_1",
    revisionNo: 1,
    title: "发布窗口",
    claim: "发布只在工作日进行",
    context: "适用于生产发布",
    factsJson: '{"owner":"ops"}',
    implicationsJson: '["需提前一天通知"]',
    body: "发布只在工作日进行。\n\n发布前需通知。",
    paragraphs: [{ kind: "observation", text: "发布前需通知。", source_indexes: [2] }],
    sources: [1, 5, 9].map((ordinal) => ({
      ordinal,
      sourceVersionId: "sv_1",
      fingerprint: object.canonicalHash,
      excerpt: `片段${ordinal}`,
    })),
  });
  linkEvidence(ctx, "kr_1", "ev_1");
  const emailId = emailIdOf(ctx, "<src_1@example.test>");
  ctx.db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, source_id, resource_id, object_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(emailId, "1:PART", "contract.pdf", "application/pdf", object.bytes.length, "src_1", "rs_1", object.objectHash, FIXTURE_TIME);
  return object;
}

/**
 * The offline chain, through the real modules: a consistent backup, the export
 * of that backup, the transform, the import into a staging file, the index and
 * the reconciliation that produces the acceptance hash activation is bound to.
 */
async function stage(ctx) {
  const plan = await planMigration({ source_database: ctx.databasePath, data_root: ctx.dataRoot, work_dir: ctx.workDir });
  assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  const captured = await captureBackup({ plan, backup_root: join(ctx.root, "backups"), confirm_quiesced: true });
  const exportRoot = join(ctx.root, "export");
  const exported = await exportSource({
    plan: { ...plan, source: { ...plan.source, database_path: captured.database_path } },
    output_dir: exportRoot,
  });
  const exportDir = resolve(exported.output_dir, "..");
  const transformDir = join(ctx.root, "transform");
  await transformSource({
    export_dir: exportDir,
    output_dir: transformDir,
    object_root: ctx.objectsRoot,
    migration_id: MIGRATION_ID,
    scope_id: SCOPE,
  });
  const imported = await importSource({
    export_dir: exportDir,
    transform_dir: transformDir,
    output_dir: join(ctx.root, "import"),
    migration_id: MIGRATION_ID,
  });
  const staging = createDatabase(imported.staging_path);
  try {
    buildKnowledgeIndex({ db: staging });
  } finally {
    staging.close();
  }
  const verified = await verifyMigration({
    staging_path: imported.staging_path,
    transform_dir: transformDir,
    export_dir: exportDir,
    object_root: ctx.objectsRoot,
    migration_id: MIGRATION_ID,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified.blocking_errors));
  return {
    plan,
    captured,
    exportDir,
    transformDir,
    stagingPath: imported.staging_path,
    stagingSha256: imported.staging_sha256,
    acceptanceHash: verified.acceptance_hash,
  };
}

function activateLive(ctx, built, overrides = {}) {
  return activateMigration({
    staging_path: built.stagingPath,
    database_path: ctx.databasePath,
    source_object_root: ctx.objectsRoot,
    target_object_root: join(ctx.root, "live-objects"),
    marker_path: markerPathOf(ctx),
    migration_id: MIGRATION_ID,
    backup_database_path: built.captured.database_path,
    confirm_manifest: built.stagingSha256,
    clock: () => new Date(ACTIVATION_STAMP),
    ...overrides,
  });
}

/**
 * Open the live database the way the application does and try to write.
 *
 * This runs in a second process with `ZYMAIL_HOME` pointing at the fixture, so
 * the canonical marker path is the one the product would read and the check is
 * about cross-process enforcement rather than about this test's own memory.
 */
function gateProbe({ home, databasePath, messageId }) {
  const code = [
    `import { getDb } from ${JSON.stringify(DB_INDEX_MODULE)};`,
    `const db = getDb(${JSON.stringify(databasePath)});`,
    `const result = { writes_blocked_by: db.writesBlockedBy ?? null, read: null, write_error: null, write_ok: false };`,
    `try { result.read = db.prepare("SELECT COUNT(*) AS total FROM emails").get().total; } catch (error) { result.read = "ERROR:" + error.message; }`,
    `try { db.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)").run(${JSON.stringify(messageId)}, "probe", "inbound"); result.write_ok = true; } catch (error) { result.write_error = error.message; }`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join("\n");
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  return JSON.parse(output);
}

function runCli(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [MIGRATE_CLI, ...args], { env, encoding: "utf8" });
    return { code: 0, stdout, stderr: "", json: JSON.parse(stdout) };
  } catch (error) {
    return {
      code: error.status,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
      json: null,
    };
  }
}

let commandCounter = 0;
const principal = () => createPrincipal({
  principal_id: "agent-writer",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "sensitive",
});

/** A real knowledge write against the live V2 database, through the service. */
function writeKnowledge(databasePath) {
  const db = createDatabase(databasePath);
  try {
    const writes = createWriteService({
      db,
      randomBytes,
      clock: () => new Date(WRITE_STAMP),
    });
    const result = writes.execute({
      principal: principal(),
      commands: [{
        request_id: `req_t25_${String(++commandCounter).padStart(3, "0")}`,
        scope_id: SCOPE,
        action: "create",
        title: "激活后写入",
        claim: "V2 已经承载新知识",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "激活后的第一条知识", citation_ids: [] }],
        },
        citations: [],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "explicit_agent" },
      }],
    });
    assert.equal(result.results[0].outcome, "created", JSON.stringify(result.results[0]));
    return result.results[0].entry_id;
  } finally {
    db.close();
  }
}

describe("T25 激活：规范路径不变、三阶段开写、旧二进制不再复活旧表", () => {
  it("replaces the canonical file in place and keeps writes closed until the third confirmation", async () => {
    const ctx = createLegacySource({ label: "t25-cli" });
    try {
      seedKnowledge(ctx);
      // The source stops moving before the chain, so every step re-derives the
      // same fingerprint. The WAL-specific drill is the next test.
      ctx.close();
      const home = ctx.home;
      const env = { ...process.env, ZYMAIL_HOME: home };
      const statePath = join(ctx.workDir, "migration-state.json");
      const before = inspectDatabase(ctx.databasePath);
      assert.equal(before.state, "v1");
      assert.equal(before.hasKnowledgeCandidates, true);

      const steps = [
        ["plan", ["--source", ctx.databasePath, "--work-dir", ctx.workDir]],
        ["backup", ["--plan", join(ctx.workDir, "plan.json"), "--confirm-quiesced"]],
        ["export", ["--state", statePath]],
        ["transform", ["--state", statePath]],
        ["import", ["--state", statePath]],
        ["index", ["--state", statePath]],
        ["verify", ["--state", statePath]],
        ["rehearse", ["--state", statePath]],
      ];
      for (const [name, args] of steps) {
        const run = runCli([name, ...args], env);
        assert.equal(run.code, 0, `${name} failed: ${run.stderr || run.stdout}`);
        assert.equal(run.json.ok, true, `${name} reported not ok`);
      }
      const rehearsed = readJson(statePath);
      assert.equal(rehearsed.phase, "rehearsed");
      const acceptance = rehearsed.acceptance_hash;
      assert.match(acceptance, /^sha256:[0-9a-f]{64}$/);

      // A wrong manifest hash must not swap anything.
      const wrongManifest = runCli(["activate", "--state", statePath, "--confirm-manifest", `sha256:${"0".repeat(64)}`], env);
      assert.equal(wrongManifest.code, 1);
      assert.match(wrongManifest.stderr, /ACTIVATION_STATE_CONFLICT/);
      assert.equal(inspectDatabase(ctx.databasePath).state, "v1");
      assert.equal(existsSync(markerPathOf(ctx)), false);

      const activated = runCli(["activate", "--state", statePath, "--confirm-manifest", acceptance], env);
      assert.equal(activated.code, 0, activated.stderr || activated.stdout);
      assert.equal(activated.json.writes_enabled, false);
      assert.equal(activated.json.tables, SCHEMA_V2_TABLE_COUNT);
      // The path did not move: the canonical file *is* the V2 database.
      const live = inspectDatabase(ctx.databasePath);
      assert.equal(live.state, "v2");
      assert.equal(live.epoch, 2);
      assert.equal(live.tables, SCHEMA_V2_TABLE_COUNT);
      assert.equal(live.hasKnowledgeCandidates, false);
      assert.equal(existsSync(`${ctx.databasePath}-wal`), false);
      assert.equal(existsSync(`${ctx.databasePath}-shm`), false);
      assert.equal(
        readdirSync(join(home, "data")).some((name) => name.includes(".activating-")),
        false,
        "a completed activation must not leave its staged copy behind",
      );
      // Criterion 1: the rows point at bytes that are in the managed root.
      const object = readJson(join(ctx.workDir, "plan.json")).files.find((file) => file.kind === "workspace_objects");
      assert.ok(object, "the fixture plans exactly one managed object");
      const liveObject = resolve(home, "data", "workspace", "objects", object.relative_path);
      assert.equal(existsSync(liveObject), true, "activation must land managed objects at their content-addressed path");
      assert.equal(sha256File(liveObject), object.sha256);

      const markerAfterActivate = readMigrationMarker({ markerPath: markerPathOf(ctx) });
      assert.equal(markerAfterActivate.status, "activated_readonly");
      assert.equal(markerAfterActivate.writes_enabled, undefined);
      assert.equal(markerAfterActivate.activated_sha256, sha256File(ctx.databasePath));

      // Reads work, writes do not: the gate is enforced in another process.
      const blocked = gateProbe({ home, databasePath: ctx.databasePath, messageId: "probe-blocked" });
      assert.equal(blocked.writes_blocked_by, "MIGRATION_MARKER_ACTIVATED_READONLY");
      assert.equal(blocked.write_ok, false);
      assert.match(blocked.write_error, /readonly/i);
      assert.ok(blocked.read > 0, "the read-only database is still readable");

      // A read-only activation that has not been accepted cannot be reopened.
      // The CLI refuses at the journal ladder before it reaches the marker, and
      // the library-level check below covers the marker's own refusal.
      const earlyWrites = runCli(["enable-writes", "--state", statePath, "--confirm-manifest", acceptance], env);
      assert.equal(earlyWrites.code, 1);
      assert.match(earlyWrites.stdout, /MIGRATION_PHASE_INVALID/);
      assert.match(earlyWrites.stdout, /phase_too_early/);
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "activated_readonly");

      const wrongAcceptance = runCli(["accept", "--state", statePath, "--confirm-acceptance", `sha256:${"0".repeat(64)}`], env);
      assert.equal(wrongAcceptance.code, 1);
      assert.match(wrongAcceptance.stdout, /confirm_acceptance_mismatch/);
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "activated_readonly");

      const accepted = runCli(["accept", "--state", statePath, "--confirm-acceptance", acceptance], env);
      assert.equal(accepted.code, 0, accepted.stderr || accepted.stdout);
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "accepted");
      assert.equal(readJson(statePath).phase, "accepted");
      const stillBlocked = gateProbe({ home, databasePath: ctx.databasePath, messageId: "probe-accepted" });
      assert.equal(stillBlocked.writes_blocked_by, "MIGRATION_MARKER_ACCEPTED");
      assert.equal(stillBlocked.write_ok, false);

      const wrongEnable = runCli(["enable-writes", "--state", statePath, "--confirm-manifest", `sha256:${"0".repeat(64)}`], env);
      assert.equal(wrongEnable.code, 1);
      assert.match(wrongEnable.stdout, /confirm_manifest_mismatch/);

      const enabled = runCli(["enable-writes", "--state", statePath, "--confirm-manifest", acceptance], env);
      assert.equal(enabled.code, 0, enabled.stderr || enabled.stdout);
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "writes_enabled");
      assert.equal(readJson(statePath).writes_enabled, true);
      const open = gateProbe({ home, databasePath: ctx.databasePath, messageId: "probe-open" });
      assert.equal(open.writes_blocked_by, null);
      assert.equal(open.write_ok, true, JSON.stringify(open));

      // An old binary must stop at the epoch marker instead of rebuilding the
      // 38 retired tables.
      const asV1 = createDatabase(ctx.databasePath);
      try {
        assert.throws(
          () => runMigrationsUnlocked(asV1, { appVersion: "old", definitions: migrationDefinitions() }),
          (error) => {
            assert.equal(error.code, "UNKNOWN_MIGRATION");
            assert.equal(error.migrationId, SCHEMA_V2_MIGRATION_ID);
            return true;
          },
        );
        assert.equal(countTables(asV1), SCHEMA_V2_TABLE_COUNT, "the old chain must not have created anything");
      } finally {
        asV1.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("accepts a read-only activation idempotently once it has been accepted", async () => {
    const ctx = createLegacySource({ label: "t25-lib" });
    try {
      seedKnowledge(ctx);
      ctx.close();
      const built = await stage(ctx);
      const activated = await activateLive(ctx, built);
      assert.equal(activated.writes_enabled, false);
      assert.equal(verifyActivatedDatabase({ database_path: ctx.databasePath }).ok, true);

      // The marker itself refuses to reopen before a human accepted it, even
      // when the caller jumps straight to enable-writes.
      await assert.rejects(
        enableWrites({
          database_path: ctx.databasePath,
          marker_path: markerPathOf(ctx),
          confirm_manifest: built.acceptanceHash,
        }),
        (error) => {
          assert.equal(error.code, "ACTIVATION_STATE_CONFLICT");
          assert.equal(error.details.reason, "not_accepted");
          return true;
        },
      );
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "activated_readonly");

      const accepted = await acceptActivation({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_acceptance: built.acceptanceHash,
        expected_acceptance_hash: built.acceptanceHash,
      });
      assert.equal(accepted.status, "accepted");
      const again = await acceptActivation({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_acceptance: built.acceptanceHash,
      });
      assert.equal(again.already_accepted, true);

      const enabled = await enableWrites({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_manifest: built.acceptanceHash,
        expected_manifest_hash: built.acceptanceHash,
      });
      assert.equal(enabled.status, "writes_enabled");
      const enabledAgain = await enableWrites({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_manifest: built.acceptanceHash,
      });
      assert.equal(enabledAgain.already_enabled, true);
    } finally {
      ctx.close();
    }
  });
});

describe("T25 崩溃演练：新主库绝不被配上一份旧 WAL", () => {
  it("survives a crash on either side of the rename without replaying the old journal", async () => {
    const ctx = createLegacySource({ label: "t25-crash" });
    try {
      seedKnowledge(ctx);
      const built = await stage(ctx);
      const markerPath = markerPathOf(ctx);
      const walPath = `${ctx.databasePath}-wal`;
      const liveBefore = sha256File(ctx.databasePath);
      assert.equal(existsSync(walPath), true, "the fixture must hold committed frames in the WAL for this to prove anything");

      // A row that exists only in the old database's journal, committed after
      // the verified staging file was built. If a swap ever leaves this journal
      // next to the new main file, SQLite replays it and the row appears.
      ctx.db.prepare("INSERT INTO emails (message_id, subject, from_addr, to_addr, direction, date, created_at) VALUES (?,?,?,?,?,?,?)")
        .run("<wal-only@example.test>", "只存在于旧 WAL", "sender@example.test", "me@example.test", "inbound", FIXTURE_TIME, FIXTURE_TIME);

      // (1) Crash after the marker, before the journals are touched: the old
      // file is exactly where it was and the application is already closed.
      await assert.rejects(
        activateLive(ctx, built, { hooks: { afterMarker: () => { throw new Error("crash after marker"); } } }),
        /crash after marker/,
      );
      assert.equal(readMigrationMarker({ markerPath }).status, "activating");
      assert.equal(existsSync(walPath), true);
      assert.equal(sha256File(ctx.databasePath), liveBefore);
      assert.equal(inspectDatabase(ctx.databasePath).state, "v1");

      // (2) Crash before the rename: the journals are gone and the old main
      // file, by itself, still holds the committed row. There is no new file
      // for a stale journal to be applied to.
      await assert.rejects(
        activateLive(ctx, built, { hooks: { beforeSwap: () => { throw new Error("crash before swap"); } } }),
        /crash before swap/,
      );
      assert.equal(readMigrationMarker({ markerPath }).status, "activating");
      assert.equal(existsSync(walPath), false);
      assert.equal(existsSync(`${ctx.databasePath}-shm`), false);
      const oldFile = readStandalone(ctx.databasePath);
      assert.equal(oldFile.inspect().state, "v1", "the swap must not have happened");
      assert.equal(oldFile.inspect().tables, 82);
      assert.equal(oldFile.emailIds("<wal-only@example.test>"), 1, "the checkpoint must fold the committed row into the old file");

      // (3) Crash after the rename: the new file is live and, at that moment,
      // there is no journal beside it. Re-running finishes the activation.
      await assert.rejects(
        activateLive(ctx, built, { hooks: { afterSwap: () => { throw new Error("crash after swap"); } } }),
        /crash after swap/,
      );
      assert.equal(readMigrationMarker({ markerPath }).status, "activating");
      assert.equal(existsSync(walPath), false, "a new main file must never be paired with the old journal");
      assert.equal(inspectDatabase(ctx.databasePath).state, "v2");
      assert.equal(inspectDatabase(ctx.databasePath).tables, SCHEMA_V2_TABLE_COUNT);

      const finished = await activateLive(ctx, built);
      assert.equal(finished.writes_enabled, false);
      assert.equal(readMigrationMarker({ markerPath }).status, "activated_readonly");
      assert.equal(verifyActivatedDatabase({ database_path: ctx.databasePath }).ok, true);
      assert.equal(emailIds(ctx.databasePath, "<wal-only@example.test>"), 0, "the old journal must not reach the new database");
      assert.equal(emailIds(ctx.databasePath, "<src_1@example.test>"), 1, "the migrated source itself survives");

      // The direct call was given a separate target root, so this is the copy
      // path itself rather than a re-hash of a file that was already there.
      const copied = resolve(ctx.root, "live-objects", built.plan.files.find((file) => file.kind === "workspace_objects").relative_path);
      assert.equal(existsSync(copied), true);
      assert.equal(sha256File(copied), built.plan.files.find((file) => file.kind === "workspace_objects").sha256);
      assert.equal(statSync(copied).size > 0, true);
    } finally {
      ctx.close();
    }
  });
});

describe("T25 有边界回滚：新知识存在时绝不覆盖", () => {
  it("refuses to restore the V1 backup once a V2 row exists, and leaves a snapshot behind", async () => {
    const ctx = createLegacySource({ label: "t25-writes" });
    try {
      seedKnowledge(ctx);
      ctx.close();
      const built = await stage(ctx);
      await activateLive(ctx, built);
      await acceptActivation({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_acceptance: built.acceptanceHash,
        expected_acceptance_hash: built.acceptanceHash,
      });
      await enableWrites({
        database_path: ctx.databasePath,
        marker_path: markerPathOf(ctx),
        confirm_manifest: built.acceptanceHash,
        expected_manifest_hash: built.acceptanceHash,
      });
      const entryId = writeKnowledge(ctx.databasePath);
      const liveBefore = sha256File(ctx.databasePath);

      const snapshotRoot = join(ctx.root, "snapshots");
      await assert.rejects(
        rollbackMigration({
          database_path: ctx.databasePath,
          backup_database_path: built.captured.database_path,
          marker_path: markerPathOf(ctx),
          snapshot_root: snapshotRoot,
        }),
        (error) => {
          assert.equal(error.code, "ACTIVATION_STATE_CONFLICT");
          assert.equal(error.message, "the V2 database has been written to; refusing to overwrite it");
          return true;
        },
      );

      // The live database is untouched: the new knowledge is still there and
      // the marker still says the database is open for business.
      assert.equal(inspectDatabase(ctx.databasePath).state, "v2");
      assert.equal(inspectDatabase(ctx.databasePath).tables, SCHEMA_V2_TABLE_COUNT);
      assert.equal(sha256File(ctx.databasePath), liveBefore);
      const live = createDatabase(ctx.databasePath, { readonly: true });
      try {
        assert.equal(live.prepare("SELECT COUNT(*) AS total FROM knowledge_entries WHERE entry_id = ?").get(entryId).total, 1);
      } finally {
        live.close();
      }
      assert.equal(readMigrationMarker({ markerPath: markerPathOf(ctx) }).status, "writes_enabled");

      // The operator gets everything needed to decide what to do next.
      const manifest = readJson(resolve(snapshotRoot, ROLLBACK_SNAPSHOT_FILE));
      assert.equal(existsSync(manifest.snapshot), true);
      assert.equal(manifest.sha256, sha256File(manifest.snapshot));
      assert.equal(manifest.reason, "rows_after_activation");
      assert.equal(manifest.source_database, ctx.databasePath);
      const snapshot = createDatabase(manifest.snapshot, { readonly: true });
      try {
        assert.equal(snapshot.prepare("SELECT COUNT(*) AS total FROM knowledge_entries WHERE entry_id = ?").get(entryId).total, 1, "the snapshot must hold the data the rollback refused to destroy");
      } finally {
        snapshot.close();
      }
    } finally {
      ctx.close();
    }
  });

  it("restores the V1 backup and clears the marker when nothing has been written", async () => {
    const ctx = createLegacySource({ label: "t25-restore" });
    try {
      seedKnowledge(ctx);
      ctx.close();
      const built = await stage(ctx);
      const activated = await activateLive(ctx, built);
      const detection = await detectV2Writes({
        database_path: ctx.databasePath,
        activated_at: activated.activated_at,
        activated_sha256: activated.activated_sha256,
      });
      assert.equal(detection.writes, false, JSON.stringify(detection.counts));

      // A confirmation that does not match stops before anything is replaced.
      await assert.rejects(
        rollbackMigration({
          database_path: ctx.databasePath,
          backup_database_path: built.captured.database_path,
          marker_path: markerPathOf(ctx),
          confirm_manifest: `sha256:${"0".repeat(64)}`,
          expected_manifest_hash: built.stagingSha256,
        }),
        (error) => {
          assert.equal(error.code, "ACTIVATION_STATE_CONFLICT");
          assert.equal(error.details.reason, "confirm_manifest_mismatch");
          return true;
        },
      );
      assert.equal(inspectDatabase(ctx.databasePath).state, "v2");

      const rolled = await rollbackMigration({
        database_path: ctx.databasePath,
        backup_database_path: built.captured.database_path,
        marker_path: markerPathOf(ctx),
      });
      assert.equal(rolled.restored, true);
      assert.equal(rolled.knowledge_candidates, true);
      const restored = inspectDatabase(ctx.databasePath);
      assert.equal(restored.state, "v1");
      assert.equal(restored.tables, 82);
      assert.equal(restored.hasKnowledgeCandidates, true);
      assert.equal(restored.migrations.includes(SCHEMA_V2_MIGRATION_ID), false);
      assert.equal(existsSync(markerPathOf(ctx)), false, "the marker must be cleared once the legacy file is live");
      assert.equal(emailIds(ctx.databasePath, "<src_1@example.test>"), 1);
    } finally {
      ctx.close();
    }
  });
});
