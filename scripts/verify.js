#!/usr/bin/env node
/**
 * verify.js — Unified verification gate.
 * Executes:
 *  1. Import and type checks
 *  2. Skill/contracts and behavior gates
 *  3. Full test suite (Node + WebUI)
 *  4. WebUI/docs builds
 *  5. Release package build and isolated verification
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { assertReleaseBuildOutput } from "./build-release.js";
import { runTasks } from "./lib/task-runner.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const spawnShell = process.platform === "win32";
const internalReleaseConfig = join(projectRoot, "config", "internal-release.yaml");

const G = "\x1b[32m";
const C = "\x1b[36m";
const B = "\x1b[1m";
const RED = "\x1b[31m";
const R = "\x1b[0m";

const steps = [
  {
    name: "Module imports check",
    command: process.execPath,
    args: ["scripts/check-imports.js"],
  },
  {
    name: "Type check (tsc --noEmit)",
    command: npmCmd,
    args: ["run", "typecheck"],
  },
  {
    name: "Generated Skill command reference",
    command: process.execPath,
    args: ["scripts/generate-command-reference.js", "--check"],
  },
  {
    name: "Skill and contract release gate",
    command: process.execPath,
    args: ["scripts/validate-skill.js"],
  },
  {
    // The static upgrade-window gate enumerates the frozen source denominator
    // and compares it with the generated executable policy before anything
    // that consumes the policy runs. It never invokes the capacity benchmark.
    name: "Upgrade window static gate",
    command: process.execPath,
    args: ["scripts/verify-upgrade-window.js"],
  },
  {
    // The upgrade boundary ships to users and states which schema this
    // release is at. It drifted fourteen migrations behind once already, so it
    // is compared against what actually ships rather than trusted.
    name: "Upgrade boundary freshness",
    command: process.execPath,
    args: ["scripts/validate-schema-boundary.js"],
  },
  {
    // The storage claim, checked the way it can actually fail: count the seven
    // knowledge tables and the fifty-one ordinary ones, then run the real
    // entry points (search, export, context, attachment read, doctor) and
    // count again. A lazy initialiser that rebuilds an FTS index or a metadata
    // table shows up here and nowhere else.
    name: "Knowledge V2 storage gate",
    command: process.execPath,
    args: ["scripts/knowledge-v2/validate.js"],
  },
  {
    // T00-T29's acceptance suites. They are not part of `test:all` (which
    // predates them), so they are named here rather than assumed.
    name: "Knowledge V2 acceptance suite",
    command: npmCmd,
    args: ["run", "test:knowledge-v2"],
  },
  {
    // The dist gate proves the six published artifacts are intact. It runs
    // after packaging, so it cannot see a source file that was never packaged.
    // An untracked runtime module that is reachable from `bin/` used to yield a
    // release that built cleanly and failed on first import once installed.
    name: "Release source closure",
    command: process.execPath,
    args: ["scripts/validate-release-closure.js"],
  },
  {
    name: "Behavior safety evaluation",
    command: process.execPath,
    args: ["scripts/run-behavior-eval.js"],
  },
  {
    // These are the evidence behind the capability matrix and the paired
    // efficiency matrix. They were not gated, which is how three drifts
    // between the argv stub and the product survived: each one stopped a goal
    // at an early guard, so the argv after it went unaudited while the report
    // still read clean. Thirty-six seconds is a fair price for that.
    name: "Agent entry acceptance probes",
    command: process.execPath,
    args: ["scripts/run-probes.js"],
  },
  {
    name: "Full test suite (Node + WebUI)",
    command: npmCmd,
    args: ["run", "test:all"],
  },
  {
    name: "WebUI production build",
    command: npmCmd,
    args: ["run", "webui:build"],
    nodeEnv: "production",
  },
  {
    name: "Documentation static site build",
    command: npmCmd,
    args: ["run", "docs:build"],
  },
  {
    name: "Release package build",
    command: process.execPath,
    args: ["scripts/build-release.js", "--skip-verify", ...(existsSync(internalReleaseConfig) ? [] : ["--skip-internal-config"])],
    nodeEnv: "production",
  },
  {
    // U08: the static window gate above only enumerates the denominator.
    // After the real artifacts exist, run every expected source through the
    // actual target package's install engine. This step calls the matrix
    // script directly (never `npm run verify`): the matrix must not call
    // back into verify, so no recursion is possible.
    name: "Upgrade matrix (actual-package sources)",
    command: process.execPath,
    args: ["scripts/run-upgrade-matrix-step.js"],
    nodeEnv: "production",
  },
  {
    name: "Release package verification",
    command: process.execPath,
    args: ["scripts/verify-release.js"],
    nodeEnv: "production",
  },
];

export async function runVerification({
  spawn, run, log = console.log, error = console.error, skipInternalConfig = false,
  distDir = spawn || run ? null : join(projectRoot, "dist"),
} = {}) {
  log(`\n${B}${C}=== Zy-Mail Verification Gate ===${R}\n`);
  const startTime = Date.now();
  const output = mkdtempSync(join(tmpdir(), "zymail-full-verify-"));
  const results = [];
  const save = exitCode => {
    const duration = (Date.now() - startTime) / 1000;
    writeFileSync(join(output, "results.json"), JSON.stringify({
      duration_s: duration, exit_code: exitCode, expected_gates: steps.length, results,
    }, null, 2));
    return duration;
  };
  // Injected runners can use an isolated dist fixture for the filesystem preflight.
  if (distDir) {
    try {
      const { name } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
      assertReleaseBuildOutput({ distDir, packageName: name, allowLaunchers: true });
    } catch (failure) {
      const name = "Release output preflight";
      results.push({ name, exit_code: 1, error: failure.message });
      save(1);
      error(`\n${RED}✗ Verification failed: ${name}${R}\n${failure.message}\nReport: ${output}\n`);
      return { exit_code: 1, failed_step: name, output };
    }
  }
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH
    ?? chromium.executablePath().split(/[/\\](?:chromium|chromium_headless_shell)-/)[0] };
  // Static contracts precede their consumers. All functional readers finish
  // before shared WebUI/package writers. Final gates read the same immutable
  // artifacts, with separate environments and output directories.
  const build = steps[14];
  const buildArgs = skipInternalConfig && !build.args.includes("--skip-internal-config")
    ? [...build.args, "--skip-internal-config"] : build.args;
  const groups = [steps.slice(0, 7), steps.slice(7, 12), steps.slice(12, 14),
    [{ ...build, args: buildArgs }], steps.slice(15)];
  const execute = run ?? (spawn ? async tasks => tasks.map(task => {
    const result = spawn(task.command, task.args, {
      cwd: projectRoot, stdio: "inherit", env: { ...env, ...(task.nodeEnv ? { NODE_ENV: task.nodeEnv } : {}) },
      shell: task.command === npmCmd ? spawnShell : false,
    });
    return { name: task.name, exit_code: result.error ? 1 : result.status ?? 1,
      ...(result.error ? { error: result.error.message } : {}) };
  }) : runTasks);
  for (const [index, group] of groups.entries()) {
    const rows = await execute(group.map(step => ({ ...step, cwd: projectRoot })), {
      output: join(output, `phase-${index}`), concurrency: 4, isolated: true, env, log,
    });
    results.push(...rows);
    const failed = rows.find(row => row.exit_code !== 0);
    if (failed) {
      save(failed.exit_code);
      error(`\n${RED}✗ Verification failed: ${failed.name}${R}; report: ${output}\n`);
      return { exit_code: failed.exit_code, failed_step: failed.name, output };
    }
  }
  const duration = save(0);
  log(`${B}${G}=== ${results.length}/${steps.length} verification checks passed in ${duration.toFixed(2)}s ===${R}; evidence cleaned\n`);
  rmSync(output, { recursive: true, force: true });
  return { exit_code: 0, output };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = (await runVerification({
    skipInternalConfig: process.argv.includes("--skip-internal-config"),
  })).exit_code;
}
