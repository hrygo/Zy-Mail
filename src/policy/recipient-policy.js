import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { paths } from "../paths.js";

export const RECIPIENT_POLICY_KIND = "zymail-recipient-policy";
export const RECIPIENT_POLICY_SCHEMA_VERSION = 1;
export const TEST_POLICY_RECIPIENT = "protected-recipient@example.invalid";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const EMAIL_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)*$/i;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_RECIPIENTS = 10_000;

export class RecipientPolicyError extends Error {
  constructor(code, message, { retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "RecipientPolicyError";
    this.code = code;
    this.retryable = retryable;
  }
}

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

function parseTimestamp(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new RecipientPolicyError("POLICY_INVALID", `${field} must be an ISO timestamp with timezone`);
  }
  return new Date(value).toISOString();
}

function sha256File(path) {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
}

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

export function normalizeRecipient(value) {
  if (typeof value !== "string") throw new RecipientPolicyError("POLICY_INVALID", "protected recipient must be a string");
  const trimmed = value.trim();
  const match = trimmed.match(/<([^<>]+)>$/);
  const address = (match ? match[1] : trimmed).trim().toLowerCase();
  if (address.length > 320 || !EMAIL_PATTERN.test(address)) {
    throw new RecipientPolicyError("POLICY_INVALID", "protected recipient must be a valid email address");
  }
  return address;
}

export function validateRecipientPolicyDocument(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new RecipientPolicyError("POLICY_INVALID", "recipient policy must be a JSON object");
  }
  if (document.kind !== RECIPIENT_POLICY_KIND || document.schema_version !== RECIPIENT_POLICY_SCHEMA_VERSION) {
    throw new RecipientPolicyError("POLICY_INVALID", "recipient policy schema is unsupported");
  }
  const allowedFields = new Set(["kind", "schema_version", "policy_version", "match_mode", "issued_at", "expires_at", "protected_recipients"]);
  if (Object.keys(document).some((key) => !allowedFields.has(key))) {
    throw new RecipientPolicyError("POLICY_INVALID", "recipient policy contains unsupported fields");
  }
  if (typeof document.policy_version !== "string" || !VERSION_PATTERN.test(document.policy_version)) {
    throw new RecipientPolicyError("POLICY_INVALID", "recipient policy version is invalid");
  }
  if (document.match_mode !== undefined && document.match_mode !== "exact_email") {
    throw new RecipientPolicyError("POLICY_INVALID", "recipient policy match mode is unsupported");
  }
  if (!Array.isArray(document.protected_recipients) || document.protected_recipients.length > MAX_RECIPIENTS) {
    throw new RecipientPolicyError("POLICY_INVALID", "protected recipient list is invalid");
  }

  const recipients = [...new Set(document.protected_recipients.map(normalizeRecipient))].sort();
  const issuedAt = parseTimestamp(document.issued_at, "issued_at");
  const expiresAt = parseTimestamp(document.expires_at, "expires_at");
  if (issuedAt && expiresAt && Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new RecipientPolicyError("POLICY_INVALID", "expires_at must be after issued_at");
  }

  return {
    kind: RECIPIENT_POLICY_KIND,
    schema_version: RECIPIENT_POLICY_SCHEMA_VERSION,
    policy_version: document.policy_version,
    match_mode: "exact_email",
    ...(issuedAt ? { issued_at: issuedAt } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    protected_recipients: recipients,
  };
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

function ensureNotExpired(document, now) {
  if (!document.expires_at) return;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) throw new RecipientPolicyError("POLICY_INVALID", "policy check timestamp is invalid");
  if (Date.parse(document.expires_at) <= nowMs) {
    throw new RecipientPolicyError("POLICY_EXPIRED", "recipient policy has expired");
  }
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
  ensureNotExpired(document, now);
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
