import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { safeMember } from "./coremail-forge-archive.js";
import { CoremailForgeError, readBoundedFile, requireCondition, safeName, sha256 } from "./coremail-forge-common.js";

const CHANGED = "MANAGED_INSTALLED_RUNTIME_CHANGED";
const NPM_MANIFEST = /^(node_modules\/(?:@[^/]+\/)?[^/]+)\/package\.json$/u;
const NPM_BIN_PATH = /^[A-Za-z0-9_@.+\/-]+$/u;
const REFERENCE_TARGET = "../coremail-launcher-template/bin/cli.js";
const MAX_SHIM_BYTES = 4096;

// SHA-256 of complete npm/cmd-shim outputs for the reference target and
// `#!/usr/bin/env node`. Checked against cmd-shim 6.0.3, 7.0.0, 8.0.0 and 9.0.0–9.0.2.
const SHIM_HASHES = new Map([
  ["", ["a18940a657bab8a98bd66fa1449712ff33ffeab25835601517200cc81f60a9a9",
    "3c10e901f0f6bef0a7838b1652e4fe5da1c510f68519eea0b94006a4320b4602"]],
  [".cmd", ["632cc56aa04c48401f3887391b5b8d0686e8e3d3130ae9ffb51dba87ed1835fd",
    "233e458acab5415b539931fc79f2bfb99a667ee8681317d45be59d56107a36d2"]],
  [".ps1", ["a3b181e9aae1690dfb5a5ae8360a3373f66954588b3623fe13e4ef10133a0d81"]],
]);

async function readSignedFile(directory, path, expected) {
  const data = await readBoundedFile(join(directory, path));
  requireCondition(data.length === expected.bytes && sha256(data) === expected.sha256, CHANGED);
  return data;
}

function declarations(pkg) {
  if (typeof pkg.bin === "string" && typeof pkg.name === "string") return [[pkg.name.split("/").at(-1), pkg.bin]];
  if (pkg.bin && typeof pkg.bin === "object" && !Array.isArray(pkg.bin)) return Object.entries(pkg.bin);
  return [];
}

async function signedBinTargets(directory, files, aliases, signal) {
  const targets = new Map();
  for (const [path, expected] of files) {
    const packageRoot = NPM_MANIFEST.exec(path)?.[1];
    if (!packageRoot) continue;
    signal?.throwIfAborted();
    const pkg = JSON.parse(await readSignedFile(directory, path, expected));
    for (const [alias, entry] of declarations(pkg)) {
      if (!aliases.has(alias) || typeof entry !== "string") continue;
      const relative = entry.replace(/^\.\//u, "");
      const target = `${packageRoot}/${relative}`;
      requireCondition(NPM_BIN_PATH.test(target) && safeMember(target) && files.has(target)
        && (!targets.has(alias) || targets.get(alias) === target), CHANGED);
      targets.set(alias, target);
    }
  }
  return targets;
}

function matchesShim(bytes, suffix, relative) {
  const target = suffix === ".cmd" ? relative.replaceAll("/", "\\") : relative;
  const reference = suffix === ".cmd" ? REFERENCE_TARGET.replaceAll("/", "\\") : REFERENCE_TARGET;
  // Latin-1 preserves every byte. The round trip binds every path occurrence
  // to the signed entry, including both branches of the PowerShell launcher.
  const original = bytes.toString("latin1");
  const canonical = original.replaceAll(target, reference);
  return canonical.replaceAll(reference, target) === original
    && SHIM_HASHES.get(suffix).includes(sha256(Buffer.from(canonical, "latin1")));
}

/** Validate npm's Windows triplets against the authenticated top-level bin declarations. */
export async function verifyWindowsNpmBins(directory, path, files, signal) {
  try {
    signal?.throwIfAborted();
    const aliases = new Set();
    for await (const entry of await opendir(path)) {
      signal?.throwIfAborted();
      const alias = entry.name.replace(/\.(cmd|ps1)$/u, "");
      requireCondition(entry.isFile() && safeName(alias), CHANGED);
      aliases.add(alias);
      requireCondition(aliases.size <= files.size, CHANGED);
    }
    if (!aliases.size) return;

    const targets = await signedBinTargets(directory, files, aliases, signal);
    for (const alias of aliases) {
      signal?.throwIfAborted();
      const target = targets.get(alias);
      requireCondition(target, CHANGED);
      const script = await readSignedFile(directory, target, files.get(target));
      const lineEnd = script.indexOf(0x0a);
      const firstLine = lineEnd < 0 ? script : script.subarray(0, lineEnd);
      requireCondition(/^#!\/usr\/bin\/env node\r?$/u.test(firstLine.toString("latin1")), CHANGED);
      const relative = `../${target.slice("node_modules/".length)}`;
      for (const suffix of SHIM_HASHES.keys()) {
        const wrapper = join(path, alias + suffix);
        const info = await lstat(wrapper);
        requireCondition(info.isFile() && info.nlink === 1, CHANGED);
        requireCondition(matchesShim(await readBoundedFile(wrapper, MAX_SHIM_BYTES), suffix, relative), CHANGED);
      }
    }
    signal?.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    throw new CoremailForgeError(CHANGED);
  }
}
