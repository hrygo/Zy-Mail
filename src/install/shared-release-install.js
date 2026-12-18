import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { managedError } from "../managed/lease.js";
import { loadInstallation } from "../managed/install.js";
import { trustedPath } from "../managed/local-store.js";
import { callSharedService } from "../managed/shared-channel.js";
import { createSharedService } from "../managed/shared-service.js";
import { exactObject } from "../managed/protocol.js";
import { installPreparedSharedBrowser, verifyPreparedSharedBrowser } from "../managed/release.js";
import { requireSameProfile, verifySharedCandidate } from "../managed/shared-release.js";
import { readManagedFile, readManagedJson } from "../managed/trust.js";
import { resolvePlatformPaths } from "../platform/paths.js";
import { readActiveReleaseRuntime } from "../update/install-source.js";
import { loadSourceCatalog } from "../upgrade/catalog.js";
import { compareVersions } from "../upgrade/policy.js";
import { withInstallLock } from "./lock.js";
import { OFFLINE_MANIFEST_ENTRY } from "./offline.js";
import { activateVersion, writeVerifiedRuntimeIdentity } from "./runtime.js";
import { inspectInstallation, installationReference, withStandardInstallation } from "./shared-installation.js";
import { readSharedServiceMode } from "./shared-service-handoff.js";
import { installationAnchor, localInstallationUser, sameLocalDirectory } from "./store-location.js";
import { createCliWrapperContent, writeCliWrapper } from "./wrapper.js";

const JOB_FILE = "coremail-first-install-v1.json";
const PRODUCT_FILES = [OFFLINE_MANIFEST_ENTRY, "installation.json", "enterprise-profile.json", "recipient-policy.json"];
const JOB_SCHEMA = "coremail-first-install-v1";

function conflict() {
  return managedError("MANAGED_INSTALLATION_CONFLICT", "Coremail found an existing installation that requires its standard setup or upgrade");
}

