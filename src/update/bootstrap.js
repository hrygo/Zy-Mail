import { join } from "node:path";

import { reportInstallProgress } from "../install/progress.js";
import { compareVersions } from "../upgrade/policy.js";
import { diagnoseUnknownInstallSource, readManagedInstallSource, sameManagedInstallSource } from "./install-source.js";
import { allowsLatestEnrollment, matchesLauncherChannel, sameUpdateChannel, writePublicUpdateBinding } from "./channel-binding.js";
import { getUpdateConfigProvenance } from "./config.js";
import { runVerifiedInstaller } from "./installer.js";
import { prepareBootstrapRelease } from "./service.js";
import {
  canReplaceStaleRetainedTransaction, canRetryRolledBackFirstInstall, retainedUpdatePolicyChanged, retireUpdateBeforeCutover,
  continueRetainedUpdate, executeUpdateTransaction, inspectRetainedUpdateSwitch, readUpdateAuthorization, reportUpdateFailure,
  stageUpdateTransaction, updateError, updateResult, withUpdateTransaction,
} from "./transaction.js";
import { verifyOnlineInstall } from "./verify-install.js";

/** Start or continue a device deployment under the account that will run Zy-Mail. */
export async function bootstrapOnline({
  paths, config, signal, onProgress, standalone = false, readSource = readManagedInstallSource,
  prepare = prepareBootstrapRelease, restore, launcher = runVerifiedInstaller, verify = verifyOnlineInstall,
  reloadConfig, requestedConfig, managedPolicy = false, localOnly = false, expectedVersion, allowFresh = false, marketplace,
} = {}) {
  const notConfigured = () => updateResult("needs_user_action", "UPDATE_NOT_CONFIGURED", "请由管理员下发 Zy-Mail 在线安装配置。");
  try {
    signal?.throwIfAborted();
    return await withUpdateTransaction(paths, async ({ directory, current }) => {
      const rolledBackFresh = current && canRetryRolledBackFirstInstall({ directory, paths, record: current });
      const recovery = current && !rolledBackFresh && inspectRetainedUpdateSwitch(paths, current);
      let selected = config;
      if (marketplace?.candidateId && current?.candidate_id !== marketplace.candidateId) {
        throw updateError("UPDATE_TRANSACTION_CONFLICT", "The marketplace continuation no longer matches the retained candidate");
      }
      let original;
      if (expectedVersion && current) {
        original = readUpdateAuthorization(join(directory, current.staging_name), current.authorization_sha256);
        if (current.target.version !== expectedVersion || !original ||
            marketplace && !marketplace.matchesAuthorization(original.config)) {
          throw updateError("UPDATE_TRANSACTION_CONFLICT", "The marketplace package does not match the retained update");
        }
      }
      if (!recovery && !localOnly && reloadConfig) selected = reloadConfig();
      if (recovery && !localOnly && marketplace && !marketplace.localRecoveryOnly && reloadConfig) {
        try { selected = reloadConfig(); } catch { selected = undefined; }
      }
      if (current && localOnly && !recovery) {
        if (reloadConfig) {
          try { selected = reloadConfig({ retireDisabled: true }); }
          catch { selected = null; }
        }
        if (selected?.enabled === false && retainedUpdatePolicyChanged(paths, current, selected)) {
          retireUpdateBeforeCutover({ directory, paths, record: current });
          return updateResult("needs_user_action", "UPDATE_NOT_CONFIGURED",
            "在线更新已停用，已结束尚未启动安装的候选。请通过企业软件中心领取更新。");
        }
      }
      if (recovery) {
        reportInstallProgress(onProgress, { stage: "restore", resume: true, version: current.target.version,
          ...(current.source?.version && { sourceVersion: current.source.version }) });
        return continueRetainedUpdate({ directory, record: current, config: selected, paths, signal, restore,
          launcher, verify, onProgress, reloadConfig, localOnly: localOnly || marketplace?.localRecoveryOnly === true });
      }
      const sourceAtStart = readSource({ paths, includePackage: true });
      const devicePolicy = managedPolicy || getUpdateConfigProvenance(selected) === "device-policy";
      const canEnroll = !devicePolicy;
      const enrollLatest = canEnroll && allowsLatestEnrollment(selected, requestedConfig);
      if (enrollLatest) selected = { ...selected, indexTag: requestedConfig.indexTag };
      if (requestedConfig && selected?.enabled && !matchesLauncherChannel(selected, requestedConfig, devicePolicy)) {
        throw updateError("UPDATE_POLICY_CHANGED", "The launcher does not match the configured update channel");
      }
      const attemptReload = reloadConfig && (() => {
        const effective = reloadConfig();
        return enrollLatest && getUpdateConfigProvenance(effective) !== "device-policy" && allowsLatestEnrollment(effective, requestedConfig)
          ? { ...effective, indexTag: requestedConfig.indexTag } : effective;
      });

      if (original && !sameUpdateChannel(selected, original.config)) {
        throw updateError("UPDATE_TRANSACTION_CONFLICT", "The marketplace package does not match the retained update");
      }
      const standaloneInstall = standalone || marketplace?.isStandalone(selected) === true;

      let retryFirst = false;
      if (current && !localOnly) {
        retryFirst = !marketplace?.candidateId && selected?.enabled && !current.standalone && rolledBackFresh &&
          sourceAtStart?.status === "installed" && sourceAtStart.identity.version === current.target.version &&
          sourceAtStart.identity.build_id === current.target.build_id;
        if (!retryFirst && !current.authorization_sha256 && current.channel !== selected?.channel && sourceAtStart?.status === "installed" &&
            canReplaceStaleRetainedTransaction({ retained: current, source: sourceAtStart.identity, channel: selected?.channel, operation: "bootstrap" })) {
          retireUpdateBeforeCutover({ directory, paths, record: current });
          current = null;
        }
      }
      if (current && !retryFirst) {
        reportInstallProgress(onProgress, { stage: "restore", resume: true, version: current.target.version,
          ...(current.source?.version && { sourceVersion: current.source.version }) });
        return continueRetainedUpdate({
          directory, record: current, config: selected, paths, signal, restore, launcher, verify, onProgress,
          reloadConfig: attemptReload, localOnly,
        });
      }
      if (localOnly) return updateResult("needs_user_action", "UPDATE_TRANSACTION_CONFLICT", "没有可从本机继续的安装作业。");
      if (selected?.enabled !== true) return notConfigured();
      if (!["installed", "fresh"].includes(sourceAtStart.status)) {
        const diagnosis = diagnoseUnknownInstallSource({ paths });
        throw Object.assign(updateError("UPDATE_SOURCE_UNKNOWN", "The existing installation could not be identified"),
          { sourceHints: diagnosis.hints, legacyPackage: diagnosis.legacyPackage });
      }
      if (expectedVersion && (sourceAtStart.status === "fresh" ? !allowFresh
        : compareVersions(expectedVersion, sourceAtStart.identity.version) < 0)) {
        throw updateError("UPDATE_TARGET_CHANGED", "The marketplace package does not advance this managed installation");
      }
      if (standaloneInstall && sourceAtStart.status !== "fresh") {
        return updateResult("needs_user_action", "UPDATE_DEVICE_POLICY_REQUIRED", "检测到已有安装。请通过原更新渠道或由管理员下发设备策略后升级。");
      }
      const requireUnchanged = () => {
        const latest = readSource({ paths });
        if (latest.status !== sourceAtStart.status || !sameManagedInstallSource(latest.identity, sourceAtStart.identity) ||
            (current && !canRetryRolledBackFirstInstall({ directory, paths, record: current }))) {
          throw updateError("UPDATE_SOURCE_CHANGED", "The installed version changed");
        }
      };
      requireUnchanged();
      let staged;
      try {
        staged = await stageUpdateTransaction({
          directory, source: sourceAtStart.identity, operation: "bootstrap", standalone: standaloneInstall, config: selected,
          enrollLatest: enrollLatest || canEnroll && requestedConfig?.indexTag === "latest",
          async prepare(stagingDir, onAuthorization) {
            const source = sourceAtStart.identity && { ...sourceAtStart.identity, package_sha256: sourceAtStart.package_sha256 };
            const prepared = await prepare({ config: selected, stagingDir, signal,
              source: prepare === prepareBootstrapRelease ? source : sourceAtStart.identity, retainProof: true, onProgress,
              allowAlreadyCurrent: !retryFirst,
              onAuthorization: retryFirst ? undefined : (proof) => {
                if (expectedVersion && proof.signed.index.version !== expectedVersion) {
                  throw updateError("UPDATE_TARGET_CHANGED", "The signed channel does not authorize this marketplace version");
                }
                return onAuthorization?.(proof);
              },
            });
            requireUnchanged();
            if (expectedVersion && prepared.index.version !== expectedVersion) {
              throw updateError("UPDATE_TARGET_CHANGED", "The signed channel does not authorize this marketplace version");
            }
            if (current && (prepared.archiveOldData || compareVersions(prepared.index.version, current.target.version) <= 0)) {
              throw updateError("UPDATE_TARGET_CHANGED", "Retry requires a newer release without archiving data");
            }
            return prepared;
          },
        });
      } catch (error) {
        if (error.code === "UPDATE_ALREADY_CURRENT" && error.signed) {
          const { index } = error.signed;
          if (expectedVersion && index.version !== expectedVersion) {
            throw updateError("UPDATE_TARGET_CHANGED", "The signed channel does not authorize this marketplace version");
          }
          const target = { version: index.version, build_id: index.build_id, application_sha256: index.artifacts.application.sha256 };
          const proof = await verify({ paths, target, config: selected, alreadyCurrent: true });
          if (proof?.ok !== true) return updateResult("needs_user_action", proof?.code || "UPDATE_VERIFICATION_FAILED",
            "本机版本与当前渠道一致，请先完成本机健康检查。", {
              target_version: target.version,
              ...(proof?.phase && { phase: proof.phase }),
              ...(proof?.next_actions && { next_actions: proof.next_actions }),
            });
          if (enrollLatest) writePublicUpdateBinding(paths, selected);
          return updateResult("ready", "UPDATE_ALREADY_CURRENT", "Zy-Mail 已是当前渠道的最新版本。", {
            target_version: target.version, ...(proof.evidence?.webui_url && { webui_url: proof.evidence.webui_url }),
          });
        }
        if (!retryFirst || error.code !== "UPDATE_TARGET_CHANGED") throw error;
        return continueRetainedUpdate({ directory, record: current, config: selected, paths, signal, restore, launcher, verify,
          onProgress, reloadConfig: attemptReload });
      }
      return executeUpdateTransaction({ directory, staged, config: selected, paths, resume: false, launcher, verify, signal,
        onProgress, reloadConfig: attemptReload });
    });
  } catch (error) {
    return reportUpdateFailure(error);
  }
}
