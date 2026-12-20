import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import test from "node:test";
import { isPathWithin } from "../scripts/lib/path-safety.js";

const ROOT = resolve(import.meta.dirname, "..");
const target = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const [major, minor, patch] = target.split(".").map(Number);
const previousMinor = `${major}.${minor - 1}`;
const currentMinor = `${major}.${minor}`;
// New-line start: only v2.0.0 takes the frozen old-line 1.30.0 takeover source;
// later 2.x releases use the normal same-major window (current-minor patches only).
const newLineTakeover = target === "2.0.0" ? ["1.30.0"] : null;
// Fixed published history includes the untagged releases. Neither the
// catalog nor the production policy defines the test denominator.
const previousMinorPatchCounts = { "1.17": 15, "1.18": 29, "1.19": 11, "1.20": 5, "1.21": 5 };
// 1.23.1 is the only distributed 1.23 release; 1.24.0-1.24.4, 1.25.0, 1.26.0, 1.27.0, 1.27.1 and 1.28.0 were distributed.
const previousMinorVersions = {
  "1.23": ["1.23.1"],
  "1.24": ["1.24.0", "1.24.1", "1.24.2", "1.24.3", "1.24.4"],
  "1.25": ["1.25.0"],
  "1.26": ["1.26.0"],
  "1.27": ["1.27.0", "1.27.1"],
  "1.28": ["1.28.0"],
};
const expectedVersions = newLineTakeover
  ? [...newLineTakeover, ...Array.from({ length: patch }, (_, index) => `${currentMinor}.${index}`)]
  : [
    ...(previousMinorVersions[previousMinor]
      ?? Array.from({ length: previousMinorPatchCounts[previousMinor] ?? (minor === 0 ? 0 : NaN) }, (_, index) => `${previousMinor}.${index}`)),
    ...Array.from({ length: patch }, (_, index) => `${currentMinor}.${index}`),
  ];
const expectedVariants = expectedVersions.flatMap(version => (
  version.startsWith("1.17.") ? ["legacy", "migrated"] : ["fresh"]
).map(variant => ({ version, variant })));

function run(script, args, { env = process.env } = {}) {
  const child = spawnSync(process.execPath, [join(ROOT, "scripts", script), ...args],
    { env, encoding: "utf8", timeout: 120_000 });
  return child;
}

test("repository containment checks use platform-native separators", () => {
  assert.equal(isPathWithin("C:\\repo", "C:\\repo\\cache", win32), true);
  assert.equal(isPathWithin("C:\\repo", "C:\\repo", win32), true);
  assert.equal(isPathWithin("C:\\repo", "C:\\repo-other", win32), false);
  assert.equal(isPathWithin("C:\\repo", "D:\\repo", win32), false);
});

test("window gate enumerates the frozen denominator without production filters", async () => {
  const { enumerateExpectedSources } = await import("../scripts/verify-upgrade-window.js");
  const { loadSourceCatalog } = await import("../src/upgrade/catalog.js");
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const catalog = loadSourceCatalog();
  const policy = generateSupportedUpgradeSources();
  const expected = enumerateExpectedSources({ catalog, policy });
  assert.ok(newLineTakeover || minor === 0 || Object.hasOwn(previousMinorPatchCounts, previousMinor) || Object.hasOwn(previousMinorVersions, previousMinor),
    `missing frozen history for ${previousMinor}`);
  assert.deepEqual(catalog.releases.map(row => row.version), expectedVersions);
  assert.deepEqual(expected.map(({ version, variant }) => ({ version, variant })), expectedVariants);
  for (const row of expected) {
    assert.match(row.revision, /^[a-f0-9]{40}$/);
  }
  // Unknown profiles and malformed revisions fail closed.
  assert.throws(() => enumerateExpectedSources({ catalog: { releases: [{ version: "9.9.9",
    revision: "0".repeat(40), profile_id: "missing" }], profiles: [] }, policy }),
    error => error.code === "SOURCE_FIXTURE_MISSING");
  assert.throws(() => enumerateExpectedSources({
    catalog: { releases: [{ version: "1.17.0", revision: "short", profile_id: "x" }],
      profiles: [{ id: "x" }] }, policy }), /SOURCE_FIXTURE_MISSING/);
});

test("window gate retains both variants of a frozen legacy release", async () => {
  const { enumerateExpectedSources } = await import("../scripts/verify-upgrade-window.js");
  const legacyProfile = "epoch-1-fixture";
  const v2Profile = "epoch-2-fixture";
  const legacyRevision = "a".repeat(40);
  const v2Revision = "b".repeat(40);
  const catalog = {
    profiles: [{ id: legacyProfile }, { id: v2Profile }],
    releases: [
      { version: "1.17.0", revision: legacyRevision, profile_id: legacyProfile,
        migrated_profile_id: v2Profile, migrated_fixture_revision: v2Revision },
      { version: "1.18.0", revision: v2Revision, profile_id: v2Profile },
    ],
  };
  assert.deepEqual(enumerateExpectedSources({ catalog, policy: { target_version: "1.18.1" } }), [
    { version: "1.17.0", revision: legacyRevision, variant: "legacy", profile_id: legacyProfile },
    { version: "1.17.0", revision: legacyRevision, variant: "migrated", profile_id: v2Profile,
      converter_revision: v2Revision },
    { version: "1.18.0", revision: v2Revision, variant: "fresh", profile_id: v2Profile },
  ]);
});

