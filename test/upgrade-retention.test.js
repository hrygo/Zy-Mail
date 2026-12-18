import assert from "node:assert/strict";
import { copyFileSync, cpSync, existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import { writeVerifiedRuntimeIdentity } from "../src/install/runtime.js";
import { runInstallUpgrade } from "../src/install/upgrade-coordinator.js";
import { computeBuildIdentity } from "../src/release/build-identity.js";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { createUpgradeJournal, readUpgradeJournal, UPGRADE_PHASES } from "../src/upgrade/journal.js";
import { detectUpgradeSource } from "../src/upgrade/source.js";
import { historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withCandidateJob } from "./helpers/upgrade-command-fixture.js";
import { withInterrupted } from "./helpers/upgrade-resume-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const latestSource = loadSourceCatalog().releases.at(-1).version;
const healthy = { ok: true, active: true, registered: true, enabled: true, healthy: true };

async function upgradeArgs(ctx, jobId, increment = 0) {
  const paths = { zymailHome: ctx.paths.home, db: ctx.paths.db, appRoot: ctx.appRoot,
    currentLink: join(ctx.appRoot, "current"), previousLink: join(ctx.appRoot, "previous"),
    versionsDir: join(ctx.appRoot, "versions") };
  let { versionDir, policy, build } = ctx;
  if (increment) {
    const [major, minor, patch] = build.target_version.split(".").map(Number);
    const version = [major, minor, patch + increment].join(".");
    versionDir = join(paths.versionsDir, version);
    const runtimeRoot = join(versionDir, "node_modules", "zymail");
    cpSync(ctx.versionDir, versionDir, { recursive: true, verbatimSymlinks: true });
    const packageFile = join(runtimeRoot, "package.json");
    writeFileSync(packageFile, JSON.stringify({ ...read(packageFile), version }));
    policy = generateSupportedUpgradeSources({ targetVersion: version, runtimeRoot });
    writeFileSync(join(runtimeRoot, "src", "db", "migrations", "supported-upgrade-sources.json"), JSON.stringify(policy));
    const sourceRevision = ctx.build.source_revision;
    const { build_id: buildId } = computeBuildIdentity({ version, sourceRevision, buildKind: "npm", runtimeRoot });
    const packageSha256 = hashSourceValue({ version, buildId });
    writeVerifiedRuntimeIdentity({ versionDir, version, packageSha256, buildId, sourceRevision, policy });
    build = { target_version: version, build_id: buildId, source_revision: sourceRevision,
      package_sha256: packageSha256, policy_hash: policy.policy_hash, migration_bundle_hash: policy.migration_bundle_hash };
  }
  const source = await detectUpgradeSource({ dbPath: paths.db, runtimeDir: paths.currentLink,
    markerPath: ctx.paths.activation_marker, policy, catalog: ctx.catalog, targetBuild: build });
  const jobRoot = join(ctx.paths.home, "data", "upgrade", "jobs", jobId);
  const adapters = {
    inspectService: async () => ({ active: false, registered: false, enabled: false }),
    stopService: async () => ({ ok: true, active: false }),
    startService: async ({ readonly }) => {
      assert.equal(read(ctx.paths.activation_marker).status, readonly ? "activated_readonly" : "writes_enabled");
      assert.equal(existsSync(join(jobRoot, "completion.json")), false);
      assert.equal(existsSync(join(jobRoot, "candidate.db")), true);
      return healthy;
    },
  };
  return { paths, inspection: { status: "ready", source, build, policy, catalog: ctx.catalog }, versionDir, jobId, adapters };
}

function activeData(database) {
  const db = createDatabase(database, { readonly: true });
  try {
    return { mail: db.prepare("SELECT subject FROM emails ORDER BY id").all(),
      attachments: db.prepare("SELECT parsed_path FROM attachments ORDER BY id").all() };
  } finally { db.close(); }
}

function withInstall(callback, options = { sourceVersion: latestSource, variant: "fresh" }) {
  return withCandidateJob(async ctx => {
    rmSync(ctx.paths.maintenance_marker);
    rmSync(ctx.jobRoot, { recursive: true });
    await callback(ctx);
  }, options);
}

test("successive upgrades retain the newest three backups and every completion receipt", async () => {
  await withInstall(async ctx => {
    const data = activeData(ctx.paths.db);
    assert.ok(data.mail.length > 0);
    assert.ok(data.attachments.length > 0);
    const attachmentFiles = data.attachments.map(({ parsed_path }) =>
      join(ctx.paths.home, "data", "attachments", "parsed", basename(parsed_path)));
    if (process.platform !== "win32") {
      const file = join(dirname(attachmentFiles[0]), "合成会议预约 09:30.txt");
      writeFileSync(file, "合成附件");
      attachmentFiles.push(file);
    }
    const attachmentBytes = attachmentFiles.map(path => readFileSync(path));
    const receipts = [];
    const jobIds = ["up_z", "up_m", "up_a", "up_y", "up_b"];
    for (const [index, jobId] of jobIds.entries()) {
      const args = await upgradeArgs(ctx, jobId, index);
      const result = await runInstallUpgrade(args);
      assert.equal(result.phase, "completed", JSON.stringify(result));
      assert.equal(result.service.healthy, true);
      const jobRoot = join(ctx.paths.home, "data", "upgrade", "jobs", jobId);
      const { backup } = read(join(jobRoot, "snapshot.json"));
      receipts.push({ jobRoot, backup, completion: read(join(jobRoot, "completion.json")) });
      assert.equal(existsSync(join(jobRoot, "candidate.db")), false);
      assert.deepEqual(receipts.map(({ backup }) => existsSync(backup.database_path)),
        receipts.map((_, previous) => index - previous < 3));
      assert.deepEqual(await runInstallUpgrade(args).then(({ status, no_op }) => ({ status, no_op })),
        { status: "ready", no_op: true });
    }
    for (const { jobRoot, backup, completion } of receipts) {
      assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot }).journal.phase, "completed");
      assert.deepEqual(read(join(jobRoot, "completion.json")), completion);
      assert.equal(completion.job_id, basename(jobRoot));
      assert.ok(existsSync(join(jobRoot, "verification.json")));
      if (existsSync(backup.backup_dir)) assert.ok(existsSync(backup.manifest_path));
    }
    assert.deepEqual(activeData(ctx.paths.db), data);
    assert.deepEqual(attachmentFiles.map(path => readFileSync(path)), attachmentBytes);
  });
});

