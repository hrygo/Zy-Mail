import { lstatSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";

import { comparePolicyVersions } from "./version.js";

const PACKAGE_NAME_PATTERN = /^zymail-private-policy-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\.zip$/;

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

/**
 * Discover only the fixed private-package filename next to a public bundle.
 * No home-directory recursion or fuzzy filename matching is performed.
 */
export function discoverPrivatePolicyPackage({ packageRoots = [], explicitPath = "" } = {}) {
  if (explicitPath) {
    const path = resolve(explicitPath);
    const match = basename(path).match(PACKAGE_NAME_PATTERN);
    return regularFile(path)
      ? { status: "found", packagePath: path, version: match?.[1] || null, source: "explicit" }
      : { status: "unavailable", source: "explicit" };
  }

  const candidates = [];
  for (const rootValue of [...new Set(packageRoots.filter(Boolean).map((value) => resolve(value)))]) {
    let entries;
    try { entries = readdirSync(rootValue, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(PACKAGE_NAME_PATTERN);
      if (!match) continue;
      const path = resolve(rootValue, entry.name);
      if (regularFile(path)) candidates.push({ path, version: match[1] });
    }
  }
  candidates.sort((left, right) => comparePolicyVersions(right.version, left.version) || left.path.localeCompare(right.path));
  if (!candidates.length) return { status: "unavailable", source: "side-by-side" };
  return { status: "found", packagePath: candidates[0].path, version: candidates[0].version, source: "side-by-side" };
}

export function isPrivatePolicyPackageName(value) {
  return PACKAGE_NAME_PATTERN.test(basename(String(value || "")));
}
