import { spawn as spawnChild, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { redactText } from "../install/result.js";
import { describeInstallProgress } from "../install/progress.js";
import { readMigrationHandoff } from "../migration-v2/handoff.js";
import { compareVersions, parseStableVersion } from "../upgrade/policy.js";
import { applyUpdate } from "./apply.js";
import { readUpdateStatus } from "./check.js";
import { readManagedInstallSource } from "./install-source.js";
import { readUpdateInstallation } from "./installation.js";
import { runVerifiedInstaller } from "./installer.js";
import { prepareRelease } from "./service.js";
import { canReplaceStaleRetainedTransaction, inspectRetainedUpdateSwitch, readRetainedUpdate, readRetainedUpdateReceipt,
  retainedUpdatePolicyChanged, retainedVerificationSuperseded } from "./transaction.js";
import { verifyOnlineInstall } from "./verify-install.js";

const CANDIDATE_ID = /^[a-f0-9]{64}$/u;
const MAX_APPLY_STATUS_BYTES = 32 * 1024;
const WORKER_STARTUP_GRACE_MS = 15_000;
const STATES = new Set(["running", "ready", "needs_user_action", "failed"]);
const HANDOFF_STATUSES = new Set(["pending", "completed", "superseded"]);
const PHASES = new Set([
  "preparing", "installing", "verifying", "ready", "handoff",
  "recovery_required", "verification", "migration_handoff", "failed",
]);
const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));
const activeTasks = new Map();

function processIsAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isValidVersion(value) {
  if (typeof value !== "string" || value.length > 50) return false;
  try {
    parseStableVersion(value);
    return true;
  } catch {
    return false;
  }
}

function hasConsistentHomePaths(paths) {
  return Boolean(paths?.data && paths?.zymailHome && paths.data === join(paths.zymailHome, "data"));
}

function readRetainedSafe(paths) {
  if (!hasConsistentHomePaths(paths)) return null;
  try {
    return readRetainedUpdate(paths);
  } catch {
    return null;
  }
}

function applyDirectory(paths) {
  return join(paths.data, "online-update");
}

function applyStatusPath(paths) {
  return join(applyDirectory(paths), "apply-status.json");
}

