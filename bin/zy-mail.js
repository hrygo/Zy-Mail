#!/usr/bin/env node
/**
 * zy-mail — CWD-independent CLI entry point.
 *
 * Command metadata lives in src/cli/command-catalog.js. Legacy text/--json
 * output remains available; --agent-json is the versioned machine contract.
 */
import { resolve, dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

import { paths, ZYMAIL_HOME_DIR } from "../src/paths.js";
import { classify, nodeVersion } from "../scripts/check-node.js";
import { COMMANDS, COMMAND_CATALOG, commandNames, getCommand } from "../src/cli/command-catalog.js";
import { ArgumentError, parseStrictArgs } from "../src/operations/args.js";
import { isRegisteredDraftAttachmentReference } from "../src/operations/draft-attachment-reference.js";
import { MAIL_QUERY_COMMANDS } from "../src/operations/mail-query-spec.js";
import {
  actualSideEffects,
  createAgentResult,
  errorAgentResult,
  safeErrorMessage,
  writeAgentResult,
} from "../src/cli/agent-result.js";
import { CONTRACT_VERSIONS } from "../src/contracts/index.js";
import { isolationExecArgv } from "../src/cli/exec-argv.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Options whose value is a filesystem path supplied by the caller.
const PATH_VALUE_OPTIONS = new Set([
  "--input", "--attach", "--backup", "--rollback", "--output", "--output-dir", "--card", "--briefing",
  "--handoff", "--state", "--analysis", "--file",
]);

// Agent scripts run with PKG_ROOT as their working directory, so a path the
// caller typed relative to their own shell would resolve against the package
// root. Resolve those values against the caller's working directory first, so
// relative and absolute paths behave identically in both dispatch modes.
function resolveCallerPaths(args, commandName) {
  const resolved = [];
  const acceptsAttachmentReferences = commandName === "draft" && args[0] === "prepare-template";
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    const equals = typeof value === "string" ? value.indexOf("=") : -1;
    const optionName = equals < 0 ? value : value.slice(0, equals);
    const inline = equals >= 0 && PATH_VALUE_OPTIONS.has(optionName);
    if (!PATH_VALUE_OPTIONS.has(optionName) || (!inline && index + 1 >= args.length)) {
      resolved.push(value);
      continue;
    }
    const target = inline ? value.slice(equals + 1) : args[++index];
    if (typeof target !== "string") {
      resolved.push(value, target);
      continue;
    }
    // `--attach` accepts a comma-separated list; every other path option is a
    // single value that may legitimately contain a comma.
    const parts = optionName === "--attach" ? target.split(",") : [target];
    const pathValue = parts.map((item) => {
      const trimmed = item.trim();
      if (acceptsAttachmentReferences && optionName === "--attach"
        && isRegisteredDraftAttachmentReference(trimmed)) return trimmed;
      // A lone `-` is the stdin convention, not a relative filename; turning
      // it into `<cwd>/-` makes the read fail with a path-shaped error.
      return trimmed === "" || trimmed === "-" || isAbsolute(trimmed) ? item : resolve(process.cwd(), trimmed);
    }).join(",");
    if (inline) resolved.push(`${optionName}=${pathValue}`);
    else resolved.push(value, pathValue);
  }
  return resolved;
}

function pipelineInvocationError(name, invocationArgs) {
  const allowed = name === "deploy" ? new Set(["--init"])
    : name === "mechanical" ? new Set(["--init", "--fetch", "--no-fetch"])
      : new Set(["--fetch", "--no-fetch"]);
  const seen = new Set();
  let dateSeen = false;
  for (const arg of invocationArgs) {
    if (allowed.has(arg)) {
      if (seen.has(arg)) return `Duplicate option: ${arg}`;
      seen.add(arg);
    } else if ((name === "daily" || name === "init") && /^\d{4}-\d{2}-\d{2}$/.test(arg) && !dateSeen) {
      dateSeen = true;
    } else {
      return `Invalid argument: ${arg}`;
    }
  }
  if (seen.has("--fetch") && seen.has("--no-fetch")) return "--fetch and --no-fetch cannot be combined";
  return null;
}
const SCRIPTS = resolve(PKG_ROOT, "scripts/pipeline");
const PKG_VERSION = JSON.parse(readFileSync(resolve(PKG_ROOT, "package.json"), "utf8")).version;
const INSTALL_RESUME_COMMAND = process.platform === "win32" ? ".\\setup.ps1 -NoOpen" : "./install.sh --no-open";
const WEBUI_SERVICE_OPERATIONS = Object.freeze(getCommand("webui").subcommands.map(({ name }) => name));
const RETIRED_WEBUI_SERVICE_OPERATIONS = Object.freeze(["start", "stop", "status", "uninstall"]);

function parseWebuiServiceInvocation(invocationArgs) {
  const operationIndex = invocationArgs.findIndex((value) => WEBUI_SERVICE_OPERATIONS.includes(value));
  if (operationIndex < 0) return null;
  const beforeOperation = invocationArgs.slice(0, operationIndex);
  if (beforeOperation.some((value) => !["--json", "--no-open", "--confirm"].includes(value))) return null;
  return {
    operation: invocationArgs[operationIndex],
    operationArgs: [...beforeOperation, ...invocationArgs.slice(operationIndex + 1)],
  };
}

const nodeTier = classify(nodeVersion());
if (nodeTier.tier === "required") {
  console.error("\x1b[31mError: \x1b[1mzy-mail 需要 Node.js >= 22.16.0（当前 "
    + process.versions.node + "）。\x1b[22m " + nodeTier.note + "\x1b[39m");
  console.error("\x1b[33m运行 `node scripts/check-node.js` 获取升级引导。\x1b[39m");
  process.exit(1);
}

const rawArgv = process.argv.slice(2);
const agentJson = rawArgv.includes("--agent-json");
const argv = rawArgv.filter((value) => value !== "--agent-json");
const cmd = argv[0] || "help";
const args = argv.slice(1);

const C = {
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  cyan: (s) => `\x1b[36m${s}\x1b[39m`,
  green: (s) => `\x1b[32m${s}\x1b[39m`,
  yellow: (s) => `\x1b[33m${s}\x1b[39m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`,
  gray: (s) => `\x1b[90m${s}\x1b[39m`,
};

// Colour is a human affordance. An Agent parsing stdout must never receive
// escape sequences, and CLIG says to honour NO_COLOR regardless of TTY.
const colorEnabled = !process.env.NO_COLOR
  && process.env.TERM !== "dumb"
  && process.stdout.isTTY === true;
for (const key of Object.keys(C)) {
  const paint = C[key];
  C[key] = (value) => (colorEnabled ? paint(value) : String(value));
}

const GROUPS = [
  { key: "pipeline", label: "Pipeline", icon: "▶" },
  { key: "session", label: "Session", icon: "⚡" },
  { key: "data", label: "Data", icon: "≡" },
  { key: "install", label: "Install", icon: "⤓" },
];

function handleScriptError(error) {
  console.error("Script error:", error);
  process.exit(1);
}

function commandSupportsDryRun(name) {
  return Boolean(COMMANDS[name]?.options?.some((item) => item.flag === "--dry-run"));
}

function declaredSideEffectClasses(entry, invocationArgs, subcommand) {
  const overrides = entry.subcommandSideEffectClass;
  const override = overrides && Object.hasOwn(overrides, subcommand) ? overrides[subcommand] : undefined;
  const classes = new Set(override ?? entry.sideEffectClass ?? []);
  for (const [flag, added] of Object.entries(entry.flagSideEffectClass ?? {})) {
    if (invocationArgs.some((argument) => argument === flag || argument.startsWith(`${flag}=`))) {
      for (const effectClass of added) classes.add(effectClass);
    }
  }
  return classes;
}

/**
 * Derive the effects of *this* invocation from the command catalog.
 *
 * The catalog is the only place a command's effects are written down. An
 * earlier version kept three hand-maintained sets here, which drifted: `mail
 * context` was reported as a local write because the command had once been in
 * a list, not because reading a mail writes anything.
 *
 * Subcommand overrides win over the command default, flag rules add to the
 * result, and a documented `--dry-run` removes the writes it promises not to
 * perform.
 */
function invocationSideEffects(name, invocationArgs) {
  const entry = COMMANDS[name];
  if (!entry) throw new Error(`side effects are not declared for command: ${name}`);
  const subcommand = invocationArgs.find((argument) => !argument.startsWith("-"));
  const classes = declaredSideEffectClasses(entry, invocationArgs, subcommand);
  if (invocationArgs.includes("--dry-run") && commandSupportsDryRun(name)) {
    // Thread planning writes a durable audit even when it does not change DB rows.
    if (name !== "sync-threads" && name !== "backfill-threads") classes.delete("WRITE_LOCAL");
    classes.delete("WRITE_REMOTE");
  }
  return actualSideEffects([...classes]);
}

