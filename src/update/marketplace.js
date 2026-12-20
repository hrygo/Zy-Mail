import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { withInstallLock } from "../install/lock.js";
import { preparePolicyForInstall } from "../policy/provision.js";
import { compareVersions, parseStableVersion } from "../upgrade/policy.js";
import { bootstrapOnline } from "./bootstrap.js";
import {
  adjacentNpm, BUNDLED_UPDATE_CA, BUNDLED_UPDATE_PROFILE, parseBundledUpdateProfile, readManagedUpdateConfig,
} from "./config.js";
import {
  readActiveReleaseRuntime, readManagedInstallSource, readVersionedReleaseRuntime, sameManagedInstallSource,
} from "./install-source.js";
import { resolveUpdateInstallPaths } from "./installation.js";
import { readMarketplaceOfflinePending, runMarketplaceOfflineInstall } from "./marketplace-offline.js";
import { prepareBootstrapRelease } from "./service.js";
import { marketplaceMigrationResult, marketplaceRegistryDigest, readMarketplaceMigrationReceipt, readRetainedUpdate, readRetainedUpdateAuthorization,
  readRetainedUpdateReceipt, reportUpdateFailure, updateError, updateResult, withUpdateTransaction } from "./transaction.js";

const productRoot = fileURLToPath(new URL("../..", import.meta.url));

function registryIdentity(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/u, "");
  } catch { return null; }
}

function readDependencyProfile(root, nodePath) {
  const readBounded = (relative) => {
    const path = join(root, relative);
    const info = lstatSync(path);
    if (!info.isFile() || info.size < 1 || info.size > 32 * 1024 || realpathSync(path) !== path) {
      throw updateError("UPDATE_CONFIG_INVALID", "The marketplace release has no usable bundled channel");
    }
    return path;
  };
  const profile = JSON.parse(readFileSync(readBounded(BUNDLED_UPDATE_PROFILE), "utf8"));
  const source = parseBundledUpdateProfile(profile);
  return {
    enabled: true,
    ...source,
    nodePath,
    npmPath: adjacentNpm(nodePath, process.platform),
    caFile: profile.custom_ca ? readBounded(BUNDLED_UPDATE_CA) : null,
  };
}

