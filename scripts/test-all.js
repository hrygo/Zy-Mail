#!/usr/bin/env node
/**
 * test-all.js — Run complete Node and WebUI suites in isolated processes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { runTasks } from "./lib/task-runner.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
export async function runAllTests({ run = runTasks, log = console.log } = {}) {
  const output = mkdtempSync(join(tmpdir(), "zymail-all-tests-"));
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH
    ?? chromium.executablePath().split(/[/\\](?:chromium|chromium_headless_shell)-/)[0] };
  const results = await run([
    { name: "Complete Node suite", command: npmCmd, args: ["run", "test:node"], cwd: projectRoot },
    { name: "Complete WebUI suite", command: npmCmd,
      args: ["run", "webui:test", "--", "--maxWorkers=2"], cwd: projectRoot },
  ], { output, concurrency: 2, isolated: true, env, log });
  const exitCode = results.find(row => row.exit_code !== 0)?.exit_code ?? 0;
  writeFileSync(join(output, "results.json"), JSON.stringify({ exit_code: exitCode, results }, null, 2));
  const verdict = exitCode ? "FAIL" : "PASS";
  const evidence = exitCode ? `evidence: ${output}` : "evidence cleaned";
  log(`${verdict} complete test suites; ${evidence}`);
  if (!exitCode) rmSync(output, { recursive: true, force: true });
  return { exit_code: exitCode, output };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = (await runAllTests()).exit_code;
