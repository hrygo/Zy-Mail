/**
 * Self-contained offline runtime bundles.
 *
 * A bundle is a deterministic gzip-compressed ustar archive that expands to a
 * complete `node_modules` tree. It is built on a machine that already has the
 * production dependencies, then installed on a machine with no npm registry
 * access: the installer never spawns npm, never resolves an executable and
 * never touches the network.
 *
 * The format is deliberately small and strict:
 *   - only regular files under `node_modules/` (no symlinks, no hardlinks,
 *     no device nodes, no PAX/GNU extension headers);
 *   - one `offline-manifest.json` at the archive root listing every file with
 *     its byte length and sha256;
 *   - fixed uid/gid/mtime so two builds of the same tree are byte-identical.
 *
 * All path names are validated before anything is written to disk. The same
 * encoder/decoder pair is used by the build script and the runtime installer,
 * so a bundle that could not be read back is rejected at build time.
 */
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { validateRecipientPolicyDocument } from "../policy/recipient-policy.js";
import { validateProductProfileDocument } from "../product-profile.js";

export const OFFLINE_MANIFEST_ENTRY = "offline-manifest.json";
export const OFFLINE_SCHEMA_VERSION = 1;
export const OFFLINE_PRODUCT = "zymail";
export const OFFLINE_ENTRY = "node_modules/zymail/bin/zy-mail.js";
export const OFFLINE_POLICY_DEFAULT_FILES = Object.freeze({
  profile: "node_modules/zymail/policies/product-profile.json",
  policy: "node_modules/zymail/policies/recipient-policy.json",
});
export const OFFLINE_REQUIRED_FILES = Object.freeze([
  "node_modules/zymail/package.json",
  "node_modules/zymail/bin/zy-mail.js",
  "node_modules/zymail/skill/SKILL.md",
  "node_modules/zymail/webui/dist/index.html",
]);

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_POLICY_DEFAULT_BYTES = 64 * 1024;
const MAX_ENTRIES = 30_000;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const BLOCK = 512;

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function octalText(value, digits) {
  const text = Math.max(0, Math.floor(value)).toString(8).padStart(digits, "0");
  if (text.length > digits) throw new Error("OFFLINE_ARCHIVE_INVALID: tar field overflow");
  return text;
}

function zeroBlock() {
  return Buffer.alloc(BLOCK);
}

