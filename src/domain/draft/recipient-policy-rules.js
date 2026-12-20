/**
 * Recipient policy document validation — pure rules.
 *
 * A protected-recipient policy document is validated and normalised here with
 * zero filesystem access. `src/policy/recipient-policy.js` loads bytes and
 * enforces the fail-closed expiry / pointer checks, re-exporting these symbols
 * so the historical import path stays the single public entry point.
 */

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

export function parsePolicyTimestamp(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new RecipientPolicyError("POLICY_INVALID", `${field} must be an ISO timestamp with timezone`);
  }
  return new Date(value).toISOString();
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
  const issuedAt = parsePolicyTimestamp(document.issued_at, "issued_at");
  const expiresAt = parsePolicyTimestamp(document.expires_at, "expires_at");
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

/** A policy with an expiry in the past is expired; a missing expiry never is. */
export function ensureRecipientPolicyNotExpired(document, now) {
  if (!document.expires_at) return;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) throw new RecipientPolicyError("POLICY_INVALID", "policy check timestamp is invalid");
  if (Date.parse(document.expires_at) <= nowMs) {
    throw new RecipientPolicyError("POLICY_EXPIRED", "recipient policy has expired");
  }
}
