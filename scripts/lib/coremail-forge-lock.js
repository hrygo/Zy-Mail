import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  canonicalJson, CoremailForgeError, exactFields, GIT_REVISION, matches, MAX_JSON_BYTES, measureFile,
  positiveInteger, readBoundedFile, requireCondition, safeName, SHA256, sha256, VERSION,
} from "./coremail-forge-common.js";

const LOCK_SCHEMA = "coremail-forge-lock-v1";
const ROOT_KEYS = ["schema", "repository_id", "release_id", "tag", "version", "source_revision", "assets"];
const ASSET_KEYS = ["id", "name", "bytes", "sha256"];
const MAX_ASSETS = 1000;
const API_ROOT = "https://api.github.com";
const ASSET_HOSTS = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const METADATA_TIMEOUT_MS = 30_000;
const ASSET_TIMEOUT_MS = 600_000;

function validateCommon(lock, code) {
  requireCondition(exactFields(lock, ROOT_KEYS) && lock.schema === LOCK_SCHEMA
    && positiveInteger(lock.repository_id) && positiveInteger(lock.release_id)
    && matches(lock.version, VERSION) && lock.tag === `v${lock.version}`
    && matches(lock.source_revision, GIT_REVISION)
    && Array.isArray(lock.assets) && lock.assets.length > 0 && lock.assets.length <= MAX_ASSETS, code);
  const names = new Set();
  let previousId = 0;
  for (const asset of lock.assets) {
    requireCondition(exactFields(asset, ASSET_KEYS) && positiveInteger(asset.id) && asset.id > previousId
      && safeName(asset.name) && !names.has(asset.name.toLowerCase())
      && positiveInteger(asset.bytes) && matches(asset.sha256, SHA256), code);
    previousId = asset.id;
    names.add(asset.name.toLowerCase());
  }
  return lock;
}

export function validateReleaseLock(lock) {
  return validateCommon(lock, "RELEASE_LOCK_INVALID");
}

export function releaseLockDigest(lock) {
  return sha256(canonicalJson(validateReleaseLock(lock)));
}

function repositoryPath(value) {
  requireCondition(matches(value, /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/?$/i),
    "COREMAIL_FORGE_REPOSITORY_URL_INVALID");
  const [, owner, name] = new URL(value).pathname.split("/");
  const repository = name?.replace(/\.git$/i, "");
  requireCondition(safeName(repository), "COREMAIL_FORGE_REPOSITORY_URL_INVALID");
  return `/repos/${owner}/${repository}`;
}

