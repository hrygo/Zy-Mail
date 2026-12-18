#!/usr/bin/env node
/**
 * Actual-package upgrade matrix (U08).
 *
 * --mode sources: for every expected source variant from
 *   scripts/verify-upgrade-window.js, run the ACTUAL target npm package's
 *   internal upgrade entry and install engine against a small synthetic
 *   database. Platform services use controlled adapters; DB, runtimes and
 *   package entries are real. Never claims native service验收.
 * --mode native-smoke: earliest legacy source (or earliest V2 source in a
 *   V2-only window), latest V2 source, same-identity reinstall and
 *   post-switch service failure on this machine.
 * Both modes use small synthetic databases; no capacity mode exists.
 * All outputs go to a repository-external --output directory.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareMatrixRuntime, copyMatrixRuntime } from "./lib/matrix-runtime.js";
import { isPathWithin } from "./lib/path-safety.js";
import { runTasks } from "./lib/task-runner.js";
import { compareVersions } from "../src/upgrade/policy.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (code, message, details = {}) => {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.details = details;
  throw error;
};

function requireRepositoryExternal(value, label) {
  if (isPathWithin(ROOT, resolve(value))) {
    fail("UPGRADE_SOURCE_CONFLICT", `${label} must be repository-external`);
  }
}

function parseArgs(argv) {
  const args = { artifact: null, manifest: null, mode: "sources", output: null, sourcesCache: null, userBundle: null,
    npmCacheSeed: null,
    workers: Number(process.env.ZYMAIL_MATRIX_WORKERS ?? 6) };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--artifact") args.artifact = argv[++i];
    else if (arg === "--manifest") args.manifest = argv[++i];
    else if (arg === "--mode") args.mode = argv[++i];
    else if (arg === "--output") args.output = argv[++i];
    else if (arg === "--sources-cache") args.sourcesCache = argv[++i];
    else if (arg === "--npm-cache-seed") args.npmCacheSeed = argv[++i];
    else if (arg === "--user-bundle") args.userBundle = argv[++i];
    else if (arg === "--workers") args.workers = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") args.help = true;
    else fail("UPGRADE_SOURCE_CONFLICT", `unknown argument ${arg}`);
  }
  return args;
}

const digest = path => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;

function unpack(file, root, env) {
  if (!env) throw new Error("UPGRADE_SOURCE_CONFLICT: unpack requires an explicit isolated environment");
  mkdirSync(root, { recursive: true });
  const result = spawnSync("tar", ["-xzf", file, "-C", root], { env, encoding: "utf8" });
  if (result.status !== 0) fail("UPGRADE_CANDIDATE_CONFLICT", `cannot unpack ${file}`, { stderr: result.stderr });
}

/**
 * The gate the plan requires: the completed set must equal the expected
 * denominator exactly. Deleting a result record or hiding a failure must
 * fail, not pass with fewer rows.
 */
export function checkMatrixCoverage({ expected = [], results = [] } = {}) {
  const sameCase = (a, b) => a.version === b.version && a.variant === b.variant && a.label === b.label;
  const missing = expected.filter(want =>
    !results.some(got => got.ok && sameCase(got, want)));
  const failed = results.filter(row => !row.ok);
  const extra = results.filter((row, index) =>
    !expected.some(want => sameCase(want, row)) ||
    results.findIndex(other => sameCase(other, row)) !== index);
  return { ok: missing.length === 0 && failed.length === 0 && extra.length === 0, missing, failed, extra };
}

export function nativeSmokeCases(expected) {
  const ordered = [...expected].sort((a, b) => compareVersions(a.version, b.version));
  const legacy = ordered.find(row => row.variant === "legacy");
  const v2 = ordered.filter(row => row.variant === "fresh" || row.variant === "migrated");
  const earliest = legacy ?? v2[0];
  const latest = v2.at(-1);
  if (!latest) fail("SOURCE_FIXTURE_MISSING", "native smoke requires a V2 source");
  return [
    { version: earliest.version, variant: earliest.variant, label: legacy ? "earliest-v1" : "earliest-v2" },
    { version: latest.version, variant: latest.variant, label: "latest-v2" },
    { version: latest.version, variant: latest.variant, label: "same-identity-reinstall" },
    { version: earliest.version, variant: earliest.variant, label: "post-switch-service-failure", failService: true },
  ];
}

