#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createTerminalInstallProgress,
  formatInstallBanner,
  INSTALL_PROGRESS_PREFIX,
  styleHumanResultLines,
} from "../src/install/progress.js";
import {
  discoverChromiumPackage,
  installChromiumOfflinePackage,
  normalizeChromiumSource,
} from "../src/install/chromium-offline.js";
import { verifyPackageIntegrity } from "../src/install/integrity.js";
import { verifyReleaseManifest } from "../src/release/manifest.js";
import { resolveBundleBuild } from "../src/install/bundle-build.js";
import { resolveCurrentPlatformPaths } from "../src/platform/paths.js";
import { ensureCliPath } from "../src/install/path-integration.js";
import { finalizeAgentSkill, installAgentSkill, rollbackAgentSkill } from "../src/install/skill.js";
import { runDoctorChecks } from "../src/doctor/index.js";
import { runMigrationPreflight } from "../src/install/migration.js";
import { config, reloadConfig } from "../src/config.js";
import { preferredDshNodePath, safeSpawnSync } from "../src/install/process.js";
import { createInstallResult } from "../src/install/result.js";
import { withInstallLock } from "../src/install/lock.js";
import { isWindowsUncPath } from "../src/install/paths.js";
import { humanResultLines, resumeAfterInteractiveAction, webuiUrlFromResult } from "../src/install/human-flow.js";
import { applyAutomationReminder } from "../src/services/automation-reminder.js";
import { cleanupCliEntrypoints, resolveNpmGlobalPrefix } from "../src/install/cli-cleanup.js";
import { openUrl } from "../src/platform/open-url.js";
import { preparePolicyForInstall } from "../src/policy/provision.js";
import { discoverPrivatePolicyPackage, isPrivatePolicyPackageName } from "../src/policy/discovery.js";
import { initConfigFromTemplate } from "../src/setup/config-writer.js";
import { selectBrowserAuth } from "../src/auth/mode.js";
import { readManagedInstallContext } from "../src/update/install-context.js";
import { legacyPolicyRoots } from "../src/policy/migration.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const standaloneContext = process.env.ZYMAIL_ONLINE_INSTALL === "1"
  ? process.env.ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT : null;
