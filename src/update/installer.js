import { spawn as spawnChild } from "node:child_process";
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { posix, win32 } from "node:path";

import { safeSpawn } from "../install/process.js";
import { parseInstallProgress, reportInstallProgress } from "../install/progress.js";
import { createInstallResult, EXIT_CODES, isStagedMigrationReceipt } from "../install/result.js";
import { parseStableVersion } from "../upgrade/policy.js";
import { resolveSystemPowerShell } from "./config.js";
import { normalizeRegistry, selectDependencyRegistry } from "./dependency-mirrors.js";
import { managedChromiumEnvironment, managedNpmCache } from "./npm-context.js";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const CODE = /^[A-Z][A-Z0-9_]{1,79}$/u;
const PHASE = /^[a-z][a-z0-9_-]{0,79}$/u;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u;
const APP_PACKAGE = /^zymail-(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.tgz$/u;
const COMPLETION = new Set(["ready", "needs_action", "unknown"]);
const PAYLOAD_SOURCES = new Set(["registry", "local_bundle", "existing_runtime"]);
const SESSION_ENV = [
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME", "SHELL",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
  "XDG_CACHE_HOME",
  "USERNAME", "USERDOMAIN", "USERDOMAIN_ROAMINGPROFILE", "LOGONSERVER", "SESSIONNAME",
];
const PROXY_URL_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const NO_PROXY_ENV = ["NO_PROXY", "no_proxy"];

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function invalidInput() {
  return failure("UPDATE_INSTALLER_INPUT_INVALID", "The verified installer paths are invalid or no longer available.");
}

function invalidOutput() {
  return failure("UPDATE_INSTALLER_OUTPUT_INVALID", "The installer did not return a valid matching receipt.");
}

function localPath(value, pathApi) {
  if (typeof value !== "string" || value.length > 4096 || /[\p{Cc}]/u.test(value) ||
      !pathApi.isAbsolute(value) || pathApi.resolve(value) !== value) return false;
  return pathApi !== win32 || (/^[A-Za-z]:\\/u.test(value) &&
    !/[:"<>|?*]/u.test(value.slice(2)) && !value.split("\\").slice(1).some((part) => /[ .]$/u.test(part)));
}

function enclosedPath(root, path, api) {
  const member = api.relative(root, path);
  return member && member !== ".." && !member.startsWith(`..${api.sep}`) && !api.isAbsolute(member) ? member : null;
}

function samePath(left, right, api) {
  return api === win32 ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function validateStage({ prepared, contextPath, api, lstat, realpath }) {
  const { releaseRoot, packagePath } = prepared ?? {};
  if (![releaseRoot, packagePath, contextPath].every((path) => localPath(path, api))) throw invalidInput();
  const stage = api.dirname(contextPath);
  const name = api.basename(packagePath);
  if (stage === api.parse(stage).root || !enclosedPath(stage, releaseRoot, api) || name.length > 64 ||
      !APP_PACKAGE.test(name) || packagePath !== api.join(releaseRoot, "packages", name)) throw invalidInput();
  const entry = api.join(releaseRoot, api === win32 ? "setup.ps1" : "install.sh");

  try {
    const stageStat = lstat(stage);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink() ||
        (api !== win32 && (stageStat.mode & 0o022 || (process.geteuid && stageStat.uid !== process.geteuid())))) throw invalidInput();
    const realStage = realpath(stage);
    if (!localPath(realStage, api)) throw invalidInput();

    for (const file of [contextPath, entry, packagePath]) {
      const relative = enclosedPath(stage, file, api);
      const segments = relative.split(api.sep);
      let member = stage;
      for (const [index, segment] of segments.entries()) {
        member = api.join(member, segment);
        const stat = lstat(member);
        const validType = index === segments.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
        if (!validType || stat.isSymbolicLink()) throw invalidInput();
      }
      if (!samePath(realpath(file), api.join(realStage, relative), api)) throw invalidInput();
    }
  } catch {
    throw invalidInput();
  }
  return { stage, entry, cwd: releaseRoot, packagePath };
}

function resolveToolchain({ config, api, realpath, lstat, access }) {
  try {
    const nodePath = config?.nodePath;
    if (!localPath(nodePath, api) || api.dirname(nodePath).includes(api.delimiter) ||
        !samePath(api.basename(nodePath), api === win32 ? "node.exe" : "node", api)) throw invalidInput();
    const approvedNode = realpath(nodePath);
    if (!localPath(approvedNode, api) || !lstat(approvedNode).isFile()) throw invalidInput();
    access(approvedNode, api === win32 ? constants.F_OK : constants.X_OK);
    return { nodeDir: api.dirname(nodePath), command: api === win32 ? resolveSystemPowerShell(realpath) : "/bin/sh" };
  } catch {
    throw failure("UPDATE_TOOLCHAIN_INVALID", "The approved local installer toolchain could not be resolved.");
  }
}

function childEnvironment({ paths, stage, env, api, nodeDir, command }) {
  const { appRoot, zymailHome, home, wrapperPath } = paths ?? {};
  if (![appRoot, zymailHome, home, wrapperPath].every((path) => localPath(path, api))) throw invalidInput();
  const windows = api === win32;
  const dataHome = windows ? api.dirname(api.dirname(appRoot)) : api.dirname(appRoot);
  const expectedRoot = windows ? api.join(dataHome, "ZyMail", "app") : api.join(dataHome, "zy-mail");
  const roamingHome = api.dirname(api.dirname(wrapperPath));
  if (!samePath(appRoot, expectedRoot, api) ||
      (windows && !samePath(wrapperPath, api.join(roamingHome, "npm", "zy-mail.cmd"), api))) throw invalidInput();
  // Preserve native user-session addressing without inheriting arbitrary child
  // tool configuration, proxies, search paths, or executable loader settings.
  const session = Object.fromEntries(SESSION_ENV.filter((key) => typeof env[key] === "string" && env[key].length <= 4096 &&
    !env[key].includes("\0")).map((key) => [key, env[key]]));
  const common = { ...session, HOME: home, ZYMAIL_HOME: zymailHome, NO_COLOR: "1" };
  if (!windows) return { ...common, XDG_DATA_HOME: dataHome, TMPDIR: stage,
    PATH: [nodeDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(posix.delimiter) };

  const systemRoot = win32.resolve(command, "../../../..");
  const system32 = win32.join(systemRoot, "System32");
  const powershellDirectory = win32.dirname(command);
  return { ...common, USERPROFILE: home, APPDATA: roamingHome, LOCALAPPDATA: dataHome, TEMP: stage, TMP: stage,
    NODE_USE_SYSTEM_CA: "1",
    SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: systemRoot.slice(0, 2),
    ComSpec: win32.join(system32, "cmd.exe"), PATHEXT: ".EXE;.COM;.CMD;.BAT",
    PSModulePath: win32.join(powershellDirectory, "Modules"),
    Path: [nodeDir, system32, systemRoot, powershellDirectory].join(win32.delimiter) };
}

function standaloneProxyEnvironment(env) {
  if (!env || typeof env !== "object") return {};
  const forwarded = {};
  for (const key of PROXY_URL_ENV) {
    const value = env[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 2048 || /[\p{Cc}\s]/u.test(value)) continue;
    let parsed;
    try { parsed = new URL(value); } catch { continue; }
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) continue;
    forwarded[key] = value;
  }
  if (Object.keys(forwarded).length === 0) return forwarded;
  for (const key of NO_PROXY_ENV) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\p{Cc}]/u.test(value)) {
      forwarded[key] = value;
    }
  }
  forwarded.NODE_USE_ENV_PROXY = "1";
  return forwarded;
}