function parseJsonDocument(output) {
  const text = String(output || "").trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { }
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "{" && text[index] !== "[") continue;
    try { return JSON.parse(text.slice(index)); } catch { }
  }
  return null;
}

function statusFromChild(status, payload) {
  const value = String(payload?.status || "").toLowerCase();
  if (value === "sent_unverified" || value === "sent-unverified") return "sent_unverified";
  if (value === "needs_user_action" || value === "needs_action" || value === "preview") return "needs_user_action";
  if (value === "blocked") return "blocked";
  if (value === "failed" || value === "error") return "failed";
  // Legacy pipeline scripts report a failure as a bare root-level `error` string, and some of them
  // still exit 0 (e.g. `query show <missing id>`), so the exit code alone turned a failed query
  // into a success envelope the caller had no reason to doubt. See ISS-048 C14.
  if (typeof payload?.error === "string" && payload.error.trim()) return "failed";
  if (status === 0 || value === "ok" || value === "ready" || value === "success") return "ready";
  if (status === 10) return "needs_user_action";
  if (status === 2) return "blocked";
  return "failed";
}

function exitCodeForAgentStatus(status) {
  if (status === "ready" || status === "sent_unverified") return 0;
  if (status === "needs_user_action") return 10;
  if (status === "blocked") return 2;
  return 1;
}

function missingAgentScriptResult(command, effects) {
  const possibleWrite = effects.local_write || effects.remote_write || effects.external_notification || effects.destructive_remote;
  return createAgentResult({
    command,
    status: "failed",
    code: possibleWrite ? "COMMAND_OUTCOME_UNKNOWN" : undefined,
    message: possibleWrite ? "Command outcome is unknown; inspect the same operation's status before retrying"
      : `${command} did not complete`,
    nextAction: possibleWrite ? { code: "CHECK_OPERATION_STATUS", message: "Check the status of the same operation before retrying." } : null,
    sideEffects: effects,
    retryable: !possibleWrite,
  });
}

function runAgentScript(scriptPath, commandName, extraArgs = [], stdin = null) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [...isolationExecArgv(), scriptPath, ...resolveCallerPaths(extraArgs, commandName).filter((value) => value !== "--agent-json")], {
      cwd: PKG_ROOT,
      env: { ...process.env, ZYMAIL_AGENT_JSON: "1", ZYMAIL_COMMAND: commandName },
      stdio: [stdin === null ? "inherit" : "pipe", "pipe", "pipe"],
    });
    if (stdin !== null) {
      // A child that exits before consuming stdin is handled by the result logic below.
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result, exitCode) => {
      if (settled) return;
      settled = true;
      writeAgentResult(result, { exitCode });
      resolveRun(result);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      const result = errorAgentResult({
        command: commandName,
        error,
        sideEffects: invocationSideEffects(commandName, extraArgs),
      });
      finish(result, exitCodeForAgentStatus(result.status));
    });
    child.on("close", (status) => {
      if (settled) return;
      if (stderr) process.stderr.write(stderr);
      const parsed = parseJsonDocument(stdout);
      const payload = parsed && typeof parsed === "object" ? parsed : null;
      if (payload?.schema_version === 1 && payload.product === "zy-mail" && typeof payload.status === "string") {
        // The child already wrote this envelope *and* its own exit code. Only
        // recomputing the code from `status` turns a batch failure the child
        // reported as `KNOWLEDGE_WRITE_FAILED` with exit 2 back into a success:
        // `status` is still `ready` there, because the tool ran and the receipt
        // says what happened to each command. A caller reading `$?` and a
        // caller reading the envelope must be told the same thing.
        // The child owns the exit status for a complete command-result-v1
        // envelope. A normal handoff can intentionally be status
        // `needs_user_action` with exit 0 (for example a draft preview that is
        // ready for human approval), while another command can use exit 10.
        // Preserve the child's exact contract instead of re-deriving it from
        // the status word.
        finish(payload, status ?? exitCodeForAgentStatus(payload.status));
        return;
      }
      const resultStatus = statusFromChild(status ?? 1, payload);
      const effects = invocationSideEffects(commandName, extraArgs);
      if (!payload && resultStatus === "failed") {
        finish(missingAgentScriptResult(commandName, effects), 1);
        return;
      }
      const result = createAgentResult({
        command: commandName,
        status: resultStatus,
        code: payload?.code && /^[A-Z][A-Z0-9_]+$/.test(payload.code)
          ? payload.code
          : resultStatus === "ready" ? `${commandName.toUpperCase().replaceAll("-", "_")}_READY` : undefined,
        message: typeof payload?.message === "string" ? payload.message
          : typeof payload?.error === "string" && payload.error.trim() ? safeErrorMessage(payload.error)
            : resultStatus === "ready" ? `${commandName} completed` : `${commandName} did not complete`,
        // One shape: whatever the script printed is the command's result. The
        // old `data.legacy_result` wrapper made every caller branch on which
        // entry it came through, and with a single CLI entry that branch has no
        // second case left to handle.
        data: payload && typeof payload === "object" ? payload : {},
        warnings: [],
        nextAction: payload?.next_action || null,
        sideEffects: effects,
        // A legacy payload that reports a problem has already told us what it is, and those problems
        // are deterministic (bad id, usage, query error): inventing "retryable" invites the caller to
        // repeat a call that cannot succeed. A missing receipt after a possible
        // write has an unknown outcome, so never suggest replay in that case.
        retryable: payload?.retryable === true,
      });
      finish(result, exitCodeForAgentStatus(result.status));
    });
  });
}

// These scripts emit native command-result-v1 envelopes. Only local reads run
// here so possible writes retain the child's missing-receipt handling.
// The daily workflow validates and delegates its own write requests.
const IN_PROCESS_AGENT_COMMANDS = new Set([
  "capabilities", "context", "daily-workflow", "draft", "identity", "knowledge",
  "mail", "situation", "template", "todo", "topic",
]);

function canRunAgentScriptInProcess(entry, invocationArgs) {
  if (!IN_PROCESS_AGENT_COMMANDS.has(entry.name)) return false;
  if (entry.name !== "daily-workflow") {
    // These adapters parse the first argument as the subcommand. Check the
    // declared effects before applying a dry-run reduction.
    const classes = declaredSideEffectClasses(entry, invocationArgs, invocationArgs[0]);
    if (classes.size !== 1 || !classes.has("READ_LOCAL")) return false;
  }
  const configuredHome = process.env.ZYMAIL_HOME?.trim();
  const scriptHome = configuredHome ? resolve(PKG_ROOT, configuredHome) : resolve(PKG_ROOT, homedir(), ".zymail");
  // paths.js has already resolved the data root in the caller's directory.
  return scriptHome === paths.home;
}

async function runInProcessAgentScript(scriptPath, commandName, extraArgs = []) {
  const resolvedArgs = resolveCallerPaths(extraArgs, commandName).filter((value) => value !== "--agent-json");
  process.env.ZYMAIL_AGENT_JSON = "1";
  process.env.ZYMAIL_COMMAND = commandName;
  process.chdir(PKG_ROOT);
  const scriptURL = pathToFileURL(scriptPath).href;
  try {
    if (commandName === "daily-workflow") {
      const { runDailyWorkflowCommand } = await import(scriptURL);
      return await runDailyWorkflowCommand(resolvedArgs, {
        delegate: (request) => runAgentScript(scriptPath, commandName, ["--input", "-"], request),
      });
    }
    process.argv = [process.argv[0], scriptPath, ...resolvedArgs];
    await import(scriptURL);
  } catch (error) {
    console.error(safeErrorMessage(error?.message || error));
    return writeAgentResult(missingAgentScriptResult(commandName, invocationSideEffects(commandName, extraArgs)), { exitCode: 1 });
  }
  return null;
}

async function runScript(scriptName, extraArgs = []) {
  const entry = getCommand(scriptName);
  if (!entry) {
    const error = new Error(`Unknown command: ${scriptName}`);
    if (agentJson) {
      const result = errorAgentResult({ command: scriptName, error, data: { available: commandNames() } });
      writeAgentResult(result, { exitCode: 1 });
      return result;
    }
    console.error(error.message);
    process.exit(1);
  }
  let scriptPath;
  if (entry.script && entry.script.endsWith(".js")) {
    scriptPath = entry.script.includes("/") ? resolve(PKG_ROOT, entry.script) : resolve(SCRIPTS, entry.script);
  } else {
    scriptPath = resolve(SCRIPTS, `${scriptName}.js`);
  }
  if (!existsSync(scriptPath)) {
    const error = new Error(`Script not found: ${scriptPath}`);
    if (agentJson) {
      const result = errorAgentResult({ command: scriptName, error });
      writeAgentResult(result, { exitCode: 1 });
      return result;
    }
    console.error(error.message);
    process.exit(1);
  }
  if (agentJson) {
    if (canRunAgentScriptInProcess(entry, extraArgs)) {
      return runInProcessAgentScript(scriptPath, scriptName, extraArgs);
    }
    return runAgentScript(scriptPath, scriptName, extraArgs);
  }
  process.argv = [process.argv[0], scriptPath, ...resolveCallerPaths(extraArgs, scriptName)];
  await import(pathToFileURL(scriptPath).href);
  return null;
}

