import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { computeBuildIdentity, releaseBuildSummary } from "../src/release/build-identity.js";
import { installPaths } from "../src/install/paths.js";
import { installRuntime, runtimeEntry, runtimeIdentityPath } from "../src/install/runtime.js";
import { activateRuntimeCutover, inspectRuntimeCutover } from "../src/install/upgrade-runtime.js";
import { runtimePointers } from "../src/upgrade/input.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const REVISION = "1234567890abcdef1234567890abcdef12345678";
const digest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const RUNTIME_FILES = ["bin", "src", "scripts/pipeline", "contracts", "schemas/knowledge-v2", "templates", "package.json"];

async function withCandidate(callback) {
  const home = mkdtempSync(join(tmpdir(), "zymail-upgrade-runtime-"));
  const paths = installPaths({ home, xdgDataHome: join(home, "data"), platform: "linux" });
  const packagePath = join(home, "candidate.tgz");
  writeFileSync(packagePath, "synthetic package; candidate capability is checked from actual copied source");
  const build = releaseBuildSummary(computeBuildIdentity({
    version: VERSION, sourceRevision: REVISION, buildKind: "user",
  }));
  const installPackage = async ({ stageDir }) => {
    const root = join(stageDir, "node_modules", "zymail");
    mkdirSync(root, { recursive: true });
    for (const path of RUNTIME_FILES) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(ROOT, path), join(root, path), { recursive: true });
    }
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "junction");
  };
  const options = { version: VERSION, paths, packagePath, build, installPackage,
    verifyCli: async ({ entryPath }) => existsSync(entryPath) };
  try { await callback({ options, paths, build, packagePath }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test("installed runtime identity binds the verified candidate build and upgrade bytes", async () => {
  await withCandidate(async ({ options, build, packagePath }) => {
    const installed = await installRuntime(options);
    const marker = JSON.parse(readFileSync(runtimeIdentityPath(installed.versionDir), "utf8"));
    assert.equal(marker.package_sha256, digest(readFileSync(packagePath)));
    assert.equal(marker.build_id, build.build_id);
    assert.equal(marker.source_revision, REVISION);
    assert.equal(marker.policy_hash, build.upgrade.policy_hash);
    assert.equal(marker.migration_bundle_hash, build.upgrade.migration_bundle_hash);
    assert.deepEqual(marker.schema_target, build.schema_target);
    assert.equal(marker.entry_sha256, digest(readFileSync(installed.entryPath)));
    const reused = await installRuntime({ ...options,
      installPackage: async () => assert.fail("same verified package must be reused") });
    assert.equal(reused.reused, true);
    assert.equal(reused.build_id, build.build_id);
    installed.commit();
  });
});

test("candidate converter drift cannot receive a trusted runtime identity", async () => {
  await withCandidate(async ({ options, paths }) => {
    await assert.rejects(() => installRuntime({ ...options,
      installPackage: async args => {
        await options.installPackage(args);
        const file = join(args.stageDir, "node_modules", "zymail", "src/migration-v2/transform.js");
        writeFileSync(file, `${readFileSync(file, "utf8")}\n// converter drift\n`);
      },
    }), /UPGRADE_BUILD_CONFLICT/);
    assert.equal(existsSync(join(paths.versionsDir, VERSION)), false);
  });
});

test("same version and same archive with a different declared build is refused before npm", async () => {
  await withCandidate(async ({ options }) => {
    const installed = await installRuntime(options);
    installed.commit();
    const alternate = releaseBuildSummary(computeBuildIdentity({
      version: VERSION, sourceRevision: "abcdef1234567890abcdef1234567890abcdef1234", buildKind: "user",
    }));
    const before = readFileSync(runtimeIdentityPath(installed.versionDir), "utf8");
    await assert.rejects(() => installRuntime({ ...options, build: alternate, force: true,
      installPackage: async () => assert.fail("build conflict must precede npm"),
    }), /UPGRADE_BUILD_CONFLICT/);
    assert.equal(readFileSync(runtimeIdentityPath(installed.versionDir), "utf8"), before);
  });
});

test("a formal same-version runtime with no archive identity cannot be silently replaced", async () => {
  await withCandidate(async ({ options, paths }) => {
    const versionDir = join(paths.versionsDir, VERSION);
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "unidentified old program");
    await assert.rejects(() => installRuntime({ ...options, force: true,
      installPackage: async () => assert.fail("unknown identity must precede npm"),
    }), /UPGRADE_SOURCE_IDENTITY_REQUIRED/);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "unidentified old program");
  });
});

