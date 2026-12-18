import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { scanSensitiveContent } from "./sensitive-scan.js";
import { verifyBuildSummary } from "./build-identity.js";
import { ONLINE_USER_LAUNCHERS } from "./bundle-layout.js";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function assertVersion(value, label) {
  if (!VERSION_PATTERN.test(String(value || ""))) throw new Error(`RELEASE_BOUNDARY_FAILED: ${label} is invalid`);
  return String(value);
}

export function releaseArtifactFileNames({ name = "zymail", version } = {}) {
  if (!NAME_PATTERN.test(String(name || ""))) throw new Error("RELEASE_BOUNDARY_FAILED: package name is invalid");
  const safeVersion = assertVersion(version, "version");
  return [
    `${name}-${safeVersion}.tgz`,
    `${name}-${safeVersion}-macos-linux.tar.gz`,
    `${name}-${safeVersion}-windows.zip`,
    `${name}-${safeVersion}-source.tar.gz`,
    "release-manifest.json",
    "SHA256SUMS",
  ];
}

export function isReleaseArtifactFile(name, packageName) {
  if (name === "release-manifest.json" || name === "SHA256SUMS") return true;
  const escapedName = String(packageName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const version = "\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?";
  return new RegExp(`^${escapedName}-${version}(?:\\.tgz|-macos-linux\\.tar\\.gz|-windows\\.zip|-source\\.tar\\.gz)$`).test(name);
}

function readManifest(root) {
  const path = join(root, "release-manifest.json");
  if (!existsSync(path)) throw new Error("RELEASE_BOUNDARY_FAILED: release manifest is missing");
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("RELEASE_BOUNDARY_FAILED: release manifest is invalid"); }
}

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function assertLauncherDirectory(path) {
  const names = Object.values(ONLINE_USER_LAUNCHERS);
  const entries = readdirSync(path, { withFileTypes: true }).filter(({ name }) => name !== ".DS_Store");
  if (entries.length !== names.length || entries.some((entry) => !entry.isFile() || !names.includes(entry.name))) {
    throw new Error("RELEASE_BOUNDARY_FAILED: launcher directory must contain both standalone installation scripts");
  }
}

/**
 * The release manifest must say which commit and which schema contract it was
 * cut from.
 *
 * A checksum manifest already proves the artifacts were not altered after
 * they were produced; it cannot say what they are. Without this block a
 * bundle is verifiable and still anonymous, and the first question in an
 * upgrade bug report has nothing to answer it. The field is required rather
 * than optional because an identity nobody checks is decoration.
 */
function assertBuildSummary(build, version) {
  if (!build || typeof build !== "object" || Array.isArray(build)) {
    throw new Error("RELEASE_BOUNDARY_FAILED: release manifest has no build identity");
  }
  if (typeof build.source_revision === "string" && !/^[0-9a-f]{40,64}$/.test(build.source_revision)) {
    throw new Error("RELEASE_BOUNDARY_FAILED: build identity values are invalid");
  }
  try { verifyBuildSummary(build, { version }); }
  catch (error) {
    const kind = /fields are invalid/.test(error.message) ? "fields" : "values";
    throw new Error(`RELEASE_BOUNDARY_FAILED: build identity ${kind} are invalid`);
  }
  return build;
}

/**
 * Validate the exact release directory consumed by CI and distribution tooling.
 * Unknown files are rejected so an unapproved package cannot be silently carried
 * along by a broad artifact upload.
 */
export function assertReleaseDirectory({ distDir, name = null, version = null, allowLaunchers = false } = {}) {
  const root = resolve(distDir || "");
  const manifest = readManifest(root);
  if (manifest.schema_version !== 2) {
    throw new Error("RELEASE_BOUNDARY_FAILED: new release manifest must bind upgrade capability");
  }
  const expected = releaseArtifactFileNames({ name: name || manifest.name, version: version || manifest.version });
  const expectedSet = new Set(expected);
  let entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.name !== ".DS_Store");
  const launchers = allowLaunchers && entries.find((entry) => entry.name === "launchers" && entry.isDirectory());
  if (launchers) {
    assertLauncherDirectory(join(root, launchers.name));
    entries = entries.filter((entry) => entry !== launchers);
  }
  const actual = entries.map((entry) => entry.name).sort();
  const regularFiles = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const unknown = actual.filter((file) => !expectedSet.has(file));
  const missing = expected.filter((file) => !regularFiles.has(file));
  if (unknown.length || missing.length) {
    throw new Error(`RELEASE_BOUNDARY_FAILED: release directory has ${unknown.length} unknown and ${missing.length} missing file(s)`);
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== 4) {
    throw new Error("RELEASE_BOUNDARY_FAILED: release artifact manifest is incomplete");
  }
  assertBuildSummary(manifest.build, manifest.version);
  const manifestArtifacts = manifest.artifacts.map((artifact) => artifact?.file).sort();
  const expectedArtifacts = expected.slice(0, 4).sort();
  if (JSON.stringify(manifestArtifacts) !== JSON.stringify(expectedArtifacts)) {
    throw new Error("RELEASE_BOUNDARY_FAILED: manifest contains an unregistered artifact");
  }
  for (const artifact of manifest.artifacts) {
    if (!artifact || Object.keys(artifact).some((key) => !new Set(["file", "bytes", "sha256"]).has(key))
      || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0
      || typeof artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(artifact.sha256)) {
      throw new Error("RELEASE_BOUNDARY_FAILED: release artifact metadata is invalid");
    }
    const artifactPath = join(root, artifact.file);
    if (artifact.bytes !== lstatSync(artifactPath).size || artifact.sha256.toLowerCase() !== sha256(artifactPath)) {
      throw new Error("RELEASE_BOUNDARY_FAILED: release artifact metadata does not match its file");
    }
  }
  const checksums = readFileSync(join(root, "SHA256SUMS"), "utf8").trim().split(/\r?\n/).filter(Boolean);
  const checksumFiles = new Set();
  if (checksums.length !== expected.length - 1 || checksums.some((line) => {
    const match = line.trim().match(/^([a-f0-9]{64})  (\S+)$/i);
    const digest = match?.[1];
    const file = match?.[2];
    checksumFiles.add(file);
    return !expectedSet.has(file) || file === "SHA256SUMS" || !/^[a-f0-9]{64}$/i.test(digest) || sha256(join(root, file)) !== digest;
  })) {
    throw new Error("RELEASE_BOUNDARY_FAILED: release checksum manifest is invalid");
  }
  for (const file of expected.filter((item) => item !== "SHA256SUMS")) {
    if (!checksumFiles.has(file)) throw new Error("RELEASE_BOUNDARY_FAILED: release checksum manifest is incomplete");
  }
  const sensitive = scanSensitiveContent(root, { ignoredPrefixes: [] });
  if (sensitive.length) throw new Error("RELEASE_BOUNDARY_FAILED: release contains sensitive text");
  return { ok: true, files: expected, manifest };
}

export function releaseArtifactFilePaths(options = {}) {
  const checked = assertReleaseDirectory(options);
  return checked.files.map((file) => join(resolve(options.distDir || ""), file));
}
