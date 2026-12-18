#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { resolveCurrentPlatformPaths } from "../src/platform/paths.js";
import { openUrl } from "../src/platform/open-url.js";
import {
  createTerminalInstallProgress,
  createTerminalStyle,
  formatOnlineInstallSummary,
  isOnlineDailyHandoff,
  supportsTerminalColor,
} from "../src/install/progress.js";
import { childEnvWithNodePath, safeSpawnSync } from "../src/install/process.js";
import { NODE_WARNING_FLAG } from "../src/install/wrapper.js";
import { clearAutomationReminder, recordAutomationReminder } from "../src/services/automation-reminder.js";
import { bootstrapOnline } from "../src/update/bootstrap.js";
import { getManagedUpdatePolicySha256, getUpdateConfigProvenance, parseBundledUpdateProfile, readManagedUpdateConfig } from "../src/update/config.js";
import { readVersionedReleaseRuntime } from "../src/update/install-source.js";
import { inspectRetainedUpdateSwitch, readRetainedUpdate, reportUpdateFailure, updateResult } from "../src/update/transaction.js";
import { parseStableVersion } from "../src/upgrade/policy.js";

const ONBOARDING_COMMANDS = new Map([
  ["CONFIG_REQUIRED", "onboard"],
  ["STORE_CREDENTIALS", "onboard"],
  ["COMPLETE_2FA", "login"],
]);
const ONBOARDING_STEP_TITLES = new Map([
  ["CONFIG_REQUIRED", "配置姓名、工作邮箱并完成首次登录"],
  ["STORE_CREDENTIALS", "保存邮箱密码并完成首次登录"],
  ["COMPLETE_2FA", "完成邮箱登录与二次验证（2FA）"],
]);

// The distributable module is compiled with exactly one public release profile.
const EMBEDDED_UPDATE = null;

