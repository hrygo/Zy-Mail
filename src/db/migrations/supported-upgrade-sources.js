import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hashSourceValue, loadSourceCatalog } from "../../upgrade/catalog.js";
import { migrationBundleIdentity } from "../../upgrade/bundle.js";
import { compareVersions, evaluateUpgradeSource, makeUpgradePolicy } from "../../upgrade/policy.js";
import { targetSchemaIdentity } from "../../upgrade/v2.js";

const MATRIX_PATH = fileURLToPath(new URL("./supported-upgrade-sources.json", import.meta.url));

export const SUPPORTED_UPGRADE_SOURCES = Object.freeze(JSON.parse(readFileSync(MATRIX_PATH, "utf8")));

export function generateSupportedUpgradeSources({
  targetVersion = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version,
  catalog = loadSourceCatalog(), artifactContracts = SUPPORTED_UPGRADE_SOURCES,
  runtimeRoot,
} = {}) {
  const targetSchema = targetSchemaIdentity();
  const migrationBundleHash = migrationBundleIdentity({ root: runtimeRoot }).migration_bundle_hash;
  const { policy_hash: coreHash, ...policy } = makeUpgradePolicy({
    targetVersion, catalog, targetSchema, migrationBundleHash,
  });
  const body = {
    ...policy, contract: "executable",
    current_schema: targetSchema.migration_head, workspace_schema: targetSchema.migration_head,
    direct_upgrades: catalog.releases.filter((row) => compareVersions(row.version, targetVersion) < 0 &&
      evaluateUpgradeSource({ sourceVersion: row.version, targetVersion, sourceEpoch: 2, targetEpoch: 2 }).ok)
      .map(({ version, revision, profile_id, migrated_profile_id }) => ({ version, revision, profile_id, migrated_profile_id })),
    supported_artifacts: artifactContracts.supported_artifacts,
    one_time_importers: artifactContracts.one_time_importers,
    capabilities: artifactContracts.capabilities,
  };
  return { ...body, policy_hash: hashSourceValue(body) };
}

export function supportedUpgradeSummary(matrix = SUPPORTED_UPGRADE_SOURCES) {
  return {
    current_schema: matrix.current_schema,
    workspace_schema: matrix.workspace_schema,
    target_version: matrix.target_version,
    minimum_app_version: matrix.minimum_source_version,
    minimum_application_version: matrix.minimum_source_version,
    direct_upgrade_count: Array.isArray(matrix.direct_upgrades) ? matrix.direct_upgrades.length : 0,
    importer_count: Array.isArray(matrix.one_time_importers) ? matrix.one_time_importers.length : 0,
    artifact_count: Array.isArray(matrix.supported_artifacts) ? matrix.supported_artifacts.length : 0,
    historical_fingerprint: matrix.capabilities?.historical_fingerprint || "disabled",
    legacy_files_contract: matrix.capabilities?.legacy_files_contract || "disabled",
  };
}
