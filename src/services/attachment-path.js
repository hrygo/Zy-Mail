import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { paths } from "../paths.js";

const ATTACHMENT_PATH_MARKER = "/data/attachments/";

function isInside(root, target) {
  const fromRoot = relative(root, target);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

function pathSegments(value) {
  const normalized = String(value || "").replaceAll("\\", "/");
  if (normalized.includes("\0")) return null;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return segments;
}

function portableAttachmentSuffix(storedPath) {
  const normalized = String(storedPath || "").replaceAll("\\", "/");
  const markerIndex = normalized.toLowerCase().lastIndexOf(ATTACHMENT_PATH_MARKER);
  if (markerIndex < 0) return null;
  return pathSegments(normalized.slice(markerIndex + ATTACHMENT_PATH_MARKER.length));
}

function isWindowsAbsolute(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^(?:\\\\|\/\/)/.test(value);
}

/**
 * Convert a canonical local attachment path to the portable DB representation.
 * Files below paths.attachments are stored with forward-slash relative paths;
 * paths outside that controlled root are rejected. Legacy absolute paths are
 * supported only by resolveStoredAttachmentPath during migration/readback.
 */
export function toStoredAttachmentPath(filePath, { root = paths.attachments } = {}) {
  if (filePath === undefined || filePath === null || String(filePath).trim() === "") return null;
  const value = String(filePath);
  const rootPath = resolve(root);
  let candidate;

  if (isAbsolute(value)) {
    candidate = resolve(value);
  } else if (isWindowsAbsolute(value)) {
    return null;
  } else {
    const segments = pathSegments(value);
    if (!segments) return null;
    candidate = resolve(rootPath, ...segments);
  }

  if (!isInside(rootPath, candidate) || candidate === rootPath) return null;
  return relative(rootPath, candidate).split(sep).join("/");
}

/**
 * Resolve a DB value to a local path using the current attachment root.
 * Relative values are the canonical format. Legacy absolute values under an
 * old ZYMAIL_HOME are mapped by their data/attachments-relative suffix.
 */
export function resolveStoredAttachmentPath(storedPath, { root = paths.attachments } = {}) {
  if (storedPath === undefined || storedPath === null || String(storedPath).trim() === "") return null;
  const value = String(storedPath);
  const rootPath = resolve(root);

  if (!isAbsolute(value) && !isWindowsAbsolute(value)) {
    const segments = pathSegments(value);
    if (!segments) return null;
    const candidate = resolve(rootPath, ...segments);
    return isInside(rootPath, candidate) && candidate !== rootPath ? candidate : null;
  }

  if (isAbsolute(value)) {
    const absolutePath = resolve(value);
    if (isInside(rootPath, absolutePath) && absolutePath !== rootPath) return absolutePath;
  }

  const segments = portableAttachmentSuffix(value);
  if (!segments) return value;
  const candidate = resolve(rootPath, ...segments);
  return isInside(rootPath, candidate) && candidate !== rootPath ? candidate : null;
}

/**
 * Normalize a stored DB attachment path to its canonical root-relative form,
 * returning null when the value is blank or resolves outside the controlled
 * attachment root.
 */
export function toPortableAttachmentPath(storedPath, { root = paths.attachments } = {}) {
  const candidate = resolveStoredAttachmentPath(storedPath, { root });
  return candidate ? toStoredAttachmentPath(candidate, { root }) : null;
}

/**
 * Resolve an existing regular attachment file only when its real path remains
 * inside the configured attachment root. Legacy outside-root paths may still
 * be inspected for migration, but readers/downloaders must never reuse them as
 * an available local binary.
 */
export function resolveExistingAttachmentPath(storedPath, { root = paths.attachments } = {}) {
  const candidate = resolveStoredAttachmentPath(storedPath, { root });
  if (!candidate || !existsSync(candidate) || !existsSync(root)) return null;
  try {
    const realRoot = realpathSync(root);
    const realCandidate = realpathSync(candidate);
    if (!isInside(realRoot, realCandidate) || !statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Idempotently migrate valid attachment rows to root-relative storage.
 * A row is changed only when it resolves to an existing regular file whose
 * real path remains inside the current attachment root. `attachments.size`
 * is not an identity check: Coremail may report transfer-encoded size while
 * the local file contains decoded bytes.
 */
export function normalizeStoredAttachmentPaths(db, { root = paths.attachments } = {}) {
  if (!db || !existsSync(root)) return { checked: 0, normalized: 0 };

  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { checked: 0, normalized: 0 };
  }

  const rows = db.prepare(`
    SELECT id, parsed_path FROM attachments
    WHERE parsed_path IS NOT NULL AND TRIM(parsed_path) <> ''
  `).all();
  const update = db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = ? AND parsed_path = ?");
  let normalized = 0;

  db.transaction(() => {
    for (const row of rows) {
      // Canonical relative rows need no filesystem work on repeated schema
      // initialization; this keeps the migration cheap after its first run.
      if (toStoredAttachmentPath(row.parsed_path, { root }) === row.parsed_path) continue;
      const localPath = resolveStoredAttachmentPath(row.parsed_path, { root });
      if (!localPath || !existsSync(localPath)) continue;
      try {
        const realPath = realpathSync(localPath);
        const fileStat = statSync(realPath);
        if (!isInside(realRoot, realPath) || !fileStat.isFile()) continue;
      } catch {
        continue;
      }

      const storedPath = toStoredAttachmentPath(localPath, { root });
      if (!storedPath || storedPath === row.parsed_path) continue;
      normalized += update.run(storedPath, row.id, row.parsed_path).changes;
    }
  })();

  return { checked: rows.length, normalized };
}

// Backward-compatible name for callers from the first absolute-path repair.
export const repairStaleAttachmentPaths = normalizeStoredAttachmentPaths;
