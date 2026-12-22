#!/usr/bin/env node
/**
 * Complete and verify the new-line Zy-Mail GitHub Release asset set.
 *
 * The new line publishes one GitHub Release (v2.x) as its only formal source:
 *
 *   - four native installers: Zy-Mail-aarch64.dmg, Zy-Mail-x64.dmg,
 *     Zy-Mail-x64-setup.exe, Zy-Mail-x64-offline-setup.exe
 *   - the CLI + Skills package: zymail-<version>.tgz
 *   - the DSH plugin package: dsh-coremail-<version>.tgz
 *   - SHA256SUMS covering the six payload assets
 *   - latest.json metadata (schema "zymail-release-latest-v1") naming every
 *     payload asset digest and the SHA256SUMS digest
 *
 * The old 12-asset completeness check (two launchers, three npm installer
 * packages and the signed online index) is intentionally gone. Assets outside
 * the eight-name set are rejected rather than ignored.
 *
 * The script never creates, retitles or publishes a Release. It uploads only
 * missing assets (and metadata replacements) to a draft Release; mutating a
 * published Release requires an explicit --allow-published-upload flag.
 * Existing payload assets are never overwritten: digest mismatches fail closed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

export const NATIVE_ASSET_NAMES = Object.freeze([
  "Zy-Mail-aarch64.dmg",
  "Zy-Mail-x64-offline-setup.exe",
  "Zy-Mail-x64-setup.exe",
  "Zy-Mail-x64.dmg",
]);
export const CHECKSUM_MANIFEST_NAME = "SHA256SUMS";
export const LATEST_METADATA_NAME = "latest.json";
export const LATEST_SCHEMA = "zymail-release-latest-v1";

const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const CHECKSUM_RE = /^([0-9a-f]{64})  ([^/\\]+)$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const SOURCE_REVISION_RE = /^[0-9a-f]{40}$/u;
const RELEASE_ASSET_STATE = "uploaded";
const LATEST_FIELDS = ["schema", "version", "tag", "source_revision", "checksum_manifest", "assets"];
const LATEST_ASSET_FIELDS = ["name", "bytes", "sha256"];
const LATEST_CHECKSUM_FIELDS = ["name", "bytes", "sha256"];

function fail(code, detail = "") {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function sha256Buffer(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function parseReleaseTag(tag) {
  const match = RELEASE_TAG_RE.exec(String(tag || ""));
  if (!match) throw fail("RELEASE_TAG_INVALID", String(tag || "<empty>"));
  return { version: `${match[1]}.${match[2]}.${match[3]}` };
}

export const NEWLINE_MINIMUM_VERSION = "2.0.0";

/**
 * Q1: the new line starts at 2.0.0 and only v2.x GitHub Releases use the
 * three-set asset model. Frozen 1.x tags must never be routed through it.
 */
export function assertNewlineTag(tag) {
  const parsed = parseReleaseTag(tag);
  const [major, minor, patch] = parsed.version.split(".").map(Number);
  const minimum = NEWLINE_MINIMUM_VERSION.split(".").map(Number);
  const older = major < minimum[0]
    || (major === minimum[0] && (minor < minimum[1] || (minor === minimum[1] && patch < minimum[2])));
  if (older) {
    throw fail("RELEASE_LINE_UNSUPPORTED", `new-line GitHub Releases start at v${NEWLINE_MINIMUM_VERSION}; got ${tag}`);
  }
  return parsed;
}

export function packageAssetNames(version) {
  return [`dsh-coremail-${version}.tgz`, `zymail-${version}.tgz`];
}

/** The six payload assets: four native installers + two npm tarballs. */
export function expectedPayloadAssetNames(version) {
  return [...new Set([...NATIVE_ASSET_NAMES, ...packageAssetNames(version)])].sort();
}

/** The complete eight-asset new-line Release set. */
export function expectedThreeSetAssetNames(version) {
  return [
    ...expectedPayloadAssetNames(version),
    CHECKSUM_MANIFEST_NAME,
    LATEST_METADATA_NAME,
  ].sort();
}

