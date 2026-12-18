import { hashSourceValue, upgradeError, validateSourceCatalog } from "./catalog.js";

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const ARCHIVE_INSTALL_ROUTE = "archive-and-install";

export function parseStableVersion(value) {
  if (typeof value !== "string" || !STABLE.test(value)) {
    throw upgradeError("UPGRADE_SOURCE_UNSUPPORTED", "Formal upgrades require a stable numeric version");
  }
  const parts = value.split(".").map(Number);
  if (!parts.every(Number.isSafeInteger)) {
    throw upgradeError("UPGRADE_SOURCE_UNSUPPORTED", "Version components exceed the supported integer range");
  }
  return parts;
}

export function compareVersions(a, b) {
  const left = parseStableVersion(a);
  const right = parseStableVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function makeUpgradePolicy({ targetVersion, catalog, targetSchema, migrationBundleHash }) {
  parseStableVersion(targetVersion);
  validateSourceCatalog(catalog);
  if (!Number.isSafeInteger(targetSchema?.epoch) || targetSchema.epoch < 1) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "A policy must identify its target schema");
  }
  // This is a compatibility floor, not a version window. The target runtime
  // probes the actual database before choosing direct or assisted migration.
  const minimum = "0.0.0";
  const body = {
    schema_version: 2, target_version: targetVersion, minimum_source_version: minimum,
    source_range: `>=${minimum} <${targetVersion}`, allow_reinstall: true, allow_downgrade: false,
    target_schema: targetSchema, routes: ["fresh", "legacy-to-v2", "v2-forward", "reinstall", "resume"],
    catalog_hash: hashSourceValue(catalog), migration_bundle_hash: migrationBundleHash,
  };
  return { ...body, policy_hash: hashSourceValue(body) };
}

/**
 * Version support and database readiness are separate predicates. The pure
 * window accepts equality; only verified equal package identity and schema
 * readiness can turn equality into a reinstall.
 */
export function evaluateUpgradeSource({
  sourceVersion, targetVersion, sourceEpoch, targetEpoch,
  sourceBuild = null, targetBuild = null, schemaCurrent = false,
}) {
  const reject = (code) => ({ ok: false, route: null, code });
  if (sourceEpoch > targetEpoch) return reject("UPGRADE_SCHEMA_NEWER");
  parseStableVersion(sourceVersion);
  parseStableVersion(targetVersion);
  const comparison = compareVersions(sourceVersion, targetVersion);
  if (comparison > 0) return reject("UPGRADE_TARGET_OLDER");
  if (![0, 1, 2].includes(sourceEpoch) || ![1, 2].includes(targetEpoch)) {
    return reject("UPGRADE_SOURCE_CONFLICT");
  }
  if (comparison === 0 && sourceBuild && targetBuild) {
    const fields = ["package_sha256", "build_id", "source_revision"];
    if (fields.some((key) => targetBuild[key] && sourceBuild[key] !== targetBuild[key])) {
      return reject("UPGRADE_BUILD_CONFLICT");
    }
    if (targetBuild.package_sha256 && schemaCurrent && sourceEpoch === targetEpoch) {
      return { ok: true, route: "reinstall", code: null };
    }
  }
  if (sourceEpoch === 0) return { ok: true, route: "fresh", code: null };
  return { ok: true, route: sourceEpoch === 1 ? "legacy-to-v2" : "v2-forward", code: null };
}