const managedMode = Boolean(standaloneContext) || args.some((value) => value === "--managed-context" || value.startsWith("--managed-context="));
const parseManagedArgs = () => {
  if (!managedMode) return {};
  const parsed = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (parsed.has(flag)) return { invalid: true };
    if (["--agent", "--json", "--no-open"].includes(flag)) parsed.set(flag, true);
    else if (["--package", "--managed-context"].includes(flag) && isAbsolute(args[index + 1] || "")) {
      parsed.set(flag, args[++index]);
    } else return { invalid: true };
  }
  if (standaloneContext && !parsed.has("--managed-context") && isAbsolute(standaloneContext)) parsed.set("--managed-context", standaloneContext);
  if (!parsed.has("--package") || !parsed.has("--managed-context")) return { invalid: true };
  return { path: parsed.get("--managed-context"), packagePath: parsed.get("--package") };
};
const managedArgument = parseManagedArgs();
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : "";
};
// Both `--chromium=offline` and `--chromium offline` are accepted; the first
// is what a double-click shortcut or a CI command line tends to produce.
const optionValue = (flag) => {
  const inline = args.find((item) => item.startsWith(`${flag}=`));
  return inline ? inline.slice(flag.length + 1) : valueAfter(flag);
};
const mode = (!managedMode && valueAfter("--mode")) || (args.includes("--agent") ? "agent" : "human");
const force = args.includes("--force");
const replacePolicy = args.includes("--replace-policy");
// One entry: the CLI. `--profile` is parsed only so an old command line fails
// loudly instead of silently installing a profile this product no longer has.
const entryProfile = (!managedMode && valueAfter("--profile")) || "cli";
if (entryProfile !== "cli") {
  process.stderr.write(`安装器只支持默认安装方式，收到不支持的参数：--profile ${entryProfile}\n`);
  process.exit(2);
}
const replaceProfile = args.includes("--replace-profile");
const skillSourceDir = resolve(ROOT, "skill");
const packageArgument = managedMode ? managedArgument.packagePath : valueAfter("--package");
const packagePath = packageArgument ? resolve(packageArgument) : "";
const policyPackageArgument = managedMode ? "" : valueAfter("--policy-package");
const policyPackagePath = policyPackageArgument ? resolve(policyPackageArgument) : "";
const version = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
const expectedOfflineName = `zymail-${version}-offline.tgz`;
const offlinePackageArgument = managedMode ? "" : optionValue("--offline-package");
const offlineCandidates = managedArgument.invalid ? [] : [
  offlinePackageArgument ? resolve(offlinePackageArgument) : "",
  packagePath ? join(dirname(packagePath), expectedOfflineName) : "",
  resolve(ROOT, "packages", expectedOfflineName),
  resolve(ROOT, "dist", expectedOfflineName),
  resolve(ROOT, "dist", "offline", expectedOfflineName),
].filter(Boolean);
const offlinePackagePath = offlineCandidates.find((candidate) => candidate !== packagePath && existsSync(candidate) && statSync(candidate).isFile()) || "";
// Chromium is the one component that normally needs the network. `auto` tries
// online download first and falls back to a verified optional offline bundle on
// failure; `download` / `offline` are the two explicit choices.
const chromiumInput = managedMode ? "auto" : optionValue("--chromium") || process.env.ZYMAIL_CHROMIUM_SOURCE || "auto";
const chromiumSource = normalizeChromiumSource(chromiumInput);
if (!chromiumSource) {
  process.stderr.write(`--chromium 参数只支持 auto、download 或 offline，收到：${chromiumInput}\n`);
  process.exit(2);
}
const chromiumDiscovery = managedArgument.invalid ? {} : discoverChromiumPackage({
  root: ROOT,
  version,
  explicitPath: managedMode ? "" : optionValue("--chromium-package"),
  env: managedMode ? {} : process.env,
});
const policyPackageRoots = [
  resolve(ROOT, "packages"),
  packagePath ? dirname(packagePath) : "",
  resolve(ROOT, "dist"),
];
const discoveredPolicyPackage = managedArgument.invalid ? {} : discoverPrivatePolicyPackage({
  packageRoots: policyPackageRoots,
  explicitPath: policyPackagePath,
});
const selectedPolicyPackagePath = discoveredPolicyPackage.status === "found"
  ? discoveredPolicyPackage.packagePath
  : policyPackagePath;
const selectedPolicyRelative = selectedPolicyPackagePath
  ? relative(ROOT, selectedPolicyPackagePath).split(sep).join("/")
  : "";
const allowedReleaseExtras = selectedPolicyRelative
  && !selectedPolicyRelative.startsWith("../")
  && !isAbsolute(selectedPolicyRelative)
  && isPrivatePolicyPackageName(selectedPolicyPackagePath)
  ? [selectedPolicyRelative]
  : [];
const releaseManifestPath = resolve(ROOT, "release-manifest.json");
let releaseManifest = null;
let releaseManifestError = null;
let releaseManifestDetail = "";
if (!managedArgument.invalid && existsSync(releaseManifestPath)) {
  try {
    releaseManifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
    const releaseCheck = verifyReleaseManifest({
      root: ROOT,
      manifest: releaseManifest,
      allowedExtraPaths: allowedReleaseExtras,
    });
    if (!releaseCheck.ok) {
      releaseManifestError = "RELEASE_MANIFEST_MISMATCH";
      // "could not be verified" alone sends the reader to support. The verifier
      // already knows which path is wrong; one path is enough to act on.
      const first = releaseCheck.mismatches?.[0];
      releaseManifestDetail = first
        ? [first.type, first.path || first.field || first.message || ""].filter(Boolean).join(": ")
        : "";
    }
  } catch {
    releaseManifestError = "RELEASE_MANIFEST_INVALID";
  }
}
const skillManifest = releaseManifest && Array.isArray(releaseManifest.files)
  ? { files: releaseManifest.files.filter((entry) => String(entry?.path || "").startsWith("skill/")).map((entry) => ({ ...entry, path: entry.path.slice("skill/".length) })) }
  : null;
