import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { acquireInstallLock } from "../install/lock.js";
import { isWindowsUncPath } from "../install/paths.js";
import { onlinePolicyHandoffMessage } from "../install/policy-actions.js";
import { isStagedMigrationReceipt } from "../install/result.js";
import { DAILY_HANDOFF_STATUS, reportInstallProgress } from "../install/progress.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { inspectJournalEvidence, UPGRADE_PHASES } from "../upgrade/journal-evidence.js";
import { hashSourceValue } from "../upgrade/hash.js";
import { compareVersions, parseStableVersion } from "../upgrade/policy.js";
import { getUpdateConfigProvenance } from "./config.js";
import { allowsLatestEnrollment, writePublicUpdateBinding } from "./channel-binding.js";
import { discoverUpdateRelease, restorePreparedRelease } from "./service.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const BUILD_ID = /^sha256:[0-9a-f]{32}$/u;
const ENTRY_SHA = /^sha256:[0-9a-f]{64}$/u;
const CODE = /^[A-Z][A-Z0-9_]{1,79}$/u;
const PHASE = /^[a-z][a-z0-9_]{1,64}$/u;
const JOB_ID = /^up_[a-f0-9-]{1,64}$/u;
const STATES = new Set(["prepared", "handoff", "failed", "recovery_required", "verification"]);
const CHANNELS = new Set(["development", "production"]);
const MAX_STATE_BYTES = 32 * 1024;
const ACTION_COMMAND = new Map([
  ["CONFIG_REQUIRED", "zy-mail onboard"],
  ["STORE_CREDENTIALS", "zy-mail onboard"],
  ["COMPLETE_2FA", "zy-mail login"],
  ["RETRY_ONLINE_VERIFICATION", "zy-mail doctor --online"],
  ["RETRY_COMPLETION_CHECK", "zy-mail doctor --online"],
]);

export const updateError = (code, message) => Object.assign(new Error(message), { code });
const stateError = () => updateError("UPDATE_TRANSACTION_CONFLICT", "The retained online install state could not be verified");

export function updateResult(status, code, message, data = {}) {
  const exitCode = status === "ready" || status === "cancelled" ? 0 : status === "needs_user_action" ? 10 : 1;
  return { status, code, message, data, exitCode };
}

const ERROR_MESSAGES = new Map([
  ["UPDATE_TRANSACTION_CONFLICT", "检测到上次未完成的安装记录与当前操作冲突，请稍后重试或执行 zy-mail doctor 检查状态。"],
  ["UPDATE_IN_PROGRESS", "另一个 Zy-Mail 安装或升级任务正在运行，请等待其完成后再试。"],
  ["UPDATE_POLICY_CHANGED", "当前设备的更新源或信任规则已变更，请从生效渠道重新开始。"],
  ["UPDATE_BUILD_CONFLICT", "当前渠道提供了版本号相同但内容不同的安装包，已保留本机版本。请联系分发方。"],
  ["UPDATE_TARGET_CHANGED", "可用版本信息已变化，请重新检查更新。"],
  ["UPDATE_MIGRATION_HANDOFF_UNVERIFIED", "当前无法核验原迁移交接。请回到发起升级的入口查看原作业。"],
  ["UPDATE_RETAINED_RELEASE_CONFLICT", "本地缓存的安装包与目标版本不一致，请重新运行安装脚本。"],
  ["UPDATE_SOURCE_UNKNOWN", "无法识别本机现有安装状态。若曾通过 npm 全局安装旧版 CLI 包，请先卸载旧包后重试；若本机已有安装，请核对安装目录与运行配置。"],
  ["UPDATE_SOURCE_CHANGED", "本机已安装版本发生变化，请重新确认升级。"],
  ["UPDATE_TOOLCHAIN_INVALID", "Node.js、npm 或 SQLite 工具链未通过检查。"],
  ["UPDATE_CONFIG_INVALID", "管理员下发的更新配置（updates.json）格式无效，请联系管理员核对。"],
  ["UPDATE_CONFIG_UNTRUSTED", "管理员下发的更新配置（updates.json）未通过文件权限检查。"],
  ["UPDATE_REGISTRY_NETWORK", "暂时连不上软件分发服务。现有功能不受影响，请检查网络、VPN 或代理（HTTPS_PROXY）后重试。"],
  ["UPDATE_REGISTRY_TIMEOUT", "连接软件分发服务超时。现有功能不受影响，请稍后重试。"],
  ["UPDATE_REGISTRY_UNAVAILABLE", "软件分发服务暂时繁忙。现有功能不受影响，请稍后重试。"],
  ["UPDATE_REGISTRY_AUTH_REQUIRED", "软件分发源拒绝了访问请求。请联系软件分发方或管理员核对读取权限后重试。"],
  ["UPDATE_CHANNEL_INVALID", "更新渠道清单格式无效，请联系软件分发方。"],
  ["UPDATE_CHANNEL_UNTRUSTED", "更新渠道清单未通过验签，请联系软件分发方。"],
  ["UPDATE_CHANNEL_EXPIRED", "更新渠道信任或签名清单已过期，请联系软件分发方。"],
  ["UPDATE_CHANNEL_REPLAY", "更新渠道清单序号早于已验证的序号，请联系软件分发方。"],
  ["UPDATE_CHANNEL_COLLISION", "更新渠道清单序号对应的内容发生冲突，请联系软件分发方。"],
  ["UPDATE_CHANNEL_STATE_FAILED", "无法验证本机记录的更新渠道状态，请联系软件分发方。"],
  ["UPDATE_INDEX_UNTRUSTED", "发布版本清单未通过数字签名校验，已安全中止安装。请联系管理员确认发布源。"],
  ["UPDATE_INDEX_INVALID", "发布版本清单格式无效，请联系软件分发方或管理员。"],
  ["UPDATE_DIGEST_MISMATCH", "下载的安装包未通过完整性校验（可能因网络波动受损），请重新运行安装脚本重试。"],
  ["UPDATE_PLATFORM_UNSUPPORTED", "当前操作系统或处理器架构暂无可用的在线安装包。"],
]);