async function loadMatrixRuntimes(packageRoot) {
  // Fixture scaffolding is test-only (lives in this repo); the install
  // engine, runtime, skill and DB driver MUST come from the probed target
  // package so the matrix exercises the candidate's real code.
  const { withUpgradeSource } =
    await import(pathToFileURL(join(ROOT, "test/helpers/upgrade-source-fixtures.js")));
  const { runInstall } =
    await import(pathToFileURL(join(packageRoot, "src/install/engine.js")));
  const { installRuntime } =
    await import(pathToFileURL(join(packageRoot, "src/install/runtime.js")));
  const { installAgentSkill, finalizeAgentSkill } =
    await import(pathToFileURL(join(packageRoot, "src/install/skill.js")));
  const { inspectDshPlugin } =
    await import(pathToFileURL(join(packageRoot, "src/platform/skills/dsh-plugin.js")));
  const { createDatabase } =
    await import(pathToFileURL(join(packageRoot, "src/db/driver.js")));
  return { withUpgradeSource, runInstall, installRuntime, installAgentSkill, finalizeAgentSkill, inspectDshPlugin, createDatabase };
}

/**
 * Run ONE source variant through the actual target package's install engine:
 * fixture setup, runInstall, post-write, same-build reinstall idempotence.
 * Shared by --mode sources (full denominator) and --mode native-smoke
 * (four cases on this machine). Returns { ok, check, side_effects }.
 */