function matches(value, expression) {
  return typeof value === "string" && expression.test(value);
}

function stableVersion(value) {
  if (typeof value !== "string" || value.length > 50) return false;
  try { parseStableVersion(value); return true; } catch { return false; }
}

function validPendingMigrationHandoff(receipt, api) {
  const handoff = receipt.migration?.migration_handoff;
  return matches(receipt.migration?.job_id, JOB_ID) && handoff?.status === "pending"
    && stableVersion(handoff.source_version) && stableVersion(handoff.target_version)
    && localPath(handoff.backup_path, api) && localPath(handoff.handoff_path, api)
    && typeof handoff.prompt === "string" && handoff.prompt.trim().length > 0
    && handoff.prompt.length <= 4096 && !/\p{Cc}/u.test(handoff.prompt);
}

function publicNonReadyReceipt(receipt) {
  const { schema_version, status, phase, exit_code, error, migration, installation, completion, policy, service, rollback } = receipt;
  const nextActions = Array.isArray(receipt.next_actions) ? receipt.next_actions.slice(0, 128) : [];
  const canInstallPolicy = phase === "policy" && installation?.status === "installed" && policy?.status === "unavailable";
  const deployed = installation?.status === "installed" && service?.registered === true &&
    service.enabled === true && service.active === true && service.healthy === true;
  const restored = migration?.phase === "restored" && migration.rollback_allowed === true && rollback?.ok === true;
  return {
    schema_version, status, phase, exit_code,
    ...(matches(error?.code, CODE) ? { error: { code: error.code } } : {}),
    ...(matches(migration?.job_id, JOB_ID) ? { migration: { job_id: migration.job_id, ...(restored && { phase: "restored", rollback_allowed: true }) } } : {}),
    ...(deployed || PAYLOAD_SOURCES.has(installation?.payload?.source) ? {
      installation: {
        ...(deployed && { status: "installed" }),
        ...(PAYLOAD_SOURCES.has(installation?.payload?.source) && { payload: { source: installation.payload.source } }),
      },
    } : {}),
    ...(deployed && { service: { registered: true, enabled: true, active: true, healthy: true,
      ...(matches(service.health_url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/api\/health\/?)?$/u) && { health_url: service.health_url }),
    } }),
    ...(restored && { rollback: { ok: true } }),
    ...(COMPLETION.has(completion?.overall) ? { completion: { overall: completion.overall } } : {}),
    next_actions: nextActions.filter((action) => matches(action?.code, CODE)).map((action) => ({
      code: action.code, ...(typeof action.interactive === "boolean" ? { interactive: action.interactive } : {}),
      ...(action.code === "COMPLETE_2FA" && action.command === "zy-mail login --browser-only" && { command: action.command }),
      ...(canInstallPolicy && action.code === "INSTALL_PRIVATE_POLICY_PACKAGE" && { command: "zy-mail policy install <zip>" }),
    })),
  };
}