export function reportUpdateFailure(error) {
  if (error?.code === "UPDATE_TARGET_CHANGED" && error.reason === "no_newer_version"
      && validVersion(error.sourceVersion) && validVersion(error.targetVersion)) {
    const { reason, sourceVersion, targetVersion } = error;
    const available = sourceVersion === targetVersion ? "也是" : "是较旧的";
    const message = `本机已安装 v${sourceVersion}，当前渠道提供的${available} v${targetVersion}。可以继续使用本机版本。`;
    return updateResult("failed", error.code, message, { reason, source_version: sourceVersion, target_version: targetVersion });
  }
  if (error?.code === "UPDATE_SOURCE_UNKNOWN" && Array.isArray(error.sourceHints) && error.sourceHints.length > 0) {
    const hints = error.sourceHints;
    let message = ERROR_MESSAGES.get("UPDATE_SOURCE_UNKNOWN");
    if (hints.includes("legacy_npm_package") && typeof error.legacyPackage === "string" && error.legacyPackage) {
      message = `检测到本机通过 npm 全局安装了旧版包 ${error.legacyPackage}。请先运行 npm uninstall -g ${error.legacyPackage} 卸载旧版后，再重新运行安装脚本。`;
    } else if (hints.includes("unmanaged_wrapper")) {
      message = "检测到非受管的 zy-mail 全局命令（且非当前在线安装器托管版本）。请先卸载旧版全局包或移除旧 CLI 包装器后重试。";
    } else if (hints.includes("invalid_current_runtime")) {
      message = "检测到受管运行目录链接无效或已损坏，请核对 %LOCALAPPDATA%\\ZyMail（或 ~/.local/share/zy-mail）安装目录后重试。";
    }
    return updateResult("failed", "UPDATE_SOURCE_UNKNOWN", message, {
      source_hints: hints,
      ...(error.legacyPackage ? { legacy_package: error.legacyPackage } : {}),
    });
  }
  if (error?.code === "UPDATE_ALREADY_CURRENT") {
    return updateResult("ready", error.code, "Zy-Mail 已是当前渠道的最新版本。", {
      target_version: error.signed?.index?.version,
    });
  }
  const known = ERROR_MESSAGES.has(error?.code);
  return updateResult("failed", known ? error.code : "UPDATE_INSTALL_FAILED",
    known ? ERROR_MESSAGES.get(error.code) : "在线安装未完成。请检查本机安装状态后重试。", error?.updateFacts ?? {});
}

function asDirectory(path, { create = false } = {}) {
  if (!isAbsolute(path) || resolve(path) !== path || process.platform === "win32" && isWindowsUncPath(path)) throw stateError();
  try {
    if (!lstatSync(path).isDirectory()) throw stateError();
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!create) return false;
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (failure) { if (failure.code !== "EEXIST") throw failure; }
    if (!lstatSync(path).isDirectory()) throw stateError();
    return true;
  }
}

function updateDirectory(paths, create = false) {
  const directory = join(paths.data, "online-update");
  if (paths.data !== join(paths.zymailHome, "data")) throw stateError();
  for (const path of [paths.zymailHome, paths.data, directory]) {
    if (!asDirectory(path, { create })) return null;
  }
  return directory;
}

function statRegular(path, maxBytes) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw stateError();
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function validVersion(value) {
  if (typeof value !== "string" || value.length > 50) return false;
  try { parseStableVersion(value); return true; } catch { return false; }
}

function validState(state) {
  if (!state || state.schema_version !== 1 || !["bootstrap", "apply"].includes(state.operation)
    || !CHANNELS.has(state.channel) || !SHA256.test(state.candidate_id) || !SHA256.test(state.index_sha256)
    || !STATES.has(state.state) || !/^attempt-[A-Za-z0-9]{6}$/u.test(state.staging_name)
    || !/^archives-[A-Za-z0-9]{6}$/u.test(state.archive_name)) return false;
  const { source, target } = state;
  return validVersion(target?.version) && BUILD_ID.test(target.build_id) && SHA256.test(target.application_sha256)
    && (source === null || (validVersion(source?.version)
      && (source.build_id === null || BUILD_ID.test(source.build_id)) && ENTRY_SHA.test(source.entry_sha256)))
    && (state.authorization_sha256 === undefined || ENTRY_SHA.test(state.authorization_sha256))
    && (state.job_id === null || JOB_ID.test(state.job_id))
    && (state.standalone === undefined || (state.standalone === true && state.operation === "bootstrap" && source === null))
    && (state.archive_old_data === undefined || (state.archive_old_data === true && state.operation === "bootstrap" && source !== null))
    && (state.install_method === undefined || state.install_method === "npm" || state.install_method === "offline")
    && (state.release_summary === undefined || (typeof state.release_summary === "string" && state.release_summary.length <= 8192));
}

export function readRetainedUpdate(paths) {
  const directory = updateDirectory(paths);
  if (!directory) return null;
  const file = join(directory, "transaction.json");
  if (!statRegular(file, MAX_STATE_BYTES)) return null;
  let state;
  try { state = JSON.parse(readFileSync(file, "utf8")); } catch { throw stateError(); }
  if (!validState(state)) throw stateError();
  return state;
}

