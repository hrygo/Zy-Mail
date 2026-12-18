import { createInstallResult, redactText } from "./result.js";
import { reportInstallProgress } from "./progress.js";
import { ensureChromiumRuntime } from "./browser.js";
import { activateVersion, defaultInstallPackage, installRuntime } from "./runtime.js";
import { installOfflinePackage, inspectOfflinePackage } from "./offline.js";
import { installUserService, readUserServiceStatus, stopUserService } from "../platform/index.js";
import { policyFailureAction, reconcilePolicyActions } from "./policy-actions.js";
import { writeCliWrapper } from "./wrapper.js";
import { inspectInstallUpgrade, runInstallMigrationHandoff, runInstallUpgrade } from "./upgrade.js";
import { assertManagedInstallSource, isManagedBundleFile } from "../update/install-context.js";
import { managedChromiumEnvironment } from "../update/npm-context.js";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

function sanitizeError(error) {
  return redactText(error?.message || String(error)).slice(0, 500);
}

function errorCode(error) {
  const message = error?.message || String(error);
  return error?.code?.match?.(/^[A-Z][A-Z0-9_]+$/)?.[0]
    || message.match(/^([A-Z][A-Z0-9_]+):/)?.[1]
    || "RUNTIME_INSTALL_FAILED";
}

function policyReadinessCode(policy) {
  if (policy.policy_error) return policy.policy_error;
  if (policy.status === "invalid") return "POLICY_INVALID";
  if (policy.status === "expired") return "POLICY_EXPIRED";
  if (policy.profile_error) return policy.profile_error;
  return policy.policy_ready === false ? "POLICY_UNAVAILABLE" : "PROFILE_UNAVAILABLE";
}

const MIGRATION_ACTIONABLE_CODES = new Set([
  "MIGRATION_CHECKSUM_MISMATCH",
  "UNKNOWN_MIGRATION",
  "MIGRATION_LOCKED",
]);

/**
 * Was the runtime unpacked from the bundle that shipped beside the installer,
 * or fetched through npm? The difference decides whether a first install needs
 * a reachable registry at all, so it belongs in the receipt rather than in a
 * log line.
 */
function installationReceipt(status, { version, runtime, offlinePayload }) {
  let payload = { source: "registry" };
  if (runtime?.reused) {
    payload = { source: "existing_runtime" };
  } else if (offlinePayload?.ok) {
    payload = {
      source: "local_bundle",
      ...(offlinePayload.fallback ? { fallback: true } : {}),
      sha256: offlinePayload.sha256,
      files: offlinePayload.fileCount,
    };
  }
  return {
    status,
    version,
    version_dir: runtime?.versionDir,
    payload,
  };
}

function onlineFallbackEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    npm_config_fetch_retries: baseEnv.npm_config_fetch_retries ?? "1",
    npm_config_fetch_retry_mintimeout: baseEnv.npm_config_fetch_retry_mintimeout ?? "1000",
    npm_config_fetch_retry_maxtimeout: baseEnv.npm_config_fetch_retry_maxtimeout ?? "3000",
    npm_config_fetch_timeout: baseEnv.npm_config_fetch_timeout ?? "15000",
    npm_config_audit: baseEnv.npm_config_audit ?? "false",
    npm_config_fund: baseEnv.npm_config_fund ?? "false",
  };
}

function persistentServiceReady(service) {
  return service?.ok === true
    && service.registered === true
    && service.enabled === true
    && service.active === true
    && service.healthy === true;
}

