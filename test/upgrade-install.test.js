import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runInstall } from "../src/install/engine.js";
import { candidateBuildSummary, historicalUpgradeRelease, withCandidateRelease } from "./helpers/historical-upgrade-release.js";
import { withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const digest = path => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const REVISION = "b".repeat(40);
async function withInspection(callback, { historical = true, sourceVersion = "1.17.0" } = {}) {
  return withCandidateRelease(candidate => inspectCandidate(candidate, sourceVersion, callback), { historical });
}

async function inspectCandidate(candidate, sourceVersion, callback) {
  const { inspectInstallUpgrade } = await import("../src/install/upgrade.js");
  const { version: target, catalog, policy } = candidate;
  const version = sourceVersion ?? catalog.releases[0].version;
  const sourceCatalog = catalog.releases.some(row => row.version === version) ? catalog : historicalUpgradeRelease().catalog;
  return withUpgradeSource({ version, catalog: sourceCatalog }, async ctx => {
    const appRoot = join(dirname(ctx.runtimeDir), "inspection-app");
    const old = join(appRoot, "versions", ctx.sourceVersion);
    mkdirSync(dirname(old), { recursive: true });
    renameSync(ctx.runtimeDir, old);
    symlinkSync(old, join(appRoot, "current"), "junction");
    const packagePath = join(dirname(appRoot), "candidate.tgz");
    writeFileSync(packagePath, "synthetic inspection target archive");
    const build = await candidateBuildSummary(candidate, { sourceRevision: REVISION, buildKind: "user" });
    const options = { paths: { zymailHome: ctx.home, db: ctx.dbPath, appRoot,
      currentLink: join(appRoot, "current"), previousLink: join(appRoot, "previous"),
      versionsDir: join(appRoot, "versions") },
    version: target, packagePath, releaseManifest: { schema_version: 2, cli_version: target, build } };
    const inspect = args => inspectInstallUpgrade({ ...args, policy: args.policy ?? policy, catalog });
    try { return await callback({ options, inspect, policy, source: ctx, packagePath, build }); }
    finally { rmSync(appRoot, { recursive: true, force: true }); }
  });
}

test("installation source inspection selects legacy from the actual database without modifying any asset", async () => {
  await withInspection(async ({ options, inspect }) => {
    const before = digest(options.paths.db);
    const current = readlinkSync(options.paths.currentLink);
    const result = await inspect(options);
    assert.equal(result.status, "ready");
    assert.equal(result.source.route, "archive-and-install");
    assert.equal(result.source.version, "1.17.0");
    assert.equal(result.build.package_sha256, digest(options.packagePath));
    assert.equal(result.build.source_revision, REVISION);
    assert.equal(digest(options.paths.db), before);
    assert.equal(readlinkSync(options.paths.currentLink), current);
    assert.equal(existsSync(join(options.paths.zymailHome, "data", "upgrade")), false);
    assert.equal(existsSync(join(options.paths.versionsDir, options.version)), false);
  });
});

test("the shipped candidate accepts an in-window V2 source without modifying the installation", async () => {
  await withInspection(async ({ options, inspect, source }) => {
    const before = digest(options.paths.db);
    const current = readlinkSync(options.paths.currentLink);
    const result = await inspect(options);
    assert.equal(result.status, "ready");
    assert.equal(result.source.route, "v2-forward");
    assert.equal(result.source.version, source.sourceVersion);
    assert.equal(digest(options.paths.db), before);
    assert.equal(readlinkSync(options.paths.currentLink), current);
  }, { historical: false, sourceVersion: null });
});

test("a newer source schema is rejected before policy, runtime, browser or Skill writes", async () => {
  await withInspection(async ({ options, inspect }) => {
    const db = new DatabaseSync(options.paths.db);
    db.exec("PRAGMA user_version = 99");
    db.close();
    const before = digest(options.paths.db);
    const current = readlinkSync(options.paths.currentLink);
    const events = [];
    const result = await runInstall({ ...options,
      upgradePreflightImpl: async args => { events.push("source"); return inspect(args); },
      preparePolicyImpl: async () => { events.push("policy"); assert.fail("policy must not be written"); },
      installRuntimeImpl: async () => { events.push("runtime"); assert.fail("runtime must not be staged"); },
      ensureBrowserImpl: async () => { events.push("browser"); assert.fail("browser must not be installed"); },
      installSkillImpl: async () => { events.push("skill"); assert.fail("Skill must not be written"); },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "upgrade_inspection");
    assert.equal(result.error.code, "UPGRADE_SCHEMA_NEWER");
    assert.deepEqual(events, ["source"]);
    assert.equal(digest(options.paths.db), before);
    assert.equal(readlinkSync(options.paths.currentLink), current);
  }, { historical: false });
});

test("supported source preflight runs before policy and candidate runtime installation", async () => {
  await withInspection(async ({ options, inspect }) => {
    const events = [];
    const result = await runInstall({ ...options,
      upgradePreflightImpl: async args => { events.push("source"); return inspect(args); },
      preparePolicyImpl: async () => { events.push("policy"); return { status: "ready" }; },
      installRuntimeImpl: async () => { events.push("runtime"); throw new Error("RUNTIME_INSTALL_FAILED: synthetic stop"); },
    });
    assert.equal(result.status, "failed");
    assert.deepEqual(events, ["source", "policy", "runtime"]);
    assert.equal(result.error.code, "RUNTIME_INSTALL_FAILED");
  });
});

test("target build and policy mismatch cannot reach source database mutation", async () => {
  await withInspection(async ({ options, inspect, policy }) => {
    const before = digest(options.paths.db);
    await assert.rejects(() => inspect({ ...options,
      policy: { ...policy, target_version: "1.18.99" } }), { code: "UPGRADE_BUILD_CONFLICT" });
    assert.equal(digest(options.paths.db), before);
  });
});

test("unknown active pointer shape is refused instead of inspecting a different runtime", async () => {
  await withInspection(async ({ options, inspect }) => {
    const before = digest(options.paths.db);
    rmSync(options.paths.currentLink);
    mkdirSync(options.paths.currentLink);
    writeFileSync(join(options.paths.currentLink, "keep"), "unrecognized directory");
    await assert.rejects(() => inspect(options), { code: "UPGRADE_JOB_CONFLICT" });
    assert.equal(digest(options.paths.db), before);
    assert.equal(readFileSync(join(options.paths.currentLink, "keep"), "utf8"), "unrecognized directory");
  });
});
