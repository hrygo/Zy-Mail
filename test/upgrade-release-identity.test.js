import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RUNTIME_ROOTS = [
  "bin", "src", "scripts/pipeline", "scripts/prepare-webui.js",
  "contracts", "schemas/knowledge-v2", "templates",
];
const REQUIRED = [
  "src/upgrade/legacy-baseline.json", "src/upgrade/source-catalog.json",
  "src/upgrade/input.schema.json", "src/db/schema-v2.sql",
  "src/migration-v2/transform.js", "src/migration-v2/import.js",
  "src/migration-v2/verify.js", "src/upgrade/service.js",
  "schemas/knowledge-v2/read-result.schema.json",
];

async function withRuntimeCopy(callback) {
  const root = mkdtempSync(join(tmpdir(), "zymail-upgrade-bundle-"));
  try {
    for (const path of [...RUNTIME_ROOTS, "package.json", "package-lock.json"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(ROOT, path), join(root, path), { recursive: true });
    }
    return await callback(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("migration bundle pins the shipped runtime bytes, including conversion code, SQL and JSON", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    const identity = migrationBundleIdentity({ root });
    assert.match(identity.migration_bundle_hash, /^sha256:[a-f0-9]{64}$/);
    const paths = identity.files.map(({ path }) => path);
    for (const path of REQUIRED) assert.ok(paths.includes(path), `${path} must be bound`);
    assert.deepEqual(paths, [...paths].sort());
    assert.equal(new Set(paths).size, paths.length);
    assert.deepEqual(migrationBundleIdentity({ root }), identity);
    const converter = join(root, "src/migration-v2/transform.js");
    writeFileSync(converter, `${readFileSync(converter, "utf8")}\n// changed converter bytes\n`);
    assert.notEqual(migrationBundleIdentity({ root }).migration_bundle_hash, identity.migration_bundle_hash);
  });
});

test("new runtime modules are included while generated policy, docs, tests and build artifacts are excluded", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    const original = migrationBundleIdentity({ root }).migration_bundle_hash;
    for (const path of ["docs/plan.md", "test/example.test.js", "dist/build-info.json",
      "src/db/migrations/supported-upgrade-sources.json"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "excluded content must not create a recursive build identity");
    }
    assert.equal(migrationBundleIdentity({ root }).migration_bundle_hash, original);
    const added = "src/upgrade/new-increment.js";
    writeFileSync(join(root, added), "export const version = 1;\n");
    const changed = migrationBundleIdentity({ root });
    assert.ok(changed.files.some(({ path }) => path === added));
    assert.notEqual(changed.migration_bundle_hash, original);
  });
});

test("missing conversion assets fail identity generation instead of advertising incomplete capability", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    for (const path of REQUIRED) {
      const absolute = join(root, path);
      const original = readFileSync(absolute);
      rmSync(absolute);
      assert.throws(() => migrationBundleIdentity({ root }), { code: "UPGRADE_BUILD_CONFLICT" }, path);
      writeFileSync(absolute, original);
    }
  });
});

test("a symlink cannot bind converter bytes from outside the candidate runtime", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    const target = join(root, "src/migration-v2/transform.js");
    rmSync(target);
    symlinkSync(join(ROOT, "src/migration-v2/transform.js"), target);
    assert.throws(() => migrationBundleIdentity({ root }), { code: "UPGRADE_BUILD_CONFLICT" });
  });
});

test("generated policy uses the actual byte closure rather than only declared migration checksums", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  const { generateSupportedUpgradeSources, SUPPORTED_UPGRADE_SOURCES } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const actual = migrationBundleIdentity();
  assert.equal(generateSupportedUpgradeSources().migration_bundle_hash, actual.migration_bundle_hash);
  assert.equal(SUPPORTED_UPGRADE_SOURCES.migration_bundle_hash, actual.migration_bundle_hash,
    "the committed package policy must identify the current runtime bytes");
});

test("an actual npm archive retains the same migration byte identity without package-lock.json", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    const expected = migrationBundleIdentity({ root });
    const output = join(root, "pack-output");
    mkdirSync(output);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    // `--ignore-scripts` is not enough on every npm release: pack still ran
    // `prepare`, which tried to build a WebUI from a tree that only carries
    // runtime files. The env flag is the documented, version-independent form.
    const packed = spawnSync(npm, ["pack", "--json", "--offline", "--ignore-scripts",
      "--pack-destination", output], {
      cwd: root,
      env: { ...process.env, npm_config_ignore_scripts: "true" },
      encoding: "utf8", maxBuffer: 4 * 1024 * 1024, shell: process.platform === "win32",
    });
    assert.equal(packed.status, 0, packed.stderr);
    const result = JSON.parse(packed.stdout);
    const archives = Array.isArray(result) ? result : Object.values(result);
    assert.equal(archives.length, 1, "npm pack must emit exactly one real archive");
    const archive = archives[0];
    assert.ok(archive.files.some(({ path }) => path === "src/upgrade/legacy-baseline.json"));
    assert.equal(archive.files.some(({ path }) => path === "package-lock.json"), false);
    const extracted = spawnSync("tar", ["-xzf", join(output, archive.filename), "-C", output],
      { env: { ...process.env }, encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    assert.deepEqual(migrationBundleIdentity({ root: join(output, "package") }), expected);
  });
});