test("window gate output is repository-external and byte-identical to the generated policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-window-gate-"));
  try {
    const ok = run("verify-upgrade-window.js", ["--output", dir]);
    assert.equal(ok.status, 0, ok.stderr);
    const report = JSON.parse(readFileSync(join(dir, "expected-sources.json"), "utf8"));
    assert.equal(report.ok, true);
    assert.deepEqual(report.expected_sources.map(({ version, variant }) => ({ version, variant })), expectedVariants);
    const policy = JSON.parse(readFileSync(join(ROOT, "src/db/migrations/supported-upgrade-sources.json"), "utf8"));
    assert.equal(report.policy_hash, policy.policy_hash);
    assert.equal(report.migration_bundle_hash, policy.migration_bundle_hash);
    // Refuses to write inside the repository.
    const bad = run("verify-upgrade-window.js", ["--output", join(ROOT, "test")]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /repository-external/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("matrix refuses a tampered result record instead of hiding a failure", async () => {
  const { enumerateExpectedSources } = await import("../scripts/verify-upgrade-window.js");
  const { checkMatrixCoverage } = await import("../scripts/verify-upgrade-matrix.js");
  const { loadSourceCatalog } = await import("../src/upgrade/catalog.js");
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const expected = enumerateExpectedSources({ catalog: loadSourceCatalog(), policy: generateSupportedUpgradeSources() });
  // Deleting one result record or hiding a failure must fail the gate: the
  // completed set must equal the expected denominator exactly.
  const passing = expected.map(row => ({ ...row, ok: true }));
  assert.equal(checkMatrixCoverage({ expected, results: passing }).ok, true);
  const deleted = passing.slice(1);
  const deletedCoverage = checkMatrixCoverage({ expected, results: deleted });
  assert.equal(deletedCoverage.ok, false);
  assert.equal(deletedCoverage.missing.length, 1);
  assert.equal(deletedCoverage.missing[0].version, expected[0].version);
  assert.equal(deletedCoverage.missing[0].variant, expected[0].variant);
  const hidden = passing.map(row => ({ ...row }));
  hidden[0].ok = false;
  const hiddenCoverage = checkMatrixCoverage({ expected, results: hidden });
  assert.equal(hiddenCoverage.ok, false);
  assert.equal(hiddenCoverage.failed.length, 1);
  assert.equal(checkMatrixCoverage({ expected, results: [...passing, passing[0]] }).ok, false);
  assert.equal(checkMatrixCoverage({ expected, results: [...passing, { version: "1.16.0", variant: "legacy", ok: true }] }).ok, false);
});

test("matrix coverage distinguishes labeled scenarios for the same source", async () => {
  const { checkMatrixCoverage } = await import("../scripts/verify-upgrade-matrix.js");
  const expected = [
    { version: "1.18.8", variant: "fresh", label: "latest-v2" },
    { version: "1.18.8", variant: "fresh", label: "same-identity-reinstall" },
  ];
  const results = expected.map(row => ({ ...row, ok: true }));
  assert.equal(checkMatrixCoverage({ expected, results }).ok, true);
  assert.equal(checkMatrixCoverage({ expected, results: [results[0], results[0]] }).ok, false);
  assert.equal(checkMatrixCoverage({ expected, results: [results[0], { ...results[1], ok: false }] }).ok, false);
});

test("native smoke preserves the earliest legacy and latest V2 routes", async () => {
  const { nativeSmokeCases } = await import("../scripts/verify-upgrade-matrix.js");
  const cases = nativeSmokeCases([
    { version: "1.17.2", variant: "legacy" },
    { version: "1.18.8", variant: "fresh" },
    { version: "1.18.2", variant: "fresh" },
    { version: "1.17.0", variant: "legacy" },
  ]);
  assert.deepEqual(cases, [
    { version: "1.17.0", variant: "legacy", label: "earliest-v1" },
    { version: "1.18.8", variant: "fresh", label: "latest-v2" },
    { version: "1.18.8", variant: "fresh", label: "same-identity-reinstall" },
    { version: "1.17.0", variant: "legacy", label: "post-switch-service-failure", failService: true },
  ]);
  assert.throws(() => nativeSmokeCases([]), /SOURCE_FIXTURE_MISSING/);
  assert.throws(() => nativeSmokeCases([{ version: "1.17.0", variant: "legacy" }]), /SOURCE_FIXTURE_MISSING/);
});

test("native smoke accepts a migrated fixture as the latest V2 source", async () => {
  const { nativeSmokeCases } = await import("../scripts/verify-upgrade-matrix.js");
  const cases = nativeSmokeCases([
    { version: "1.17.0", variant: "legacy" },
    { version: "1.17.14", variant: "migrated" },
  ]);
  assert.deepEqual(cases[1], { version: "1.17.14", variant: "migrated", label: "latest-v2" });
});

test("native smoke exercises both source boundaries and recovery in a V2-only window", async () => {
  const { nativeSmokeCases } = await import("../scripts/verify-upgrade-matrix.js");
  const cases = nativeSmokeCases([
    { version: "1.18.8", variant: "fresh" },
    { version: "1.18.28", variant: "fresh" },
    { version: "1.18.0", variant: "fresh" },
  ]);
  assert.deepEqual(cases, [
    { version: "1.18.0", variant: "fresh", label: "earliest-v2" },
    { version: "1.18.28", variant: "fresh", label: "latest-v2" },
    { version: "1.18.28", variant: "fresh", label: "same-identity-reinstall" },
    { version: "1.18.0", variant: "fresh", label: "post-switch-service-failure", failService: true },
  ]);
});

test("matrix sources-cache must be repository-external when given", async () => {
  const inside = run("verify-upgrade-matrix.js",
    ["--artifact", "x.tgz", "--manifest", "y.json", "--mode", "sources",
     "--output", join(tmpdir(), "zymail-matrix-out-probe"), "--sources-cache", join(ROOT, "cache-probe")]);
  assert.notEqual(inside.status, 0);
  assert.match(inside.stderr, /repository-external/);
});

test("matrix npm cache seed must be repository-external when given", async () => {
  const inside = run("verify-upgrade-matrix.js",
    ["--artifact", "x.tgz", "--manifest", "y.json", "--mode", "sources",
     "--output", join(tmpdir(), "zymail-matrix-out-probe"), "--npm-cache-seed", join(ROOT, "cache-probe")]);
  assert.notEqual(inside.status, 0);
  assert.match(inside.stderr, /repository-external/);
});

test("matrix requires artifact, manifest and external output; unknown modes fail", async () => {
  const missing = run("verify-upgrade-matrix.js", ["--mode", "sources"]);
  assert.notEqual(missing.status, 0);
  const badMode = run("verify-upgrade-matrix.js",
    ["--artifact", "x.tgz", "--manifest", "y.json", "--mode", "capacity", "--output", tmpdir()]);
  assert.notEqual(badMode.status, 0);
  const inside = run("verify-upgrade-matrix.js",
    ["--artifact", "x.tgz", "--manifest", "y.json", "--mode", "sources", "--output", join(ROOT, "dist-probe")]);
  assert.notEqual(inside.status, 0);
  assert.match(inside.stderr, /repository-external/);
  const workers = run("verify-upgrade-matrix.js",
    ["--artifact", "x.tgz", "--manifest", "y.json", "--output", tmpdir(), "--workers", "0"]);
  assert.notEqual(workers.status, 0);
  assert.match(workers.stderr, /workers must be an integer 1\.\.8/);
});

test("matrix refuses a user bundle that does not embed the named npm artifact", async () => {
  // Tampering the transport (renaming the embedded archive out of the user
  // bundle) must fail closed with a named code before any install runs.
  const dir = mkdtempSync(join(tmpdir(), "zymail-matrix-bundle-tamper-"));
  try {
    const bundle = join(dir, "user.tar.gz");
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ build: { build_id: "x", source_revision: "y" } }));
    const pack = spawnSync("tar", ["-czf", bundle, "-C", dir, "manifest.json"],
      { encoding: "utf8" });
    assert.equal(pack.status, 0);
    const child = run("verify-upgrade-matrix.js",
      ["--artifact", "zymail-9.9.9.tgz", "--manifest", manifest,
       "--mode", "sources", "--output", join(dir, "out"), "--user-bundle", bundle]);
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /SOURCE_FIXTURE_MISSING/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("matrix refuses to run its probe or unpack steps on the real HOME", async () => {
  // The probe and unpack helpers must take an explicit environment: the
  // matrix test must fail if a default parameter silently reintroduces
  // process.env (and the real HOME/npm config) into the install path.
  const source = readFileSync(join(ROOT, "scripts", "verify-upgrade-matrix.js"), "utf8");
  assert.match(source, /unpack requires an explicit isolated environment/);
  assert.ok(!source.includes("env = process.env"),
    "no unpack/install default may fall back to the parent environment");
});

test("matrix rejects unknown 1.16 sources", async () => {
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const policy = generateSupportedUpgradeSources();
  // No fixture exists for 1.16: the source helper must refuse it by name.
  const { withUpgradeSource } = await import("./helpers/upgrade-source-fixtures.js");
  await assert.rejects(() => withUpgradeSource({ version: "1.16.0", variant: "legacy" }, async () => {}),
    error => error.code === "SOURCE_FIXTURE_MISSING");
  assert.equal(policy.target_version, target);
});