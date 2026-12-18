import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { BUILD_INFO_FILE, parseBuildInfo } from "../release/build-info.js";
import { PLATFORM_USER_BUNDLE_FILES, UNIX_RELEASE_EXECUTABLE_FILES } from "../release/bundle-layout.js";
import {
  CHANNEL_MANIFEST_FILENAME, CHANNEL_PACKAGE, CHANNEL_SIGNATURE_BYTES, CHANNEL_SIGNATURE_FILENAME,
  MAX_CHANNEL_MANIFEST_BYTES, MAX_CHANNEL_PACKAGE_BYTES, verifyChannelManifest,
} from "../release/channel-manifest.js";
import { verifyReleaseManifest } from "../release/manifest.js";
import {
  MAX_RELEASE_INDEX_BYTES, ONLINE_RELEASE_INDEX_NAME, RELEASE_INDEX_SIGNATURE_BYTES,
  validateReleaseIndex, verifyReleaseIndex,
} from "../release/online-index.js";
import { extractUpdateArchive, MAX_UPDATE_ARCHIVE_BYTES } from "./archive.js";

export const MAX_INDEX_PACKAGE_BYTES = 128 * 1024;
export const PLATFORM_MANIFEST_FILE = "release-manifest.json";
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const NPM_METADATA = "package/package.json";
const INDEX_JSON = "package/release.json";
const INDEX_SIGNATURE = "package/release.sig";
const CHANNEL_JSON = "package/" + CHANNEL_MANIFEST_FILENAME;
const CHANNEL_SIGNATURE = "package/" + CHANNEL_SIGNATURE_FILENAME;
const COMPANION_PAYLOAD = "package/release-payload.tgz";
const INDEX_PATHS = new Set([NPM_METADATA, INDEX_JSON, INDEX_SIGNATURE]);
const CHANNEL_PATHS = new Set([NPM_METADATA, CHANNEL_JSON, CHANNEL_SIGNATURE]);
const COMPANION_PATHS = new Set([NPM_METADATA, COMPANION_PAYLOAD]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function packageError(message, code = "UPDATE_PACKAGE_INVALID") {
  return Object.assign(new Error(message), { code });
}

async function metadataFile(path, maxBytes, signal) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > maxBytes) throw packageError("Package metadata is not a bounded file");
  return readFile(path, { signal });
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw packageError("Package metadata is invalid JSON");
  }
}

async function requireNpmIdentity(directory, name, version, signal) {
  const metadata = parseJson(await metadataFile(join(directory, NPM_METADATA), 4096, signal));
  if (metadata?.name !== name || metadata.version !== version
      || Object.keys(metadata).some((key) => !["name", "version"].includes(key))) {
    throw packageError("Npm package identity does not match the selected artifact");
  }
}

export async function measureUpdateArtifact(path, { maxBytes = MAX_UPDATE_ARCHIVE_BYTES, signal } = {}) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
    throw packageError("Update artifact is not a bounded regular file");
  }
  let bytes = 0;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) {
    bytes += chunk.length;
    if (bytes > stat.size) throw packageError("Update artifact changed while reading");
    hash.update(chunk);
  }
  if (bytes !== stat.size) throw packageError("Update artifact changed while reading");
  return { bytes, sha256: hash.digest("hex") };
}

async function requireArtifact(path, artifact, signal, maxBytes) {
  const measured = await measureUpdateArtifact(path, { signal, maxBytes });
  if (measured.bytes !== artifact.bytes || measured.sha256 !== artifact.sha256) {
    throw packageError("Update artifact bytes do not match the signed index", "UPDATE_DIGEST_MISMATCH");
  }
}

