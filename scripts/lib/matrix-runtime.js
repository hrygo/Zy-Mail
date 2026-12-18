import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isolatedEnvironment } from "./task-runner.js";

const hashFile = path => `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const conflict = message => { throw new Error(`MATRIX_RUNTIME_CONFLICT: ${message}`); };

// Hash bytes and executable bits, following only links within this run's seed.
// Copies dereference those links so no case can write into another case.
function runtimeHash(root) {
  const hash = createHash("sha256");
  const base = realpathSync(root);
  function visit(directory, ancestors = new Set()) {
    const real = realpathSync(directory);
    if (ancestors.has(real)) conflict("cyclic runtime directory");
    const next = new Set([...ancestors, real]);
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const target = realpathSync(path);
      if (target !== base && !target.startsWith(`${base}${sep}`)) conflict("runtime link escapes seed");
      const stat = statSync(path);
      const key = relative(root, path).split(sep).join("/");
      if (stat.isDirectory()) {
        hash.update(JSON.stringify(["directory", key]));
        visit(path, next);
      } else if (stat.isFile()) {
        hash.update(JSON.stringify(["file", key, stat.mode & 0o111, stat.size]));
        hash.update(readFileSync(path));
      } else conflict("non-regular runtime entry");
    }
  }
  visit(root);
  return `sha256:${hash.digest("hex")}`;
}

const TRANSPORT_FAILURE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network aborted|network timeout/i;

/**
 * Install one artifact into an isolated prefix, retrying a transport failure.
 *
 * The matrix installs every supported source version, and a gate that runs it
 * beside the rest of the suite competes for the same registry. A timeout under
 * that load says nothing about the artifact; the third consecutive failure does,
 * and is rethrown unchanged. The timeout grows per attempt, because a busy
 * registry is the usual cause and repeating the same 120 s would repeat it.
 */
function installArtifact(artifact, stageDir, env) {
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
      ["install", "--prefix", stageDir, "--omit=dev", "--ignore-scripts",
        "--no-audit", "--no-fund", artifact],
      { env, encoding: "utf8", timeout: 120_000 + (attempt - 1) * 60_000, shell: process.platform === "win32" });
    if (!result.error && result.status === 0) return;
    const diagnostic = `${result.error?.message ?? ""}${result.stderr ?? ""}`;
    if (attempt >= 3 || !TRANSPORT_FAILURE.test(diagnostic)) {
      conflict(`npm preparation failed: ${result.error?.message ?? result.stderr?.slice(-1600)}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
  }
}

/** Per-invocation real npm install, never a cached successful test result. */
export async function prepareMatrixRuntime({ artifact, output, packageHash, npmCacheSeed, install } = {}) {
  const actualHash = hashFile(artifact);
  if (packageHash && actualHash !== packageHash) conflict("artifact identity changed");
  const stageDir = resolve(output, "installed");
  mkdirSync(stageDir, { recursive: true });
  const env = isolatedEnvironment(join(output, "environment"), process.env);
  if (npmCacheSeed) {
    const contentCache = join(resolve(npmCacheSeed), "_cacache");
    if (!existsSync(contentCache) || !statSync(contentCache).isDirectory()) {
      conflict("npm cache seed is missing _cacache");
    }
    // npm's content cache is reusable by identity. The installation below is
    // still a real install and its output tree is always recomputed and hashed.
    cpSync(contentCache, join(env.npm_config_cache, "_cacache"), {
      recursive: true, force: false, errorOnExist: true,
    });
    env.npm_config_offline = "true";
  }
  if (install) await install({ artifact, stageDir, env });
  else installArtifact(artifact, stageDir, env);
  if (hashFile(artifact) !== actualHash) conflict("artifact changed during preparation");
  const packageRoot = join(stageDir, "node_modules", "zymail");
  statSync(join(packageRoot, "package.json"));
  return { stageDir, packageRoot, package_sha256: actualHash, runtime_sha256: runtimeHash(stageDir) };
}

export function copyMatrixRuntime({ seed, stageDir }) {
  const destination = resolve(stageDir);
  const source = resolve(seed.stageDir);
  if (destination === source || destination.startsWith(`${source}${sep}`)) conflict("copy overlaps seed");
  if (runtimeHash(source) !== seed.runtime_sha256) conflict("prepared content changed");
  function copy(directory, target) {
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(directory)) {
      const from = join(directory, name);
      const to = join(target, name);
      const stat = statSync(from);
      if (stat.isDirectory()) copy(from, to);
      else {
        copyFileSync(from, to, constants.COPYFILE_EXCL);
        chmodSync(to, stat.mode & 0o777);
      }
    }
  }
  copy(source, destination);
  if (runtimeHash(destination) !== seed.runtime_sha256) conflict("runtime copy does not match prepared content");
}
