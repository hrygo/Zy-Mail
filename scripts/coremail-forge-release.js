#!/usr/bin/env node
import { cwd, env, stdin } from "node:process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  auditForgeTarget, signForgeClosure, TARGETS, verifyForgeClosure,
} from "./lib/coremail-forge-closure.js";
import { buildForgeCompanion } from "./lib/coremail-forge-companion.js";
import { CoremailForgeError, readBoundedFile, readJsonFile, requireCondition } from "./lib/coremail-forge-common.js";
import { createGitHubReleaseSource, lockLatestRelease, stageLockedRelease } from "./lib/coremail-forge-lock.js";

const usage = [
  "Coremail Forge release closure",
  "lock",
  "stage <lock.json> <new-directory>",
  "audit <lock.json> <target-id|target-spec.json> <materials-directory> [--official-trust <trusted-index.json>]",
  "companion <lock.json> <target-id> <materials-directory> <source-commit> <new-output.tgz> [--official-trust <trusted-index.json>]",
  "sign <lock.json> <target-spec.json> <materials-directory> <trusted-public-key.pem> [--official-trust <trusted-index.json>] [--allow-synthetic]",
  "verify <lock.json> <signed-closure.json> <materials-directory> <trusted-public-key.pem> <target-id> [--official-trust <trusted-index.json>] [--allow-synthetic]",
  "",
  "lock/stage use COREMAIL_FORGE_REPOSITORY_URL and GH_TOKEN or GITHUB_TOKEN from the controlled environment.",
  "Online originals require an independent --official-trust JSON with keyId, publicKey (PEM), and channel.",
  "companion packs a same-version, committed source tree. audit and sign consume the resulting descriptor.",
  "sign reads an Ed25519 private key from stdin and matches it to the supplied trusted public key.",
  "audit exits 2 when the selected target has missing or invalid material.",
  `Targets: ${Object.keys(TARGETS).join(", ")}`,
];

function github(signal) {
  return createGitHubReleaseSource({
    repositoryUrl: env.COREMAIL_FORGE_REPOSITORY_URL,
    token: env.GH_TOKEN ?? env.GITHUB_TOKEN,
    signal,
  });
}

async function readPrivateKey() {
  const buffers = [];
  let bytes = 0;
  const limit = 16 * 1024;
  requireCondition(!stdin.isTTY, "CLOSURE_SIGNING_KEY_STDIN_REQUIRED");
  try {
    for await (const chunk of stdin) {
      bytes += chunk.length;
      requireCondition(bytes <= limit, "CLOSURE_SIGNING_KEY_INVALID");
      buffers.push(chunk);
    }
    requireCondition(bytes > 0, "CLOSURE_SIGNING_KEY_STDIN_REQUIRED");
    return Buffer.concat(buffers);
  } finally {
    for (const chunk of buffers) chunk.fill(0);
  }
}

function inputPath(path) {
  requireCondition(typeof path === "string" && path.length > 0 && !path.startsWith("--"), "FORGE_ARGUMENTS_INVALID");
  return resolve(cwd(), path);
}

async function requireIndependentTrust(path, root) {
  const [trustedPath, materials] = await Promise.all([realpath(path), realpath(root)]);
  const rel = relative(materials, trustedPath);
  requireCondition(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel), "TRUST_ANCHOR_INSIDE_MATERIALS");
  return trustedPath;
}

async function run([command, ...rawArguments], signal) {
  let allowSynthetic = false;
  const args = [...rawArguments];
  if (["sign", "verify"].includes(command) && args.at(-1) === "--allow-synthetic") {
    allowSynthetic = true;
    args.pop();
  }
  let officialTrustPath;
  if (["audit", "companion", "sign", "verify"].includes(command) && args.at(-2) === "--official-trust") {
    officialTrustPath = inputPath(args.pop());
    args.pop();
  }
  const counts = new Map([["lock", 0], ["stage", 2], ["audit", 3], ["companion", 5], ["sign", 4], ["verify", 5]]);
  requireCondition(counts.get(command) === args.length, "FORGE_ARGUMENTS_INVALID");
  if (command === "lock") return lockLatestRelease(github(signal));
  const lock = await readJsonFile(inputPath(args[0]));
  if (command === "stage") {
    return stageLockedRelease({ lock, source: github(signal), destination: inputPath(args[1]), signal });
  }
  const root = inputPath(args[2]);
  const officialTrust = officialTrustPath
    ? await readJsonFile(await requireIndependentTrust(officialTrustPath, root), 32 * 1024) : undefined;
  if (command === "audit") {
    const selection = Object.hasOwn(TARGETS, args[1]) ? { target: args[1] } : { spec: await readJsonFile(inputPath(args[1])) };
    return auditForgeTarget({ lock, root, officialTrust, signal, ...selection });
  }
  if (command === "companion") {
    return buildForgeCompanion({
      lock, root, officialTrust, signal, target: args[1], sourceRevision: args[3], output: inputPath(args[4]), cwd: cwd(),
    });
  }
  const publicKey = await readBoundedFile(await requireIndependentTrust(inputPath(args[3]), root), 16 * 1024);
  const document = await readJsonFile(inputPath(args[1]));
  if (command === "verify") {
    return verifyForgeClosure({ lock, envelope: document, root, publicKey, officialTrust, expectedTarget: args[4], allowSynthetic, signal });
  }
  const privateKey = await readPrivateKey();
  try {
    return await signForgeClosure({ lock, spec: document, root, privateKey, publicKey, officialTrust, allowSynthetic, signal });
  } finally {
    privateKey.fill(0);
  }
}

const command = process.argv.slice(2);
if (!command.length || (command.length === 1 && ["--help", "-h"].includes(command[0]))) {
  console.log(usage.join("\n"));
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const result = await run(command, controller.signal);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "blocked") process.exitCode = 2;
  } catch (error) {
    const code = controller.signal.aborted ? "FORGE_CANCELLED"
      : error instanceof CoremailForgeError ? error.code : "FORGE_INPUT_OR_IO_FAILED";
    console.log(JSON.stringify({ schema: "coremail-forge-error-v1", status: "failed", code }));
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
