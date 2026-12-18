const SECRET_KEY = /(?:password|passwd|secret|token|cookie|sid|authorization)/i;
// These rollback fields are full DSH profile files and may contain arbitrary
// plugin settings or credentials whose names cannot safely be enumerated.
const PRIVATE_RECEIPT_FIELDS = new Set(["previous_manifest", "previous_patch", "published_manifest", "published_patch"]);

export function redactText(value) {
  return String(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(password|passwd|secret|token|cookie|string|cookieString|sid|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/:\/\/[^/\s:@]+:[^@\s/]+@/g, "://[redacted]@");
}

export const EXIT_CODES = Object.freeze({
  ready: 0,
  needs_user_action: 10,
  preflight_failed: 20,
  install_failed: 21,
  service_failed: 22,
  verify_failed: 23,
});

/** Recognize both the current handoff and the staged receipt from older installers. */
export function isStagedMigrationReceipt(receipt, exitCode) {
  if (receipt?.phase !== "migration_handoff" || receipt.installation?.status !== "staged" ||
      receipt.migration?.migration_handoff?.status !== "pending" || receipt.exit_code !== exitCode) return false;
  return (receipt.status === "needs_user_action" && receipt.completion?.overall === "needs_action" &&
      exitCode === EXIT_CODES.needs_user_action) ||
    (receipt.status === "ready" && receipt.completion?.overall === "ready" && exitCode === EXIT_CODES.ready);
}

export function sanitizeInstallOutput(value) {
  if (Array.isArray(value)) return value.map(sanitizeInstallOutput);
  if (typeof value === "string") return redactText(value);
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, nested]) => !PRIVATE_RECEIPT_FIELDS.has(key) &&
        (key === "secret" ? typeof nested === "boolean" : !SECRET_KEY.test(key)))
      .map(([key, nested]) => [key, sanitizeInstallOutput(nested)]),
  );
}
function exitCodeFor(status, phase) {
  if (status === "ready") return EXIT_CODES.ready;
  if (status === "needs_user_action") return EXIT_CODES.needs_user_action;
  if (phase === "preflight") return EXIT_CODES.preflight_failed;
  if (phase === "install") return EXIT_CODES.install_failed;
  if (phase === "service") return EXIT_CODES.service_failed;
  return EXIT_CODES.verify_failed;
}

export function createInstallResult({ status, phase, ...details }) {
  if (!new Set(["ready", "needs_user_action", "failed"]).has(status)) {
    throw new TypeError(`Unsupported install status: ${String(status)}`);
  }

  const safe = sanitizeInstallOutput(details);
  return {
    schema_version: 1,
    status,
    phase,
    ...safe,
    exit_code: exitCodeFor(status, phase),
  };
}
