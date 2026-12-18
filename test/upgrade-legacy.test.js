import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { loadAuditedBaseline, planMigration } from "../src/migration-v2/plan.js";
import { hashSourceValue } from "../src/upgrade/catalog.js";
import { detectUpgradeSource } from "../src/upgrade/source.js";
import { createBackupResourceResolver, normalizeLegacySnapshot } from "../src/upgrade/legacy.js";
import { historicalUpgradeRelease, historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const skip = historicalUpgradeSkipReason();
const digest = (p) => `sha256:${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
function rows(p, table) {
  const db = createDatabase(p, { readonly: true });
  try { return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}
async function snapshot(ctx) {
  const { catalog, policy } = historicalUpgradeRelease();
  const source = await detectUpgradeSource({ dbPath: ctx.dbPath, runtimeDir: ctx.runtimeDir, policy, catalog });
  const snapshotPath = join(ctx.jobRoot, "normalized", "mail.db");
  mkdirSync(dirname(snapshotPath), { recursive: true });
  copyFileSync(ctx.dbPath, snapshotPath);
  return { source, snapshotPath, jobRoot: ctx.jobRoot, activeDatabasePath: ctx.dbPath, catalog };
}

test("runtime baseline has the same audited application contract without a docs dependency", () => {
  const historical = new URL("../docs/plans/2026-10-03-knowledge-v2/evidence/baseline-schema.json", import.meta.url);
  assert.deepEqual(loadAuditedBaseline(), loadAuditedBaseline(historical));
  const runtime = JSON.parse(readFileSync(new URL("../src/upgrade/legacy-baseline.json", import.meta.url), "utf8"));
  assert.equal(runtime.migration_head, "031-cli-ui-approval");
  assert.deepEqual(runtime.migration_definitions,
    migrationDefinitions().map(({ id, checksum, legacy_checksums = [] }) => ({ id, checksum, legacy_checksums })));
  assert.doesNotMatch(JSON.stringify(runtime), /\/Users\/|created_at|generated_at/);
});

for (const version of ["1.17.0", "1.17.14"]) {
  test(`${version} is normalized only on its copy, preserving business data and source ledger`, { skip }, async () => {
    const { catalog } = historicalUpgradeRelease();
    await withUpgradeSource({ catalog, version }, async (ctx) => {
      const args = await snapshot(ctx);
      const sourceHash = digest(ctx.dbPath);
      const tables = ["emails", "attachments", "action_items", "knowledge_entries", "knowledge_revisions",
        "mail_drafts", "mail_draft_revisions"];
      const before = new Map(tables.map((table) => [table, rows(ctx.dbPath, table)]));
      const oldLedger = rows(ctx.dbPath, "schema_migrations");
      const result = await normalizeLegacySnapshot(args);
      assert.equal(result.database_path, realpathSync(args.snapshotPath));
      assert.match(result.baseline_hash, /^sha256:[a-f0-9]{64}$/);
      assert.equal(result.plan.ok, true, JSON.stringify(result.plan.blocking_errors));
      assert.deepEqual(result.plan.source.migrations, loadAuditedBaseline().applied_ids);
      for (const table of tables) {
        const after = rows(args.snapshotPath, table);
        // Later migrations may append columns, but must preserve every old field.
        assert.deepEqual(after.map((row, i) => Object.fromEntries(Object.keys(before.get(table)[i])
          .map((key) => [key, row[key]]))), before.get(table), table);
      }
      const ledger = rows(args.snapshotPath, "schema_migrations");
      for (const row of oldLedger) assert.deepEqual(ledger.find((r) => r.id === row.id), row);
      for (const row of ledger.filter((r) => !oldLedger.some((old) => old.id === r.id))) {
        assert.equal(row.app_version, "migration");
      }
      assert.equal(digest(ctx.dbPath), sourceHash);
      for (const attachment of before.get("attachments")) assert.equal(existsSync(attachment.parsed_path), true);
    });
  });
}

test("active, outside, symlink and hardlink snapshot aliases fail before writes", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const args = await snapshot(ctx);
    const sourceHash = digest(ctx.dbPath);
    const symlink = join(ctx.jobRoot, "source-alias.db");
    const hardlink = join(ctx.jobRoot, "source-hardlink.db");
    symlinkSync(ctx.dbPath, symlink);
    linkSync(ctx.dbPath, hardlink);
    for (const snapshotPath of [ctx.dbPath, symlink, hardlink]) {
      await assert.rejects(() => normalizeLegacySnapshot({ ...args, snapshotPath }), { code: "UPGRADE_JOB_CONFLICT" });
    }
    await assert.rejects(() => normalizeLegacySnapshot({ ...args, activeDatabasePath: undefined }),
      { code: "UPGRADE_JOB_CONFLICT" });
    assert.equal(digest(ctx.dbPath), sourceHash);
  });
});

test("unknown schema, checksum and missing tables are refused rather than repaired", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const args = await snapshot(ctx);
    for (const sql of [
      "CREATE TABLE knowledge_fts_custom(id INTEGER)",
      "UPDATE schema_migrations SET checksum='unknown' WHERE rowid=1",
      "DROP TABLE email_triage",
    ]) {
      copyFileSync(ctx.dbPath, args.snapshotPath);
      const db = createDatabase(args.snapshotPath);
      try { db.exec(sql); } finally { db.close(); }
      const before = digest(args.snapshotPath);
      await assert.rejects(() => normalizeLegacySnapshot(args), { code: "UPGRADE_SOURCE_CONFLICT" });
      assert.equal(digest(args.snapshotPath), before);
    }
  });
});

test("normalized copy still undergoes the strict audited plan", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const args = await snapshot(ctx);
    await normalizeLegacySnapshot(args);
    const plan = await planMigration({ source_database: args.snapshotPath,
      data_root: ctx.jobRoot, work_dir: ctx.jobRoot });
    assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  });
});

test("resource lookup uses verified manifest bytes and never falls back to a historical path", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const backupRoot = join(ctx.jobRoot, "backup");
    const file = join(backupRoot, "objects", "attachments", "邮件附件-1.txt");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "合成附件 1");
    const oldRoot = join(ctx.home, "data", "attachments", "parsed");
    const body = { schema_version: 1, files: [{ kind: "attachments", relative_path: "邮件附件-1.txt",
      backup_path: "objects/attachments/邮件附件-1.txt", byte_size: readFileSync(file).length, sha256: digest(file) }] };
    const manifest = { ...body, manifest_hash: hashSourceValue(body) };
    const args = { manifest, backupRoot, jobRoot: ctx.jobRoot,
      sourceRoots: [{ kind: "attachments", path: oldRoot }] };
    const resolver = createBackupResourceResolver(args);
    assert.equal(resolver(join(oldRoot, "邮件附件-1.txt")), realpathSync(file));
    assert.equal(resolver("邮件附件-1.txt", { kind: "attachments" }), realpathSync(file));
    for (const path of [join(oldRoot, "邮件附件-2.txt"), "../邮件附件-1.txt", "..\\邮件附件-1.txt",
      join(ctx.home, "private.txt")]) {
      assert.throws(() => resolver(path), { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
    }
    writeFileSync(file, "tampered");
    assert.throws(() => resolver(join(oldRoot, "邮件附件-1.txt")), { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
    assert.throws(() => createBackupResourceResolver({ ...args, manifest: { ...manifest, manifest_hash: "unknown" } }),
      { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
  });
});

test("missing files and backup symlinks leaving the job cannot read another directory", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const backupRoot = join(ctx.jobRoot, "backup");
    mkdirSync(backupRoot, { recursive: true });
    const outside = join(ctx.home, "data", "attachments", "parsed", "邮件附件-1.txt");
    symlinkSync(outside, join(backupRoot, "alias.txt"));
    for (const backup_path of ["alias.txt", "missing.txt", "../outside.txt", "..\\outside.txt"]) {
      const body = { schema_version: 1, files: [{ kind: "attachments", relative_path: "邮件附件-1.txt",
        backup_path, byte_size: readFileSync(outside).length, sha256: digest(outside) }] };
      assert.throws(() => createBackupResourceResolver({
        manifest: { ...body, manifest_hash: hashSourceValue(body) },
        backupRoot, jobRoot: ctx.jobRoot, sourceRoots: [{ kind: "attachments", path: dirname(outside) }],
      })("邮件附件-1.txt", { kind: "attachments" }), { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
    }
  });
});

test("resource hardlinks cannot alias an active file even when the bytes match", { skip }, async () => {
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ catalog, version: "1.17.0" }, async (ctx) => {
    const backupRoot = join(ctx.jobRoot, "backup");
    mkdirSync(backupRoot, { recursive: true });
    const outside = join(ctx.home, "data", "attachments", "parsed", "邮件附件-1.txt");
    linkSync(outside, join(backupRoot, "alias.txt"));
    const body = { schema_version: 1, files: [{ kind: "attachments", relative_path: "邮件附件-1.txt",
      backup_path: "alias.txt", byte_size: readFileSync(outside).length, sha256: digest(outside) }] };
    const resolver = createBackupResourceResolver({
      manifest: { ...body, manifest_hash: hashSourceValue(body) }, backupRoot, jobRoot: ctx.jobRoot,
      sourceRoots: [{ kind: "attachments", path: dirname(outside) }],
    });
    assert.throws(() => resolver("邮件附件-1.txt", { kind: "attachments" }),
      { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
  });
});