async function readResponseJson(response) {
  const chunks = [];
  let bytes = 0;
  requireCondition(response.body, "RELEASE_METADATA_INVALID");
  for await (const chunk of response.body) {
    bytes += chunk.length;
    requireCondition(bytes <= MAX_JSON_BYTES, "RELEASE_METADATA_INVALID");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function createGitHubReleaseSource({ repositoryUrl, token, fetch = globalThis.fetch, signal } = {}) {
  const base = repositoryPath(repositoryUrl);

  async function request(url, { headers = {}, timeoutMs }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try { return await fetch(url, { headers, redirect: "manual", signal: requestSignal }); }
    catch { throw new CoremailForgeError("GITHUB_REQUEST_FAILED"); }
  }

  function apiHeaders(accept) {
    return {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  async function json(path) {
    const response = await request(`${API_ROOT}${base}${path}`, {
      headers: apiHeaders("application/vnd.github+json"),
      timeoutMs: METADATA_TIMEOUT_MS,
    });
    requireCondition(response.status === 200, "GITHUB_METADATA_UNAVAILABLE");
    try { return await readResponseJson(response); }
    catch { throw new CoremailForgeError("RELEASE_METADATA_INVALID"); }
  }

  async function revision(tag) {
    let object = (await json(`/git/ref/tags/${tag}`))?.object;
    for (let depth = 0; depth < 5; depth += 1) {
      requireCondition(matches(object?.sha, GIT_REVISION), "RELEASE_METADATA_INVALID");
      if (object.type === "commit") return object.sha;
      requireCondition(object.type === "tag", "RELEASE_METADATA_INVALID");
      object = (await json(`/git/tags/${object.sha}`))?.object;
    }
    throw new CoremailForgeError("RELEASE_METADATA_INVALID");
  }

  async function assets(releaseId) {
    const result = [];
    for (let page = 1; page <= 11; page += 1) {
      const rows = await json(`/releases/${releaseId}/assets?per_page=100&page=${page}`);
      requireCondition(Array.isArray(rows) && rows.length <= 100 && result.length + rows.length <= MAX_ASSETS,
        "RELEASE_METADATA_INVALID");
      result.push(...rows.map((row) => {
        requireCondition(row?.state === "uploaded" && matches(row.digest, /^sha256:[0-9a-f]{64}$/),
          "RELEASE_METADATA_INVALID");
        return { id: row.id, name: row.name, bytes: row.size, sha256: row.digest.slice(7) };
      }));
      if (rows.length < 100) return result.sort((left, right) => left.id - right.id);
    }
    throw new CoremailForgeError("RELEASE_METADATA_INVALID");
  }

  async function snapshot(releaseId) {
    const [repository, release] = await Promise.all([
      json(""), json(`/releases/${releaseId ?? "latest"}`),
    ]);
    requireCondition(positiveInteger(repository?.id) && positiveInteger(release?.id)
      && (releaseId === undefined || release.id === releaseId)
      && release.draft === false && release.prerelease === false
      && typeof release.tag_name === "string" && release.tag_name.startsWith("v")
      && matches(release.tag_name.slice(1), VERSION), "RELEASE_METADATA_INVALID");
    const [sourceRevision, assetRows] = await Promise.all([revision(release.tag_name), assets(release.id)]);
    return validateCommon({
      schema: LOCK_SCHEMA,
      repository_id: repository.id,
      release_id: release.id,
      tag: release.tag_name,
      version: release.tag_name.slice(1),
      source_revision: sourceRevision,
      assets: assetRows,
    }, "RELEASE_METADATA_INVALID");
  }

  async function asset(assetId) {
    let response = await request(`${API_ROOT}${base}/releases/assets/${assetId}`, {
      headers: apiHeaders("application/octet-stream"),
      timeoutMs: ASSET_TIMEOUT_MS,
    });
    if (response.status === 302) {
      let target;
      try { target = new URL(response.headers.get("location")); }
      catch { throw new CoremailForgeError("GITHUB_ASSET_REDIRECT_INVALID"); }
      requireCondition(target.protocol === "https:" && ASSET_HOSTS.has(target.hostname)
        && !target.username && !target.password && !target.port && !target.hash, "GITHUB_ASSET_REDIRECT_INVALID");
      if (response.body) await response.body.cancel();
      response = await request(target, { timeoutMs: ASSET_TIMEOUT_MS });
    }
    requireCondition(response.status === 200 && response.body, "GITHUB_ASSET_UNAVAILABLE");
    return response.body;
  }

  return { snapshot, asset };
}

export async function lockLatestRelease(source) {
  return validateReleaseLock(await source.snapshot());
}

async function revalidateRelease(lock, source) {
  const fresh = await source.snapshot(lock.release_id);
  requireCondition(releaseLockDigest(fresh) === releaseLockDigest(lock), "LOCKED_RELEASE_CHANGED");
}

async function stageAsset(destination, source, asset, signal) {
  const body = await source.asset(asset.id);
  const hash = createHash("sha256");
  let bytes = 0;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > asset.bytes) return callback(new CoremailForgeError("ASSET_INTEGRITY_MISMATCH"));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(body, verify, createWriteStream(join(destination, asset.name), { flags: "wx", mode: 0o600 }), { signal });
  requireCondition(bytes === asset.bytes && hash.digest("hex") === asset.sha256, "ASSET_INTEGRITY_MISMATCH");
}

export async function verifyPublisherChecksums(lock, root) {
  requireCondition(lock.assets.some(({ name }) => name === "SHA256SUMS"), "PUBLISHER_CHECKSUM_MISSING");
  const expected = new Map(lock.assets.filter(({ name }) => name !== "SHA256SUMS")
    .map(({ name, sha256: digest }) => [name, digest]));
  const body = await readBoundedFile(join(root, "SHA256SUMS"));
  const lines = body.toString("utf8").trimEnd().split(/\r?\n/);
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line);
    requireCondition(match && expected.get(match[2]) === match[1], "PUBLISHER_CHECKSUM_MISMATCH");
    expected.delete(match[2]);
  }
  requireCondition(expected.size === 0, "PUBLISHER_CHECKSUM_MISMATCH");
}

export async function verifyLockedReleaseFiles(lock, root, { names } = {}) {
  validateReleaseLock(lock);
  requireCondition((await lstat(root)).isDirectory(), "MATERIALS_DIRECTORY_INVALID");
  const selected = names ? new Set(["SHA256SUMS", ...names]) : null;
  for (const asset of lock.assets) {
    if (selected && !selected.delete(asset.name)) continue;
    let measured;
    try { measured = await measureFile(join(root, asset.name), asset.bytes); }
    catch { throw new CoremailForgeError("ASSET_INTEGRITY_MISMATCH"); }
    requireCondition(measured.bytes === asset.bytes && measured.sha256 === asset.sha256, "ASSET_INTEGRITY_MISMATCH");
  }
  requireCondition(!selected?.size, "ORIGINAL_ASSET_MISSING");
  await verifyPublisherChecksums(lock, root);
}

export async function stageLockedRelease({ lock, source, destination, signal }) {
  validateReleaseLock(lock);
  await revalidateRelease(lock, source);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch { throw new CoremailForgeError("STAGE_DESTINATION_UNAVAILABLE"); }
  try {
    for (const asset of lock.assets) await stageAsset(destination, source, asset, signal);
    await verifyPublisherChecksums(lock, destination);
    await revalidateRelease(lock, source);
    return {
      schema: "coremail-forge-stage-v1", status: "verified", release_id: lock.release_id,
      version: lock.version, lock_sha256: releaseLockDigest(lock), asset_count: lock.assets.length,
    };
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}