/** Errors crossing the `installRuntime` boundary keep their control code. */
function offlineFailure(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** Split a long path into ustar `prefix` / `name` without losing a byte. */
function splitUstarPath(path) {
  if (Buffer.byteLength(path, "utf8") <= 100) return { name: path, prefix: "" };
  for (let index = path.length - 1; index > 0; index -= 1) {
    if (path[index] !== "/") continue;
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  return null;
}

export function encodeUstarFileHeader({ path, bytes, mode }) {
  const split = splitUstarPath(path);
  if (split === null) throw new Error(`OFFLINE_ARCHIVE_INVALID: path is too long: ${path}`);
  const header = zeroBlock();
  header.write(split.name, 0, 100, "utf8");
  header.write(`${octalText(mode & 0o777, 7)}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${octalText(bytes, 11)}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header[156] = 0x30; // regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(split.prefix, 345, 155, "utf8");
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  header.write(`${octalText(sum, 6)}\0 `, 148, 8, "ascii");
  return header;
}

/**
 * Encode `{ path, content, mode }` entries as a gzip-compressed ustar archive.
 * Entries are written in the order given; callers sort them for reproducibility.
 */
export function encodeOfflineArchive(entries) {
  const chunks = [];
  let total = 0;
  let count = 0;
  for (const entry of entries) {
    count += 1;
    if (count > MAX_ENTRIES) throw new Error("OFFLINE_ARCHIVE_INVALID: too many files");
    if (typeof entry?.path !== "string" || !Buffer.isBuffer(entry?.content)) {
      throw new Error("OFFLINE_ARCHIVE_INVALID: every entry needs a path and a Buffer");
    }
    const path = safeOfflinePath(entry.path);
    if (path === null) throw new Error(`OFFLINE_ARCHIVE_INVALID: unsafe path: ${entry.path}`);
    if (entry.content.length > MAX_FILE_BYTES) throw new Error("OFFLINE_ARCHIVE_INVALID: file exceeds the size limit");
    total += entry.content.length;
    if (total > MAX_EXPANDED_BYTES) throw new Error("OFFLINE_ARCHIVE_INVALID: archive exceeds the expanded size limit");
    const padding = (BLOCK - (entry.content.length % BLOCK)) % BLOCK;
    chunks.push(encodeUstarFileHeader({ path, bytes: entry.content.length, mode: entry.mode ?? 0o644 }));
    chunks.push(entry.content);
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

/**
 * Reject anything that could escape the staging directory or become a special
 * file. Only the manifest and regular files under `node_modules/` are legal.
 */
export function safeOfflinePath(path) {
  if (typeof path !== "string" || path === "" || path.includes("\0") || path.includes("\\")) return null;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  if (path.endsWith("/")) path = path.slice(0, -1);
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  const normalized = segments.join("/");
  if (normalized !== OFFLINE_MANIFEST_ENTRY && !normalized.startsWith("node_modules/")) return null;
  return normalized;
}

function parseOctal(buffer) {
  const text = buffer.toString("ascii").replace(/\0.*$/s, "").trim();
  if (text === "" || !/^[0-7]+$/.test(text)) return null;
  return Number.parseInt(text, 8);
}

function nulString(buffer) {
  return buffer.toString("utf8").replace(/\0.*$/s, "");
}

/** Decode an archive into `{ path, content, mode }` entries. Never writes to disk. */
export function decodeOfflineArchive(archive) {
  const buffer = Buffer.isBuffer(archive) ? archive : readFileSync(String(archive));
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error("OFFLINE_PACKAGE_TOO_LARGE: archive exceeds 32 MiB");
  let raw;
  try {
    raw = gunzipSync(buffer, { maxOutputLength: MAX_EXPANDED_BYTES * 2 + 16 * 1024 * 1024 });
  } catch {
    throw new Error("OFFLINE_PACKAGE_INVALID: archive is not a readable gzip stream");
  }
  const entries = [];
  let offset = 0;
  let total = 0;
  let ended = false;
  while (offset + BLOCK <= raw.length) {
    const header = raw.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    let stored = 0;
    for (let index = 0; index < BLOCK; index += 1) {
      stored += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    const expected = parseOctal(header.subarray(148, 156));
    if (expected === null || expected !== stored) throw new Error("OFFLINE_PACKAGE_INVALID: tar header checksum mismatch");
    const size = parseOctal(header.subarray(124, 136));
    if (size === null || size < 0 || size > MAX_FILE_BYTES) throw new Error("OFFLINE_PACKAGE_INVALID: tar entry size is invalid");
    const type = header[156];
    // 0x30 ('0') and 0x00 are both regular files; 0x35 ('5') is a directory
    // and carries no payload. Everything else (links, PAX, GNU extensions) is
    // refused rather than interpreted.
    if (![0x30, 0x00, 0x35].includes(type)) throw new Error("OFFLINE_PACKAGE_INVALID: archive contains an unsupported entry type");
    const prefix = nulString(header.subarray(345, 500));
    const name = nulString(header.subarray(0, 100));
    const path = safeOfflinePath(prefix ? `${prefix}/${name}` : name);
    if (path === null) throw new Error("OFFLINE_PACKAGE_INVALID: archive contains an unsafe path");
    const mode = parseOctal(header.subarray(100, 108)) ?? 0o644;
    const start = offset + BLOCK;
    const end = start + size;
    if (end > raw.length) throw new Error("OFFLINE_PACKAGE_INVALID: archive is truncated");
    if (type !== 0x35) {
      total += size;
      if (total > MAX_EXPANDED_BYTES) throw new Error("OFFLINE_PACKAGE_TOO_LARGE: expanded tree exceeds the size limit");
      entries.push({ path, content: Buffer.from(raw.subarray(start, end)), mode: mode & 0o777 });
      if (entries.length > MAX_ENTRIES) throw new Error("OFFLINE_PACKAGE_TOO_LARGE: too many files");
    }
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!ended && offset < raw.length) throw new Error("OFFLINE_PACKAGE_INVALID: archive has an incomplete header");
  return entries;
}

/** Build the manifest for a set of `{ path, content, mode }` entries. */
export function buildOfflineManifest({ version, files }) {
  if (!VERSION_PATTERN.test(String(version || ""))) throw new Error("OFFLINE_PACKAGE_INVALID: version is not semver");
  const listed = files
    .map((file) => ({
      path: file.path,
      bytes: file.content.length,
      sha256: sha256(file.content),
      mode: (file.mode ?? 0o644) & 0o777,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    schema_version: OFFLINE_SCHEMA_VERSION,
    product: OFFLINE_PRODUCT,
    version: String(version),
    created_by: "zy-mail-offline-bundle",
    entry: OFFLINE_ENTRY,
    required_files: [...OFFLINE_REQUIRED_FILES],
    file_count: listed.length,
    total_bytes: listed.reduce((sum, file) => sum + file.bytes, 0),
    files: listed,
  };
}

/** Encode a complete bundle (manifest + tree) from a directory-independent file list. */
export function createOfflineBundle({ version, files }) {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const manifest = buildOfflineManifest({ version, files: sorted });
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return {
    archive: encodeOfflineArchive([
      ...sorted.map((file) => ({ path: file.path, content: file.content, mode: file.mode })),
      { path: OFFLINE_MANIFEST_ENTRY, content: manifestBuffer, mode: 0o644 },
    ]),
    manifest,
  };
}

/** Verify every declared byte without writing anything. */
export function verifyOfflineArchive(archive, { expectedVersion = null, expectedSha256 = null } = {}) {
  let digest;
  let entries;
  try {
    const bytes = Buffer.isBuffer(archive) ? archive : readFileSync(String(archive));
    if (bytes.length > MAX_ARCHIVE_BYTES) throw offlineFailure("OFFLINE_PACKAGE_TOO_LARGE", "archive exceeds 32 MiB");
    digest = sha256(bytes);
    if (expectedSha256 !== null && digest !== expectedSha256) {
      return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "archive does not match the release digest" };
    }
    entries = decodeOfflineArchive(bytes);
  } catch (error) {
    return { ok: false, code: /TOO_LARGE/.test(String(error?.message)) ? "OFFLINE_PACKAGE_TOO_LARGE" : "OFFLINE_PACKAGE_INVALID", message: String(error?.message || "archive is invalid") };
  }
  const map = new Map();
  for (const entry of entries) {
    if (map.has(entry.path)) return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: `duplicate archive entry: ${entry.path}` };
    map.set(entry.path, entry);
  }
  const manifestEntry = map.get(OFFLINE_MANIFEST_ENTRY);
  if (!manifestEntry) return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest is missing" };
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.content.toString("utf8"));
  } catch {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest is not JSON" };
  }
  if (manifest?.schema_version !== OFFLINE_SCHEMA_VERSION || manifest?.product !== OFFLINE_PRODUCT
    || !VERSION_PATTERN.test(String(manifest?.version || "")) || !Array.isArray(manifest?.files)
    || !Array.isArray(manifest?.required_files) || manifest.entry !== OFFLINE_ENTRY) {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest has an invalid shape" };
  }
  if (expectedVersion !== null && manifest.version !== expectedVersion) {
    return { ok: false, code: "OFFLINE_VERSION_MISMATCH", message: `offline bundle ${manifest.version} does not match the CLI ${expectedVersion}` };
  }
  if (manifest.files.length !== entries.length - 1) {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest does not cover the archive" };
  }
  const declaredPaths = new Set();
  let totalBytes = 0;
  for (const declared of manifest.files) {
    const path = safeOfflinePath(declared?.path);
    if (path === null || path === OFFLINE_MANIFEST_ENTRY) {
      return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest declares an unsafe path" };
    }
    if (declaredPaths.has(path)) return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest repeats a file" };
    declaredPaths.add(path);
    const entry = map.get(path);
    if (!entry) return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: `offline bundle is missing ${path}` };
    if (entry.content.length !== declared.bytes || sha256(entry.content) !== declared.sha256) {
      return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: `offline bundle content changed: ${path}` };
    }
    if (entry.mode !== (declared.mode & 0o777)) {
      return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: `offline bundle mode changed: ${path}` };
    }
    totalBytes += entry.content.length;
  }
  if (totalBytes !== manifest.total_bytes || manifest.file_count !== manifest.files.length) {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "offline manifest totals do not match the archive" };
  }
  for (const required of OFFLINE_REQUIRED_FILES) {
    if (!map.has(required)) return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: `offline bundle is incomplete: ${required}` };
  }
  return {
    ok: true,
    version: manifest.version,
    fileCount: manifest.files.length,
    totalBytes,
    sha256: digest,
    entries,
    manifest,
  };
}

/** Read development defaults from the entries of a verified offline archive. */
export function readOfflinePolicyDefaults(entries) {
  const profileEntry = entries.find(({ path }) => path === OFFLINE_POLICY_DEFAULT_FILES.profile);
  const policyEntry = entries.find(({ path }) => path === OFFLINE_POLICY_DEFAULT_FILES.policy);
  if (!profileEntry && !policyEntry) return null;
  try {
    if (!profileEntry || !policyEntry
      || profileEntry.content.length > MAX_POLICY_DEFAULT_BYTES || policyEntry.content.length > MAX_POLICY_DEFAULT_BYTES) {
      throw new Error();
    }
    const profile = validateProductProfileDocument(JSON.parse(profileEntry.content.toString("utf8")));
    const policy = validateRecipientPolicyDocument(JSON.parse(policyEntry.content.toString("utf8")));
    if (policy.protected_recipients.length !== 0 || policy.expires_at) throw new Error();
    return { profile, policy };
  } catch {
    throw offlineFailure("OFFLINE_PACKAGE_INVALID", "bundled organization defaults are invalid");
  }
}

/** Read and verify a bundle from disk without installing it. */
export function inspectOfflinePackage({ packagePath, expectedVersion = null } = {}) {
  if (typeof packagePath !== "string" || !isAbsolute(packagePath) || !packagePath.endsWith(".tgz")) {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "--package requires an absolute .tgz path" };
  }
  let stat;
  try { stat = statSync(packagePath); } catch {
    return { ok: false, code: "OFFLINE_PACKAGE_MISSING", message: "the offline runtime bundle is not readable" };
  }
  if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) {
    return { ok: false, code: "OFFLINE_PACKAGE_INVALID", message: "the offline runtime bundle is not a valid file" };
  }
  const checked = verifyOfflineArchive(packagePath, { expectedVersion });
  if (!checked.ok) return { ok: false, code: checked.code, message: checked.message };
  return {
    ok: true,
    version: checked.version,
    fileCount: checked.fileCount,
    totalBytes: checked.totalBytes,
    sha256: checked.sha256,
  };
}

/**
 * Expand a verified bundle into a fresh staging directory. This is the entire
 * "install" step for the offline track: no npm, no registry, no subprocess.
 */
export function installOfflinePackage({ stageDir, packagePath, expectedVersion = null } = {}) {
  if (typeof stageDir !== "string" || !isAbsolute(stageDir)) {
    throw offlineFailure("OFFLINE_PACKAGE_INVALID", "staging directory is unavailable");
  }
  const decoded = verifyOfflineArchive(packagePath, { expectedVersion });
  if (!decoded.ok) throw offlineFailure(decoded.code, decoded.message);
  const root = resolve(stageDir);
  mkdirSync(root, { recursive: true });
  for (const entry of decoded.entries) {
    if (entry.path === OFFLINE_MANIFEST_ENTRY) continue;
    const target = resolve(join(root, entry.path));
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw offlineFailure("OFFLINE_PACKAGE_INVALID", "archive entry escapes the staging directory");
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.content, { mode: entry.mode & 0o777 });
  }
  return {
    ok: true,
    offline: true,
    version: decoded.version,
    files: decoded.fileCount,
    bytes: decoded.totalBytes,
    sha256: decoded.sha256,
  };
}
