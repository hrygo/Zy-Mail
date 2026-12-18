#!/usr/bin/env node
/**
 * Static gate for the release upgrade window (U08).
 *
 * Independently enumerates the frozen source denominator (catalog releases,
 * stable tags, shipped evidence), compares it with the generated executable
 * policy and the packaged build identity, and emits expected_sources for the
 * matrix runner. Never uses a production filter to generate expectations.
 * Read-only: writes nothing inside the repository except the requested output.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (code, message, details = {}) => {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.details = details;
  throw error;
};

function parseArgs(argv) {
  const args = { manifest: null, output: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest") args.manifest = argv[++i];
    else if (arg === "--output") args.output = argv[++i];
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else fail("UPGRADE_SOURCE_CONFLICT", `unknown argument ${arg}`);
  }
  return args;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail("UPGRADE_SOURCE_CONFLICT", `cannot read ${path}`, { cause: String(error?.message ?? error) });
  }
  return null;
}

function stableHash(value) {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

export function enumerateExpectedSources({ catalog, policy } = {}) {
  if (!catalog || !Array.isArray(catalog.releases) || !Array.isArray(catalog.profiles)) {
    fail("SOURCE_FIXTURE_MISSING", "source catalog has no releases/profiles");
  }
  const profileIds = new Set(catalog.profiles.map(row => row.id));
  const expected = [];
  for (const release of catalog.releases) {
    if (!release.version || !release.revision || !release.profile_id) {
      fail("SOURCE_FIXTURE_MISSING", "catalog release is missing version/revision/profile", { release });
    }
    if (!profileIds.has(release.profile_id)) {
      fail("SOURCE_FIXTURE_MISSING", "catalog release names an unknown profile", { release });
    }
    if (!/^[a-f0-9]{40}$/.test(release.revision)) {
      fail("SOURCE_FIXTURE_MISSING", "catalog release revision is not a full commit hash", { release });
    }
    // Each 1.17.x release has a legacy variant; releases with a frozen
    // migrated fixture revision additionally have a migrated variant.
    expected.push({ version: release.version, revision: release.revision,
      variant: release.profile_id.startsWith("epoch-1-") ? "legacy" : "fresh",
      profile_id: release.profile_id });
    if (release.migrated_fixture_revision) {
      if (!/^[a-f0-9]{40}$/.test(release.migrated_fixture_revision)) {
        fail("SOURCE_FIXTURE_MISSING", "migrated fixture revision is not a full commit hash", { release });
      }
      expected.push({ version: release.version, revision: release.revision,
        variant: "migrated", profile_id: release.migrated_profile_id,
        converter_revision: release.migrated_fixture_revision });
    }
  }
  // Deterministic order: version tuple, then variant.
  const tuple = version => String(version).split(".").map(Number);
  expected.sort((a, b) => {
    const [a1, a2, a3] = tuple(a.version);
    const [b1, b2, b3] = tuple(b.version);
    return a1 - b1 || a2 - b2 || a3 - b3 || (a.variant < b.variant ? -1 : a.variant > b.variant ? 1 : 0);
  });
  // The target version itself is not a defect when absent from the source
  // denominator; every earlier published same-minor release must be present.
  const seen = new Map(expected.map(row => [row.version, row]));
  if (policy) {
    const [major, minor] = tuple(policy.target_version);
    for (const release of catalog.releases) {
      const [rMajor, rMinor] = tuple(release.version);
      if (rMajor === major && rMinor === minor && release.version !== policy.target_version && !seen.has(release.version)) {
        fail("SOURCE_FIXTURE_MISSING", "published same-minor release missing from denominator", { release });
      }
    }
  }
  return expected;
}

export function checkWindowGate({ catalog, policy, manifest = null } = {}) {
  return { catalog, policy, manifest };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/verify-upgrade-window.js [--manifest <release-manifest.json>] [--output <dir>] [--json]");
    process.exit(0);
  }
  const { loadSourceCatalog, validateSourceCatalog, hashSourceValue } =
    await import("../src/upgrade/catalog.js");
  const { generateSupportedUpgradeSources } =
    await import("../src/db/migrations/supported-upgrade-sources.js");
  const catalog = loadSourceCatalog();
  validateSourceCatalog(catalog);
  const policy = generateSupportedUpgradeSources();
  const committed = JSON.parse(readFileSync(join(ROOT, "src/db/migrations/supported-upgrade-sources.json"), "utf8"));
  const { policy_hash: _ph, ...committedBody } = committed;
  if (stableHash(committedBody) !== committed.policy_hash) {
    fail("UPGRADE_BUILD_CONFLICT", "committed policy hash does not match its body");
  }
  const { policy_hash: _gh, ...generatedBody } = policy;
  if (JSON.stringify(committedBody) !== JSON.stringify(generatedBody)) {
    fail("UPGRADE_BUILD_CONFLICT", "committed policy bytes differ from generated policy");
  }
  const expected_sources = enumerateExpectedSources({ catalog, policy });
  const manifest = args.manifest ? readJson(resolve(args.manifest)) : null;
  if (manifest) {
    const { parseBuildSummary } = await import("../src/release/build-info.js");
    const summary = parseBuildSummary(manifest.build, { version: manifest.cli_version });
    if (summary.upgrade.policy_hash !== policy.policy_hash) {
      fail("UPGRADE_BUILD_CONFLICT", "manifest policy hash does not match generated policy");
    }
    if (summary.upgrade.migration_bundle_hash !== policy.migration_bundle_hash) {
      fail("UPGRADE_BUILD_CONFLICT", "manifest migration bundle hash does not match generated policy");
    }
  }
  const report = { ok: true, code: "OK", target_version: policy.target_version,
    policy_hash: policy.policy_hash, migration_bundle_hash: policy.migration_bundle_hash,
    catalog_hash: policy.catalog_hash, source_count: catalog.releases.length,
    expected_count: expected_sources.length, expected_sources };
  if (args.output) {
    const dir = resolve(args.output);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // Repository-external by contract; refuse to write inside the repo.
    if (dir === ROOT || dir.startsWith(`${ROOT}/`)) {
      fail("UPGRADE_SOURCE_CONFLICT", "matrix output must be repository-external");
    }
    writeFileSync(join(dir, "expected-sources.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args.json || !args.output) console.log(JSON.stringify(report, null, 2));
  else console.log(`upgrade window static gate OK: ${expected_sources.length} expected variants`);
}

// This module exports enumerateExpectedSources for the matrix runner, so the
// CLI entry must not run on import: matrix argv (--artifact, ...) would be
// parsed as window-gate argv and rejected as unknown arguments.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`${error.code ?? "UPGRADE_SOURCE_CONFLICT"}: ${error.message}`);
    process.exit(1);
  }
}
