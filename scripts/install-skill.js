#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cleanupEmptyUpgradeBackups, convergeAgentEntry } from "../src/install/entry.js";
import { preferredDshNodePath } from "../src/install/process.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);

function refuse(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const VALUE_FLAGS = new Set(["--profile", "--zy-mail-root", "--node-path", "--home", "--dsh-home"]);
const BOOLEAN_FLAGS = new Set(["--replace-profile", "--if-needed"]);
const values = new Map();
const flags = new Set();

for (let index = 0; index < args.length; index += 1) {
  const raw = args[index];
  const equals = raw.indexOf("=");
  const flag = raw.startsWith("--") && equals > 0 ? raw.slice(0, equals) : raw;
  if (BOOLEAN_FLAGS.has(flag)) {
    if (equals > 0) refuse(`${flag} does not take a value`);
    if (flags.has(flag)) refuse(`${flag} may be specified only once`);
    flags.add(flag);
    continue;
  }
  if (!VALUE_FLAGS.has(flag)) {
    if (["--actor", "--mcp-command", "--mcp-permission-profile", "--import-root"]
      .some((removed) => raw === removed || raw.startsWith(`${removed}=`))) {
      refuse(`${flag} is no longer supported: this product installs the cli Skill and registers no host entry`);
    }
    refuse(`unknown option: ${raw}`);
  }
  if (values.has(flag)) refuse(`${flag} may be specified only once`);
  let value = equals > 0 ? raw.slice(equals + 1) : args[index + 1];
  if (equals < 0) index += 1;
  if (typeof value !== "string" || value.trim() === "" || (equals < 0 && value.startsWith("--"))) {
    refuse(`${flag} requires a value`);
  }
  values.set(flag, value);
}

const profile = values.get("--profile") ?? "cli";
if (profile !== "cli") refuse("--profile must be cli");

function absolutePathOption(flag) {
  const value = values.get(flag);
  if (value === undefined) return null;
  if (!isAbsolute(value)) refuse(`${flag} must be an absolute path`);
  return resolve(value);
}

function requireDirectory(path, label) {
  try {
    if (statSync(path).isDirectory()) return;
  } catch { /* report the stable contract error below */ }
  refuse(`${label} is not a readable directory: ${path}`);
}

const explicitRoot = absolutePathOption("--zy-mail-root");
const explicitNode = absolutePathOption("--node-path");
const explicitHome = absolutePathOption("--home");
const explicitDshHome = absolutePathOption("--dsh-home");

if (explicitHome) requireDirectory(explicitHome, "--home");

if (explicitRoot) {
  requireDirectory(explicitRoot, "--zy-mail-root");
  for (const relativePath of ["package.json", "packages/dsh-mail/package.json", "bin/zy-mail.js", "skill/SKILL.md"]) {
    if (!existsSync(join(explicitRoot, relativePath))) {
      refuse(`--zy-mail-root is missing ${relativePath}`);
    }
  }
  try {
    const product = JSON.parse(readFileSync(join(explicitRoot, "package.json"), "utf8"));
    const plugin = JSON.parse(readFileSync(join(explicitRoot, "packages", "dsh-mail", "package.json"), "utf8"));
    if (product?.name !== "zymail" || typeof product?.version !== "string" || product.version === ""
        || plugin?.version !== product.version) {
      refuse("--zy-mail-root does not contain a matching Zy-Mail product and dsh-mail bundle");
    }
  } catch (error) {
    if (error?.code === 2) throw error;
    refuse(`--zy-mail-root has an invalid product manifest: ${error.message}`);
  }
}

if (explicitNode) {
  try {
    if (!statSync(explicitNode).isFile()) refuse("--node-path must point to a Node executable");
    accessSync(explicitNode, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  } catch (error) {
    if (error?.code === 2) throw error;
    refuse(`--node-path is not executable: ${explicitNode}`);
  }
  const probe = spawnSync(explicitNode, ["-e", "require('node:sqlite');process.stdout.write('zymail-node-ok')"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (probe.error || probe.status !== 0 || probe.stdout !== "zymail-node-ok") {
    refuse(`--node-path is not a compatible Node runtime: ${explicitNode}`);
  }
}

try {
  const home = explicitHome ?? homedir();
  // The executing bundle is the source of truth. Never prefer an unrelated
  // versioned current link over the App or CLI package this script belongs to.
  const zyMailRoot = explicitRoot ?? root;
  const nodePath = explicitNode ?? preferredDshNodePath();
  // Do not let a host machine's DSH_HOME leak into an explicitly isolated
  // home. Production invocations leave --home unset and keep host discovery.
  const env = explicitHome || explicitDshHome ? {} : null;
  const result = await convergeAgentEntry({
    sourceDir: join(zyMailRoot, "skill"),
    home,
    dshHome: explicitDshHome,
    env,
    zyMailRoot,
    nodePath,
    platform: process.platform,
    validate: true,
    profile: "cli",
    replaceProfile: flags.has("--replace-profile"),
    skipUnchanged: flags.has("--if-needed"),
  });
  const cleanup = cleanupEmptyUpgradeBackups({ home, dshHome: explicitDshHome, env });
  console.log(JSON.stringify({ ...result, cleanup }, null, 2));
} catch (error) {
  // The convergence detail is the answer: it names the stage that failed and
  // the hosts whose rollback did not complete. A stack trace would bury both
  // under the one fact an operator needs, which is that nothing was changed.
  process.stderr.write(`${error?.code || "ENTRY_CONVERGENCE_FAILED"}: ${error?.message || error}\n`);
  if (error?.detail) process.stderr.write(`${JSON.stringify(error.detail, null, 2)}\n`);
  process.exit(1);
}