test("force repairs modified files only from the same package and build", async () => {
  await withCandidate(async ({ options, build }) => {
    const first = await installRuntime(options);
    first.commit();
    writeFileSync(first.entryPath, "damaged entry");
    const repaired = await installRuntime({ ...options, force: true });
    assert.notEqual(readFileSync(repaired.entryPath, "utf8"), "damaged entry");
    assert.equal(JSON.parse(readFileSync(runtimeIdentityPath(repaired.versionDir), "utf8")).build_id, build.build_id);
    repaired.commit();
  });
});

async function withRuntimePointers(callback) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "zymail-upgrade-pointers-")));
  const appRoot = join(home, "app");
  const paths = { appRoot, currentLink: join(appRoot, "current"), previousLink: join(appRoot, "previous") };
  const jobRoot = join(home, "data", "upgrade", "jobs", "up_pointers");
  const old = join(appRoot, "versions", "old");
  const older = join(appRoot, "versions", "older");
  const target = join(appRoot, "versions", "target");
  for (const path of [old, older, target, jobRoot]) mkdirSync(path, { recursive: true });
  symlinkSync(old, paths.currentLink, "junction");
  symlinkSync(older, paths.previousLink, "junction");
  const options = { paths, input: { paths: { home }, job_root: jobRoot }, versionDir: target,
    original: runtimePointers(appRoot), runtimeIdentity: { build_id: "synthetic-build" } };
  try { await callback({ options, paths, home, old, older, target, jobRoot }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test("an unknown previous pointer during runtime cutover is retained and not mistaken for a recoverable publication", async () => {
  await withRuntimePointers(async ({ options, paths, target, older }) => {
    await assert.rejects(() => activateRuntimeCutover({ ...options, activate: async () => {
      rmSync(paths.currentLink);
      symlinkSync(target, paths.currentLink, "junction");
      throw new Error("synthetic interruption after current");
    } }), /synthetic interruption/);
    rmSync(paths.previousLink);
    symlinkSync(target, paths.previousLink, "junction");
    await assert.rejects(() => activateRuntimeCutover({ ...options,
      activate: async () => assert.fail("unknown pointers cannot trigger activation"),
    }), error => error.code === "UPGRADE_BUILD_CONFLICT");
    assert.equal(runtimePointers(paths.appRoot).previous.target, target);
    assert.notEqual(runtimePointers(paths.appRoot).previous.target, older);
  });
});

test("a changed or missing runtime intent cannot authorise a partially published current pointer", async () => {
  await withRuntimePointers(async ({ options, paths, target, jobRoot }) => {
    await assert.rejects(() => activateRuntimeCutover({ ...options, activate: async () => {
      rmSync(paths.currentLink);
      symlinkSync(target, paths.currentLink, "junction");
      throw new Error("synthetic interrupted activation");
    } }), /synthetic interrupted/);
    const file = join(jobRoot, "runtime-intent.json");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("synthetic-build", "foreign-build"));
    assert.throws(() => inspectRuntimeCutover(options), error => error.code === "UPGRADE_BUILD_CONFLICT");
    rmSync(file);
    assert.throws(() => inspectRuntimeCutover(options), error => error.code === "UPGRADE_JOB_CONFLICT");
    assert.equal(runtimePointers(paths.appRoot).current.target, target);
  });
});