function readSmallJson(path, limit) {
  if (!statRegular(path, limit)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

export function readRetainedUpdateReceipt(paths, record) {
  const directory = updateDirectory(paths);
  if (!directory) return null;
  const receipt = readSmallJson(join(directory, "last-receipt.json"), 16 * 1024);
  if (!receipt || receipt.candidate_id !== record.candidate_id || receipt.channel !== record.channel ||
    receipt.job_id !== record.job_id || receipt.target_version !== record.target.version ||
    receipt.build_id !== record.target.build_id || receipt.application_sha256 !== record.target.application_sha256) return null;
  const webuiUrl = extractWebuiUrl({ evidence: { webui_url: receipt.webui_url } });
  return {
    ...(webuiUrl && receipt.setup_url === `${webuiUrl}/setup` && { setup_url: receipt.setup_url }),
    error_code: typeof receipt.error_code === "string" && CODE.test(receipt.error_code) ? receipt.error_code : null,
    migration_handoff: receipt.migration_handoff ?? null,
    ...(typeof receipt.continue_command === "string" &&
      receipt.continue_command === `zy-mail update apply --candidate ${record.candidate_id}` && { continue_command: receipt.continue_command }),
    next_actions: Array.isArray(receipt.next_actions) ? receipt.next_actions.slice(0, 12)
      .filter((action) => typeof action?.code === "string" && CODE.test(action.code))
      .map((action) => ({ code: action.code, interactive: action.interactive === true })) : [],
  };
}

export function marketplaceRegistryDigest(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return createHash("sha256").update(url.href.replace(/\/+$/u, "")).digest("hex");
  } catch { return null; }
}

export function readMarketplaceMigrationReceipt(paths, { expectedVersion }) {
  const directory = updateDirectory(paths);
  if (!directory) return null;
  const receipt = readSmallJson(join(directory, "last-receipt.json"), 16 * 1024);
  if (receipt?.phase !== "migration_handoff" || receipt.target_version !== expectedVersion) return null;
  if (!CHANNELS.has(receipt.channel) || !SHA256.test(receipt.candidate_id) || !JOB_ID.test(receipt.job_id) ||
      !validVersion(receipt.source_version) || !BUILD_ID.test(receipt.build_id) || !SHA256.test(receipt.application_sha256)) {
    throw updateError("UPDATE_MIGRATION_HANDOFF_UNVERIFIED", "Review the original migration handoff from its installation entry");
  }
  return receipt;
}

export function marketplaceMigrationResult({ handoff, jobId, candidateId }) {
  return updateResult("needs_user_action", "UPDATE_MIGRATION_HANDOFF", "Review the original managed migration handoff", {
    target_version: handoff.target_version,
    ...(candidateId && { candidate_id: candidateId }),
    job_id: jobId,
    migration_handoff: {
      status: "pending",
      handoff_id: handoff.handoff_id,
      source_version: handoff.source_version,
      target_version: handoff.target_version,
      handoff_path: handoff.handoff_path,
      guide_path: handoff.guide_path,
    },
    next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
  });
}

export function canRetryRolledBackFirstInstall({ directory, paths, record }) {
  if (record.operation !== "bootstrap" || record.source !== null || record.state !== "failed") return false;
  const receipt = readSmallJson(join(directory, "last-receipt.json"), 16 * 1024);
  if (receipt?.error_code !== "UPGRADE_SOURCE_IDENTITY_REQUIRED" || receipt.phase !== "migration" ||
    typeof receipt.job_id !== "string" || !JOB_ID.test(receipt.job_id) ||
    (record.job_id !== null && receipt.job_id !== record.job_id) || receipt.candidate_id !== record.candidate_id ||
    receipt.target_version !== record.target.version || receipt.build_id !== record.target.build_id ||
    receipt.application_sha256 !== record.target.application_sha256) return false;

  const markers = [paths.db, `${paths.db}-wal`, `${paths.db}-shm`,
  join(paths.data, "upgrade", "maintenance.json"), join(paths.data, "migration", "activation-marker.json")];
  if (markers.some(path => statRegular(path, Infinity))) return false;

  // The signed installer independently verifies all upgrade jobs at preflight.
  // Select a newer release only for the sealed, pre-write first-install abort.
  const upgradeRoot = join(paths.data, "upgrade");
  const jobs = join(upgradeRoot, "jobs");
  const job = join(jobs, receipt.job_id);
  if (![upgradeRoot, jobs, job].every(path => asDirectory(path)) ||
    ["snapshot.json", "activation.json", "write-intent.json"].some(name => statRegular(join(job, name), Infinity))) return false;
  const { record_hash: abortHash, ...abort } = readSmallJson(join(job, "aborted.json"), 64 * 1024) ?? {};
  const { checksum, ...journal } = readSmallJson(join(job, "journal.json"), 128 * 1024) ?? {};
  const { from, to } = journal.input ?? {};
  return abort.schema_version === 1 && abort.job_id === receipt.job_id && abort.phase === "restored" &&
    abort.archive_pair === undefined && abort.original_assets?.database_file?.exists === false &&
    abortHash === hashSourceValue(abort) && journal.job_id === receipt.job_id &&
    abort.input_hash === journal.input_hash && abort.journal_checksum === checksum && checksum === hashSourceValue(journal) &&
    journal.phase === "quiesced" && journal.intent?.phase === "backed_up" && journal.write_intent === false &&
    from?.route === "fresh" && to?.target_version === record.target.version && to.build_id === record.target.build_id &&
    to.package_sha256 === `sha256:${record.target.application_sha256}`;
}

export function canReplaceStaleRetainedTransaction({ retained, source, candidateId, channel, operation = "apply" }) {
  if (!retained || typeof retained !== "object") return false;
  if (retained.state === "recovery_required" || retained.job_id !== null) return false;
  if (source?.version && retained.target?.version) {
    const compared = compareVersions(source.version, retained.target.version);
    // The user already bypassed this transaction and reached an equal or
    // higher version; retrying the stale target is no longer meaningful.
    if (compared > 0) return true;
    if (compared === 0 && (!retained.target.build_id || source.build_id === retained.target.build_id)) {
      return true;
    }
  }
  // A failure or browser/prerequisite handoff never started the
  // downgrade-sensitive phase. A different operation, candidate, or channel
  // may replace it without leaving an update permanently locked out.
  if (retained.state === "failed" || retained.state === "handoff") {
    const differentOperation = retained.operation !== operation;
    const differentCandidate = Boolean(candidateId) && retained.candidate_id !== candidateId;
    const differentChannel = Boolean(channel) && retained.channel !== channel;
    if (differentOperation || differentCandidate || differentChannel) return true;
  }
  return false;
}

export function retainedVerificationSuperseded(retained, activeIdentity) {
  if (retained?.state !== "verification" || typeof retained.target?.version !== "string"
      || typeof activeIdentity?.version !== "string") return false;
  try {
    return compareVersions(activeIdentity.version, retained.target.version) > 0;
  } catch {
    return false;
  }
}

export function clearStaleRetainedTransaction(directory, retained) {
  rmSync(join(directory, "transaction.json"), { force: true });
  if (typeof retained?.staging_name === "string" && /^attempt-[A-Za-z0-9]{6}$/u.test(retained.staging_name)) {
    rmSync(join(directory, retained.staging_name), { recursive: true, force: true });
  }
}

/** Retire a completed installer job whose old verification failed after a newer runtime was installed. */
export async function retireSupersededRetainedVerification({ paths, activeIdentity }) {
  if (!retainedVerificationSuperseded(readRetainedUpdate(paths), activeIdentity)) return false;
  return withUpdateTransaction(paths, async ({ directory, current }) => {
    if (!retainedVerificationSuperseded(current, activeIdentity)
        || inspectRetainedUpdateSwitch(paths, current)?.phase !== "completed") return false;
    const lock = acquireInstallLock({ lockPath: join(paths.data, "install.lock") });
    if (!lock.acquired) throw updateError("UPDATE_IN_PROGRESS", "Another online installation owns the transaction");
    try {
      if (!retainedVerificationSuperseded(readRetainedUpdate(paths), activeIdentity)
          || inspectRetainedUpdateSwitch(paths, current)?.phase !== "completed") return false;
      clearStaleRetainedTransaction(directory, current);
      return true;
    } finally {
      lock.release();
    }
  });
}

export async function withUpdateTransaction(paths, task) {
  const directory = updateDirectory(paths, true);
  const lockFile = join(directory, "apply-lock.sqlite");
  statRegular(lockFile, 64 * 1024);
  const db = new DatabaseSync(lockFile);
  try {
    try { db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); }
    catch (error) {
      if (error.errcode === 5 || error.errcode === 6) {
        const current = readRetainedUpdate(paths);
        const error = updateError("UPDATE_IN_PROGRESS", "Another online installation owns the transaction");
        if (current) error.updateFacts = installerFacts(current);
        throw error;
      }
      throw error;
    }
    return await task({ directory, current: readRetainedUpdate(paths) });
  } finally {
    db.close();
  }
}