function readBoundedJson(path, maxBytes = MAX_APPLY_STATUS_BYTES) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size);
    if (readSync(fd, buffer, 0, stat.size, 0) !== stat.size) return null;
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeApplyStatus(paths, record) {
  if (!paths?.data) return;
  const directory = applyDirectory(paths);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = applyStatusPath(paths);
  const temporary = `${target}.${randomUUID()}.partial`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, ...record })}\n`, {
      flag: "wx", mode: 0o600, flush: true,
    });
    renameSync(temporary, target);
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* staged file is disposable */ }
  }
}

function patchWorkerPidIfUnchanged(paths, startedAt, pid) {
  if (!paths?.data || !Number.isInteger(pid) || pid <= 0) return;
  const current = sanitizeStoredApplyStatus(readBoundedJson(applyStatusPath(paths)));
  if (!current || current.started_at !== startedAt || current.state !== "running" || current.pid !== null) {
    return;
  }
  try {
    writeApplyStatus(paths, { ...current, pid });
  } catch {
    /* worker owns further progress updates */
  }
}

function safeMessage(value, fallback = "正在处理软件更新…") {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return redactText(value.toWellFormed())
    .replace(/(?:https?|socks5):\/\/[^\s<>"']+/giu, "[redacted URL]")
    .replace(/\p{Cc}/gu, "")
    .slice(0, 512);
}

function sanitizeNextActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.slice(0, 12)
    .filter((item) => typeof item?.code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/u.test(item.code))
    .map((item) => ({
      code: item.code,
      interactive: item.interactive === true,
      ...(typeof item.command === "string" && item.command.length <= 120 ? { command: item.command } : {}),
    }));
}

function safeDownload(received, total) {
  return Number.isSafeInteger(received) && Number.isSafeInteger(total) && received >= 0 && received <= total && total > 0
    ? { received_bytes: received, total_bytes: total } : null;
}

function safeAbsolutePath(value) {
  return typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !/\p{Cc}/u.test(value);
}

function sanitizeMigrationHandoff(raw) {
  if (!raw || !HANDOFF_STATUSES.has(raw.status) || !isValidVersion(raw.source_version)
      || !isValidVersion(raw.target_version) || !safeAbsolutePath(raw.backup_path)
      || !safeAbsolutePath(raw.handoff_path) || typeof raw.prompt !== "string"
      || raw.prompt.length === 0 || raw.prompt.length > 4096 || /\p{Cc}/u.test(raw.prompt)) return null;
  return {
    status: raw.status,
    source_version: raw.source_version,
    target_version: raw.target_version,
    handoff_path: raw.handoff_path,
    ...(safeAbsolutePath(raw.guide_path) ? { guide_path: raw.guide_path } : {}),
    backup_path: raw.backup_path,
    prompt: raw.prompt,
  };
}

function migrationHandoffStillPending(handoff, activeIdentity = null) {
  if (handoff?.status !== "pending") return false;
  if (activeIdentity?.version && activeIdentity.version !== handoff.source_version) return false;
  try {
    const current = readMigrationHandoff(handoff.handoff_path);
    return current.status === "pending"
      && current.source_version === handoff.source_version
      && current.target_version === handoff.target_version;
  } catch {
    return false;
  }
}

function withoutClosedMigrationHandoff(raw, activeIdentity) {
  const migrationPending = migrationHandoffStillPending(raw?.migration_handoff, activeIdentity);
  const reachedTarget = activeIdentity?.version && activeIdentity.version === raw?.migration_handoff?.target_version;
  if (migrationPending) {
    return {
      migrationPending,
      raw: {
        ...raw, state: "needs_user_action", phase: "migration_handoff", pid: null,
        error_code: "UPDATE_MIGRATION_HANDOFF", resume_available: false,
        message: "已暂存目标版本，等待数据迁移。",
        next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
      },
    };
  }
  return {
    migrationPending,
    raw: raw?.migration_handoff
      ? {
        ...raw,
        migration_handoff: undefined,
        ...(reachedTarget ? {
          state: "ready", phase: "ready", error_code: null,
          message: "目标版本已安装，数据迁移已完成。", resume_available: false, next_actions: [],
        } : {}),
      }
      : raw,
  };
}

function storedMigrationHandoff(paths, raw) {
  if (!raw) return null;
  const receipt = readBoundedJson(join(applyDirectory(paths), "last-receipt.json"), 16 * 1024);
  if (!receipt || receipt.candidate_id !== raw.candidate_id || receipt.target_version !== raw.target_version) return null;
  const handoff = sanitizeMigrationHandoff(receipt.migration_handoff);
  return handoff?.status === "pending" && handoff.source_version !== handoff.target_version ? handoff : null;
}

function applyStatusWithStoredHandoff(paths, raw) {
  if (!raw || raw.migration_handoff) return raw;
  const migrationHandoff = storedMigrationHandoff(paths, raw);
  return migrationHandoff ? { ...raw, migration_handoff: migrationHandoff } : raw;
}

function sanitizeStoredApplyStatus(raw) {
  if (!raw || raw.schema_version !== 1 || !STATES.has(raw.state) || !PHASES.has(raw.phase)) return null;
  if (!CANDIDATE_ID.test(raw.candidate_id ?? "") || typeof raw.target_version !== "string") return null;
  const download = raw.state === "running" && raw.phase === "preparing" && safeDownload(raw.download?.received_bytes, raw.download?.total_bytes);
  const migrationHandoff = sanitizeMigrationHandoff(raw.migration_handoff);
  return {
    candidate_id: raw.candidate_id,
    target_version: raw.target_version,
    state: raw.state,
    phase: raw.phase,
    message: safeMessage(raw.message),
    started_at: typeof raw.started_at === "string" ? raw.started_at : null,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
    pid: Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null,
    error_code: typeof raw.error_code === "string" ? raw.error_code : null,
    job_id: typeof raw.job_id === "string" ? raw.job_id : null,
    resume_available: raw.resume_available === true,
    next_actions: sanitizeNextActions(raw.next_actions),
    ...(migrationHandoff ? { migration_handoff: migrationHandoff } : {}),
    ...(download ? { download } : {}),
  };
}

function publicApplyStatus(record) {
  if (!record) return null;
  return {
    candidate_id: record.candidate_id,
    target_version: record.target_version,
    state: record.state,
    phase: record.phase,
    message: record.message,
    started_at: record.started_at,
    updated_at: record.updated_at,
    error_code: record.error_code,
    job_id: record.job_id,
    resume_available: record.resume_available,
    next_actions: record.next_actions,
    ...(record.migration_handoff ? { migration_handoff: record.migration_handoff } : {}),
    ...(record.download ? { download: record.download } : {}),
  };
}

export function isUpdateTransactionLocked(paths) {
  if (!paths?.data) return false;
  const lockFile = join(applyDirectory(paths), "apply-lock.sqlite");
  let stat;
  try {
    stat = lstatSync(lockFile);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.nlink !== 1) return false;
  let db;
  try {
    db = new DatabaseSync(lockFile);
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK;");
    return false;
  } catch (error) {
    return error?.errcode === 5 || error?.errcode === 6;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function completedMigrationStatus(retained) {
  return {
    candidate_id: retained.candidate_id,
    target_version: retained.target.version,
    state: "ready",
    phase: "ready",
    message: "目标版本已安装，数据迁移已完成。",
    started_at: null,
    updated_at: null,
    error_code: null,
    job_id: retained.job_id ?? null,
    resume_available: false,
    next_actions: [],
  };
}

function retainedRecovery(paths, retained) {
  try { return retained && inspectRetainedUpdateSwitch(paths, retained); }
  catch { return { phase: "blocked" }; }
}

function retainedCanResume(paths, retained) {
  const recovery = retainedRecovery(paths, retained);
  return recovery ? recovery.phase !== "blocked" : retained.state !== "recovery_required";
}

function statusFromRetained(paths, retained, { activeIdentity = null } = {}) {
  let receipt;
  try { receipt = readRetainedUpdateReceipt(paths, retained); } catch { /* Show only the retained transaction facts. */ }
  const migrationHandoff = sanitizeMigrationHandoff(receipt?.migration_handoff);
  const migrationPending = migrationHandoffStillPending(migrationHandoff, activeIdentity);
  if (migrationHandoff && !migrationPending) {
    const reachedTarget = !activeIdentity?.version || activeIdentity.version === migrationHandoff.target_version;
    return migrationHandoff.status === "completed" && reachedTarget
      ? completedMigrationStatus(retained)
      : null;
  }
  const handoff = retained.state === "handoff";
  const nextActions = receipt?.next_actions ?? [];
  const locked = isUpdateTransactionLocked(paths);
  const resumeAvailable = !locked && retainedCanResume(paths, retained) && (!handoff || nextActions.length > 0);
  const recovery = retainedRecovery(paths, retained);
  return {
    candidate_id: retained.candidate_id,
    target_version: retained.target.version,
    state: locked ? "running" : handoff ? "needs_user_action" : "failed",
    phase: PHASES.has(retained.state) ? retained.state : "failed",
    message: locked ? "正在继续原安装或更新任务…" : handoff
      ? "更新需要完成一项交接。"
      : resumeAvailable
        ? "上次更新尚未完成，可点击继续更新恢复。"
        : "升级需要核对恢复状态，请联系支持人员或保留现场。",
    started_at: null,
    updated_at: null,
    error_code: receipt?.error_code ?? null,
    job_id: recovery?.jobId ?? retained.job_id ?? null,
    resume_available: resumeAvailable,
    next_actions: nextActions,
    ...(migrationHandoff ? { migration_handoff: migrationHandoff } : {}),
  };
}

function staleApplyReason(raw, { activeIdentity = null, status = null, migrationPending = false } = {}) {
  if (!raw || raw.state === "running" || migrationPending) return null;
  if (raw.phase === "migration_handoff") return "migration_closed";
  if (raw.state === "ready") {
    if (status?.status === "available" || status?.status === "bridge_required") {
      return "superseded_ready";
    }
    if (activeIdentity?.version && activeIdentity.version !== raw.target_version) {
      return "version_changed";
    }
    return null;
  }
  if (activeIdentity?.version && isValidVersion(activeIdentity.version) && isValidVersion(raw.target_version)
      && compareVersions(activeIdentity.version, raw.target_version) >= 0) {
    return "version_reached";
  }
  if (status?.candidate?.candidate_id && status.candidate.candidate_id !== raw.candidate_id) {
    return "newer_candidate";
  }
  if (status?.status === "available" &&
    (raw.error_code === "UPDATE_TARGET_CHANGED" || raw.error_code === "UPDATE_SOURCE_CHANGED") &&
    Date.parse(status.last_success_at) > Date.parse(raw.updated_at)) return "rechecked";
  return null;
}

export function clearStaleApplyStatus({
  paths,
  activeIdentity = null,
  channel = null,
  status = null,
} = {}) {
  if (!paths?.data) return false;
  const stored = applyStatusWithStoredHandoff(paths, sanitizeStoredApplyStatus(readBoundedJson(applyStatusPath(paths))));
  const { raw, migrationPending } = withoutClosedMigrationHandoff(stored, activeIdentity);
  if (!raw || raw.state === "running") return false;
  const retained = readRetainedSafe(paths);
  const matchingRetained = retained && !retainedVerificationSuperseded(retained, activeIdentity)
    && (!channel || retained.channel === channel || retainedRecovery(paths, retained))
    && retained.candidate_id === raw.candidate_id
    ? retained
    : null;
  if (matchingRetained && statusFromRetained(paths, matchingRetained, { activeIdentity }) !== null) return false;
  if (!staleApplyReason(raw, { activeIdentity, status, migrationPending })) return false;
  try {
    rmSync(applyStatusPath(paths), { force: true });
    return true;
  } catch {
    return false;
  }
}

export function readWebuiUpdateApplyStatus({
  paths,
  activeIdentity = null,
  channel = null,
  status = null,
  now = Date.now,
  isProcessAlive = processIsAlive,
} = {}) {
  if (!paths?.data) return null;
  const stored = applyStatusWithStoredHandoff(paths, sanitizeStoredApplyStatus(readBoundedJson(applyStatusPath(paths))));
  const { raw, migrationPending } = withoutClosedMigrationHandoff(stored, activeIdentity);
  const retained = readRetainedSafe(paths);
  const matchingRetained = retained && !retainedVerificationSuperseded(retained, activeIdentity)
    && (!channel || retained.channel === channel || retainedRecovery(paths, retained))
    ? retained
    : null;

  if (!raw) {
    return matchingRetained ? statusFromRetained(paths, matchingRetained, { activeIdentity }) : null;
  }

  if (raw.state === "running") {
    const inMemory = activeTasks.has(paths.data);
    const locked = isUpdateTransactionLocked(paths);
    const updatedMs = raw.updated_at ? Date.parse(raw.updated_at) : NaN;
    const withinGrace = Number.isFinite(updatedMs) && (Number(now()) - updatedMs) < WORKER_STARTUP_GRACE_MS;
    const workerAlive = withinGrace && (raw.pid === null || isProcessAlive(raw.pid));
    if (!inMemory && !locked && !workerAlive) {
      if (matchingRetained?.state === "handoff" || matchingRetained?.state === "recovery_required") {
        return statusFromRetained(paths, matchingRetained, { activeIdentity });
      }
      const resumeAvailable = Boolean(
        matchingRetained
        && matchingRetained.candidate_id === raw.candidate_id
        && retainedCanResume(paths, matchingRetained),
      );
      return publicApplyStatus({
        ...raw,
        state: "failed",
        phase: matchingRetained?.state && PHASES.has(matchingRetained.state) ? matchingRetained.state : "failed",
        error_code: "UPDATE_INSTALLER_INTERRUPTED",
        message: resumeAvailable
          ? "更新过程意外中断，可点击继续更新恢复。"
          : "更新过程意外中断，请重新检查更新后再试。",
        resume_available: resumeAvailable,
      });
    }
    return publicApplyStatus(raw);
  }

  if (matchingRetained) {
    const retainedStatus = statusFromRetained(paths, matchingRetained, { activeIdentity });
    if (retainedStatus === null) return null;
    if (matchingRetained.candidate_id !== raw.candidate_id || raw.state === "ready" ||
      matchingRetained.state === "recovery_required" ||
      (matchingRetained.state === "handoff" && raw.state !== "needs_user_action")) {
      return retainedStatus;
    }
    return publicApplyStatus({
      ...raw,
      resume_available: retainedCanResume(paths, matchingRetained),
    });
  }

  if (staleApplyReason(raw, { activeIdentity, status, migrationPending })) {
    return null;
  }

  return publicApplyStatus(raw);
}

export function recordWorkerFailure({
  paths,
  candidateId,
  code = "UPDATE_INSTALL_FAILED",
  message = "后台更新未能完成，请重新检查更新后再试。",
  now = Date.now,
} = {}) {
  if (!paths?.data || !CANDIDATE_ID.test(candidateId ?? "")) return false;
  const existing = sanitizeStoredApplyStatus(readBoundedJson(applyStatusPath(paths)));
  const retained = readRetainedSafe(paths);
  const resumeAvailable = Boolean(
    retained
    && retained.candidate_id === candidateId
    && retainedCanResume(paths, retained),
  );
  const iso = new Date(now()).toISOString();
  try {
    writeApplyStatus(paths, {
      candidate_id: candidateId,
      target_version: existing?.target_version ?? retained?.target?.version ?? "unknown",
      state: "failed",
      phase: "failed",
      message: safeMessage(message, "后台更新未能完成，请重新检查更新后再试。"),
      started_at: existing?.started_at ?? iso,
      updated_at: iso,
      pid: null,
      error_code: typeof code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/u.test(code) ? code : "UPDATE_INSTALL_FAILED",
      job_id: existing?.job_id ?? retained?.job_id ?? null,
      resume_available: resumeAvailable,
      next_actions: [],
      ...(existing?.migration_handoff ? { migration_handoff: existing.migration_handoff } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

export function workerEnv(paths, baseEnv = process.env) {
  const env = { ...baseEnv, NO_COLOR: "1" };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  if (paths?.zymailHome && paths?.home && paths.home !== paths.zymailHome) {
    env.HOME = paths.home;
    env.USERPROFILE = paths.home;
  }
  if (paths?.zymailHome) env.ZYMAIL_HOME = paths.zymailHome;
  if (paths?.appRoot) {
    if (process.platform === "win32") env.LOCALAPPDATA = dirname(dirname(paths.appRoot));
    else env.XDG_DATA_HOME = dirname(paths.appRoot);
  }
  if (paths?.wrapperPath && process.platform === "win32") {
    env.APPDATA = dirname(dirname(paths.wrapperPath));
  }
  return env;
}

export function spawnDetachedWorker({
  nodeExecutable,
  workerPath = WORKER_PATH,
  candidateId,
  paths,
  platform = process.platform,
  spawn = spawnChild,
  spawnSyncImpl = spawnSync,
} = {}) {
  const cwd = dirname(workerPath);
  const env = workerEnv(paths);
  if (platform === "linux") {
    const unitName = `zymail-update-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    try {
      const probe = spawnSyncImpl("systemd-run", [
        "--user", "--no-block", "--collect",
        `--unit=${unitName}`,
        `--working-directory=${cwd}`,
        "--",
        nodeExecutable,
        workerPath,
        "--candidate",
        candidateId,
      ], {
        cwd,
        env,
        stdio: "ignore",
        timeout: 5000,
      });
      if (!probe?.error && probe?.status === 0) {
        return { pid: null, managedBySystemd: true };
      }
    } catch {
      /* fall back to detached spawn */
    }
  }
  const child = spawn(nodeExecutable, [workerPath, "--candidate", candidateId], {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref?.();
  return { pid: Number.isInteger(child?.pid) ? child.pid : null, managedBySystemd: false };
}

export async function runWebuiUpdateApply({
  candidateId,
  paths,
  config,
  now = Date.now,
  pid = process.pid,
  targetVersion: initialTargetVersion = null,
  startedAt: initialStartedAt = null,
  readSource = readManagedInstallSource,
  readInstallation = readUpdateInstallation,
  readStatus = readUpdateStatus,
  prepare = prepareRelease,
  restore,
  reloadConfig,
  launcher = runVerifiedInstaller,
  verify = verifyOnlineInstall,
} = {}) {
  const existing = sanitizeStoredApplyStatus(readBoundedJson(applyStatusPath(paths)));
  const startedAt = initialStartedAt
    || (existing?.candidate_id === candidateId && existing.started_at ? existing.started_at : null)
    || new Date(now()).toISOString();
  let targetVersion = initialTargetVersion
    || (existing?.candidate_id === candidateId && existing.target_version !== "unknown" ? existing.target_version : null);
  let lastState = {
    candidate_id: candidateId,
    target_version: targetVersion || "unknown",
    state: "running",
    phase: "preparing",
    message: "正在下载并校验更新包…",
    started_at: startedAt,
    updated_at: startedAt,
    pid,
    error_code: null,
    job_id: existing?.job_id ?? null,
    resume_available: false,
    next_actions: [],
    ...(existing?.migration_handoff ? { migration_handoff: existing.migration_handoff } : {}),
  };

  const persist = (patch) => {
    lastState = {
      ...lastState,
      download: undefined,
      ...patch,
      updated_at: new Date(now()).toISOString(),
    };
    try { writeApplyStatus(paths, lastState); } catch { /* status persistence is best-effort */ }
  };

  if (targetVersion) {
    persist({});
  }

  let lastProgressKey;
  let lastProgressAt = 0;
  const onProgress = (event) => {
    const message = describeInstallProgress(event);
    if (!message) return;
    const { stage, artifact, phase, receivedBytes, totalBytes } = event;
    const download = phase === "download" ? safeDownload(receivedBytes, totalBytes) : null;
    const key = artifact ? `${artifact}/${phase}` : stage;
    const time = performance.now();
    if (lastProgressKey === key && time - lastProgressAt < 1_000 && (!download || receivedBytes !== totalBytes)) return;
    lastProgressKey = key;
    lastProgressAt = time;
    persist({ message, ...(download ? { download } : {}) });
  };

  const wrappedPrepare = async (options) => {
    targetVersion = options?.candidate?.version || targetVersion || "unknown";
    persist({
      target_version: targetVersion,
      state: "running",
      phase: "preparing",
      message: "正在下载并校验更新包…",
    });
    return prepare(options);
  };

  const wrappedRestore = restore
    ? async (options) => {
      targetVersion = options?.target?.version || targetVersion || "unknown";
      persist({
        target_version: targetVersion,
        state: "running",
        phase: "preparing",
        message: "正在恢复已下载的更新包…",
      });
      return restore(options);
    }
    : undefined;

  const wrappedLauncher = async (options) => {
    targetVersion = options?.prepared?.index?.version || targetVersion || "unknown";
    persist({
      target_version: targetVersion,
      state: "running",
      phase: "installing",
      message: "正在安装新版本并重启本地服务…",
    });
    return launcher(options);
  };

  const wrappedVerify = async (options) => {
    targetVersion = options?.target?.version || targetVersion || "unknown";
    persist({
      target_version: targetVersion,
      state: "running",
      phase: "verifying",
      message: "正在校验新版本服务状态…",
    });
    return verify(options);
  };

  try {
    const result = await applyUpdate({
      candidateId,
      paths,
      config,
      reloadConfig,
      confirm: async (details) => {
        targetVersion = details?.target_version || targetVersion || "unknown";
        persist({
          target_version: targetVersion,
          state: "running",
          phase: "preparing",
          message: details?.resume ? "正在恢复未完成的更新…" : "正在下载并校验更新包…",
        });
        return true;
      },
      readSource,
      readInstallation,
      readStatus,
      onProgress,
      prepare: wrappedPrepare,
      ...(wrappedRestore ? { restore: wrappedRestore } : {}),
      launcher: wrappedLauncher,
      verify: wrappedVerify,
    });

    const jobId = result.data?.job_id ?? lastState.job_id ?? null;
    const resolvedVersion = result.data?.target_version || targetVersion || "unknown";
    const migrationHandoff = sanitizeMigrationHandoff(result.data?.migration_handoff);

    if (result.status === "ready") {
      persist({
        target_version: resolvedVersion,
        state: "ready",
        phase: "ready",
        message: `已安装 Zy-Mail ${resolvedVersion}，工作台已通过运行检查。`,
        pid: null,
        error_code: null,
        job_id: jobId,
        resume_available: false,
        next_actions: [],
        migration_handoff: migrationHandoff,
      });
      return result;
    }

    if (result.status === "needs_user_action") {
      persist({
        target_version: resolvedVersion,
        state: "needs_user_action",
        phase: migrationHandoff ? "migration_handoff" : "handoff",
        message: safeMessage(result.message, "请按提示完成后续确认后继续更新。"),
        pid: null,
        error_code: result.code ?? "UPDATE_INSTALL_HANDOFF",
        job_id: jobId,
        resume_available: !migrationHandoff,
        next_actions: sanitizeNextActions(result.data?.next_actions),
        migration_handoff: migrationHandoff,
      });
      return result;
    }

    const retained = readRetainedSafe(paths);
    const resumeAvailable = Boolean(
      retained
        && retained.candidate_id === candidateId
      && retainedCanResume(paths, retained),
    );
    const failedPhase = PHASES.has(result.data?.phase) ? result.data.phase : "failed";
    persist({
      target_version: resolvedVersion,
      state: "failed",
      phase: failedPhase,
      message: safeMessage(result.message, "更新未完成，可重试继续更新。"),
      pid: null,
      error_code: result.code ?? "UPDATE_INSTALL_FAILED",
      job_id: jobId,
      resume_available: resumeAvailable,
      next_actions: sanitizeNextActions(result.data?.next_actions),
      migration_handoff: undefined,
    });
    return result;
  } catch (error) {
    const retained = readRetainedSafe(paths);
    const resumeAvailable = Boolean(
      retained
        && retained.candidate_id === candidateId
      && retainedCanResume(paths, retained),
    );
    persist({
      state: "failed",
      phase: "failed",
      message: "更新未完成，请稍后重试。",
      pid: null,
      error_code: typeof error?.code === "string" ? error.code : "UPDATE_INSTALL_FAILED",
      resume_available: resumeAvailable,
      next_actions: [],
      migration_handoff: undefined,
    });
    throw error;
  }
}

export function startWebuiUpdateApply({
  candidateId,
  paths,
  config,
  now = Date.now,
  readSource = readManagedInstallSource,
  readInstallation = readUpdateInstallation,
  readStatus = readUpdateStatus,
  prepare,
  restore,
  launcher,
  verify,
  spawnWorker,
  reloadConfig,
} = {}) {
  if (typeof candidateId !== "string" || !CANDIDATE_ID.test(candidateId)) {
    return { accepted: false, statusCode: 400, code: "INPUT_INVALID", message: "候选版本标识无效。" };
  }
  if (!paths?.data) {
    return { accepted: false, statusCode: 409, code: "UPDATE_SOURCE_UNKNOWN", message: "当前安装路径无法执行在线更新。" };
  }

  const original = readRetainedSafe(paths);
  const recovery = retainedRecovery(paths, original);
  let policyChanged = false;
  if (!recovery && original) {
    try { policyChanged = retainedUpdatePolicyChanged(paths, original, config); }
    catch { /* Invalid retained authorization cannot be replaced. */ }
  }
  if (config?.enabled !== true && !(original?.candidate_id === candidateId && (recovery || policyChanged))) {
    return { accepted: false, statusCode: 409, code: "UPDATE_NOT_CONFIGURED", message: "在线更新尚未启用，请联系管理员配置更新源。" };
  }
  const running = readInstallation({ install: paths });
  const existing = readWebuiUpdateApplyStatus({
    paths,
    activeIdentity: running?.activeIdentity ?? null,
    channel: config?.channel,
    now,
  });
  if (existing?.state === "running" || activeTasks.has(paths.data) || isUpdateTransactionLocked(paths)) {
    if (existing?.candidate_id === candidateId) {
      return { accepted: true, statusCode: 202, apply: existing };
    }
    return { accepted: false, statusCode: 409, code: "UPDATE_IN_PROGRESS", message: "已有在线安装或升级正在运行。" };
  }

  let retained = original;
  let targetVersion;
  if (retained) {
    const matchesRetained = retained.candidate_id === candidateId && (retained.channel === config?.channel || recovery || policyChanged);
    if (!matchesRetained) {
      const local = readSource({ paths });
      const activeMatch = local?.status === "installed" && running?.canCheck
        && running.activeIdentity?.version === local.identity?.version
        && running.activeIdentity?.build_id === local.identity?.build_id;
      if (!recovery && activeMatch && (policyChanged || canReplaceStaleRetainedTransaction({
        retained, source: local.identity, candidateId, channel: config.channel,
      }))) {
        retained = null;
      } else {
        return { accepted: false, statusCode: 409, code: "UPDATE_TRANSACTION_CONFLICT", message: "存在与当前请求不匹配的未完成升级任务。" };
      }
    } else if (!retainedCanResume(paths, retained)) {
      return { accepted: false, statusCode: 409, code: "UPGRADE_RECOVERY_REQUIRED", message: "请联系部署方核对升级恢复状态。" };
    } else {
      targetVersion = retained.target.version;
    }
  }
  if (!retained) {
    const local = readSource({ paths });
    if (local?.status !== "installed" || !running?.canCheck
        || running.activeIdentity?.version !== local.identity?.version
        || running.activeIdentity?.build_id !== local.identity?.build_id) {
      return { accepted: false, statusCode: 409, code: "UPDATE_SOURCE_UNKNOWN", message: "当前安装状态不支持直接在线更新。" };
    }
    const status = readStatus({ paths, activeIdentity: local.identity, channel: config.channel });
    if (status.status !== "available" || status.candidate?.candidate_id !== candidateId) {
      return { accepted: false, statusCode: 409, code: "UPDATE_TARGET_CHANGED", message: "可更新版本信息已变化，请先重新检查更新。" };
    }
    targetVersion = status.candidate.version;
  }

  const startedAt = new Date(now()).toISOString();
  const initialRecord = {
    candidate_id: candidateId,
    target_version: targetVersion,
    state: "running",
    phase: "preparing",
    message: retained ? "正在恢复未完成的更新…" : "正在下载并校验更新包…",
    started_at: startedAt,
    updated_at: startedAt,
    pid: null,
    error_code: null,
    job_id: retained?.job_id ?? null,
    resume_available: false,
    next_actions: [],
  };
  writeApplyStatus(paths, initialRecord);

  const inlineMode = Boolean(prepare || restore || launcher || verify || spawnWorker === false);
  if (inlineMode && typeof spawnWorker !== "function") {
    const task = runWebuiUpdateApply({
      candidateId,
      paths,
      config,
      now,
      targetVersion,
      startedAt,
      readSource,
      readInstallation,
      readStatus,
      prepare: prepare ?? prepareRelease,
      restore,
      reloadConfig,
      launcher: launcher ?? runVerifiedInstaller,
      verify: verify ?? verifyOnlineInstall,
    }).catch(() => {}).finally(() => {
      activeTasks.delete(paths.data);
    });
    activeTasks.set(paths.data, task);
    return { accepted: true, statusCode: 202, apply: publicApplyStatus(initialRecord) };
  }

  const nodeExecutable = recovery ? process.execPath : config?.nodePath ?? process.execPath;
  if (typeof spawnWorker === "function") {
    const child = spawnWorker({ candidateId, paths, config, nodeExecutable, workerPath: WORKER_PATH });
    const pid = Number.isInteger(child?.pid) ? child.pid : null;
    if (pid !== null) patchWorkerPidIfUnchanged(paths, startedAt, pid);
    return { accepted: true, statusCode: 202, apply: publicApplyStatus({ ...initialRecord, pid }) };
  }

  if (typeof nodeExecutable !== "string" || !isAbsolute(nodeExecutable)) {
    const failed = {
      ...initialRecord,
      state: "failed",
      phase: "failed",
      error_code: "UPDATE_TOOLCHAIN_INVALID",
      message: "本地运行时环境配置无效，无法启动后台更新。",
      updated_at: new Date(now()).toISOString(),
    };
    writeApplyStatus(paths, failed);
    return { accepted: false, statusCode: 409, code: failed.error_code, message: failed.message };
  }

  try {
    const launched = spawnDetachedWorker({ nodeExecutable, workerPath: WORKER_PATH, candidateId, paths });
    if (launched.pid !== null) patchWorkerPidIfUnchanged(paths, startedAt, launched.pid);
    return { accepted: true, statusCode: 202, apply: publicApplyStatus({ ...initialRecord, pid: launched.pid }) };
  } catch {
    const failed = {
      ...initialRecord,
      state: "failed",
      phase: "failed",
      error_code: "UPDATE_INSTALLER_START_FAILED",
      message: "无法启动后台更新进程，请稍后重试。",
      updated_at: new Date(now()).toISOString(),
    };
    writeApplyStatus(paths, failed);
    return { accepted: false, statusCode: 500, code: failed.error_code, message: failed.message };
  }
}
