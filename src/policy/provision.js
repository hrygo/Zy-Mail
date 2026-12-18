import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { readOfflinePolicyDefaults, verifyOfflineArchive } from "../install/offline.js";
import { paths } from "../paths.js";
import { getProductProfileStatus } from "../product-profile.js";
import {
  getPolicyStatus,
  hasInstalledRecipientPolicy,
  installDefaultPolicyDocuments,
  installPolicyFiles,
  installPolicyPackage,
  installPolicyProfile,
} from "./package.js";
import { discoverPrivatePolicyPackage } from "./discovery.js";
import { migrateLegacyPolicy } from "./migration.js";
import { comparePolicyVersions } from "./version.js";

function statusVersion(status) {
  return typeof status?.policy_version === "string" ? status.policy_version : null;
}

/** Why the installed list could not be used, in the vocabulary callers already handle. */
function policyErrorCode(status) {
  if (status === "invalid") return "POLICY_INVALID";
  if (status === "expired") return "POLICY_EXPIRED";
  return "POLICY_UNAVAILABLE";
}

function isExternalPolicyPackage(discovered, releaseRoot) {
  if (discovered.source !== "explicit") return false;
  if (!releaseRoot) return true;
  const path = relative(realpathSync(releaseRoot), realpathSync(discovered.packagePath));
  return isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
}

function readReleasePolicyDefaults({ releaseRoot, verifiedReleaseManifest, appVersion }) {
  if (!releaseRoot || !appVersion || verifiedReleaseManifest?.cli_version !== appVersion) return null;
  const relativePath = `packages/zymail-${appVersion}-offline.tgz`;
  const entry = verifiedReleaseManifest.files.find(({ path }) => path === relativePath);
  if (!entry) return null;
  const archive = verifyOfflineArchive(join(releaseRoot, relativePath), {
    expectedVersion: appVersion,
    expectedSha256: entry.sha256,
  });
  if (!archive.ok) {
    throw Object.assign(new Error("The bundled offline runtime could not be verified"), { code: archive.code });
  }
  return readOfflinePolicyDefaults(archive.entries);
}