function writeTransaction(directory, record) {
  if (!validState(record)) throw stateError();
  const file = join(directory, "transaction.json");
  statRegular(file, MAX_STATE_BYTES);
  atomicWriteJson(file, record);
}

function authorizationConfig(config) {
  if (!config?.trustedKeys || !config.registryUrl || !config.indexTag) return null;
  // Keep public verification material and the credential selector, never the credential.
  const { channel, indexTag, registryUrl, trustedKeys, profileId, registryTransport, channelTrustedKeys, trustEpoch,
    minSequence, minAppVersion, trustNotAfter, revokedKeyIds, revokedIndexSha256, credential,
    proxy, caFile, nodePath, npmPath, dependencyRegistryUrl, chromiumMirrorUrl } = config;
  const caSha256 = caFile
    ? createHash("sha256").update(readFileSync(caFile)).digest("hex")
    : null;
  return JSON.parse(JSON.stringify({ enabled: true, channel, indexTag, registryUrl, trustedKeys,
    profileId, registryTransport, channelTrustedKeys, trustEpoch, minSequence, minAppVersion, trustNotAfter,
    revokedKeyIds, revokedIndexSha256, credential, proxy, caSha256, nodePath, npmPath, dependencyRegistryUrl, chromiumMirrorUrl }));
}

function samePolicy(config, original) {
  const current = config?.enabled && authorizationConfig(config);
  return Boolean(config?.enabled && current && hashSourceValue(current) === hashSourceValue(original));
}

export function retainedUpdatePolicyChanged(paths, record, config) {
  if (!record?.authorization_sha256 || record.job_id !== null || typeof config?.enabled !== "boolean"
      || inspectRetainedUpdateSwitch(paths, record)) return false;
  const directory = updateDirectory(paths);
  const authorization = readUpdateAuthorization(join(directory, record.staging_name), record.authorization_sha256);
  return !samePolicy(selectAuthorizedUpdateConfig(config, authorization), authorization.config);
}

/** Called while holding the online transaction lock, before any replacement is staged. */
export function retireUpdateBeforeCutover({ directory, paths, record }) {
  const lockPath = join(paths.data, "install.lock");
  statRegular(lockPath, 4096);
  const lock = acquireInstallLock({ lockPath });
  if (!lock.acquired) throw updateError("UPDATE_IN_PROGRESS", "Another installer is still running");
  try {
    if (inspectRetainedUpdateSwitch(paths, record)) throw stateError();
    clearStaleRetainedTransaction(directory, record);
  } finally {
    lock.release();
  }
}

export function selectAuthorizedUpdateConfig(config, authorization) {
  if (authorization?.enroll_latest && getUpdateConfigProvenance(config) !== "device-policy"
    && allowsLatestEnrollment(config, authorization.config)) return { ...config, indexTag: "latest" };
  return config;
}

export function requireAuthorizedUpdateConfig(config, authorization) {
  if (!samePolicy(config, authorization.config)) {
    throw updateError("UPDATE_POLICY_CHANGED", "The effective managed update policy has changed");
  }
}

export function readUpdateAuthorization(stagingDir, authorizationSha256) {
  if (!authorizationSha256) return null;
  const authorization = readSmallJson(join(stagingDir, "authorization.json"), 64 * 1024);
  if (!authorization || hashSourceValue(authorization) !== authorizationSha256) throw stateError();
  return authorization;
}

export function readRetainedUpdateAuthorization(paths, record) {
  const directory = updateDirectory(paths);
  return directory && readUpdateAuthorization(join(directory, record.staging_name), record.authorization_sha256);
}

export function inspectRetainedUpdateSwitch(paths, record) {
  const gateFile = join(paths.data, "upgrade", "maintenance.json");
  const jobs = join(paths.data, "upgrade", "jobs");
  if (!asDirectory(jobs)) {
    return statRegular(gateFile, 128 * 1024) || record.authorization_sha256 && record.state === "recovery_required" && record.job_id
      ? { phase: "blocked", jobId: record.job_id } : null;
  }
  const entries = record.job_id ? [record.job_id] : readdirSync(jobs);
  let retained = null;
  for (const jobId of entries) {
    if (!JOB_ID.test(jobId)) continue;
    const jobRoot = join(jobs, jobId);
    if (!asDirectory(jobRoot)) continue;
    const aborted = readSmallJson(join(jobRoot, "aborted.json"), 128 * 1024);
    const intentFile = join(jobRoot, "write-intent.json");
    const present = statRegular(intentFile, 128 * 1024);
    const loaded = inspectJournalEvidence({
      raw: readSmallJson(join(jobRoot, "journal.json"), 4 * 1024 * 1024),
      intent: present ? readSmallJson(intentFile, 128 * 1024) : null,
      present, home: paths.zymailHome, jobRoot,
    });
    const { journal } = loaded;
    const input = journal?.input ?? readSmallJson(join(jobRoot, "input.json"), 4 * 1024 * 1024);
    const target = input?.to;
    if (!target) {
      if (record.authorization_sha256 && record.job_id === jobId) return { phase: "blocked", jobId };
      continue;
    }
    if (target.target_version !== record.target.version || target.build_id !== record.target.build_id
        || target.package_sha256 !== `sha256:${record.target.application_sha256}`) {
      if (record.authorization_sha256 && record.job_id === jobId) return { phase: "blocked", jobId };
      continue;
    }
    const from = input.from;
    if (record.source
      ? from?.version !== record.source.version || (from.runtime?.build_id ?? null) !== record.source.build_id ||
        from.runtime?.entry_sha256 && from.runtime.entry_sha256 !== record.source.entry_sha256
      : from?.route !== "fresh") continue;
    if (!journal) {
      if (record.job_id === jobId || present || statRegular(join(jobRoot, "installation.json"), 128 * 1024)) {
        return { phase: "blocked", jobId };
      }
      continue;
    }
    if (aborted) {
      const { record_hash: hash, ...body } = aborted;
      if (hash === hashSourceValue(body) && body.journal_checksum === journal.checksum
          && body.input_hash === journal.input_hash && body.job_id === jobId) continue;
      return { phase: "blocked", jobId };
    }
    const phase = journal.intent?.phase ?? journal.phase;
    if (retained) return { phase: "blocked", jobId };
    if (loaded.code !== "OK" || loaded.writeIntent.present || journal.write_intent) {
      retained = { phase: loaded.code === "OK" && journal.phase === "completed" ? "completed" : "blocked", jobId };
    } else if (UPGRADE_PHASES.indexOf(phase) >= UPGRADE_PHASES.indexOf("db_switched")
      || statRegular(join(jobRoot, "swap-intent.json"), 128 * 1024)) {
      retained = { phase: "switched", jobId };
    } else if (["activation.json", "accepted.json", "opened.json"].some(name => statRegular(join(jobRoot, name), 128 * 1024))) {
      retained = { phase: "blocked", jobId };
    } else {
      retained = { phase: "pre_cutover", jobId };
    }
  }
  return retained ?? (statRegular(gateFile, 128 * 1024) ? { phase: "blocked", jobId: record.job_id } : null);
}

