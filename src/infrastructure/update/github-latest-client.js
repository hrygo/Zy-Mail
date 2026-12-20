/**
 * Infrastructure client for fetching and cross-verifying the v2.x GitHub
 * Release `latest.json` and `SHA256SUMS` metadata.
 */
import {
  CHECKSUM_MANIFEST_NAME,
  evaluateLatestReleaseUpdate,
  validateLatestReleaseDocument,
} from "../../domain/update/github-latest.js";

export const DEFAULT_GITHUB_REPOSITORY = "hrygo/Zy-Mail";
export const LATEST_METADATA_NAME = "latest.json";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_METADATA_BYTES = 64 * 1024;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function assertAllowedBaseUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw fail("UPDATE_REGISTRY_INVALID_URL", "invalid GitHub release base URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw fail("UPDATE_REGISTRY_INVALID_URL", "release base URL must not contain credentials, query, or fragment");
  }
  if (parsed.protocol === "https:") return parsed.href.replace(/\/+$/u, "");
  const isLoopback = parsed.protocol === "http:"
    && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (allowLoopbackHttp && isLoopback) return parsed.href.replace(/\/+$/u, "");
  throw fail("UPDATE_REGISTRY_INVALID_URL", "release base URL must use https");
}

function defaultReleaseBaseUrl(repository) {
  if (typeof repository !== "string" || !REPOSITORY_RE.test(repository)) {
    throw fail("UPDATE_REGISTRY_INVALID_URL", "invalid GitHub repository identifier");
  }
  return `https://github.com/${repository}/releases/latest/download`;
}

async function fetchBoundedText(url, { fetchImpl, timeoutMs, signal }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(fail("UPDATE_REGISTRY_TIMEOUT", "request timed out")), timeoutMs);
  timer.unref?.();

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        headers: {
          accept: "application/json, text/plain;q=0.9",
          "cache-control": "no-cache",
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        if (controller.signal.reason?.code === "UPDATE_REGISTRY_TIMEOUT") throw controller.signal.reason;
        throw fail("UPDATE_CHECK_INTERRUPTED", "update check aborted");
      }
      throw fail("UPDATE_REGISTRY_NETWORK", String(error?.message ?? "network error"));
    }

    if (response.status === 404) throw fail("UPDATE_REGISTRY_NOT_FOUND", "release metadata not found");
    if (response.status === 429 || response.status >= 500) {
      throw fail("UPDATE_REGISTRY_UNAVAILABLE", `HTTP ${response.status}`);
    }
    if (!response.ok) throw fail("UPDATE_REGISTRY_UNAVAILABLE", `HTTP ${response.status}`);

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_METADATA_BYTES) {
      throw fail("UPDATE_INDEX_INVALID", `metadata payload size out of range (${buffer.length} bytes)`);
    }
    return buffer.toString("utf8");
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetch `latest.json` and `SHA256SUMS` from the GitHub Release latest endpoint
 * and cross-verify their digests before returning the validated release record.
 */
export async function fetchVerifiedLatestRelease({
  repository = DEFAULT_GITHUB_REPOSITORY,
  releaseBaseUrl = null,
  allowLoopbackHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw fail("UPDATE_CHECK_FAILED", "fetch implementation is unavailable");
  }
  const base = assertAllowedBaseUrl(
    releaseBaseUrl ?? defaultReleaseBaseUrl(repository),
    { allowLoopbackHttp },
  );
  const [latestRaw, checksumText] = await Promise.all([
    fetchBoundedText(`${base}/${LATEST_METADATA_NAME}`, { fetchImpl, timeoutMs, signal }),
    fetchBoundedText(`${base}/${CHECKSUM_MANIFEST_NAME}`, { fetchImpl, timeoutMs, signal }),
  ]);

  let parsed;
  try {
    parsed = JSON.parse(latestRaw);
  } catch {
    throw fail("UPDATE_INDEX_INVALID", "latest.json is not valid JSON");
  }
  return validateLatestReleaseDocument(parsed, checksumText);
}

/** End-to-end check against GitHub Release `latest.json` + `SHA256SUMS`. */
export async function checkGithubLatestUpdate({
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  offline = false,
  repository = DEFAULT_GITHUB_REPOSITORY,
  releaseBaseUrl = null,
  allowLoopbackHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  const latest = await fetchVerifiedLatestRelease({
    repository,
    releaseBaseUrl,
    allowLoopbackHttp,
    fetchImpl,
    timeoutMs,
    signal,
  });
  return evaluateLatestReleaseUpdate({
    currentVersion,
    latest,
    platform,
    arch,
    offline,
    repository,
  });
}

export const PUBLIC_RELEASE_CACHE_TTL_MS = 15 * 60 * 1000;
export const PUBLIC_RELEASE_CHECK_TIMEOUT_MS = 8_000;

/**
 * Wrap the latest-release check with a bounded in-memory cache and in-flight
 * de-duplication. The workbench polls GET /api/update/status every minute, so
 * an uncached check would hit GitHub on every poll and could outlive the
 * workbench request timeout. Only successful results are cached.
 */
export function createCachedLatestUpdateChecker({
  check = checkGithubLatestUpdate,
  ttlMs = PUBLIC_RELEASE_CACHE_TTL_MS,
  timeoutMs = PUBLIC_RELEASE_CHECK_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  let cached = null;
  let inflight = null;

  return async function checkLatestUpdate({ currentVersion, force = false } = {}) {
    if (typeof currentVersion !== "string" || currentVersion === "") {
      throw fail("UPDATE_VERSION_INVALID", "current version is required");
    }
    if (force) cached = null;
    if (cached && cached.currentVersion === currentVersion && cached.expiresAt > now()) {
      return cached.value;
    }
    if (inflight && inflight.currentVersion === currentVersion) return inflight.promise;
    const promise = Promise.resolve().then(() => check({ currentVersion, timeoutMs }));
    inflight = { currentVersion, promise };
    try {
      const value = await promise;
      cached = { currentVersion, value, expiresAt: now() + ttlMs };
      return value;
    } finally {
      if (inflight?.promise === promise) inflight = null;
    }
  };
}