// The delivered archive carries `build-info.json` instead of a release
// manifest, so this is the only place its build identity can come from.
const bundleBuild = managedArgument.invalid ? {} : resolveBundleBuild({ root: ROOT, version, manifest: releaseManifest, packagePath });
const paths = resolveCurrentPlatformPaths();
const npmGlobalPrefix = managedMode ? "" : resolveNpmGlobalPrefix({ platform: process.platform });

const runtimePackageRoot = (versionDir) => resolve(versionDir || paths.currentLink, "node_modules", "zymail");

const installOptions = {
  mode,
  force,
  packagePath,
  offlinePackagePath,
  onlineInstall: process.env.ZYMAIL_ONLINE_INSTALL === "1",
  ...(managedMode && {
    prepareBrowserAuthImpl: () => {
      if (!existsSync(paths.config)) {
        initConfigFromTemplate({ name: "", email: "", templatePath: join(ROOT, "config", "user.example.toml") });
      }
      selectBrowserAuth(paths.data);
    },
  }),
  preparePolicyImpl: () => preparePolicyForInstall({
    packagePath: policyPackagePath,
    packageRoots: policyPackageRoots,
    embeddedPolicyRoot: existsSync(join(ROOT, "policies")) ? join(ROOT, "policies") : "",
    releaseRoot: ROOT,
    verifiedReleaseManifest: releaseManifestError ? null : releaseManifest,
    legacyRoots: legacyPolicyRoots({ paths, npmGlobalPrefix, platform: process.platform }),
    policyRoot: join(paths.zymailHome, "policies"),
    policyPath: join(paths.zymailHome, "policies", "recipient-policy.json"),
    profilePath: join(paths.zymailHome, "policies", "product-profile.json"),
    appVersion: version,
    // Replacement also requires a separately supplied policy ZIP.
    replaceExistingPolicy: replacePolicy,
  }),
  version,
  paths,
  releaseManifest,
  releaseRoot: ROOT,
  allowedReleaseExtras,
  build: bundleBuild.build,
  cleanupCliImpl: () => cleanupCliEntrypoints({
    platform: process.platform,
    pathValue: process.env.PATH,
    npmPrefix: npmGlobalPrefix,
    trustedDirs: [dirname(paths.wrapperPath)],
    keepPaths: [paths.wrapperPath],
  }),
  integratePathImpl: () => ensureCliPath({ home: homedir(), platform: process.platform, paths }),
  installSkillImpl: ({ upgrade = null } = {}) => installAgentSkill({
    sourceDir: skillSourceDir,
    home: homedir(),
    zyMailRoot: runtimePackageRoot(),
    nodePath: preferredDshNodePath(),
    platform: process.platform,
    manifest: skillManifest,
    validate: true,
    profile: entryProfile,
    replaceProfile,
    registerCanonicalWhenEmpty: !upgrade,
    upgrade,
  }),
  rollbackSkillImpl: ({ skill }) => rollbackAgentSkill({ skill }),
  finalizeSkillImpl: ({ skill }) => finalizeAgentSkill({ skill }),
  onboardStatusImpl: async ({ versionDir, pendingDatabaseCutover }) => {
    const packageRoot = runtimePackageRoot(versionDir);
    const entry = pathToFileURL(join(packageRoot, "src", "onboard", "index.js")).href;
    const { getOnboardStatus } = await import(entry);
    return getOnboardStatus(runDoctorChecks({ packageRoot, pendingDatabaseCutover }));
  },
  completionStatusImpl: async ({ versionDir, migration } = {}) => {
    const packageRoot = runtimePackageRoot(versionDir);
    // Check online readiness with the activated package and its dependencies.
    const entry = pathToFileURL(join(packageRoot, "src", "doctor", "completion.js")).href;
    const { runCompletionChecks } = await import(entry);
    return runCompletionChecks({
      localReport: runDoctorChecks({ packageRoot }),
      migrationState: migration?.state,
      configImpl: config,
    });
  },
  migrationPreflightImpl: ({ versionDir, nodePath, dryRun } = {}) => runMigrationPreflight({
    dbPath: paths.db,
    backupRoot: resolve(paths.data, "migration-backups"),
    versionDir,
    nodePath,
    zymailHome: paths.zymailHome,
    dryRun,
  }),
  chromiumSource,
  chromiumPackage: chromiumDiscovery.status === "found" ? chromiumDiscovery.path : "",
  chromiumPackageName: chromiumDiscovery.expected,
  installChromiumOfflineImpl: (options) => installChromiumOfflinePackage({ ...options, version }),
};

