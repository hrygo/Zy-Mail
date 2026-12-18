import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { redactText } from "../install/result.js";
import { validateReleaseIndex } from "../release/online-index.js";
import { compareVersions, parseStableVersion } from "../upgrade/policy.js";

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const RETRYABLE_CHECK_ERRORS = new Set([
  "UPDATE_CHECK_INTERRUPTED", "UPDATE_REGISTRY_NETWORK", "UPDATE_REGISTRY_TIMEOUT", "UPDATE_REGISTRY_UNAVAILABLE",
]);
const MAX_CACHE_BYTES = 32 * 1024;
const MAX_SUMMARY_LENGTH = 4096;
const MAX_LOCK_WAIT_MS = 90_000;
const CHECK_LOCK_POLL_MS = 50;
const SHA256 = /^[a-f0-9]{64}$/u;
const BUILD_ID = /^sha256:[a-f0-9]{32}$/u;
const CHANNELS = new Set(["development", "production"]);
const PLATFORM_ARTIFACTS = new Map([["darwin", "macos_linux"], ["linux", "macos_linux"], ["win32", "windows"]]);

// Only fixed diagnostics cross the persistence and display boundary. Registry
// exceptions can contain request URLs, credentials or local file paths.
const ERRORS = new Map(Object.entries({
  UPDATE_ACTIVE_IDENTITY_UNAVAILABLE: "The active installation identity is unavailable.",
  UPDATE_BUILD_CONFLICT: "The published version has a different build identity.",
  UPDATE_CHANNEL_COLLISION: "The corporate release channel has conflicting signed records at the same sequence. Contact IT.",
  UPDATE_CHANNEL_EXPIRED: "The corporate release channel lease or administrator trust has expired. Contact IT.",
  UPDATE_CHANNEL_INVALID: "The corporate release channel could not be verified. Contact IT.",
  UPDATE_CHANNEL_REPLAY: "The corporate release channel is older than the accepted signed record. Contact IT.",
  UPDATE_CHANNEL_STATE_FAILED: "The local corporate release channel state is unavailable. Contact IT.",
  UPDATE_CHANNEL_UNTRUSTED: "The corporate release channel does not meet administrator trust policy. Contact IT.",
  UPDATE_CHECK_BUSY: "Another update check is still running.",
  UPDATE_CHECK_FAILED: "The update check could not be completed.",
  UPDATE_CHECK_INTERRUPTED: "The update check has not completed.",
  UPDATE_CHECK_NOT_RUN: "No update check has run for this installation and channel.",
  UPDATE_CHECK_PAUSED: "Update checks are paused while the installation is unavailable or in maintenance.",
  UPDATE_INDEX_INVALID: "The release index is invalid.",
  UPDATE_INDEX_UNTRUSTED: "The release index signature could not be verified.",
  UPDATE_DIGEST_MISMATCH: "The downloaded release does not match the signed digest.",
  UPDATE_PLATFORM_UNSUPPORTED: "There is no update artifact for this platform.",
  UPDATE_REGISTRY_AUTH_REQUIRED: "The managed registry credentials need attention.",
  UPDATE_REGISTRY_INVALID_METADATA: "The managed registry returned invalid release metadata.",
  UPDATE_REGISTRY_INVALID_URL: "The managed registry advertised a disallowed download location.",
  UPDATE_REGISTRY_DIGEST_MISMATCH: "The downloaded release does not match the signed digest.",
  UPDATE_REGISTRY_SIZE_MISMATCH: "The downloaded release does not match the signed size.",
  UPDATE_REGISTRY_CA_INVALID: "The managed registry certificate configuration needs attention.",
  UPDATE_REGISTRY_NETWORK: "The managed registry could not be reached.",
  UPDATE_REGISTRY_NOT_FOUND: "The configured channel has no readable release index.",
  UPDATE_REGISTRY_PROXY_ERROR: "The managed registry proxy configuration needs attention.",
  UPDATE_REGISTRY_TIMEOUT: "The managed registry request timed out.",
  UPDATE_REGISTRY_UNAVAILABLE: "The managed registry is temporarily unavailable.",
  UPDATE_STATUS_WRITE_FAILED: "The local update status could not be saved.",
}));

function diagnostic(code) {
  const known = ERRORS.has(code) ? code : "UPDATE_CHECK_FAILED";
  return { code: known, message: ERRORS.get(known) };
}

function checkError(code) {
  const error = diagnostic(code);
  return Object.assign(new Error(error.message), { code: error.code });
}

function validVersion(version) {
  if (typeof version !== "string" || version.length > 50) return false;
  try { parseStableVersion(version); return true; } catch { return false; }
}

function validIdentity(identity) {
  return validVersion(identity?.version) && typeof identity.build_id === "string" && BUILD_ID.test(identity.build_id);
}

function isSha256(value) {
  return typeof value === "string" && SHA256.test(value);
}

