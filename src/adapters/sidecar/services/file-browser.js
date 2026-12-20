import {
  existsSync,
  readdirSync,
  realpathSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { effectivePreviewKind, safeFileName, sniffMime } from "./attachment-reader.js";

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

const MIME_BY_EXT = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".json": "application/json",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
};

function fileError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isInside(root, target) {
  const pathFromRoot = relative(root, target);
  return pathFromRoot === "" || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot));
}

function toWebPath(path) {
  return path.split(sep).join("/");
}

function previewKindFor(path) {
  const ext = extname(path).toLowerCase();
  try {
    return effectivePreviewKind(path, MIME_BY_EXT[ext] || "", path);
  } catch {
    return "none";
  }
}

export function createFileBrowser({ roots, maxBytes = MAX_TEXT_BYTES }) {
  const configuredRoots = new Map(roots.map((root) => [root.id, root]));

  function resolveRoot(id) {
    const root = configuredRoots.get(id);
    if (!root) throw fileError("UNKNOWN_ROOT", "Unknown local file root");
    if (!existsSync(root.path)) throw fileError("ROOT_UNAVAILABLE", "Configured local file root is unavailable");
    return { ...root, realPath: realpathSync(root.path) };
  }

  function resolveTarget(root, requestedPath = "") {
    if (typeof requestedPath !== "string") throw fileError("INVALID_PATH", "File path must be a string");
    if (requestedPath.split(/[\\/]+/).some((part) => part.startsWith(".") && part !== "." && part !== "..")) {
      throw fileError("INVALID_PATH", "Hidden files are not available");
    }
    const candidate = resolve(root.realPath, requestedPath);
    if (!isInside(root.realPath, candidate)) throw fileError("OUTSIDE_ROOT", "Path is outside the configured root");
    if (!existsSync(candidate)) throw fileError("NOT_FOUND", "Local file was not found");
    const realPath = realpathSync(candidate);
    if (!isInside(root.realPath, realPath)) throw fileError("OUTSIDE_ROOT", "Resolved path is outside the configured root");
    return realPath;
  }

  function metadataFor(root, realPath) {
    const stat = statSync(realPath);
    const relativePath = toWebPath(relative(root.realPath, realPath));
    const previewKind = previewKindFor(realPath);
    const previewAvailable = previewKind !== "none"
      && (previewKind !== "text" || stat.size <= maxBytes);
    return {
      name: basename(realPath),
      path: relativePath,
      type: "file",
      size: stat.size,
      previewKind,
      previewAvailable,
      downloadable: true,
      contentUrl: previewAvailable
        ? `/api/files/content?root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(relativePath)}`
        : undefined,
      downloadUrl: `/api/files/content?root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(relativePath)}&download=1`,
    };
  }

  function entryFor(root, name) {
    const candidate = resolve(root.realPath, name);
    try {
      const realPath = realpathSync(candidate);
      if (!isInside(root.realPath, realPath)) return null;
      const stat = statSync(realPath);
      if (stat.isDirectory()) return { name: basename(name), path: toWebPath(relative(root.realPath, realPath)), type: "directory" };
      if (stat.isFile()) return metadataFor(root, realPath);
      return null;
    } catch {
      return null;
    }
  }

  return {
    listRoots() {
      return roots.map((root) => {
        const result = { id: root.id, label: root.label, available: existsSync(root.path) };
        if (root.description) result.description = root.description;
        return result;
      });
    },
    browse({ root: rootId, path = "" }) {
      const root = resolveRoot(rootId);
      const target = resolveTarget(root, path);
      const stat = statSync(target);
      const relativePath = toWebPath(relative(root.realPath, target));
      if (stat.isDirectory()) {
        const entries = readdirSync(target)
          .filter((name) => !name.startsWith("."))
          .map((name) => entryFor(root, relativePath ? `${relativePath}/${name}` : name))
          .filter(Boolean)
          .sort((left, right) => left.type.localeCompare(right.type) || left.name.localeCompare(right.name));
        return { type: "directory", path: relativePath, entries };
      }
      if (!stat.isFile()) throw fileError("UNSUPPORTED_FILE", "Only regular local files are available");
      const metadata = metadataFor(root, target);
      if (metadata.previewKind !== "text" || !metadata.previewAvailable) return { ...metadata, path: relativePath };
      return { ...metadata, path: relativePath, content: readFileSync(target, "utf8") };
    },
    readContent({ root: rootId, path = "", download = false }) {
      const root = resolveRoot(rootId);
      const target = resolveTarget(root, path);
      const stat = statSync(target);
      if (!stat.isFile()) throw fileError("UNSUPPORTED_FILE", "Only regular local files are available");
      const metadata = metadataFor(root, target);
      if (!download && metadata.previewKind === "none") throw fileError("UNSUPPORTED_FILE", "This file is available for download only");
      // Preview is size-limited; downloads are not.
      if (!download && metadata.previewKind === "text" && !metadata.previewAvailable) throw fileError("FILE_TOO_LARGE", "Local text file exceeds the WebUI size limit");
      const ext = extname(target).toLowerCase();
      const buffer = readFileSync(target);
      const sniffed = sniffMime(buffer);
      const contentType = metadata.previewKind === "image"
          ? sniffed || "application/octet-stream"
          : metadata.previewKind === "text"
            ? "text/plain; charset=utf-8"
            : "application/octet-stream";
      return {
        buffer,
        contentType,
        filename: safeFileName(basename(target)),
        previewKind: metadata.previewKind,
        relativePath: metadata.path,
      };
    },
  };
}