async function runSingleSource({ sample, ctx, build, policy, release,
  artifact, bundleRoot, embeddedPath, packageRoot, packageHash, shared,
  failServiceAfterSwitch = false } = {}) {
  const { runInstall, installRuntime, installAgentSkill, finalizeAgentSkill, createDatabase } = shared;
  const outcome = { ok: false, check: null, side_effects: null };
  try {
const dbPath = join(ctx.home, "data", "mail.db");
  if (ctx.dbPath !== dbPath) copyFileSync(ctx.dbPath, dbPath);
  const appRoot = join(dirname(ctx.runtimeDir), "matrix-app");
  // A fixture whose version equals the target is not an upgrade
  // source: no frozen runtime can share the candidate's build
  // identity, so keeping one would only manufacture a conflict the
  // production check must reject. Model it as the true fresh install
  // a new user reaches -- no runtime, no database yet -- and let the
  // same-build reinstall checks below exercise the same-version path
  // on the finished install.
  const atTarget = sample.version === (build.target_version ?? policy.target_version);
  if (!atTarget) {
    const oldRuntime = join(appRoot, "versions", sample.version);
    mkdirSync(dirname(oldRuntime), { recursive: true });
    renameSync(ctx.runtimeDir, oldRuntime);
    symlinkSync(oldRuntime, join(appRoot, "current"), "junction");
  } else {
    rmSync(ctx.runtimeDir, { recursive: true, force: true });
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(file, { force: true });
    // A populated fixture leaves application resource files behind;
    // a true new-machine install starts without them, and the fresh
    // route refuses surviving resources as needing recovery.
    for (const rel of ["data/attachments", "data/workspace/objects",
      "data/workspace/exports", "data/workspace/trash", "data/obsidian-output", "policies"]) {
      rmSync(join(ctx.home, rel), { recursive: true, force: true });
    }
  }
  const paths = { appRoot, zymailHome: ctx.home, db: dbPath,
    versionsDir: join(appRoot, "versions"), currentLink: join(appRoot, "current"),
    previousLink: join(appRoot, "previous") };
  writeFileSync(join(ctx.home, "config.toml"), '[credentials]\nmethod="env"\n[webui]\nbackground_sync=false\n');
  const hostHome = ctx.env.HOME;
  const targets = [".agents", ".codex", ".claude"].map(host => join(hostHome, host, "skills", "zy-mail"));
  for (const path of targets) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "Synthetic previous skill\n");
  }
  const dshHome = join(hostHome, ".dsh");
  const dshProfile = join(dshHome, "profiles", "desktop");
  mkdirSync(dshProfile, { recursive: true });
  writeFileSync(join(dshProfile, "package.json"), JSON.stringify({
    name: "matrix-dsh-profile", dsh: { profile: { bundles: [] } },
  }));
  const markerPath = join(ctx.home, "data", "migration", "activation-marker.json");
  const gatePath = join(ctx.home, "data", "upgrade", "maintenance.json");
  // True-fresh installs start without a database, so there is no
  // pre-install byte identity to compare against.
  const before = existsSync(dbPath) ? digest(dbPath) : null;
  const skillManifest = [];
  for (const entry of release.files ?? []) {
    if (entry.path.startsWith("skill/")) skillManifest.push({ ...entry, path: entry.path.slice(6) });
  }
  const options = { mode: "agent", version: build.target_version ?? policy.target_version,
    // Install from the user bundle layout when available: the bundle
    // root carries skill/, scripts/ and the embedded npm archive under
    // packages/, matching what install.sh hands to the engine.
    // embeddedPath is resolved once in runSources: the npm archive
    // basename comes from --artifact, not from the outer bundle name.
    paths, packagePath: bundleRoot ? embeddedPath : artifact,
    releaseManifest: release, releaseRoot: bundleRoot ?? packageRoot,
    preparePolicyImpl: async () => ({ status: "ready", policy_ready: true, profile_ready: true }),
    // One real npm install prepares the exact artifact for this invocation.
    // Each route gets a byte-verified private copy, including dependencies;
    // the candidate's actual install/upgrade engine still stages and verifies it.
    installRuntimeImpl: args => installRuntime({ ...args, installPackage: async ({ stageDir }) =>
      copyMatrixRuntime({ seed: shared.runtimeSeed, stageDir }) }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => { throw new Error("old active-database migration must never run"); },
    writeWrapperImpl: () => {},
    inspectServiceImpl: async () => ({ registered: false, enabled: false, active: false }),
    stopServiceImpl: async () => ({ ok: true, active: false }),
    installServiceImpl: async ({ readonly }) => {
      if (readonly && !existsSync(gatePath)) throw new Error("readonly health requires the persisted gate");
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      if (marker.status !== (readonly ? "activated_readonly" : "writes_enabled")) {
        throw new Error(`unexpected marker status ${marker.status}`);
      }
      // Native-smoke fault injection: fail the READONLY (post-switch)
      // service health check, which runs after the runtime cutover but
      // before accept and open-writes. The coordinator must keep the
      // target pair closed (recovery_required), retain the upgrade gate,
      // and never open writes. Injecting at the later normal start would
      // be past open-writes (the gate is removed as the final operation
      // permitting business writes), so it cannot test fail-closed.
      if (failServiceAfterSwitch && readonly) {
        return { ok: false, registered: true, enabled: true, active: false, healthy: false };
      }
      return { ok: true, registered: true, enabled: true, active: true, healthy: true };
    },
    installSkillImpl: ({ upgrade = null } = {}) => installAgentSkill({ sourceDir: join(bundleRoot ?? packageRoot, "skill"), home: hostHome,
      dshHome, zyMailRoot: join(paths.currentLink, "node_modules", "zymail"), nodePath: process.execPath, upgrade,
      manifest: skillManifest.length ? { files: skillManifest } : undefined,
      validate: false, onlyHosts: ["agents", "codex", "claude", "dsh"] }),
    finalizeSkillImpl: ({ skill }) => finalizeAgentSkill({ skill }),
  };
  const result = await runInstall(options);
  if (failServiceAfterSwitch) {
    // The injected normal-service failure must fail closed: the coordinator
    // keeps the target pair (recovery_required), the gate stays, and writes
    // are never opened. A success here would mean the failure was ignored.
    if (result.status !== "failed" || result.phase !== "recovery_required") {
      throw new Error(`post-switch service failure did not fail closed: ${JSON.stringify(result).slice(0, 400)}`);
    }
    if (existsSync(gatePath) !== true) throw new Error("post-switch failure removed the upgrade gate");
    const failedMarker = JSON.parse(readFileSync(markerPath, "utf8"));
    if (failedMarker.status === "writes_enabled") throw new Error("post-switch failure opened writes");
    outcome.check = { route: result.migration?.route ?? result.route ?? null,
      job_id: result.job_id ?? result.migration?.job_id ?? null,
      recovery_phase: result.phase, service_failure_injected: true,
      gate_retained: true, writes_opened: false };
    outcome.ok = true;
    outcome.side_effects = 0;
    return outcome;
  }
  if (result.status !== "ready" || result.migration.phase !== "completed") {
    throw new Error(`install did not complete: ${JSON.stringify(result).slice(0, 400)}`);
  }
  const dsh = shared.inspectDshPlugin({ home: hostHome, dshHome,
    zyMailRoot: join(paths.currentLink, "node_modules", "zymail") });
  if (!dsh.ready || result.skill?.dsh_plugin?.status !== "installed") {
    throw new Error("DSH profile did not bind to the installed target runtime");
  }
  const report = JSON.parse(readFileSync(result.migration.report_path, "utf8"));
  if (report.external_writes !== 0) throw new Error("matrix run must not perform external writes");
  {
    const db = createDatabase(dbPath);
    try {
      if (result.migration.route === "fresh") {
        db.prepare("INSERT INTO emails (message_id, subject, from_addr, to_addr, date, direction) VALUES (?, ?, ?, ?, ?, ?)")
          .run(`matrix-post-install-${sample.version}`, "matrix post-install write",
            "matrix@example.invalid", "reader@example.invalid", "2026-10-06T00:00:00.000+08:00", "inbound");
      } else {
        db.prepare("UPDATE emails SET subject=? WHERE id=1").run("matrix post-upgrade write");
      }
    } finally { db.close(); }
  }
  const changed = digest(dbPath);
  if (before !== null && changed === before) throw new Error("post-upgrade write did not change the database");
  const repeated = await runInstall(options);
  if (repeated.status !== "ready" || repeated.migration.no_op !== true) {
    throw new Error(`same-build reinstall was not idempotent: ${JSON.stringify(repeated).slice(0, 300)}`);
  }
  if (digest(dbPath) !== changed) throw new Error("idempotent reinstall changed post-upgrade data");
    outcome.check = { route: result.migration.route, needs_swap: report.needs_swap ?? null,
      job_id: result.migration.job_id, repeated_no_op: true,
      post_write_data_preserved: true, fresh_install: before === null, dsh_profile_ready: true,
      ...(failServiceAfterSwitch ? { service_failure_injected: true } : {}) };
    outcome.ok = true;
    outcome.side_effects = 0;
  } catch (error) {
    outcome.check = { error: String(error?.message ?? error).slice(0, 500), code: error?.code ?? null };
    outcome.ok = false;
    outcome.side_effects = null;
  }
  return outcome;
}