export async function readReleaseIndexPackage({
  packagePath, stagingDir, trustedKeys, channel, expectedVersion, expectedArtifact, legacyVerifiedIndexSha256, signal,
}) {
  const scratch = await mkdtemp(join(stagingDir, "index-"));
  const extracted = join(scratch, "contents");
  try {
    if (expectedArtifact) await requireArtifact(packagePath, expectedArtifact, signal, MAX_INDEX_PACKAGE_BYTES);
    await extractUpdateArchive(packagePath, extracted, {
      allowPaths: INDEX_PATHS, maxArchiveBytes: MAX_INDEX_PACKAGE_BYTES,
      maxExpandedBytes: MAX_INDEX_PACKAGE_BYTES, signal,
    });
    const json = await metadataFile(join(extracted, INDEX_JSON), MAX_RELEASE_INDEX_BYTES, signal);
    const signature = await metadataFile(join(extracted, INDEX_SIGNATURE), RELEASE_INDEX_SIGNATURE_BYTES, signal);
    const indexSha256 = sha256(json);
    let index;
    if (legacyVerifiedIndexSha256 !== undefined) {
      // For local recovery of a transaction whose cutover already started,
      // older journals retain the authenticated index digest but lack its key.
      if (legacyVerifiedIndexSha256 !== indexSha256 || signature.length !== RELEASE_INDEX_SIGNATURE_BYTES) {
        throw packageError("The release index differs from the retained digest", "UPDATE_DIGEST_MISMATCH");
      }
      index = validateReleaseIndex(parseJson(json));
      if (index.channel !== channel) throw packageError("The retained release belongs to another channel");
    } else {
      index = verifyReleaseIndex({ json, signature, trustedKeys, channel });
    }
    if (index.version !== expectedVersion) throw packageError("Signed version does not match the resolved npm version");
    await requireNpmIdentity(extracted, ONLINE_RELEASE_INDEX_NAME, index.version, signal);
    return { index, indexSha256, indexJson: json, indexSignature: signature };
  } catch (error) {
    if (signal?.aborted || ["UPDATE_INDEX_INVALID", "UPDATE_INDEX_UNTRUSTED", "UPDATE_DIGEST_MISMATCH"].includes(error.code)) {
      throw error;
    }
    throw packageError("Update index package could not be verified", "UPDATE_INDEX_INVALID");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function readChannelManifestPackage({ packagePath, stagingDir, trustedKeys, expectedVersion, signal }) {
  const scratch = await mkdtemp(join(stagingDir, "channel-"));
  const extracted = join(scratch, "contents");
  try {
    await extractUpdateArchive(packagePath, extracted, {
      allowPaths: CHANNEL_PATHS, maxArchiveBytes: MAX_CHANNEL_PACKAGE_BYTES,
      maxExpandedBytes: MAX_CHANNEL_PACKAGE_BYTES, signal,
    });
    await requireNpmIdentity(extracted, CHANNEL_PACKAGE, expectedVersion, signal);
    const json = await metadataFile(join(extracted, CHANNEL_JSON), MAX_CHANNEL_MANIFEST_BYTES, signal);
    const signature = await metadataFile(join(extracted, CHANNEL_SIGNATURE), CHANNEL_SIGNATURE_BYTES, signal);
    const manifest = verifyChannelManifest({ json, signature, trustedKeys });
    return { manifest, manifestSha256: sha256(json), json, signature, packageVersion: expectedVersion };
  } catch (error) {
    if (signal?.aborted || ["UPDATE_CHANNEL_INVALID", "UPDATE_CHANNEL_UNTRUSTED"].includes(error.code)) throw error;
    throw packageError("Release channel package could not be verified", "UPDATE_CHANNEL_INVALID");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export const applicationEntry = (version) => `packages/zymail-${version}.tgz`;

// Older signed bundles can include their platform's original double-click entry.
const legacyUnixEntry = "一键安装或更新.command";
const legacyWindowsEntry = "一键安装或更新.bat";

export async function inspectPlatformRelease({ root, platform, channel, index, entries, signal }) {
  if (platform !== "macos_linux" && platform !== "windows") throw packageError("Invalid release platform");
  const layout = platform === "macos_linux" ? "macos-linux" : "windows";
  const otherLayout = platform === "macos_linux" ? "windows" : "macos-linux";
  const buildKind = platform === "macos_linux" ? "user" : "windows";
  const manifestBytes = await metadataFile(join(root, PLATFORM_MANIFEST_FILE), MAX_METADATA_BYTES, signal);
  const manifestSha256 = sha256(manifestBytes);
  if (index && index.artifacts[platform].release_manifest_sha256 !== manifestSha256) {
    throw packageError("Platform manifest digest does not match the signed index", "UPDATE_DIGEST_MISMATCH");
  }
  const manifest = parseJson(manifestBytes);
  const buildInfo = await metadataFile(join(root, BUILD_INFO_FILE), 16 * 1024, signal);
  let build;
  try { build = parseBuildInfo(parseJson(buildInfo)); }
  catch { throw packageError("Platform release has invalid build identity"); }
  if (manifest?.schema_version !== 2 || build.schema_version !== 2 || build.build_kind !== buildKind
      || manifest.cli_version !== build.version || manifest.skill_version !== build.version
      || manifest.build?.build_id !== build.build_id || !verifyReleaseManifest({ root, manifest }).ok) {
    throw packageError("Platform release manifest or build identity did not verify");
  }
  if (index && (build.version !== index.version || build.build_id !== index.build_id
      || build.source_revision !== index.source_revision
      || build.upgrade.minimum_source_version !== index.minimum_source_version
      || build.upgrade.source_range !== index.source_range)) {
    throw packageError("Platform build does not match the signed release");
  }
  const files = new Set(manifest.files.map((entry) => entry.path));
  const otherEntry = layout === "windows" ? legacyUnixEntry : legacyWindowsEntry;
  if (![BUILD_INFO_FILE, applicationEntry(build.version), "packages/SHA256SUMS", ...PLATFORM_USER_BUNDLE_FILES[layout]]
    .every((name) => files.has(name)) || files.has(otherEntry)
    || PLATFORM_USER_BUNDLE_FILES[otherLayout].some((name) => files.has(name))) {
    throw packageError("Platform release has incorrect platform files");
  }
  if (channel === "development" && [...files].some((name) => {
    const lower = name.toLowerCase();
    return lower.startsWith("policies/") || lower.startsWith("packages/zymail-private-policy-");
  })) {
    throw packageError("Development release contains enterprise policy material");
  }
  if (entries) {
    const expected = new Set([...files, PLATFORM_MANIFEST_FILE]);
    expected.delete(applicationEntry(build.version));
    if (entries.size !== expected.size || [...entries.keys()].some((name) => !expected.has(name))) {
      throw packageError("Platform release contains unexpected archive entries");
    }
  }
  if (platform === "macos_linux" && (entries || process.platform !== "win32")) {
    const executableFiles = files.has(legacyUnixEntry)
      ? [...UNIX_RELEASE_EXECUTABLE_FILES, legacyUnixEntry] : UNIX_RELEASE_EXECUTABLE_FILES;
    for (const name of executableFiles) {
      const mode = entries ? entries.get(name).mode : (await lstat(join(root, name))).mode;
      if (!(mode & 0o100)) throw packageError("Unix launchers must be executable");
    }
  }
  return { build, manifest, manifestSha256 };
}

// The caller supplies the index from readReleaseIndexPackage. No installer or
// lifecycle script runs during discovery, download or reconstruction.
export async function restoreReleaseRoot({
  index, platform, applicationPath, companionPath, stagingDir, signal,
}) {
  validateReleaseIndex(index);
  if (platform !== "macos_linux" && platform !== "windows") throw packageError("Invalid release platform");
  const companion = index.artifacts[platform];
  await requireArtifact(applicationPath, index.artifacts.application, signal);
  await requireArtifact(companionPath, companion, signal);
  const scratch = await mkdtemp(join(stagingDir, "platform-"));
  const outer = join(scratch, "package-contents");
  const releaseRoot = join(scratch, "release");
  try {
    await extractUpdateArchive(companionPath, outer, { allowPaths: COMPANION_PATHS, signal });
    await requireNpmIdentity(outer, companion.name, companion.version, signal);
    const entries = await extractUpdateArchive(join(outer, COMPANION_PAYLOAD), releaseRoot, { signal });
    const relativePackagePath = applicationEntry(index.version);
    if (entries.has(relativePackagePath)) throw packageError("Platform archive includes a second application package");
    const packagePath = join(releaseRoot, relativePackagePath);
    await copyFile(applicationPath, packagePath, constants.COPYFILE_EXCL);
    await inspectPlatformRelease({ root: releaseRoot, platform, channel: index.channel, index, entries, signal });
    await rm(outer, { recursive: true, force: true });
    return { releaseRoot, packagePath, applicationSha256: index.artifacts.application.sha256 };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}