export async function validateUpdateCutover({ config, authorization, targetSha256, signal, discover = discoverUpdateRelease }) {
  if (!authorization) return;
  requireAuthorizedUpdateConfig(config, authorization);
  const confirmed = await discover({ config, signal });
  const originalIndex = authorization.channelProof;
  const currentIndex = confirmed.channelProof?.manifest.index;
  if (confirmed.indexSha256 !== targetSha256 || originalIndex &&
    (currentIndex?.sha256 !== originalIndex.indexArchiveSha256 || currentIndex?.bytes !== originalIndex.indexArchiveBytes)) {
    throw updateError("UPDATE_TARGET_CHANGED", "The release selected for update has changed");
  }
}

export async function stageUpdateTransaction({
  directory, source, operation, candidateId, releaseSummary, prepare, standalone = false, config, enrollLatest = false,
}) {
  const stagingDir = await mkdtemp(join(directory, "attempt-"));
  let record;
  function pin({ signed, archiveDir }) {
    const { index, indexSha256, channelProof } = signed;
    const target = { version: index.version, build_id: index.build_id, application_sha256: index.artifacts.application.sha256 };
    const snapshot = authorizationConfig(config);
    const authorization = snapshot && {
      config: snapshot,
      ...(enrollLatest && { enroll_latest: true }),
      ...(channelProof && { channelProof: {
        manifestSha256: channelProof.manifestSha256, packageVersion: channelProof.packageVersion,
        indexArchiveSha256: channelProof.manifest.index.sha256, indexArchiveBytes: channelProof.manifest.index.bytes,
        trustEpoch: channelProof.manifest.trust_epoch, sequence: channelProof.manifest.sequence,
      } }),
    };
    if (authorization) {
      if (snapshot.caSha256) {
        writeFileSync(join(stagingDir, "authorization-ca.pem"), readFileSync(config.caFile), { flag: "wx", mode: 0o600 });
      }
      atomicWriteJson(join(stagingDir, "authorization.json"), authorization);
    }
    record = {
      schema_version: 1, operation, source, target, channel: index.channel, index_sha256: indexSha256,
      candidate_id: candidateId ?? createHash("sha256").update(JSON.stringify([indexSha256, source])).digest("hex"),
      staging_name: basename(stagingDir), archive_name: basename(archiveDir),
      state: "prepared", job_id: null,
      ...(standalone ? { standalone: true } : {}),
      ...(authorization ? { authorization_sha256: hashSourceValue(authorization) } : {}),
      ...(signed.archiveOldData === true ? { archive_old_data: true } : {}),
      ...(releaseSummary ? { release_summary: releaseSummary } : {}),
    };
    writeTransaction(directory, record);
  }
  try {
    const prepared = await prepare(stagingDir, config?.trustedKeys ? pin : undefined);
    if (!record) pin({ signed: prepared, archiveDir: prepared.archiveDir });
    return { prepared, stagingDir, record };
  } catch (error) {
    if (!record) rmSync(stagingDir, { recursive: true, force: true });
    else {
      if (["UPDATE_TARGET_CHANGED", "UPDATE_SOURCE_CHANGED"].includes(error.code)) clearStaleRetainedTransaction(directory, record);
      error.updateFacts = installerFacts(record);
    }
    throw error;
  }
}

export async function resumeUpdateTransaction({
  directory, record, config, signal, recovery, restore = restorePreparedRelease,
}) {
  const stagingDir = join(directory, record.staging_name);
  const archiveDir = join(stagingDir, record.archive_name);
  if (!asDirectory(stagingDir) || !asDirectory(archiveDir)) throw stateError();
  const authorization = readUpdateAuthorization(stagingDir, record.authorization_sha256);
  if (!recovery) {
    if (typeof config?.enabled !== "boolean") throw stateError();
    if (authorization) requireAuthorizedUpdateConfig(config, authorization);
    if (record.channel !== config?.channel || config.enabled !== true) throw stateError();
  }
  const original = recovery && authorization
    ? { ...authorization.config, caFile: null }
    : config;
  const prepared = await restore({
    config: original, stagingDir, archiveDir, target: record.target, indexSha256: record.index_sha256, signal,
    ...(authorization && { proofConfig: authorization.config }),
    ...(authorization?.channelProof && { channelProof: authorization.channelProof }),
    ...(recovery && !authorization ? { legacyVerifiedProof: true, channel: record.channel } : {}),
    ...(authorization && !recovery ? { completeDownloads: true } : {}),
  });
  return { prepared, stagingDir, record };
}

function canUseToolchain({ nodePath, npmPath }) {
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  try {
    for (const path of [nodePath, ...(npmPath === null ? [] : [npmPath])]) {
      if (typeof path !== "string" || !isAbsolute(path) || !statSync(path).isFile()) return false;
      accessSync(path, mode);
    }
    return true;
  } catch {
    return false;
  }
}