export function formatChecksumManifest(entries) {
  return [...entries.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, digest]) => `${digest}  ${name}`)
    .join("\n") + "\n";
}

export function parseChecksumManifest(text) {
  const rows = String(text || "").trimEnd().split(/\r?\n/u).filter(Boolean);
  const entries = new Map();
  for (const row of rows) {
    const match = CHECKSUM_RE.exec(row);
    if (!match) throw fail("SHA256SUMS_INVALID", `unexpected line: ${row.slice(0, 160)}`);
    const [, digest, name] = match;
    if (entries.has(name)) throw fail("SHA256SUMS_INVALID", `duplicate entry: ${name}`);
    entries.set(name, digest);
  }
  return entries;
}

function normalizeArtifactRows(artifacts) {
  const rows = artifacts instanceof Map ? [...artifacts.values()] : [...(artifacts || [])];
  return rows.map((row) => {
    if (!row || typeof row.name !== "string" || !Number.isSafeInteger(row.bytes) || row.bytes < 0
        || typeof row.sha256 !== "string" || !SHA256_RE.test(row.sha256)) {
      throw fail("RELEASE_ARTIFACT_INVALID", String(row?.name ?? "<unnamed>"));
    }
    return { name: row.name, bytes: row.bytes, sha256: row.sha256 };
  }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * Read the six payload assets from a directory and return their digests.
 * The directory must contain exactly the expected payload set; metadata is
 * generated by this script rather than trusted from the artifact directory.
 */
export function loadReleaseArtifacts(directory, version) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw fail("RELEASE_ARTIFACT_DIRECTORY_MISSING", directory);
  }
  const expected = expectedPayloadAssetNames(version);
  const actual = readdirSync(directory)
    .filter((name) => statSync(join(directory, name)).isFile())
    .sort();
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw fail(
      "RELEASE_ARTIFACT_SET_INVALID",
      `expected exactly ${expected.join(", ")}; found ${actual.join(", ") || "<empty>"}`,
    );
  }
  return new Map(expected.map((name) => {
    const path = join(directory, name);
    const buffer = readFileSync(path);
    return [name, { name, path, bytes: buffer.length, sha256: sha256Buffer(buffer), buffer }];
  }));
}

export function buildChecksumManifest(artifacts) {
  const rows = normalizeArtifactRows(artifacts);
  const entries = new Map(rows.map((row) => [row.name, row.sha256]));
  const text = formatChecksumManifest(entries);
  return { text, entries };
}

function hasExactFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

/** Build the deterministic latest.json metadata for the three-set Release. */
export function buildLatestMetadata({ tag, sourceRevision = null, artifacts, checksum }) {
  const { version } = parseReleaseTag(tag);
  const rows = normalizeArtifactRows(artifacts);
  const expected = expectedPayloadAssetNames(version);
  if (rows.length !== expected.length || rows.some((row, index) => row.name !== expected[index])) {
    throw fail("LATEST_METADATA_INVALID", "assets do not match the six payload assets");
  }
  if (sourceRevision !== null && (typeof sourceRevision !== "string" || !SOURCE_REVISION_RE.test(sourceRevision))) {
    throw fail("LATEST_METADATA_INVALID", "source_revision must be a full commit hash or null");
  }
  if (!checksum || checksum.name !== CHECKSUM_MANIFEST_NAME
      || !Number.isSafeInteger(checksum.bytes) || checksum.bytes <= 0
      || typeof checksum.sha256 !== "string" || !SHA256_RE.test(checksum.sha256)) {
    throw fail("LATEST_METADATA_INVALID", "checksum_manifest is invalid");
  }
  const metadata = {
    schema: LATEST_SCHEMA,
    version,
    tag,
    source_revision: sourceRevision,
    checksum_manifest: { name: CHECKSUM_MANIFEST_NAME, bytes: checksum.bytes, sha256: checksum.sha256 },
    assets: rows.map((row) => ({ name: row.name, bytes: row.bytes, sha256: row.sha256 })),
  };
  const text = `${JSON.stringify(metadata, null, 2)}\n`;
  return { metadata, text, bytes: Buffer.byteLength(text, "utf8"), sha256: sha256Buffer(Buffer.from(text, "utf8")) };
}