/**
 * `zy-mail login --agent-json` on a desktop with an installed profile prefers
 * the native App: reuse its AuthBroker, ask a running app to open login via
 * desktop-ipc, or hand the user the fixed deep link. Linux and the
 * `--browser-only` / `--update-password` paths keep the browser login flow.
 */
async function runNativeLoginHandoff(args) {
  if (args.includes("--update-password")) return false;
  const { isNativeAppPlatform, probeNativeApp, loginDeepLink, requestNativeAppAction, NATIVE_APP_DOWNLOAD_URL } = await import("../src/cli/native-app.js");
  if (!isNativeAppPlatform()) return false;
  if (!existsSync(paths.profileCurrent)) return false;
  const probe = await probeNativeApp();
  if (!probe.platform_supported) return false;
  const deepLink = loginDeepLink();
  if (probe.running && probe.auth_broker) {
    const { formatLoginError, runInteractiveLogin } = await import("../src/auth/login.js");
    const { exitCode, error } = await runInteractiveLogin({
      browserOnly: true,
      logger: { log: console.error, warn: console.error },
    });
    let code = "LOGIN_READY";
    if (exitCode === 130) {
      code = "AUTH_LOGIN_INTERRUPTED";
    } else if (exitCode !== 0) {
      code = /^(?:AUTH_[A-Z0-9_]+|PROFILE_(?:UNAVAILABLE|INVALID))$/.test(error?.code) ? error.code : "AUTH_LOGIN_FAILED";
    }
    writeAgentResult(createAgentResult({
      command: "login",
      status: exitCode === 0 ? "ready" : "failed",
      code,
      message: exitCode === 0 ? "Coremail session was verified and saved" : formatLoginError({ code }),
      data: exitCode === 0 ? { session_state: "ready", via: "native-app-auth-broker" } : {},
      sideEffects: invocationSideEffects("login", args),
      retryable: exitCode !== 0,
    }), { exitCode });
    return true;
  }
  let ipc = null;
  if (probe.running) ipc = await requestNativeAppAction({ action: "login_request" });
  writeAgentResult(createAgentResult({
    command: "login",
    status: "needs_user_action",
    code: "LOGIN_IN_NATIVE_APP",
    message: probe.installed
      ? "Open the native Zy-Mail App and complete Coremail login there"
      : "Install and open the native Zy-Mail App and complete Coremail login there",
    data: {
      deep_link: deepLink,
      native_app: { state: probe.state, installed: probe.installed, running: probe.running, platform_supported: probe.platform_supported },
      via: ipc?.ok ? "desktop-ipc" : "deep-link",
      ...(probe.installed ? {} : { download_url: NATIVE_APP_DOWNLOAD_URL }),
      ...(ipc && !ipc.ok && ipc.code ? { desktop_ipc_code: ipc.code } : {}),
    },
    sideEffects: invocationSideEffects("login", args),
    nextAction: probe.installed
      ? { code: "OPEN_NATIVE_APP", deep_link: deepLink, description: "Open the native Zy-Mail App at its login screen. After the user completes login, retry the readiness check." }
      : { code: "INSTALL_NATIVE_APP", deep_link: deepLink, download_url: NATIVE_APP_DOWNLOAD_URL },
    retryable: true,
  }), { exitCode: 10 });
  return true;
}

async function runRunAll(extraArgs, commandName = "daily") {
  const scriptPath = resolve(SCRIPTS, "run-all.js");
  if (agentJson) return runAgentScript(scriptPath, commandName, extraArgs);
  process.argv = [process.argv[0], scriptPath, ...extraArgs];
  await import(pathToFileURL(scriptPath).href);
  return null;
}

async function readStdin() {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > 64 * 1024) throw new Error("configuration input is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function setup({ silent = false } = {}) {
  const configPath = paths.config;
  const exampleConfig = resolve(PKG_ROOT, "config/user.example.toml");
  paths.ensure();
  if (!silent) {
    console.log("Setting up ZYMAIL_HOME: " + ZYMAIL_HOME_DIR);
    if (!existsSync(configPath)) {
      console.log("  Please manually create your config:");
      if (process.platform === "win32") console.log(`    copy \"${exampleConfig}\" \"${configPath}\"`);
      else console.log(`    cp ${exampleConfig} ${configPath}`);
      console.log("    Then edit with your email, name, and other settings.");
    } else {
      console.log("  Config exists: " + configPath);
    }
    console.log("\nNext steps:");
    console.log("  1. " + (existsSync(configPath) ? "Review" : "Create") + " " + configPath);
    console.log("  2. Run: zy-mail login");
    console.log("  3. Run: zy-mail patrol");
  }
  return { config_exists: existsSync(configPath), data_directory_ready: existsSync(paths.data) };
}

function helpText(entry) {
  return String(entry.help || "").replace("重新运行安装器", `重新运行 ${INSTALL_RESUME_COMMAND}`);
}

function matchingSubcommand(entry, subcommand) {
  if (!subcommand || !entry.subcommands?.length) return null;
  return entry.subcommands.find((item) => item.name === subcommand)
    || entry.subcommands.find((item) => item.name.startsWith(`${subcommand} `)
      || item.name.startsWith(`${subcommand}[`))
    || null;
}

function optionsForHelp(entry, sub) {
  const key = sub?.name.split(" ")[0];
  const queryOptions = entry.name === "query" && key ? MAIL_QUERY_COMMANDS[key]?.options : undefined;
  return queryOptions
    ? Object.entries(queryOptions).map(([flag, spec]) => ({
      flag: spec.type === "boolean" ? flag : `${flag} <value>`, description: spec.description,
    }))
    : sub?.options ?? entry.options ?? [];
}

async function showCommandHelp(name, subcommand = null) {
  const entry = getCommand(name);
  if (!entry) {
    console.error(C.red("✗ Unknown command: ") + name);
    process.exit(1);
  }
  const sub = matchingSubcommand(entry, subcommand);
  if (subcommand && !sub) {
    console.error(C.red("✗ Unknown subcommand: ") + `${name} ${subcommand}`);
    if (entry.subcommands?.length) {
      console.error(C.gray("  Available: ") + entry.subcommands
        .map((item) => item.name.split(" ")[0]).join(", "));
    }
    process.exit(1);
  }
  console.log();
  console.log(C.bold(C.cyan(`zy-mail ${entry.name}${sub ? ` ${sub.name}` : ""}`)));
  console.log();
  console.log(sub ? sub.description : helpText(entry));
  console.log();
  const optsPart = entry.options?.length ? " [options]" : "";
  const subPart = entry.subcommands ? " <command>" : "";
  console.log(C.bold("Usage:  ") + (sub ? `zy-mail ${entry.name} ${sub.name}` : "zy-mail " + entry.name + optsPart + subPart));
  const options = optionsForHelp(entry, sub);
  if (options.length) {
    console.log();
    console.log(C.bold("Options:"));
    const maxFlag = Math.max(...options.map((item) => item.flag.length));
    for (const item of options) console.log("  " + C.green(item.flag.padEnd(maxFlag + 2)) + item.description);
  }
  if (entry.subcommands && !sub) {
    console.log();
    console.log(C.bold("Commands:"));
    const maxName = Math.max(...entry.subcommands.map((item) => item.name.length));
    for (const item of entry.subcommands) {
      const marker = item === sub ? C.bold(" ") : " ";
      console.log(marker + C.green(item.name.padEnd(maxName + 2)) + item.description);
    }
    if (entry.filters) {
      console.log();
      console.log(C.bold("Filters: ") + C.dim(entry.filters));
    }
  }
  if (sub) {
    console.log();
    const { schemaForSubcommand } = await import("../src/cli/command-schemas.js");
    // 只有真正发布了 schema 的入口才给出这条指引：指向不存在的 schema 会让 Agent
    // 多走一次失败调用，再退回试错式探索。
    if (schemaForSubcommand(entry.name, sub.name.split(" ")[0])) {
      console.log(C.gray(`Input contract: zy-mail schema ${entry.name} ${sub.name.split(" ")[0]}`));
    } else {
      console.log(C.gray("Input contract: 该入口未发布 JSON Schema；请按上面的 Usage 使用"));
    }
  }
  console.log();
}

/**
 * Scoped, machine-readable help.
 *
 * `zy-mail help --agent-json` used to return all 49 top-level commands
 * (~14 KB) no matter what was asked, and `<command> --help --agent-json`
 * printed coloured text. Both forced an extra round trip before an Agent could
 * learn the flags of the command it was already invoking.
 */
