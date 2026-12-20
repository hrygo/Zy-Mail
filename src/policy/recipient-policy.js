import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { paths } from "../paths.js";
import {
  RECIPIENT_POLICY_KIND,
  RECIPIENT_POLICY_SCHEMA_VERSION,
  TEST_POLICY_RECIPIENT,
  RecipientPolicyError,
  ensureRecipientPolicyNotExpired,
  normalizeRecipient,
  parsePolicyTimestamp,
  validateRecipientPolicyDocument,
} from "../domain/draft/recipient-policy-rules.js";

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export {
  RECIPIENT_POLICY_KIND,
  RECIPIENT_POLICY_SCHEMA_VERSION,
  TEST_POLICY_RECIPIENT,
  RecipientPolicyError,
  normalizeRecipient,
  validateRecipientPolicyDocument,
};

function policyPathFor(policyPath) {
  return policyPath || process.env.ZYMAIL_POLICY_FILE || paths.policyCurrent;
}

/**
 * The synthetic "no policy file" fallback exists for tests only. It used to key off
 * NODE_ENV=test, so an operator who happened to export that variable silently lost the
 * fail-closed gate: a missing policy looked ready and sending proceeded unprotected. Both
 * remaining signals are explicit: the documented opt-in, or a real `node --test` process.
 */
function testFallbackEnabled() {
  if (process.env.ZYMAIL_POLICY_TEST !== undefined) return process.env.ZYMAIL_POLICY_TEST === "1";
  return Boolean(process.env.NODE_TEST_CONTEXT);
}

function sha256File(path) {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
}

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function syntheticPolicy() {
  return validateRecipientPolicyDocument({
    kind: RECIPIENT_POLICY_KIND,
    schema_version: RECIPIENT_POLICY_SCHEMA_VERSION,
    policy_version: "0.0.0-test",
    protected_recipients: [TEST_POLICY_RECIPIENT],
  });
}

function unavailableSnapshot(policyPath) {
  return {
    available: false,
    status: "unavailable",
    policy_version: null,
    expires_at: null,
    recipients: new Set(),
    policyPath,
  };
}

function readySnapshot(document, policyPath) {
  return {
    available: true,
    status: "ready",
    policy_version: document.policy_version,
    expires_at: document.expires_at || null,
    recipients: new Set(document.protected_recipients),
    policyPath,
    document,
  };
}

function validateCurrentPointer(targetPath, document) {
  const pointerPath = join(dirname(targetPath), "current.json");
  if (!existsSync(pointerPath)) return;
  let pointer;
  try {
    pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  } catch (error) {
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy pointer could not be read", { cause: error });
  }
  const allowed = new Set(["schema_version", "policy_version", "package_path", "package_sha256", "profile_present", "updated_at"]);
  if (!pointer || typeof pointer !== "object" || Array.isArray(pointer)
    || Object.keys(pointer).some((key) => !allowed.has(key))
    || pointer.schema_version !== 1
    || pointer.policy_version !== document.policy_version
    || pointer.package_path !== `versions/${document.policy_version}/package`
    || typeof pointer.package_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pointer.package_sha256)
    || typeof pointer.profile_present !== "boolean"
    || typeof pointer.updated_at !== "string"
    || !TIMESTAMP_PATTERN.test(pointer.updated_at)
    || Number.isNaN(Date.parse(pointer.updated_at))) {
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy pointer is invalid");
  }
  const packageDir = resolve(dirname(targetPath), pointer.package_path);
  const manifestPath = join(packageDir, "manifest.json");
  const packagePolicyPath = join(packageDir, "recipient-policy.json");
  const manifestHash = sha256File(manifestPath);
  const packagePolicyHash = sha256File(packagePolicyPath);
  const currentPolicyHash = sha256File(targetPath);
  if (!regularFile(manifestPath) || !regularFile(packagePolicyPath)
    || !manifestHash || !packagePolicyHash || !currentPolicyHash
    || manifestHash !== pointer.package_sha256
    || packagePolicyHash !== currentPolicyHash) {
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy pointer does not match its stored package");
  }
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch (error) { throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy package manifest could not be read", { cause: error }); }
  const policyEntry = Array.isArray(manifest?.files) && manifest.files.find((entry) => entry?.path === "recipient-policy.json");
  if (manifest?.policy_version !== document.policy_version
    || policyEntry?.sha256 !== packagePolicyHash) {
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy package manifest is inconsistent");
  }
  const profilePath = join(dirname(targetPath), "product-profile.json");
  const profileExists = regularFile(profilePath);
  if (pointer.profile_present !== profileExists) {
    throw new RecipientPolicyError("POLICY_INVALID", "private product profile state does not match the policy pointer");
  }
  const packageProfilePath = join(packageDir, "product-profile.json");
  const packageProfileExists = regularFile(packageProfilePath);
  const profileEntry = Array.isArray(manifest?.files) && manifest.files.find((entry) => entry?.path === "product-profile.json");
  if (Boolean(profileEntry) !== packageProfileExists || (packageProfileExists && !pointer.profile_present)) {
    throw new RecipientPolicyError("POLICY_INVALID", "private product profile state does not match the policy package");
  }
  if (packageProfileExists
    && (!sha256File(packageProfilePath) || !sha256File(profilePath)
      || profileEntry.sha256 !== sha256File(packageProfilePath) || sha256File(packageProfilePath) !== sha256File(profilePath))) {
    throw new RecipientPolicyError("POLICY_INVALID", "private product profile does not match the policy pointer");
  }
}

