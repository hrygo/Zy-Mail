import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createDatabase } from "../src/db/driver.js";
import { createSchemaV2, verifySchemaV2 } from "../src/db/schema-v2.js";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import { createCurrentSchemaV2 } from "./helpers/v2-current.js";
import { createReadService } from "../src/knowledge/read.js";
import { readContractCheck } from "../src/migration-v2/verify.js";
import { planMigration } from "../src/migration-v2/plan.js";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { makeUpgradePolicy } from "../src/upgrade/policy.js";
import { detectUpgradeSource } from "../src/upgrade/source.js";
import { targetSchemaIdentity } from "../src/upgrade/v2.js";
import { historicalUpgradeRelease, historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const NOW = "2026-10-05T00:00:00.000Z";
const historicalSkip = historicalUpgradeSkipReason();
function addEntry(db, id, blocks, scope = "personal") {
  db.transaction(() => {
    db.prepare(`INSERT INTO knowledge_entries
      (entry_id,scope_id,kind,status,sensitivity,version,current_revision_id,created_at,updated_at)
      VALUES(?,?,'rule','active','normal',1,?,?,?)`).run(id, scope, `kr_${id}`, NOW, NOW);
    db.prepare(`INSERT INTO knowledge_revisions
      (revision_id,entry_id,revision_no,action,title,claim,document_json,citations_json,state_json,
       content_hash,revision_hash,created_by,created_at)
      VALUES(?,?,1,'create','合成分页知识','合成结论',?,'[]','{}','synthetic','synthetic','fixture',?)`)
      .run(`kr_${id}`, id, typeof blocks === "string" ? blocks : JSON.stringify({ schema_version: 1, blocks }), NOW);
  })();
}
function blocks(count) {
  return Array.from({ length: count }, (_, i) => ({ id: `b_${i}`, kind: "paragraph",
    text: `合成分页内容 ${i}`, citation_ids: [] }));
}
function fixture(callback) {
  const db = createDatabase(":memory:");
  try { createCurrentSchemaV2(db); return callback(db); } finally { db.close(); }
}

test("read acceptance walks every document page for all entries with real signed cursors", () => fixture((db) => {
  for (let i = 0; i < 9; i++) addEntry(db, `ke_${i}`, blocks(421));
  const result = readContractCheck(db);
  assert.equal(result.ok, true, JSON.stringify(result.detail));
  assert.equal(result.detail.checked, 9);
  assert.equal(result.detail.pages, 27);
  assert.equal(result.detail.blocks_checked, 9 * 421);
  assert.equal(result.detail.shortened_blocks, 0);
}));

test("invalid blocks on the second page identify the entry and block activation", () => fixture((db) => {
  const stored = blocks(201);
  stored[200].kind = "invalid-historical-kind";
  addEntry(db, "ke_bad_second_page", stored);
  const result = readContractCheck(db);
  assert.equal(result.ok, false);
  assert.equal(result.detail.failed_entries, 1);
  assert.equal(result.detail.failures[0].entry_id, "ke_bad_second_page");
  assert.equal(result.detail.failures[0].page, 2);
  assert.equal(result.detail.failures[0].reason, "output_contract");
}));

test("shortened historical text keeps full storage bytes and must carry its warning", () => fixture((db) => {
  const stored = blocks(201);
  stored[200].text = "长".repeat(40000);
  addEntry(db, "ke_long_second_page", stored);
  const before = db.prepare("SELECT document_json FROM knowledge_revisions").get().document_json;
  const result = readContractCheck(db);
  assert.equal(result.ok, true, JSON.stringify(result.detail));
  assert.equal(result.detail.pages, 2);
  assert.equal(result.detail.blocks_checked, 201);
  assert.equal(result.detail.shortened_blocks, 1);
  assert.equal(result.detail.full_text_displayed, false);
  assert.equal(db.prepare("SELECT document_json FROM knowledge_revisions").get().document_json, before);
}));

test("a cursor that repeats, disappears or skips blocks cannot pass the page walk", () => {
  for (const mode of ["repeat", "missing", "omit"]) fixture((db) => {
    addEntry(db, "ke_page_gap", blocks(421));
    let firstCursor;
    const factory = (args) => {
      const read = createReadService(args);
      return { read(input) {
        const answer = read.read(input);
        const item = answer.items[0];
        if (!firstCursor) firstCursor = item.next_cursor;
        else if (mode === "repeat") item.next_cursor = firstCursor;
        if (mode === "missing") item.next_cursor = null;
        if (mode === "omit") item.document.blocks.pop();
        return answer;
      } };
    };
    const result = readContractCheck(db, { readServiceFactory: factory });
    assert.equal(result.ok, false, mode);
    assert.equal(result.detail.failed_entries, 1);
  });
});

test("malformed stored document JSON and unsupported scopes cannot masquerade as readable empty knowledge", () => {
  fixture((db) => {
    db.exec("PRAGMA ignore_check_constraints=ON");
    // Valid JSON with an invalid document shape bypasses only the CHECK in
    // this in-memory fixture; production revision triggers remain intact.
    addEntry(db, "ke_malformed", "{}");
    db.exec("PRAGMA ignore_check_constraints=OFF");
    const result = readContractCheck(db);
    assert.equal(result.ok, false);
    assert.equal(result.detail.failures[0].reason, "stored_document");
  });
  fixture((db) => {
    addEntry(db, "ke_other_scope", blocks(1), "unknown_scope");
    const result = readContractCheck(db);
    assert.equal(result.ok, false);
    assert.equal(result.detail.other_scopes, 1);
  });
});

const fileHash = (path) => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
async function withSnapshotInput(callback, { version: sourceVersion = null, variant = null } = {}) {
  const currentCatalog = loadSourceCatalog();
  const requested = sourceVersion ?? currentCatalog.releases.at(-1).version;
  const isCurrent = currentCatalog.releases.some((row) => row.version === requested);
  const catalog = isCurrent ? currentCatalog : historicalUpgradeRelease().catalog;
  // Public snapshots can materialize only the current reviewed source. The
  // historical 1.17/1.18 windows remain available through the full-history mirror.
  const policy = isCurrent ? generateSupportedUpgradeSources({ catalog })
    : makeUpgradePolicy({ targetVersion: "1.18.2", catalog,
      targetSchema: targetSchemaIdentity(), migrationBundleHash: `sha256:${"b".repeat(64)}` });
  return withUpgradeSource({ version: requested, variant, catalog }, async (ctx) => {
    if (variant === "migrated") {
      // The frozen converter returns a staged DB. This installer fixture must
      // activate those historical bytes at the canonical synthetic app path.
      const active = join(ctx.home, "data", "mail.db");
      copyFileSync(ctx.dbPath, active);
      ctx.dbPath = active;
    }
    const appRoot = join(dirname(ctx.runtimeDir), "installed-app");
    const version = join(appRoot, "versions", ctx.sourceVersion);
    mkdirSync(dirname(version), { recursive: true });
    renameSync(ctx.runtimeDir, version);
    const current = join(appRoot, "current");
    symlinkSync(version, current, "junction");
    const jobRoot = join(ctx.home, "data", "upgrade", "jobs", "up_fixture");
    mkdirSync(jobRoot, { recursive: true });
    const paths = {
      home: ctx.home, db: ctx.dbPath, config: join(ctx.home, "config.toml"),
      activation_marker: join(ctx.home, "data", "migration", "activation-marker.json"),
      maintenance_marker: join(ctx.home, "data", "upgrade", "maintenance.json"),
      runtime_dir: current, app_root: appRoot,
      backup_root: join(jobRoot, "backups"), objects_root: join(jobRoot, "objects"),
    };
    writeFileSync(paths.config, '[credentials]\nmethod="env"\n');
    const build = { build_id: "synthetic-candidate", source_revision: "c".repeat(40),
      target_version: policy.target_version, package_sha256: `sha256:${"d".repeat(64)}`,
      policy_hash: policy.policy_hash, migration_bundle_hash: policy.migration_bundle_hash };
    const source = await detectUpgradeSource({
      dbPath: paths.db, runtimeDir: paths.runtime_dir, markerPath: paths.activation_marker,
      policy, catalog, targetBuild: build,
    });
    const quiescence = { schema_version: 1, job_id: basename(jobRoot), phase: "quiesced",
      parent_pid: process.pid, database_path: paths.db, job_root: jobRoot, service_stopped: true,
      source_hash: hashSourceValue(source), policy_hash: policy.policy_hash,
      package_sha256: build.package_sha256 };
    writeFileSync(paths.maintenance_marker, JSON.stringify(quiescence));
    return callback({ ctx, paths, jobRoot, source, policy, build, catalog, quiescence });
  });
}

async function addObjectResource(args) {
  const { migrationRootSpecs } = await import("../src/migration-v2/plan.js");
  const root = migrationRootSpecs(args.paths.home).find(({ kind }) => /object/.test(kind));
  assert.ok(root, "the production inventory must declare its object store");
  const bytes = Buffer.from("合成受管对象");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const key = `sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`;
  const path = join(root.path, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  const db = createDatabase(args.paths.db);
  try {
    const v2 = db.prepare("PRAGMA user_version").get().user_version === 2;
    const values = { resource_id: "rs_object_fixture", version: 1, kind: "attachment",
      storage_class: v2 ? "object" : "managed_object",
      object_hash: `sha256:${digest}`, object_key: key, media_type: "text/plain",
      byte_size: bytes.length, size_bytes: bytes.length, size: bytes.length, display_name: "合成对象", sensitivity: "normal",
      availability: "available", lifecycle_state: "active", created_at: NOW, updated_at: NOW };
    const columns = db.prepare("PRAGMA table_info(workspace_resources)").all()
      .map(({ name }) => name).filter((name) => Object.hasOwn(values, name));
    db.prepare(`INSERT INTO workspace_resources (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
      .run(...columns.map((name) => values[name]));
  } finally { db.close(); }
  return { path, key, hash: `sha256:${digest}` };
}

test("upgrade input is closed and binds every path, policy and target identity before any write", async () => {
  await withSnapshotInput(async (args) => {
    const { validateUpgradeInput } = await import("../src/upgrade/service.js");
    const input = { from: args.source, to: args.build, paths: args.paths, job_root: args.jobRoot,
      policy_hash: args.policy.policy_hash, package_sha256: args.build.package_sha256,
      target_schema: args.policy.target_schema };
    assert.equal(validateUpgradeInput(input, { policy: args.policy }).job_root, args.jobRoot);
    for (const bad of [
      { ...input, force: true },
      { ...input, paths: { ...input.paths, arbitrary: "/private" } },
      { ...input, paths: { ...input.paths, db: join(args.jobRoot, "mail.db") } },
      { ...input, job_root: join(dirname(args.ctx.home), "outside-job") },
      { ...input, target_schema: { ...input.target_schema, epoch: 9 } },
      { ...input, to: { ...input.to, target_version: "1.19.0" } },
      { ...input, package_sha256: `sha256:${"e".repeat(64)}` },
      { ...input, policy_hash: `sha256:${"f".repeat(64)}` },
    ]) {
      assert.throws(() => validateUpgradeInput(bad, { policy: args.policy }), /./);
    }
    assert.equal(existsSync(args.paths.backup_root), false);
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
  });
});

test("early 1.17 snapshot uses its reviewed profile and preserves the original ledger and recovery assets", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const strict = await planMigration({ source_database: args.paths.db, data_root: args.paths.home });
    assert.equal(strict.ok, false, "this source must exercise the early-schema backup path");
    const before = fileHash(args.paths.db);
    const result = await captureUpgradeSnapshot(args);
    assert.equal(result.phase, "backed_up");
    assert.equal(result.route, "legacy-to-v2");
    assert.equal(result.acceptance_hash, undefined);
    assert.deepEqual(result.from, args.source);
    assert.equal(fileHash(args.paths.db), before);
    const db = createDatabase(result.backup_database, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT id, checksum, app_version FROM schema_migrations ORDER BY rowid").all(),
        args.source.migrations);
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    } finally { db.close(); }
    const manifest = JSON.parse(readFileSync(result.source_manifest, "utf8"));
    assert.equal(hashSourceValue(manifest.from), hashSourceValue(args.source));
    assert.equal(manifest.backup.manifest.wal_safe, true);
    assert.equal(manifest.backup.manifest.files.length, 2);
    assert.ok(manifest.recovery_assets.some((row) => row.kind === "config" && row.sha256 === fileHash(args.paths.config)));
    assert.equal(manifest.runtime_pointers.current.target, realpathSync(join(args.paths.app_root, "versions", "1.17.0")));
    assert.equal(existsSync(join(args.jobRoot, "normalized.db")), false);
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  }, { version: "1.17.0" });
});

test("capture rejects a source catalog that is not bound to the candidate package policy", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const catalog = JSON.parse(JSON.stringify(args.catalog));
    catalog.releases[0].evidence.push("synthetic-unbound-catalog-note");
    await assert.rejects(() => captureUpgradeSnapshot({ ...args, catalog }), { code: "UPGRADE_BUILD_CONFLICT" });
    assert.equal(existsSync(args.paths.backup_root), false);
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
  });
});

test("snapshot includes committed WAL rows without checkpointing or rewriting the source", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const writer = createDatabase(args.paths.db);
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      writer.prepare("INSERT INTO emails(id,message_id,subject) VALUES(99,'wal-fixture','合成WAL记录')").run();
      assert.ok(existsSync(`${args.paths.db}-wal`));
      const hashes = [fileHash(args.paths.db), fileHash(`${args.paths.db}-wal`)];
      const result = await captureUpgradeSnapshot(args);
      const db = createDatabase(result.backup_database, { readonly: true });
      try { assert.equal(db.prepare("SELECT id FROM emails WHERE id=99").get().id, 99); }
      finally { db.close(); }
      assert.deepEqual([fileHash(args.paths.db), fileHash(`${args.paths.db}-wal`)], hashes);
    } finally { writer.close(); }
  });
});

test("snapshot requires the live parent's quiescence marker and releases both maintenance locks", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    for (const patch of [{ service_stopped: false }, { source_hash: "changed" },
      { package_sha256: `sha256:${"f".repeat(64)}` }, { phase: "prepared" },
      ...(process.ppid === 1 ? [] : [{ parent_pid: 1 }])]) {
      writeFileSync(args.paths.maintenance_marker, JSON.stringify({ ...args.quiescence, ...patch }));
      await assert.rejects(() => captureUpgradeSnapshot(args), { code: "UPGRADE_JOB_CONFLICT" });
    }
    assert.equal(existsSync(args.paths.backup_root), false);
    assert.equal(existsSync(join(args.paths.home, "data", "thread-maintenance.lock")), false);
    assert.equal(existsSync(join(args.paths.home, "data", "migration-maintenance.lock")), false);
  });
});

test("unknown source drift and escaping resource symlinks block capture before copying", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try { db.exec("CREATE TABLE unknown_business(id INTEGER)"); } finally { db.close(); }
    const before = fileHash(args.paths.db);
    await assert.rejects(() => captureUpgradeSnapshot(args), { code: "UPGRADE_SOURCE_CONFLICT" });
    assert.equal(fileHash(args.paths.db), before);
    assert.equal(existsSync(args.paths.backup_root), false);
  });
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const unrelated = join(dirname(args.ctx.home), "outside-secret-fixture.txt");
    writeFileSync(unrelated, "private synthetic contents");
    symlinkSync(unrelated, join(args.ctx.home, "data", "attachments", "escape.txt"));
    await assert.rejects(() => captureUpgradeSnapshot(args), { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
    assert.equal(existsSync(args.paths.backup_root), false);
  });
});

test("a resource changed between inventory passes produces no trusted snapshot", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    await assert.rejects(() => captureUpgradeSnapshot({ ...args, onInventory({ pass }) {
      if (pass === 1) writeFileSync(join(args.ctx.home, "data", "attachments", "parsed", "邮件附件-1.txt"),
        "changed synthetic resource");
    } }), { code: "SOURCE_NOT_QUIESCED" });
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
  });
});

test("V2 snapshot retains new knowledge and unknown delivery from the active DB, ignoring old backups", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const old = join(args.paths.home, "data", "migration-backups", "stale.db");
    mkdirSync(dirname(old), { recursive: true });
    copyFileSync(args.paths.db, old);
    const db = createDatabase(args.paths.db);
    try { addEntry(db, "ke_after_migration", blocks(201)); } finally { db.close(); }
    mkdirSync(dirname(args.paths.activation_marker), { recursive: true });
    writeFileSync(args.paths.activation_marker, JSON.stringify({ schema_version: 1,
      database_path: args.paths.db, status: "writes_enabled", writes_opened_at: NOW }));
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const before = fileHash(args.paths.db);
    const result = await captureUpgradeSnapshot(args);
    assert.equal(result.route, "v2-forward");
    assert.equal(result.from.marker.status, "writes_enabled");
    assert.equal(fileHash(args.paths.db), before);
    const captured = createDatabase(result.backup_database, { readonly: true });
    try {
      assert.equal(captured.prepare("SELECT count(*) AS n FROM knowledge_entries").get().n, 4);
      assert.equal(captured.prepare("SELECT revision_id FROM knowledge_revisions WHERE entry_id='ke_after_migration'")
        .get().revision_id, "kr_ke_after_migration");
      assert.equal(captured.prepare("SELECT stage FROM mail_delivery_attempts WHERE delivery_id='dl_fixture'")
        .get().stage, "unknown");
    } finally { captured.close(); }
    const sourceManifest = JSON.parse(readFileSync(result.source_manifest, "utf8"));
    assert.equal(sourceManifest.backup.manifest.source.database_path, args.paths.db);
    assert.ok(sourceManifest.recovery_assets.some((row) => row.kind === "activation_marker" && row.exists));
  }, { version: "1.18.0" });
});

test("missing database with surviving business resources must not be accepted as a fresh install", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    renameSync(args.paths.db, join(args.jobRoot, "detached-synthetic.db"));
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    assert.equal(args.source.route, "fresh");
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    await assert.rejects(() => captureUpgradeSnapshot(args), { code: "UPGRADE_SOURCE_IDENTITY_REQUIRED" });
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
    assert.equal(existsSync(args.paths.db), false);
  });
});

test("genuinely fresh snapshot preserves configuration without creating the active database", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    renameSync(args.paths.db, join(args.jobRoot, "detached-synthetic.db"));
    renameSync(join(args.paths.home, "data", "attachments"), join(args.jobRoot, "detached-attachments"));
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const result = await captureUpgradeSnapshot(args);
    assert.equal(result.route, "fresh");
    assert.equal(result.backup_database, null);
    assert.equal(existsSync(args.paths.db), false);
    const manifest = JSON.parse(readFileSync(result.source_manifest, "utf8"));
    assert.ok(manifest.recovery_assets.some((row) => row.kind === "config" && row.exists));
  });
});

test("capture refuses a same-row-count source edit after the second pre-copy inventory", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    await assert.rejects(() => captureUpgradeSnapshot({ ...args, onInventory({ pass }) {
      if (pass !== 2) return;
      const writer = createDatabase(args.paths.db);
      try { writer.prepare("UPDATE emails SET subject='changed synthetic subject' WHERE id=1").run(); }
      finally { writer.close(); }
    } }), { code: "UPGRADE_SOURCE_CONFLICT" });
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
  });
});

test("an existing empty fresh database is backed up for recovery instead of being treated as absent", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    renameSync(args.paths.db, join(args.jobRoot, "detached-synthetic.db"));
    renameSync(join(args.paths.home, "data", "attachments"), join(args.jobRoot, "detached-attachments"));
    const empty = createDatabase(args.paths.db);
    empty.close();
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const result = await captureUpgradeSnapshot(args);
    assert.equal(result.route, "fresh");
    assert.ok(result.backup_database);
    const manifest = JSON.parse(readFileSync(result.source_manifest, "utf8"));
    assert.equal(manifest.original_database_exists, true);
    const captured = createDatabase(result.backup_database, { readonly: true });
    try { assert.equal(captured.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n, 0); }
    finally { captured.close(); }
  });
});

test("early legacy preparation converts only the verified backup and accepts the complete candidate", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade, verifyPreparedUpgrade } = await import("../src/upgrade/service.js");
    const original = fileHash(args.paths.db);
    const prepared = await prepareUpgrade({ ...args, onPhase({ phase }) {
      if (phase !== "normalized") return;
      assert.ok(existsSync(join(args.paths.home, "data", "thread-maintenance.lock")));
      assert.ok(existsSync(join(args.paths.home, "data", "migration-maintenance.lock")));
    } });
    assert.equal(prepared.phase, "verified");
    assert.equal(prepared.route, "legacy-to-v2");
    assert.equal(prepared.needs_swap, true);
    assert.equal(fileHash(args.paths.db), original);
    assert.ok(prepared.acceptance_hash);
    const snapshot = JSON.parse(readFileSync(join(args.jobRoot, "snapshot.json"), "utf8"));
    assert.equal(fileHash(snapshot.backup.database_path), snapshot.backup.manifest.database.sha256);
    const originalBackup = createDatabase(snapshot.backup.database_path, { readonly: true });
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      assert.deepEqual(originalBackup.prepare("SELECT id,checksum,app_version FROM schema_migrations ORDER BY rowid").all(),
        args.source.migrations);
      assert.equal(candidate.prepare("PRAGMA user_version").get().user_version, 2);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM emails").get().n, 8);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM knowledge_entries").get().n, 3);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM knowledge_revisions").get().n, 3);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM mail_drafts").get().n, 1);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM action_items").get().n, 2);
    } finally { originalBackup.close(); candidate.close(); }
    const checked = await verifyPreparedUpgrade({ ...args, prepared });
    assert.equal(checked.ok, true);
    assert.equal(checked.acceptance_hash, prepared.acceptance_hash);
    assert.equal(checked.external_writes, 0);
    assert.equal(existsSync(join(args.paths.home, "data", "thread-maintenance.lock")), false);
    assert.equal(existsSync(join(args.paths.home, "data", "migration-maintenance.lock")), false);
  }, { version: "1.17.0" });
});

test("current V2 carries its pending increments into the candidate and preserves unknown delivery", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { buildKnowledgeIndex } = await import("../src/migration-v2/index.js");
    const db = createDatabase(args.paths.db);
    try {
      addEntry(db, "ke_post_upgrade", blocks(421));
      buildKnowledgeIndex({ db });
    } finally { db.close(); }
    const original = fileHash(args.paths.db);
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.route, "v2-forward");
    // The source is at epoch 2 but was built before this epoch's increments
    // existed, so preparing the candidate has to apply them. A candidate that
    // differs from the active file is activated by swapping the file in, which
    // is what the upgrade-window contract calls for: no increments, no swap.
    assert.equal(prepared.needs_swap, true);
    assert.ok(prepared.migrations.applied_ids.length > 0,
      "the increments the source lacks are applied while preparing");
    assert.equal(fileHash(args.paths.db), original, "the active file is untouched until activation");
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      assert.equal(candidate.prepare("SELECT stage FROM mail_delivery_attempts WHERE delivery_id='dl_fixture'")
        .get().stage, "unknown");
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM mail_approval_requests").get().n, 1);
      assert.equal(candidate.prepare("SELECT revision_id FROM knowledge_revisions WHERE entry_id='ke_post_upgrade'")
        .get().revision_id, "kr_ke_post_upgrade");
    } finally { candidate.close(); }
  }, { version: "1.18.0" });
});

test("fresh preparation allows deployed policy files and rejects orphaned application resources", async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    renameSync(args.paths.db, join(args.jobRoot, "detached-synthetic.db"));
    renameSync(join(args.paths.home, "data", "attachments"), join(args.jobRoot, "detached-attachments"));
    const policyDir = join(args.paths.home, "policies");
    mkdirSync(policyDir, { recursive: true });
    const deployedProfile = join(policyDir, "product-profile.json");
    writeFileSync(deployedProfile, '{"fixture":true}\n');
    const deployedHash = fileHash(deployedProfile);
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const attachments = join(args.paths.home, "data", "attachments");
    renameSync(join(args.jobRoot, "detached-attachments"), attachments);
    await assert.rejects(() => prepareUpgrade(args), { code: "UPGRADE_SOURCE_IDENTITY_REQUIRED" });
    renameSync(attachments, join(args.jobRoot, "detached-attachments"));
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.route, "fresh");
    assert.equal(prepared.needs_swap, true);
    assert.ok(prepared.acceptance_hash);
    assert.equal(existsSync(args.paths.db), false);
    assert.equal(fileHash(deployedProfile), deployedHash);
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      const verified = verifySchemaV2(candidate);
      assert.equal(verified.ok, true, JSON.stringify(verified.problems));
      assert.equal(verified.tables, 51);
      assert.deepEqual([...verified.incremental_tables].sort(), [
        "agent_connections",
        "agent_run_artifacts",
        "agent_run_events",
        "agent_run_turns",
        "agent_runs",
        "daily_report_emails",
        "daily_reports",
        "priority_rule_history_receipts",
      ]);
      assert.equal(candidate.prepare("PRAGMA user_version").get().user_version, 2);
    } finally { candidate.close(); }
  });
});

test("same-count candidate edits and escaped candidate paths cannot receive upgrade acceptance", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade, verifyPreparedUpgrade } = await import("../src/upgrade/service.js");
    const prepared = await prepareUpgrade(args);
    const db = createDatabase(prepared.candidate_database);
    try { db.prepare("UPDATE mail_drafts SET updated_at='tampered draft fixture'").run(); }
    finally { db.close(); }
    const checked = await verifyPreparedUpgrade({ ...args, prepared });
    assert.equal(checked.ok, false);
    assert.equal(checked.acceptance_hash, undefined);
    const rejectedAcceptance = JSON.parse(readFileSync(join(args.jobRoot, "acceptance.json"), "utf8"));
    assert.equal(rejectedAcceptance.acceptance_hash, undefined);
    assert.equal(rejectedAcceptance.phase, "verification_failed");
    assert.ok(checked.blocking_errors.some((row) => row.code === "UPGRADE_CANDIDATE_CONFLICT"));
    assert.equal(JSON.stringify(checked).includes("tampered draft fixture"), false);
    await assert.rejects(() => verifyPreparedUpgrade({
      ...args, prepared: { ...prepared, candidate_database: args.paths.db },
    }), { code: "UPGRADE_JOB_CONFLICT" });
  }, { version: "1.18.0" });
});

test("legacy preparation refuses an attachment path outside the backup manifest without active fallback", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const outside = join(dirname(args.paths.home), "unrelated-fixture.txt");
    writeFileSync(outside, "must never be consumed by migration");
    const db = createDatabase(args.paths.db);
    try { db.prepare("UPDATE attachments SET parsed_path=? WHERE id=1").run(outside); }
    finally { db.close(); }
    await assert.rejects(() => prepareUpgrade(args), { code: "UPGRADE_RESOURCE_UNAVAILABLE" });
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
    assert.equal(existsSync(join(args.paths.home, "data", "thread-maintenance.lock")), false);
  }, { version: "1.17.0" });
});

test("retired knowledge FTS is removed only from the candidate, with all active facts retained", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try {
      db.exec("CREATE VIRTUAL TABLE knowledge_fts USING fts5(text)");
      db.exec("INSERT INTO knowledge_fts(text) VALUES('obsolete synthetic index')");
    } finally { db.close(); }
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const original = fileHash(args.paths.db);
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.needs_swap, true);
    assert.equal(fileHash(args.paths.db), original);
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'knowledge_fts%'").get().n, 0);
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM mail_delivery_attempts WHERE stage='unknown'").get().n, 1);
    } finally { candidate.close(); }
  }, { version: "1.18.0" });
});

test("a fact table disguised as an FTS shadow must block retirement without modifying the source", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try {
      db.exec("CREATE TABLE knowledge_fts_content(id INTEGER PRIMARY KEY, important_fact TEXT)");
      db.exec("INSERT INTO knowledge_fts_content VALUES(1,'keep synthetic fact')");
      db.exec("CREATE VIRTUAL TABLE knowledge_fts USING fts5(important_fact,content='knowledge_fts_content',content_rowid='id')");
    } finally { db.close(); }
    const original = fileHash(args.paths.db);
    await assert.rejects(() => prepareUpgrade(args), { code: "UPGRADE_SOURCE_CONFLICT" });
    assert.equal(fileHash(args.paths.db), original);
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  }, { version: "1.18.0" });
});

test("a same-count active source edit during candidate conversion prevents acceptance", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    await assert.rejects(() => prepareUpgrade({ ...args, onPhase({ phase }) {
      if (phase !== "prepared") return;
      const writer = createDatabase(args.paths.db);
      try { writer.prepare("UPDATE emails SET subject='drift fixture' WHERE id=1").run(); }
      finally { writer.close(); }
    } }), { code: "UPGRADE_CANDIDATE_CONFLICT" });
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  }, { version: "1.18.0" });
});

test("candidate acceptance reaches second document pages and identifies invalid later blocks", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try {
      const document = blocks(201);
      document[200].kind = "unsupported_later_kind";
      addEntry(db, "ke_late_invalid", document);
    } finally { db.close(); }
    await assert.rejects(() => prepareUpgrade(args), { code: "UPGRADE_CANDIDATE_CONFLICT" });
    const report = JSON.parse(readFileSync(join(args.jobRoot, "verification.json"), "utf8"));
    assert.equal(report.ok, false);
    assert.equal(report.acceptance_hash, undefined);
    assert.ok(JSON.stringify(report).includes("ke_late_invalid"));
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  }, { version: "1.18.0" });
});

test("legacy object bytes are resolved from the verified backup and materialized inside the job", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const object = await addObjectResource(args);
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.phase, "verified");
    assert.equal(fileHash(join(args.paths.objects_root, object.key)), object.hash);
    const snapshot = JSON.parse(readFileSync(join(args.jobRoot, "snapshot.json"), "utf8"));
    assert.ok(snapshot.backup.manifest.files.some((row) => row.relative_path === object.key && row.sha256 === object.hash));
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      assert.equal(candidate.prepare("SELECT object_hash FROM workspace_resources WHERE resource_id='rs_object_fixture'")
        .get().object_hash, object.hash);
    } finally { candidate.close(); }
  }, { version: "1.17.0" });
});

test("a corrupted backed-up object blocks acceptance even if the active original is still available", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const object = await addObjectResource(args);
    await assert.rejects(() => prepareUpgrade({ ...args, onPhase({ phase }) {
      if (phase !== "prepared") return;
      const snapshot = JSON.parse(readFileSync(join(args.jobRoot, "snapshot.json"), "utf8"));
      const file = snapshot.backup.manifest.files.find((row) => row.relative_path === object.key);
      writeFileSync(join(snapshot.backup.backup_dir, file.backup_path), "changed backed-up object");
    } }), { code: "UPGRADE_CANDIDATE_CONFLICT" });
    assert.equal(fileHash(object.path), object.hash);
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  }, { version: "1.18.0" });
});

test("legacy source facts disguised as FTS shadows cannot disappear through export classification", async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try {
      db.exec("DROP TABLE IF EXISTS knowledge_fts");
      db.exec("CREATE TABLE knowledge_fts_content(id INTEGER PRIMARY KEY, important_fact TEXT)");
      db.exec("INSERT INTO knowledge_fts_content VALUES(1,'retained legacy fixture fact')");
      db.exec("CREATE VIRTUAL TABLE knowledge_fts USING fts5(important_fact,content='knowledge_fts_content',content_rowid='id')");
    } finally { db.close(); }
    const original = fileHash(args.paths.db);
    await assert.rejects(() => prepareUpgrade(args), { code: "UPGRADE_SOURCE_CONFLICT" });
    assert.equal(fileHash(args.paths.db), original);
    assert.equal(existsSync(join(args.jobRoot, "acceptance.json")), false);
  });
});

test("a pre-existing recovery directory symlink cannot redirect snapshot writes outside the managed job", async () => {
  await withSnapshotInput(async (args) => {
    const { captureUpgradeSnapshot } = await import("../src/upgrade/service.js");
    const outside = join(dirname(args.paths.home), "outside-recovery");
    mkdirSync(outside);
    symlinkSync(outside, join(args.jobRoot, "recovery"), "junction");
    await assert.rejects(() => captureUpgradeSnapshot(args), { code: "UPGRADE_JOB_CONFLICT" });
    assert.equal(existsSync(join(outside, "config")), false);
    assert.equal(existsSync(join(args.jobRoot, "snapshot.json")), false);
  });
});

test("an already-migrated 1.17 source upgrades from its active V2 facts through the forward route", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    const db = createDatabase(args.paths.db);
    try { addEntry(db, "ke_after_historical_migration", blocks(201)); } finally { db.close(); }
    const original = fileHash(args.paths.db);
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.route, "v2-forward");
    assert.equal(prepared.legacy, null);
    assert.equal(fileHash(args.paths.db), original);
    assert.equal(existsSync(join(args.jobRoot, "normalized.db")), false);
    const candidate = createDatabase(prepared.candidate_database, { readonly: true });
    try {
      assert.equal(candidate.prepare("SELECT count(*) AS n FROM knowledge_entries").get().n, 4);
      assert.equal(candidate.prepare("SELECT revision_id FROM knowledge_revisions WHERE entry_id='ke_after_historical_migration'")
        .get().revision_id, "kr_ke_after_historical_migration");
    } finally { candidate.close(); }
  }, { version: "1.17.0", variant: "migrated" });
});

test("ordinary fact tables containing FTS syntax in a default are never classified as virtual indexes", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const db = createDatabase(args.paths.db);
    try {
      db.exec("CREATE TABLE knowledge_fts(id INTEGER PRIMARY KEY, fact TEXT DEFAULT 'USING fts5(')");
      db.exec("INSERT INTO knowledge_fts(id,fact) VALUES(1,'keep ordinary fixture fact')");
    } finally { db.close(); }
    const original = fileHash(args.paths.db);
    await assert.rejects(() => detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build }),
    { code: "UPGRADE_SOURCE_CONFLICT" });
    assert.equal(fileHash(args.paths.db), original);
  }, { version: "1.18.0" });
});

test("reverification invalidates old acceptance even when source identification throws", { skip: historicalSkip }, async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade, verifyPreparedUpgrade } = await import("../src/upgrade/service.js");
    const prepared = await prepareUpgrade(args);
    const acceptancePath = join(args.jobRoot, "acceptance.json");
    assert.equal(JSON.parse(readFileSync(acceptancePath, "utf8")).acceptance_hash,
      prepared.acceptance_hash);
    const db = createDatabase(args.paths.db);
    try { db.exec("CREATE TABLE unknown_source_fact(id INTEGER PRIMARY KEY)"); }
    finally { db.close(); }
    await assert.rejects(() => verifyPreparedUpgrade({ ...args, prepared }),
      { code: "UPGRADE_SOURCE_CONFLICT" });
    const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
    assert.equal(acceptance.ok, false);
    assert.equal(acceptance.acceptance_hash, undefined);
    assert.equal(acceptance.phase, "verification_failed");
  }, { version: "1.18.0" });
});

test("fresh preparation also accepts an existing empty database while retaining its backup", async () => {
  await withSnapshotInput(async (args) => {
    const { prepareUpgrade } = await import("../src/upgrade/service.js");
    renameSync(args.paths.db, join(args.jobRoot, "detached-synthetic.db"));
    renameSync(join(args.paths.home, "data", "attachments"), join(args.jobRoot, "detached-attachments"));
    const empty = createDatabase(args.paths.db);
    empty.close();
    args.source = await detectUpgradeSource({ dbPath: args.paths.db, runtimeDir: args.paths.runtime_dir,
      markerPath: args.paths.activation_marker, policy: args.policy, catalog: args.catalog,
      targetBuild: args.build });
    writeFileSync(args.paths.maintenance_marker, JSON.stringify({
      ...args.quiescence, source_hash: hashSourceValue(args.source),
    }));
    const original = fileHash(args.paths.db);
    const prepared = await prepareUpgrade(args);
    assert.equal(prepared.route, "fresh");
    assert.ok(prepared.acceptance_hash);
    assert.equal(fileHash(args.paths.db), original);
    const snapshot = JSON.parse(readFileSync(join(args.jobRoot, "snapshot.json"), "utf8"));
    assert.equal(fileHash(snapshot.backup.database_path), snapshot.backup.manifest.database.sha256);
  });
});
