import { join } from "node:path";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { assertWindowsStoreAccess, sameLocalDirectory } from "../install/store-location.js";
import { loadInstallation } from "./install.js";
import { hash, managedError } from "./lease.js";
import { trustedPath } from "./local-store.js";
import { describeManagedReleaseMount, readManagedReleaseActivation, verifyManagedReleaseActivation } from "./release.js";
import { readManagedFile, readManagedJson, readTrust } from "./trust.js";
import { SHARED_PROTOCOL } from "./protocol.js";

const ENROLLED_TRUST = ".coremail-trust";

export function requireSameProfile(approved, dataHome) {
  try {
    const policyRoot = join(dataHome, "policies");
    if (realpathSync(policyRoot) !== policyRoot) throw new Error();
    trustedPath(policyRoot, { directory: true });
    const profileFile = join(policyRoot, "product-profile.json");
    const policyFile = join(policyRoot, "recipient-policy.json");
    assertWindowsStoreAccess([policyRoot, profileFile, policyFile]);
    if (hash(readManagedFile(policyFile)) !== approved.policy_sha256
      || !isDeepStrictEqual(readManagedJson(profileFile), approved.product)
      || (approved.policy.expires_at && Date.parse(approved.policy.expires_at) <= Date.now())) throw new Error();
    return hash(JSON.stringify([approved.profile_sha256, approved.policy_sha256]));
  } catch {
    throw managedError("MANAGED_PROFILE_CONFLICT", "The active Coremail policy differs from the signed enrollment");
  }
}

export async function verifySharedCandidate(staged, trust, signal, { allowStandardMode = false } = {}) {
  const signed = readManagedReleaseActivation(staged, trust);
  if (signed.runtime.managed.source !== "offline_runtime" || signed.runtime.managed.shared?.protocol !== SHARED_PROTOCOL) {
    throw managedError("MANAGED_UPDATE_REQUIRED", "Coremail needs a complete release with the shared service built in");
  }
  const verified = await verifyManagedReleaseActivation(staged, trust, signal, { allowStandardMode });
  return { signed, verified };
}

/** Consume evidence retained by the same Coremail installation on the current account. */
export async function readSharedRelease(inspection, { env = process.env, signal } = {}) {
  const { location, active_install: reference, runtime } = inspection;
  if (inspection.state !== "matched" || !location || !runtime) {
    throw managedError("MANAGED_UPDATE_REQUIRED", "Coremail needs the complete signed shared runtime");
  }
  const trustDir = join(location.app_root, ENROLLED_TRUST);
  if (!trustedPath(trustDir, { directory: true, privateDirectory: true, missing: true })) {
    throw managedError("MANAGED_ACTIVATION_EVIDENCE_REQUIRED", "Coremail requires a local enrollment for its shared service");
  }
  assertWindowsStoreAccess([trustDir]);
  const trust = readTrust({ COREMAIL_MANAGED_TRUST_DIR: trustDir, COREMAIL_MANAGED_FIXTURE: env.COREMAIL_MANAGED_FIXTURE });
  const staged = loadInstallation(location.app_root, { version: reference.version }, trust, { allowStandardMode: true });
  const { signed, verified } = await verifySharedCandidate(staged, trust, signal, { allowStandardMode: true });
  if (!sameLocalDirectory(runtime.versionDir, realpathSync(staged.directory))
    || signed.runtime.build_id !== runtime.identity.build_id
    || runtime.package_sha256 !== "sha256:" + signed.runtime.assets.application.sha256
    || !sameLocalDirectory(verified.appRoot, runtime.packageRoot)) {
    throw managedError("MANAGED_INSTALL_CHANGED", "The active Coremail build differs from the enrolled release");
  }
  const approved = {
    ...staged.profile,
    policy: readManagedJson(join(staged.directory, "recipient-policy.json")),
  };
  const checkPolicy = () => requireSameProfile(approved, location.data_home);
  const policyId = checkPolicy();
  const mount = await describeManagedReleaseMount(staged, trust, signal);
  return { approved, checkPolicy, policyId, mount, trust, verified };
}