function openWebui(result) {
  const url = webuiUrlFromResult(result);
  if (!url) return;
  try {
    openUrl(url);
  } catch {
    // A browser is a convenience; service readiness remains the source of truth.
  }
}

async function runInstaller() {
  if (chromiumDiscovery.status === "explicit_missing") {
    return {
      schema_version: 1,
      status: "failed",
      phase: "preflight",
      error: {
        code: "CHROMIUM_OFFLINE_MISSING",
        message: `指定的 Chromium 可选离线包不存在：${chromiumDiscovery.requested}`,
      },
      next_actions: [],
      retryable: true,
      exit_code: 21,
    };
  }
  if (releaseManifestError) {
    return {
      schema_version: 1,
      status: "failed",
      phase: "install",
      error: {
        code: releaseManifestError,
        message: releaseManifestDetail && !managedMode
          ? `The release bundle manifest could not be verified (${releaseManifestDetail})`
          : "The release bundle manifest could not be verified",
      },
      next_actions: [],
      retryable: false,
      exit_code: 21,
    };
  }
  if (bundleBuild.code) {
    return {
      schema_version: 1,
      status: "failed",
      phase: "install",
      error: { code: bundleBuild.code, message: "The bundle build identity does not match this release" },
      next_actions: [],
      retryable: false,
      exit_code: 21,
    };
  }
  if (process.platform === "win32" && [ROOT, packageArgument, packagePath, policyPackageArgument, policyPackagePath,
    managedArgument.path].some(isWindowsUncPath)) {
    return {
      schema_version: 1,
      status: "failed",
      phase: "preflight",
      error: {
        code: "WINDOWS_UNC_PATH_UNSUPPORTED",
        message: "Windows 安装不支持 UNC、网络驱动器或 Parallels 共享路径；请将整个发行包复制到本机磁盘后重新运行 .\\setup.ps1。",
      },
      next_actions: [],
      retryable: true,
      exit_code: 20,
    };
  }
  const validPackage = packageArgument && existsSync(packagePath) && statSync(packagePath).isFile() && packagePath.endsWith(".tgz");
  const integrity = validPackage ? verifyPackageIntegrity({ packagePath }) : { ok: false };
  if (!validPackage || !integrity.ok) {
    return {
      schema_version: 1,
      status: "failed",
      phase: "install",
      error: { code: "PACKAGE_INTEGRITY_FAILED", message: integrity.error || "A valid --package path is required" },
      next_actions: [],
      retryable: true,
      exit_code: 21,
    };
  }

  const { withStandardInstallation } = await import("../src/install/shared-installation.js");
  return withStandardInstallation({ paths }, () =>
    withInstallLock(runVerifiedInstaller, { lockPath: paths.installLockPath, label: "installer" }));
}

