import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDatabase } from "../db/driver.js";
import { inspectSourceSchema, loadSourceCatalog, upgradeError, validateSourceCatalog } from "./catalog.js";
import { ARCHIVE_INSTALL_ROUTE, compareVersions, evaluateUpgradeSource, parseStableVersion } from "./policy.js";
import { v2MigrationState } from "./v2.js";

const digest = (path) => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const stable = (value) => {
  try { parseStableVersion(value); return true; } catch { return false; }
};

function readObject(path, code) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw upgradeError(code, "An upgrade identity document is unreadable or malformed");
  }
}

function inspectRuntime(runtimeDir) {
  if (!runtimeDir) return null;
  // A staged version directory is an npm install prefix: its top-level
  // package.json is the installer-generated wrapper without a version, while
  // the real product package lives at node_modules/zymail. Prefer a readable
  // product manifest over the wrapper, so same-version reinstall inspection
  // does not mistake the wrapper for the runtime identity.
  const candidates = [join(runtimeDir, "node_modules", "zymail"),
    ...(existsSync(join(runtimeDir, "package.json")) ? [runtimeDir] : [])];
  let root = null;
  let pkg = null;
  for (const candidate of candidates) {
    if (!existsSync(join(candidate, "package.json"))) continue;
    const parsed = readObject(join(candidate, "package.json"), "UPGRADE_SOURCE_CONFLICT");
    if (typeof parsed?.version !== "string") continue;
    try { parseStableVersion(parsed.version); root = candidate; pkg = parsed; break; }
    catch { continue; }
  }
  if (!root || !pkg) {
    throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "The active runtime package is missing");
  }
  const runtime = { version: pkg.version, package_json_sha256: digest(join(root, "package.json")),
    package_sha256: digest(join(root, "package.json")), identity_kind: "historical-package-json" };
  const identityPath = join(runtimeDir, ".runtime-identity.json");
  if (existsSync(identityPath)) {
    const identity = readObject(identityPath, "UPGRADE_SOURCE_CONFLICT");
    const entry = join(root, "bin", "zy-mail.js");
    if (identity.schema_version !== 1 || identity.version !== pkg.version ||
        !SHA256.test(identity.package_sha256 ?? "") || !SHA256.test(identity.entry_sha256 ?? "") ||
        !existsSync(entry) || digest(entry) !== identity.entry_sha256) {
      throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Runtime marker and installed program disagree");
    }
    const fields = ["schema_version", "version", "package_sha256", "entry_sha256",
      "build_id", "source_revision", "policy_hash", "migration_bundle_hash"];
    Object.assign(runtime, Object.fromEntries(fields.filter((key) => identity[key] !== undefined)
      .map((key) => [key, identity[key]])), { identity_kind: "installed-package" });
  }
  return runtime;
}

function compatibleProfiles(catalog, actual) {
  return catalog.profiles.filter((profile) => profile.epoch === actual.epoch &&
    profile.core_schema_hash === actual.core_schema_hash && profile.migrations.length === actual.migrations.length &&
    profile.migrations.every((row, index) => row.id === actual.migrations[index].id &&
      [row.checksum, ...(profile.checksum_aliases?.[row.id] ?? [])].includes(actual.migrations[index].checksum)));
}

/**
 * Inspect only supplied paths. No default points to the user's home, no DB is
 * created, and no historical backup is substituted for the active source.
 */
