import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const [root, home, oldRoot, output] = process.argv.slice(2);
assert.ok(root && home && oldRoot && output, "Pass source root, fresh temporary home, prior source root and output JSON");
const temporaryParent = realpathSync(dirname(resolve(home)));
const temporaryRelative = relative(realpathSync(tmpdir()), temporaryParent);
assert.ok(temporaryRelative && !isAbsolute(temporaryRelative) && !temporaryRelative.startsWith(".."));
assert.ok(basename(temporaryParent).startsWith("zymail-synthetic-recovery-"));
assert.equal(existsSync(home), false, "Recovery proof refuses an existing application home");
process.env.ZYMAIL_HOME = home;
process.env.ZYMAIL_POLICY_TEST = "1";
const load = relative => import(pathToFileURL(join(root, relative)).href);
const { createDatabase } = await load("src/db/driver.js");
const { migrationDefinitions } = await load("src/db/migrations/definitions.js");
const { runMigrations } = await load("src/db/migrations/runner.js");
const { runDatabaseMigrations } = await load("src/db/migrations/service.js");
const { backupDatabase } = await load("src/db/migrations/backup.js");
const { createMailDraftService } = await load("src/services/mail-draft-service.js");
const { createMailDraftApprovalService } = await load("src/services/mail-draft-approval.js");
const { createMailApprovalGrantsService } = await load("src/services/mail-approval-grants.js");
const { createMailDeliveryAttemptsService } = await load("src/services/mail-delivery-attempts.js");
const { createMailDraftDeliveryService } = await load("src/services/mail-draft-delivery.js");
const { newPublicId } = await load("src/workspace/ids.js");
const NOW = "2026-10-03T08:00:00.000Z";
const ACTOR = "agent:synthetic-recovery";
const definitions = migrationDefinitions();
const old = definitions.slice(0, definitions.findIndex(d => d.id === "031-cli-ui-approval"));
assert.equal(old.at(-1).id, "030-recall-approval");
const hash = path => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const data = join(home, "data");
mkdirSync(data, { recursive: true });
const dbPath = join(data, "mail.db");
let db = createDatabase(dbPath);
const open = new Set([db]);
let sessionFactoryCalls = 0;
let sendCalls = 0;
const services = database => {
  const clock = () => new Date(NOW);
  const approvalService = createMailDraftApprovalService({ db: database, clock });
  const grants = createMailApprovalGrantsService({ db: database, approvalService, clock });
  const attempts = createMailDeliveryAttemptsService({ db: database, clock });
  return {
    drafts: createMailDraftService({ db: database, clock }), grants, attempts,
    delivery: createMailDraftDeliveryService({
      db: database, approvalService, grantsService: grants, attemptsService: attempts,
      sessionFactory: () => {
        sessionFactoryCalls += 1;
        return { init: async () => {}, sendMail: async () => { sendCalls += 1; throw new Error("Forbidden synthetic transport call"); } };
      },
    }),
  };
};
const snapshot = database => Object.fromEntries([
  "mail_drafts", "mail_draft_revisions", "mail_approval_requests", "mail_delivery_attempts",
].map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const check = database => {
  assert.equal(database.prepare("PRAGMA quick_check").get().quick_check, "ok");
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
};

try {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  runMigrations(db, { definitions: old, now: NOW });
  // Reopen between schema construction and the recovery exercise so the
  // baseline has no migration statements retaining cursors on Node 22.
  db.close(); open.delete(db);
  db = createDatabase(dbPath); open.add(db);
  db.exec("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  const fx = services(db);
  const seeded = [];
  for (const status of ["pending", "approved", "consumed"]) {
    const draft = await fx.drafts.createDraft({
      request_id: newPublicId("req"), actor: ACTOR,
      to: ["recipient@example.test"], subject: status, html_body: "<p>Synthetic recovery proof.</p>",
    });
    const approval = fx.grants.previewForApprovalRequest({
      draft_id: draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
    });
    if (status !== "pending") fx.grants.approveFromLocalUi({
      request_id: approval.approval_request_id, draft_id: draft.draft_id,
      expected_revision_id: draft.revision_id, expected_content_hash: approval.content_hash,
      approved_by: "synthetic-local-user",
    });
    const sendRequestId = newPublicId("req");
    if (status === "consumed") {
      const attempt = fx.attempts.beginAttempt({
        request_id: sendRequestId, draft_id: draft.draft_id, revision_id: draft.revision_id,
        approval_request_id: approval.approval_request_id, content_hash: approval.content_hash,
        actor: ACTOR, owner_id: newPublicId("req"),
      });
      fx.grants.consumeForDelivery({
        request_id: approval.approval_request_id, draft_id: draft.draft_id,
        revision_id: draft.revision_id, content_hash: approval.content_hash, delivery_id: attempt.delivery_id,
      });
      db.prepare("UPDATE mail_delivery_attempts SET stage='unknown' WHERE delivery_id=?").run(attempt.delivery_id);
    }
    seeded.push({ draft, approval, sendRequestId });
  }
  assert.ok(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0);
  const before = snapshot(db);
  const walBytes = statSync(`${dbPath}-wal`).size;
  const upgrade = runDatabaseMigrations({
    dbPath, backupRoot: join(home, "before-backups"), appVersion: "1.17.10", now: NOW,
  });
  assert.deepEqual(upgrade.applied_ids, ["031-cli-ui-approval"]);
  assert.equal(upgrade.backup_manifest.wal_safe, true);
  assert.deepEqual(snapshot(db), before);
  check(db);
  const after = backupDatabase({ dbPath, backupRoot: join(home, "after-backups") });
  assert.equal(after.manifest.database_sha256, hash(after.path));
  const beforeBackup = createDatabase(upgrade.backup_path, { readonly: true });
  open.add(beforeBackup);
  assert.deepEqual(snapshot(beforeBackup), before);
  assert.equal(beforeBackup.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE id='031-cli-ui-approval'").get().n, 0);
  check(beforeBackup);
  beforeBackup.close(); open.delete(beforeBackup);
  db.close(); open.delete(db);

  const restores = [];
  for (const [label, backupPath] of [["before-upgrade", upgrade.backup_path], ["after-upgrade", after.path]]) {
    const restoreHome = join(home, label);
    const restoredPath = join(restoreHome, "data", "mail.db");
    mkdirSync(join(restoreHome, "data"), { recursive: true });
    copyFileSync(backupPath, restoredPath);
    assert.equal(hash(restoredPath), hash(backupPath));
    const restored = createDatabase(restoredPath); open.add(restored);
    assert.deepEqual(snapshot(restored), before); check(restored);
    const restoredUpgrade = runMigrations(restored, {
      definitions, backupRoot: join(restoreHome, "backups"), now: NOW,
    });
    assert.deepEqual(restoredUpgrade.applied_ids, label === "before-upgrade" ? ["031-cli-ui-approval"] : []);
    assert.deepEqual(snapshot(restored), before); check(restored);
    const restoredServices = services(restored);
    const unknown = seeded[2];
    const replay = await restoredServices.delivery.sendAuthorizedDraft({
      draft_id: unknown.draft.draft_id, actor: ACTOR, request_id: unknown.sendRequestId,
      approval_request_id: unknown.approval.approval_request_id,
      expected_revision_id: unknown.draft.revision_id,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.delivery.stage, "unknown");
    for (const target of [seeded[0], unknown]) {
      await assert.rejects(restoredServices.delivery.sendAuthorizedDraft({
        draft_id: target.draft.draft_id, actor: ACTOR, request_id: newPublicId("req"),
        approval_request_id: target.approval.approval_request_id,
      }), error => error.code === "DRAFT_DELIVERY_APPROVAL_REQUIRED");
    }
    assert.deepEqual(snapshot(restored), before);
    restores.push({ label, history_preserved: true, replay_stage: replay.delivery.stage, new_key_denied: true });
    restored.close(); open.delete(restored);
  }

  const oldHome = join(home, "old-runtime");
  const oldDbPath = join(oldHome, "data", "mail.db");
  mkdirSync(join(oldHome, "data"), { recursive: true });
  copyFileSync(after.path, oldDbPath);
  const oldBeforeHash = hash(oldDbPath);
  const oldRun = spawnSync(process.execPath, [join(oldRoot, "bin/zy-mail.js"), "migrate", "--dry-run", "--agent-json"], {
    cwd: oldRoot, encoding: "utf8", timeout: 15000,
    env: { ...process.env, ZYMAIL_HOME: oldHome },
  });
  assert.equal(oldRun.error, undefined);
  const oldResult = JSON.parse(oldRun.stdout);
  assert.equal(oldRun.status, 10, oldRun.stdout + oldRun.stderr);
  assert.equal(oldResult.code, "UNKNOWN_MIGRATION");
  assert.equal(hash(oldDbPath), oldBeforeHash);
  assert.equal(sessionFactoryCalls, 0);
  assert.equal(sendCalls, 0);
  const record = {
    verified_at: new Date().toISOString(), node: process.version, platform: `${process.platform}/${process.arch}`,
    old_schema_max: old.at(-1).id, upgraded_schema_max: definitions.at(-1).id,
    original_wal_bytes: walBytes, upgrade_applied_ids: upgrade.applied_ids,
    before_backup_hash: upgrade.backup_manifest.database_sha256, after_backup_hash: after.manifest.database_sha256,
    synthetic_counts: Object.fromEntries(Object.entries(before).map(([key, rows]) => [key, rows.length])),
    restores, old_actual_cli: { source_revision: "3ec76ef3a15e7089ed8bdba675a4d310e0bd4134", exit_code: oldRun.status, code: oldResult.code, database_hash_unchanged: true },
    session_factory_calls: sessionFactoryCalls, remote_send_calls: sendCalls,
    limitations: ["macOS actual runtime; Linux/Windows upgrade/recovery unverified", "Prior source CLI with current lockfile dependencies; not a published prior installer binary"],
  };
  writeFileSync(output, JSON.stringify(record, null, 2) + "\n");
  console.log(JSON.stringify(record, null, 2));
} finally {
  for (const handle of open) { try { handle.close(); } catch {} }
}