function isNonBlockingAutomationHandoff(completion) {
  const enhancements = Array.isArray(completion.enhancements) ? completion.enhancements : [];
  const nextActions = Array.isArray(completion.next_actions) ? completion.next_actions : [];
  const pending = enhancements
    .filter((item) => item.status === "needs_action" || item.status === "unknown");
  return completion.overall === "needs_action"
    && completion.baseline?.status === "ready"
    && completion.mailbox?.status === "ready"
    && completion.policy_ready === true
    && completion.send_ready === true
    && pending.length === 1
    && pending[0].id === "automation"
    && pending[0].status === "needs_action"
    && nextActions.length > 0
    && nextActions.every((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT");
}

export async function runInstall({
  mode = "human",
  onlineInstall = false,
  packagePath,
  offlinePackagePath = "",
  version,
  paths,
  preparePolicyImpl = async () => ({ status: "unavailable", policy_ready: false, profile_ready: false }),
  nodePath = process.execPath,
  force = false,
  releaseManifest = null,
  releaseRoot = null,
  allowedReleaseExtras = [],
  build = null,
  managedInstall = null,
  onProgress,
  upgradePreflightImpl = inspectInstallUpgrade,
  upgradeInstallImpl = runInstallUpgrade,
  upgradeHandoffImpl = runInstallMigrationHandoff,
  installRuntimeImpl = installRuntime,
  installPackageImpl = defaultInstallPackage,
  activateVersionImpl = activateVersion,
  writeWrapperImpl = writeCliWrapper,
  installServiceImpl = installUserService,
  stopServiceImpl = stopUserService,
  inspectServiceImpl = readUserServiceStatus,
  ensureBrowserImpl = ensureChromiumRuntime,
  chromiumSource = "auto",
  chromiumPackage = null,
  chromiumPackageName = "",
  installChromiumOfflineImpl = null,
  integratePathImpl = () => ({ status: "unchanged" }),
  installSkillImpl = () => ({ status: "skipped" }),
  rollbackSkillImpl = () => ({ status: "skipped" }),
  finalizeSkillImpl = () => ({ status: "skipped" }),
  cleanupCliImpl = async () => ({
    status: "ready",
    removed: [],
    retained: [],
    errors: [],
    inspected: [],
    next_actions: [],
  }),
  onboardStatusImpl = () => ({ status: "needs_user_action", phase: "configuration", next_actions: [] }),
  migrationPreflightImpl = async () => ({ status: "ready", report: null }),
  prepareBrowserAuthImpl = null,
  completionStatusImpl = async () => ({
    overall: "ready",
    phase: "verification",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    enhancements: [],
    next_actions: [],
  }),
} = {}) {
  const report = (event) => reportInstallProgress(onProgress, event);
  let runtime;
  let offlinePayload = null;
  let offlineRuntimePackagePath = packagePath;
  let fallbackOffline = null;
  let upgradeInspection = null;
  let policy = null;
  let policyTransaction = null;
  let activationState = null;
  let installedSkill = null;
  let service = null;
  let serviceStarted = false;
  let activationFinalized = false;
  let skillFinalized = false;
  let runtimeFinalized = false;
  let policyFinalized = false;
  let upgradeOwnsAssets = false;
  const commitRuntime = () => {
    if (runtimeFinalized) return;
    if (typeof runtime?.commit === "function") runtime.commit();
    runtimeFinalized = true;
  };
  const rollbackRuntime = () => {
    if (runtimeFinalized) return;
    if (typeof runtime?.rollback === "function") runtime.rollback();
    runtimeFinalized = true;
  };
  const commitPolicy = async () => {
    if (policyFinalized) return;
    if (typeof policyTransaction?.commit === "function") await policyTransaction.commit();
    policyFinalized = true;
  };
  const rollbackPolicy = async () => {
    if (policyFinalized) return;
    if (typeof policyTransaction?.rollback === "function") await policyTransaction.rollback();
    policyFinalized = true;
  };
  const rememberActivation = (activation) => {
    activationState = activation;
    return activation;
  };
  const installSkill = async () => {
    installedSkill = await installSkillImpl({ paths });
    return installedSkill;
  };
  const cleanupCli = async () => {
    try {
      const cleanup = await cleanupCliImpl({ paths, version, nodePath });
      if (!cleanup || !new Set(["ready", "needs_user_action"]).has(cleanup.status)) {
        throw new TypeError("CLI_CLEANUP_FAILED: cleanup returned an invalid result");
      }
      return cleanup;
    } catch (error) {
      return {
        status: "needs_user_action",
        removed: [],
        retained: [],
        errors: [{ code: errorCode(error), message: sanitizeError(error) }],
        inspected: [],
        next_actions: [{
          code: "REMOVE_OLD_CLI",
          action: "请重新运行安装器清理旧 Zy-Mail CLI 入口",
          interactive: true,
          secret: false,
        }],
      };
    }
  };
  const rollbackActivation = () => {
    if (activationFinalized) return;
    if (typeof activationState?.rollback === "function") activationState.rollback();
    activationFinalized = true;
  };
  const rollbackSkill = () => {
    if (skillFinalized || !installedSkill) return;
    const outcome = rollbackSkillImpl({ paths, skill: installedSkill });
    // The Skill rollback is the one step whose implementation reports failure
    // by return value instead of by throwing: `rollbackSkillBundle` answers
    // `{ ok: false, code }` for a target mismatch or a failed restore and never
    // raises. Discarding that value let a bundle left on disk be reported as a
    // clean rollback, so the failure is raised here and collected by the same
    // handler as every other step. `skillFinalized` stays false on purpose: a
    // half-rolled-back install must not be finalized, because finalize deletes
    // the very copies a retry would need.
    if (outcome && outcome.ok === false) {
      const failed = (Array.isArray(outcome.results) ? outcome.results : [])
        .filter((result) => result?.ok !== true)
        .map((result) => `${result?.host ?? "unknown"}${result?.code ? ` (${result.code})` : ""}`);
      throw new Error(`skill rollback failed for ${failed.join(", ") || "an unreported host"}`);
    }
    skillFinalized = true;
  };
  const finalizeInstall = async () => {
    if (!skillFinalized) {
      try { finalizeSkillImpl({ paths, skill: installedSkill }); } catch { }
    }
    commitRuntime();
    await commitPolicy();
    activationFinalized = true;
    skillFinalized = true;
  };
  const rollbackInstall = async ({ restartService = false } = {}) => {
    if (upgradeOwnsAssets) {
      return {
        ok: false, errors: [{
          step: "upgrade", code: "UPGRADE_RECOVERY_REQUIRED",
          message: "Database, runtime and Skill require coordinated upgrade recovery"
        }], service: null
      };
    }
    const errors = [];
    try { rollbackActivation(); } catch (error) { errors.push({ step: "activation", code: errorCode(error), message: sanitizeError(error) }); }
    try { rollbackSkill(); } catch (error) { errors.push({ step: "skill", code: errorCode(error), message: sanitizeError(error) }); }
    try { rollbackRuntime(); } catch (error) { errors.push({ step: "runtime", code: errorCode(error), message: sanitizeError(error) }); }
    try { await rollbackPolicy(); } catch (error) { errors.push({ step: "policy", code: errorCode(error), message: sanitizeError(error) }); }
    let rollbackService = null;
    if (restartService) {
      try {
        rollbackService = await installServiceImpl({ paths });
        if (!persistentServiceReady(rollbackService)) {
          errors.push({ step: "service", code: rollbackService?.code || "SERVICE_HEALTH_FAILED", message: rollbackService?.error || "previous service did not become healthy" });
        }
      } catch (error) {
        rollbackService = { ok: false, code: errorCode(error), error: sanitizeError(error) };
        errors.push({ step: "service", code: errorCode(error), message: sanitizeError(error) });
      }
    }
    return { ok: errors.length === 0, errors, service: rollbackService };
  };

  try {
    if (releaseManifest?.schema_version === 2 || managedInstall) {
      try {
        upgradeInspection = await upgradePreflightImpl({
          paths, version, packagePath, releaseManifest, releaseRoot,
          ...(managedInstall?.binding.archive_old_data ? { archiveOldData: true } : {}),
        });
        if (upgradeInspection?.status !== "ready" || !upgradeInspection.source || !upgradeInspection.build) {
          throw Object.assign(new Error("Upgrade source inspection did not produce a verified identity"),
            { code: "UPGRADE_SOURCE_IDENTITY_REQUIRED" });
        }
        if (managedInstall) assertManagedInstallSource({ binding: managedInstall.binding, paths, inspection: upgradeInspection });
      } catch (error) {
        return createInstallResult({
          status: "failed", phase: "upgrade_inspection",
          error: { code: errorCode(error), message: sanitizeError(error) },
          next_actions: [], retryable: false, mode,
        });
      }
    }
    const recovering = Boolean(upgradeInspection?.recovery_job ||
      (managedInstall?.binding.resume && upgradeInspection?.completed_job));
    if (recovering) {
      // The coordinator verifies all retained assets before any switch.
      policy = { status: "preserved" };
      runtime = { versionDir: join(paths.versionsDir, version), reused: true };
    } else try {
      if (onlineInstall || managedInstall) report({ stage: "policy_check" });
      const preparedPolicy = await preparePolicyImpl({ paths, version, packagePath });
      policyTransaction = {
        commit: preparedPolicy?.commit,
        rollback: preparedPolicy?.rollback,
      };
      policy = preparedPolicy && typeof preparedPolicy === "object"
        ? Object.fromEntries(Object.entries(preparedPolicy).filter(([key]) => key !== "commit" && key !== "rollback"))
        : preparedPolicy;
    } catch (error) {
      const code = errorCode(error);
      const status = new Set([
        "POLICY_UNAVAILABLE", "POLICY_PACKAGE_UNAVAILABLE", "POLICY_PACKAGE_INVALID", "POLICY_INVALID", "POLICY_EXPIRED",
        "POLICY_INCOMPATIBLE", "POLICY_SIGNATURE_INVALID", "POLICY_UPDATE_NOT_NEWER",
      ]).has(code) ? "needs_user_action" : "failed";
      return createInstallResult({
        status,
        phase: "policy",
        policy: { status: "needs_action", policy_ready: false, profile_ready: false },
        error: { code, message: sanitizeError(error) },
        next_actions: [policyFailureAction(code)],
        retryable: status !== "failed",
        mode,
      });
    }
    // Older bundles without any policy may still need to install the CLI that imports one.
    if (!recovering && (onlineInstall || managedInstall) && policy?.status !== "unavailable" &&
        (policy?.policy_ready === false || policy?.profile_ready === false)) {
      const code = policyReadinessCode(policy);
      await rollbackPolicy();
      return createInstallResult({
        status: "needs_user_action", phase: "policy", policy,
        error: { code, message: "组织邮箱配置或收件人策略尚未就绪。" },
        next_actions: [policyFailureAction(code)],
        retryable: true, mode,
      });
    }
    // A user release carries the runtime twice: the standard npm tarball and a
    // sibling offline payload. Online installation from the npm tarball is
    // preferred first; when npm/registry is unavailable or fails, installation
    // automatically falls back to the verified offline payload.
    const trustedBundleFile = (path) => isManagedBundleFile({ path, releaseRoot, releaseManifest });
    if (!recovering && packagePath) {
      const direct = managedInstall ? null : inspectOfflinePackage({ packagePath, expectedVersion: version });
      if (direct?.ok) {
        offlinePayload = direct;
      } else {
        const candidateOfflinePath = offlinePackagePath || join(dirname(packagePath), `zymail-${version}-offline.tgz`);
        if (candidateOfflinePath && candidateOfflinePath !== packagePath && existsSync(candidateOfflinePath) &&
          (!managedInstall || trustedBundleFile(candidateOfflinePath))) {
          const checkedFallback = inspectOfflinePackage({ packagePath: candidateOfflinePath, expectedVersion: version });
          if (checkedFallback.ok && managedInstall) {
            offlineRuntimePackagePath = candidateOfflinePath;
            offlinePayload = checkedFallback;
          } else if (checkedFallback.ok) {
            fallbackOffline = { path: candidateOfflinePath, info: checkedFallback };
          }
        }
      }
    }
    if (!recovering) runtime = await installRuntimeImpl({
      version,
      packagePath,
      paths,
      nodePath,
      force,
      releaseManifest,
      releaseRoot,
      allowedReleaseExtras,
      // A bundle without a release manifest still declares its build; passing it
      // through is what lets the installed runtime record which bytes it is.
      ...(build ? { build } : {}),
      ...(offlinePayload?.ok ? {
        // Explicit offline bundle: no npm, no registry.
        npmPath: null,
        installPackage: ({ stageDir }) => {
          report({ stage: "offline_runtime" });
          return installOfflinePackage({ stageDir, packagePath: offlineRuntimePackagePath, expectedVersion: version });
        },
      } : {
        installPackage: async ({ stageDir, npmPath, registry, platform }) => {
          try {
            report({ stage: "npm" });
            await installPackageImpl({
              stageDir,
              packagePath,
              version,
              npmPath,
              registry,
              nodePath,
              platform,
              ...(managedInstall || fallbackOffline ? {
                env: managedInstall ? process.env : onlineFallbackEnv(process.env),
                timeout: managedInstall && platform === "win32" ? 120_000 : 60_000,
              } : {}),
              ...(managedInstall ? { managedConfig: managedInstall.config, appRoot: paths.appRoot } : {}),
            });
          } catch (error) {
            if (!fallbackOffline || (managedInstall && !trustedBundleFile(fallbackOffline.path))) throw error;
            report({ stage: "offline_runtime" });
            rmSync(stageDir, { recursive: true, force: true });
            mkdirSync(stageDir, { recursive: true });
            installOfflinePackage({ stageDir, packagePath: fallbackOffline.path, expectedVersion: version });
            offlinePayload = { ...fallbackOffline.info, fallback: true };
          }
        },
      }),
    });
    const managedBrowser = managedInstall ? {
      managed: true,
      browserEnv: managedChromiumEnvironment({ config: managedInstall.config }),
      chromiumSource: managedInstall.config.chromiumMirrorUrl ? chromiumSource : "offline",
      chromiumPackage: trustedBundleFile(chromiumPackage) ? chromiumPackage : null,
    } : {};
    if (runtime.reused) report({ stage: "runtime_reused" });
    if (!recovering) report({ stage: "browser_check" });
    const browser = recovering ? { status: "preserved" }
      : await ensureBrowserImpl({
        versionDir: runtime.versionDir,
        nodePath,
        chromiumSource,
        chromiumPackage,
        chromiumPackageName,
        installOfflineBrowser: installChromiumOfflineImpl,
        ...(onProgress ? {
          onOfflineStart: () => report({ stage: "chromium_offline" }),
          onDownloadStart: () => report({ stage: "chromium_download" }),
          onDownloadProgress: ({ percent, totalMiB }) => report({ stage: "chromium_download", percent, totalMiB }),
        } : {}),
        ...managedBrowser,
      });
    if (browser.source && (browser.status === "ready" || browser.status === "installed")) report({ stage: `browser_${browser.source}` });
    if (upgradeInspection) {
      // Configuration/2FA and Chromium handoffs use the staged runtime directly.
      // They must not publish target code while the original DB is still V1.
      const browserDeployment = !recovering && upgradeInspection.source.route === "fresh" &&
        (browser?.status === "ready" || browser?.status === "installed") && prepareBrowserAuthImpl;
      if (browserDeployment) await prepareBrowserAuthImpl();
      const onboard = recovering || browserDeployment ? { status: "ready" } : browser?.status === "needs_user_action"
        ? null : await onboardStatusImpl({ versionDir: runtime.versionDir, pendingDatabaseCutover: true });
      if (browser?.status === "needs_user_action" || onboard?.status !== "ready") {
        commitRuntime();
        await commitPolicy();
        // Fresh machines have no live database or runtime to protect: publish
        // the staged runtime (symlink, wrapper, Skill) so the user gets a
        // working CLI to complete onboarding with. Upgrade routes keep the
        // staged runtime unpublished until the candidate switches the DB.
        if (upgradeInspection.source.route === "fresh" && (!managedInstall || managedInstall.binding.source === null) &&
          browser?.status !== "needs_user_action") {
          await managedInstall?.beforeCutover?.();
          const activation = rememberActivation(await activateVersionImpl({ paths, versionDir: runtime.versionDir }));
          if (!activation.ok) {
            await rollbackInstall();
            throw new Error("CLI_VERIFY_FAILED: installed version could not be activated");
          }
          writeWrapperImpl({ paths, nodePath });
          const skill = await installSkill();
          const cleanup = await cleanupCli();
          await finalizeInstall();
          return createInstallResult({
            status: "needs_user_action", phase: onboard?.phase || "configuration",
            policy, installation: installationReceipt("installed", { version, runtime, offlinePayload }),
            environment: await integratePathImpl({ paths }),
            browser, migration: { status: "deferred", phase: "prerequisites", route: "fresh" },
            skill, cleanup, service: { status: "deferred" },
            checks: onboard?.checks || [],
            next_actions: reconcilePolicyActions(onboard?.next_actions || [], policy),
            retryable: true, mode,
          });
        }
        return createInstallResult({
          status: "needs_user_action", phase: onboard?.phase || (onboard ? "configuration" : "browser"),
          policy, installation: installationReceipt("staged", { version, runtime, offlinePayload }),
          browser, service: { status: "deferred" },
          migration: { status: "deferred", phase: "prerequisites", route: upgradeInspection.source.route },
          checks: onboard?.checks || [],
          next_actions: reconcilePolicyActions(onboard?.next_actions || browser?.next_actions || [], policy),
          retryable: true, mode,
        });
      }
      if (upgradeInspection.source.route === "archive-and-install") {
        report({ stage: "migration_handoff", version });
        const migration = await upgradeHandoffImpl({
          paths,
          inspection: upgradeInspection,
          versionDir: runtime.versionDir,
          nodePath,
          adapters: {
            stopService: stopServiceImpl,
            inspectService: inspectServiceImpl,
            startService: installServiceImpl,
            removeService: null,
          },
        });
        if (migration.status !== "ready") {
          if (migration.rollback_allowed === true) {
            const rollback = await rollbackInstall();
            return createInstallResult({
              status: "failed",
              phase: "migration_handoff",
              policy,
              browser,
              migration,
              installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", {
                version, runtime, offlinePayload,
              }),
              rollback,
              error: {
                code: migration.code,
                message: "迁移交接未完成；旧版本和旧数据仍可用",
              },
              next_actions: migration.next_actions || [],
              retryable: false,
              mode,
            });
          }
          commitRuntime();
          await rollbackPolicy();
          return createInstallResult({
            status: "failed",
            phase: "recovery_required",
            policy,
            browser,
            migration,
            installation: installationReceipt("recovery_required", { version, runtime, offlinePayload }),
            error: { code: migration.code, message: "迁移交接证据已保留，需要核对恢复状态" },
            next_actions: migration.next_actions || [],
            retryable: false,
            mode,
          });
        }
        commitRuntime();
        await rollbackPolicy();
        service = migration.service;
        return createInstallResult({
          status: "needs_user_action",
          phase: "migration_handoff",
          policy,
          browser,
          migration,
          service,
          completion: {
            overall: "needs_action",
            phase: "migration_handoff",
            core_ready: false,
            baseline: { status: "needs_action" },
            mailbox: { status: "unknown" },
            enhancements: [],
            next_actions: migration.next_actions || [],
          },
          installation: {
            ...installationReceipt("staged", { version, runtime, offlinePayload }),
            active_version: migration.from_version ?? upgradeInspection.source.version,
          },
          next_actions: migration.next_actions || [],
          retryable: false,
          mode,
        });
      }
      report({ stage: "activate", version });
      upgradeOwnsAssets = true;
      const migration = await upgradeInstallImpl({
        paths, inspection: upgradeInspection, versionDir: runtime.versionDir, nodePath,
        reuseOnDemand: runtime.reused === true && !recovering,
        ...((upgradeInspection.recovery_job ?? upgradeInspection.completed_job)
          ? { jobId: (upgradeInspection.recovery_job ?? upgradeInspection.completed_job).job_id } : {}),
        adapters: {
          stopService: stopServiceImpl, inspectService: inspectServiceImpl, startService: installServiceImpl,
          prepareRuntime: () => writeWrapperImpl({ paths, nodePath }),
          activateRuntime: activateVersionImpl, installSkill: installSkillImpl,
          beforeCutover: managedInstall?.beforeCutover,
          authorizeRecovery: managedInstall?.authorizeRecovery,
        },
      });
      installedSkill = migration.skill ?? null;
      if (migration.status !== "ready") {
        if (migration.rollback_allowed === true) {
          upgradeOwnsAssets = false;
          const rollback = await rollbackInstall();
          return createInstallResult({
            status: "failed", phase: "migration", policy, browser, migration,
            installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }),
            rollback, error: { code: migration.code, message: "Installation upgrade stopped and retained the original installation" },
            next_actions: migration.next_actions || [], retryable: false, mode
          });
        }
        // Keep the verified candidate and its recovery copies even on failure.
        commitRuntime();
        await commitPolicy();
        return createInstallResult({
          status: "failed", phase: "recovery_required", policy, browser, migration,
          installation: installationReceipt("recovery_required", { version, runtime, offlinePayload }),
          error: { code: migration.code, message: "Upgrade evidence retained; coordinated recovery is required" },
          next_actions: migration.next_actions || [], retryable: false, mode
        });
      }
      // Durable write_intent has already been recorded. Online completion or
      // optional enhancement failures can no longer roll back this DB/runtime.
      commitRuntime();
      await commitPolicy();
      service = migration.service;
      if (migration.no_op) {
        writeWrapperImpl({ paths, nodePath });
        service = await installServiceImpl({ paths, nodePath, readonly: false });
        if (!persistentServiceReady(service)) {
          return createInstallResult({
            status: service?.code === "SERVICE_MANAGER_REQUIRED" ? "needs_user_action" : "failed",
            phase: "service", policy, browser, migration, service,
            installation: installationReceipt("installed", { version, runtime, offlinePayload }),
            error: { code: service?.code || "SERVICE_HEALTH_FAILED", message: "Installed upgrade remains intact; service repair did not reach health" },
            next_actions: service?.next_actions || [], retryable: true, mode
          });
        }
      }
      // A shared installation can reach a standalone reinstall with no Agent host yet.
      if (migration.no_op || (upgradeInspection.source.route === "reinstall"
          && installedSkill?.code === "SKILL_HOST_NOT_FOUND" && !installedSkill.dsh_plugin)) {
        await installSkill();
      }
      const environment = await integratePathImpl({ paths });
      report({ stage: "verify", version });
      let completion;
      try {
        completion = await completionStatusImpl({
          paths, versionDir: runtime.versionDir,
          service, environment, skill: installedSkill, migration
        });
        if (!completion || !new Set(["ready", "needs_action", "unknown"]).has(completion.overall)) {
          throw new TypeError("completion checker returned an invalid result");
        }
      } catch (error) {
        return createInstallResult({
          status: "failed", phase: "verification", policy, browser, migration, service,
          installation: installationReceipt("installed", { version, runtime, offlinePayload }),
          error: { code: "COMPLETION_VERIFY_FAILED", message: sanitizeError(error) },
          next_actions: [{ code: "RETRY_COMPLETION_CHECK", command: "zy-mail doctor --online", interactive: false, secret: false }],
          retryable: true, mode
        });
      }
      const cleanup = await cleanupCli();
      await finalizeInstall();
      const needsAction = cleanup.status !== "ready" || completion.overall !== "ready";
      const result = createInstallResult({
        status: needsAction ? "needs_user_action" : "ready",
        phase: cleanup.status !== "ready" ? "cleanup" : completion.phase || "verification",
        policy, browser, migration, service, environment, skill: installedSkill, completion, cleanup,
        installation: installationReceipt("installed", { version, runtime, offlinePayload }),
        next_actions: cleanup.status !== "ready" ? cleanup.next_actions || []
          : reconcilePolicyActions(completion.next_actions || [], policy),
        retryable: needsAction, mode,
      });
      if (cleanup.status === "ready" && isNonBlockingAutomationHandoff(completion)) result.exit_code = 0;
      return result;
    }
    let migration;
    const runMigration = async (dryRun) => {
      try {
        const checked = await migrationPreflightImpl({
          paths,
          version,
          versionDir: runtime.versionDir,
          entryPath: runtime.entryPath,
          nodePath,
          dryRun,
          upgrade: upgradeInspection,
        });
        const candidateMigration = checked || { status: "ready", report: null };
        if (candidateMigration.status === "ready") {
          return { ok: true, migration: candidateMigration };
        }
        const rollback = await rollbackInstall();
        const code = candidateMigration.code || "MIGRATION_PRECHECK_FAILED";
        return {
          ok: false,
          result: createInstallResult({
            status: candidateMigration.status === "needs_user_action" ? "needs_user_action" : "failed",
            phase: "migration",
            policy,
            installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }),
            browser,
            migration: candidateMigration,
            rollback,
            ...(rollback.service ? { rollback_service: rollback.service } : {}),
            error: { code, message: candidateMigration.message || "Local database migration preflight did not complete" },
            next_actions: candidateMigration.next_actions || [],
            retryable: candidateMigration.status === "needs_user_action" || candidateMigration.retryable !== false,
            mode,
          }),
        };
      } catch (error) {
        const rollback = await rollbackInstall();
        const code = errorCode(error);
        return {
          ok: false,
          result: createInstallResult({
            status: MIGRATION_ACTIONABLE_CODES.has(code) ? "needs_user_action" : "failed",
            phase: "migration",
            policy,
            installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }),
            browser,
            rollback,
            ...(rollback.service ? { rollback_service: rollback.service } : {}),
            error: { code, message: sanitizeError(error) },
            next_actions: [],
            retryable: true,
            mode,
          }),
        };
      }
    };

    let migrationCheck = await runMigration(true);
    if (!migrationCheck.ok) return migrationCheck.result;
    migration = migrationCheck.migration;

    if (browser?.status === "needs_user_action") {
      const activation = rememberActivation(await activateVersionImpl({ paths, versionDir: runtime.versionDir }));
      if (!activation.ok) {
        await rollbackInstall();
        throw new Error("CLI_VERIFY_FAILED: installed version could not be activated");
      }
      writeWrapperImpl({ paths, nodePath });
      const environment = await integratePathImpl({ paths });
      const skill = await installSkill();
      const cleanup = await cleanupCli();
      await finalizeInstall();
      if (cleanup.status !== "ready") {
        return createInstallResult({
          status: "needs_user_action",
          phase: "cleanup",
          policy,
          installation: installationReceipt("installed", { version, runtime, offlinePayload }),
          environment,
          browser,
          migration,
          skill,
          cleanup,
          service: { status: "deferred" },
          next_actions: cleanup.next_actions || [],
          retryable: true,
          mode,
        });
      }
      return createInstallResult({
        status: "needs_user_action",
        phase: "browser",
        policy,
        installation: installationReceipt("installed", { version, runtime, offlinePayload }),
        environment,
        browser,
        migration,
        skill,
        cleanup,
        service: { status: "deferred" },
        next_actions: browser.next_actions || [],
        retryable: true,
        mode,
      });
    }
    const onboard = await onboardStatusImpl({ versionDir: runtime.versionDir });
    if (onboard.status !== "ready") {
      const activation = rememberActivation(await activateVersionImpl({ paths, versionDir: runtime.versionDir }));
      if (!activation.ok) {
        await rollbackInstall();
        throw new Error("CLI_VERIFY_FAILED: installed version could not be activated");
      }
      writeWrapperImpl({ paths, nodePath });
      const environment = await integratePathImpl({ paths });
      const skill = await installSkill();
      const cleanup = await cleanupCli();
      await finalizeInstall();
      if (cleanup.status !== "ready") {
        return createInstallResult({
          status: "needs_user_action",
          phase: "cleanup",
          policy,
          installation: installationReceipt("installed", { version, runtime, offlinePayload }),
          environment,
          browser,
          migration,
          skill,
          cleanup,
          service: { status: "deferred" },
          next_actions: cleanup.next_actions || [],
          retryable: true,
          mode,
        });
      }
      return createInstallResult({
        status: "needs_user_action",
        phase: onboard.phase || "configuration",
        policy,
        installation: installationReceipt("installed", { version, runtime, offlinePayload }),
        environment,
        browser,
        migration,
        skill,
        cleanup,
        service: { status: "deferred" },
        checks: onboard.checks || [],
        next_actions: reconcilePolicyActions(onboard.next_actions || [], policy),
        retryable: true,
        mode,
      });
    }

    migrationCheck = await runMigration(false);
    if (!migrationCheck.ok) return migrationCheck.result;
    migration = migrationCheck.migration;

    report({ stage: "activate", version });
    writeWrapperImpl({ paths, nodePath });
    const activation = rememberActivation(await activateVersionImpl({
      paths,
      versionDir: runtime.versionDir,
      verifyService: async () => {
        service = await installServiceImpl({ paths });
        if (service?.ok && !persistentServiceReady(service)) {
          const code = service.healthy === false ? "SERVICE_HEALTH_FAILED" : "SERVICE_REGISTRATION_FAILED";
          service = {
            ...service,
            ok: false,
            code,
            error: service.error || "WebUI service did not reach registered, enabled, active, and healthy state",
          };
        }
        if (persistentServiceReady(service)) serviceStarted = true;
        return persistentServiceReady(service);
      },
    }));
    if (!activation.ok) {
      const rollback = await rollbackInstall({ restartService: Boolean(activation.activeVersion) });
      const rollbackService = rollback.service;
      if (service?.code === "SERVICE_MANAGER_REQUIRED") {
        return createInstallResult({
          status: "needs_user_action",
          phase: "service",
          policy,
          installation: installationReceipt("not_activated", { version, runtime, offlinePayload }),
          browser,
          migration,
          service,
          rollback_service: rollbackService,
          next_actions: service.next_actions || [],
          retryable: true,
          mode,
        });
      }
      return createInstallResult({
        status: "failed",
        phase: "service",
        policy,
        installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }),
        browser,
        migration,
        service,
        rollback_service: rollbackService,
        error: {
          code: service?.code || "SERVICE_HEALTH_FAILED",
          message: service?.error || activation.error?.message || "WebUI service did not become healthy; the previous version was restored",
        },
        next_actions: [{ action: "inspect_log", path: service?.log_path }],
        retryable: true,
        mode,
      });
    }
    const environment = await integratePathImpl({ paths });
    const skill = await installSkill();
    report({ stage: "verify", version });
    let completion;
    try {
      completion = await completionStatusImpl({ paths, versionDir: runtime.versionDir, service, environment, skill, migration });
      if (!completion || !new Set(["ready", "needs_action", "unknown"]).has(completion.overall)) {
        throw new TypeError("completion checker returned an invalid result");
      }
    } catch (error) {
      const rollback = await rollbackInstall({ restartService: serviceStarted });
      return createInstallResult({
        status: "failed",
        phase: "verification",
        policy,
        installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }),
        environment,
        browser,
        migration,
        skill,
        service,
        rollback_service: rollback.service,
        rollback: { ok: rollback.ok, errors: rollback.errors },
        error: { code: "COMPLETION_VERIFY_FAILED", message: sanitizeError(error) },
        next_actions: [{ action: "retry", command: "zy-mail doctor --online" }],
        retryable: true,
        mode,
      });
    }
    const cleanup = await cleanupCli();
    if (cleanup.status !== "ready") {
      await finalizeInstall();
      return createInstallResult({
        status: "needs_user_action",
        phase: "cleanup",
        policy,
        installation: installationReceipt("installed", { version, runtime, offlinePayload }),
        environment,
        browser,
        migration,
        skill,
        service,
        completion,
        cleanup,
        next_actions: cleanup.next_actions || [],
        retryable: true,
        mode,
      });
    }
    if (completion.overall !== "ready") {
      await finalizeInstall();
      const result = createInstallResult({
        status: "needs_user_action",
        phase: completion.phase || (completion.overall === "unknown" ? "verification" : "enhancements"),
        policy,
        installation: installationReceipt("installed", { version, runtime, offlinePayload }),
        environment,
        browser,
        migration,
        skill,
        service,
        completion,
        cleanup,
        next_actions: reconcilePolicyActions(completion.next_actions || [], policy),
        retryable: true,
        mode,
      });
      if (isNonBlockingAutomationHandoff(completion)) result.exit_code = 0;
      return result;
    }
    await finalizeInstall();
    return createInstallResult({
      status: "ready",
      phase: "verification",
      policy,
      installation: installationReceipt("installed", { version, runtime, offlinePayload }),
      environment,
      browser,
      migration,
      skill,
      service,
      completion,
      cleanup,
      next_actions: [],
      retryable: false,
      mode,
    });
  } catch (error) {
    const rollback = await rollbackInstall({ restartService: serviceStarted });
    return createInstallResult({
      status: "failed",
      phase: "install",
      policy,
      ...(runtime ? { installation: installationReceipt(rollback.ok ? "rolled_back" : "rollback_incomplete", { version, runtime, offlinePayload }) } : {}),
      rollback_service: rollback.service,
      rollback: { ok: rollback.ok, errors: rollback.errors },
      error: { code: errorCode(error), message: sanitizeError(error) },
      next_actions: [],
      retryable: true,
      mode,
    });
  }
}