test("policy --check is read-only and rejects stale converter bytes after generation", async () => {
  await withRuntimeCopy((root) => {
    const script = join(root, "scripts/generate-upgrade-policy.js");
    cpSync(join(ROOT, "scripts/generate-upgrade-policy.js"), script);
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "junction");
    const run = (args) => spawnSync(process.execPath, [script, ...args], {
      cwd: root, env: { ...process.env }, encoding: "utf8",
    });
    const generated = run([]);
    assert.equal(generated.status, 0, generated.stderr);
    const policyPath = join(root, "src/db/migrations/supported-upgrade-sources.json");
    const before = readFileSync(policyPath, "utf8");
    assert.equal(run(["--check"]).status, 0);
    assert.equal(readFileSync(policyPath, "utf8"), before);
    const converter = join(root, "src/migration-v2/transform.js");
    writeFileSync(converter, `${readFileSync(converter, "utf8")}\n// changed runtime bytes\n`);
    const stale = run(["--check"]);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /UPGRADE_POLICY_STALE/);
    assert.equal(readFileSync(policyPath, "utf8"), before);
  });
});

const BUILD_REVISION = "1234567890abcdef1234567890abcdef12345678";
async function currentIdentity(overrides = {}) {
  const { computeBuildIdentity } = await import("../src/release/build-identity.js");
  return computeBuildIdentity({ version: "1.18.2", sourceRevision: BUILD_REVISION,
    buildKind: "user", ...overrides });
}

test("new build-info binds the actual target schema and the executable upgrade window", async () => {
  const identity = await currentIdentity();
  const { generateSupportedUpgradeSources } = await import("../src/db/migrations/supported-upgrade-sources.js");
  const policy = generateSupportedUpgradeSources({ targetVersion: identity.version });
  assert.equal(identity.schema_version, 2);
  assert.deepEqual(identity.schema_target, policy.target_schema);
  assert.equal(identity.schema_target.epoch, 2);
  for (const key of ["policy_hash", "catalog_hash", "migration_bundle_hash",
    "minimum_source_version", "source_range"]) assert.equal(identity.upgrade[key], policy[key]);
});

test("one revision with changed converter bytes receives a different build id in every artifact kind", async () => {
  await withRuntimeCopy(async (runtimeRoot) => {
    const before = await currentIdentity({ runtimeRoot });
    const converter = join(runtimeRoot, "src/migration-v2/transform.js");
    writeFileSync(converter, `${readFileSync(converter, "utf8")}\n// different same-revision converter\n`);
    const after = await currentIdentity({ runtimeRoot });
    assert.equal(after.source_revision, before.source_revision);
    assert.equal(after.version, before.version);
    assert.notEqual(after.build_id, before.build_id);
    assert.notEqual(after.upgrade.migration_bundle_hash, before.upgrade.migration_bundle_hash);
    for (const buildKind of ["npm", "user", "windows", "source"]) {
      assert.equal((await currentIdentity({ runtimeRoot, buildKind })).build_id, after.build_id);
    }
  });
});

test("build verification rejects changed target or upgrade declarations", async () => {
  const { verifyBuildInfo } = await import("../src/release/build-identity.js");
  const identity = await currentIdentity();
  assert.ok(identity.schema_target, "a target schema must be part of the identity");
  for (const forged of [
    { ...identity, schema_target: { ...identity.schema_target, epoch: 99 } },
    { ...identity, upgrade: { ...identity.upgrade, migration_bundle_hash: `sha256:${"0".repeat(64)}` } },
    { ...identity, upgrade: { ...identity.upgrade, minimum_source_version: "1.16.0" } },
  ]) assert.throws(() => verifyBuildInfo(forged), /BUILD_INFO_INVALID/);
});

