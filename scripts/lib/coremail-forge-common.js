import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";

export const SHA256 = /^[0-9a-f]{64}$/;
export const GIT_REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const VERSION = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const SPKI_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----(?:\r?\n)?$/;

export class CoremailForgeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function requireCondition(condition, code) {
  if (!condition) throw new CoremailForgeError(code);
}

export function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

export function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function exactFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

export function safeName(value) {
  return matches(value, /^[A-Za-z0-9_](?:[A-Za-z0-9_.+-]{0,126}[A-Za-z0-9_+-])?$/)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const parts = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export async function readBoundedFile(path, maxBytes = MAX_JSON_BYTES) {
  const info = await lstat(path);
  requireCondition(info.isFile() && info.size > 0 && info.size <= maxBytes, "FILE_INVALID");
  const data = await readFile(path);
  requireCondition(data.length === info.size, "FILE_INVALID");
  return data;
}

export async function readJsonFile(path, maxBytes = MAX_JSON_BYTES) {
  const data = await readBoundedFile(path, maxBytes);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
}

export async function measureFile(path, expectedBytes = Number.MAX_SAFE_INTEGER, { signal } = {}) {
  signal?.throwIfAborted();
  const info = await lstat(path);
  requireCondition(info.isFile() && info.size > 0 && info.size <= expectedBytes, "FILE_INVALID");
  const hash = createHash("sha256");
  let bytes = 0;
  signal?.throwIfAborted();
  for await (const chunk of createReadStream(path, { signal })) {
    bytes += chunk.length;
    requireCondition(bytes <= info.size, "FILE_INVALID");
    hash.update(chunk);
  }
  requireCondition(bytes === info.size, "FILE_INVALID");
  return { bytes, sha256: hash.digest("hex") };
}