export async function runSourceSamples({ samples, context }) {
  const { artifact, bundleRoot, embeddedPath, packageRoot, packageHash, build, policy, release, runtimeSeed } = context;
  const shared = { ...await loadMatrixRuntimes(packageRoot), runtimeSeed };
  const results = [];
  for (const sample of samples) {
    const started = Date.now();
    const outcome = { version: sample.version, revision: sample.revision, variant: sample.variant,
      profile_id: sample.profile_id ?? null, artifact_sha256: packageHash,
      check: null, ok: false, side_effects: null };
    try {
      await shared.withUpgradeSource({ version: sample.version, variant: sample.variant }, async ctx => {
        Object.assign(outcome, await runSingleSource({ sample, ctx, build, policy, release,
          artifact, bundleRoot, embeddedPath, packageRoot, packageHash, shared }));
        if (!outcome.ok) throw new Error(outcome.check?.error ?? "matrix case failed");
      });
    } catch (error) {
      outcome.check = { error: String(error?.message ?? error).slice(0, 500), code: error?.code ?? null };
      outcome.ok = false;
      outcome.side_effects = null;
    }
    outcome.duration_s = (Date.now() - started) / 1000;
    results.push(outcome);
    console.log(`${outcome.ok ? "PASS" : "FAIL"} ${sample.version}/${sample.variant} (${outcome.duration_s.toFixed(2)}s)`);
  }
  return results;
}