async function machineHelp(name, subcommand = null) {
  const entry = getCommand(name);
  if (!entry) {
    return { ready: false, error: "command is not introspectable", available: commandNames() };
  }
  const sub = matchingSubcommand(entry, subcommand);
  if (subcommand && !sub) {
    return {
      ready: false,
      error: "subcommand is not available",
      command: entry.name,
      requested_subcommand: subcommand,
      available: (entry.subcommands || []).map((item) => item.name),
    };
  }
  const { schemaForCommand, schemaForSubcommand } = await import("../src/cli/command-schemas.js");
  const schemaNames = sub ? [] : schemaForCommand(entry.name)?.available ?? [];
  const schemaName = sub ? sub.name.split(" ")[0] : schemaNames.length === 1 ? schemaNames[0] : null;
  const { input_schema: inputSchema, examples } = schemaName
    ? schemaForSubcommand(entry.name, schemaName) ?? {}
    : {};
  const options = optionsForHelp(entry, sub);
  const optionFlags = new Set(options.map(({ flag }) => flag.split(" ")[0]));
  const conditionalEffects = Object.fromEntries(Object.entries(entry.flagSideEffectClass ?? {})
    .filter(([flag]) => !sub || optionFlags.has(flag)));
  return {
    ready: true,
    command: entry.name,
    // `help` already carries this text for a scoped request (`help: sub.description`
    // below), so repeating it under a second key cost 124 B in every scoped
    // payload without adding a fact. The 4096-byte scoped-help ceiling is a
    // token budget, and duplicated bytes in it are paid by every disambiguation.
    ...(sub ? { subcommand: sub.name } : {}),
    group: entry.group,
    description: entry.description,
    help: sub ? sub.description : helpText(entry),
    usage: sub
      ? `zy-mail ${entry.name} ${sub.name}`
      : `zy-mail ${entry.name}${entry.options?.length ? " [options]" : ""}${entry.subcommands ? " <command>" : ""}`,
    options: options.map(({ flag, description: text }) => ({ flag, description: text })),
    // A scoped request already picked its subcommand, so the sibling list is
    // navigation, not content: names are enough to name a usable alternative,
    // and their descriptions were ~1 KB of the 4 KB scoped budget repeated in
    // every one of the ~55 scoped payloads. The group-level help keeps them.
    subcommands: (entry.subcommands || []).map((item) => (sub
      ? { name: item.name }
      : { name: item.name, description: item.description })),
    ...(entry.filters && !sub ? { filters: entry.filters } : {}),
    side_effect_class: (sub && entry.subcommandSideEffectClass?.[sub.name.split(" ")[0]]) ?? entry.sideEffectClass,
    ...(Object.keys(conditionalEffects).length ? { flag_side_effect_class: conditionalEffects } : {}),
    supports_agent_json: sub?.supportsAgentJson ?? entry.supportsAgentJson,
    deprecated_options: entry.deprecatedOptions || [],
    // The scoped payload carries the shape of the command, not the contract
    // for its input. `zy-mail schema <command> <subcommand>` publishes exactly
    // that contract, and it is smaller than the help that used to inline it
    // (16,646 B of help against 3,587 B of schema for `knowledge write`). An
    // Agent that needs field names asks for them once; one that only needs the
    // flags never pays for them.
    schema_available: Boolean(inputSchema || schemaNames.length),
    ...(schemaNames.length ? { available_schemas: schemaNames } : {}),
    ...(inputSchema && rawArgv.includes("--with-schema") ? { input_schema: inputSchema } : {}),
    ...(inputSchema ? { input_schema_command: `zy-mail schema ${entry.name} ${schemaName} --agent-json` } : {}),
    ...(examples?.length ? { examples } : {}),
  };
}

async function showHelp(name, subcommand = null) {
  if (agentJson) {
    const payload = await machineHelp(name, subcommand);
    const result = payload.ready
      ? createAgentResult({
        command: "help",
        code: "HELP_READY",
        message: "Help is ready",
        data: { help: payload },
        sideEffects: { localRead: true },
        retryable: false,
      })
      : createAgentResult({
        command: "help",
        status: "failed",
        code: "HELP_UNAVAILABLE",
        message: payload.error,
        data: { help: payload },
        sideEffects: { localRead: true },
        retryable: false,
        nextAction: { code: "LIST_COMMANDS", command: "zy-mail help" },
      });
    writeAgentResult(result, { exitCode: payload.ready ? 0 : 1 });
    return result;
  }
  await showCommandHelp(name, subcommand);
  return null;
}

function help() {
  console.log();
  console.log(C.bold("zy-mail") + " v" + PKG_VERSION + C.dim(" — 邮件自动化"));
  console.log(C.gray("Usage: zy-mail <command> [options]"));
  for (const { key, label, icon } of GROUPS) {
    const entries = COMMAND_CATALOG.filter((entry) => entry.group === key);
    if (!entries.length) continue;
    console.log();
    console.log(C.bold(C.yellow(`${icon} ${label}`)));
    const maxName = Math.max(...entries.map((entry) => entry.name.length));
    for (const entry of entries) console.log("  " + C.cyan(entry.name.padEnd(maxName + 2)) + C.dim(entry.description));
  }
  console.log();
  console.log(C.bold(C.yellow("◇ 其他")));
  const misc = [["setup", "初始化配置目录"], ["help [cmd]", "显示帮助"], ["version", "显示版本"]];
  const maxMisc = Math.max(...misc.map(([name]) => name.length));
  for (const [name, description] of misc) console.log("  " + C.cyan(name.padEnd(maxMisc + 2)) + C.dim(description));
  console.log();
  console.log(C.gray("Run 'zy-mail help <command>' for details."));
  console.log();
}

async function compactDoctorData(report, baseReport = report, migrationState = { status: "unknown", applied_ids: [], pending_ids: [], checksum_mismatch_ids: [], unknown_ids: [], legacy_checksum_ids: [] }) {
  const [
    { detectSkillHosts },
    { inspectDshPlugin },
    { verifySkillBundle },
    { validateSkillBundle },
    { validatePublishedArtifact },
  ] = await Promise.all([
    import("../src/platform/skills/hosts.js"),
    import("../src/platform/skills/dsh-plugin.js"),
    import("../src/platform/skills/installer.js"),
    import("../src/skill/validator.js"),
    import("../scripts/validate-skill.js"),
  ]);
  const checkMap = new Map((baseReport.checks || []).map((item) => [item.id, item]));
  for (const item of report.checks || []) checkMap.set(item.id, item);
  for (const item of report.baseline?.checks || []) checkMap.set(item.id, item);
  const statusFor = (id) => checkMap.get(id)?.status || "unknown";
  // There is one distributed Skill, so every host is compared against the same
  // bundle. A host whose copy predates this run's contract shows up as a
  // mismatch, which is what the next install resolves.
  let sourceSkillHashes = null;
  const skillHashesFor = () => {
    if (sourceSkillHashes === null) {
      try { sourceSkillHashes = validateSkillBundle(resolve(PKG_ROOT, "skill"), null, { profile: "cli" }).sha256; } catch { sourceSkillHashes = null; }
    }
    return sourceSkillHashes;
  };
  const sameHashes = (left, right) => {
    const leftKeys = Object.keys(left || {}).sort();
    const rightKeys = Object.keys(right || {}).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
  };
  const skillHosts = detectSkillHosts({ home: homedir() })
    .map((host) => {
      if (host.deployable === false) {
        // Reported, not verified: there is no copy to compare, and the host's
        // own bundle is what serves the Skill.
        const dshStatus = host.id === "dsh" ? inspectDshPlugin({ home: homedir() }) : null;
        return {
          id: host.id,
          entry_profile: host.profile,
          status: "served_by_bundle",
          hash: null,
          hash_matches: null,
          ...(dshStatus ? {
            dsh_plugin: {
              status: dshStatus.status,
              ready: dshStatus.ready,
              // The CLI can inspect profile files, not the modules held by a
              // live DSH process. A valid link is not proof of activation.
              host_activation: "unverified",
              profiles: (dshStatus.profiles || []).map((item) => ({
                profile: item.profile,
                ready: item.ready,
                manifest_ok: item.manifest_ok,
                link_ok: item.link_ok,
                enabled: item.enabled,
                runtime_ok: item.runtime_ok,
                root_ok: item.root_ok,
                node_ok: item.node_ok,
              })),
            },
          } : {}),
        };
      }
      const expected = skillHashesFor();
      const manifest = expected
        ? { files: Object.entries(expected).map(([path, sha256]) => ({ path, sha256 })) }
        : null;
      const verified = verifySkillBundle({ host, manifest, profile: host.profile });
      const hashes = verified.sha256 ? Object.values(verified.sha256).sort().join("") : "";
      return {
        id: host.id,
        entry_profile: host.profile,
        status: verified.ok ? "ready" : "needs_action",
        hash: hashes ? shortHash(hashes) : null,
        hash_matches: Boolean(expected && verified.ok && sameHashes(expected, verified.sha256)),
      };
    });
  return {
    status: report.status || report.overall,
    ...paths.publicDataRoots(),
    checks: (baseReport.checks || []).map(({ id, status, required }) => ({ id, status, required })),
    phase: report.phase ?? null,
    ...(report.baseline ? {
      baseline: {
        status: report.baseline.status,
        checks: (report.baseline.checks || []).map(({ id, status, message }) => ({
          id, status, message: safeErrorMessage(message),
        })),
      },
    } : {}),
    overall: report.overall || null,
    core_ready: report.core_ready ?? null,
    profile_ready: report.profile_ready ?? null,
    policy_ready: report.policy_ready ?? null,
    send_ready: report.send_ready ?? null,
    enhancements_ready: report.enhancements_ready ?? null,
    next_actions: report.next_actions ?? [],
    components: {
      cli: { status: "ready", version: PKG_VERSION },
      node: { status: statusFor("node.version"), version: process.versions.node },
      chromium: { status: statusFor("browser.chromium") },
      sqlite: { status: statusFor("database.sqlite") },
      service: { status: statusFor("webui.service") },
      session: { status: report.mailbox?.status || statusFor("session.file") },
      profile: report.profile || { status: statusFor("product.profile") },
      policy: report.policy || { status: statusFor("policy.package") },
      config: { status: statusFor("configuration.file"), migration_state: migrationState },
      skill: { version: PKG_VERSION, hosts: skillHosts },
      contracts: { versions: CONTRACT_VERSIONS },
      enhancements: report.enhancements || [],
      workspace: {
        migration_control: checkMap.get("workspace.migration")?.details || null,
      },
    },
    compatibility: {
      // No Skill host means "not applicable", not "mismatched": a machine that
      // only installed the CLI has nothing to compare against, and reporting
      // false there made a healthy Linux install look broken.
      skill_hash_matches: skillHosts.length === 0
        ? null
        : skillHosts.some((host) => host.status !== "served_by_bundle" && host.hash_matches !== true)
          ? false
          : skillHosts.some((host) => host.status === "served_by_bundle") ? null : true,
      contracts_hash_matches: (() => {
        try {
          const published = validatePublishedArtifact({ releaseRoot: PKG_ROOT });
          return published.contracts?.ok === true && published.release?.ok !== false;
        } catch {
          return false;
        }
      })(),
    },
  };
}

