import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseBuildSummary } from "../release/build-info.js";
import { hashSourceValue, loadSourceCatalog, upgradeError } from "../upgrade/catalog.js";
import { probeUpgradeCapability } from "../upgrade/capability.js";
import { assertManagedPath, runtimePointers, validateUpgradeInput } from "../upgrade/input.js";
import { detectUpgradeSource } from "../upgrade/source.js";
import { inspectInstallUpgradeJobs } from "./upgrade-coordinator.js";

export { runInstallMigrationHandoff, runInstallUpgrade, runInstalledCandidatePhase } from "./upgrade-coordinator.js";

const conflict = () => upgradeError("UPGRADE_BUILD_CONFLICT", "Installer metadata does not match the target upgrade package");
function readPolicy(root) {
  if (!root) throw conflict();
  const candidates = [
    join(root, "scripts", "supported-upgrade-sources.json"),
    join(root, "src", "db", "migrations", "supported-upgrade-sources.json"),
  ];
  try {
    const path = candidates.find(existsSync);
    if (!path) throw conflict();
    return JSON.parse(readFileSync(path, "utf8"));
  } catch { throw conflict(); }
}

/**
 * Run before policy installation, npm staging, service changes or Skill writes.
 * The standalone installer carries the same reviewed inspection data as the
 * candidate, while transformation is always performed in the candidate runtime.
 */
export async function inspectInstallUpgrade({
  paths, version, packagePath, releaseManifest, releaseRoot,
  policy = null, catalog = loadSourceCatalog(), archiveOldData = false,
} = {}) {
  let summary;
  try {
    if (releaseManifest?.schema_version !== 2 || releaseManifest.cli_version !== version) throw conflict();
    summary = parseBuildSummary(releaseManifest.build, { version });
  } catch { throw conflict(); }
  const checkedPolicy = policy ?? readPolicy(releaseRoot);
  if (hashSourceValue(checkedPolicy?.target_schema ?? null) !== hashSourceValue(summary.schema_target)) throw conflict();
  let packageHash;
  try {
    if (!lstatSync(packagePath).isFile()) throw conflict();
    packageHash = `sha256:${createHash("sha256").update(readFileSync(packagePath)).digest("hex")}`;
  } catch { throw conflict(); }
  const build = {
    build_id: summary.build_id, source_revision: summary.source_revision, target_version: version,
    package_sha256: packageHash, policy_hash: summary.upgrade.policy_hash,
    migration_bundle_hash: summary.upgrade.migration_bundle_hash,
  };
  return inspectVerifiedInstallUpgrade({ paths, build, policy: checkedPolicy, catalog });
}

/** Inspect a target whose identity and policy bytes the caller already authenticated. */
export async function inspectVerifiedInstallUpgrade({ paths, build, policy: checkedPolicy, catalog }) {
  const { target_version: version } = build;
  const { policy_hash: policyHash, ...body } = checkedPolicy ?? {};
  if (checkedPolicy?.schema_version !== 2 || checkedPolicy.target_version !== version ||
      hashSourceValue(body) !== policyHash || policyHash !== build.policy_hash ||
      checkedPolicy.catalog_hash !== hashSourceValue(catalog) ||
      checkedPolicy.migration_bundle_hash !== build.migration_bundle_hash) throw conflict();

  const home = paths?.zymailHome;
  const database = join(home, "data", "mail.db");
  if (resolve(home) !== home || paths.db && resolve(paths.db) !== database ||
      resolve(paths.appRoot) !== paths.appRoot || paths.currentLink !== join(paths.appRoot, "current") ||
      paths.previousLink !== join(paths.appRoot, "previous") ||
      paths.versionsDir !== join(paths.appRoot, "versions")) {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "Installer paths do not identify the configured local application");
  }
  for (const file of [database, `${database}-wal`, `${database}-shm`,
    join(home, "data", "migration", "activation-marker.json"),
    join(home, "data", "upgrade", "maintenance.json")]) {
    assertManagedPath(home, file, { regularFile: true });
  }
  const pointers = runtimePointers(paths.appRoot);
  const retained = inspectInstallUpgradeJobs({ paths, build });
  if (retained?.resume) {
    validateUpgradeInput(retained.input, { policy: checkedPolicy, expectedHome: home });
    if (retained.input.paths.app_root !== null && retained.input.paths.app_root !== paths.appRoot ||
        retained.input.paths.runtime_dir !== null && retained.input.paths.runtime_dir !== paths.currentLink ||
        hashSourceValue(retained.input.to) !== hashSourceValue(build)) {
      throw upgradeError("UPGRADE_JOB_CONFLICT", "Recovery input does not identify this installation");
    }
    return { status: "ready", source: retained.input.from, build, policy: checkedPolicy, catalog,
      pointers, recovery_job: retained, completed_job: null };
  }
  if (existsSync(join(home, "data", "upgrade", "maintenance.json"))) {
    throw upgradeError("UPGRADE_RECOVERY_REQUIRED", "A persisted upgrade gate requires job recovery before a new installation");
  }
  const source = await detectUpgradeSource({
    ...(() => {
      const capability = probeUpgradeCapability({
        dbPath: database,
        targetSchema: checkedPolicy.target_schema,
        runtimeVersion: null,
        targetVersion: version,
      });
      if (capability.route === "blocked") {
        throw upgradeError(capability.reason === "schema_newer" ? "UPGRADE_SCHEMA_NEWER" : "UPGRADE_SOURCE_CONFLICT",
          "The source database cannot be safely handled by this target runtime");
      }
      return { capability, archiveOldData: capability.route === "assisted_migration" };
    })(),
    dbPath: database, runtimeDir: pointers.current.exists ? pointers.current.target : null,
    markerPath: join(home, "data", "migration", "activation-marker.json"),
    policy: checkedPolicy, catalog, targetBuild: build,
  });
  return { status: "ready", source, build, policy: checkedPolicy, catalog, pointers, completed_job: retained,
    capability: source.route === "archive-and-install" ? "assisted_migration" : "direct" };
}
