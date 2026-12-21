/**
 * Lifecycle/system built-ins: help, schema, version, setup, update, webui,
 * install. Split out of bin/zy-mail.js; all output goes through the
 * presenter.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

import { COMMAND_CATALOG, getCommand } from "../command-catalog.js";
import { C, agentJson, args, cmd, PKG_ROOT, PKG_VERSION, rawArgv } from "../context.js";
import { invocationSideEffects } from "../side-effects.js";
import { createAgentResult, errorAgentResult, safeErrorMessage, writeAgentResult } from "../presenter.js";
import { help, showCommandHelp, showHelp } from "../help.js";
import { parseStrictArgs } from "../../../operations/args.js";
import { paths, ZYMAIL_HOME_DIR } from "../../../paths.js";
import {
  desktopManagedLifecycleError,
  isDesktopAppManagedRuntime,
} from "../../../install/runtime-source.js";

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
    import("../../../update/apply.js"),
    import("../../../install/progress.js"),
    import("../../../install/result.js"),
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
    const { UPDATE_CANDIDATE_PATTERN } = await import("../../../cli/command-schemas.js");
    if (!UPDATE_CANDIDATE_PATTERN.test(candidateId ?? "")) return failUpdateInput();
  }

  if (operation === "apply" && isDesktopAppManagedRuntime({ packageRoot: PKG_ROOT })) {
    const error = desktopManagedLifecycleError("update");
    if (agentJson) {
      return writeAgentResult(errorAgentResult({
        command: "update",
        error,
        status: "needs_user_action",
        nextAction: error.nextAction,
        sideEffects: { localRead: true },
      }), { exitCode: 10 });
    }
    console.error(error.message);
    process.exitCode = 10;
    return undefined;
  }

  if (operation === "apply" && (agentJson || process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    return handoffUpdate(candidateId);
  }

  const sideEffects = invocationSideEffects("update", ["status"]);
  try {
    const { readManagedUpdateConfig } = await import("../../../update/config.js");
    const { readUpdateInstallation, resolveUpdateInstallPaths } = await import("../../../update/installation.js");
    const installPaths = resolveUpdateInstallPaths();
    const reloadConfig = () => readManagedUpdateConfig({ installPaths });
    if (operation === "apply") {
      let config;
      try { config = reloadConfig(); } catch { /* A switched job uses its original authorization. */ }
      return await runInteractiveUpdate(candidateId, config, reloadConfig);
    }
    const config = reloadConfig();
    const { checkForUpdate, readUpdateStatus } = await import("../../../update/check.js");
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
          const { discoverUpdateRelease } = await import("../../../update/service.js");
          sideEffects.remote_read = checkEffects.remote_read;
          return discoverUpdateRelease(input);
        },
      });
    }

    if (operation === "check" && data.status === "not_configured") {
      // No managed channel: fall back to the verified v2.x GitHub Release
      // latest.json + SHA256SUMS metadata without writing a managed cache.
      const currentVersion = data.current_version || activeIdentity?.version || PKG_VERSION;
      try {
        sideEffects.remote_read = true;
        const { checkPublicReleaseUpdate } = await import("../../../composition/update-public-release.js");
        data = { ...data, public_release: await checkPublicReleaseUpdate({ currentVersion }), public_release_error: null };
      } catch (error) {
        data = { ...data, public_release: null,
          public_release_error: { code: typeof error?.code === "string" && error.code ? error.code : "UPDATE_CHECK_FAILED" } };
      }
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
    if (data.public_release?.status === "available") {
      console.log(`GitHub Release 新版本 ${data.public_release.target_version}: ${data.public_release.release_url}`);
    }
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

async function runWebui() {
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
          const { takeoverLegacySystemd, formatLegacySystemdTakeoverResult } = await import("../../../install/legacy-systemd-takeover.js");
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
    const { config } = await import("../../../config.js");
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
    const { startWebui } = await import("../../../webui/server.js");
    await startWebui({ port, openBrowser, stdinHandshake });
  }
}

async function runInstall() {
  if (args.includes("--help") || args.includes("-h")) {
    await showHelp("install");
  } else if (isDesktopAppManagedRuntime({ packageRoot: PKG_ROOT })) {
    const error = desktopManagedLifecycleError("install");
    if (agentJson) {
      writeAgentResult(errorAgentResult({
        command: "install",
        error,
        status: "needs_user_action",
        nextAction: error.nextAction,
        sideEffects: { localRead: true },
      }), { exitCode: 10 });
    } else {
      console.error(error.message);
      process.exitCode = 10;
    }
  } else {
    const [{ parseInstallArgs, installPayload }, { resolveCurrentPlatformPaths }] = await Promise.all([
      import("../../../install/payload.js"),
      import("../../../platform/paths.js"),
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
}

export async function runSystemCommand() {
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
    return null;
  }
  if (cmd === "schema") {
    const { introspectionEntries, schemaForCommand, schemaForSubcommand, schemaIndex } = await import("../command-schemas.js");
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
    return null;
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-V") {
    if (agentJson) {
      const result = createAgentResult({ command: "version", code: "VERSION_READY", message: "Version is ready", data: { version: PKG_VERSION }, sideEffects: { localRead: true } });
      writeAgentResult(result, { exitCode: 0 });
      return result;
    }
    console.log("zy-mail v" + PKG_VERSION);
    return null;
    return null;
  }
  if (cmd === "setup") {
    if (agentJson) {
      const result = createAgentResult({ command: cmd, code: "SETUP_READY", message: "ZYMAIL_HOME is ready", data: setup({ silent: true }), sideEffects: { localWrite: true } });
      writeAgentResult(result, { exitCode: 0 });
      return result;
    }
    return setup();
    return null;
  }
  if (cmd === "update") { await runUpdate(); return null; }
  if (cmd === "webui") { await runWebui(); return null; }
  if (cmd === "install") { await runInstall(); return null; }
  return null;
}
