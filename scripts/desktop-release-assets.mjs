#!/usr/bin/env node
/**
 * Attach the four native desktop installers to an existing standard Zy-Mail
 * Release and extend SHA256SUMS so it covers every non-checksum asset.
 *
 * The script never creates a Release, edits its title/body or changes its
 * published state. Published Releases are only mutated when the caller passes
 * --allow-published-upload explicitly. Existing assets are never overwritten;
 * the sole replacement is the additive SHA256SUMS manifest after every online
 * asset and all native binaries have been verified.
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

const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const CHECKSUM_RE = /^([0-9a-f]{64})  ([^/\\]+)$/u;
const RELEASE_ASSET_STATE = "uploaded";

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

export function expectedOnlineAssetNames(version) {
  return [
    "SHA256SUMS",
    "Zy-Mail-install.ps1",
    "Zy-Mail-install.sh",
    `dsh-coremail-${version}.tgz`,
    `zymail-${version}.tgz`,
    `zymail-release-index-${version}.tgz`,
    `zymail-release-install-unix-${version}.tgz`,
    `zymail-release-install-windows-${version}.tgz`,
  ];
}

export function expectedStandardAssetNames(version) {
  return [...new Set([...expectedOnlineAssetNames(version), ...NATIVE_ASSET_NAMES])].sort();
}

export function loadNativeAssets(directory) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw fail("NATIVE_ASSETS_DIRECTORY_MISSING", directory);
  }
  const names = readdirSync(directory).sort();
  if (names.length !== NATIVE_ASSET_NAMES.length
      || names.some((name, index) => name !== [...NATIVE_ASSET_NAMES].sort()[index])) {
    throw fail(
      "NATIVE_ASSETS_INVALID",
      `expected exactly ${NATIVE_ASSET_NAMES.join(", ")}; found ${names.join(", ") || "<empty>"}`,
    );
  }
  return new Map(NATIVE_ASSET_NAMES.map((name) => {
    const path = join(directory, name);
    const value = readFileSync(path);
    return [name, { name, path, bytes: value.length, sha256: sha256Buffer(value) }];
  }));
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

export function formatChecksumManifest(entries) {
  return [...entries.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, digest]) => `${digest}  ${name}`)
    .join("\n") + "\n";
}

function assetDigest(asset) {
  const match = /^sha256:([0-9a-f]{64})$/u.exec(asset?.digest || "");
  return match ? match[1] : null;
}

function assetSha256(asset, downloadedSha256 = new Map()) {
  return assetDigest(asset) || downloadedSha256.get(asset.id) || null;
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

/**
 * Validate the existing online checksum manifest and add the native digests.
 * The existing manifest may already contain native entries on a rerun, but it
 * must never contain an unknown asset or claim a digest different from the
 * uploaded bytes.
 */
export function buildUnifiedChecksumManifest({
  tag,
  existingText,
  nativeAssets,
  releaseAssets,
  downloadedSha256 = new Map(),
}) {
  const { version } = parseReleaseTag(tag);
  const online = expectedOnlineAssetNames(version);
  const onlineWithoutManifest = online.filter((name) => name !== "SHA256SUMS");
  const allowed = new Set(expectedStandardAssetNames(version));
  const existing = parseChecksumManifest(existingText);
  const assets = normalizeAssetRows(releaseAssets);

  for (const name of assets.keys()) {
    if (!allowed.has(name)) throw fail("RELEASE_ASSET_UNEXPECTED", name);
  }
  for (const name of online) {
    if (!assets.has(name)) throw fail("STANDARD_RELEASE_ONLINE_ASSETS_INCOMPLETE", `missing ${name}`);
  }
  for (const name of onlineWithoutManifest) {
    if (!existing.has(name)) throw fail("SHA256SUMS_ONLINE_ASSET_MISSING", name);
    const remoteDigest = assetSha256(assets.get(name), downloadedSha256);
    if (!remoteDigest) {
      // Callers that cannot obtain a server digest must provide it through the
      // download map. This keeps the manifest check fail-closed.
      throw fail("RELEASE_ASSET_DIGEST_UNAVAILABLE", name);
    }
    if (existing.get(name) !== remoteDigest) {
      throw fail("SHA256SUMS_ASSET_MISMATCH", name);
    }
  }
  for (const [name, digest] of existing) {
    if (name === "SHA256SUMS") throw fail("SHA256SUMS_INVALID", "manifest must not list itself");
    if (!allowed.has(name)) throw fail("SHA256SUMS_ASSET_UNEXPECTED", name);
    const native = nativeAssets.get(name);
    if (native) {
      if (digest !== native.sha256) throw fail("SHA256SUMS_NATIVE_ASSET_MISMATCH", name);
      continue;
    }
    const asset = assets.get(name);
    if (!asset) throw fail("SHA256SUMS_LISTED_ASSET_MISSING", name);
    const remoteDigest = assetSha256(asset, downloadedSha256);
    if (!remoteDigest) throw fail("RELEASE_ASSET_DIGEST_UNAVAILABLE", name);
    if (digest !== remoteDigest) throw fail("SHA256SUMS_ASSET_MISMATCH", name);
  }
  for (const name of NATIVE_ASSET_NAMES) {
    if (assets.has(name)) {
      const asset = assets.get(name);
      const digest = assetSha256(asset, downloadedSha256);
      const native = nativeAssets.get(name);
      if (!digest) throw fail("RELEASE_ASSET_DIGEST_UNAVAILABLE", name);
      if (asset.size !== native.bytes || digest !== native.sha256
          || asset.state !== RELEASE_ASSET_STATE) {
        throw fail("NATIVE_RELEASE_ASSET_CONFLICT", name);
      }
    }
  }

  const unified = new Map(existing);
  for (const [name, native] of nativeAssets) unified.set(name, native.sha256);
  const expectedEntries = [...onlineWithoutManifest, ...NATIVE_ASSET_NAMES].sort();
  if ([...unified.keys()].sort().join("\n") !== expectedEntries.join("\n")) {
    throw fail("SHA256SUMS_INCOMPLETE", "manifest does not cover the full standard asset set");
  }
  const text = formatChecksumManifest(unified);
  return {
    text,
    entries: unified,
    changed: text !== String(existingText || ""),
    previousSha256: sha256Buffer(Buffer.from(String(existingText || ""), "utf8")),
    sha256: sha256Buffer(Buffer.from(text, "utf8")),
  };
}