async function runSources({ artifact, manifest, output, userBundle = null, workers = 6, npmCacheSeed = null }) {
  const started = Date.now();
  const { enumerateExpectedSources } = await import("./verify-upgrade-window.js");
  const { loadSourceCatalog } = await import("../src/upgrade/catalog.js");
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const catalog = loadSourceCatalog();
  const policy = generateSupportedUpgradeSources();
  const expected = enumerateExpectedSources({ catalog, policy });
  // The user bundle is what real users install from: its release-manifest
  // lists the user-visible files, and its embedded npm archive is what the
  // installer stages into versions/<target>. The npm archive alone carries
  // a different file manifest, so it cannot be paired with the bundle
  // manifest for the release-contents check.
  const bundleRoot = userBundle ? mkdtempSync(join(tmpdir(), "zymail-upgrade-user-")) : null;
  if (bundleRoot) unpack(userBundle, bundleRoot, process.env);
  const bundleManifestPath = bundleRoot ? join(bundleRoot, "release-manifest.json") : manifest;
  const release = JSON.parse(readFileSync(bundleManifestPath, "utf8"));
  const build = release.build ?? release;
  if (!build?.build_id || !build?.source_revision) {
    fail("UPGRADE_BUILD_CONFLICT", "manifest has no usable build identity");
  }
  // The embedded npm archive is the install payload: its bytes are what the
  // installer stages and what the build identity pins. The outer user bundle
  // is transport; its hash is recorded separately for provenance.
  const embeddedName = basename(artifact);
  const embeddedPath = bundleRoot ? join(bundleRoot, "packages", embeddedName) : artifact;
  if (bundleRoot && !existsSync(embeddedPath)) {
    fail("SOURCE_FIXTURE_MISSING", `user bundle does not embed ${embeddedName}`);
  }
  const packageHash = digest(bundleRoot ? embeddedPath : artifact);
  if (packageHash !== digest(artifact)) fail("UPGRADE_BUILD_CONFLICT", "embedded npm differs from named artifact");
  const bundleHash = bundleRoot ? digest(userBundle) : null;
  const work = mkdtempSync(join(tmpdir(), "zymail-upgrade-matrix-"));
  const runtimeSeed = await prepareMatrixRuntime({ artifact: embeddedPath, output: join(work, "runtime-seed"), packageHash, npmCacheSeed });
  const packageRoot = runtimeSeed.packageRoot;
  const preparationDuration = (Date.now() - started) / 1000;
  mkdirSync(output, { recursive: true });
  const groups = Array.from({ length: Math.min(workers, expected.length) }, () => []);
  expected.forEach((sample, index) => groups[index % groups.length].push(sample));
  const context = { artifact, bundleRoot, embeddedPath, packageRoot, packageHash, build, policy, release, runtimeSeed };
  const tasks = groups.map((samples, index) => {
    const input = join(output, `worker-${index}.input.json`);
    const resultPath = join(output, `worker-${index}.json`);
    writeFileSync(input, JSON.stringify({ samples, context, resultPath }));
    return { name: `upgrade sources ${index + 1}/${groups.length}`, command: process.execPath,
      args: [join(ROOT, "scripts", "upgrade-matrix-worker.js"), input], cwd: ROOT, resultPath };
  });
  const workerResults = await runTasks(tasks, { output: join(output, "workers"), concurrency: workers, isolated: true });
  const results = tasks.flatMap((task, index) => {
    if (workerResults[index].exit_code !== 0 || !existsSync(task.resultPath)) return [];
    return JSON.parse(readFileSync(task.resultPath, "utf8"));
  });
  const failed = results.filter(row => !row.ok);
  const report = { ok: failed.length === 0, code: failed.length === 0 ? "OK" : "UPGRADE_MATRIX_FAILED",
    mode: "sources", target_version: build.target_version ?? policy.target_version,
    build_id: build.build_id, source_revision: build.source_revision,
    package_sha256: packageHash, user_bundle_sha256: bundleHash,
    expected_count: expected.length,
    passed_count: results.filter(row => row.ok).length, failed_count: failed.length,
    results, workers: groups.length, worker_results: workerResults, preparation_duration_s: preparationDuration,
    duration_s: (Date.now() - started) / 1000, runtime_seed_sha256: runtimeSeed.runtime_sha256,
    execution: "actual npm package shared install engine and candidate phases; one real npm dependency preparation with byte-verified private copies; controlled service/browser/onboarding adapters; small synthetic databases; not native service验收" };
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "matrix-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const coverage = checkMatrixCoverage({ expected, results });
  if (!coverage.ok || workerResults.some(row => row.exit_code !== 0)) {
    report.ok = false;
    report.code = "UPGRADE_MATRIX_FAILED";
    report.missing = coverage.missing;
    report.extra = coverage.extra;
    writeFileSync(join(output, "matrix-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify({ ok: report.ok, expected: expected.length,
    passed: report.passed_count, failed: report.failed_count,
    report_path: join(output, "matrix-report.json") }, null, 2));
  if (!report.ok) process.exit(1);
}

