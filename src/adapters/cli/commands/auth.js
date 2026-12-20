/** Auth/session built-ins: login (browser-only + native app handoff) and session commands. */
import { args, cmd, agentJson } from "../context.js";
import { errorAgentResult, writeAgentResult, createAgentResult } from "../presenter.js";
import { showHelp } from "../help.js";
import { runNativeLoginHandoff, runScript } from "../script-runner.js";
import { invocationSideEffects } from "../side-effects.js";

export const AUTH_COMMANDS = Object.freeze(["login", "identity", "keepalive", "webui-sync"]);

export async function runAuthCommand() {
  if (args.includes("--help") || args.includes("-h")) {
    await showHelp(cmd, args.find((value) => !value.startsWith("-")) ?? null);
    return null;
  }
  if (cmd === "login" && agentJson && args.includes("--browser-only")) {
    const { formatLoginError, runInteractiveLogin } = await import("../../../auth/login.js");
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
    return null;
  }
  if (cmd === "login" && agentJson) {
    const handled = await runNativeLoginHandoff(args);
    if (!handled) await runScript(cmd, args);
    return null;
  }
  return runScript(cmd, args);
}
