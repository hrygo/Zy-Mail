import { readdirSync, existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

function safeDirectory(root) {
  if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0")) {
    throw new TypeError("Legacy Markdown directory must be an absolute safe path");
  }
  return resolve(root);
}

/**
 * Read only the names of legacy staged Markdown artifacts. The adapter never
 * makes the presence of Markdown a prerequisite for other delivery jobs.
 */
export function createLegacyMarkdownAdapter({ outputDir, snapshotPath = null, fsImpl = {} } = {}) {
  const exists = fsImpl.existsSync || existsSync;
  const readDirectory = fsImpl.readdirSync || readdirSync;
  const root = safeDirectory(outputDir);
  const snapshot = snapshotPath === null ? null : safeDirectory(snapshotPath);

  return Object.freeze({
    inspect() {
      if (!exists(root)) return { available: false, files: [], reason_code: "NO_STAGED_MARKDOWN" };
      let names;
      try {
        names = readDirectory(root, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
          .map((entry) => entry.name)
          .sort();
      } catch {
        return { available: false, files: [], reason_code: "LEGACY_MARKDOWN_UNREADABLE" };
      }
      return {
        available: names.length > 0,
        files: names,
        reason_code: names.length > 0 ? null : "NO_STAGED_MARKDOWN",
        snapshot_available: snapshot ? Boolean(exists(snapshot)) : null,
      };
    },
  });
}

export function legacyMarkdownAdapter(options) {
  return createLegacyMarkdownAdapter(options).inspect();
}
