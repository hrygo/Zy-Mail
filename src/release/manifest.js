import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseBuildSummary } from "./build-info.js";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONTRACT_VERSION_PATTERN = /^\d+\.\d+$/;
const EXCLUDED_DIRECTORIES = new Set([".git", ".worktrees", "node_modules", "dist"]);
// OS bookkeeping files appear in any folder a human has opened: Explorer writes
// desktop.ini, Finder writes .DS_Store, archivers write ._*. None of them is
// part of the release and none of them should stop an install.
const EXCLUDED_FILES = new Set(["release-manifest.json", ".DS_Store", "Thumbs.db", "desktop.ini"]);
// The optional Chromium offline bundle is a separate, opt-in file an operator
// drops into the release directory (usually packages/). It is not part of the
// signed manifest, and reading its ~250 MiB into memory just to hash it on
// every install is pure cost. Excluding it also means adding the bundle to an
// already verified release does not turn into RELEASE_MANIFEST_MISMATCH.
const OPTIONAL_CHROMIUM_BUNDLE = /^zymail-[0-9A-Za-z.+-]+-chromium-[0-9A-Za-z.-]+\.tgz(?:\.sha256)?$/;
const isExcludedFile = (name) => EXCLUDED_FILES.has(name)
  || name.startsWith("._")
  || OPTIONAL_CHROMIUM_BUNDLE.test(name);
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

function safePath(value) {
  const path = String(value || "");
  if (!path || path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw new Error(`RELEASE_MANIFEST_INVALID: unsafe path ${path || "<empty>"}`);
  const normalized = path.split("/");
  if (normalized.some((part) => part === ".." || part === "")) throw new Error(`RELEASE_MANIFEST_INVALID: unsafe path ${path}`);
  return normalized.join("/");
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function releaseFiles(root, current = root, result = []) {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((left, right) => compareText(left.name, right.name))) {
    if (current === root && EXCLUDED_DIRECTORIES.has(entry.name)) continue;
    if (isExcludedFile(entry.name)) continue;
    const absolute = join(current, entry.name);
    const rel = relative(root, absolute).split(sep).join("/");
    safePath(rel);
    if (entry.isSymbolicLink()) throw new Error(`RELEASE_MANIFEST_INVALID: symlink is not a release file ${rel}`);
    if (entry.isDirectory()) releaseFiles(root, absolute, result);
    else if (entry.isFile()) result.push({ path: rel, bytes: lstatSync(absolute).size, sha256: hashFile(absolute) });
  }
  return result.sort((left, right) => compareText(left.path, right.path));
}

function version(value, name) {
  if (!VERSION_PATTERN.test(String(value || ""))) throw new Error(`RELEASE_MANIFEST_INVALID: ${name} is invalid`);
  return value;
}

export function buildReleaseManifest({
  cliVersion,
  skillVersion,
  contractVersion,
  minimumCliVersion = cliVersion,
  root,
  build = null,
} = {}) {
  if (!root || !existsSync(root)) throw new Error("RELEASE_MANIFEST_INVALID: release root is missing");
  const absoluteRoot = resolve(root);
  if (!CONTRACT_VERSION_PATTERN.test(String(contractVersion || ""))) {
    throw new Error("RELEASE_MANIFEST_INVALID: contractVersion is invalid");
  }
  return {
    schema_version: build ? 2 : 1,
    product: "zy-mail",
    cli_version: version(cliVersion, "cliVersion"),
    skill_version: version(skillVersion, "skillVersion"),
    contract_version: String(contractVersion),
    minimum_cli_version: version(minimumCliVersion, "minimumCliVersion"),
    ...(build ? { build: parseBuildSummary(build, { version: cliVersion }) } : {}),
    files: releaseFiles(absoluteRoot),
  };
}

export function verifyReleaseManifest({ root, manifest, allowedExtraPaths = [] } = {}) {
  const mismatches = [];
  if (!manifest || ![1, 2].includes(manifest.schema_version) || manifest.product !== "zy-mail" || !Array.isArray(manifest.files)) {
    return { ok: false, mismatches: [{ type: "manifest", message: "invalid release manifest" }] };
  }
  if (!VERSION_PATTERN.test(String(manifest.cli_version || ""))) mismatches.push({ type: "metadata", field: "cli_version" });
  if (!VERSION_PATTERN.test(String(manifest.skill_version || ""))) mismatches.push({ type: "metadata", field: "skill_version" });
  if (!VERSION_PATTERN.test(String(manifest.minimum_cli_version || ""))) mismatches.push({ type: "metadata", field: "minimum_cli_version" });
  if (!CONTRACT_VERSION_PATTERN.test(String(manifest.contract_version || ""))) mismatches.push({ type: "metadata", field: "contract_version" });
  if (manifest.schema_version === 2) {
    try { parseBuildSummary(manifest.build, { version: manifest.cli_version }); }
    catch { mismatches.push({ type: "metadata", field: "build" }); }
  } else if (manifest.build) mismatches.push({ type: "metadata", field: "historical_build_claim" });
  const declared = new Map();
  const allowedExtras = new Set();
  for (const value of allowedExtraPaths) {
    try { allowedExtras.add(safePath(value)); }
    catch (error) { mismatches.push({ type: "unsafe", path: value || "", message: error.message }); }
  }
  for (const entry of manifest.files) {
    try {
      const path = safePath(entry.path);
      if (declared.has(path)) {
        mismatches.push({ type: "duplicate", path });
        continue;
      }
      declared.set(path, entry);
    } catch (error) {
      mismatches.push({ type: "unsafe", path: entry?.path || "", message: error.message });
    }
  }
  let actual = [];
  try { actual = releaseFiles(resolve(root)); }
  catch (error) { mismatches.push({ type: "root", message: error.message }); }
  const actualMap = new Map(actual.map((entry) => [entry.path, entry]));
  for (const [path, expected] of declared) {
    const found = actualMap.get(path);
    if (!found) mismatches.push({ type: "missing", path });
    else {
      if (found.bytes !== expected.bytes) mismatches.push({ type: "bytes", path, expected: expected.bytes, actual: found.bytes });
      if (found.sha256 !== expected.sha256) mismatches.push({ type: "hash", path });
    }
  }
  for (const path of actualMap.keys()) {
    if (!declared.has(path) && !allowedExtras.has(path)) mismatches.push({ type: "extra", path });
  }
  return { ok: mismatches.length === 0, mismatches };
}

export { safePath };
