import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { verifyOfflineArchive } from "../install/offline.js";
import { hash, managedError } from "./lease.js";
import { privateDirectory, trustedPath } from "./local-store.js";
import { exactObject, matches, SHA256, TARGET, VERSION } from "./protocol.js";
import {
  checkEnterpriseProfile, FIXTURE_SCHEMA, POLICY_FILE, PROFILE_FILE, readManagedFile, readManagedJson, verifyManagedDocument,
} from "./trust.js";

const RECEIPT = "installation.json";
const RECEIPT_SCHEMA = "coremail-managed-installation-v1";
const RUNTIME_LIMIT = 32 * 1024 * 1024;
const RECEIPT_FIELDS = ["schema", "version", "target", "runtime_sha256", "distribution_sha256",
  "evidence", "profile_sha256", "policy_sha256", "install_id"];

function fixtureDistribution(directory, trust) {
  const envelope = readManagedJson(join(directory, "fixture-package.json"));
  const manifest = verifyManagedDocument(envelope, FIXTURE_SCHEMA, trust.releaseKey, "MANAGED_RELEASE_UNTRUSTED");
  if (!exactObject(manifest, ["schema", "version", "target", "runtime_sha256"]) || !matches(VERSION, manifest.version)
    || !matches(SHA256, manifest.runtime_sha256)) {
    throw managedError("MANAGED_PACKAGE_INVALID", "The Coremail fixture package manifest is invalid");
  }
  if (manifest.target !== TARGET) throw managedError("MANAGED_TARGET_MISMATCH", "The Coremail package targets another platform");
  return {
    version: manifest.version, runtime_sha256: manifest.runtime_sha256,
    distribution_sha256: hash(JSON.stringify([manifest.schema, manifest.version, manifest.target, manifest.runtime_sha256])),
    offlineArchive: readManagedFile(join(directory, "offline.tgz"), RUNTIME_LIMIT),
  };
}

function installationId(receipt) {
  return hash(JSON.stringify([
    receipt.schema, receipt.version, receipt.target, receipt.evidence, receipt.runtime_sha256,
    receipt.distribution_sha256, receipt.profile_sha256, receipt.policy_sha256,
  ]));
}

function installationEvidence(trust) {
  return trust.fixture || trust.releaseFixture ? "synthetic" : "release";
}

export function loadInstallation(root, reference, trust, { allowStandardMode = false } = {}) {
  const versions = join(root, "versions");
  const directory = join(versions, reference.version);
  const pathOptions = { directory: true, privateDirectory: !allowStandardMode, missing: true };
  if (!trustedPath(versions, pathOptions) || !trustedPath(directory, pathOptions)) {
    throw managedError("MANAGED_INSTALL_MISSING", "Coremail has no matching prepared installation");
  }
  const receipt = readManagedJson(join(directory, RECEIPT));
  const profileDocument = readManagedJson(join(directory, PROFILE_FILE));
  const policy = readManagedFile(join(directory, POLICY_FILE));
  const profile = checkEnterpriseProfile(profileDocument, policy, trust);
  if (!exactObject(receipt, RECEIPT_FIELDS) || receipt.schema !== RECEIPT_SCHEMA || receipt.version !== reference.version || receipt.target !== TARGET
    || receipt.evidence !== installationEvidence(trust)
    || !matches(SHA256, receipt.runtime_sha256) || !matches(SHA256, receipt.distribution_sha256)
    || receipt.profile_sha256 !== profile.profile_sha256 || receipt.policy_sha256 !== profile.policy_sha256
    || receipt.install_id !== installationId(receipt)) {
    throw managedError("MANAGED_INSTALL_CHANGED", "The prepared Coremail installation identity changed");
  }
  if (reference.install_id && receipt.install_id !== reference.install_id) {
    throw managedError("MANAGED_INSTALL_CONFLICT", "The Coremail version is bound to another installation identity");
  }
  return { receipt, profile, directory };
}

