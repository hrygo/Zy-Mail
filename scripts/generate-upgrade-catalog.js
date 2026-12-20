#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hashSourceValue, validateSourceCatalog } from "../src/upgrade/catalog.js";
import { compareVersions } from "../src/upgrade/policy.js";
import { migrateFrozenSource, withFrozenSource } from "../test/helpers/upgrade-source-fixtures.js";

// A missing tag is not exclusion evidence. This fixed version commit exists
// in the repository's history; no claim about a published package hash is made.
const UNTAGGED = [
  { version: "1.17.4", ref: "a9e9a80", tag: null },
  // 1.18.10–1.18.12 已发布并被安装，只是没打 tag；缺 tag 不是排除证据，
  // 冻结分母要求本 minor 的每个早期补丁都在来源目录里。
  { version: "1.18.10", ref: "a1b9302a", tag: null },
  { version: "1.18.11", ref: "de180d3e", tag: null },
  { version: "1.18.12", ref: "fc00129f", tag: null },
  { version: "1.18.17", ref: "134642e3", tag: null },
  { version: "1.18.18", ref: "72f2eaa2", tag: null },
  // MegaCube 开发通道已发布该构建，纳入已发布补丁的升级窗口。
  { version: "1.18.24", ref: "822246be7265c99f7b63da1e2a6ebab73e5c5681", tag: null },
  { version: "1.18.25", ref: "ea1423ad7cf1c1e2a913669147f8661be271167e", tag: null },
  { version: "1.18.26", ref: "711b1f45233ff91769c3375cce852db37ff0704d", tag: null },
  { version: "1.18.27", ref: "ec6ccca4fa22467cc61e90551da08dfe772f1aff", tag: null },
  { version: "1.18.28", ref: "9c52b5b1cedcf2eb1b3e1f044622a60f5ad16f5a", tag: null },
  { version: "1.19.0", ref: "812c3e992a231d57bbb9395365b9bbd451136497", tag: null },
  { version: "1.19.1", ref: "09da7a4a729529d4331f0bd4a919171b70a99cdf", tag: null },
  { version: "1.19.2", ref: "62709301b1674f5fb3ce1e7adf19452b4e9f044b", tag: null },
  { version: "1.19.9", ref: "4614969a971f2c3d89d07f762d4bf06f1e981ab6", tag: null },
  { version: "1.19.10", ref: "fa93dd35ab403bce9173a8461d66cb4e50decc45", tag: null },
  { version: "1.21.4", ref: "e806ebf01c1e49c6690ae7200f9233dfb35ff2fa", tag: null },
  { version: "1.22.0", ref: "55d28994ee502add4698a4e196c33e1a4a207d90", tag: null },
];
const root = fileURLToPath(new URL("../", import.meta.url));
const catalogPath = new URL("../src/upgrade/source-catalog.json", import.meta.url);
const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const [major, minor] = pkg.version.split(".").map(Number);
// Q1: the new line starts at 2.0.0 and takes exactly one frozen old-line
// takeover source (1.30.0). Later 2.x releases use the normal same-line window.
const LINE_START_TAKEOVER = { "2.0.0": ["1.30.0"] };
function isUpgradeSource(version) {
  if ((LINE_START_TAKEOVER[pkg.version] ?? []).includes(version)) return true;
  const [sourceMajor, sourceMinor] = version.split(".").map(Number);
  return sourceMajor === major && [minor - 1, minor].includes(sourceMinor) &&
    compareVersions(version, pkg.version) < 0;
}
function readExistingUntagged() {
  if (!existsSync(catalogPath)) return [];
  try {
    const existing = JSON.parse(readFileSync(catalogPath, "utf8"));
    return Array.isArray(existing?.releases) ? existing.releases : [];
  } catch {
    return [];
  }
}
const tags = git(["tag", "-l"]).split("\n")
  .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag) && isUpgradeSource(tag.slice(1)));