export async function continueRetainedUpdate({
  directory, record, config, paths, signal, restore, launcher, verify, onProgress, onEffect, reloadConfig, localOnly = false,
}) {
  const recovery = inspectRetainedUpdateSwitch(paths, record);
  if (recovery?.phase === "blocked") {
    return updateResult("failed", "UPGRADE_RECOVERY_REQUIRED", "本机更新记录需要核对，已保留作业和数据。请联系分发方。", {
      ...installerFacts(record), phase: "recovery_required", job_id: recovery.jobId,
    });
  }
  if (localOnly && !recovery) {
    return updateResult("needs_user_action", "UPDATE_INSTALL_HANDOFF", "该作业仍需从原安装入口继续。", installerFacts(record));
  }
  const bound = recovery ? { ...record, job_id: recovery.jobId } : record;
  onEffect?.("local_write");
  const authorization = readUpdateAuthorization(join(directory, record.staging_name), record.authorization_sha256);
  const unavailableAuthorization = recovery && (config?.enabled !== true || authorization &&
    (config.nodePath !== authorization.config.nodePath || config.npmPath !== authorization.config.npmPath ||
      !canUseToolchain(authorization.config)));
  const recoveryOnly = localOnly || Boolean(unavailableAuthorization);
  // The retained authorization verifies the signed artifact. Closed-write
  // rollback can run through the Node that already passed the launcher probe.
  const localToolchain = { enabled: true, nodePath: process.execPath, npmPath: null, channel: record.channel };
  let effective = selectAuthorizedUpdateConfig(config, authorization);
  if (recovery) {
    if (recoveryOnly) effective = localToolchain;
    else if (authorization) effective = { ...authorization.config, caFile: null };
    else if (!config?.enabled) effective = localToolchain;
  }
  try {
    const staged = await resumeUpdateTransaction({ directory, record: bound, config: effective, signal, restore, recovery });
    return await executeUpdateTransaction({
      directory, staged, config: effective, paths, resume: true, launcher, verify, signal, onProgress, reloadConfig,
      recovery, localOnly: recoveryOnly,
    });
  } catch (error) {
    if (!recovery && ["UPDATE_TARGET_CHANGED", "UPDATE_POLICY_CHANGED"].includes(error.code)
      && record.job_id === null && statRegular(join(directory, "transaction.json"), MAX_STATE_BYTES)) {
      retireUpdateBeforeCutover({ directory, paths, record });
    }
    error.updateFacts ??= installerFacts(bound);
    throw error;
  }
}

const ENHANCEMENT_IDS = new Set(["classification", "obsidian", "feishu", "automation"]);
const PROFILE_NAME = /^[A-Za-z0-9._-]{1,32}$/u;
const LOCAL_WEBUI_URL = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(?:\/api\/health\/?)?$/u;

function extractWebuiUrl(proof, receipt) {
  for (const candidate of [proof?.evidence?.webui_url, receipt?.service?.health_url]) {
    if (typeof candidate !== "string") continue;
    const match = LOCAL_WEBUI_URL.exec(candidate.trim());
    if (!match) continue;
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535) return `http://127.0.0.1:${port}`;
  }
  return null;
}