async function runNativeSmoke({ artifact, manifest, output, userBundle = null, npmCacheSeed = null }) {
  // Native smoke runs REAL installs on this machine only: earliest V1,
  // latest V2, same-identity reinstall and post-switch service failure.
  // It reuses the exact single-source runner as --mode sources (shared
  // install engine, real candidate phases, small synthetic databases) but
  // covers four cases instead of the full denominator. Never fakes platform.
  // A service failure is injected AFTER the database switch: the install
  // must keep the target pair closed and never open writes.
  const { enumerateExpectedSources } = await import("./verify-upgrade-window.js");
  const { loadSourceCatalog } = await import("../src/upgrade/catalog.js");
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const catalog = loadSourceCatalog();
  const policy = generateSupportedUpgradeSources();
  const expected = enumerateExpectedSources({ catalog, policy });
  const bundleRoot = userBundle ? mkdtempSync(join(tmpdir(), "zymail-upgrade-user-")) : null;
  if (bundleRoot) unpack(userBundle, bundleRoot, process.env);
  const bundleManifestPath = bundleRoot ? join(bundleRoot, "release-manifest.json") : manifest;
  const release = JSON.parse(readFileSync(bundleManifestPath, "utf8"));
  const build = release.build ?? release;
  if (!build?.build_id || !build?.source_revision) {
    fail("UPGRADE_BUILD_CONFLICT", "manifest has no usable build identity");
  }
  const embeddedName = basename(artifact);
  const embeddedPath = bundleRoot ? join(bundleRoot, "packages", embeddedName) : artifact;
  if (bundleRoot && !existsSync(embeddedPath)) {
    fail("SOURCE_FIXTURE_MISSING", `user bundle does not embed ${embeddedName}`);
  }
  const packageHash = digest(bundleRoot ? embeddedPath : artifact);
  if (packageHash !== digest(artifact)) fail("UPGRADE_BUILD_CONFLICT", "embedded npm differs from named artifact");
  const bundleHash = bundleRoot ? digest(userBundle) : null;
  const work = mkdtempSync(join(tmpdir(), "zymail-upgrade-matrix-"));
  const runtimeSeed = await prepareMatrixRuntime({ artifact: embeddedPath, output: join(work, "runtime-seed"), packageHash, npmCacheSeed });
  const packageRoot = runtimeSeed.packageRoot;
  const shared = { ...await loadMatrixRuntimes(packageRoot), runtimeSeed };
  const cases = nativeSmokeCases(expected);
  const results = [];
  for (const sample of cases) {
    const outcome = { version: sample.version, revision: expected.find(row =>
        row.version === sample.version && row.variant === sample.variant)?.revision ?? null,
      variant: sample.variant, label: sample.label,
      profile_id: expected.find(row =>
        row.version === sample.version && row.variant === sample.variant)?.profile_id ?? null,
      artifact_sha256: packageHash, check: null, ok: false, side_effects: null };
    try {
      await shared.withUpgradeSource({ version: sample.version, variant: sample.variant }, async ctx => {
        const single = await runSingleSource({ sample, ctx, build, policy, release,
          artifact, bundleRoot, embeddedPath, packageRoot, packageHash, shared,
          failServiceAfterSwitch: sample.failService === true });
        outcome.check = { ...single.check, label: sample.label };
        outcome.ok = single.ok;
        outcome.side_effects = single.side_effects;
        if (!single.ok) throw new Error(single.check?.error ?? "native smoke case failed");
      });
    } catch (error) {
      outcome.check = { ...(outcome.check ?? {}), label: sample.label,
        error: String(error?.message ?? error).slice(0, 500), code: error?.code ?? null };
      outcome.ok = false;
      outcome.side_effects = null;
    }
    results.push(outcome);
  }
  const coverage = checkMatrixCoverage({ expected: cases, results });
  const report = { ok: coverage.ok, code: coverage.ok ? "OK" : "UPGRADE_MATRIX_FAILED",
    mode: "native-smoke", platform: process.platform, node_version: process.version,
    target_version: build.target_version ?? policy.target_version,
    build_id: build.build_id, source_revision: build.source_revision,
    package_sha256: packageHash, user_bundle_sha256: bundleHash,
    expected_count: cases.length,
    passed_count: results.filter(row => row.ok).length,
    failed_count: results.filter(row => !row.ok).length,
    ...(coverage.missing.length ? { missing: coverage.missing } : {}),
    results, execution: "real install engine and candidate phases on this machine; controlled service adapter with one post-switch failure injection; small synthetic databases; no platform constant faked" };
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "native-smoke.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ok: report.ok, expected: cases.length,
    passed: report.passed_count, failed: report.failed_count,
    report_path: join(output, "native-smoke.json") }, null, 2));
  if (!report.ok) process.exit(1);
}

