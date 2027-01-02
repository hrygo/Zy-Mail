/**
 * Script dispatch: runs catalog scripts in-process (agent-json) or as a
 * preloaded child (isolation flags preserved), and renders their result
 * through the presenter.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";

import { getCommand, commandNames } from "./command-catalog.js";
import { isolationExecArgv } from "./exec-argv.js";
import { paths } from "../../paths.js";
import { agentJson, PKG_ROOT, SCRIPTS, resolveCallerPaths } from "./context.js";
import { declaredSideEffectClasses, invocationSideEffects } from "./side-effects.js";
import { createAgentResult, errorAgentResult, safeErrorMessage, writeAgentResult } from "./presenter.js";

export function parseJsonDocument(output) {
  const text = String(output || "").trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { }
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "{" && text[index] !== "[") continue;
    try { return JSON.parse(text.slice(index)); } catch { }
  }
  return null;
}

export function statusFromChild(status, payload) {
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

export function exitCodeForAgentStatus(status) {
  if (status === "ready" || status === "sent_unverified") return 0;
  if (status === "needs_user_action") return 10;
  if (status === "blocked") return 2;
  return 1;
}

export function missingAgentScriptResult(command, effects) {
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
  const callerCwd = process.env.ZYMAIL_CALLER_CWD || process.cwd();
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [...isolationExecArgv(), scriptPath, ...resolveCallerPaths(extraArgs, commandName).filter((value) => value !== "--agent-json")], {
      cwd: PKG_ROOT,
      env: {
        ...process.env,
        ZYMAIL_AGENT_JSON: "1",
        ZYMAIL_COMMAND: commandName,
        ZYMAIL_CALLER_CWD: callerCwd,
      },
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
      // A legacy script may print plain text and let this wrapper synthesize
      // its envelope. But an exit-0 child that printed nothing has produced no
      // result at all: it used to become "ready" with data:{} (and all
      // declared side effects), hiding a main-module guard that never ran.
      // Keep the explicit failure paths and fail closed for that empty case.
      if (!payload && (resultStatus === "failed" || (resultStatus === "ready" && !stdout.trim()))) {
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
export const IN_PROCESS_AGENT_COMMANDS = new Set([
  "capabilities", "context", "daily-workflow", "draft", "identity", "knowledge",
  "mail", "situation", "template", "todo", "topic",
]);

export function canRunAgentScriptInProcess(entry, invocationArgs) {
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

export async function runInProcessAgentScript(scriptPath, commandName, extraArgs = []) {
  const prevCwd = process.cwd();
  const prevCallerCwd = process.env.ZYMAIL_CALLER_CWD;
  const prevAgentJson = process.env.ZYMAIL_AGENT_JSON;
  const prevCommand = process.env.ZYMAIL_COMMAND;
  const prevArgv = process.argv.slice();
  const resolvedArgs = resolveCallerPaths(extraArgs, commandName).filter((value) => value !== "--agent-json");
  if (!process.env.ZYMAIL_CALLER_CWD) {
    process.env.ZYMAIL_CALLER_CWD = prevCwd;
  }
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
  } finally {
    try {
      process.chdir(prevCwd);
    } catch {
      // Ignore if previous cwd was removed.
    }
    if (prevCallerCwd === undefined) delete process.env.ZYMAIL_CALLER_CWD;
    else process.env.ZYMAIL_CALLER_CWD = prevCallerCwd;
    if (prevAgentJson === undefined) delete process.env.ZYMAIL_AGENT_JSON;
    else process.env.ZYMAIL_AGENT_JSON = prevAgentJson;
    if (prevCommand === undefined) delete process.env.ZYMAIL_COMMAND;
    else process.env.ZYMAIL_COMMAND = prevCommand;
    process.argv = prevArgv;
  }
  return null;
}

export async function runScript(scriptName, extraArgs = []) {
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
export async function runNativeLoginHandoff(args) {
  if (args.includes("--update-password")) return false;
  const { isNativeAppPlatform, probeNativeApp, loginDeepLink, requestNativeAppAction, NATIVE_APP_DOWNLOAD_URL } = await import("./native-app.js");
  if (!isNativeAppPlatform()) return false;
  if (!existsSync(paths.profileCurrent)) return false;
  const probe = await probeNativeApp();
  if (!probe.platform_supported) return false;
  const deepLink = loginDeepLink();
  if (probe.running && probe.auth_broker) {
    const { formatLoginError, runInteractiveLogin } = await import("../../auth/login.js");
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

export async function runRunAll(extraArgs, commandName = "daily") {
  const scriptPath = resolve(SCRIPTS, "run-all.js");
  if (agentJson) return runAgentScript(scriptPath, commandName, extraArgs);
  process.argv = [process.argv[0], scriptPath, ...extraArgs];
  await import(pathToFileURL(scriptPath).href);
  return null;
}