function shortHash(value) {
  let hash = 2166136261;
  for (const character of String(value)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function handoffUpdate(candidateId) {
  const command = `zy-mail update apply --candidate ${candidateId}`;
  const code = "UPDATE_CONFIRM_IN_TERMINAL";
  if (agentJson) {
    return writeAgentResult(createAgentResult({
      command: "update", status: "needs_user_action", code,
      message: "Confirm the update in an interactive terminal.",
      data: { candidate_id: candidateId }, nextAction: { code, command }, retryable: false,
    }), { exitCode: 10 });
  }
  console.log("请在交互终端运行以下命令并确认更新。");
  console.log(command);
  process.exitCode = 10;
}

async function confirmUpdate({ current_version, target_version, release_summary, resume }) {
  console.log(`当前版本 ${current_version}`);
  console.log(`目标版本 ${target_version}`);
  const summary = release_summary?.replaceAll(/\r\n?/gu, "\n")
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, (character) => character === "\n" ? character : "").trim();
  if (summary) {
    console.log("更新摘要");
    console.log(summary.split("\n").map((line) => `  ${line}`).join("\n"));
  }
  if (resume) console.log("将继续此前的更新作业。");
  console.log("安装期间 Zy-Mail 工作台服务会暂时中断。");

  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  terminal.once("close", () => controller.abort());
  terminal.once("SIGINT", () => terminal.close());
  try {
    const answer = await terminal.question("输入 yes 确认更新，直接回车取消。", { signal: controller.signal });
    return answer.trim() === "yes";
  } catch {
    return false;
  } finally {
    terminal.close();
  }
}

async function runInteractiveUpdate(candidateId, config, reloadConfig) {
  const [{ applyUpdate }, { createTerminalInstallProgress }, { redactText }] = await Promise.all([
    import("../src/update/apply.js"),
    import("../src/install/progress.js"),
    import("../src/install/result.js"),
  ]);
  const progress = createTerminalInstallProgress(process.stderr);
  let result;
  try {
    result = await applyUpdate({ candidateId, paths, config, reloadConfig, confirm: confirmUpdate, onProgress: progress.report });
  } finally {
    progress.close({ status: result?.status ?? "failed" });
  }
  if (result.status === "cancelled") console.log("已取消更新。");
  else if (result.data?.migration_handoff?.status === "pending") {
    console.log(C.yellow(C.bold(safeErrorMessage(result.message))));
    console.log(`将以下迁移提示词交给 AI 助手：\n     ${redactText(result.data.migration_handoff.prompt)}`);
    console.log(`完成迁移和版本切换后验收：${C.cyan("zy-mail doctor --online")}`);
  }
  else if (result.status === "ready") {
    console.log("");
    console.log(C.green(C.bold(`🎉🎉 ${safeErrorMessage(result.message)}`)));
    if (result.data?.target_version) {
      const flow = result.data.source_version
        ? `v${safeErrorMessage(result.data.source_version)} → v${safeErrorMessage(result.data.target_version)}`
        : `v${safeErrorMessage(result.data.target_version)}`;
      console.log(`  ${C.dim("版本")}      ${flow}`);
    }
    if (result.data?.webui_url) console.log(`  ${C.dim("工作台")}    ${C.cyan(safeErrorMessage(result.data.webui_url))}`);
    if (result.data?.job_id) console.log(`  ${C.dim("更新作业")}  ${safeErrorMessage(result.data.job_id)}`);
    if (result.data?.phase) console.log(`  ${C.dim("更新阶段")}  ${safeErrorMessage(result.data.phase)}`);
    if (result.data?.target_version || result.data?.webui_url) {
      console.log("");
      console.log(C.bold("下一步："));
      console.log(`  ${C.cyan("1.")} 打开工作台查看邮件：${C.cyan(safeErrorMessage(result.data.webui_url || "http://127.0.0.1:12345"))}`);
      console.log(`  ${C.cyan("2.")} 确认在线状态与完整自检：${C.cyan("zy-mail doctor --online")}`);
    }
  } else {
    console.error(`${C.red(`${result.code}`)} ${safeErrorMessage(result.message)}`);
    if (result.data?.job_id) console.log(`更新作业 ${safeErrorMessage(result.data.job_id)}`);
    if (result.data?.phase) console.log(`更新阶段 ${safeErrorMessage(result.data.phase)}`);
    if (result.status === "needs_user_action" && result.data?.phase) {
      for (const action of result.data.next_actions ?? []) {
        console.log(action.command ? `请运行 ${action.command}` : `交接代码 ${action.code}`);
      }
      console.log(`完成交接后重跑 zy-mail update apply --candidate ${candidateId}`);
    }
  }
  process.exitCode = result.exitCode;
}

async function runUpdate() {
  const operations = getCommand("update").subcommands.map(({ name }) => name.split(" ")[0]);
  const failUpdateInput = () => {
    const message = "Usage: zy-mail update <status|check> [--agent-json] | zy-mail update apply --candidate <64 lowercase hex>";
    if (agentJson) {
      return writeAgentResult(createAgentResult({
        command: "update", status: "failed", code: "INPUT_INVALID",
        message, retryable: false
      }), { exitCode: 2 });
    }
    console.error(message);
    process.exitCode = 2;
    return undefined;
  };
  let operation;
  let candidateId;
  try {
    if (rawArgv.filter((value) => value === "--agent-json").length > 1) throw new Error();
    if (args.length === 1 && ["--help", "-h"].includes(args[0])) return showHelp("update");
    if (args.length === 2 && operations.includes(args[0]) && ["--help", "-h"].includes(args[1])) {
      return showHelp("update", args[0]);
    }
    const parsed = parseStrictArgs(args, {
      positionals: [{ name: "operation", type: "enum", values: operations, required: true }],
      options: args[0] === "apply" ? { "--candidate": { type: "string", maxLength: 64 } } : {},
    });
    operation = parsed.positionals.operation;
    candidateId = parsed.values["--candidate"];
  } catch {
    return failUpdateInput();
  }
  if (operation === "apply") {
    const { UPDATE_CANDIDATE_PATTERN } = await import("../src/cli/command-schemas.js");
    if (!UPDATE_CANDIDATE_PATTERN.test(candidateId ?? "")) return failUpdateInput();
  }

  if (operation === "apply" && (agentJson || process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    return handoffUpdate(candidateId);
  }

  const sideEffects = invocationSideEffects("update", ["status"]);
  try {
    const { readManagedUpdateConfig } = await import("../src/update/config.js");
    const { readUpdateInstallation, resolveUpdateInstallPaths } = await import("../src/update/installation.js");
    const installPaths = resolveUpdateInstallPaths();
    const reloadConfig = () => readManagedUpdateConfig({ installPaths });
    if (operation === "apply") {
      let config;
      try { config = reloadConfig(); } catch { /* A switched job uses its original authorization. */ }
      return await runInteractiveUpdate(candidateId, config, reloadConfig);
    }
    const config = reloadConfig();
    const { checkForUpdate, readUpdateStatus } = await import("../src/update/check.js");
    const { activeIdentity } = readUpdateInstallation({ install: installPaths });
    let data;
    if (operation === "status") {
      data = readUpdateStatus({ paths, activeIdentity, channel: config?.enabled === true ? config.channel : null });
    } else {
      const checkEffects = invocationSideEffects("update", [operation]);
      data = await checkForUpdate({
        paths, config, activeIdentity,
        canCheck() {
          const current = readUpdateInstallation({ install: installPaths });
          const allowed = current.canCheck && current.activeIdentity?.version === activeIdentity?.version &&
            current.activeIdentity?.build_id === activeIdentity?.build_id;
          if (allowed) sideEffects.local_write = checkEffects.local_write;
          return allowed;
        },
        async discover(input) {
          const { discoverUpdateRelease } = await import("../src/update/service.js");
          sideEffects.remote_read = checkEffects.remote_read;
          return discoverUpdateRelease(input);
        },
      });
    }

    const failed = operation === "check" && data.status === "check_failed";
    if (agentJson) {
      return writeAgentResult(createAgentResult({
        command: "update", status: failed ? "failed" : "ready",
        code: failed ? data.error.code : `UPDATE_${operation.toUpperCase()}_READY`,
        message: failed ? data.error.message : "Update status is ready", data, sideEffects,
        retryable: failed && ["UPDATE_REGISTRY_NETWORK", "UPDATE_REGISTRY_TIMEOUT", "UPDATE_CHECK_BUSY"].includes(data.error.code),
      }), { exitCode: failed ? 1 : 0 });
    }
    console.log(`更新状态 ${data.status}`);
    if (data.current_version) console.log(`当前版本 ${data.current_version}`);
    if (data.candidate) console.log(`候选版本 ${data.candidate.version}`);
    if (data.error) console.error(data.error.message);
    if (failed) process.exitCode = 1;
  } catch (error) {
    const configError = ["UPDATE_CONFIG_UNTRUSTED", "UPDATE_CONFIG_INVALID"].includes(error?.code);
    const code = configError ? error.code : operation === "apply" ? "UPDATE_APPLY_FAILED" : "UPDATE_CHECK_FAILED";
    const message = configError ? "The managed update configuration needs attention."
      : operation === "apply" ? "The update could not be applied." : "The update status could not be read.";
    if (agentJson) {
      return writeAgentResult(createAgentResult({
        command: "update", status: "failed", code, message,
        sideEffects, retryable: false
      }), { exitCode: 1 });
    }
    console.error(message);
    process.exitCode = 1;
  }
}

async function runBuiltIn() {
  if (cmd === "doctor") {
    if (args.includes("--help") || args.includes("-h")) return showHelp("doctor");
    let flags;
    try {
      ({ values: flags } = parseStrictArgs(args, {
        options: {
          "--online": { type: "boolean" },
          "--setup-status": { type: "boolean" },
          "--json": { type: "boolean" },
        },
      }));
      if (flags["--setup-status"] && flags["--online"]) {
        throw new ArgumentError("--setup-status cannot be combined with --online", { path: "--online" });
      }
    } catch (error) {
      if (agentJson) {
        return writeAgentResult(createAgentResult({
          command: cmd, status: "failed", code: "INPUT_INVALID",
          message: safeErrorMessage(error.message), data: { path: error.path },
        }), { exitCode: 1 });
      }
      console.error(error.message);
      process.exitCode = 1;
      return null;
    }
    if (flags["--setup-status"]) {
      const { runSetupChecks } = await import("../src/doctor/index.js");
      const { automationHandoffAction, checkAutomation } = await import("../src/doctor/completion.js");
      const automation = checkAutomation((await import("../src/config.js")).config.automation);
      const nextAction = automationHandoffAction(automation);
      const data = { ...runSetupChecks(), automation, next_actions: nextAction ? [nextAction] : [] };
      if (agentJson) {
        const result = createAgentResult({
          command: cmd, code: "SETUP_STATUS_READY", message: "Setup status read", data,
          sideEffects: { localRead: true }, nextAction,
        });
        writeAgentResult(result, { exitCode: 0 });
        return result;
      }
      console.log(JSON.stringify(data, null, 2));
      return data;
    }
    const { runDoctorChecks, formatDoctorReport } = await import("../src/doctor/index.js");
    const localReport = runDoctorChecks();
    const online = flags["--online"];
    let migrationState = { status: "unknown", applied_ids: [], pending_ids: [], checksum_mismatch_ids: [], legacy_checksum_ids: [] };
    try {
      const { readMigrationState } = await import("../src/db/migrations/runner.js");
      migrationState = readMigrationState({ dbPath: paths.db });
    } catch {
      migrationState.status = "unavailable";
    }
    let report = localReport;
    let formatter = formatDoctorReport;
    if (online) {
      const completion = await import("../src/doctor/completion.js");
      report = await completion.runCompletionChecks({ localReport, migrationState });
      formatter = completion.formatCompletionReport;
    }
    const migrationsReady = migrationState.status === "current";
    if (agentJson) {
      const ready = online
        ? report.overall === "ready" && migrationsReady
        : report.status === "ready" && migrationsReady;
      const result = createAgentResult({
        command: "doctor",
        status: ready ? "ready" : "needs_user_action",
        code: ready ? "DOCTOR_READY" : "DOCTOR_NEEDS_ACTION",
        message: ready ? "Zy-Mail diagnostics are ready" : "Zy-Mail diagnostics require user action",
        data: await compactDoctorData(report, localReport, migrationState),
        sideEffects: { localRead: true, remoteRead: online },
        retryable: false,
      });
      result.capabilities = {
        agent_json: true,
        approval_token: true,
        briefing_schema: 2,
        analysis_schema: 1,
        feishu_envelope_schema: 2,
      };
      result.compatibility = {
        cli_version: PKG_VERSION,
        skill_version: PKG_VERSION,
        skill_hash_matches: result.data.compatibility.skill_hash_matches,
        contracts_hash_matches: result.data.compatibility.contracts_hash_matches,
      };
      writeAgentResult(result, { exitCode: ready ? 0 : 1 });
      return result;
    }
    if (flags["--json"]) console.log(JSON.stringify(report, null, 2));
    else console.log(formatter(report));
    process.exitCode = online
      ? (report.overall === "ready" && migrationsReady ? 0 : 1)
      : (report.status === "ready" && migrationsReady ? 0 : 1);
    return report;
  }

  if (cmd === "onboard") {
    const { runOnboard } = await import("../src/onboard/index.js");
    const report = await runOnboard({
      ifNeeded: args.includes("--if-needed"),
      statusOnly: args.includes("--status"),
      enhancementsOnly: args.includes("--enhancements"),
    });
    if (agentJson) {
      const ready = report.status === "ready";
      const result = createAgentResult({
        command: "onboard",
        status: ready ? "ready" : "needs_user_action",
        code: ready ? "ONBOARD_READY" : "ONBOARD_NEEDS_ACTION",
        message: ready ? "Onboarding is ready" : "Onboarding requires user action",
        data: { status: report.status, phase: report.phase || null, next_actions: report.next_actions || [] },
        sideEffects: { localRead: true, localWrite: !args.includes("--status"), remoteRead: false, remoteWrite: false },
        nextAction: report.next_actions?.[0] || null,
      });
      writeAgentResult(result, { exitCode: ready ? 0 : 10 });
      return result;
    }
    if (args.includes("--status") || args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    process.exitCode = args.includes("--status") ? report.exit_code : (report.status === "ready" ? 0 : 1);
    return report;
  }

  if (cmd === "configure") {
    if (!args.includes("--stdin-json")) {
      const error = new Error("configure requires --stdin-json");
      if (agentJson) {
        const result = errorAgentResult({ command: cmd, error });
        writeAgentResult(result, { exitCode: 1 });
        return result;
      }
      console.error(error.message);
      process.exitCode = 1;
      return null;
    }
    try {
      const input = JSON.parse(await readStdin());
      const { configureFromObject } = await import("../src/setup/config-writer.js");
      const { reloadConfig } = await import("../src/config.js");
      configureFromObject(input);
      reloadConfig();
      if (agentJson) {
        const result = createAgentResult({ command: cmd, code: "CONFIGURED", message: "Configuration updated", data: { status: "configured" }, sideEffects: { localRead: true, localWrite: true } });
        writeAgentResult(result, { exitCode: 0 });
        return result;
      }
      console.log(JSON.stringify({ status: "configured" }));
      return { status: "configured" };
    } catch (error) {
      if (agentJson) {
        const result = errorAgentResult({ command: cmd, error, sideEffects: { localRead: true, localWrite: true } });
        writeAgentResult(result, { exitCode: 1 });
        return result;
      }
      console.error(error?.message || String(error));
      process.exitCode = 1;
      return null;
    }
  }

  if (cmd === "policy") {
    if (args.includes("--help") || args.includes("-h")) {
      await showHelp("policy");
      return null;
    }
    try {
      const { runPolicyCommand } = await import("../src/policy/cli.js");
      const data = await runPolicyCommand(args);
      const ready = new Set(["ready", "packed", "installed", "updated", "rolled_back", "reused"]).has(data.status);
      const needsAction = ["unavailable", "expired", "invalid"].includes(data.status);
      const result = createAgentResult({
        command: "policy",
        status: ready ? "ready" : needsAction ? "needs_user_action" : "failed",
        code: ready ? "POLICY_READY" : data.status === "expired" ? "POLICY_EXPIRED" : data.status === "invalid" ? "POLICY_INVALID" : "POLICY_UNAVAILABLE",
        message: ready ? "Private policy operation completed" : "Private recipient policy requires attention",
        data,
        sideEffects: invocationSideEffects("policy", args),
        retryable: false,
        nextAction: ready ? null : { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy install <私有包路径>" },
      });
      if (agentJson) {
        writeAgentResult(result, { exitCode: ready ? 0 : 10 });
        return result;
      }
      if (args.includes("--json") || args.includes("status") || !ready) console.log(JSON.stringify(data, null, 2));
      else console.log(`${data.status}: ${data.version || "private policy"}`);
      process.exitCode = ready ? 0 : needsAction ? 10 : 1;
      return result;
    } catch (error) {
      const needsAction = new Set([
        "POLICY_UNAVAILABLE", "POLICY_PACKAGE_UNAVAILABLE", "POLICY_PACKAGE_INVALID",
        "POLICY_INVALID", "POLICY_EXPIRED", "POLICY_INCOMPATIBLE", "POLICY_SIGNATURE_INVALID",
        "POLICY_UPDATE_NOT_NEWER",
      ]).has(error?.code);
      if (agentJson) {
        const result = errorAgentResult({
          command: "policy",
          error,
          status: needsAction ? "needs_user_action" : "failed",
          sideEffects: error?.code === "INVALID_ARGUMENT" ? {} : invocationSideEffects("policy", args),
          nextAction: needsAction ? { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy install <私有包路径>" } : null,
        });
        writeAgentResult(result, { exitCode: needsAction ? 10 : 1 });
        return result;
      }
      console.error(error?.message || String(error));
      process.exitCode = needsAction ? 10 : 1;
      return null;
    }
  }

  if (cmd === "setup") {
    if (agentJson) {
      const result = createAgentResult({ command: cmd, code: "SETUP_READY", message: "ZYMAIL_HOME is ready", data: setup({ silent: true }), sideEffects: { localWrite: true } });
      writeAgentResult(result, { exitCode: 0 });
      return result;
    }
    return setup();
  }

  if (cmd === "version" || cmd === "--version" || cmd === "-V") {
    if (agentJson) {
      const result = createAgentResult({ command: "version", code: "VERSION_READY", message: "Version is ready", data: { version: PKG_VERSION }, sideEffects: { localRead: true } });
      writeAgentResult(result, { exitCode: 0 });
      return result;
    }
    console.log("zy-mail v" + PKG_VERSION);
    return null;
  }

  if (cmd === "schema") {
    const { introspectionEntries, schemaForCommand, schemaForSubcommand, schemaIndex } = await import("../src/cli/command-schemas.js");
    const schemaArg = args.filter((value) => !value.startsWith("--"));
    let payload;
    let ready = true;
    if (schemaArg.length === 0) {
      payload = { index: schemaIndex() };
    } else if (schemaArg.length === 1) {
      payload = schemaForCommand(schemaArg[0]);
      ready = Boolean(payload);
      if (!ready) payload = { requested: schemaArg[0], error: "command is not introspectable", introspectable: introspectionEntries() };
    } else {
      payload = schemaForSubcommand(schemaArg[0], schemaArg[1]);
      ready = Boolean(payload);
      if (!ready) {
        payload = {
          requested: `${schemaArg[0]} ${schemaArg[1]}`,
          error: "schema is not available",
          introspectable: introspectionEntries(),
        };
      }
    }
    const result = createAgentResult({
      command: "schema",
      status: ready ? "ready" : "failed",
      code: ready ? "SCHEMA_READY" : "SCHEMA_UNAVAILABLE",
      message: ready ? "Command schema is ready" : "Command schema is unavailable",
      data: payload,
      sideEffects: { localRead: true },
      retryable: false,
      nextAction: ready ? null : { code: "SCHEMA_NOT_PUBLISHED", command: `zy-mail help ${schemaArg.join(" ")}` },
    });
    writeAgentResult(result, { exitCode: ready ? 0 : 1 });
    return result;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    if (agentJson) {
      if (args.length) {
        return await showHelp(args[0], args[1] === "--with-schema" ? null : args[1] ?? null);
      }
      const result = createAgentResult({ command: "help", code: "HELP_READY", message: "Help is ready", data: { commands: COMMAND_CATALOG.map(({ name, aliases, description, options, sideEffectClass, supportsAgentJson }) => ({ name, aliases, description, options, side_effect_class: sideEffectClass, supports_agent_json: supportsAgentJson })) }, sideEffects: { localRead: true } });
      writeAgentResult(result, { exitCode: 0 });
      return result;
    }
    if (args.length) await showCommandHelp(args[0], args[1] ?? null);
    else help();
    return null;
  }

  return null;
}

if (["doctor", "query"].includes(cmd) && rawArgv.filter((value) => value === "--agent-json").length > 1) {
  writeAgentResult(createAgentResult({
    command: cmd, status: "failed", code: cmd === "doctor" ? "INPUT_INVALID" : "INVALID_ARGUMENT",
    message: "--agent-json was provided more than once", data: { path: "--agent-json" },
  }), { exitCode: 1 });
} else if (cmd === "doctor" || cmd === "onboard" || cmd === "configure" || cmd === "policy" || cmd === "setup"
  || cmd === "version" || cmd === "--version" || cmd === "-V"
  || cmd === "help" || cmd === "--help" || cmd === "-h"
  || cmd === "schema") {
  await runBuiltIn();
} else if (cmd === "update") {
  await runUpdate();
} else if (cmd === "webui") {
  const serviceInvocation = parseWebuiServiceInvocation(args);
  const retiredOperation = args.find((value) => RETIRED_WEBUI_SERVICE_OPERATIONS.includes(value));
  if (args.includes("--help") || args.includes("-h")) await showHelp("webui");
  else if (retiredOperation) {
    const deepLink = "zy-mail://open";
    const message = "Standalone WebUI background service commands are retired. Use the native Zy-Mail App; `zy-mail webui` alone remains the headless one-time protected approval page.";
    if (agentJson) {
      writeAgentResult(createAgentResult({
        command: "webui",
        status: "needs_user_action",
        code: "WEBUI_SERVICE_RETIRED",
        message,
        data: { retired_operation: retiredOperation, deep_link: deepLink },
        sideEffects: invocationSideEffects("webui", args),
        nextAction: { code: "OPEN_NATIVE_APP", deep_link: deepLink, description: "Open the native Zy-Mail App; login, draft review and approvals happen there." },
        retryable: false,
      }), { exitCode: 10 });
    } else {
      console.error(message);
      process.exitCode = 1;
    }
  }
  else if (serviceInvocation) {
    const { operation, operationArgs } = serviceInvocation;
    const json = operationArgs.includes("--json");
    const allowedOptions = new Set([
      "--json",
      ...(operation === "takeover" ? ["--confirm"] : []),
    ]);
    const unknownOption = operationArgs.find((value) => !allowedOptions.has(value));
    if (unknownOption) {
      const error = new Error(`Unknown webui ${operation} option: ${unknownOption}`);
      if (agentJson) {
        const result = errorAgentResult({ command: "webui", error, sideEffects: invocationSideEffects("webui", args) });
        writeAgentResult(result, { exitCode: 1 });
      } else {
        console.error(error.message);
        process.exitCode = 1;
      }
    } else {
      try {
        if (operation === "takeover") {
          // Linux legacy systemd --user unit takeover (Issue #13 / ADR-03). Read-only
          // probe without --confirm; --confirm applies the explicitly confirmed removal.
          const { takeoverLegacySystemd, formatLegacySystemdTakeoverResult } = await import("../src/install/legacy-systemd-takeover.js");
          const takeover = takeoverLegacySystemd({ confirm: operationArgs.includes("--confirm") });
          const needsConfirmation = takeover.status === "needs_confirmation";
          const ready = ["completed", "none", "not_applicable"].includes(takeover.status);
          const code = needsConfirmation ? "WEBUI_TAKEOVER_NEEDS_CONFIRMATION"
            : (takeover.code || (ready ? "WEBUI_TAKEOVER_NOT_NEEDED" : "WEBUI_TAKEOVER_FAILED"));
          const message = needsConfirmation
            ? "Detected an old Linux systemd WebUI service; show the confirmation summary and rerun with --confirm only after the user confirms"
            : ready ? "Legacy Linux systemd WebUI service takeover check completed"
              : (takeover.error || "Legacy Linux systemd WebUI service takeover did not complete");
          if (agentJson) {
            const result = createAgentResult({
              command: "webui",
              status: needsConfirmation ? "needs_user_action" : ready ? "ready" : "failed",
              code,
              message,
              data: takeover,
              sideEffects: invocationSideEffects("webui", args),
              retryable: !ready && Boolean(takeover.retryable),
              ...(needsConfirmation ? {
                nextAction: {
                  code: "CONFIRM_LEGACY_SYSTEMD_TAKEOVER",
                  description: "Show the probe summary (old unit, preserved data, no session import) and ask the user to confirm; then run zy-mail webui takeover --confirm",
                  command: "zy-mail webui takeover --confirm",
                },
              } : {}),
            });
            writeAgentResult(result, { exitCode: needsConfirmation ? 10 : ready ? 0 : 1 });
          } else if (json) {
            console.log(JSON.stringify(takeover, null, 2));
            process.exitCode = needsConfirmation ? 10 : ready ? 0 : 1;
          } else {
            console.log(formatLegacySystemdTakeoverResult(takeover));
            process.exitCode = needsConfirmation ? 10 : ready ? 0 : 1;
          }
        }
      } catch (error) {
        if (agentJson) {
          const result = errorAgentResult({ command: "webui", error, sideEffects: invocationSideEffects("webui", args) });
          writeAgentResult(result, { exitCode: 1 });
        } else {
          console.error(error?.message || String(error));
          process.exitCode = 1;
        }
      }
    }
  }
  else if (agentJson) {
    const result = errorAgentResult({ command: "webui", error: new Error("`zy-mail webui` is the headless one-time protected approval page and needs an interactive terminal; run it directly from your terminal, or use the native Zy-Mail App"), status: "needs_user_action", nextAction: { code: "RUN_WEBUI_INTERACTIVELY", description: "Run zy-mail webui in an interactive terminal for the protected approval page; the native App is the normal approval surface." }, sideEffects: { localRead: true } });
    writeAgentResult(result, { exitCode: 10 });
  } else {
    const { config } = await import("../src/config.js");
    let port = config.webui?.port ?? 12345;
    let openBrowser = config.webui?.openBrowser ?? true;
    let stdinHandshake = false;
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index];
      if (value === "--no-open") openBrowser = false;
      else if (value === "--stdin-handshake") stdinHandshake = true;
      else if (value === "--port") {
        const portValue = args[++index];
        if (!/^\d+$/.test(portValue ?? "") || Number(portValue) > 65535) {
          console.error("--port must be an integer from 0 to 65535");
          process.exit(1);
        }
        port = Number(portValue);
      } else {
        console.error("Unknown webui option: " + value);
        process.exit(1);
      }
    }
    const { startWebui } = await import("../src/webui/server.js");
    await startWebui({ port, openBrowser, stdinHandshake });
  }
} else if (cmd === "install") {
  if (args.includes("--help") || args.includes("-h")) {
    await showHelp("install");
  } else {
    const [{ parseInstallArgs, installPayload }, { resolveCurrentPlatformPaths }] = await Promise.all([
      import("../src/install/payload.js"),
      import("../src/platform/paths.js"),
    ]);
    const parsed = parseInstallArgs(args);
    if (parsed.error) {
      const error = Object.assign(new Error(parsed.error.message), { code: parsed.error.code });
      if (agentJson) writeAgentResult(errorAgentResult({ command: "install", error, sideEffects: { localRead: true } }), { exitCode: 2 });
      else console.error(parsed.error.message);
      process.exitCode = 2;
    } else if (!parsed.payloadOnly) {
      const error = Object.assign(new Error("install requires --payload-only"), { code: "INSTALL_PAYLOAD_ONLY_REQUIRED" });
      if (agentJson) writeAgentResult(errorAgentResult({ command: "install", error, sideEffects: { localRead: true } }), { exitCode: 2 });
      else console.error(error.message);
      process.exitCode = 2;
    } else {
      // `paths` above is the mailbox layout (config/db/session). The payload
      // installer needs the *install* layout (versions/current/wrapper/lock),
      // which is a different object. Passing the mailbox one made every
      // `zy-mail install --payload-only` fail with "install paths are
      // unavailable" — including the panel's "prepare and start" action.
      const installPathSet = resolveCurrentPlatformPaths();
      const result = await installPayload({
        ...parsed,
        paths: installPathSet,
        packageRoot: PKG_ROOT,
        nodePath: process.execPath,
      });
      if (agentJson) {
        const resultEnvelope = result.ok
          ? createAgentResult({
            command: "install",
            status: "ready",
            code: "PAYLOAD_READY",
            message: "Zy-Mail runtime payload is ready",
            data: result,
            sideEffects: { localRead: true, localWrite: true },
          })
          : createAgentResult({
            command: "install",
            status: "failed",
            code: result.code,
            message: result.message,
            data: result,
            sideEffects: { localRead: true, localWrite: true },
          });
        writeAgentResult(resultEnvelope, { exitCode: result.ok ? 0 : 1 });
      } else {
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = result.ok ? 0 : 1;
      }
    }
  }
} else if (["daily", "init", "mechanical", "deploy"].includes(cmd)) {
  if (args.includes("--help") || args.includes("-h")) await showHelp(cmd);
  else if (pipelineInvocationError(cmd, args)) {
    const error = Object.assign(new Error(pipelineInvocationError(cmd, args)), { code: "INVALID_ARGUMENT" });
    if (agentJson) writeAgentResult(errorAgentResult({ command: cmd, error }), { exitCode: 1 });
    else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
  // Keep the historical `case "daily"` dispatch marker for downstream source compatibility checks.
  else if (cmd === "daily") {
    const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
    await runRunAll(["--mechanical", ...fetchFlag, ...args.filter((value) => value !== "--no-fetch" && value !== "--fetch")], "daily");
  } else if (cmd === "init") {
    const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
    await runRunAll(["--init", ...fetchFlag, ...args.filter((value) => value !== "--no-fetch" && value !== "--fetch")], "init");
  } else if (cmd === "mechanical") {
    const initFlag = args.includes("--init") ? ["--init"] : [];
    const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
    await runRunAll(["--mechanical", ...fetchFlag, ...initFlag], "mechanical");
  } else {
    const initFlag = args.includes("--init") ? ["--init"] : [];
    await runRunAll(["--deploy", ...initFlag], "deploy");
  }
} else if (getCommand(cmd)) {
  if (args.includes("--help") || args.includes("-h")) {
    await showHelp(cmd, args.find((value) => !value.startsWith("-")) ?? null);
  } else if (cmd === "login" && agentJson && args.includes("--browser-only")) {
    const { formatLoginError, runInteractiveLogin } = await import("../src/auth/login.js");
    const { exitCode, error } = await runInteractiveLogin({
      browserOnly: true,
      logger: { log: console.error, warn: console.error },
    });
    let code = "LOGIN_READY";
    if (exitCode === 130) {
      code = "AUTH_LOGIN_INTERRUPTED";
    } else if (exitCode !== 0) {
      code = /^(?:AUTH_[A-Z0-9_]+|PROFILE_(?:UNAVAILABLE|INVALID))$/.test(error?.code)
        ? error.code : "AUTH_LOGIN_FAILED";
    }
    writeAgentResult(createAgentResult({
      command: cmd,
      status: exitCode === 0 ? "ready" : "failed",
      code,
      message: exitCode === 0 ? "Coremail session was verified and saved" : formatLoginError({ code }),
      data: exitCode === 0 ? { session_state: "ready" } : {},
      sideEffects: invocationSideEffects(cmd, args),
      retryable: exitCode !== 0,
    }), { exitCode });
  } else if (cmd === "login" && agentJson) {
    const handled = await runNativeLoginHandoff(args);
    if (!handled) await runScript(cmd, args);
  } else {
    await runScript(cmd, args);
  }
} else {
  if (agentJson) {
    const result = errorAgentResult({ command: cmd, error: new Error(`Unknown command: ${cmd}`), data: { available: commandNames() } });
    writeAgentResult(result, { exitCode: 1 });
  } else {
    console.error("Unknown command: " + cmd);
    console.error("Run 'zy-mail help' for available commands.");
    process.exit(1);
  }
}