function registerWindowsSetupShortcut(paths, url) {
  if (process.platform !== "win32") return false;
  const appData = dirname(dirname(paths.wrapperPath));
  const programs = join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
  const file = join(programs, "Zy-Mail 邮箱设置.url");
  const contents = `[InternetShortcut]\r\nURL=${url}\r\n`;
  try {
    if (!asDirectory(programs)) return false;
    if (statRegular(file, 1024)) return readFileSync(file, "utf8") === contents;
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function extractDshPlugin(receipt) {
  const plugin = receipt?.skill?.dsh_plugin;
  if (!plugin || !["installed", "deferred"].includes(plugin.status)) return null;
  const profiles = Array.isArray(plugin.profiles)
    ? plugin.profiles.filter((item) => typeof item === "string" && PROFILE_NAME.test(item)).slice(0, 8)
    : [];
  return { status: plugin.status, ...(profiles.length ? { profiles } : {}) };
}

function extractDisabledEnhancements(receipt) {
  const items = receipt?.completion?.enhancements;
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item?.status === "disabled" && ENHANCEMENT_IDS.has(item.id))
    .map((item) => item.id);
}

function extractPendingPolicy(receipt) {
  const version = receipt?.policy?.policy_package_available?.version;
  return validVersion(version) ? { version } : null;
}

function installerFacts(record, receipt) {
  const rawJob = receipt?.migration?.job_id;
  const nextActions = Array.isArray(receipt?.next_actions) ? receipt.next_actions.slice(0, 12)
    .filter((item) => typeof item?.code === "string" && CODE.test(item.code))
    .map((item) => {
      const command = item.code === "COMPLETE_2FA" && item.command === "zy-mail login --browser-only"
        ? item.command : receipt.phase === "policy" && item.code === "INSTALL_PRIVATE_POLICY_PACKAGE" &&
        item.command === "zy-mail policy install <zip>" ? item.command : ACTION_COMMAND.get(item.code);
      return { code: item.code, interactive: item.interactive === true, ...(command ? { command } : {}) };
    }) : [];
  const payload = receipt?.installation?.payload?.source;
  const installMethod = payload === "local_bundle" ? "offline" : payload === "registry" ? "npm" : record.install_method;
  const overall = receipt?.completion?.overall;
  const rawCode = receipt?.error?.code
    ?? (receipt?.status === "needs_user_action"
      ? (receipt?.code ?? (receipt?.phase === "browser" ? receipt?.browser?.code : undefined))
      : undefined);
  return {
    candidate_id: record.candidate_id,
    channel: record.channel,
    ...(record.source?.version ? { source_version: record.source.version } : {}),
    target_version: record.target.version,
    build_id: record.target.build_id,
    application_sha256: record.target.application_sha256,
    job_id: typeof rawJob === "string" && JOB_ID.test(rawJob) ? rawJob : record.job_id,
    phase: typeof receipt?.phase === "string" && PHASE.test(receipt.phase) ? receipt.phase : "install",
    ...(installMethod ? { install_method: installMethod } : {}),
    ...(typeof rawCode === "string" && CODE.test(rawCode) ? { error_code: rawCode } : {}),
    completion: ["ready", "needs_action", "unknown"].includes(overall) ? overall : "unknown",
    next_actions: receipt?.phase === "policy"
      ? [...new Map(nextActions.map((action) => [action.code, action])).values()]
      : nextActions,
  };
}

export async function executeUpdateTransaction({
  directory, staged, config, paths, resume, launcher, verify, signal, onProgress, reloadConfig, recovery, localOnly,
}) {
  const { record, prepared, stagingDir } = staged;
  signal?.throwIfAborted();
  const authorization = readUpdateAuthorization(stagingDir, record.authorization_sha256);
  if (!recovery && authorization) {
    const current = reloadConfig ? reloadConfig() : config;
    const selected = selectAuthorizedUpdateConfig(current, authorization);
    try {
      await validateUpdateCutover({ config: selected, authorization, targetSha256: record.index_sha256, signal });
    } catch (error) {
      if (!record.job_id && ["UPDATE_TARGET_CHANGED", "UPDATE_POLICY_CHANGED"].includes(error.code)) {
        retireUpdateBeforeCutover({ directory, paths, record });
      }
      error.updateFacts = installerFacts(record);
      throw error;
    }
  }
  // Older companions understand the v1 context fields only. Signed new
  // companions have the guarded environment entry for both installer modes.
  const saveReceipt = (facts) => {
    const path = join(directory, "last-receipt.json");
    statRegular(path, 16 * 1024);
    atomicWriteJson(path, facts);
  };
  const installerEntry = join(prepared.releaseRoot, "scripts", "install.js");
  const installer = statRegular(installerEntry, 16 * 1024 * 1024) ? readFileSync(installerEntry, "utf8") : "";
  const supportsAuthorization = installer.includes("ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT");
  const supportsLocalOnly = supportsAuthorization && installer.includes("recovery_local_only");
  const unsupportedRecovery = (recovery?.phase === "switched" || recovery?.phase === "completed" && localOnly) && !supportsLocalOnly
    || recovery?.phase === "pre_cutover" && !(supportsAuthorization && installer.includes("pre_cutover"));
  if (unsupportedRecovery) {
    const facts = { ...installerFacts(record), phase: "recovery_required", error_code: "UPGRADE_RECOVERY_REQUIRED" };
    writeTransaction(directory, { ...record, state: facts.phase });
    saveReceipt(facts);
    return updateResult("failed", facts.error_code, "本机需要继续原升级作业。请联系分发方核对恢复记录。", facts);
  }
  const contextPath = join(stagingDir, "installer-context.json");
  statRegular(contextPath, 4096);
  atomicWriteJson(contextPath, {
    schema_version: 1, channel: record.channel, index_sha256: record.index_sha256,
    source: record.source, target: record.target, resume, job_id: record.job_id,
    ...(record.archive_old_data ? { archive_old_data: true } : {}),
    ...(supportsAuthorization && record.authorization_sha256 && { authorization_sha256: record.authorization_sha256 }),
    ...(supportsAuthorization && recovery && { local_recovery: true }),
    ...(supportsLocalOnly && recovery && localOnly && { recovery_local_only: true }),
  });

  let child;
  try {
    reportInstallProgress(onProgress, {
      stage: "install",
      ...(resume && { resume: true }),
      version: record.target.version,
      ...(record.source?.version && { sourceVersion: record.source.version }),
    });
    child = await launcher({
      prepared, config, paths, contextPath, ...(onProgress ? { onProgress } : {}),
      ...(record.standalone && {
        standalone: true,
        ...(supportsAuthorization && { standaloneAuthorization: true }),
        ...(recovery && { localRecovery: true }),
      }),
    });
  } catch {
    const facts = { ...installerFacts(record), phase: "recovery_required", error_code: "UPDATE_INSTALLER_INTERRUPTED" };
    writeTransaction(directory, { ...record, state: facts.phase });
    saveReceipt(facts);
    return updateResult("failed", facts.error_code, "安装器未返回完整回执，已保留本次安装包和恢复记录。", facts);
  }
  const { receipt, exitCode } = child;
  const facts = installerFacts(record, receipt);
  const reportedJob = receipt?.migration?.job_id;
  if (record.job_id && (reportedJob || receipt?.status === "ready") && reportedJob !== record.job_id) {
    facts.job_id = record.job_id;
    facts.phase = "recovery_required";
    facts.error_code = "UPDATE_JOB_CONFLICT";
    writeTransaction(directory, { ...record, state: facts.phase });
    saveReceipt(facts);
    return updateResult("failed", facts.error_code, "安装器回执对应的作业发生变化，已保留原升级记录。", facts);
  }
  const restored = receipt?.status === "failed" && receipt?.migration?.phase === "restored" &&
    receipt.migration.rollback_allowed === true && receipt.rollback?.ok === true;
  if (facts.error_code === "UPDATE_TARGET_CHANGED" || facts.error_code === "UPDATE_POLICY_CHANGED") {
    if (restored || !recovery && !facts.job_id) {
      retireUpdateBeforeCutover({ directory, paths, record });
      return reportUpdateFailure(Object.assign(updateError(facts.error_code, "Update authorization changed"), { updateFacts: facts }));
    }
  }
  const recorded = { ...record, job_id: restored ? null : facts.job_id, install_method: facts.install_method };
  const stagedMigration = isStagedMigrationReceipt(receipt, exitCode);
  if (stagedMigration || (receipt?.status === "ready" && exitCode === 0 && facts.completion === "ready")) {
    reportInstallProgress(onProgress, { stage: "verify", version: record.target.version });
    let proof;
    try { proof = await verify({ paths, target: record.target, config, installerResult: receipt, installerExitCode: exitCode }); }
    catch { proof = { ok: false }; }
    const handoff = receipt.migration?.migration_handoff;
    const handoffReady = stagedMigration && handoff.source_version === record.source?.version &&
      handoff.target_version === record.target.version && typeof handoff.backup_path === "string" &&
      isAbsolute(handoff.backup_path) && typeof handoff.handoff_path === "string" &&
      isAbsolute(handoff.handoff_path) && typeof handoff.prompt === "string";
    if (proof?.ok === true && (stagedMigration || handoff || record.archive_old_data ? handoffReady : true)) {
      const versionTag = `v${record.target.version}`;
      if (handoffReady) {
        const pending = {
          ...facts,
          phase: "migration_handoff",
          completion: "needs_action",
          next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
          migration_handoff: handoff,
        };
        const registryHash = marketplaceRegistryDigest(authorization?.config?.registryUrl ?? config?.registryUrl);
        saveReceipt({
          ...pending,
          ...(registryHash && {
            marketplace_registry_sha256: registryHash,
            marketplace_source: record.source,
          }),
        });
        rmSync(join(directory, "transaction.json"));
        rmSync(stagingDir, { recursive: true, force: true });
        return updateResult("needs_user_action", "UPDATE_MIGRATION_HANDOFF",
          `Zy-Mail ${versionTag} 已暂存。旧版本 ${handoff.source_version} 继续运行，等待数据迁移。`, pending);
      }
      const webuiUrl = extractWebuiUrl(proof, receipt);
      const dshPlugin = extractDshPlugin(receipt);
      const disabledEnhancements = extractDisabledEnhancements(receipt);
      const pendingPolicy = extractPendingPolicy(receipt);
      const ready = {
        ...facts,
        phase: "ready",
        ...(webuiUrl ? { webui_url: webuiUrl } : {}),
        ...(dshPlugin ? { dsh_plugin: dshPlugin } : {}),
        ...(disabledEnhancements.length ? { disabled_enhancements: disabledEnhancements } : {}),
        ...(pendingPolicy ? { policy_package_available: pendingPolicy } : {}),
      };
      if (authorization?.enroll_latest) writePublicUpdateBinding(paths, config);
      saveReceipt(ready);
      rmSync(join(directory, "transaction.json"));
      rmSync(stagingDir, { recursive: true, force: true });
      const message = record.source?.version
        ? `Zy-Mail 已升级至 ${versionTag}（原版本 v${record.source.version}）。`
        : `Zy-Mail ${versionTag} 已完成安装并就绪。`;
      return updateResult("ready", "UPDATE_INSTALL_READY", message, ready);
    }
    facts.phase = "verification";
    facts.error_code = typeof proof?.code === "string" && CODE.test(proof.code) ? proof.code : "UPDATE_VERIFICATION_FAILED";
    writeTransaction(directory, { ...recorded, state: "verification" });
    saveReceipt(facts);
    return updateResult("failed", facts.error_code, `Zy-Mail v${record.target.version} 安装回执已返回，实际运行的目标版本尚未通过校验。`, facts);
  }
  if (facts.error_code === "UPGRADE_RECOVERY_REQUIRED") facts.phase = "recovery_required";
  const handoff = receipt?.status === "needs_user_action";
  const automationOnly = handoff && exitCode === 0 && facts.completion === "needs_action"
    && facts.next_actions.length > 0 && facts.next_actions.every(({ code }) => code === "HANDOFF_AUTOMATION_TO_AGENT");
  const deployed = handoff && receipt?.installation?.status === "installed" && facts.job_id
    && receipt.service?.registered === true && receipt.service?.enabled === true && receipt.service?.active === true
    && receipt.service?.healthy === true;
  if (deployed) {
    const port = extractWebuiUrl(null, receipt);
    facts.continue_command = `zy-mail update apply --candidate ${record.candidate_id}`;
    if (port) {
      facts.webui_url = port;
      if (!automationOnly) {
        facts.setup_url = `${port}/setup`;
        if (registerWindowsSetupShortcut(paths, facts.setup_url)) facts.setup_start_menu = true;
      }
    }
  }
  const retainedState = handoff ? "handoff" : facts.phase === "recovery_required" ? "recovery_required" : "failed";
  const persistedFacts = { ...facts };
  if (record.state === "recovery_required" && retainedState === "recovery_required"
      && receipt?.status === "failed" && receipt.phase === "upgrade_inspection"
      && record.job_id !== null && facts.job_id === record.job_id
      && facts.error_code === "UPGRADE_RECOVERY_REQUIRED") {
    const priorReceipt = readSmallJson(join(directory, "last-receipt.json"), 16 * 1024);
    if (priorReceipt?.candidate_id === record.candidate_id && priorReceipt.channel === record.channel
        && priorReceipt.target_version === record.target.version && priorReceipt.build_id === record.target.build_id
        && priorReceipt.application_sha256 === record.target.application_sha256
        && priorReceipt.phase === "recovery_required" && priorReceipt.job_id === record.job_id
        && typeof priorReceipt.error_code === "string" && CODE.test(priorReceipt.error_code)
        && priorReceipt.error_code !== "UPGRADE_RECOVERY_REQUIRED") {
      persistedFacts.error_code = priorReceipt.error_code;
    }
  }
  writeTransaction(directory, { ...recorded, state: retainedState });
  saveReceipt(persistedFacts);
  if (handoff) {
    if (automationOnly && facts.webui_url) {
      return updateResult("needs_user_action", facts.error_code ?? "UPDATE_INSTALL_HANDOFF", DAILY_HANDOFF_STATUS, facts);
    }
    const isBrowserHandoff = facts.phase === "browser"
      || facts.error_code?.startsWith("PLAYWRIGHT_")
      || facts.error_code === "UPDATE_CHROMIUM_MIRROR_REQUIRED";
    const message = facts.phase === "policy"
      ? onlinePolicyHandoffMessage(facts.error_code, facts.next_actions)
      : facts.error_code === "UPDATE_CHROMIUM_MIRROR_REQUIRED"
        ? `Zy-Mail v${record.target.version} 的浏览器组件需要受管 Chromium 镜像，当前未配置镜像，请联系部署方。`
        : facts.error_code === "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED"
          ? `Zy-Mail v${record.target.version} 的浏览器组件缺少 Linux 系统依赖，请安装后重试继续更新。`
          : isBrowserHandoff
            ? `Zy-Mail v${record.target.version} 的浏览器组件自检未完成（${facts.error_code ?? "PLAYWRIGHT_BROWSER_LAUNCH_FAILED"}），请重试继续更新。`
            : `Zy-Mail v${record.target.version} 尚需完成配置或邮箱登录后继续。`;
    return updateResult("needs_user_action", facts.error_code ?? "UPDATE_INSTALL_HANDOFF", message, facts);
  }
  if (facts.phase === "recovery_required") {
    return updateResult("failed", facts.error_code ?? "UPGRADE_RECOVERY_REQUIRED",
      "已保留本机升级记录和数据。请联系分发方核对恢复状态。", facts);
  }
  if (restored && facts.error_code === "UPDATE_INSTALLER_INTERRUPTED") {
    return updateResult("failed", facts.error_code, "上次安装中断，已恢复原服务。请从当前渠道继续更新。", facts);
  }
  return updateResult("failed", facts.error_code ?? "UPDATE_INSTALL_FAILED", `Zy-Mail v${record.target.version} 安装未完成，重跑时会自动复用已下载的安装包。`, facts);
}