function parseReceipt(bytes, exitCode, api) {
  let receipt;
  try {
    receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidOutput();
  }
  if (receipt?.schema_version !== 1 || !matches(receipt.phase, PHASE) || receipt.exit_code !== exitCode) throw invalidOutput();
  if (receipt.phase === "migration_handoff" && receipt.status !== "failed") {
    if (!isStagedMigrationReceipt(receipt, exitCode) || !validPendingMigrationHandoff(receipt, api) ||
        receipt.installation.version !== receipt.migration.migration_handoff.target_version) {
      throw invalidOutput();
    }
    return receipt; // The independent verifier needs the staged runtime and snapshot evidence.
  }
  if (receipt.status === "ready") {
    if (exitCode !== EXIT_CODES.ready || receipt.completion?.overall !== "ready" ||
        receipt.installation?.status !== "installed" || !stableVersion(receipt.installation.version)) {
      throw invalidOutput();
    }
    return receipt;
  }
  if (receipt.status === "failed") {
    if (!matches(receipt.error?.code, CODE) || createInstallResult({ status: "failed", phase: receipt.phase }).exit_code !== exitCode) {
      throw invalidOutput();
    }
  } else if (receipt.status === "needs_user_action") {
    const actions = receipt.next_actions;
    const automationOnly = exitCode === EXIT_CODES.ready && receipt.completion?.overall === "needs_action" &&
      Array.isArray(actions) && actions.length > 0 && actions.every((action) => action?.code === "HANDOFF_AUTOMATION_TO_AGENT");
    if (exitCode !== EXIT_CODES.needs_user_action && !automationOnly) throw invalidOutput();
  } else {
    throw invalidOutput();
  }
  return publicNonReadyReceipt(receipt);
}

function captureReceipt(child, onProgress, api) {
  return new Promise((resolve, reject) => {
    const output = Buffer.alloc(MAX_RECEIPT_BYTES);
    let size = 0;
    let invalid = false;
    child.stdout.on("data", (chunk) => {
      if (invalid) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (size + bytes.length > output.length) {
        invalid = true;
        return;
      }
      bytes.copy(output, size);
      size += bytes.length;
    });
    child.stdout.on("error", () => { invalid = true; });
    child.stderr.on("error", () => {});
    if (onProgress) {
      let tail = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        const lines = (tail + chunk).split("\n");
        tail = lines.pop();
        if (tail.length > 150) tail = "?"; // Discard oversized lines until the next boundary.
        for (const line of lines) {
          const progress = parseInstallProgress(line);
          if (progress) reportInstallProgress(onProgress, progress);
        }
      });
    } else child.stderr.resume();
    child.once("error", () => reject(failure("UPDATE_INSTALLER_START_FAILED", "The verified installer could not be started.")));
    child.once("close", (exitCode, signal) => {
      if (signal || !Number.isInteger(exitCode)) {
        reject(failure("UPDATE_INSTALLER_INTERRUPTED", "The installer exited without a completion receipt."));
        return;
      }
      try {
        if (invalid) throw invalidOutput();
        resolve({ receipt: parseReceipt(output.subarray(0, size), exitCode, api), exitCode });
      } catch (error) { reject(error); }
    });
  });
}