async function runVerifiedInstaller() {
  const interactiveHuman = mode === "human" && !args.includes("--json");
  // Argument preflight must stay independent of the full install engine. That
  // engine reaches the upgrade verifier and, through it, knowledge schemas that
  // are intentionally absent beside a standalone installer until installation.
  // Loading it only after preflight keeps unsupported input a fast, deterministic
  // failure instead of an unrelated missing-schema error.
  const { runInstall } = await import("../src/install/engine.js");
  const invokeInstall = async (interactiveResume = false) => {
    const progress = interactiveHuman ? createTerminalInstallProgress(process.stderr) : null;
    const onProgress = mode === "agent" && process.env.ZYMAIL_INSTALL_PROGRESS === "1"
      ? (event) => process.stderr.write(`${INSTALL_PROGRESS_PREFIX}${JSON.stringify(event)}\n`)
      : progress?.report;
    const options = { ...installOptions, onProgress };
    let attemptStatus;
    const runOnce = async () => {
      if (!managedMode) return await runInstall(options);
      const managedInstall = readManagedInstallContext({
        contextPath: managedArgument.path, packagePath, releaseRoot: ROOT,
        releaseManifest, version, bundleBuild: bundleBuild.build, installPaths: paths, standaloneAuthorization: Boolean(standaloneContext)
      });
      if (interactiveResume) managedInstall.binding = { ...managedInstall.binding, resume: true };
      return await runInstall({ ...options, managedInstall, nodePath: managedInstall.config.nodePath });
    };
    try {
      const outcome = await runOnce();
      attemptStatus = outcome?.status;
      return outcome;
    } finally { progress?.close({ status: attemptStatus ?? "failed" }); }
  };
  if (interactiveHuman) {
    // The same line runs on a first install and on a repeat, and the repeat is
    // not an install: saying so is the difference between "it is doing it again"
    // and "it is checking what is already there".
    console.log(formatInstallBanner({
      title: `Zy-Mail v${version} 安装与更新`,
      subtitle: "正在准备程序、AI 助手技能、浏览器组件与工作台服务",
      stream: process.stdout,
    }));
  }
  let result = await invokeInstall();
  if (interactiveHuman && result.status === "needs_user_action") {
    const resumed = await resumeAfterInteractiveAction({
      result,
      wrapperPath: paths.wrapperPath,
      childOptions: {
        stdio: "inherit",
        // The wizard signs off with "run zy-mail login, then re-run the
        // installer", which is what this process prints two seconds later in a
        // more current form. Two plans for one situation is worse than none:
        // they name different commands, so the reader has to choose.
        env: { ...process.env, ZYMAIL_INSTALLER_DRIVEN: "1" },
      },
      spawnImpl: (command, commandArgs, options) => safeSpawnSync(command, commandArgs, {
        ...options,
        spawnSyncImpl: spawnSync,
      }),
      reloadConfigImpl: reloadConfig,
      runInstallImpl: () => invokeInstall(true),
    });
    if (resumed.rechecked) {
      if (resumed.childResult?.error || resumed.childResult?.signal) {
        console.error("\n交互步骤被中断，已按当前状态重新检查安装；在检查通过前不会把工作台报告为已就绪。\n");
      } else if (resumed.childResult?.status !== 0) {
        // Onboarding exits non-zero when a step is deliberately left for later —
        // the user answered every question and then skipped the login it
        // offered. Reporting that as "未完成或已中断" blames them for a choice
        // the wizard put on the menu, so this states the situation and lets the
        // summary below carry the plan.
        console.log("\n还有未完成的配置步骤，已按当前状态重新检查安装。\n");
      } else {
        console.log("\n交互步骤已完成，正在按当前状态继续安装并验证 WebUI 服务…\n");
      }
      result = resumed.result;
    }
  }
  if (interactiveHuman && result.status === "ready" && !args.includes("--no-open")) openWebui(result);
  return result;
}

let result;
try {
  result = managedArgument.invalid ? createInstallResult({
    status: "failed", phase: "preflight",
    error: { code: "UPDATE_CONTEXT_INVALID", message: "Managed installation requires an absolute context and package path." },
    next_actions: [], retryable: false,
  }) : await runInstaller();
} catch (error) {
  result = createInstallResult({
    status: "failed",
    phase: "install",
    error: {
      code: error?.code?.match?.(/^[A-Z][A-Z0-9_]+$/u)?.[0] ||
        error.message?.match(/^([A-Z][A-Z0-9_]+):/)?.[1] || "RUNTIME_INSTALL_FAILED",
      message: managedMode ? "The managed installer could not verify or run the requested installation."
        : error.message || "installer failed",
    },
    next_actions: [],
    retryable: !managedMode,
  });
}
if (args.includes("--json") || mode === "agent") {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  const humanResult = applyAutomationReminder(result).report;
  const stream = result.status === "ready" || result.status === "needs_user_action" ? process.stdout : process.stderr;
  const lines = styleHumanResultLines(humanResultLines(humanResult, { version }), result.status, stream);
  stream.write(`\n${lines.join("\n")}\n`);
}
process.exitCode = result.exit_code;
