import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { loadSourceCatalog, validateSourceCatalog } from "../src/upgrade/catalog.js";
import { compareVersions } from "../src/upgrade/policy.js";
import { historicalUpgradeRelease } from "./helpers/historical-upgrade-release.js";
import { withFrozenSource, withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const { version: historicalTarget, revision: historicalRevision, catalog } = historicalUpgradeRelease();
const currentCatalog = loadSourceCatalog();
const currentTarget = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function inWindow(version, target) {
  const [major, minor] = target.split(".").map(Number);
  const [sourceMajor, sourceMinor] = version.split(".").map(Number);
  return sourceMajor === major && [minor - 1, minor].includes(sourceMinor) && compareVersions(version, target) < 0;
}

function assertHistoricalSources(candidate, target) {
  const tags = execFileSync("git", ["tag", "-l"], { encoding: "utf8" }).trim().split("\n")
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag) && inWindow(tag.slice(1), target));
  for (const tag of tags) {
    const release = candidate.releases.find((row) => row.version === tag.slice(1));
    assert.ok(release, `missing released source ${tag}`);
    assert.equal(release.revision, execFileSync("git", ["rev-parse", `${tag}^{commit}`], { encoding: "utf8" }).trim());
  }
  for (const release of candidate.releases) {
    const pkg = JSON.parse(execFileSync("git", ["show", `${release.revision}:package.json`], { encoding: "utf8" }));
    assert.equal(pkg.version, release.version);
    assert.ok(release.evidence.length);
    assert.ok(candidate.profiles.some((profile) => profile.id === release.profile_id));
  }
}

test("historical sources are independently accounted for, including the untagged 1.17.4", () => {
  assertHistoricalSources(catalog, historicalTarget);
  const untagged = catalog.releases.find((row) => row.version === "1.17.4");
  assert.ok(untagged, "version history must not disappear because a tag is missing");
  assert.equal(untagged.tag, null);
});

test("the shipped catalog contains every known release in the current window", () => {
  assertHistoricalSources(currentCatalog, currentTarget);
  for (const release of currentCatalog.releases) {
    assert.ok(inWindow(release.version, currentTarget), `out-of-window source ${release.version}`);
  }
  const known = [...catalog.releases, { version: historicalTarget, revision: historicalRevision }];
  for (const release of known.filter(({ version }) => inWindow(version, currentTarget))) {
    const current = currentCatalog.releases.find(({ version }) => version === release.version);
    assert.ok(current, `missing released source ${release.version}`);
    assert.equal(current.revision, release.revision);
  }
});

test("a released source cannot vanish from the independent denominator", () => {
  const omitted = structuredClone(catalog);
  omitted.releases = omitted.releases.filter((row) => row.version !== "1.17.0");
  assert.throws(() => assertHistoricalSources(omitted, historicalTarget), /missing released source v1.17.0/);
});

test("catalog locks both the migrated schema and its historical converter", () => {
  for (const field of ["migrated_fixture_revision", "migrated_profile_id"]) {
    const missing = structuredClone(catalog);
    delete missing.releases.find((row) => row.version === "1.17.0")[field];
    assert.throws(() => validateSourceCatalog(missing), { code: "SOURCE_FIXTURE_MISSING" });
  }
  const unknown = structuredClone(catalog);
  unknown.releases.find((row) => row.version === "1.17.0").migrated_profile_id = "invented";
  assert.throws(() => validateSourceCatalog(unknown), { code: "SOURCE_FIXTURE_MISSING" });
  const moving = structuredClone(catalog);
  moving.releases.find((row) => row.version === "1.17.0").migrated_fixture_revision = "HEAD";
  assert.throws(() => validateSourceCatalog(moving), { code: "SOURCE_FIXTURE_MISSING" });
});

test("catalog corruption cannot silently lose a source or invent a schema", () => {
  const broken = structuredClone(catalog);
  broken.releases[0].profile_id = "invented";
  assert.throws(() => validateSourceCatalog(broken), { code: "SOURCE_FIXTURE_MISSING" });
  const duplicated = structuredClone(catalog);
  duplicated.releases.push(duplicated.releases[0]);
  assert.throws(() => validateSourceCatalog(duplicated), { code: "UPGRADE_SOURCE_CONFLICT" });
  const badRevision = structuredClone(catalog);
  badRevision.releases[0].revision = "HEAD";
  assert.throws(() => validateSourceCatalog(badRevision), { code: "SOURCE_FIXTURE_MISSING" });
  const badAliases = structuredClone(catalog);
  badAliases.profiles[0].checksum_aliases = { invented: [`sha256:${"0".repeat(64)}`] };
  assert.throws(() => validateSourceCatalog(badAliases), { code: "SOURCE_FIXTURE_MISSING" });
  const missingAliasEvidence = structuredClone(catalog);
  const aliased = missingAliasEvidence.profiles.find((row) => Object.keys(row.checksum_aliases ?? {}).length);
  assert.ok(aliased, "fixed historical definitions expose their published compatibility aliases");
  aliased.checksum_alias_evidence = [];
  assert.throws(() => validateSourceCatalog(missingAliasEvidence), { code: "SOURCE_FIXTURE_MISSING" });
});