async function prepareMarketplaceProfile({ paths, expectedVersion, reloadConfig, prepare, provision }) {
  return withUpdateTransaction(paths, ({ directory, current }) => withInstallLock(async () => {
    const source = readManagedInstallSource({ paths });
    if (current || source.status === "unknown" ||
        source.status === "installed" && compareVersions(source.identity.version, expectedVersion) > 0) {
      throw updateError("UPDATE_TRANSACTION_CONFLICT", "Complete the existing installation before preparing marketplace login");
    }
    const stagingDir = await mkdtemp(join(directory, "profile-"));
    try {
      const config = reloadConfig();
      const requireVersion = (index) => {
        if (index?.version !== expectedVersion) {
          throw updateError("UPDATE_TARGET_CHANGED", "The signed channel does not authorize this marketplace version");
        }
      };
      const prepared = await prepare({
        config, stagingDir, onAuthorization: ({ signed }) => requireVersion(signed.index),
      });
      requireVersion(prepared.index);
      if (!isDeepStrictEqual(config, reloadConfig())) {
        throw updateError("UPDATE_POLICY_CHANGED", "The effective managed update policy changed before profile preparation");
      }
      const manifest = JSON.parse(await readFile(join(prepared.releaseRoot, "release-manifest.json"), "utf8"));
      const policyRoot = join(paths.zymailHome, "policies");
      const installed = await provision({
        embeddedPolicyRoot: join(prepared.releaseRoot, "policies"),
        releaseRoot: prepared.releaseRoot, verifiedReleaseManifest: manifest,
        policyRoot, policyPath: join(policyRoot, "recipient-policy.json"), appVersion: expectedVersion,
      });
      if (!installed?.profile_ready) {
        await installed?.rollback?.();
        throw updateError("PROFILE_UNAVAILABLE", "The signed release did not provide an organization profile for this device");
      }
      await installed.commit?.();
      return updateResult("ready", "MARKETPLACE_PROFILE_READY", "The verified organization profile is ready", {
        target_version: expectedVersion,
      });
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }, { lockPath: paths.installLockPath, label: "marketplace profile" }));
}

async function readMarketplaceMigration({ paths, expectedVersion, registry, candidate = null }) {
  const saved = readMarketplaceMigrationReceipt(paths, { expectedVersion });
  if (!saved) return null;
  try {
    const packageSha256 = `sha256:${saved.application_sha256}`;
    const active = readActiveReleaseRuntime(paths, { allowLegacy: true });
    if (active?.identity.version === expectedVersion && active.identity.build_id === saved.build_id &&
        active.package_sha256 === packageSha256) return null;
    const registryHash = marketplaceRegistryDigest(registry);
    if (!registryHash || saved.marketplace_registry_sha256 !== registryHash ||
        candidate !== null && saved.candidate_id !== candidate ||
        saved.marketplace_source?.version !== saved.source_version ||
        !sameManagedInstallSource(active?.identity, saved.marketplace_source)) throw new Error();
    const { readBoundInstallMigration } = await import("../install/install-migration-handoff.js");
    const handoff = readBoundInstallMigration({ paths, jobId: saved.job_id, sourceVersion: saved.source_version,
      targetVersion: expectedVersion, buildId: saved.build_id, packageSha256 });
    const staged = readVersionedReleaseRuntime(realpathSync(handoff.target_runtime));
    if (handoff.handoff_id !== saved.migration_handoff?.handoff_id || handoff.handoff_path !== saved.migration_handoff?.handoff_path ||
        staged?.identity.build_id !== saved.build_id || staged.package_sha256 !== packageSha256) throw new Error();
    return marketplaceMigrationResult({ handoff, jobId: saved.job_id, candidateId: saved.candidate_id });
  } catch {
    throw updateError("UPDATE_MIGRATION_HANDOFF_UNVERIFIED", "Review the original migration handoff from its installation entry");
  }
}

function readMarketplacePending({ paths, expectedVersion, matchesAuthorization }) {
  const current = readRetainedUpdate(paths);
  if (!current) return updateResult("ready", "MARKETPLACE_NO_PENDING_INSTALL", "No marketplace installation is retained", {
    target_version: expectedVersion,
  });
  const original = readRetainedUpdateAuthorization(paths, current);
  if (current.target.version !== expectedVersion || !original || !matchesAuthorization(original.config)) {
    throw updateError("UPDATE_TRANSACTION_CONFLICT", "The marketplace package does not match the retained update");
  }
  const receipt = readRetainedUpdateReceipt(paths, current);
  return updateResult("needs_user_action", "MARKETPLACE_INSTALL_PENDING", "Continue the retained marketplace installation", {
    target_version: current.target.version,
    candidate_id: current.candidate_id,
    ...(receipt?.error_code && { error_code: receipt.error_code }),
    ...(receipt?.setup_url && { setup_url: receipt.setup_url }),
    ...(receipt?.continue_command && { continue_command: receipt.continue_command }),
    next_actions: receipt?.next_actions ?? [],
  });
}

export async function runMarketplaceCommand(args, {
  root = productRoot, paths = resolveUpdateInstallPaths(), nodePath = process.execPath, readConfig = readManagedUpdateConfig,
  prepare = prepareBootstrapRelease, provision = preparePolicyForInstall, bootstrap = bootstrapOnline,
} = {}) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.name !== "zymail") throw updateError("UPDATE_POLICY_CHANGED", "Marketplace product is invalid");
    const expectedVersion = pkg.version;
    parseStableVersion(expectedVersion);
    if (args.length === 1 && args[0] === "--offline-install") {
      return await runMarketplaceOfflineInstall({ paths, expectedVersion });
    }
    if (args.length === 1 && args[0] === "--offline-pending") {
      return await readMarketplaceOfflinePending({ paths, expectedVersion })
        ?? updateResult("ready", "MARKETPLACE_NO_PENDING_INSTALL", "No software center installation is retained", {
          target_version: expectedVersion,
        });
    }
    const prepareProfile = args.length === 3 && args[2] === "--prepare-profile";
    const pending = args.length === 3 && args[2] === "--pending";
    const resume = args.length === 4 && args[2] === "--continue" && /^[a-f0-9]{64}$/u.test(args[3]);
    if (!(args.length === 2 || prepareProfile || pending || resume) || args[0] !== "--registry") {
      throw updateError("INPUT_INVALID", "A marketplace registry is required");
    }
    const registry = registryIdentity(args[1]);
    const matchesAuthorization = config => Boolean(registry) && registryIdentity(config?.registryUrl) === registry &&
      (config.channel !== "development" || config.indexTag === "latest");
    if (!readRetainedUpdate(paths)) {
      const migration = await readMarketplaceMigration({ paths, expectedVersion, registry, candidate: resume ? args[3] : null });
      if (migration) return migration;
    }
    if (pending) return readMarketplacePending({ paths, expectedVersion, matchesAuthorization });
    if (!registry) throw updateError("UPDATE_POLICY_CHANGED", "Marketplace registry is unavailable");
    const localRecoveryOnly = !registry.startsWith("https://");
    let dependencyProfile;
    const reloadConfig = () => {
      if (localRecoveryOnly) throw updateError("UPDATE_POLICY_CHANGED", "Marketplace online installation requires HTTPS");
      const effective = readConfig({
        installPaths: paths, nodePath,
        readFallback: () => dependencyProfile ??= readDependencyProfile(root, nodePath),
      });
      if (effective?.enabled !== true || !matchesAuthorization(effective)) {
        throw updateError("UPDATE_POLICY_CHANGED", "Marketplace installation requires the same formal channel");
      }
      return effective;
    };
    if (prepareProfile) return await prepareMarketplaceProfile({ paths, expectedVersion, reloadConfig, prepare, provision });
    return await bootstrap({
      paths, reloadConfig, expectedVersion, allowFresh: true, prepare,
      marketplace: { matchesAuthorization, localRecoveryOnly, isStandalone: config => config === dependencyProfile,
        ...(resume && { candidateId: args[3] }) },
    });
  } catch (error) {
    return reportUpdateFailure(error);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, ...receipt } = await runMarketplaceCommand(process.argv.slice(2));
  process.stdout.write(JSON.stringify(receipt) + "\n");
  process.exitCode = exitCode;
}