/** Provision the user-local policy before onboarding or online verification. */
export async function preparePolicyForInstall({
  packagePath = "",
  packageRoots = [],
  embeddedPolicyRoot = "",
  releaseRoot = "",
  verifiedReleaseManifest = null,
  legacyRoots = [],
  policyRoot = paths.policyRoot,
  policyPath = paths.policyCurrent,
  profilePath = join(policyRoot, "product-profile.json"),
  appVersion = null,
  now = new Date(),
  replaceExistingPolicy = false,
  installPackageImpl = installPolicyPackage,
  installProfileImpl = installPolicyProfile,
  migrateImpl = migrateLegacyPolicy,
  currentStatusImpl = getPolicyStatus,
  profileStatusImpl = getProductProfileStatus,
} = {}) {
  let current = currentStatusImpl({ policyPath, now });
  const discovered = discoverPrivatePolicyPackage({ packageRoots, explicitPath: packagePath });
  if (packagePath && discovered.status !== "found") {
    const error = new Error("private policy package was not found at the requested path");
    error.code = "POLICY_PACKAGE_UNAVAILABLE";
    throw error;
  }
  const externalPackage = isExternalPolicyPackage(discovered, releaseRoot);
  const explicitlyReplacing = replaceExistingPolicy && externalPackage;
  const hadPolicy = hasInstalledRecipientPolicy({ policyRoot, policyPath });

  // Import a legacy local list before a distribution can seed its defaults.
  if (!hadPolicy && current.status === "unavailable" && !explicitlyReplacing) {
    const migrated = await migrateImpl({ legacyRoots, policyRoot, appVersion, now });
    if (migrated.status === "migrated" || migrated.status === "reused") {
      const migratedStatus = currentStatusImpl({ policyPath, now });
      const profileStatus = profileStatusImpl({ profilePath });
      return {
        status: migrated.status,
        policy_ready: migratedStatus.status === "ready",
        profile_ready: profileStatus.status === "ready",
        policy_version: statusVersion(migratedStatus) || migrated.version || null,
        source: "legacy-migration",
        ...(typeof migrated.commit === "function" ? { commit: migrated.commit } : {}),
        ...(typeof migrated.rollback === "function" ? { rollback: migrated.rollback } : {}),
      };
    }
  }

  if (discovered.status === "found") {
    let installedVersion = statusVersion(current);
    const newerPackageAvailable = Boolean(installedVersion)
      && comparePolicyVersions(discovered.version, installedVersion) > 0;
    const replaceAllowed = explicitlyReplacing && (newerPackageAvailable || current.status !== "ready");
    if (replaceAllowed || (!hadPolicy && current.status === "unavailable")) {
      const installed = await installPackageImpl({
        packagePath: discovered.packagePath,
        policyRoot,
        policyPath,
        profilePath,
        update: replaceAllowed && (hadPolicy || current.status !== "unavailable"),
        preserveExisting: !replaceAllowed,
        now,
        appVersion,
      });
      if (installed.status !== "reused") {
        return {
          status: installedVersion ? "updated" : installed.status,
          policy_ready: true,
          profile_ready: profileStatusImpl({ profilePath }).status === "ready",
          policy_version: installed.version,
          source: discovered.source,
          ...(typeof installed.commit === "function" ? { commit: installed.commit } : {}),
          ...(typeof installed.rollback === "function" ? { rollback: installed.rollback } : {}),
        };
      }
      current = currentStatusImpl({ policyPath, now });
      installedVersion = statusVersion(current);
    }
    if (hadPolicy || hasInstalledRecipientPolicy({ policyRoot, policyPath })) {
      let profileStatus = profileStatusImpl({ profilePath });
      let profileInstalledFromPackage = false;
      let profileError = null;
      if (profileStatus.status !== "ready") {
        // Preserving the operator's list must not strand a machine whose product profile was
        // never installed: the profile is organization data shipped inside the same package.
        try {
          const profile = await installProfileImpl({
            packagePath: discovered.packagePath,
            policyRoot,
            profilePath,
            now,
            appVersion,
          });
          profileInstalledFromPackage = profile?.status === "installed";
          if (profileInstalledFromPackage) {
            profileStatus = profileStatusImpl({ profilePath });
            // The policy pointer records whether the profile is present, so installing one can
            // change the gate in either direction: it repairs a policy that required a missing
            // profile, and it must not leave a readable profile behind a pointer that denies it.
            // Always re-read, so the reported policy_ready describes the state on disk.
            current = currentStatusImpl({ policyPath, now });
            installedVersion = statusVersion(current);
          }
        } catch (error) {
          profileError = error?.code || "PROFILE_INSTALL_FAILED";
        }
      }
      return {
        status: "reused",
        policy_ready: current.status === "ready",
        profile_ready: profileStatus.status === "ready",
        policy_version: installedVersion,
        source: "installed",
        policy_package_available: { version: discovered.version, source: discovered.source },
        ...(externalPackage && newerPackageAvailable ? { policy_update_available: true } : {}),
        ...(profileInstalledFromPackage ? { profile_installed_from_package: true } : {}),
        ...(profileError ? { profile_error: profileError } : {}),
        ...(current.status === "ready" ? {} : {
          policy_error: current.status === "unavailable" ? "POLICY_INVALID" : policyErrorCode(current.status),
        }),
        ...(current.expires_at ? { policy_expires_at: current.expires_at } : {}),
      };
    }
  }

  if (current.status === "unavailable" && !hasInstalledRecipientPolicy({ policyRoot, policyPath })) {
    const embeddedPolicyPath = embeddedPolicyRoot ? join(embeddedPolicyRoot, "recipient-policy.json") : "";
    if (embeddedPolicyPath && existsSync(embeddedPolicyPath)) {
      const embeddedProfilePath = join(embeddedPolicyRoot, "product-profile.json");
      const installed = await installPolicyFiles({
        policyPath: embeddedPolicyPath,
        profilePath: existsSync(embeddedProfilePath) ? embeddedProfilePath : null,
        policyRoot,
        targetPolicyPath: policyPath,
        targetProfilePath: profilePath,
        now,
        appVersion,
      });
      const profileStatus = profileStatusImpl({ profilePath });
      if (installed.status !== "reused") return {
        status: installed.status,
        policy_ready: true,
        profile_ready: profileStatus.status === "ready",
        policy_version: installed.version,
        source: "embedded",
        ...(typeof installed.commit === "function" ? { commit: installed.commit } : {}),
        ...(typeof installed.rollback === "function" ? { rollback: installed.rollback } : {}),
      };
      current = currentStatusImpl({ policyPath, now });
    }
  }

  if (current.status === "unavailable" && !hasInstalledRecipientPolicy({ policyRoot, policyPath })) {
    const defaults = readReleasePolicyDefaults({ releaseRoot, verifiedReleaseManifest, appVersion });
    if (defaults) {
      const installed = await installDefaultPolicyDocuments({
        ...defaults, policyRoot, policyPath, profilePath, now, appVersion,
      });
      if (installed.status === "installed") {
        return {
          status: installed.status,
          policy_ready: true,
          profile_ready: profileStatusImpl({ profilePath }).status === "ready",
          policy_version: installed.version,
          source: "offline-defaults",
          commit: installed.commit,
          rollback: installed.rollback,
        };
      }
      current = currentStatusImpl({ policyPath, now });
    }
  }

  const profileStatus = profileStatusImpl({ profilePath });
  const missingInstalledPolicy = current.status === "unavailable" && hasInstalledRecipientPolicy({ policyRoot, policyPath });
  return {
    status: missingInstalledPolicy ? "invalid" : current.status,
    policy_ready: current.status === "ready",
    profile_ready: profileStatus.status === "ready",
    policy_version: statusVersion(current),
    source: "installed",
    ...(missingInstalledPolicy ? { policy_error: "POLICY_INVALID" } : {}),
  };
}
