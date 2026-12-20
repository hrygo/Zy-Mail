/**
 * Canonical JSON + domain-separated hashing rules (pure domain helper).
 * A pure Node built-in is the only dependency allowed here.
 */
import { createHash } from "node:crypto";

function normalizeString(value) {
  return value.replace(/\r\n?/g, "\n");
}

function stableValue(value, seen = new Set()) {
  if (typeof value === "string") return normalizeString(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON cannot contain non-finite numbers");
    return value;
  }
  if (typeof value === "bigint") throw new TypeError("Canonical JSON cannot contain bigint values");
  if (value === null || typeof value === "boolean") return value;
  if (value === undefined) throw new TypeError("Canonical JSON cannot contain undefined values");
  if (seen.has(value)) throw new TypeError("Canonical JSON cannot contain cycles");

  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => stableValue(item, seen));
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) return value.toString("base64url");
    if (typeof value !== "object") throw new TypeError("Canonical JSON only supports JSON values");

    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key], seen)]),
    );
  } finally {
    seen.delete(value);
  }
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

export function canonicalJson(value) {
  return stableStringify(value);
}

export function hashBytes(domain, schemaVersion, bytes) {
  if (typeof domain !== "string" || !/^[a-z][a-z0-9._-]*$/.test(domain)) {
    throw new TypeError("Invalid hash domain");
  }
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new TypeError("Invalid canonicalization version");
  }
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const prefix = Buffer.from(`${domain}\0${schemaVersion}\0`, "utf8");
  return `sha256:${createHash("sha256").update(prefix).update(payload).digest("hex")}`;
}

export function hashCanonical(domain, schemaVersion, value) {
  return hashBytes(domain, schemaVersion, Buffer.from(stableStringify(value), "utf8"));
}

export function hashExcerpt(text, start = 0, end = text?.length, schemaVersion = 1) {
  if (typeof text !== "string" || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) {
    throw new TypeError("Invalid evidence excerpt range");
  }
  return hashBytes("evidence-excerpt", schemaVersion, Buffer.from(normalizeString(text.slice(start, end)), "utf8"));
}