function seedCompletedJob(args, original, jobId, finishedAt) {
  const jobRoot = join(args.paths.zymailHome, "data", "upgrade", "jobs", jobId);
  const backupRoot = join(jobRoot, "backups");
  const backupDir = join(backupRoot, basename(original.backup.backup_dir));
  cpSync(original.backup.backup_dir, backupDir, { recursive: true });
  const backup = { ...original.backup, backup_dir: backupDir,
    database_path: join(backupDir, original.backup.manifest.database.relative_path),
    manifest_path: join(backupDir, "manifest.json") };
  const paths = { ...original.paths, backup_root: backupRoot, objects_root: join(jobRoot, "objects") };
  const input = { from: original.from, to: original.to, paths, job_root: jobRoot,
    policy_hash: args.inspection.policy.policy_hash, package_sha256: original.to.package_sha256,
    target_schema: args.inspection.policy.target_schema };
  const { manifest_hash: _, ...body } = { ...original, job_id: jobId, job_root: jobRoot, paths, backup };
  const manifestHash = hashSourceValue(body);
  writeFileSync(join(jobRoot, "snapshot.json"), JSON.stringify({ ...body, manifest_hash: manifestHash }));
  copyFileSync(backup.database_path, join(jobRoot, "candidate.db"));
  writeFileSync(join(jobRoot, "verification.json"), '{"ok":true}');
  const completion = { schema_version: 1, job_id: jobId, to: original.to };
  const recordHash = hashSourceValue(completion);
  const log = createUpgradeJournal({ input, policy: args.inspection.policy });
  for (const phase of UPGRADE_PHASES.slice(1)) {
    log.begin(phase);
    if (phase === "completed") {
      const path = join(jobRoot, "completion.json");
      writeFileSync(path, JSON.stringify({ ...completion, record_hash: recordHash }));
      utimesSync(path, finishedAt, finishedAt);
    }
    const evidence = { backed_up: { snapshot_hash: manifestHash, backup_database: null, backup_sha256: null },
      completed: { completion_hash: recordHash } };
    log.complete(phase, evidence[phase]);
  }
  return { jobRoot, backup };
}