export function loadRecipientPolicy({ policyPath, required = false, now = new Date() } = {}) {
  const targetPath = policyPathFor(policyPath);
  if (!existsSync(targetPath)) {
    if (testFallbackEnabled()) return readySnapshot(syntheticPolicy(), targetPath);
    if (required) throw new RecipientPolicyError("POLICY_UNAVAILABLE", "private recipient policy is not installed", { retryable: false });
    return unavailableSnapshot(targetPath);
  }

  let document;
  try {
    document = validateRecipientPolicyDocument(JSON.parse(readFileSync(targetPath, "utf8")));
  } catch (error) {
    if (error instanceof RecipientPolicyError) throw error;
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy could not be read", { cause: error });
  }
  validateCurrentPointer(targetPath, document);
  ensureRecipientPolicyNotExpired(document, now);
  return readySnapshot(document, targetPath);
}

/** Read and validate a policy document without applying its expiry gate. */
export function readRecipientPolicyDocument({ policyPath } = {}) {
  const targetPath = policyPathFor(policyPath);
  if (!existsSync(targetPath)) throw new RecipientPolicyError("POLICY_UNAVAILABLE", "private recipient policy is not installed");
  try {
    return validateRecipientPolicyDocument(JSON.parse(readFileSync(targetPath, "utf8")));
  } catch (error) {
    if (error instanceof RecipientPolicyError) throw error;
    throw new RecipientPolicyError("POLICY_INVALID", "private recipient policy could not be read", { cause: error });
  }
}

export function assertRecipientPolicyAvailable(options = {}) {
  return loadRecipientPolicy({ ...options, required: true });
}

export function isProtectedRecipient(address, policy = null) {
  const snapshot = policy || loadRecipientPolicy({ required: true });
  return snapshot.recipients.has(normalizeRecipient(address));
}

export function getPolicyStatus(options = {}) {
  let snapshot;
  try {
    snapshot = loadRecipientPolicy({ ...options, required: false });
  } catch (error) {
    if (error?.code === "POLICY_EXPIRED") {
      try {
        const document = readRecipientPolicyDocument(options);
        return {
          schema_version: 1,
          status: "expired",
          available: false,
          policy_version: document.policy_version,
          expires_at: document.expires_at || null,
        };
      } catch {
        return { schema_version: 1, status: "expired", available: false, policy_version: null, expires_at: null };
      }
    }
    if (error?.code === "POLICY_INVALID") {
      return { schema_version: 1, status: "invalid", available: false, policy_version: null, expires_at: null };
    }
    throw error;
  }
  return {
    schema_version: 1,
    status: snapshot.status,
    available: snapshot.available,
    policy_version: snapshot.policy_version,
    expires_at: snapshot.expires_at,
  };
}
