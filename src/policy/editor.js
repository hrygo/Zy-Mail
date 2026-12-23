import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { paths } from "../paths.js";
import { installPolicyPackage, packPolicyPackage, rollbackPolicy } from "./package.js";
import { comparePolicyVersions } from "./version.js";
import {
  RECIPIENT_POLICY_KIND,
  RECIPIENT_POLICY_SCHEMA_VERSION,
  RecipientPolicyError,
  normalizeRecipient,
  readRecipientPolicyDocument,
  validateRecipientPolicyDocument,
} from "./recipient-policy.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROFILE_FILE = "product-profile.json";
const MAX_RECIPIENTS = 10_000;

function editorError(code, message, options = {}) {
  return new RecipientPolicyError(code, message, options);
}

function regularFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function nextPolicyVersion(current) {
  const match = String(current || "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return "1.0.1";
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/** Normalize an operator-supplied list into the document shape the installer expects. */
export function normalizeRecipientList(value) {
  if (!Array.isArray(value)) throw editorError("POLICY_INPUT_INVALID", "protected recipients must be a list");
  if (value.length > MAX_RECIPIENTS) throw editorError("POLICY_INPUT_INVALID", "protected recipient list is too large");
  const normalized = [];
  for (const entry of value) {
    try {
      normalized.push(normalizeRecipient(entry));
    } catch (error) {
      if (error instanceof RecipientPolicyError) {
        throw editorError("POLICY_INPUT_INVALID", "protected recipient is not a valid email address");
      }
      throw error;
    }
  }
  return [...new Set(normalized)].sort();
}

function installedVersions(versionsDir) {
  let entries;
  try {
    entries = readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(name))
    .sort((left, right) => comparePolicyVersions(right, left));
}

/** Kept as an editor export for callers that already import it from this module. */
export { comparePolicyVersions };

/**
 * Read the effective protected-recipient list for the WebUI editor. Unlike
 * `getPolicyStatus` this returns the addresses, so it is only exposed on the
 * loopback WebUI and never written to logs.
 */
export function readProtectedRecipientsSnapshot({
  policyRoot = paths.policyRoot,
  policyPath = paths.policyCurrent,
} = {}) {
  const root = resolve(policyRoot);
  const target = resolve(policyPath);
  if (!existsSync(target)) {
    return {
      schema_version: 1,
      available: false,
      status: "unavailable",
      policy_version: null,
      expires_at: null,
      profile_present: false,
      recipients: [],
      history: [],
    };
  }
  let document;
  try {
    document = readRecipientPolicyDocument({ policyPath: target });
  } catch (error) {
    return {
      schema_version: 1,
      available: false,
      status: error?.code === "POLICY_INVALID" ? "invalid" : "unavailable",
      policy_version: null,
      expires_at: null,
      profile_present: false,
      recipients: [],
      history: [],
    };
  }
  const expiresAt = document.expires_at || null;
  const expired = Boolean(expiresAt && Date.parse(expiresAt) <= Date.now());
  return {
    schema_version: 1,
    available: true,
    status: expired ? "expired" : "ready",
    policy_version: document.policy_version,
    expires_at: expiresAt,
    profile_present: regularFile(resolve(root, PROFILE_FILE)),
    recipients: document.protected_recipients,
    history: installedVersions(resolve(root, "versions")),
  };
}

function readInstalledProfile(profilePath) {
  if (!regularFile(profilePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(profilePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Initialize a default empty recipient policy (`1.0.0`) when no policy file
 * exists yet. Existing valid or corrupted policy files are never overwritten
 * so fail-closed protection cannot be bypassed.
 */
export async function initializeProtectedRecipients({
  policyRoot = paths.policyRoot,
  policyPath = paths.policyCurrent,
  profilePath = null,
  now = new Date(),
  appVersion = null,
  repositoryRoot = PACKAGE_ROOT,
  installImpl = installPolicyPackage,
  packImpl = packPolicyPackage,
} = {}) {
  const root = resolve(policyRoot);
  const target = resolve(policyPath);
  const targetProfile = resolve(profilePath || join(root, PROFILE_FILE));
  if (existsSync(target)) {
    readRecipientPolicyDocument({ policyPath: target });
    throw editorError("POLICY_ALREADY_INSTALLED", "private recipient policy is already installed", { retryable: false });
  }

  const document = validateRecipientPolicyDocument({
    kind: RECIPIENT_POLICY_KIND,
    schema_version: RECIPIENT_POLICY_SCHEMA_VERSION,
    policy_version: "1.0.0",
    issued_at: new Date(now).toISOString(),
    protected_recipients: [],
  });

  const stage = mkdtempSync(join(tmpdir(), "zymail-policy-init-"));
  const archivePath = join(stage, "zymail-private-policy.zip");
  try {
    writeFileSync(join(stage, "recipient-policy.json"), `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    const profile = readInstalledProfile(targetProfile);
    if (profile) writeFileSync(join(stage, PROFILE_FILE), `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
    await packImpl({ inputDir: stage, outputPath: archivePath, repositoryRoot, now });
    const installed = await installImpl({
      packagePath: archivePath,
      policyRoot: root,
      policyPath: target,
      profilePath: targetProfile,
      update: false,
      now,
      appVersion,
    });
    return {
      status: installed.status,
      policy_version: installed.version,
      recipients: document.protected_recipients,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Replace the protected-recipient list by publishing a new policy package
 * version. The caller passes the version it read so a concurrent edit cannot
 * be silently overwritten.
 */
export async function replaceProtectedRecipients({
  recipients,
  expectedPolicyVersion = null,
  policyRoot = paths.policyRoot,
  policyPath = paths.policyCurrent,
  profilePath = null,
  now = new Date(),
  appVersion = null,
  repositoryRoot = PACKAGE_ROOT,
  installImpl = installPolicyPackage,
  packImpl = packPolicyPackage,
} = {}) {
  const root = resolve(policyRoot);
  const target = resolve(policyPath);
  const targetProfile = resolve(profilePath || join(root, PROFILE_FILE));
  let current;
  try {
    current = readRecipientPolicyDocument({ policyPath: target });
  } catch (error) {
    throw error?.code === "POLICY_UNAVAILABLE"
      ? editorError("POLICY_UNAVAILABLE", "private recipient policy is not installed", { retryable: false })
      : error;
  }
  if (expectedPolicyVersion && expectedPolicyVersion !== current.policy_version) {
    throw editorError("POLICY_VERSION_CONFLICT", "private recipient policy changed since it was loaded");
  }
  if (current.expires_at && Date.parse(current.expires_at) <= new Date(now).getTime()) {
    throw editorError("POLICY_EXPIRED", "private recipient policy has expired and must be replaced by a new package");
  }

  const normalized = normalizeRecipientList(recipients);
  const document = validateRecipientPolicyDocument({
    kind: RECIPIENT_POLICY_KIND,
    schema_version: RECIPIENT_POLICY_SCHEMA_VERSION,
    policy_version: nextPolicyVersion(current.policy_version),
    ...(current.expires_at ? { expires_at: current.expires_at } : {}),
    issued_at: new Date(now).toISOString(),
    protected_recipients: normalized,
  });

  const stage = mkdtempSync(join(tmpdir(), "zymail-policy-edit-"));
  const archivePath = join(stage, "zymail-private-policy.zip");
  try {
    writeFileSync(join(stage, "recipient-policy.json"), `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    const profile = readInstalledProfile(targetProfile);
    if (profile) writeFileSync(join(stage, PROFILE_FILE), `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
    await packImpl({ inputDir: stage, outputPath: archivePath, repositoryRoot, now });
    const installed = await installImpl({
      packagePath: archivePath,
      policyRoot: root,
      policyPath: target,
      profilePath: targetProfile,
      update: true,
      now,
      appVersion,
    });
    return {
      status: installed.status,
      policy_version: installed.version,
      recipients: document.protected_recipients,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function rollbackProtectedRecipients({
  version,
  policyRoot = paths.policyRoot,
  policyPath = paths.policyCurrent,
  profilePath = null,
  now = new Date(),
  appVersion = null,
  rollbackImpl = rollbackPolicy,
} = {}) {
  const root = resolve(policyRoot);
  if (!version || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(version))) {
    throw editorError("POLICY_INPUT_INVALID", "policy rollback requires an installed version");
  }
  const installed = await rollbackImpl({
    policyRoot: root,
    policyPath: resolve(policyPath),
    profilePath: resolve(profilePath || join(root, PROFILE_FILE)),
    version: String(version),
    now,
    appVersion,
  });
  const document = readRecipientPolicyDocument({ policyPath: resolve(policyPath) });
  return { status: installed.status, policy_version: document.policy_version, recipients: document.protected_recipients };
}
