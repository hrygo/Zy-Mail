import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installRuntime } from "../../src/install/runtime.js";
import { hashSourceValue, loadSourceCatalog } from "../../src/upgrade/catalog.js";
import { MIGRATION_RUNTIME_ROOTS } from "../../src/upgrade/bundle.js";
import { detectUpgradeSource } from "../../src/upgrade/source.js";
import { candidateBuildSummary, historicalUpgradeRelease, withCandidateRelease } from "./historical-upgrade-release.js";
import { withUpgradeSource } from "./upgrade-source-fixtures.js";

const ROOT = resolve(import.meta.dirname, "../..");
export const commandFileHash = path => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const REVISION = "c".repeat(40);

/** Copy-based unit fixture, never described as an actual release archive test. */
export async function withCandidateJob(callback, {
  fresh = false, sourceVersion = "1.17.0", variant = "legacy", prepareSource = null, archiveOldData = false,
} = {}) {
  const historical = !fresh && !loadSourceCatalog().releases.some(({ version }) => version === sourceVersion);
  return withCandidateRelease(candidate => withCandidateJobFromRelease(candidate, callback, {
    fresh, sourceVersion, variant, prepareSource, archiveOldData,
    sourceCatalog: historical && archiveOldData ? historicalUpgradeRelease().catalog : candidate.catalog,
  }), { historical: historical && !archiveOldData });
}

async function withCandidateJobFromRelease(candidate, callback, {
  fresh, sourceVersion, variant, prepareSource, archiveOldData, sourceCatalog,
}) {
  const { version, policy, catalog } = candidate;
  const fixture = fresh ? { version: catalog.releases[0].version } : { version: sourceVersion, variant };
  return withUpgradeSource({ ...fixture, catalog: sourceCatalog }, async ctx => {
    // The fixed historical converter returns a staging file. Install fixtures
    // use that exact file's bytes at the canonical active path.
    const database = join(ctx.home, "data", "mail.db");
    if (ctx.dbPath !== database) copyFileSync(ctx.dbPath, database);
    const appRoot = join(dirname(ctx.runtimeDir), "installed-app");
    const oldRuntime = join(appRoot, "versions", ctx.sourceVersion);
    mkdirSync(dirname(oldRuntime), { recursive: true });
    renameSync(ctx.runtimeDir, oldRuntime);
    symlinkSync(oldRuntime, join(appRoot, "current"), "junction");
    await prepareSource?.({ ...ctx, runtimeDir: oldRuntime, candidateRuntimeDir: candidate.runtimeDir });
    const versionDir = join(appRoot, "versions", version);
    const runtimeRoot = join(versionDir, "node_modules", "zymail");
    const buildSummary = await candidateBuildSummary(candidate, { sourceRevision: REVISION, buildKind: "npm" });
    const packagePath = join(dirname(appRoot), "synthetic-candidate.tgz");
    writeFileSync(packagePath, "synthetic test package; real capability check uses the installed source");
    const installed = await installRuntime({ version, packagePath,
      paths: { versionsDir: join(appRoot, "versions") }, build: buildSummary,
      installPackage: async ({ stageDir }) => {
        const root = join(stageDir, "node_modules", "zymail");
        mkdirSync(root, { recursive: true });
        for (const path of [...MIGRATION_RUNTIME_ROOTS, "package.json"]) {
          cpSync(join(candidate.runtimeDir, path), join(root, path), { recursive: true });
        }
        symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "junction");
      },
      verifyCli: async ({ entryPath }) => existsSync(entryPath),
    });
    installed.commit();
    const build = { build_id: buildSummary.build_id, source_revision: REVISION, target_version: version,
      package_sha256: commandFileHash(packagePath), policy_hash: policy.policy_hash,
      migration_bundle_hash: policy.migration_bundle_hash };
    const runtimeIdentityPath = join(versionDir, ".runtime-identity.json");
    if (fresh) {
      rmSync(join(ctx.home, "data"), { recursive: true, force: true });
      rmSync(join(appRoot, "current"));
      rmSync(oldRuntime, { recursive: true });
    }
    const jobRoot = join(ctx.home, "data", "upgrade", "jobs", "up_command");
    mkdirSync(jobRoot, { recursive: true });
    const paths = { home: ctx.home, db: database, config: join(ctx.home, "config.toml"),
      activation_marker: join(ctx.home, "data", "migration", "activation-marker.json"),
      maintenance_marker: join(ctx.home, "data", "upgrade", "maintenance.json"),
      runtime_dir: fresh ? null : join(appRoot, "current"), app_root: fresh ? null : appRoot,
      backup_root: join(jobRoot, "backups"), objects_root: join(jobRoot, "objects") };
    writeFileSync(paths.config, '[credentials]\nmethod="env"\n');
    const source = await detectUpgradeSource({ dbPath: paths.db, runtimeDir: paths.runtime_dir,
      markerPath: paths.activation_marker, policy, catalog, targetBuild: build, archiveOldData });
    writeFileSync(paths.maintenance_marker, JSON.stringify({ schema_version: 1,
      job_id: basename(jobRoot), phase: "quiesced", parent_pid: process.pid, database_path: paths.db,
      job_root: jobRoot, service_stopped: true, source_hash: hashSourceValue(source),
      policy_hash: policy.policy_hash, package_sha256: build.package_sha256 }));
    const input = { from: source, to: build, paths, job_root: jobRoot, policy_hash: policy.policy_hash,
      package_sha256: build.package_sha256, target_schema: policy.target_schema };
    const inputPath = join(jobRoot, "input.json");
    writeFileSync(inputPath, JSON.stringify(input));
    const run = (phase, { extra = [], environment = {} } = {}) => {
      const child = spawnSync(process.execPath, [
        join(runtimeRoot, "scripts", "pipeline", "upgrade.js"), "--phase", phase, "--input", inputPath, ...extra,
      ], { cwd: runtimeRoot, env: { ...process.env, ...ctx.env, ZYMAIL_HOME: ctx.home, ...environment },
        encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 120_000 });
      assert.equal(child.error, undefined);
      assert.doesNotThrow(() => JSON.parse(child.stdout), child.stderr);
      return { ...child, payload: JSON.parse(child.stdout) };
    };
    // Recovery inspects the installed source again using its own catalog.
    // Load the installer and its candidate phases from the same release.
    const loadInstalled = path => import(pathToFileURL(join(runtimeRoot, "src", "install", path)).href);
    const [engine, coordinator, recovery] = await Promise.all([
      loadInstalled("engine.js"), loadInstalled("upgrade-coordinator.js"), loadInstalled("upgrade-service-recovery.js"),
    ]);
    return callback({ run, paths, input, inputPath, jobRoot, runtimeRoot, runtimeIdentityPath,
      policy, catalog, build, buildSummary, appRoot, versionDir, source: ctx,
      runInstall: engine.runInstall, runInstallUpgrade: coordinator.runInstallUpgrade,
      runInstallMigrationHandoff: coordinator.runInstallMigrationHandoff,
      captureOriginalInstallAssets: recovery.captureOriginalInstallAssets });
  });
}