function validateEntryPaths(entries) {
  const folded = new Set();
  for (const { path } of entries) {
    const key = path.toLowerCase().normalize("NFC");
    const unsafe = path.split("/").some(value => /[<>:"|?*\x00-\x1f]|[ .]$|^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(value));
    if (unsafe || folded.has(key)) {
      throw managedError("MANAGED_PACKAGE_INVALID", "The Coremail package has ambiguous or unsafe paths");
    }
    folded.add(key);
  }
}

function writePrivate(path, content, executable = false) {
  writeFileSync(path, content, { flag: "wx", mode: executable ? 0o700 : 0o600 });
}

async function verifyReuse(directory, entries, distribution, scope) {
  try {
    for (const entry of entries) {
      scope.check();
      const path = join(directory, entry.path);
      const canonical = realpathSync(path);
      if ((process.platform === "win32" ? canonical.toLowerCase() !== path.toLowerCase() : canonical !== path)
        || !readManagedFile(path, entry.content.length).equals(entry.content)) throw new Error();
    }
    await distribution.verifyExtras?.(directory, scope);
  } catch {
    scope.check();
    throw managedError("MANAGED_INSTALL_CHANGED", "The prepared Coremail file set changed");
  }
}

export async function prepareInstallation(root, materialDir, trust, scope, effects, loadRelease) {
  const materials = resolve(materialDir);
  trustedPath(materials, { directory: true });
  effects.local_read = true;
  const envelope = readManagedJson(join(materials, PROFILE_FILE));
  const policy = readManagedFile(join(materials, POLICY_FILE));
  const profile = checkEnterpriseProfile(envelope, policy, trust);
  const distribution = trust.fixture ? fixtureDistribution(materials, trust) : await loadRelease(materials, trust, scope);
  const { version, runtime_sha256, distribution_sha256, offlineArchive } = distribution;
  const checked = verifyOfflineArchive(offlineArchive, { expectedVersion: version, expectedSha256: runtime_sha256 });
  if (!checked.ok) throw managedError("MANAGED_PACKAGE_INVALID", "The Coremail offline runtime failed its complete archive check");
  const entries = [...checked.entries, ...(distribution.companionFiles ?? [])];
  validateEntryPaths(entries);
  const receipt = {
    schema: RECEIPT_SCHEMA, version, target: TARGET, runtime_sha256, distribution_sha256,
    evidence: installationEvidence(trust),
    profile_sha256: profile.profile_sha256, policy_sha256: profile.policy_sha256,
  };
  receipt.install_id = installationId(receipt);
  const expected = join(root, "versions", version);

  scope.check();
  if (trustedPath(expected, { missing: true, directory: true, privateDirectory: true })) {
    const installed = loadInstallation(root, receipt, trust);
    await verifyReuse(installed.directory, entries, distribution, scope);
    return { installation: receipt, state: "prepared", reused: true };
  }
  effects.local_write = true;
  const versions = privateDirectory(join(privateDirectory(root), "versions"));
  const stage = mkdtempSync(join(versions, ".coremail-stage-"));
  try {
    for (const entry of entries) {
      scope.check();
      const target = join(stage, entry.path);
      mkdirSync(dirname(target), { mode: 0o700, recursive: true });
      writePrivate(target, entry.content, (entry.mode & 0o111) !== 0);
    }
    await distribution.stageExtras?.(stage, scope);
    writePrivate(join(stage, PROFILE_FILE), JSON.stringify(envelope));
    writePrivate(join(stage, POLICY_FILE), policy);
    writePrivate(join(stage, RECEIPT), JSON.stringify(receipt));
    scope.check();
    try {
      renameSync(stage, expected);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code)
        || !trustedPath(expected, { missing: true, directory: true, privateDirectory: true })) throw error;
      const installed = loadInstallation(root, receipt, trust);
      await verifyReuse(installed.directory, entries, distribution, scope);
      return { installation: receipt, state: "prepared", reused: true };
    }
    return { installation: receipt, state: "prepared", reused: false };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
