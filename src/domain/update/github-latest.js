/**
 * Pure domain validation and update evaluation for the v2.x GitHub Release
 * `latest.json` (`zymail-release-latest-v1`) + `SHA256SUMS` asset set.
 *
 * Zero I/O: only `node:crypto` is used so `scripts/check-imports.js` keeps
 * this module strictly inside the domain layer.
 */
import { createHash } from "node:crypto";

export const GITHUB_LATEST_SCHEMA = "zymail-release-latest-v1";
export const CHECKSUM_MANIFEST_NAME = "SHA256SUMS";
export const NEWLINE_MINIMUM_MAJOR = 2;

export const NATIVE_ASSET_NAMES = Object.freeze([
  "Zy-Mail-aarch64.dmg",
  "Zy-Mail-x64-offline-setup.exe",
  "Zy-Mail-x64-setup.exe",
  "Zy-Mail-x64.dmg",
]);

const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const SOURCE_REVISION_RE = /^[0-9a-f]{40}$/u;
const CHECKSUM_LINE_RE = /^([0-9a-f]{64})  ([^/\\\s]+)$/u;

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function sha256Text(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

/** Parse a stable `X.Y.Z` SemVer string into a numeric 3-tuple. */
export function parseStableSemver(version) {
  const match = STABLE_VERSION_RE.exec(String(version ?? ""));
  if (!match) throw fail("UPDATE_VERSION_INVALID", `invalid stable version: ${String(version ?? "")}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare two stable `X.Y.Z` versions (-1, 0, 1). */
export function compareStableSemver(left, right) {
  const a = parseStableSemver(left);
  const b = parseStableSemver(right);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** Exact six payload asset names shipped in a v2.x three-set Release. */
export function expectedThreeSetPayloadNames(version) {
  parseStableSemver(version);
  return Object.freeze([
    ...NATIVE_ASSET_NAMES,
    `zymail-${version}.tgz`,
    `dsh-coremail-${version}.tgz`,
  ].sort());
}

/**
 * Parse a `SHA256SUMS` file (`<64-hex>  <filename>\n`).
 * Rejects malformed lines, path separators, or duplicate asset entries.
 */
export function parseChecksumManifest(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw fail("UPDATE_CHECKSUM_INVALID", "SHA256SUMS is empty");
  }
  const entries = new Map();
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  for (const rawLine of lines) {
    if (rawLine === "") continue;
    const match = CHECKSUM_LINE_RE.exec(rawLine);
    if (!match) throw fail("UPDATE_CHECKSUM_INVALID", `malformed SHA256SUMS line`);
    const [, digest, name] = match;
    if (entries.has(name)) {
      throw fail("UPDATE_CHECKSUM_INVALID", `duplicate SHA256SUMS entry: ${name}`);
    }
    entries.set(name, digest);
  }
  if (entries.size === 0) {
    throw fail("UPDATE_CHECKSUM_INVALID", "SHA256SUMS contains no entries");
  }
  return entries;
}

/**
 * Strictly validate a `latest.json` object and cross-verify it against the
 * raw `SHA256SUMS` manifest text. Fails closed on any schema, version,
 * inventory, byte-size, or digest mismatch.
 */
export function validateLatestReleaseDocument(doc, checksumText) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw fail("UPDATE_INDEX_INVALID", "latest.json must be an object");
  }
  if (doc.schema !== GITHUB_LATEST_SCHEMA) {
    throw fail("UPDATE_INDEX_INVALID", `unexpected latest.json schema: ${String(doc.schema ?? "")}`);
  }
  const [major] = parseStableSemver(doc.version);
  if (major < NEWLINE_MINIMUM_MAJOR) {
    throw fail("UPDATE_VERSION_UNSUPPORTED", `release version must be >= ${NEWLINE_MINIMUM_MAJOR}.0.0`);
  }
  const expectedTag = `v${doc.version}`;
  if (doc.tag !== expectedTag) {
    throw fail("UPDATE_INDEX_INVALID", `tag mismatch: expected ${expectedTag}`);
  }
  if (typeof doc.source_revision !== "string" || !SOURCE_REVISION_RE.test(doc.source_revision)) {
    throw fail("UPDATE_INDEX_INVALID", "invalid source_revision");
  }

  const manifest = doc.checksum_manifest;
  if (
    !manifest || typeof manifest !== "object" || Array.isArray(manifest)
    || manifest.name !== CHECKSUM_MANIFEST_NAME
    || !Number.isSafeInteger(manifest.bytes) || manifest.bytes <= 0
    || typeof manifest.sha256 !== "string" || !SHA256_RE.test(manifest.sha256)
  ) {
    throw fail("UPDATE_INDEX_INVALID", "invalid checksum_manifest metadata");
  }

  if (typeof checksumText !== "string") {
    throw fail("UPDATE_CHECKSUM_INVALID", "SHA256SUMS text is required");
  }
  const checksumBytes = Buffer.byteLength(checksumText, "utf8");
  const checksumSha256 = sha256Text(checksumText);
  if (checksumBytes !== manifest.bytes || checksumSha256 !== manifest.sha256) {
    throw fail("UPDATE_DIGEST_MISMATCH", "SHA256SUMS digest or size does not match latest.json");
  }

  const checksumMap = parseChecksumManifest(checksumText);
  const expectedNames = expectedThreeSetPayloadNames(doc.version);
  if (!Array.isArray(doc.assets) || doc.assets.length !== expectedNames.length) {
    throw fail("UPDATE_INDEX_INVALID", "assets list does not match the six-payload three-set release");
  }

  const normalizedAssets = [];
  const seen = new Set();
  for (const asset of doc.assets) {
    if (
      !asset || typeof asset !== "object" || Array.isArray(asset)
      || typeof asset.name !== "string" || !asset.name
      || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0
      || typeof asset.sha256 !== "string" || !SHA256_RE.test(asset.sha256)
    ) {
      throw fail("UPDATE_INDEX_INVALID", "invalid asset entry in latest.json");
    }
    if (seen.has(asset.name)) {
      throw fail("UPDATE_INDEX_INVALID", `duplicate asset entry: ${asset.name}`);
    }
    seen.add(asset.name);
    if (checksumMap.get(asset.name) !== asset.sha256) {
      throw fail("UPDATE_DIGEST_MISMATCH", `asset digest mismatch between latest.json and SHA256SUMS: ${asset.name}`);
    }
    normalizedAssets.push(Object.freeze({
      name: asset.name,
      bytes: asset.bytes,
      sha256: asset.sha256,
    }));
  }

  for (const requiredName of expectedNames) {
    if (!seen.has(requiredName) || !checksumMap.has(requiredName)) {
      throw fail("UPDATE_INDEX_INVALID", `missing required payload asset: ${requiredName}`);
    }
  }
  if (checksumMap.size !== expectedNames.length) {
    throw fail("UPDATE_CHECKSUM_INVALID", "SHA256SUMS contains unexpected extra entries");
  }

  normalizedAssets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return Object.freeze({
    schema: GITHUB_LATEST_SCHEMA,
    version: doc.version,
    tag: doc.tag,
    source_revision: doc.source_revision,
    checksum_manifest: Object.freeze({
      name: CHECKSUM_MANIFEST_NAME,
      bytes: manifest.bytes,
      sha256: manifest.sha256,
    }),
    assets: Object.freeze(normalizedAssets),
  });
}

/** Select the matching installer or package asset for the current host. */
export function selectPlatformInstallerAsset(latest, {
  platform = "darwin",
  arch = "arm64",
  offline = false,
} = {}) {
  const byName = new Map((latest?.assets ?? []).map((asset) => [asset.name, asset]));
  let targetName = null;
  if (platform === "darwin") {
    if (arch === "arm64") targetName = "Zy-Mail-aarch64.dmg";
    else if (arch === "x64") targetName = "Zy-Mail-x64.dmg";
  } else if (platform === "win32") {
    if (arch === "x64" || arch === "arm64") {
      targetName = offline ? "Zy-Mail-x64-offline-setup.exe" : "Zy-Mail-x64-setup.exe";
    }
  } else if (platform === "linux") {
    targetName = `zymail-${latest.version}.tgz`;
  }
  return targetName ? (byName.get(targetName) ?? null) : null;
}

/** Compare a verified `latest.json` against the running version. */
export function evaluateLatestReleaseUpdate({
  currentVersion,
  latest,
  platform = "darwin",
  arch = "arm64",
  offline = false,
  repository = "hrygo/Zy-Mail",
} = {}) {
  parseStableSemver(currentVersion);
  const newer = compareStableSemver(latest.version, currentVersion) > 0;
  const byName = new Map(latest.assets.map((asset) => [asset.name, asset]));
  const installerAsset = selectPlatformInstallerAsset(latest, { platform, arch, offline });
  const cliAsset = byName.get(`zymail-${latest.version}.tgz`) ?? null;
  const dshAsset = byName.get(`dsh-coremail-${latest.version}.tgz`) ?? null;
  const releaseUrl = `https://github.com/${repository}/releases/tag/${latest.tag}`;
  const downloadBase = `https://github.com/${repository}/releases/download/${latest.tag}`;

  const decorate = (asset) => (asset
    ? Object.freeze({
      ...asset,
      download_url: `${downloadBase}/${asset.name}`,
    })
    : null);

  return Object.freeze({
    schema: GITHUB_LATEST_SCHEMA,
    source: "github-release-latest",
    status: newer ? "available" : "up_to_date",
    current_version: currentVersion,
    target_version: latest.version,
    tag: latest.tag,
    source_revision: latest.source_revision,
    release_url: releaseUrl,
    checksum_manifest: Object.freeze({
      ...latest.checksum_manifest,
      download_url: `${downloadBase}/${latest.checksum_manifest.name}`,
    }),
    installer_asset: decorate(installerAsset),
    cli_asset: decorate(cliAsset),
    dsh_asset: decorate(dshAsset),
  });
}