const existingEntries = new Map(readExistingUntagged().map((row) => [row.version, row]));
const taggedSet = new Set(tags.map((tag) => tag.slice(1)));
const staticUntagged = UNTAGGED.filter((row) => !taggedSet.has(row.version) && isUpgradeSource(row.version));
const untaggedByVersion = new Map(staticUntagged.map((row) => [row.version, row]));
for (const row of existingEntries.values()) {
  if (row?.tag !== null || !row?.version || !row?.revision) continue;
  if (taggedSet.has(row.version) || untaggedByVersion.has(row.version) || !isUpgradeSource(row.version)) continue;
  try {
    const resolved = git(["rev-parse", `${row.revision}^{commit}`]);
    untaggedByVersion.set(row.version, { version: row.version, ref: resolved, tag: null });
  } catch {}
}
const sources = [
  ...tags.map((tag) => ({ version: tag.slice(1), ref: tag, tag })),
  ...untaggedByVersion.values(),
].sort((a, b) => a.version.localeCompare(b.version, "en", { numeric: true }));
const profiles = new Map();
const releases = [];
function recordProfile(profile, recipe, knownAliases = {}, revision = null) {
  const migrations = profile.migrations.map(({ id, checksum }) => ({ id, checksum }));
  const fingerprint = hashSourceValue({ epoch: profile.epoch, hash: profile.core_schema_hash, migrations });
  const id = `epoch-${profile.epoch}-${fingerprint.slice(7, 23)}`;
  const recipes = new Set([...(profiles.get(id)?.fixture_recipes ?? []), recipe]);
  const checksumAliases = { ...(profiles.get(id)?.checksum_aliases ?? {}) };
  for (const row of migrations) {
    if (knownAliases[row.id]?.length) {
      checksumAliases[row.id] = [...new Set([...(checksumAliases[row.id] ?? []), ...knownAliases[row.id]])].sort();
    }
  }
  const aliasEvidence = new Set(profiles.get(id)?.checksum_alias_evidence ?? []);
  if (revision && Object.keys(checksumAliases).length) {
    aliasEvidence.add(`git:${revision}:src/db/migrations/definitions.js`);
  }
  profiles.set(id, { id, epoch: profile.epoch, core_schema_hash: profile.core_schema_hash,
    migrations, tables: profile.tables, optional_tables: ["emails_fts*", "knowledge_fts*", "evidence_fts*", "oab_contacts"],
    fixture_recipes: [...recipes].sort(), checksum_aliases: checksumAliases,
    checksum_alias_evidence: [...aliasEvidence].sort() });
  return id;
}
for (const source of sources) {
  const revision = git(["rev-parse", `${source.ref}^{commit}`]);
  await withFrozenSource({ ...source, revision }, (context) => {
    const { profile } = context;
    const id = recordProfile(profile, "frozen-source-small-v1", context.knownChecksumAliases, revision);
    const converterRevision = profile.epoch === 1 ? git(["rev-parse", "v1.18.1^{commit}"]) : null;
    const migrated = converterRevision ? migrateFrozenSource(context, converterRevision) : null;
    const migratedId = migrated ? recordProfile(migrated.profile, "frozen-converter-small-v1") : null;
    const existing = existingEntries.get(source.version);
    const defaultEvidence = source.tag ? `tag:${source.tag}` : `git:${revision}:CHANGELOG.md`;
    const preservedEvidence = existing?.revision === revision && Array.isArray(existing.evidence)
      ? existing.evidence.filter((item) => item !== `git:${revision}:package.json`)
      : [defaultEvidence];
    const evidence = [`git:${revision}:package.json`, ...(preservedEvidence.length ? preservedEvidence : [defaultEvidence])];
    releases.push({ version: source.version, revision, tag: source.tag, profile_id: id,
      evidence: [...new Set(evidence)],
      migrated_fixture_revision: converterRevision, migrated_profile_id: migratedId });
    console.log(`${source.version}: epoch ${profile.epoch}, ${profile.tables.length} core tables`);
  });
}
const catalog = validateSourceCatalog({ schema_version: 1, releases, profiles: [...profiles.values()] });
writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
