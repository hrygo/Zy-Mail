import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTasks } from "./lib/task-runner.js";
import { discoverTestFiles } from "./lib/test-discovery.js";
import { DEFAULT_NODE_WORKERS, scheduleTestFiles } from "./lib/test-scheduler.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testFiles = discoverTestFiles(projectRoot, { includeUntracked: true });
const scheduledTestFiles = scheduleTestFiles(testFiles);
const local = process.argv.includes("--local");
if (process.argv.slice(2).some(arg => arg !== "--local")) throw new Error("Unknown test-runner argument");
const output = mkdtempSync(join(tmpdir(), "zymail-node-tests-"));
const concurrency = Number(process.env.ZYMAIL_TEST_WORKERS ?? DEFAULT_NODE_WORKERS);
const executable = chromium.executablePath();
const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH
  ?? executable.split(/[/\\](?:chromium|chromium_headless_shell)-/)[0] };
const task = file => ({ name: file, command: process.execPath, cwd: projectRoot,
  args: ["--test", "--test-reporter=tap", "--experimental-test-module-mocks", file] });
// Packaging writes shared build output and requires committed release inputs.
// It remains mandatory in test:node / verify, after all parallel readers.
const packaging = scheduledTestFiles.filter(file => file === "test/release-package.test.js");
const start = Date.now();
const results = await runTasks(scheduledTestFiles.filter(file => !packaging.includes(file)).map(task),
  { output: join(output, "functional"), concurrency, isolated: true, env });
if (!local) results.push(...await runTasks(packaging.map(task),
  { output: join(output, "packaging"), concurrency: 1, isolated: true, env }));
const failures = results.filter(row => row.exit_code !== 0);
writeFileSync(join(output, "results.json"), JSON.stringify({
  mode: local ? "local" : "full", duration_s: (Date.now() - start) / 1000,
  release_only: local ? packaging : [], results,
}, null, 2));
const evidence = failures.length ? `evidence: ${output}` : "evidence cleaned";
console.log(`Node files: ${results.length - failures.length}/${results.length} passed; ${evidence}`);
if (failures.length === 0) rmSync(output, { recursive: true, force: true });
process.exitCode = failures[0]?.exit_code ?? 0;
