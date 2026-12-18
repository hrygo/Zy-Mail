import { reportInstallProgress } from "../install/progress.js";
import { readUpdateStatus } from "./check.js";
import { readManagedInstallSource, sameManagedInstallSource } from "./install-source.js";
import { readUpdateInstallation, resolveUpdateInstallPaths } from "./installation.js";
import { runVerifiedInstaller } from "./installer.js";
import { prepareRelease } from "./service.js";
import {
  canReplaceStaleRetainedTransaction, retainedUpdatePolicyChanged, retireUpdateBeforeCutover,
  continueRetainedUpdate, executeUpdateTransaction, inspectRetainedUpdateSwitch, readRetainedUpdate, reportUpdateFailure,
  retireSupersededRetainedVerification, stageUpdateTransaction, updateError, updateResult, withUpdateTransaction,
} from "./transaction.js";
import { verifyOnlineInstall } from "./verify-install.js";

const CANDIDATE_ID = /^[a-f0-9]{64}$/u;
const conflict = () => updateError("UPDATE_TRANSACTION_CONFLICT", "A different managed installation is already retained");
const targetChanged = () => updateError("UPDATE_TARGET_CHANGED", "The approved update target is no longer available");
const sourceChanged = () => updateError("UPDATE_SOURCE_CHANGED", "The installed version changed");

function matchingRecord(record, prior) {
  return record?.operation === prior.operation && record.candidate_id === prior.candidate_id
    && record.index_sha256 === prior.index_sha256 && record.staging_name === prior.staging_name
    && record.archive_name === prior.archive_name;
}

/** An interactive confirmation is the only entry to downloading or writing update state. */
export async function applyUpdate({
  candidateId, paths: location, config, confirm, signal, onProgress, onEffect = () => {},
  readSource = readManagedInstallSource, readInstallation = readUpdateInstallation, readStatus = readUpdateStatus,
  prepare = prepareRelease, restore, launcher = runVerifiedInstaller, verify = verifyOnlineInstall, reloadConfig,
} = {}) {
  if (typeof candidateId !== "string" || !CANDIDATE_ID.test(candidateId)) {
    return updateResult("failed", "INPUT_INVALID", "候选版本标识无效。");
  }
  if (typeof confirm !== "function") {
    return updateResult("needs_user_action", "UPDATE_CONFIRM_IN_TERMINAL", "请在交互终端确认升级。", { candidate_id: candidateId });
  }
  try {
    const paths = location?.currentLink ? location : resolveUpdateInstallPaths();
    const expectedPaths = location?.data;
    if (expectedPaths && paths.data !== expectedPaths) throw sourceChanged();
    let prior = readRetainedUpdate(paths);
    let replacingStalePrior = false;
    let source;
    let candidate;

    function currentSource() {
      const local = readSource({ paths });
      const running = readInstallation({ install: paths });
      if (local.status !== "installed" || !running.canCheck
          || running.activeIdentity?.version !== local.identity.version
          || running.activeIdentity?.build_id !== local.identity.build_id) {
        throw updateError("UPDATE_SOURCE_UNKNOWN", "The running installation cannot be used for an update");
      }
      return local.identity;
    }

    function currentCandidate(identity) {
      const status = readStatus({ paths, activeIdentity: identity, channel: config.channel });
      if (status.candidate?.candidate_id !== candidateId) throw targetChanged();
      if (status.status !== "available") throw targetChanged();
      return status.candidate;
    }

    const retained = prior && prior.candidate_id === candidateId;
    if (!retained && config?.enabled !== true) {
      return updateResult("needs_user_action", "UPDATE_NOT_CONFIGURED", "请联系管理员下发在线升级配置。");
    }
    if (prior) {
      const matchesPrior = retained;
      if (matchesPrior) {
        source = prior.source;
        candidate = { version: prior.target.version, release_summary: prior.release_summary };
      } else {
        source = currentSource();
        if (await retireSupersededRetainedVerification({ paths, activeIdentity: source })) {
          prior = null;
          candidate = currentCandidate(source);
        } else if (!retainedUpdatePolicyChanged(paths, prior, config) &&
            !canReplaceStaleRetainedTransaction({ retained: prior, source, candidateId, channel: config.channel })) {
          throw conflict();
        } else {
          replacingStalePrior = true;
          prior = null;
          candidate = currentCandidate(source);
        }
      }
    } else {
      source = currentSource();
      candidate = currentCandidate(source);
    }
    signal?.throwIfAborted();
    if (!retained && await confirm({
      current_version: source?.version ?? null, target_version: candidate.version,
      release_summary: candidate.release_summary ?? "", resume: Boolean(prior),
    }) !== true) {
      return updateResult("cancelled", "UPDATE_CANCELLED", "已取消升级。", { candidate_id: candidateId });
    }
    signal?.throwIfAborted();
    onEffect("local_write");
    return await withUpdateTransaction(paths, async ({ directory, current }) => {
      let staged;
      let effective = config;
      if (reloadConfig && !(current && inspectRetainedUpdateSwitch(paths, current))) effective = reloadConfig();
      if (prior) {
        if (!matchingRecord(current, prior)) throw conflict();
        reportInstallProgress(onProgress, {
          stage: "restore",
          version: current.target.version,
          ...(current.source?.version && { sourceVersion: current.source.version }),
        });
        return continueRetainedUpdate({ directory, record: current, config: effective, paths,
          signal, restore, launcher, verify, onProgress, onEffect, reloadConfig });
      } else {
        if (current) {
          if (inspectRetainedUpdateSwitch(paths, current)) throw conflict();
          if (!replacingStalePrior || !(retainedUpdatePolicyChanged(paths, current, effective) ||
            canReplaceStaleRetainedTransaction({ retained: current, source, candidateId, channel: effective?.channel }))) {
            throw conflict();
          }
          retireUpdateBeforeCutover({ directory, paths, record: current });
        }
        if (!sameManagedInstallSource(source, currentSource())) throw sourceChanged();
        currentCandidate(source);
        staged = await stageUpdateTransaction({
          directory, source, operation: "apply", candidateId, releaseSummary: candidate.release_summary, config: effective,
          async prepare(stagingDir, onAuthorization) {
            onEffect("remote_read");
            const prepared = await prepare({ candidate, config: effective, stagingDir, signal, activeIdentity: source, retainProof: true, onProgress, onAuthorization });
            if (!sameManagedInstallSource(source, currentSource())) throw sourceChanged();
            return prepared;
          },
        });
      }
      return executeUpdateTransaction({ directory, staged, config: effective, paths, resume: false, launcher, verify, signal, onProgress, reloadConfig });
    });
  } catch (error) {
    return reportUpdateFailure(error);
  }
}