function checkToolchain(config) {
  if (!statSync(config.npmPath).isFile()) throw new Error("Invalid managed Node/npm toolchain");
  const node = realpathSync(config.nodePath);
  if (getUpdateConfigProvenance(config) === "device-policy") {
    const env = childEnvWithNodePath({ nodePath: config.nodePath, env: process.env });
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const npm = safeSpawnSync(config.npmPath, ["--version"], {
      nodePath: config.nodePath, env, timeout: 5_000, encoding: "utf8", maxBuffer: 4096, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (npm.status !== 0 || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(npm.stdout?.trim())) {
      throw new Error("The managed npm toolchain did not pass the version probe");
    }
  }
  if (node !== realpathSync(process.execPath)) {
    // A device policy can select its own installer toolchain. Probe it before
    // fetching packages; the installer still runs with the policy-selected Node.
    const result = spawnSync(node, ["--no-warnings", "--input-type=commonjs", "-e",
      "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE TABLE probe (ready INTEGER)')"], {
      timeout: 5_000, stdio: "ignore", windowsHide: true,
    });
    if (result.status !== 0) throw new Error("The managed Node.js toolchain did not pass the SQLite probe");
    return;
  }
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE toolchain_probe (ready INTEGER); INSERT INTO toolchain_probe VALUES (1)");
    if (db.prepare("SELECT ready FROM toolchain_probe").get().ready !== 1) throw new Error("SQLite probe did not succeed");
  } finally {
    db.close();
  }
}

export function runOnboarding(result, paths, config, attempted, { readRuntime = readVersionedReleaseRuntime, spawn = spawnSync } = {}) {
  const { target_version: version, build_id: buildId, application_sha256: packageSha, next_actions: actions } = result.data;
  if (!Array.isArray(actions) || !actions.length || actions.some(({ code, interactive }) =>
    interactive !== true || !ONBOARDING_COMMANDS.has(code))) return false;
  const action = actions[0];
  if (attempted.has(action.code)) return false;

  try {
    parseStableVersion(version);
    // Legacy adoption can leave the new runtime staged while the old CLI remains active.
    const runtime = readRuntime(join(paths.versionsDir, version, "node_modules", "zymail"));
    if (runtime?.identity.build_id !== buildId || runtime?.package_sha256 !== `sha256:${packageSha}`) return false;
    const command = ONBOARDING_COMMANDS.get(action.code);
    attempted.add(action.code);
    // The account wizard already offers login. Leave any remaining action for the user.
    if (command === "onboard") {
      for (const code of ONBOARDING_COMMANDS.keys()) attempted.add(code);
    }

    const s = createTerminalStyle(process.stderr);
    const title = ONBOARDING_STEP_TITLES.get(action.code) || "完成账号配置与邮箱登录";
    process.stderr.write(`\n  ${s.cyan("▸")} ${s.bold(`开始交互配置：${title}`)}\n`);

    const env = { ...process.env, ZYMAIL_HOME: paths.zymailHome, ZYMAIL_INSTALLER_DRIVEN: "1" };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const commandArgs = action.command === "zy-mail login --browser-only" ? [command, "--browser-only"] : [command];
    const child = spawn(config?.nodePath ?? process.execPath, [NODE_WARNING_FLAG, runtime.entry, ...commandArgs], {
      cwd: runtime.versionDir, env, stdio: "inherit",
    });
    // The wizard can finish identity/login before the candidate database
    // exists. Re-read the authoritative installer status after a completed
    // child, even if that child's standalone doctor is still incomplete.
    return !child.error && child.signal === null && child.status !== null;
  } catch {
    return false;
  }
}

async function run(interactive) {
  const home = homedir();
  let caDirectory;
  let standalone = false;
  try {
    const paths = resolveCurrentPlatformPaths();
    const requestedConfig = EMBEDDED_UPDATE ? parseBundledUpdateProfile(EMBEDDED_UPDATE.profile) : null;
    let fallback;
    const readConfig = () => readManagedUpdateConfig({
      installPaths: paths,
      readFallback: EMBEDDED_UPDATE ? () => {
        standalone = true;
        if (fallback) return fallback;
        const nodePath = process.execPath;
        const npmPath = join(dirname(nodePath), process.platform === "win32" ? "npm.cmd" : "npm");
        let caFile = null;
        if (EMBEDDED_UPDATE.ca) {
          caDirectory = mkdtempSync(join(tmpdir(), "zymail-installer-ca-"));
          caFile = join(caDirectory, "registry-ca.pem");
          writeFileSync(caFile, EMBEDDED_UPDATE.ca, { flag: "wx", mode: 0o600 });
        }
        fallback = { enabled: true, ...requestedConfig, nodePath, npmPath, caFile };
        return fallback;
      } : undefined,
    });
    const marker = process.env.ZYMAIL_ONLINE_POLICY_SHA256;
    const reloadConfig = ({ retireDisabled = false } = {}) => {
      const effective = readConfig();
      if (retireDisabled && effective?.enabled === false && getUpdateConfigProvenance(effective) === "device-policy") return effective;
      if (marker !== undefined && marker !== (getManagedUpdatePolicySha256(effective) ?? "missing")) {
        throw Object.assign(new Error("The managed policy changed after the outer launcher's check"), { code: "UPDATE_POLICY_CHANGED" });
      }
      if (marker && marker !== "missing" && effective.enabled &&
        realpathSync(process.execPath) !== realpathSync(effective.nodePath)) {
        throw Object.assign(new Error("The outer launcher selected a different Node runtime"), { code: "UPDATE_TOOLCHAIN_INVALID" });
      }
      return effective;
    };
    let localOnly = process.env.ZYMAIL_ONLINE_LOCAL_ONLY === "1";
    const retained = readRetainedUpdate(paths);
    const recovery = retained && inspectRetainedUpdateSwitch(paths, retained);
    let config = null;
    if (!localOnly) {
      try { config = reloadConfig(); }
      catch (error) {
        if (!recovery) throw error;
        localOnly = true;
      }
    }
    if (config?.enabled) {
      try { checkToolchain(config); }
      catch {
        if (!recovery) return updateResult("failed", "UPDATE_TOOLCHAIN_INVALID", "Node.js、npm 或 SQLite 工具链未通过检查。");
        localOnly = true;
        config = null;
      }
    }
    const attempted = new Set();
    const request = { paths: { ...paths, home }, config, standalone, reloadConfig, requestedConfig, localOnly,
      managedPolicy: getUpdateConfigProvenance(config) === "device-policy" };
    const attempt = async () => {
      const progress = interactive ? createTerminalInstallProgress(process.stderr) : null;
      let attemptResult;
      try {
        attemptResult = await bootstrapOnline({ ...request, onProgress: progress?.report });
        return attemptResult;
      } finally {
        progress?.close({ status: attemptResult?.status ?? "failed" });
      }
    };
    let result = await attempt();
    while (interactive && process.stdin.isTTY && process.stdout.isTTY && result.status === "needs_user_action"
      && runOnboarding(result, paths, config, attempted)) {
      result = await attempt();
    }
    if (interactive && result.status === "needs_user_action" && result.data?.setup_url) {
      try { openUrl(result.data.setup_url); } catch { }
    }
    if (interactive && (isOnlineDailyHandoff(result) || (result.status === "ready" && !result.data?.migration_handoff?.prompt))) {
      const webuiUrl = result.data?.webui_url || "http://127.0.0.1:12345";
      try { openUrl(webuiUrl); } catch { }
    }
    return result;
  } catch (error) {
    return reportUpdateFailure(error);
  } finally {
    if (caDirectory) rmSync(caDirectory, { recursive: true, force: true });
  }
}

function printHuman(result) {
  const output = result.status === "ready" ? process.stdout : process.stderr;
  if (result.status === "ready") clearAutomationReminder();
  const automationPromptSuppressed = isOnlineDailyHandoff(result) && recordAutomationReminder().suppressed;
  output.write(formatOnlineInstallSummary(result, {
    platform: process.platform,
    color: supportsTerminalColor(output),
    automationPromptSuppressed,
  }));
}

function isMain() {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write("Usage: node bootstrap-online.mjs [--json | --interactive]\n");
  } else {
    const interactive = args.length === 1 && args[0] === "--interactive";
    const full = args.length === 0 || interactive || (args.length === 1 && args[0] === "--json")
      ? await run(interactive) : updateResult("failed", "INPUT_INVALID", "在线引导仅支持 --json 或 --interactive。");
    const { exitCode, ...result } = full;
    if (interactive) printHuman(result);
    else process.stdout.write(`${JSON.stringify({ schema_version: 1, ...result, exit_code: exitCode })}\n`);
    process.exitCode = exitCode;
  }
}