/** Validate latest.json against the tag, payload digests and SHA256SUMS digest. */
export function validateLatestMetadata(metadata, { tag, sourceRevision = null, artifacts, checksum } = {}) {
  const { version } = parseReleaseTag(tag);
  const invalid = (detail) => fail("LATEST_METADATA_INVALID", detail);
  if (!hasExactFields(metadata, LATEST_FIELDS) || metadata.schema !== LATEST_SCHEMA
      || metadata.version !== version || metadata.tag !== tag) {
    throw invalid("identity fields are invalid");
  }
  if (metadata.source_revision !== null
      && (typeof metadata.source_revision !== "string" || !SOURCE_REVISION_RE.test(metadata.source_revision))) {
    throw invalid("source_revision is invalid");
  }
  if (sourceRevision !== null && metadata.source_revision !== sourceRevision) {
    throw invalid("source_revision does not match the Release source");
  }
  if (!hasExactFields(metadata.checksum_manifest, LATEST_CHECKSUM_FIELDS)
      || metadata.checksum_manifest.name !== CHECKSUM_MANIFEST_NAME
      || !Number.isSafeInteger(metadata.checksum_manifest.bytes) || metadata.checksum_manifest.bytes <= 0
      || !SHA256_RE.test(metadata.checksum_manifest.sha256)) {
    throw invalid("checksum_manifest is invalid");
  }
  if (checksum && (metadata.checksum_manifest.sha256 !== checksum.sha256
      || metadata.checksum_manifest.bytes !== checksum.bytes)) {
    throw invalid("checksum_manifest does not match SHA256SUMS");
  }
  const rows = normalizeArtifactRows(artifacts);
  if (!Array.isArray(metadata.assets) || metadata.assets.length !== rows.length) {
    throw invalid("assets must list the six payload assets");
  }
  for (let index = 0; index < rows.length; index += 1) {
    const actual = metadata.assets[index];
    const expected = rows[index];
    if (!hasExactFields(actual, LATEST_ASSET_FIELDS) || actual.name !== expected.name
        || actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) {
      throw invalid(`asset ${expected.name} does not match the payload`);
    }
  }
  return metadata;
}

function assetDigest(asset) {
  const match = /^sha256:([0-9a-f]{64})$/u.exec(asset?.digest || "");
  return match ? match[1] : null;
}

function normalizeAssetRows(rows) {
  const byName = new Map();
  for (const row of rows) {
    if (!row || typeof row.name !== "string" || byName.has(row.name)) {
      throw fail("RELEASE_ASSETS_INVALID", "asset names must be unique strings");
    }
    byName.set(row.name, row);
  }
  return byName;
}

function makeHeaders(token, accept = "application/vnd.github+json") {
  return {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "zymail-desktop-release-assets",
  };
}

async function requestJson(url, { token, method = "GET", body, expected = [200], timeoutMs = 30_000 } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...makeHeaders(token),
        ...(body === undefined ? {} : { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) }),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw fail("GITHUB_REQUEST_FAILED", `${method} ${url}: ${error.message}`);
  }
  const text = await response.text();
  if (!expected.includes(response.status)) {
    let detail = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text);
      if (parsed?.message) detail = parsed.message;
    } catch {
      // Keep the bounded response excerpt.
    }
    const error = fail("GITHUB_API_FAILED", `${method} ${url}: HTTP ${response.status} ${detail}`);
    error.status = response.status;
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