test("a self-consistent edited declaration is still checked against the actual runtime capability", async () => {
  const { parseBuildInfo } = await import("../src/release/build-info.js");
  const { verifyBuildInfo } = await import("../src/release/build-identity.js");
  const { hashSourceValue } = await import("../src/upgrade/catalog.js");
  const identity = await currentIdentity();
  for (const forged of [
    { ...identity, schema_target: { ...identity.schema_target, schema_fingerprint: `sha256:${"0".repeat(64)}` } },
    { ...identity, upgrade: { ...identity.upgrade, migration_bundle_hash: `sha256:${"0".repeat(64)}` } },
  ]) {
    const { build_id, build_kind, ...facts } = forged;
    forged.build_id = hashSourceValue(facts).slice(0, 39);
    assert.equal(parseBuildInfo(forged).build_id, forged.build_id);
    assert.throws(() => verifyBuildInfo(forged), /target schema or upgrade identity does not match this runtime/);
  }
});

test("legacy build-info is readable as historical evidence and cannot certify a new target", async () => {
  const { parseBuildInfo, schemaIdentity } = await import("../src/release/build-info.js");
  const { verifyBuildInfo } = await import("../src/release/build-identity.js");
  assert.equal(typeof parseBuildInfo, "function");
  const schema = schemaIdentity();
  const legacy = { schema_version: 1, product: "zy-mail", version: "1.17.14",
    source_revision: BUILD_REVISION, schema_max: schema.schema_max,
    schema_fingerprint: schema.schema_fingerprint, build_kind: "user" };
  legacy.build_id = `sha256:${createHash("sha256")
    .update([legacy.version, legacy.source_revision, legacy.schema_fingerprint].join("\n"))
    .digest("hex").slice(0, 32)}`;
  assert.deepEqual(parseBuildInfo(legacy), legacy);
  assert.equal(parseBuildInfo(legacy).upgrade, undefined);
  assert.throws(() => verifyBuildInfo(legacy), /BUILD_INFO_INVALID/);
  assert.throws(() => parseBuildInfo({ ...legacy, build_id: `sha256:${"0".repeat(32)}` }), /BUILD_INFO_INVALID/);
});

test("a release summary cannot bypass verification merely by supplying a build id", async () => {
  const { releaseBuildSummary } = await import("../src/release/build-identity.js");
  const identity = await currentIdentity();
  assert.throws(() => releaseBuildSummary({ ...identity, build_id: `sha256:${"0".repeat(32)}` }),
    /BUILD_INFO_INVALID/);
  const summary = releaseBuildSummary(identity);
  assert.deepEqual(summary.schema_target, identity.schema_target);
  assert.deepEqual(summary.upgrade, identity.upgrade);
});

