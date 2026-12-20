#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTasks } from "./lib/task-runner.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = (name, ...args) => ({ name, command: process.execPath, args, cwd: root });
const npm = (name, ...args) => ({ name, command: process.platform === "win32" ? "npm.cmd" : "npm", args, cwd: root });

export const FAST_TASKS = [
  node("Clean architecture imports", "scripts/check-imports.js"),
  // Invoke tsc directly so cancelling the fast stage also stops the compiler on Windows.
  node("Types", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"),
  node("Generated command reference", "scripts/generate-command-reference.js", "--check"),
  node("Skill and contracts", "scripts/validate-skill.js"),
  node("Upgrade window", "scripts/verify-upgrade-window.js"),
  node("Upgrade boundary", "scripts/validate-schema-boundary.js"),
  node("Knowledge storage", "scripts/knowledge-v2/validate.js"),
  node("Release source closure", "scripts/validate-release-closure.js"),
  node("Zero-legacy static gate", "scripts/check-zero-legacy.js"),
];

export const TEST_TASKS = [
  node("Node functional tests", "scripts/test-runner.js", "--local"),
  npm("Knowledge V2 acceptance", "run", "test:knowledge-v2"),
  npm("WebUI tests", "run", "webui:test", "--", "--maxWorkers=2"),
  node("Agent entry probes", "scripts/run-probes.js"),
  node("Behavior safety", "scripts/run-behavior-eval.js"),
];

export const BUILD_TASKS = [
  { ...npm("WebUI production build", "run", "webui:build"), nodeEnv: "production" },
  npm("Documentation build", "run", "docs:build"),
];

async function defaultResolveEnv() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env;
  const { chromium } = await import("playwright-core");
  return {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: chromium.executablePath().split(/[/\\](?:chromium|chromium_headless_shell)-/)[0],
  };
}

export async function runLocalCi({
  run = runTasks,
  log = console.log,
  resolveEnv = defaultResolveEnv,
} = {}) {
  const output = mkdtempSync(join(tmpdir(), "zymail-local-ci-"));
  const allTasks = [...FAST_TASKS, ...TEST_TASKS, ...BUILD_TASKS];
  const start = Date.now();

  const fastResults = await run(FAST_TASKS, {
    output: join(output, "fast"), concurrency: 4, isolated: true, env: process.env, log, stopOnFailure: true,
  });
  const fastFailures = fastResults.filter((row) => row.exit_code !== 0);

  let testResults = [];
  let buildResults = [];
  if (fastFailures.length === 0) {
    const env = await resolveEnv();
    testResults = await run(TEST_TASKS, {
      output: join(output, "test"), concurrency: 4, isolated: true, env, log,
    });
    const testFailures = testResults.filter((row) => row.exit_code !== 0);
    if (testFailures.length === 0) {
      buildResults = await run(BUILD_TASKS, {
        output: join(output, "build"), concurrency: 2, isolated: true, env, log,
      });
    }
  }

  const results = [...fastResults, ...testResults, ...buildResults];
  const executedNames = new Set(results.map((row) => row.name));
  const skipped = allTasks.filter((task) => !executedNames.has(task.name)).map((task) => task.name);
  const duration = (Date.now() - start) / 1000;
  const failures = results.filter((row) => row.exit_code !== 0);
  writeFileSync(join(output, "results.json"), JSON.stringify({
    mode: "local",
    duration_s: duration,
    target_s: 180,
    total_tasks: allTasks.length,
    failed_fast: fastFailures.length > 0,
    skipped,
    results,
    release_only: ["release-package.test.js", "package build", "actual-package source matrix", "release verification"],
  }, null, 2));

  const evidence = failures.length ? `report: ${output}` : "evidence cleaned";
  log(`Local CI: ${results.length - failures.length}/${allTasks.length}; ${duration.toFixed(2)}s; ${evidence}`);
  if (failures.length === 0) rmSync(output, { recursive: true, force: true });
  return {
    exit_code: failures[0]?.exit_code ?? 0,
    failed_fast: fastFailures.length > 0,
    skipped,
    results,
    output,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = (await runLocalCi()).exit_code;
}