test("upgrading a populated history preserves usable backups when a newer resource is damaged", async () => {
  await withInstall(async ctx => {
    const args = await upgradeArgs(ctx, "up_initial");
    assert.equal((await runInstallUpgrade(args)).status, "ready");
    const original = read(join(ctx.paths.home, "data", "upgrade", "jobs", args.jobId, "snapshot.json"));
    const history = Array.from({ length: 37 }, (_, index) => seedCompletedJob(
      args, original, `up_history_${37 - index}`, new Date(Date.UTC(2025, 0, 1, 0, 0, index))));
    const damaged = history.at(-1).backup;
    const resource = join(damaged.backup_dir, damaged.manifest.files[0].backup_path);
    const resourceBytes = readFileSync(resource);
    const changed = Buffer.from(resourceBytes);
    changed[0] ^= 0xff;
    writeFileSync(resource, changed);
    const next = await upgradeArgs(ctx, "up_new", 1);
    assert.equal((await runInstallUpgrade(next)).status, "ready");
    assert.deepEqual(history.filter(({ backup }) => existsSync(backup.database_path)), history.slice(-2));
    for (const { jobRoot } of history) {
      assert.ok(existsSync(join(jobRoot, "completion.json")));
      assert.ok(existsSync(join(jobRoot, "verification.json")));
      assert.equal(existsSync(join(jobRoot, "candidate.db")), false);
    }
    writeFileSync(resource, resourceBytes);
    assert.equal((await runInstallUpgrade(next)).no_op, true);
    assert.deepEqual(history.filter(({ backup }) => existsSync(backup.database_path)), history.slice(-1));
  });
});

test("interruption and failed health preserve the candidate until the original job resumes successfully", async () => {
  await withInterrupted(async ctx => {
    const candidate = join(ctx.jobRoot, "candidate.db");
    const { backup } = read(join(ctx.jobRoot, "snapshot.json"));
    const start = ctx.adapters.startService;
    ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
    assert.equal((await runInstallUpgrade(ctx.args)).phase, "recovery_required");
    assert.ok(existsSync(candidate));
    assert.ok(existsSync(backup.database_path));
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
    ctx.adapters.startService = start;
    const result = await runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "completed", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(existsSync(candidate), false);
    assert.ok(existsSync(backup.database_path));
    assert.equal((await runInstallUpgrade(ctx.args)).no_op, true);
  }, { deadParent: true, sourceVersion: latestSource, variant: "fresh" });
});

test("legacy migration releases its scratch databases and rows while keeping diagnostics", {
  skip: historicalUpgradeSkipReason(),
}, async () => {
  await withInstall(async ctx => {
    const args = await upgradeArgs(ctx, "up_legacy");
    const result = await ctx.runInstallUpgrade(args);
    assert.equal(result.phase, "completed", JSON.stringify(result));
    assert.equal(result.route, "legacy-to-v2");
    const jobRoot = join(ctx.paths.home, "data", "upgrade", "jobs", args.jobId);
    const targetRows = readdirSync(join(jobRoot, "transform", "target")).filter(name => name.endsWith(".ndjson"));
    assert.ok(targetRows.length > 0);
    const scratch = ["normalized.db", "candidate.db", "import/staging.db", "rehearsal/staging.rehearsal.db",
      "export/raw/emails.ndjson", ...targetRows.map(name => join("transform", "target", name))];
    for (const path of scratch) assert.ok(existsSync(join(jobRoot, path)), path);
    await withCandidateJob(async next => {
      const versionDir = join(args.paths.versionsDir, next.build.target_version);
      cpSync(next.versionDir, versionDir, { recursive: true, verbatimSymlinks: true });
      const newer = await upgradeArgs({ ...ctx, build: next.build, policy: next.policy, catalog: next.catalog, versionDir },
        "up_after_legacy");
      const finished = await runInstallUpgrade(newer);
      assert.equal(finished.phase, "completed", JSON.stringify(finished));
    }, { sourceVersion: latestSource, variant: "fresh" });
    for (const path of scratch) assert.equal(existsSync(join(jobRoot, path)), false, path);
    for (const path of ["export/raw/manifest.json", "transform/reconciliation.jsonl",
      "rehearsal/rehearsal-report.json", "verification.json", "completion.json"]) {
      assert.ok(existsSync(join(jobRoot, path)), path);
    }
  }, { sourceVersion: "1.17.0", variant: "legacy" });
});