const sourceFixtures = new Map();
for (const sourceCatalog of [catalog, currentCatalog]) {
  for (const release of sourceCatalog.releases) sourceFixtures.set(release.version, { release, sourceCatalog });
}

for (const { release, sourceCatalog } of sourceFixtures.values()) {
  test(`${release.version}: frozen source builds its actual small schema with isolated data`, async () => {
    await withUpgradeSource({ version: release.version, catalog: sourceCatalog }, ({ dbPath, home, runtimeDir, profile, sourceRevision, seed }) => {
      assert.equal(sourceRevision, release.revision);
      assert.ok(dbPath.startsWith(`${home}/`));
      assert.ok(existsSync(`${runtimeDir}/package.json`));
      assert.equal(JSON.parse(readFileSync(`${runtimeDir}/package.json`, "utf8")).version, release.version);
      const db = createDatabase(dbPath, { readonly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM emails").get().n, 8);
        assert.equal(db.prepare("SELECT count(*) AS n FROM action_items").get().n, 2);
        assert.equal(db.prepare("SELECT count(*) AS n FROM attachments").get().n, 2);
        assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_entries").get().n, 3);
        assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_entries WHERE sensitivity = 'restricted'").get().n, 1);
        assert.equal(db.prepare("SELECT count(*) AS n FROM mail_drafts").get().n, 1);
        if (seed.approval_chain) {
          assert.equal(db.prepare("SELECT count(*) AS n FROM mail_delivery_attempts WHERE stage = 'unknown'").get().n, 1);
        } else {
          assert.equal(profile.epoch, 1);
          assert.ok(!profile.tables.includes("mail_approval_requests"), "only a historically absent table is inapplicable");
        }
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(profile.epoch, release.version.startsWith("1.17.") ? 1 : 2);
      } finally { db.close(); }
    });
  });
}

for (const { version } of catalog.releases.filter((row) => row.version.startsWith("1.17."))) {
  test(`${version}: migrated variant comes from the frozen historical converter`, async () => {
    await withUpgradeSource({ version, variant: "migrated", catalog }, ({ dbPath, profile, converterRevision }) => {
      assert.equal(converterRevision, catalog.releases.find((row) => row.version === version).migrated_fixture_revision);
      assert.equal(profile.epoch, 2);
      assert.equal(profile.core_schema_hash, catalog.profiles.find((row) =>
        row.id === catalog.releases.find((row) => row.version === version).migrated_profile_id).core_schema_hash);
      const db = createDatabase(dbPath, { readonly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_entries").get().n, 3);
        assert.equal(db.prepare("SELECT count(*) AS n FROM emails").get().n, 8);
        assert.equal(db.prepare("SELECT count(*) AS n FROM action_items").get().n, 2);
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      } finally { db.close(); }
    });
  });
}

test("missing evidence and unsupported variants fail by name", async () => {
  await assert.rejects(() => withUpgradeSource({ version: "1.17.99", catalog }, () => {}), { code: "SOURCE_FIXTURE_MISSING" });
  await assert.rejects(() => withUpgradeSource({ version: "1.18.1", variant: "legacy", catalog }, () => {}), { code: "SOURCE_FIXTURE_MISSING" });
  await assert.rejects(() => withFrozenSource({
    ...catalog.releases[0], version: "1.17.99",
  }, () => {}), { code: "UPGRADE_SOURCE_CONFLICT" });
  const wrong = structuredClone(catalog);
  wrong.profiles.find((row) => row.id === wrong.releases[0].profile_id).core_schema_hash = `sha256:${"0".repeat(64)}`;
  await assert.rejects(() => withUpgradeSource({ version: wrong.releases[0].version, catalog: wrong }, () => {}),
    { code: "UPGRADE_SOURCE_CONFLICT" });
});