export async function runVerifiedInstaller({ prepared, config, paths, contextPath, onProgress, standalone = false,
  standaloneAuthorization = false, localRecovery = false, platform = process.platform,
  env = process.env, spawn = spawnChild, lstat = lstatSync, realpath = realpathSync.native, access = accessSync,
  selectRegistry = selectDependencyRegistry } = {}) {
  if (!["linux", "darwin", "win32"].includes(platform)) throw invalidInput();
  const api = platform === "win32" ? win32 : posix;
  const { stage, entry, cwd, packagePath } = validateStage({ prepared, contextPath, api, lstat, realpath });
  const { nodeDir, command } = resolveToolchain({ config, api, realpath, lstat, access });
  const childEnv = childEnvironment({ paths, stage, env, api, nodeDir, command });
  childEnv.ZYMAIL_ONLINE_INSTALL = "1";
  if (standaloneAuthorization) childEnv.ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT = contextPath;
  if (onProgress) childEnv.ZYMAIL_INSTALL_PROGRESS = "1";
  const args = platform === "win32"
    ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", entry,
      "-Agent", "-Json", "-NoOpen", "-Package", packagePath]
    : [entry, "--agent", "--json", "--no-open", "--package", packagePath];
  if (!standalone || standaloneAuthorization) {
    args.push(platform === "win32" ? "-ManagedContext" : "--managed-context", contextPath);
  }

  let npmScope;
  try {
    if (standalone) Object.assign(childEnv, standaloneProxyEnvironment(env));
    if (standalone && !localRecovery) {
      // The signed regular installer also works with releases that predate the
      // standalone launcher. Keep dependency npm separate from registry auth.
      npmScope = mkdtempSync(api.join(stage, "npm-"));
      const userConfig = api.join(npmScope, "user.npmrc");
      const globalConfig = api.join(npmScope, "global.npmrc");
      for (const file of [userConfig, globalConfig]) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      const { PATH: _path, ...browser } = managedChromiumEnvironment({ config, env: {} });
      // Prefer the fastest reachable public mirror; the channel's own registry
      // is the fallback, and an offline payload remains the last resort. Mirror
      // selection is best-effort: a probe failure must not fail the install.
      const channelRegistry = normalizeRegistry(config.dependencyRegistryUrl);
      let selection;
      try { selection = await selectRegistry({ config, env }); }
      catch { selection = { registry: channelRegistry, source: "channel_registry", latency_ms: null }; }
      const usesChannelRegistry = selection.registry !== null && selection.registry === channelRegistry;
      Object.assign(childEnv, browser, {
        npm_config_userconfig: userConfig,
        npm_config_globalconfig: globalConfig,
        npm_config_cache: managedNpmCache({ config, appRoot: paths.appRoot, fallback: api.join(npmScope, "cache") }),
        npm_config_prefer_offline: "true",
        npm_config_strict_ssl: "true",
        // `cafile` replaces npm's trust store, so it only travels with the
        // registry it was issued for.
        ...(usesChannelRegistry && config.caFile ? { npm_config_cafile: config.caFile } : {}),
        ...(selection.registry ? { npm_config_registry: selection.registry } : { npm_config_offline: "true" }),
      });
    }

    let child;
    try {
      // A separate POSIX process group protects activation from terminal interrupts.
      child = safeSpawn(command, args, { platform, spawnImpl: spawn, cwd, env: childEnv, shell: false, detached: platform !== "win32",
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      throw failure("UPDATE_INSTALLER_START_FAILED", "The verified installer could not be started.");
    }
    return await captureReceipt(child, onProgress, api);
  } finally {
    if (npmScope) rmSync(npmScope, { recursive: true, force: true });
  }
}
