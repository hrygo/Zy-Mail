import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { compareVersions, evaluateUpgradeSource, makeUpgradePolicy, parseStableVersion } from "../src/upgrade/policy.js";
import { generateSupportedUpgradeSources, SUPPORTED_UPGRADE_SOURCES, supportedUpgradeSummary } from "../src/db/migrations/supported-upgrade-sources.js";
import { targetSchemaIdentity } from "../src/upgrade/v2.js";

const cases = [
  ["1.17.0", "1.18.2", true], ["1.17.14", "1.18.2", true],
  ["1.18.1", "1.18.2", true], ["1.16.99", "1.18.2", true],
  ["1.17.14", "1.19.0", true], ["1.18.0", "1.19.0", true],
  ["1.19.2", "1.19.3", true], ["1.19.3", "1.19.2", false, "UPGRADE_TARGET_OLDER"],
  ["1.17.9", "1.17.10", true], ["1.18.2", "1.18.2", true],
  ["2.17.0", "1.18.2", false, "UPGRADE_TARGET_OLDER"],
  ["0.18.1", "1.18.2", true],
];
for (const [sourceVersion, targetVersion, ok, code] of cases) {
  test(`${sourceVersion} → ${targetVersion}: version distance is not a compatibility gate`, () => {
    const result = evaluateUpgradeSource({ sourceVersion, targetVersion, sourceEpoch: 2, targetEpoch: 2 });
    assert.equal(result.ok, ok);
    if (code) assert.equal(result.code, code);
  });
}

test("only safe stable numeric versions enter the formal window", () => {
  assert.deepEqual(parseStableVersion("1.17.10"), [1, 17, 10]);
  for (const value of ["v1.18.2", "1.18.2-rc.1", "01.18.2", "1.18", "1.18.2+build", "9007199254740992.1.0", null]) {
    assert.throws(() => parseStableVersion(value), { code: "UPGRADE_SOURCE_UNSUPPORTED" }, String(value));
  }
});

test("future schema is refused before the application window", () => {
  assert.deepEqual(evaluateUpgradeSource({
    sourceVersion: "1.16.0", targetVersion: "1.18.2", sourceEpoch: 3, targetEpoch: 2,
  }), { ok: false, route: null, code: "UPGRADE_SCHEMA_NEWER" });
});

test("updating a wrapper never makes an old database a reinstall", () => {
  assert.equal(evaluateUpgradeSource({
    sourceVersion: "1.18.2", targetVersion: "1.18.2", sourceEpoch: 1, targetEpoch: 2,
  }).route, "legacy-to-v2");
  const sourceBuild = { build_id: "same", package_sha256: "same", source_revision: "same" };
  assert.equal(evaluateUpgradeSource({
    sourceVersion: "1.18.2", targetVersion: "1.18.2", sourceEpoch: 2, targetEpoch: 2,
    sourceBuild, targetBuild: sourceBuild, schemaCurrent: true,
  }).route, "reinstall");
  assert.equal(evaluateUpgradeSource({
    sourceVersion: "1.18.2", targetVersion: "1.18.2", sourceEpoch: 2, targetEpoch: 2,
    sourceBuild, targetBuild: { ...sourceBuild, package_sha256: "different" }, schemaCurrent: true,
  }).code, "UPGRADE_BUILD_CONFLICT");
});

test("policy identity covers the target, catalog and converter identity", () => {
  const catalog = loadSourceCatalog();
  const currentVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const [major] = currentVersion.split(".").map(Number);
  const args = { targetVersion: currentVersion, catalog, targetSchema: targetSchemaIdentity(),
    migrationBundleHash: `sha256:${"1".repeat(64)}` };
  const policy = makeUpgradePolicy(args);
  assert.equal(policy.schema_version, 2);
  assert.equal(policy.minimum_source_version, "0.0.0");
  assert.equal(policy.allow_downgrade, false);
  assert.equal(policy.catalog_hash, hashSourceValue(catalog));
  const { policy_hash, ...body } = policy;
  assert.equal(policy_hash, hashSourceValue(body));
  assert.notEqual(makeUpgradePolicy({ ...args, migrationBundleHash: `sha256:${"2".repeat(64)}` }).policy_hash, policy_hash);
  assert.equal(makeUpgradePolicy({ ...args, targetVersion: `${major + 1}.0.0` }).minimum_source_version, "0.0.0");
});

test("the shipped boundary is generated executable policy; old artifacts keep their own import contract", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(SUPPORTED_UPGRADE_SOURCES.contract, "executable");
  assert.equal(SUPPORTED_UPGRADE_SOURCES.target_version, pkg.version);
  const minimum = "0.0.0";
  assert.equal(SUPPORTED_UPGRADE_SOURCES.minimum_source_version, minimum);
  assert.deepEqual(SUPPORTED_UPGRADE_SOURCES.direct_upgrades.map(({ version }) => version),
    loadSourceCatalog().releases.map(({ version }) => version));
  for (const { version } of SUPPORTED_UPGRADE_SOURCES.direct_upgrades) {
    assert.ok(compareVersions(version, pkg.version) < 0, `source must precede ${pkg.version}`);
  }
  assert.ok(SUPPORTED_UPGRADE_SOURCES.supported_artifacts.length);
  const summary = supportedUpgradeSummary();
  assert.equal(summary.target_version, pkg.version);
  assert.equal(summary.minimum_application_version, minimum);
  // The shipped identity names the head of the epoch-2 chain, not the epoch
  // label: an increment that lands inside the epoch moves it, and every
  // released artifact's recorded identity is compared against this head.
  assert.equal(summary.current_schema, targetSchemaIdentity().migration_head);
});

test("the generated executable policy hashes its complete body, including the independent source list", () => {
  for (const policy of [generateSupportedUpgradeSources(), SUPPORTED_UPGRADE_SOURCES]) {
    const { policy_hash, ...body } = policy;
    assert.equal(policy_hash, hashSourceValue(body));
    assert.notEqual(policy_hash, hashSourceValue({ ...body, direct_upgrades: [] }));
  }
});
