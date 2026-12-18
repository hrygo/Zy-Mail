#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { convergeAgentEntry } from "../src/install/entry.js";
import { preferredDshNodePath } from "../src/install/process.js";
import { resolvePlatformPaths } from "../src/platform/paths.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function resolvePreferredZyMailRoot() {
  try {
    const paths = resolvePlatformPaths({
      home: homedir(),
      xdgDataHome: process.env.XDG_DATA_HOME,
      localAppData: process.env.LOCALAPPDATA,
      appData: process.env.APPDATA,
      platform: process.platform,
      zymailHome: process.env.ZYMAIL_HOME,
    });
    const activeRuntime = resolve(paths.currentLink, "node_modules", "zymail");
    const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const runtimePkgPath = join(activeRuntime, "package.json");
    if (
      existsSync(runtimePkgPath)
      && existsSync(join(activeRuntime, "packages", "dsh-mail", "package.json"))
    ) {
      const runtimePkg = JSON.parse(readFileSync(runtimePkgPath, "utf8"));
      if (runtimePkg?.version === rootPkg?.version) return activeRuntime;
    }
  } catch {
    // Fall back to the directory containing this script.
  }
  return root;
}

const args = process.argv.slice(2);

function refuse(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

// The CLI profile is the only supported value. Check whether the flag itself
// was supplied so a missing value cannot silently turn into the default.
const profileArgs = args.flatMap((arg, index) =>
  arg === "--profile" || arg.startsWith("--profile=") ? [{ arg, index }] : []);
if (profileArgs.length > 1) refuse("--profile may be specified only once");
if (profileArgs.length === 1) {
  const { arg, index } = profileArgs[0];
  const profile = arg === "--profile" ? args[index + 1] : arg.slice("--profile=".length);
  if (profile !== "cli") refuse("--profile must be cli");
}
// MCP registration options no longer have an effect; reject even bare flags.
for (const flag of ["--actor", "--mcp-command", "--mcp-permission-profile", "--import-root"]) {
  if (args.some((arg) => arg === flag || arg.startsWith(`${flag}=`))) {
    refuse(`${flag} is no longer supported: this product installs the cli Skill and registers no host entry`);
  }
}

try {
  const result = await convergeAgentEntry({
    sourceDir: resolve(root, "skill"),
    home: homedir(),
    zyMailRoot: resolvePreferredZyMailRoot(),
    nodePath: preferredDshNodePath(),
    platform: process.platform,
    validate: true,
    profile: "cli",
    replaceProfile: args.includes("--replace-profile"),
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // The convergence detail is the answer: it names the stage that failed and
  // the hosts whose rollback did not complete. A stack trace would bury both
  // under the one fact an operator needs, which is that nothing was changed.
  process.stderr.write(`${error?.code || "ENTRY_CONVERGENCE_FAILED"}: ${error?.message || error}\n`);
  if (error?.detail) process.stderr.write(`${JSON.stringify(error.detail, null, 2)}\n`);
  process.exit(1);
}
