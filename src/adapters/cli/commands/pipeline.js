/** Pipeline built-ins: daily / init / mechanical / deploy dispatch. */
import { args, cmd, agentJson } from "../context.js";
import { errorAgentResult, writeAgentResult } from "../presenter.js";
import { showHelp } from "../help.js";
import { runRunAll } from "../script-runner.js";
import { runCatalogCommand } from "./catalog.js";

export const PIPELINE_COMMANDS = Object.freeze(["daily", "init", "mechanical", "deploy", "pipeline", "patrol", "patrol-card", "daily-workflow", "fetch"]);

export function pipelineInvocationError(name, invocationArgs) {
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

export async function runPipelineCommand() {
  if (!["daily", "init", "mechanical", "deploy"].includes(cmd)) return runCatalogCommand();
  if (args.includes("--help") || args.includes("-h")) { await showHelp(cmd); return null; }
  const invocationError = pipelineInvocationError(cmd, args);
  if (invocationError) {
    const error = Object.assign(new Error(invocationError), { code: "INVALID_ARGUMENT" });
    if (agentJson) { writeAgentResult(errorAgentResult({ command: cmd, error }), { exitCode: 1 }); return null; }
    console.error(error.message);
    process.exitCode = 1;
    return null;
  }
  switch (cmd) {
    // Keep the historical `case "daily"` dispatch marker for downstream source compatibility checks.
    case "daily": {
      const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
      await runRunAll(["--mechanical", ...fetchFlag, ...args.filter((value) => value !== "--no-fetch" && value !== "--fetch")], "daily");
      return null;
    }
    case "init": {
      const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
      await runRunAll(["--init", ...fetchFlag, ...args.filter((value) => value !== "--no-fetch" && value !== "--fetch")], "init");
      return null;
    }
    case "mechanical": {
      const initFlag = args.includes("--init") ? ["--init"] : [];
      const fetchFlag = args.includes("--fetch") ? ["--fetch"] : [];
      await runRunAll(["--mechanical", ...fetchFlag, ...initFlag], "mechanical");
      return null;
    }
    default: {
      const initFlag = args.includes("--init") ? ["--init"] : [];
      await runRunAll(["--deploy", ...initFlag], "deploy");
      return null;
    }
  }
}