function exists(path) {
  try { lstatSync(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function copyExact(path, bytes) {
  try { writeFileSync(path, bytes, { mode: 0o600, flag: "wx", flush: true }); }
  catch (error) {
    if (error.code !== "EEXIST" || !readManagedFile(path, bytes.length).equals(bytes)) throw conflict();
  }
}

function matchesJob(job, location, candidate) {
  return exactObject(job, ["schema","store_id","version","candidate_id"])
    && job.schema === JOB_SCHEMA && job.store_id === location.store_id
    && job.version === candidate.version && job.candidate_id === candidate.install_id;
}

export function ownsPreparedSetup(location, candidate) {
  if (!location) return false;
  const path = join(location.app_root, JOB_FILE);
  return Boolean(trustedPath(path, { missing: true }) && matchesJob(readManagedJson(path, 8192), location, candidate));
}

export function ownsInstalledSetup(location, candidate) {
  if (ownsPreparedSetup(location, candidate)) return true;
  if (!location) return false;
  const versionDir = join(location.app_root, "versions", candidate.version);
  if (!trustedPath(versionDir, { directory: true, missing: true })) return false;
  const path = join(versionDir, "installation.json");
  if (!trustedPath(path, { missing: true })) return false;
  const receipt = readManagedJson(path);
  return receipt.version === candidate.version && receipt.install_id === candidate.install_id;
}

function reserveFirstInstall(location, paths, candidate) {
  if (ownsPreparedSetup(location, candidate)) return;
  const path = join(location.app_root, JOB_FILE);
  if ([path, paths.currentLink, paths.previousLink, paths.wrapperPath, paths.db,
    paths.config, join(paths.zymailHome, "policies")].some(exists)) throw conflict();
  if (existsSync(paths.versionsDir) && readdirSync(paths.versionsDir).length) throw conflict();

  const temporary = path + "." + randomUUID() + ".tmp";
  const job = { schema: JOB_SCHEMA, store_id: location.store_id,
    version: candidate.version, candidate_id: candidate.install_id };
  try {
    writeFileSync(temporary, JSON.stringify(job) + "\n", { mode: 0o600, flag: "wx", flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function enrollTrust(paths, trust) {
  const root = join(paths.appRoot, ".coremail-trust");
  mkdirSync(root, { mode: 0o700, recursive: true });
  trustedPath(root, { directory: true, privateDirectory: true });
  const names = ["release.pem", "enterprise.pem", "official-index.json"];
  if (trust.releaseFixture && trust.ca) names.push("probe-ca.pem");
  for (const name of names) copyExact(join(root, name), readManagedFile(join(trust.directory, name)));
}

function retainReleaseMetadata(staged, destination) {
  for (const name of PRODUCT_FILES) {
    copyExact(join(destination, name), readManagedFile(join(staged.directory, name), 16 * 1024 * 1024));
  }
  const evidence = join(destination, "activation-evidence");
  mkdirSync(evidence, { mode: 0o700, recursive: true });
  trustedPath(evidence, { directory: true, privateDirectory: true });
  const closure = join("activation-evidence", "forge-closure.json");
  copyExact(join(destination, closure), readManagedFile(join(staged.directory, closure), 1024 * 1024));
}

async function retainBrowser(staged, trust, versionDir, signal) {
  const browser = join(versionDir, "browser-cache");
  if (exists(browser)) {
    trustedPath(browser, { directory: true });
    await verifyPreparedSharedBrowser(staged, trust, browser, signal);
    return;
  }
  const temporary = mkdtempSync(join(versionDir, ".browser-cache-"));
  try {
    const verified = join(temporary, "browser-cache");
    await installPreparedSharedBrowser(staged, trust, verified, signal);
    signal?.throwIfAborted();
    renameSync(verified, browser);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

async function enrollActiveRuntime({ running, paths, staged, trust, verified, signal }) {
  const { runtime } = verified.signed;
  if (running.identity.version !== staged.receipt.version || running.identity.build_id !== runtime.build_id
    || running.package_sha256 !== "sha256:" + runtime.assets.application.sha256) throw conflict();
  const policy = readManagedJson(join(staged.directory, "recipient-policy.json"));
  requireSameProfile({ ...staged.profile, policy }, paths.zymailHome);
  await verifySharedCandidate({ ...staged, directory: running.versionDir, materialDirectory: staged.directory },
    trust, signal, { allowStandardMode: true });
  const inspected = inspectInstallation();
  if (inspected.state !== "matched" || !inspected.location) throw conflict();
  const installation = { storeId: inspected.location.store_id, dataHome: paths.zymailHome, runtimeId: inspected.active_install.install_id };
  const existing = createSharedService({ installation }).readServiceStatus();
  if (existing.state === "maintenance") throw managedError("MANAGED_MAINTENANCE", "The Coremail data directory is under maintenance");
  if (existing.state === "running" && existing.service_mode === "standalone") {
    const { node, platformReceipt } = verified.signed;
    await callSharedService({ installation, instanceId: existing.instance_id, method: "verify_node", signal, value: {
      bytes: node.artifact.bytes, sha256: node.artifact.sha256, node_version: node.version, sqlite_version: platformReceipt.sqlite_version,
    } });
  }
  await retainBrowser(staged, trust, running.versionDir, signal);
  signal?.throwIfAborted();
  enrollTrust(paths, trust);
  retainReleaseMetadata(staged, running.versionDir);
}

async function publishRuntime({ paths, staged, candidate, trust, original, signal }) {
  const versionDir = join(paths.versionsDir, candidate.version);
  if (exists(versionDir)) {
    const resumed = loadInstallation(paths.appRoot, candidate, trust);
    const { signed } = await verifySharedCandidate(resumed, trust, signal);
    if (signed.runtime.build_id !== original.signed.runtime.build_id) throw conflict();
    await retainBrowser(staged, trust, versionDir, signal);
    return versionDir;
  }

  mkdirSync(paths.versionsDir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(paths.versionsDir, ".coremail-first-"));
  try {
    cpSync(join(staged.directory, "node_modules"), join(stage, "node_modules"),
      { recursive: true, force: false, errorOnExist: true, dereference: false });
    retainReleaseMetadata(staged, stage);
    await verifySharedCandidate({ ...staged, directory: stage }, trust, signal);
    await installPreparedSharedBrowser(staged, trust, join(stage, "browser-cache"), signal);
    const policy = readManagedJson(join(original.verified.appRoot, "src", "db", "migrations", "supported-upgrade-sources.json"));
    writeVerifiedRuntimeIdentity({ versionDir: stage, version: candidate.version,
      buildId: original.signed.runtime.build_id, packageSha256: "sha256:" + original.signed.runtime.assets.application.sha256,
      sourceRevision: original.signed.sourceRevision, policy });
    signal?.throwIfAborted();
    renameSync(stage, versionDir);
    return versionDir;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

async function withPreparedInstallation({ signal, existingOnly = false }, run) {
  const userContext = localInstallationUser();
  const { defaults, userHome } = installationAnchor(userContext);
  const { location } = inspectInstallation({ userContext });
  if (existingOnly && !location) throw conflict();
  const paths = resolvePlatformPaths({ home: userHome, appRoot: location?.app_root ?? defaults.appRoot,
    zymailHome: location?.data_home ?? defaults.zymailHome, localAppData: userContext.localAppData, appData: process.env.APPDATA });
  return withStandardInstallation({ userContext, paths, signal }, async bound => {
    if (!bound) throw conflict();
    return withInstallLock(async () => {
      signal?.throwIfAborted();
      return run({ paths, location: bound, userContext });
    }, { lockPath: paths.installLockPath, label: "Coremail installer", sleep: ms => delay(ms, undefined, { signal }) });
  });
}

export function installPreparedSharedRelease({ staged, candidate, trust, verified, signal }) {
  return withPreparedInstallation({ signal }, async ({ paths, location, userContext }) => {
    const running = readActiveReleaseRuntime(paths, { allowLegacy: true });
    if (running && !ownsPreparedSetup(location, candidate)) {
      await enrollActiveRuntime({ running, paths, staged, trust, verified, signal });
    } else {
      reserveFirstInstall(location, paths, candidate);
      enrollTrust(paths, trust);
      const versionDir = await publishRuntime({ paths, staged, candidate, trust, original: verified, signal });
      if (running && !sameLocalDirectory(running.versionDir, versionDir)) throw conflict();
      const policyRoot = join(location.data_home, "policies");
      mkdirSync(policyRoot, { recursive: true, mode: 0o700 });
      trustedPath(policyRoot, { directory: true });
      copyExact(join(policyRoot, "recipient-policy.json"), readManagedFile(join(staged.directory, "recipient-policy.json")));
      copyExact(join(policyRoot, "product-profile.json"), Buffer.from(JSON.stringify(staged.profile.product)));
      signal?.throwIfAborted();
      if (!running) {
        if (exists(paths.currentLink)) throw conflict();
        const result = await activateVersion({ paths, versionDir });
        if (!result.ok) throw conflict();
      }
      if (!exists(paths.wrapperPath)) writeCliWrapper({ paths, nodePath: verified.verified.nodePath });
      else if (readFileSync(paths.wrapperPath, "utf8") !== createCliWrapperContent({ paths, nodePath: verified.verified.nodePath })) throw conflict();
    }
    return inspectInstallation({ userContext });
  });
}

function upgradeFailure(code) {
  if (code === "UPGRADE_STANDALONE_REQUIRED" || code === "UPGRADE_SOURCE_UNSUPPORTED") {
    return managedError("MANAGED_STANDARD_UPGRADE_REQUIRED", "Complete the update through the Coremail installer");
  }
  return managedError("MANAGED_UPGRADE_REJECTED", "Coremail could not verify the update for its existing installation");
}

/** A previously approved candidate replaces the active version through the standard coordinator. */
export async function upgradePreparedSharedRelease({ staged, candidate, expectedActive, trust, verified, signal, check }) {
  if (compareVersions(candidate.version, expectedActive.version) <= 0) throw upgradeFailure();
  try {
    return await withPreparedInstallation({ signal, existingOnly: true }, async ({ paths, location, userContext }) => {
      const before = inspectInstallation({ userContext });
      const active = before.active_install;
      if (!active || before.location?.store_id !== location.store_id) throw conflict();
      const isSource = active.install_id === expectedActive.install_id && active.version === expectedActive.version;
      const { runtime, sourceRevision } = verified.signed;
      const packageSha256 = "sha256:" + runtime.assets.application.sha256;
      const isTarget = active.version === candidate.version && before.runtime.identity.build_id === runtime.build_id
        && before.runtime.package_sha256 === packageSha256;
      if (!isSource && !isTarget) throw conflict();

      const approvedPolicy = readManagedJson(join(staged.directory, "recipient-policy.json"));
      const recheck = () => {
        check();
        requireSameProfile({ ...staged.profile, policy: approvedPolicy }, paths.zymailHome);
      };
      recheck();
      const root = verified.verified.appRoot;
      const policy = readManagedJson(join(root, "src", "db", "migrations", "supported-upgrade-sources.json"));
      const catalog = loadSourceCatalog(join(root, "src", "upgrade", "source-catalog.json"));
      const build = { build_id: runtime.build_id, source_revision: sourceRevision, target_version: candidate.version,
        package_sha256: packageSha256, policy_hash: policy.policy_hash, migration_bundle_hash: policy.migration_bundle_hash };
      const { inspectVerifiedInstallUpgrade, runInstallUpgrade } = await import("./upgrade.js");
      const inspection = await inspectVerifiedInstallUpgrade({ paths, build, policy, catalog });
      if (inspection.capability === "assisted_migration") throw upgradeFailure("UPGRADE_SOURCE_UNSUPPORTED");
      const retained = inspection.recovery_job ?? inspection.completed_job;
      if (retained) {
        const source = retained.input.from.runtime;
        if (!source || installationReference({ identity: source, package_sha256: source.package_sha256 }).install_id
            !== expectedActive.install_id) throw conflict();
      } else {
        if (!isSource) throw conflict();
        if (readSharedServiceMode(paths) !== "on_demand") throw upgradeFailure("UPGRADE_STANDALONE_REQUIRED");
      }

      enrollTrust(paths, trust);
      const versionDir = await publishRuntime({ paths, staged, candidate, trust, original: verified, signal });
      recheck();
      const migration = await runInstallUpgrade({ paths, inspection, versionDir, allowOnDemand: true,
        nodePath: verified.verified.nodePath, ...(retained && { jobId: retained.job_id }),
        adapters: { beforeCutover: recheck, authorizeRecovery: recheck },
      });
      if (migration.status !== "ready") {
        if (migration.phase === "recovery_required") {
          throw managedError("MANAGED_UPGRADE_RECOVERY_REQUIRED", "Retry with the same Coremail update to reconcile its saved upgrade job");
        }
        recheck();
        throw upgradeFailure(migration.code);
      }
      const after = inspectInstallation({ userContext });
      if (after.state !== "matched" || !sameLocalDirectory(after.runtime.versionDir, versionDir)
          || after.location?.store_id !== location.store_id) throw conflict();
      return { state: "upgraded", active_install: after.active_install, store_id: location.store_id,
        service_mode: migration.service_mode, job_id: migration.job_id, reused: migration.no_op };
    });
  } catch (error) {
    if (error.code === "INSTALL_IN_PROGRESS") throw managedError("MANAGED_BUSY", "A Coremail installation is already in progress");
    if (error.code?.startsWith("UPGRADE_")) throw upgradeFailure(error.code);
    throw error;
  }
}