function safeSummary(value) {
  const text = redactText(value.toWellFormed())
    .replace(/(?:https?|socks5):\/\/[^\s<>"']+/giu, "[redacted URL]")
    .replace(/\p{Cc}/gu, (character) => "\t\r\n".includes(character) ? character : "");
  return [...text].slice(0, MAX_SUMMARY_LENGTH).join("");
}

/** Derive a local candidate from an already verified signed release index. */
export function createUpdateCandidate({ activeIdentity, index, indexSha256, platform = process.platform }) {
  if (!validIdentity(activeIdentity)) throw checkError("UPDATE_ACTIVE_IDENTITY_UNAVAILABLE");
  if (!isSha256(indexSha256)) throw checkError("UPDATE_INDEX_INVALID");
  validateReleaseIndex(index);
  const direction = compareVersions(index.version, activeIdentity.version);
  const appSha256 = index.artifacts.application.sha256;
  if (direction === 0 && (index.build_id !== activeIdentity.build_id
      || (activeIdentity.package_sha256 !== undefined
        && ![appSha256, `sha256:${appSha256}`].includes(activeIdentity.package_sha256)))) {
    throw checkError("UPDATE_BUILD_CONFLICT");
  }
  if (direction <= 0) return null;

  const platformArtifact = PLATFORM_ARTIFACTS.get(platform);
  if (!platformArtifact) throw checkError("UPDATE_PLATFORM_UNSUPPORTED");
  const platformSha256 = index.artifacts[platformArtifact].sha256;
  const candidateId = createHash("sha256").update(JSON.stringify([
    "zymail-update-candidate-v1", indexSha256, index.channel, activeIdentity.version,
    activeIdentity.build_id, index.version, index.build_id, appSha256, platformArtifact, platformSha256,
  ])).digest("hex");
  return {
    candidate_id: candidateId,
    version: index.version,
    build_id: index.build_id,
    release_summary: safeSummary(index.release_summary),
    minimum_source_version: index.minimum_source_version,
  };
}

function emptyStatus(activeIdentity, channel, code = "UPDATE_CHECK_NOT_RUN") {
  return {
    status: channel ? "check_failed" : "not_configured",
    current_version: validVersion(activeIdentity?.version) ? activeIdentity.version : null,
    channel,
    last_attempt_at: null,
    last_success_at: null,
    candidate: null,
    previous_candidate: null,
    error: channel ? diagnostic(code) : null,
  };
}

function failure(status, code) {
  return {
    ...status,
    status: "check_failed",
    candidate: null,
    previous_candidate: status.candidate ?? status.previous_candidate,
    error: diagnostic(code),
  };
}

function readCacheFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const file = fstatSync(fd);
    if (!file.isFile() || file.size === 0 || file.size > MAX_CACHE_BYTES) return null;
    const buffer = Buffer.alloc(file.size);
    if (readSync(fd, buffer, 0, file.size, 0) !== file.size) return null;
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function timestamp(value) {
  if (typeof value !== "string" || value.length !== 24) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function readCandidate(value, activeVersion) {
  if (!validIdentity(value) || !isSha256(value.candidate_id) || !validVersion(value.minimum_source_version) ||
      typeof value.release_summary !== "string" || compareVersions(value.version, activeVersion) <= 0 ||
      compareVersions(value.minimum_source_version, value.version) > 0) return null;
  return {
    candidate_id: value.candidate_id,
    version: value.version,
    build_id: value.build_id,
    release_summary: safeSummary(value.release_summary),
    minimum_source_version: value.minimum_source_version,
  };
}

function candidateStatus(candidate) {
  if (!candidate) return "up_to_date";
  return "available";
}

function readMatchingStatus(path, activeIdentity, channel) {
  const empty = emptyStatus(activeIdentity, channel);
  const raw = readCacheFile(path);
  if (raw?.schema_version !== 1 || raw.current_version !== activeIdentity.version ||
      raw.active_build_id !== activeIdentity.build_id || raw.channel !== channel) return empty;
  const lastAttempt = timestamp(raw.last_attempt_at);
  const lastSuccess = timestamp(raw.last_success_at);
  if (!lastAttempt) return empty;
  const status = { ...empty, last_attempt_at: lastAttempt, last_success_at: lastSuccess };
  if (raw.status === "check_failed") {
    return { ...status, previous_candidate: lastSuccess ? readCandidate(raw.previous_candidate, activeIdentity.version) : null,
      error: diagnostic(raw.error?.code) };
  }
  if (!lastSuccess) return empty;
  const candidate = readCandidate(raw.candidate, activeIdentity.version);
  const statusName = candidateStatus(candidate);
  const compatibleLegacyStatus = raw.status === "bridge_required" && statusName === "available";
  if (statusName !== raw.status && !compatibleLegacyStatus) return empty;
  return { ...status, status: statusName, candidate, error: null };
}

export function readUpdateStatus({ paths, activeIdentity, channel }) {
  if (!CHANNELS.has(channel)) return emptyStatus(activeIdentity, null);
  if (!validIdentity(activeIdentity)) return emptyStatus(activeIdentity, channel, "UPDATE_ACTIVE_IDENTITY_UNAVAILABLE");
  return readMatchingStatus(join(paths.data, "update-status.json"), activeIdentity, channel);
}

function writeStatus(path, activeIdentity, status) {
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, active_build_id: activeIdentity.build_id, ...status })}\n`,
      { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* a staged file is never read as status */ }
  }
}

function permitted(canCheck) {
  try { return canCheck() === true; } catch { return false; }
}

function pauseReason(canCheck, signal) {
  if (signal?.aborted) return "UPDATE_CHECK_INTERRUPTED";
  return permitted(canCheck) ? null : "UPDATE_CHECK_PAUSED";
}

function openCheckLock(data) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const path = join(data, "update-check.lock");
  try { writeFileSync(path, "", { flag: "wx", mode: 0o600 }); } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  // This database contains no application state. SQLite provides the native
  // cross-process writer lock, including release on abnormal process exit.
  const file = lstatSync(path);
  if (!file.isFile() || file.size !== 0) throw checkError("UPDATE_CHECK_FAILED");
  return new DatabaseSync(path);
}

async function acquireCheckLock(lock, canCheck, signal) {
  const started = performance.now();
  let joined = false;
  while (true) {
    const pause = pauseReason(canCheck, signal);
    if (pause) throw checkError(pause);
    try {
      lock.exec("BEGIN IMMEDIATE");
      return joined;
    } catch (error) {
      if (error?.errcode !== 5) throw error; // SQLITE_BUSY
    }
    joined = true;
    if (performance.now() - started >= MAX_LOCK_WAIT_MS) throw checkError("UPDATE_CHECK_BUSY");
    await delay(CHECK_LOCK_POLL_MS, undefined, { signal });
  }
}

export function automaticCheckDelay(status, now) {
  const elapsed = Number(now()) - Date.parse(status.last_attempt_at);
  if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
  const interval = RETRYABLE_CHECK_ERRORS.has(status.error?.code) ? RETRY_CHECK_INTERVAL_MS : UPDATE_CHECK_INTERVAL_MS;
  return Math.max(0, interval - elapsed);
}

function checkedRecently(status, trigger, now) {
  return trigger === "automatic" && automaticCheckDelay(status, now) > 0;
}

export async function checkForUpdate({
  paths, config, activeIdentity, trigger = "manual", signal, discover, now = Date.now,
  canCheck = () => true, platform = process.platform,
}) {
  const channel = config?.enabled === true && CHANNELS.has(config.channel) ? config.channel : null;
  let previous = readUpdateStatus({ paths, activeIdentity, channel });
  if (!channel || !validIdentity(activeIdentity)) return previous;
  const initialPause = pauseReason(canCheck, signal);
  if (initialPause) return failure(previous, initialPause);
  if (previous.error?.code !== "UPDATE_CHECK_INTERRUPTED" && checkedRecently(previous, trigger, now)) {
    return previous;
  }

  let lock;
  try {
    lock = openCheckLock(paths.data);
    const joined = await acquireCheckLock(lock, canCheck, signal);
    previous = readUpdateStatus({ paths, activeIdentity, channel });
    const pause = pauseReason(canCheck, signal);
    if (pause) return failure(previous, pause);
    if ((joined && previous.last_attempt_at) || checkedRecently(previous, trigger, now)) return previous;

    const path = join(paths.data, "update-status.json");
    const pending = failure({ ...previous, last_attempt_at: new Date(now()).toISOString() }, "UPDATE_CHECK_INTERRUPTED");
    try { writeStatus(path, activeIdentity, pending); } catch { return failure(previous, "UPDATE_STATUS_WRITE_FAILED"); }
    let result;
    try {
      const signed = await discover({ config, signal });
      if (signed?.index?.channel !== channel) throw checkError("UPDATE_INDEX_INVALID");
      const candidate = createUpdateCandidate({ ...signed, activeIdentity, platform });
      result = {
        ...pending,
        status: candidateStatus(candidate),
        last_success_at: new Date(now()).toISOString(),
        candidate,
        previous_candidate: null,
        error: null,
      };
    } catch (error) {
      result = failure(pending, error?.code);
    }
    const finalPause = pauseReason(canCheck, signal);
    if (finalPause) return failure(pending, finalPause);
    try { writeStatus(path, activeIdentity, result); } catch { return failure(pending, "UPDATE_STATUS_WRITE_FAILED"); }
    return result;
  } catch (error) {
    return failure(previous, signal?.aborted ? "UPDATE_CHECK_INTERRUPTED" : error?.code);
  } finally {
    if (lock) lock.close();
  }
}
