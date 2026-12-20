/** Default dispatch for catalog-driven commands: help interception + script runner. */
import { args, cmd } from "../context.js";
import { showHelp } from "../help.js";
import { runScript } from "../script-runner.js";

export async function runCatalogCommand() {
  if (args.includes("--help") || args.includes("-h")) {
    return showHelp(cmd, args.find((value) => !value.startsWith("-")) ?? null);
  }
  return runScript(cmd, args);
}
