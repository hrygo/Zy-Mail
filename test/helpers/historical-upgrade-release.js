import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateSupportedUpgradeSources } from "../../src/db/migrations/supported-upgrade-sources.js";
import { hashSourceValue, loadSourceCatalog, validateSourceCatalog } from "../../src/upgrade/catalog.js";
import { withFrozenRuntime } from "./upgrade-source-fixtures.js";

// Fix the last 1.18 candidate's inputs for legacy conversion tests. The
// release catalog in the working tree advances with the upgrade window.
const revision = "9c52b5b1cedcf2eb1b3e1f044622a60f5ad16f5a";
const version = "1.18.28";
const repository = fileURLToPath(new URL("../../", import.meta.url));
const readAtRevision = path => JSON.parse(execFileSync("git", ["show", `${revision}:${path}`], {
  cwd: repository, encoding: "utf8",
}));

let release;
export function historicalUpgradeRelease() {
  if (release) return release;
  const catalog = validateSourceCatalog(readAtRevision("src/upgrade/source-catalog.json"));
  const policy = readAtRevision("src/db/migrations/supported-upgrade-sources.json");
  const { policy_hash, ...body } = policy;
  assert.equal(policy.target_version, version);
  assert.equal(policy.catalog_hash, hashSourceValue(catalog));
  assert.equal(policy_hash, hashSourceValue(body));
  release = { version, revision, catalog, policy };
  return release;
}

export async function withCandidateRelease(callback, { historical = false } = {}) {
  if (historical) {
    const release = historicalUpgradeRelease();
    return withFrozenRuntime(release, ({ runtimeDir }) => callback({ ...release, runtimeDir }));
  }
  const policy = generateSupportedUpgradeSources();
  return callback({ version: policy.target_version, catalog: loadSourceCatalog(), policy, runtimeDir: repository });
}

export async function candidateBuildSummary({ runtimeDir, version }, { sourceRevision, buildKind }) {
  const path = pathToFileURL(join(runtimeDir, "src/release/build-identity.js")).href;
  const { computeBuildIdentity, releaseBuildSummary } = await import(path);
  return releaseBuildSummary(computeBuildIdentity({ version, sourceRevision, buildKind }));
}
