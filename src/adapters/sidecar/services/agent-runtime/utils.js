import { realpathSync } from "node:fs";

import { redactText } from "../../../../domain/redaction.js";

/**
 * Shared helpers for Agent Handoff runtime drivers and policy enforcement.
 */

export const OUTDATED_BINARY_RE = /unknown (?:option|flag|command|subcommand)|unrecognized (?:option|argument|subcommand)|invalid (?:option|subcommand)|does not support.*acp|not supported by this binary/i;

export const AUTH_REQUIRED_RE = /unauthorized|not logged in|authentication|login required|api key|invalid_api_key|please run.*login|\b401\b/i;

const SECRET_TOKEN_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

const PROXY_USERINFO_RE = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

export function truncateByCodePoints(text, maxChars) {
  const str = String(text ?? "");
  if (maxChars <= 0) return "";
  if (str.length <= maxChars) return str;
  const codePoints = Array.from(str);
  if (codePoints.length <= maxChars) return str;
  return codePoints.slice(0, maxChars).join("");
}

function redactHomePathPrefix(text, home) {
  if (typeof text !== "string" || !text) return "";
  if (!home || typeof home !== "string") return text;

  const variants = new Set();
  const addHomeVariants = (raw) => {
    const normalized = String(raw || "").replace(/[\\/]+$/u, "");
    if (!normalized) return;
    variants.add(normalized);
    if (normalized.includes("\\")) {
      variants.add(normalized.replace(/\\/g, "/"));
      variants.add(normalized.replace(/\\/g, "\\\\"));
    }
  };

  const normalizedHome = home.replace(/[\\/]+$/u, "");
  if (normalizedHome) {
    addHomeVariants(normalizedHome);
    try {
      const realHome = realpathSync(normalizedHome).replace(/[\\/]+$/u, "");
      if (realHome) addHomeVariants(realHome);
    } catch {
      // Ignore if home does not exist yet.
    }
  }

  const caseInsensitive = process.platform === "win32" || normalizedHome.includes("\\");
  const flags = caseInsensitive ? "gi" : "g";

  let output = text;
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  for (const prefix of sorted) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${escaped}(?=$|[\\\\/\\s:'"\\)\\],;])`, flags);
    output = output.replace(re, "~");
  }
  return output;
}

export function sanitizeDisplayText(text, { home = "", maxChars = undefined } = {}) {
  const withHomeRedacted = home ? redactHomePathPrefix(String(text ?? ""), home) : String(text ?? "");
  const withProxyRedacted = withHomeRedacted.replace(PROXY_USERINFO_RE, "$1[REDACTED]@");
  const redacted = redactText(withProxyRedacted).replace(SECRET_TOKEN_RE, "[redacted]");
  return typeof maxChars === "number" ? truncateByCodePoints(redacted, maxChars) : redacted;
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const isValidTokenCount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const inputTokens = isValidTokenCount(raw.input_tokens)
    ? raw.input_tokens
    : (isValidTokenCount(raw.inputTokens) ? raw.inputTokens : undefined);
  const outputTokens = isValidTokenCount(raw.output_tokens)
    ? raw.output_tokens
    : (isValidTokenCount(raw.outputTokens) ? raw.outputTokens : undefined);
  let totalTokens = isValidTokenCount(raw.total_tokens)
    ? raw.total_tokens
    : (isValidTokenCount(raw.totalTokens) ? raw.totalTokens : undefined);
  if (totalTokens === undefined && inputTokens !== undefined && outputTokens !== undefined) {
    totalTokens = inputTokens + outputTokens;
  }
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return null;
  }
  const usage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  return usage;
}

export function sanitizeToolTitle(title, { home = "", maxChars = 240 } = {}) {
  const text = typeof title === "string" && title.trim().length > 0
    ? title.trim()
    : "Tool call";
  return sanitizeDisplayText(text, { home, maxChars });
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
