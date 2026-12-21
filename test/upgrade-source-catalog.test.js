import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { loadSourceCatalog, validateSourceCatalog } from "../src/upgrade/catalog.js";
import { compareVersions } from "../src/upgrade/policy.js";
import { historicalUpgradeRelease, historicalUpgradeReleaseAvailable, historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withUpgradeSource } from "./helpers/upgrade-source-fixtures.js";

const currentCatalog = loadSourceCatalog();
const currentTarget = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const historicalSkip = historicalUpgradeSkipReason();
const historical = historicalUpgradeReleaseAvailable() ? historicalUpgradeRelease() : null;

// Q1: the new line starts at 2.0.0 with the frozen old-line 1.30.0 as its only takeover source.
const LINE_START_TAKEOVER = { "2.0.0": ["1.30.0"] };

function inWindow(version, target) {
  if ((LINE_START_TAKEOVER[target] ?? []).includes(version)) return true;
  const [major, minor] = target.split(".").map(Number);
  const [sourceMajor, sourceMinor] = version.split(".").map(Number);
  return sourceMajor === major && [minor - 1, minor].includes(sourceMinor) && compareVersions(version, target) < 0;
}

function assertCatalogShape(candidate, target) {
  for (const release of candidate.releases) {
    assert.ok(inWindow(release.version, target), `out-of-window source ${release.version}`);
    assert.match(release.revision, /^[a-f0-9]{40}$/);
    assert.ok(release.evidence.length);
    assert.ok(candidate.profiles.some((profile) => profile.id === release.profile_id));
  }
}

test("the shipped catalog contains every release in the current upgrade window", () => {
  assertCatalogShape(currentCatalog, currentTarget);
  validateSourceCatalog(currentCatalog);
  for (const release of currentCatalog.releases) {
    if (!/^[a-f0-9]{40}$/.test(release.revision)) continue;
    const available = (() => {
      try { execFileSync("git", ["cat-file", "-e", `${release.revision}^{commit}`], { stdio: "ignore" }); return true; }
      catch { return false; }
    })();
    if (!available) continue;
    const pkg = JSON.parse(execFileSync("git", ["show", `${release.revision}:package.json`], { encoding: "utf8" }));
    assert.equal(pkg.version, release.version);
  }
});

test("catalog validation locks migrated evidence, aliases and corruption without history", () => {
  const legacyRevision = "1".repeat(40);
  const converterRevision = "2".repeat(40);
  const checksum = `sha256:${"a".repeat(64)}`;
  const alias = `sha256:${"b".repeat(64)}`;
  const synthetic = {
    schema_version: 1,
    releases: [{
      version: "1.17.0", revision: legacyRevision, tag: "v1.17.0", profile_id: "epoch-1-synthetic",
      evidence: [`git:${legacyRevision}:package.json`],
      migrated_fixture_revision: converterRevision, migrated_profile_id: "epoch-2-synthetic",
    }],
    profiles: [
      { id: "epoch-1-synthetic", epoch: 1, core_schema_hash: `sha256:${"c".repeat(64)}`,
        migrations: [{ id: "001-core-schema", checksum }], tables: ["emails"], optional_tables: [],
        fixture_recipes: ["synthetic"], checksum_aliases: { "001-core-schema": [alias] },
        checksum_alias_evidence: [`git:${legacyRevision}:src/db/migrations/definitions.js`] },
      { id: "epoch-2-synthetic", epoch: 2, core_schema_hash: `sha256:${"d".repeat(64)}`,
        migrations: [{ id: "002-v2", checksum: `sha256:${"e".repeat(64)}` }], tables: ["emails"],
        optional_tables: [], fixture_recipes: ["synthetic"], checksum_aliases: {}, checksum_alias_evidence: [] },
    ],
  };
  assert.deepEqual(validateSourceCatalog(structuredClone(synthetic)), synthetic);

  for (const field of ["migrated_fixture_revision", "migrated_profile_id"]) {
    const missing = structuredClone(synthetic);
    delete missing.releases[0][field];
    assert.throws(() => validateSourceCatalog(missing), { code: "SOURCE_FIXTURE_MISSING" });
  }
  const unknown = structuredClone(synthetic);
  unknown.releases[0].migrated_profile_id = "invented";
  assert.throws(() => validateSourceCatalog(unknown), { code: "SOURCE_FIXTURE_MISSING" });
  const moving = structuredClone(synthetic);
  moving.releases[0].migrated_fixture_revision = "HEAD";
  assert.throws(() => validateSourceCatalog(moving), { code: "SOURCE_FIXTURE_MISSING" });

  const broken = structuredClone(synthetic);
  broken.releases[0].profile_id = "invented";
  assert.throws(() => validateSourceCatalog(broken), { code: "SOURCE_FIXTURE_MISSING" });
  const duplicated = structuredClone(synthetic);
  duplicated.releases.push(duplicated.releases[0]);
  assert.throws(() => validateSourceCatalog(duplicated), { code: "UPGRADE_SOURCE_CONFLICT" });
  const badRevision = structuredClone(synthetic);
  badRevision.releases[0].revision = "HEAD";
  assert.throws(() => validateSourceCatalog(badRevision), { code: "SOURCE_FIXTURE_MISSING" });
  const badAliases = structuredClone(synthetic);
  badAliases.profiles[0].checksum_aliases = { invented: [alias] };
  assert.throws(() => validateSourceCatalog(badAliases), { code: "SOURCE_FIXTURE_MISSING" });
  const missingAliasEvidence = structuredClone(synthetic);
  missingAliasEvidence.profiles[0].checksum_alias_evidence = [];
  assert.throws(() => validateSourceCatalog(missingAliasEvidence), { code: "SOURCE_FIXTURE_MISSING" });
});

for (const release of currentCatalog.releases) {
  test(`${release.version}: shipped source builds its reviewed schema with isolated synthetic data`, async () => {
    await withUpgradeSource({ version: release.version, catalog: currentCatalog }, ({ dbPath, home, runtimeDir, profile, sourceRevision, seed }) => {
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
        assert.equal(seed.approval_chain, true);
        assert.equal(db.prepare("SELECT count(*) AS n FROM mail_delivery_attempts WHERE stage = 'unknown'").get().n, 1);
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(profile.epoch, 2);
      } finally { db.close(); }
    });
  });
}

test("missing evidence and unsupported variants fail by name", async () => {
  await assert.rejects(() => withUpgradeSource({ version: "1.17.99", catalog: currentCatalog }, () => {}), { code: "SOURCE_FIXTURE_MISSING" });
  await assert.rejects(() => withUpgradeSource({ version: currentCatalog.releases[0].version, variant: "legacy", catalog: currentCatalog }, () => {}), { code: "SOURCE_FIXTURE_MISSING" });
  const wrong = structuredClone(currentCatalog);
  wrong.profiles.find((row) => row.id === wrong.releases[0].profile_id).core_schema_hash = `sha256:${"0".repeat(64)}`;
  await assert.rejects(() => withUpgradeSource({ version: wrong.releases.at(-1).version, catalog: wrong }, () => {}),
    { code: "UPGRADE_SOURCE_CONFLICT" });
});

if (historical) {
  const { version: historicalTarget, revision: historicalRevision, catalog } = historical;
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
          assert.equal(seed.approval_chain, profile.tables.includes("mail_approval_requests"));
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
} else {
  test("frozen historical release provenance requires the full-history mirror", { skip: historicalSkip }, () => {});
}