export async function detectUpgradeSource({
  dbPath, runtimeDir = null, markerPath = null, policy, catalog = loadSourceCatalog(), targetBuild = null,
  archiveOldData = false,
}) {
  validateSourceCatalog(catalog);
  if (!policy?.target_version || !policy.target_schema || !dbPath) {
    throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "Source inspection needs explicit paths and a target policy");
  }
  const runtime = inspectRuntime(runtimeDir);
  if (archiveOldData && !runtime) {
    throw upgradeError("UPGRADE_SOURCE_UNSUPPORTED",
      "Archive installation needs the active source runtime to identify and preserve the old installation");
  }
  const archiveRuntime = archiveOldData && runtime;
  const marker = markerPath && existsSync(markerPath)
    ? readObject(markerPath, "UPGRADE_RECOVERY_REQUIRED") : null;
  if (marker?.database_path && resolve(marker.database_path) !== resolve(dbPath)) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "The migration marker belongs to a different database");
  }
  if (marker?.runtime && (!runtime || marker.runtime.version !== runtime.version ||
      (marker.runtime.package_sha256 && marker.runtime.package_sha256 !== runtime.package_sha256))) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Migration and runtime identities disagree");
  }
  const base = { runtime, marker, evidence: runtime ? [`runtime:${runtime.identity_kind}`] : [] };
  const assertRuntimePolicy = () => {
    if (runtime) {
      const result = evaluateUpgradeSource({ sourceVersion: runtime.version, targetVersion: policy.target_version,
        sourceEpoch: 0, targetEpoch: policy.target_schema.epoch, sourceBuild: runtime, targetBuild });
      if (!result.ok && !(archiveRuntime && result.code === "UPGRADE_SOURCE_UNSUPPORTED")) {
        throw upgradeError(result.code, "The active runtime is outside this package's upgrade policy");
      }
    }
  };
  const fresh = () => {
    if (runtime) {
      if (runtime.version === policy.target_version && !targetBuild?.package_sha256) {
        throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "Same-version installation needs equal package identity");
      }
      const result = evaluateUpgradeSource({ sourceVersion: runtime.version, targetVersion: policy.target_version,
        sourceEpoch: 0, targetEpoch: policy.target_schema.epoch, sourceBuild: runtime, targetBuild });
      if (!result.ok) throw upgradeError(result.code, "An absent database cannot extend the runtime upgrade window");
    }
    return { ...base, version: runtime?.version ?? null, epoch: 0, migration_head: null, schema_hash: null, route: "fresh" };
  };
  if (!existsSync(dbPath)) {
    if (marker) throw upgradeError("UPGRADE_RECOVERY_REQUIRED", "A marker exists without its database");
    assertRuntimePolicy();
    return fresh();
  }
  let actual;
  let v2State;
  let nonempty;
  const db = createDatabase(dbPath, { readonly: true });
  try {
    nonempty = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get());
    actual = inspectSourceSchema(db);
    if (actual.epoch === 2 && !archiveRuntime) v2State = v2MigrationState(db);
  } catch (error) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source database metadata is not readable", { cause: error });
  } finally { db.close(); }
  if (actual.user_version > policy.target_schema.epoch) {
    throw upgradeError("UPGRADE_SCHEMA_NEWER", "The source database belongs to a newer schema epoch");
  }
  assertRuntimePolicy();
  if (marker && marker.status !== "writes_enabled") {
    throw upgradeError("UPGRADE_RECOVERY_REQUIRED", "Unfinished maintenance must be recovered before a new upgrade");
  }
  if (!nonempty && actual.user_version === 0 && !marker) return fresh();
  if (![0, 2].includes(actual.user_version)) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Unrecognized application schema epoch");
  }
  if (archiveRuntime) {
    if (!actual.tables.includes("emails") || actual.migrations.some((row) =>
      stable(row.app_version) && compareVersions(row.app_version, runtime.version) > 0)) {
      throw upgradeError("UPGRADE_SOURCE_CONFLICT", "The old runtime and database do not identify a compatible archive source");
    }
    return { ...base, version: runtime.version, epoch: actual.epoch,
      migration_head: actual.migrations.at(-1)?.id ?? null, schema_hash: actual.core_schema_hash,
      migrations: actual.migrations, route: ARCHIVE_INSTALL_ROUTE };
  }
  const profiles = compatibleProfiles(catalog, actual);
  const reviewedV2 = v2State && !v2State.code;
  const retiredIndexesOnly = v2State?.problems?.length > 0 &&
    v2State.problems.every((problem) => problem === "retired knowledge indexes remain");
  if (v2State?.code && !retiredIndexesOnly) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source V2 migration identity or optional structure is not reviewed");
  }
  if (!profiles.length && !reviewedV2) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source structure or migration checksums are not in the reviewed catalog");
  }
  if (marker?.status === "writes_enabled" && actual.epoch !== 2) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "An enabled V2 marker cannot describe a V1 database");
  }
  const ids = new Set(profiles.map((row) => row.id));
  const matches = catalog.releases.filter((release) => ids.has(release.profile_id) || ids.has(release.migrated_profile_id) ||
    (reviewedV2 && (release.migrated_profile_id ||
      catalog.profiles.find((profile) => profile.id === release.profile_id)?.epoch === 2)));
  const current = reviewedV2 && actual.epoch === policy.target_schema.epoch &&
    actual.core_schema_hash === policy.target_schema.schema_hash &&
    actual.migrations.at(-1)?.id === policy.target_schema.migration_head;
  // Historical migration versions can legitimately predate the current
  // runtime. A newer ledger version, however, cannot belong to an older one.
  const ledgerVersions = [...new Set(actual.migrations.map((row) => row.app_version)
    .filter((version) => stable(version) && version !== policy.target_version))]
    .sort(compareVersions);
  const latestLedger = ledgerVersions.at(-1);
  if (runtime && latestLedger && compareVersions(latestLedger, runtime.version) > 0) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Database version evidence is newer than the active runtime");
  }
  const runtimeMatch = runtime && matches.find((release) => release.version === runtime.version);
  const databaseMatch = matches.find((release) => release.version === latestLedger);
  let version;
  if (runtimeMatch) {
    version = runtime.version;
    base.evidence.push("runtime-and-reviewed-schema");
  } else if (reviewedV2 && actual.epoch === policy.target_schema.epoch && runtime) {
    // The target migration chain validated this exact V2 prefix. Historical
    // release catalogs are evidence, not a version window, so a wrapper or
    // release older than the catalog may still migrate directly.
    version = runtime.version;
    base.evidence.push("runtime-and-target-v2-chain");
  } else if (runtime?.version === policy.target_version && targetBuild?.package_sha256 && current) {
    // Its own immutable package identity is sufficient for current-version
    // repair; the historical catalog predates this candidate's release.
    version = runtime.version;
    base.evidence.push("equal-target-package-and-reviewed-schema");
  } else if (!runtime && !latestLedger && current) {
    // No active runtime and no historical ledger version: the database
    // itself is already the target schema. This is a fresh machine or a
    // runtime lost without its version directory -- the installer proceeds
    // as the target version and verifies package identity below.
    version = policy.target_version;
    base.evidence.push("current-schema-without-runtime-or-ledger");
  } else if (databaseMatch) {
    // An updated wrapper may surround an old database. Its version cannot
    // extend that database's upgrade window.
    version = databaseMatch.version;
    base.evidence.push("historical-ledger-and-reviewed-schema");
  } else {
    throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "Known structure does not uniquely identify the source release");
  }
  if (version === policy.target_version && (!runtime || !targetBuild?.package_sha256)) {
    throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED", "Same-version installation needs equal package identity");
  }
  const result = evaluateUpgradeSource({
    sourceVersion: version, targetVersion: policy.target_version,
    sourceEpoch: actual.epoch, targetEpoch: policy.target_schema.epoch,
    sourceBuild: runtime, targetBuild, schemaCurrent: current,
  });
  if (!result.ok) throw upgradeError(result.code, "Source is outside this package's supported upgrade contract");
  return { ...base, version, epoch: actual.epoch, migration_head: actual.migrations.at(-1)?.id ?? null,
    schema_hash: actual.core_schema_hash, profile_id: profiles[0]?.id ?? "compiled-v2-prefix",
    migrations: actual.migrations, route: result.route };
}