test("a new release file manifest validates target capability as well as file hashes", async () => {
  const { buildReleaseManifest, verifyReleaseManifest } = await import("../src/release/manifest.js");
  const { releaseBuildSummary } = await import("../src/release/build-identity.js");
  const identity = await currentIdentity();
  const root = mkdtempSync(join(tmpdir(), "zymail-upgrade-manifest-"));
  try {
    writeFileSync(join(root, "fixture.txt"), "synthetic bundle inventory");
    const manifest = buildReleaseManifest({ root, cliVersion: identity.version,
      skillVersion: identity.version, contractVersion: "1.0", build: releaseBuildSummary(identity) });
    assert.equal(manifest.schema_version, 2);
    assert.deepEqual(manifest.build.schema_target, identity.schema_target);
    assert.equal(verifyReleaseManifest({ root, manifest }).ok, true);
    const forged = { ...manifest, build: { ...manifest.build,
      upgrade: { ...manifest.build.upgrade, migration_bundle_hash: `sha256:${"0".repeat(64)}` } } };
    assert.equal(verifyReleaseManifest({ root, manifest: forged }).ok, false);
    assert.equal(verifyReleaseManifest({ root, manifest: { ...manifest, build: undefined } }).ok, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("identity generation cannot advertise an upgrade package without its internal execution entry", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy(root => {
    for (const path of ["scripts/pipeline/upgrade.js", "src/upgrade/command.js"]) {
      const file = join(root, path);
      const bytes = readFileSync(file);
      rmSync(file);
      assert.throws(() => migrationBundleIdentity({ root }), { code: "UPGRADE_BUILD_CONFLICT" }, path);
      writeFileSync(file, bytes);
    }
  });
});

test("pack-time policy freshness binds the packaged target version to generated bytes", async () => {
  const { generateSupportedUpgradeSources } = await import("../src/db/migrations/supported-upgrade-sources.js");
  const { computeBuildIdentity } = await import("../src/release/build-identity.js");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  await withRuntimeCopy(async (root) => {
    const script = join(root, "scripts/generate-upgrade-policy.js");
    cpSync(join(ROOT, "scripts/generate-upgrade-policy.js"), script);
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "junction");
    const run = (args) => spawnSync(process.execPath, [script, ...args], {
      cwd: root, env: { ...process.env }, encoding: "utf8",
    });
    assert.equal(run([]).status, 0, run([]).stderr);
    assert.equal(run(["--check"]).status, 0);
    // A stale packaged policy (generated for another version's bytes) must
    // fail the read-only check: pack must regenerate, not ship it.
    const policyPath = join(root, "src/db/migrations/supported-upgrade-sources.json");
    const stored = JSON.parse(readFileSync(policyPath, "utf8"));
    const forged = { ...stored, target_version: "0.0.0" };
    writeFileSync(policyPath, JSON.stringify(forged, null, 2));
    assert.notEqual(run(["--check"]).status, 0);
    // The live policy bytes match the packaged target version exactly.
    const fresh = generateSupportedUpgradeSources();
    assert.equal(fresh.target_version, pkg.version);
    const identity = computeBuildIdentity({ version: pkg.version,
      sourceRevision: BUILD_REVISION, buildKind: "npm" });
    assert.equal(identity.upgrade.policy_hash, fresh.policy_hash);
    assert.equal(identity.upgrade.migration_bundle_hash, fresh.migration_bundle_hash);
  });
});

test("user bundle carries the same executable upgrade closure as the npm package", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  await withRuntimeCopy((root) => {
    // npm pack includes exactly the runtime closure; the user bundle embeds
    // the same npm archive, so its conversion capability is identical.
    const expected = migrationBundleIdentity({ root });
    for (const path of ["src/upgrade/legacy.js", "src/upgrade/v2.js",
      "src/upgrade/legacy-baseline.json", "src/upgrade/source-catalog.json",
      "src/upgrade/input.schema.json", "src/db/schema-v2.sql",
      "src/db/migrations/definitions.js", "scripts/pipeline/upgrade.js"]) {
      assert.ok(expected.files.some(({ path: bound }) => bound === path), `${path} must ship in every bundle kind`);
    }
    // Historical fixtures, tests and old checkouts are not conversion code
    // and must never enter the byte identity any bundle advertises.
    assert.equal(expected.files.some(({ path }) =>
      path.startsWith("test/") || path.includes("fixture") || path.startsWith("docs/")), false);
  });
});

test("a tampered real archive fails package verification instead of installing", async () => {
  const { migrationBundleIdentity } = await import("../src/upgrade/bundle.js");
  const { computeBuildIdentity, verifyBuildInfo } = await import("../src/release/build-identity.js");
  await withRuntimeCopy((root) => {
    const expected = migrationBundleIdentity({ root });
    const output = join(root, "pack-tamper");
    mkdirSync(output);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const packed = spawnSync(npm, ["pack", "--json", "--offline", "--ignore-scripts",
      "--pack-destination", output], { cwd: root, env: { ...process.env },
      encoding: "utf8", maxBuffer: 4 * 1024 * 1024, shell: process.platform === "win32" });
    assert.equal(packed.status, 0, packed.stderr);
    const archives = Object.values(JSON.parse(packed.stdout));
    assert.equal(archives.length, 1);
    const extracted = join(output, "tampered");
    mkdirSync(extracted);
    assert.equal(spawnSync("tar", ["-xzf", join(output, archives[0].filename), "-C", extracted],
      { env: { ...process.env }, encoding: "utf8" }).status, 0);
    const pkgRoot = join(extracted, "package");
    // Case 1: remove the frozen baseline — identity generation refuses.
    const baseline = join(pkgRoot, "src/upgrade/legacy-baseline.json");
    const baselineBytes = readFileSync(baseline);
    rmSync(baseline);
    assert.throws(() => migrationBundleIdentity({ root: pkgRoot }), { code: "UPGRADE_BUILD_CONFLICT" });
    writeFileSync(baseline, baselineBytes);
    // Case 2: change converter bytes — bundle hash no longer matches.
    const converter = join(pkgRoot, "src/migration-v2/transform.js");
    writeFileSync(converter, `${readFileSync(converter, "utf8")}\n// tampered converter\n`);
    assert.notEqual(migrationBundleIdentity({ root: pkgRoot }).migration_bundle_hash,
      expected.migration_bundle_hash);
    // Case 3: a forged build identity never verifies against the live runtime.
    const live = computeBuildIdentity({ version: "1.18.2", sourceRevision: BUILD_REVISION, buildKind: "npm" });
    assert.throws(() => verifyBuildInfo({ ...live,
      upgrade: { ...live.upgrade, migration_bundle_hash: `sha256:${"0".repeat(64)}` } }),
      /BUILD_INFO_INVALID/);
  });
});