// This module exports checkMatrixCoverage for tests; the CLI entry must not
// run on import (6ac6c13 fixed the same hazard for the window gate).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log("Usage: node scripts/verify-upgrade-matrix.js --artifact <npm.tgz> --manifest <release-manifest.json> --mode sources|native-smoke --output <external-dir> [--sources-cache <dir>] [--npm-cache-seed <dir>] [--user-bundle <macos-linux.tar.gz>] [--workers 1..8]");
      process.exit(0);
    }
    if (!args.artifact || !args.manifest || !args.output) {
      fail("UPGRADE_SOURCE_CONFLICT", "--artifact, --manifest and --output are required");
    }
    if (!["sources", "native-smoke"].includes(args.mode)) fail("UPGRADE_SOURCE_CONFLICT", `unknown mode ${args.mode}`);
    if (!Number.isInteger(args.workers) || args.workers < 1 || args.workers > 8) {
      fail("UPGRADE_SOURCE_CONFLICT", "workers must be an integer 1..8");
    }
    const output = resolve(args.output);
    requireRepositoryExternal(output, "matrix output");
    if (args.sourcesCache) {
      requireRepositoryExternal(args.sourcesCache, "matrix sources-cache");
    }
    if (args.npmCacheSeed) {
      requireRepositoryExternal(args.npmCacheSeed, "matrix npm-cache-seed");
    }
    if (!existsSync(args.artifact)) fail("SOURCE_FIXTURE_MISSING", `artifact not found: ${args.artifact}`);
    if (!existsSync(args.manifest)) fail("SOURCE_FIXTURE_MISSING", `manifest not found: ${args.manifest}`);
    let userBundle = args.userBundle ? resolve(args.userBundle) : null;
    if (userBundle && !existsSync(userBundle)) fail("SOURCE_FIXTURE_MISSING", `user bundle not found: ${userBundle}`);
    if (args.mode === "sources") {
      await runSources({ artifact: resolve(args.artifact), manifest: resolve(args.manifest), output,
        userBundle, workers: args.workers,
        ...(args.npmCacheSeed ? { npmCacheSeed: resolve(args.npmCacheSeed) } : {}) });
    } else await runNativeSmoke({ artifact: resolve(args.artifact), manifest: resolve(args.manifest), output,
      userBundle, ...(args.npmCacheSeed ? { npmCacheSeed: resolve(args.npmCacheSeed) } : {}) });
  } catch (error) {
    console.error(`${error.code ?? "UPGRADE_MATRIX_FAILED"}: ${error.message}`);
    process.exit(1);
  }
}