async function findReleaseByTag({ apiBase, repository, tag, token }) {
  try {
    return await requestJson(
      `${apiBase}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
      { token },
    );
  } catch (error) {
    // GET /releases/tags/{tag} is documented not to return draft Releases, so
    // fall through to the list endpoint that includes drafts for push tokens.
    if (error?.status !== 404) throw error;
  }
  for (let page = 1; page <= 10; page += 1) {
    const rows = await requestJson(
      `${apiBase}/repos/${repository}/releases?per_page=100&page=${page}`,
      { token },
    );
    if (!Array.isArray(rows) || rows.length > 100) {
      throw fail("RELEASES_INVALID", "invalid release page");
    }
    const match = rows.find((row) => row?.tag_name === tag);
    if (match) return match;
    if (rows.length < 100) return null;
  }
  return null;
}

async function waitForRelease({ apiBase, repository, tag, token, waitSeconds, pollSeconds = 10 }) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let lastError;
  for (;;) {
    try {
      const release = await findReleaseByTag({ apiBase, repository, tag, token });
      if (release) return release;
      lastError = fail("RELEASE_NOT_FOUND", `release ${tag} not found`);
    } catch (error) {
      lastError = error;
      const retryable = error?.status === 404 || error?.status >= 500 || error?.code === "GITHUB_REQUEST_FAILED";
      if (!retryable) throw error;
    }
    if (Date.now() >= deadline) throw lastError;
    await sleep(Math.min(pollSeconds * 1000, Math.max(0, deadline - Date.now())));
  }
}

async function downloadAssetBuffer({ apiBase, repository, asset, token }) {
  const headers = makeHeaders(token, "application/octet-stream");
  let response;
  try {
    response = await fetch(`${apiBase}/repos/${repository}/releases/assets/${asset.id}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    throw fail("GITHUB_ASSET_DOWNLOAD_FAILED", `${asset.name}: ${error.message}`);
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) throw fail("GITHUB_ASSET_REDIRECT_INVALID", asset.name);
    if (response.body) await response.body.cancel();
    const target = new URL(location);
    if (target.protocol !== "https:") throw fail("GITHUB_ASSET_REDIRECT_INVALID", asset.name);
    try {
      response = await fetch(target, { signal: AbortSignal.timeout(120_000) });
    } catch (error) {
      throw fail("GITHUB_ASSET_DOWNLOAD_FAILED", `${asset.name}: ${error.message}`);
    }
  }
  if (response.status !== 200) {
    const detail = (await response.text()).slice(0, 300);
    throw fail("GITHUB_ASSET_DOWNLOAD_FAILED", `${asset.name}: HTTP ${response.status} ${detail}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function loadDigestForAsset({ apiBase, repository, asset, token, cache }) {
  const known = assetDigest(asset);
  if (known) return known;
  if (cache.has(asset.id)) return cache.get(asset.id);
  const buffer = await downloadAssetBuffer({ apiBase, repository, asset, token });
  if (buffer.length !== asset.size) throw fail("RELEASE_ASSET_SIZE_MISMATCH", asset.name);
  const digest = sha256Buffer(buffer);
  cache.set(asset.id, digest);
  return digest;
}

function uploadsBaseFor(apiBase) {
  const url = new URL(apiBase);
  return url.hostname === "api.github.com" ? "https://uploads.github.com" : url.origin;
}

async function uploadBuffer({ apiBase, uploadsBase, repository, releaseId, name, buffer, token }) {
  const response = await fetch(
    `${uploadsBase}/repos/${repository}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      headers: {
        ...makeHeaders(token),
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buffer.length),
      },
      body: buffer,
      signal: AbortSignal.timeout(600_000),
    },
  );
  const text = await response.text();
  if (response.status !== 201) {
    throw fail("GITHUB_ASSET_UPLOAD_FAILED", `${name}: HTTP ${response.status} ${text.slice(0, 500)}`);
  }
  return JSON.parse(text);
}

