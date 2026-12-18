#!/usr/bin/env node
/**
 * Fail-fast release preflight gate (~2s).
 *
 * Verifies dist/ output boundaries, upgrade-window/schema consistency,
 * release version carriers, and release-private source facts before
 * committing or running the full `npm run verify` gate.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertReleaseBuildOutput } from "./build-release.js";
import { validateReleaseSourceFacts } from "./release-private.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const allowDirty = process.argv.includes("--allow-dirty");

function runStep(name, command, args) {
  const started = Date.now();
  execFileSync(command, args, { cwd: ROOT, stdio: "inherit" });
  return { name, ok: true, duration_ms: Date.now() - started };
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), "utf8"));
}

function main() {
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const plugin = readJson("packages/dsh-mail/package.json");
  const notes = readFileSync(join(ROOT, "docs/RELEASE_NOTES.md"), "utf8");

  const checks = [];
  const distDir = join(ROOT, "dist");
  if (existsSync(distDir)) {
    assertReleaseBuildOutput({ distDir, packageName: pkg.name, allowLaunchers: true });
    checks.push({ name: "dist preflight", ok: true });
  } else {
    checks.push({ name: "dist preflight", ok: true, skipped: "dist absent" });
  }

  validateReleaseSourceFacts({ application: pkg, lock, plugin, notes });
  checks.push({ name: "release source facts", ok: true });

  checks.push(runStep("verify-upgrade-window", process.execPath, [join(ROOT, "scripts/verify-upgrade-window.js")]));
  checks.push(runStep("validate-schema-boundary", process.execPath, [join(ROOT, "scripts/validate-schema-boundary.js")]));
  checks.push(runStep("release-version-consistency", process.execPath, ["--test", join(ROOT, "test/release-version-consistency.test.js")]));
  checks.push(runStep("upgrade-matrix window gate", process.execPath, ["--test", "--test-name-pattern=window gate", join(ROOT, "test/upgrade-matrix.test.js")]));

  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).trim();
  const gitClean = dirty.length === 0;
  if (!gitClean && !allowDirty) {
    process.stdout.write(`${JSON.stringify({ ok: false, version: pkg.version, git_clean: false, checks, error: "RELEASE_SOURCE_DIRTY" }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`${JSON.stringify({ ok: true, version: pkg.version, git_clean: gitClean, checks }, null, 2)}\n`);
}

main();
