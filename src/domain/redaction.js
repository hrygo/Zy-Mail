/**
 * Pure text redaction for user-facing diagnostics. Zero I/O, zero config.
 * The legacy `src/install/result.js` re-exports this so the historical
 * import sites keep the exact same behaviour.
 */
export function redactText(value) {
  return String(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(password|passwd|secret|token|cookie|string|cookieString|sid|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/:\/\/[^/\s:@]+:[^@\s/]+@/g, "://[redacted]@");
}