async function deleteAsset({ apiBase, repository, assetId, token }) {
  const response = await fetch(`${apiBase}/repos/${repository}/releases/assets/${assetId}`, {
    method: "DELETE",
    headers: makeHeaders(token),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 204) {
    const detail = (await response.text()).slice(0, 300);
    throw fail("GITHUB_ASSET_DELETE_FAILED", `asset ${assetId}: HTTP ${response.status} ${detail}`);
  }
}

async function listAssets({ apiBase, repository, releaseId, token }) {
  const rawAssets = [];
  for (let page = 1; page <= 10; page += 1) {
    const rows = await requestJson(
      `${apiBase}/repos/${repository}/releases/${releaseId}/assets?per_page=100&page=${page}`,
      { token },
    );
    if (!Array.isArray(rows) || rows.length > 100) throw fail("RELEASE_ASSETS_INVALID", "invalid asset page");
    rawAssets.push(...rows);
    if (rows.length < 100) break;
  }
  return { rawAssets, assets: normalizeAssetRows(rawAssets) };
}

function assertAllowedAssetSet({ assets, version }) {
  const allowed = new Set(expectedThreeSetAssetNames(version));
  for (const name of assets.keys()) {
    if (!allowed.has(name)) throw fail("RELEASE_ASSET_UNEXPECTED", name);
  }
}

/**
 * Complete an existing draft (or explicitly authorized published) Release:
 * upload missing payload assets, then write SHA256SUMS and latest.json, then
 * read the entire eight-asset set back and verify every digest.
 */
export async function syncDesktopReleaseAssets({
  apiBase = "https://api.github.com",
  uploadsBase = uploadsBaseFor(apiBase),
  repository,
  tag,
  sourceRevision = null,
  token,
  artifactDirectory,
  allowPublishedUpload = false,
  waitSeconds = 0,
  pollSeconds = 10,
}) {
  if (!repository || !/^[^/]+\/[^/]+$/u.test(repository)) throw fail("GITHUB_REPOSITORY_INVALID");
  if (!token) throw fail("GITHUB_TOKEN_REQUIRED");
  const { version } = assertNewlineTag(tag);
  const normalizedRevision = sourceRevision || null;
  if (normalizedRevision !== null && !SOURCE_REVISION_RE.test(normalizedRevision)) {
    throw fail("RELEASE_SOURCE_REVISION_INVALID", String(normalizedRevision));
  }

  const artifacts = loadReleaseArtifacts(artifactDirectory, version);
  const payloadNames = expectedPayloadAssetNames(version);
  const expectedNames = expectedThreeSetAssetNames(version);
  const checksumPlan = buildChecksumManifest(artifacts);
  const checksumBuffer = Buffer.from(checksumPlan.text, "utf8");
  const checksumRow = {
    name: CHECKSUM_MANIFEST_NAME,
    bytes: checksumBuffer.length,
    sha256: sha256Buffer(checksumBuffer),
  };
  const latestPlan = buildLatestMetadata({
    tag, sourceRevision: normalizedRevision, artifacts, checksum: checksumRow,
  });
  const latestBuffer = Buffer.from(latestPlan.text, "utf8");

  const release = await waitForRelease({ apiBase, repository, tag, token, waitSeconds, pollSeconds });
  if (release.tag_name !== tag) {
    throw fail("RELEASE_TAG_MISMATCH", `expected ${tag}, got ${release.tag_name || "<empty>"}`);
  }
  if (normalizedRevision !== null) {
    const commit = await requestJson(
      `${apiBase}/repos/${repository}/commits/${encodeURIComponent(tag)}`,
      { token },
    );
    if (commit?.sha !== normalizedRevision) {
      throw fail(
        "RELEASE_SOURCE_REVISION_MISMATCH",
        `tag ${tag} resolves to ${commit?.sha}, expected ${normalizedRevision}`,
      );
    }
  }

  let { rawAssets, assets } = await listAssets({ apiBase, repository, releaseId: release.id, token });
  assertAllowedAssetSet({ assets, version });
  for (const [name, asset] of assets) {
    if (asset.state !== RELEASE_ASSET_STATE) throw fail("RELEASE_ASSET_NOT_UPLOADED", name);
  }

  const actions = new Map();
  const downloadedSha256 = new Map();

  for (const name of payloadNames) {
    const local = artifacts.get(name);
    const asset = assets.get(name);
    if (asset) {
      const digest = await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
      if (asset.size !== local.bytes || digest !== local.sha256) throw fail("RELEASE_ASSET_CONFLICT", name);
      actions.set(name, "reused");
      continue;
    }
    if (!release.draft && !allowPublishedUpload) {
      throw fail(
        "RELEASE_ALREADY_PUBLISHED",
        `payload asset ${name} is missing; rerun with explicit allow_published_upload authorization`,
      );
    }
    const uploaded = await uploadBuffer({
      apiBase, uploadsBase, repository, releaseId: release.id, name, buffer: local.buffer, token,
    });
    if (uploaded?.name !== name || uploaded?.size !== local.bytes) {
      throw fail("GITHUB_ASSET_UPLOAD_RESPONSE_INVALID", name);
    }
    actions.set(name, "uploaded");
  }

  // Re-read before writing metadata so metadata is only generated once every
  // payload asset is independently visible with a matching digest.
  ({ rawAssets, assets } = await listAssets({ apiBase, repository, releaseId: release.id, token }));
  assertAllowedAssetSet({ assets, version });
  for (const name of payloadNames) {
    const asset = assets.get(name);
    if (!asset) throw fail("RELEASE_ASSET_MISSING", name);
    if (asset.state !== RELEASE_ASSET_STATE) throw fail("RELEASE_ASSET_NOT_UPLOADED", name);
    const digest = await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
    if (asset.size !== artifacts.get(name).bytes || digest !== artifacts.get(name).sha256) {
      throw fail("RELEASE_ASSET_CONFLICT", name);
    }
  }

  async function upsertMetadata(name, buffer) {
    const desiredSha = sha256Buffer(buffer);
    const current = assets.get(name);
    if (current) {
      const currentBuffer = await downloadAssetBuffer({ apiBase, repository, asset: current, token });
      if (currentBuffer.length !== current.size) throw fail("RELEASE_ASSET_SIZE_MISMATCH", name);
      const currentSha = sha256Buffer(currentBuffer);
      const apiDigest = assetDigest(current);
      if (apiDigest && apiDigest !== currentSha) {
        throw fail("RELEASE_ASSET_CONFLICT", `${name}: uploaded bytes differ from their Release digest`);
      }
      if (currentSha === desiredSha && currentBuffer.length === buffer.length) {
        actions.set(name, "reused");
        return { action: "reused", previousSha256: currentSha };
      }
      if (!release.draft && !allowPublishedUpload) {
        throw fail("RELEASE_ALREADY_PUBLISHED", `${name} replacement requires explicit authorization`);
      }
      await deleteAsset({ apiBase, repository, assetId: current.id, token });
      try {
        const uploaded = await uploadBuffer({
          apiBase, uploadsBase, repository, releaseId: release.id, name, buffer, token,
        });
        if (uploaded?.name !== name || uploaded?.size !== buffer.length) {
          throw fail("GITHUB_ASSET_UPLOAD_RESPONSE_INVALID", name);
        }
      } catch (error) {
        let restoreFailed = false;
        for (let attempt = 0; attempt < 2 && !restoreFailed; attempt += 1) {
          try {
            await uploadBuffer({
              apiBase, uploadsBase, repository, releaseId: release.id, name, buffer: currentBuffer, token,
            });
          } catch {
            if (attempt === 0) await sleep(1000);
            else restoreFailed = true;
          }
        }
        if (restoreFailed) {
          throw fail(
            "RELEASE_METADATA_RESTORE_FAILED",
            `new ${name} upload failed after deleting asset ${current.id}; re-upload the previous bytes before retrying`,
          );
        }
        throw error;
      }
      actions.set(name, "replaced");
      return { action: "replaced", previousSha256: currentSha };
    }
    if (!release.draft && !allowPublishedUpload) {
      throw fail("RELEASE_ALREADY_PUBLISHED", `missing metadata ${name} requires explicit authorization`);
    }
    const uploaded = await uploadBuffer({
      apiBase, uploadsBase, repository, releaseId: release.id, name, buffer, token,
    });
    if (uploaded?.name !== name || uploaded?.size !== buffer.length) {
      throw fail("GITHUB_ASSET_UPLOAD_RESPONSE_INVALID", name);
    }
    actions.set(name, "uploaded");
    return { action: "uploaded", previousSha256: null };
  }

  const checksumUpsert = await upsertMetadata(CHECKSUM_MANIFEST_NAME, checksumBuffer);
  const latestUpsert = await upsertMetadata(LATEST_METADATA_NAME, latestBuffer);

  const freshRelease = await findReleaseByTag({ apiBase, repository, tag, token });
  if (!freshRelease) throw fail("RELEASE_NOT_FOUND", `release ${tag} not found after metadata upload`);
  ({ rawAssets, assets } = await listAssets({ apiBase, repository, releaseId: freshRelease.id, token }));
  const actualNames = [...assets.keys()].sort();
  if (actualNames.length !== expectedNames.length
      || actualNames.some((name, index) => name !== expectedNames[index])) {
    throw fail(
      "THREE_SET_ASSET_SET_INCOMPLETE",
      `expected ${expectedNames.join(", ")}; found ${actualNames.join(", ")}`,
    );
  }
  for (const name of expectedNames) {
    const asset = assets.get(name);
    if (!asset || asset.state !== RELEASE_ASSET_STATE) throw fail("RELEASE_ASSET_NOT_UPLOADED", name);
  }

  const finalChecksumBuffer = await downloadAssetBuffer({
    apiBase, repository, asset: assets.get(CHECKSUM_MANIFEST_NAME), token,
  });
  const finalChecksumSha = sha256Buffer(finalChecksumBuffer);
  if (finalChecksumBuffer.length !== checksumBuffer.length || finalChecksumSha !== checksumRow.sha256) {
    throw fail("SHA256SUMS_INCOMPLETE", "published SHA256SUMS differs from the generated manifest");
  }
  const finalLatestBuffer = await downloadAssetBuffer({
    apiBase, repository, asset: assets.get(LATEST_METADATA_NAME), token,
  });
  if (finalLatestBuffer.length !== latestBuffer.length || sha256Buffer(finalLatestBuffer) !== latestPlan.sha256) {
    throw fail("LATEST_METADATA_INVALID", "published latest.json differs from the generated metadata");
  }
  let finalLatest;
  try {
    finalLatest = JSON.parse(finalLatestBuffer.toString("utf8"));
  } catch {
    throw fail("LATEST_METADATA_INVALID", "latest.json is not valid JSON");
  }
  validateLatestMetadata(finalLatest, {
    tag,
    sourceRevision: normalizedRevision,
    artifacts,
    checksum: {
      name: CHECKSUM_MANIFEST_NAME,
      bytes: finalChecksumBuffer.length,
      sha256: finalChecksumSha,
    },
  });
  const finalEntries = parseChecksumManifest(finalChecksumBuffer.toString("utf8"));
  if (finalEntries.size !== payloadNames.length) {
    throw fail("SHA256SUMS_INCOMPLETE", "manifest must cover every payload asset");
  }
  for (const name of payloadNames) {
    const asset = assets.get(name);
    const local = artifacts.get(name);
    const digest = await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
    if (asset.size !== local.bytes || digest !== local.sha256 || finalEntries.get(name) !== digest) {
      throw fail("RELEASE_ASSET_CONFLICT", name);
    }
  }

  return {
    schema: "zymail-desktop-release-receipt-v2",
    status: "verified",
    release_set: "three-set-v1",
    tag,
    version,
    source_revision: normalizedRevision,
    release_id: freshRelease.id,
    release_url: freshRelease.html_url,
    draft: freshRelease.draft,
    prerelease: freshRelease.prerelease,
    published_at: freshRelease.published_at,
    allow_published_upload: Boolean(allowPublishedUpload),
    asset_count: actualNames.length,
    assets: expectedNames.map((name) => {
      const asset = assets.get(name);
      return {
        id: asset.id,
        name,
        bytes: asset.size,
        sha256: finalEntries.get(name) || (name === CHECKSUM_MANIFEST_NAME ? finalChecksumSha : latestPlan.sha256),
        action: actions.get(name) || "reused",
      };
    }),
    checksum_manifest: {
      name: CHECKSUM_MANIFEST_NAME,
      bytes: finalChecksumBuffer.length,
      sha256: finalChecksumSha,
      covered_assets: finalEntries.size,
      replaced: checksumUpsert.action === "replaced",
      uploaded: checksumUpsert.action === "uploaded",
      previous_sha256: checksumUpsert.previousSha256,
    },
    latest_metadata: {
      name: LATEST_METADATA_NAME,
      schema: LATEST_SCHEMA,
      bytes: finalLatestBuffer.length,
      sha256: latestPlan.sha256,
      replaced: latestUpsert.action === "replaced",
      uploaded: latestUpsert.action === "uploaded",
      previous_sha256: latestUpsert.previousSha256,
    },
    verified_at: new Date().toISOString(),
  };
}

function parseCli(argv) {
  const options = {
    artifactDirectory: resolve("release-artifacts"),
    receiptPath: resolve("desktop-release-receipt.json"),
    allowPublishedUpload: /^(?:1|true)$/iu.test(process.env.ALLOW_PUBLISHED_UPLOAD || ""),
    waitSeconds: 0,
    pollSeconds: 10,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw fail("ARGUMENTS_INVALID", `${arg} requires a value`);
      return argv[++index];
    };
    if (arg === "--artifact-dir") options.artifactDirectory = resolve(next());
    else if (arg === "--receipt") options.receiptPath = resolve(next());
    else if (arg === "--wait-seconds") options.waitSeconds = Number(next());
    else if (arg === "--poll-seconds") options.pollSeconds = Number(next());
    else if (arg === "--allow-published-upload") options.allowPublishedUpload = true;
    else throw fail("ARGUMENTS_INVALID", arg);
  }
  if (!Number.isFinite(options.waitSeconds) || options.waitSeconds < 0) {
    throw fail("ARGUMENTS_INVALID", "--wait-seconds must be non-negative");
  }
  if (!Number.isFinite(options.pollSeconds) || options.pollSeconds <= 0) {
    throw fail("ARGUMENTS_INVALID", "--poll-seconds must be positive");
  }
  return options;
}

async function main() {
  const options = parseCli(process.argv.slice(2));
  const receipt = await syncDesktopReleaseAssets({
    apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
    uploadsBase: process.env.GITHUB_UPLOAD_URL || undefined,
    repository: process.env.GITHUB_REPOSITORY,
    tag: process.env.RELEASE_TAG,
    sourceRevision: process.env.SOURCE_REVISION || null,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    artifactDirectory: options.artifactDirectory,
    allowPublishedUpload: options.allowPublishedUpload,
    waitSeconds: options.waitSeconds,
    pollSeconds: options.pollSeconds,
  });
  writeFileSync(options.receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
  process.stdout.write(JSON.stringify({
    status: receipt.status,
    tag: receipt.tag,
    release_id: receipt.release_id,
    asset_count: receipt.asset_count,
    checksum_manifest: receipt.checksum_manifest,
    latest_metadata: receipt.latest_metadata,
  }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(JSON.stringify({
      status: "failed",
      code: error.code || "DESKTOP_RELEASE_SYNC_FAILED",
      message: error.message,
    }) + "\n");
    process.exitCode = 1;
  }
}