function assertReleaseReadyForNative({ release, assets, tag, nativeAssets, downloadedSha256 }) {
  if (release.tag_name !== tag) {
    throw fail("RELEASE_TAG_MISMATCH", `expected ${tag}, got ${release.tag_name || "<empty>"}`);
  }
  const { version } = parseReleaseTag(tag);
  const allowed = new Set(expectedStandardAssetNames(version));
  for (const name of assets.keys()) {
    if (!allowed.has(name)) throw fail("RELEASE_ASSET_UNEXPECTED", name);
  }
  const online = expectedOnlineAssetNames(version);
  for (const name of online) {
    if (!assets.has(name)) throw fail("STANDARD_RELEASE_ONLINE_ASSETS_INCOMPLETE", `missing ${name}`);
  }
  for (const name of NATIVE_ASSET_NAMES) {
    const asset = assets.get(name);
    if (!asset) continue;
    const digest = assetSha256(asset, downloadedSha256);
    const native = nativeAssets.get(name);
    if (!digest) throw fail("RELEASE_ASSET_DIGEST_UNAVAILABLE", name);
    if (asset.size !== native.bytes || digest !== native.sha256 || asset.state !== RELEASE_ASSET_STATE) {
      throw fail("NATIVE_RELEASE_ASSET_CONFLICT", name);
    }
  }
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

async function waitForCompleteOnlineRelease({
  apiBase, repository, tag, token, waitSeconds, pollSeconds = 10,
}) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let lastError;
  for (;;) {
    try {
      const release = await requestJson(`${apiBase}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, { token });
      const rawAssets = [];
      for (let page = 1; page <= 10; page += 1) {
        const rows = await requestJson(
          `${apiBase}/repos/${repository}/releases/${release.id}/assets?per_page=100&page=${page}`,
          { token },
        );
        if (!Array.isArray(rows) || rows.length > 100) throw fail("RELEASE_ASSETS_INVALID", "invalid asset page");
        rawAssets.push(...rows);
        if (rows.length < 100) break;
      }
      const assets = normalizeAssetRows(rawAssets);
      const { version } = parseReleaseTag(tag);
      const online = expectedOnlineAssetNames(version);
      const missing = online.filter((name) => !assets.has(name));
      if (missing.length > 0) {
        throw fail("STANDARD_RELEASE_ONLINE_ASSETS_INCOMPLETE", `missing ${missing.join(", ")}`);
      }
      return { release, rawAssets, assets };
    } catch (error) {
      lastError = error;
      const retryable = error?.status === 404 || error?.status >= 500
        || error?.code === "GITHUB_REQUEST_FAILED"
        || error?.code === "STANDARD_RELEASE_ONLINE_ASSETS_INCOMPLETE";
      if (!retryable || Date.now() >= deadline) throw error;
      await sleep(Math.min(pollSeconds * 1000, Math.max(0, deadline - Date.now())));
    }
  }
  throw lastError;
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

async function uploadBuffer({
  apiBase, uploadsBase, repository, releaseId, name, buffer, token,
}) {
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

export async function syncDesktopReleaseAssets({
  apiBase = "https://api.github.com",
  uploadsBase = uploadsBaseFor(apiBase),
  repository,
  tag,
  sourceRevision,
  token,
  artifactDirectory,
  allowPublishedUpload = false,
  waitSeconds = 0,
  pollSeconds = 10,
}) {
  if (!repository || !/^[^/]+\/[^/]+$/u.test(repository)) throw fail("GITHUB_REPOSITORY_INVALID");
  if (!token) throw fail("GITHUB_TOKEN_REQUIRED");
  const { version } = parseReleaseTag(tag);
  const nativeAssets = loadNativeAssets(artifactDirectory);
  const initial = await waitForCompleteOnlineRelease({
    apiBase, repository, tag, token, waitSeconds, pollSeconds,
  });
  const { release } = initial;
  let { rawAssets, assets } = initial;

  if (sourceRevision) {
    const commit = await requestJson(`${apiBase}/repos/${repository}/commits/${encodeURIComponent(tag)}`, { token });
    if (commit?.sha !== sourceRevision) {
      throw fail("RELEASE_SOURCE_REVISION_MISMATCH", `tag ${tag} resolves to ${commit?.sha}, expected ${sourceRevision}`);
    }
  }

  const checksumAsset = assets.get("SHA256SUMS");
  if (!checksumAsset) throw fail("SHA256SUMS_MISSING");
  if (checksumAsset.state !== RELEASE_ASSET_STATE) throw fail("SHA256SUMS_NOT_UPLOADED");
  const oldChecksumBuffer = await downloadAssetBuffer({
    apiBase, repository, asset: checksumAsset, token,
  });
  if (oldChecksumBuffer.length !== checksumAsset.size) throw fail("SHA256SUMS_SIZE_MISMATCH");
  const oldChecksumDigest = sha256Buffer(oldChecksumBuffer);
  const remoteChecksumDigest = assetDigest(checksumAsset);
  if (remoteChecksumDigest && remoteChecksumDigest !== oldChecksumDigest) {
    throw fail("SHA256SUMS_ASSET_MISMATCH", "uploaded SHA256SUMS differs from its release digest");
  }

  const downloadedSha256 = new Map([[checksumAsset.id, oldChecksumDigest]]);
  for (const name of expectedOnlineAssetNames(version)) {
    const asset = assets.get(name);
    if (asset && asset.state !== RELEASE_ASSET_STATE) throw fail("RELEASE_ASSET_NOT_UPLOADED", name);
    if (asset) await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
  }
  assertReleaseReadyForNative({ release, assets, tag, nativeAssets, downloadedSha256 });

  let plan = buildUnifiedChecksumManifest({
    tag,
    existingText: oldChecksumBuffer.toString("utf8"),
    nativeAssets,
    releaseAssets: rawAssets,
    downloadedSha256,
  });
  const missingNative = NATIVE_ASSET_NAMES.filter((name) => !assets.has(name));
  const needsMutation = missingNative.length > 0 || plan.changed
    || (assetDigest(checksumAsset) && assetDigest(checksumAsset) !== plan.sha256);

  if (!release.draft && needsMutation && !allowPublishedUpload) {
    throw fail(
      "RELEASE_ALREADY_PUBLISHED",
      "native assets or unified SHA256SUMS are missing; rerun with explicit allow_published_upload authorization",
    );
  }

  const actions = new Map();
  for (const name of missingNative) {
    const native = nativeAssets.get(name);
    const buffer = readFileSync(native.path);
    const uploaded = await uploadBuffer({
      apiBase, uploadsBase, repository, releaseId: release.id, name, buffer, token,
    });
    if (uploaded?.name !== name || uploaded?.size !== buffer.length) {
      throw fail("GITHUB_ASSET_UPLOAD_RESPONSE_INVALID", name);
    }
    actions.set(name, "uploaded");
  }
  for (const name of NATIVE_ASSET_NAMES) {
    if (!actions.has(name)) actions.set(name, "reused");
  }

  // Re-read after uploads so the checksum replacement only proceeds once every
  // native installer is attached and independently visible in the Release.
  ({ rawAssets, assets } = await listAssets({ apiBase, repository, releaseId: release.id, token }));
  for (const name of NATIVE_ASSET_NAMES) {
    const asset = assets.get(name);
    const native = nativeAssets.get(name);
    if (!asset) throw fail("NATIVE_RELEASE_ASSET_MISSING", name);
    const digest = await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
    if (asset.size !== native.bytes || digest !== native.sha256 || asset.state !== RELEASE_ASSET_STATE) {
      throw fail("NATIVE_RELEASE_ASSET_CONFLICT", name);
    }
  }
  plan = buildUnifiedChecksumManifest({
    tag,
    existingText: oldChecksumBuffer.toString("utf8"),
    nativeAssets,
    releaseAssets: rawAssets,
    downloadedSha256,
  });
  const currentChecksum = assets.get("SHA256SUMS");
  if (!currentChecksum) throw fail("SHA256SUMS_MISSING");
  const currentChecksumDigest = assetDigest(currentChecksum) || oldChecksumDigest;
  let checksumReplaced = false;
  if (plan.changed || currentChecksumDigest !== plan.sha256) {
    if (!release.draft && !allowPublishedUpload) {
      throw fail("RELEASE_ALREADY_PUBLISHED", "unified SHA256SUMS replacement requires explicit authorization");
    }
    await deleteAsset({ apiBase, repository, assetId: currentChecksum.id, token });
    try {
      const uploaded = await uploadBuffer({
        apiBase,
        uploadsBase,
        repository,
        releaseId: release.id,
        name: "SHA256SUMS",
        buffer: Buffer.from(plan.text, "utf8"),
        token,
      });
      if (uploaded?.name !== "SHA256SUMS" || uploaded?.size !== Buffer.byteLength(plan.text, "utf8")) {
        throw fail("GITHUB_ASSET_UPLOAD_RESPONSE_INVALID", "SHA256SUMS");
      }
    } catch (error) {
      const restore = () => uploadBuffer({
        apiBase,
        uploadsBase,
        repository,
        releaseId: release.id,
        name: "SHA256SUMS",
        buffer: oldChecksumBuffer,
        token,
      });
      let restoreFailed = false;
      try {
        await restore();
      } catch {
        await sleep(1000);
        try {
          await restore();
        } catch {
          restoreFailed = true;
        }
      }
      if (restoreFailed) {
        throw fail(
          "SHA256SUMS_RESTORE_FAILED",
          `new checksum upload failed after deleting asset ${currentChecksum.id}; re-upload the original SHA256SUMS before retrying`,
        );
      }
      throw error;
    }
    checksumReplaced = true;
    actions.set("SHA256SUMS", "replaced");
  } else {
    actions.set("SHA256SUMS", "reused");
  }

  const freshRelease = await requestJson(
    `${apiBase}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
    { token },
  );
  ({ rawAssets, assets } = await listAssets({ apiBase, repository, releaseId: freshRelease.id, token }));
  const expectedNames = expectedStandardAssetNames(version);
  const actualNames = [...assets.keys()].sort();
  if (actualNames.length !== expectedNames.length
      || actualNames.some((name, index) => name !== expectedNames[index])) {
    throw fail("STANDARD_RELEASE_ASSET_SET_INCOMPLETE", `expected ${expectedNames.length}, found ${actualNames.length}`);
  }
  const finalChecksumAsset = assets.get("SHA256SUMS");
  const finalChecksumBuffer = await downloadAssetBuffer({
    apiBase, repository, asset: finalChecksumAsset, token,
  });
  const finalChecksumText = finalChecksumBuffer.toString("utf8");
  const finalEntries = parseChecksumManifest(finalChecksumText);
  if (finalChecksumText !== plan.text) throw fail("SHA256SUMS_INCOMPLETE", "unified manifest was not persisted");
  if (finalEntries.size !== expectedNames.length - 1) {
    throw fail("SHA256SUMS_INCOMPLETE", "manifest must cover every non-checksum asset");
  }
  for (const name of expectedNames) {
    const asset = assets.get(name);
    if (asset.state !== RELEASE_ASSET_STATE) throw fail("RELEASE_ASSET_NOT_UPLOADED", name);
    if (name === "SHA256SUMS") {
      if (sha256Buffer(finalChecksumBuffer) !== sha256Buffer(Buffer.from(plan.text, "utf8"))) {
        throw fail("RELEASE_ASSET_CONFLICT", name);
      }
      continue;
    }
    const digest = await loadDigestForAsset({ apiBase, repository, asset, token, cache: downloadedSha256 });
    if (finalEntries.get(name) !== digest) throw fail("RELEASE_ASSET_CONFLICT", name);
    if (NATIVE_ASSET_NAMES.includes(name) && digest !== nativeAssets.get(name).sha256) {
      throw fail("NATIVE_RELEASE_ASSET_CONFLICT", name);
    }
  }

  return {
    schema: "zymail-desktop-release-receipt-v1",
    status: "verified",
    tag,
    version,
    source_revision: commitShaOrNull(sourceRevision),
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
        sha256: finalEntries.get(name) || sha256Buffer(finalChecksumBuffer),
        action: actions.get(name) || "reused",
      };
    }),
    checksum_manifest: {
      name: "SHA256SUMS",
      sha256: sha256Buffer(finalChecksumBuffer),
      covered_assets: finalEntries.size,
      replaced: checksumReplaced,
      previous_sha256: oldChecksumDigest,
    },
    verified_at: new Date().toISOString(),
  };
}

function commitShaOrNull(value) {
  return /^[0-9a-f]{40}$/u.test(value || "") ? value : null;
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
