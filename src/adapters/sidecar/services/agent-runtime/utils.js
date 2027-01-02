/**
 * Shared helpers for Agent Handoff runtime drivers and policy enforcement.
 */

export const OUTDATED_BINARY_RE = /unknown (?:option|flag|command|subcommand)|unrecognized (?:option|argument|subcommand)|invalid (?:option|subcommand)|does not support.*acp|not supported by this binary/i;

export const AUTH_REQUIRED_RE = /unauthorized|not logged in|authentication|login required|api key|invalid_api_key|please run.*login|\b401\b/i;

export function truncateByCodePoints(text, maxChars) {
  const str = String(text ?? "");
  if (maxChars <= 0) return "";
  if (str.length <= maxChars) return str;
  const codePoints = Array.from(str);
  if (codePoints.length <= maxChars) return str;
  return codePoints.slice(0, maxChars).join("");
}

export function isHighSurrogateCodeUnit(codeUnit) {
  return codeUnit >= 0xD800 && codeUnit <= 0xDBFF;
}

export function isCommandResultEnvelope(parsed) {
  return Boolean(
    parsed
    && typeof parsed === "object"
    && !Array.isArray(parsed)
    && (
      (parsed.schema_version === 1 && parsed.product === "zy-mail")
      || parsed.schema_version === "command-result-v1"
    ),
  );
}

/**
 * Extract a Zy-Mail `command-result-v1` (or `schema_version: 1, product: "zy-mail"`)
 * envelope from a tool output object or JSON stdout string.
 */
export function normalizeCommandResultEnvelope(rawOutput) {
  if (!rawOutput) return null;
  if (isCommandResultEnvelope(rawOutput)) {
    return rawOutput;
  }
  const textCandidate = typeof rawOutput === "string"
    ? rawOutput
    : (typeof rawOutput.stdout === "string" ? rawOutput.stdout : null);
  if (!textCandidate) return null;
  const trimmed = textCandidate.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (isCommandResultEnvelope(parsed)) {
      return parsed;
    }
  } catch {
    // Not a JSON command result envelope.
  }
  return null;
}
