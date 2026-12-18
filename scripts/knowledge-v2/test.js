#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fingerprintReferenceKit,
  gitBaseline,
  projectRoot,
  sourceFingerprint,
} from "./baseline.js";
import { assertPathOutsideUserData, runTasks } from "../lib/task-runner.js";

const defaultTestRoot = resolve(projectRoot, "test/knowledge-v2");
const performanceTestRoot = resolve(projectRoot, "test/knowledge-v2-performance");
export const DEFAULT_KNOWLEDGE_WORKERS = 4;

function knowledgeError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function realPathOrParent(target) {
  try {
    return realpathSync(target);
  } catch {
    return realpathSync(dirname(target));
  }
}

export function assertIsolatedHome(zYMAIL_HOME, realHome = resolve(homedir(), ".zymail")) {
  if (!zYMAIL_HOME || !resolve(zYMAIL_HOME).startsWith(sep)) {
    throw knowledgeError("KNOWLEDGE_V2_HOME_NOT_ABSOLUTE", "ZYMAIL_HOME must be an absolute isolated path");
  }
  const actual = realPathOrParent(resolve(zYMAIL_HOME));
  const forbidden = realPathOrParent(resolve(realHome));
  if (actual === forbidden || actual.startsWith(`${forbidden}${sep}`)) {
    throw knowledgeError("KNOWLEDGE_V2_HOME_NOT_ISOLATED", "Refusing to run with the real user data root");
  }
  return actual;
}

export function collectTestFiles(testRoot = defaultTestRoot, { performance = false } = {}) {
  const pattern = performance ? /^T\d{2}\.performance\.test\.js$/ : /^T\d{2}\.test\.js$/;
  try {
    return readdirSync(testRoot)
      .filter((name) => pattern.test(name))
      .sort()
      .map((name) => resolve(testRoot, name));
  } catch {
    return [];
  }
}

export function parseTapSummary(output) {
  const value = (name) => Number(
    new RegExp(`^# ${name} (\\d+)$`, "m").exec(output)?.[1]
    || new RegExp(`^# skipped (\\d+)$`, "m").exec(output)?.[1]
    || 0,
  );
  return {
    tests: value("tests"),
    pass: value("pass"),
    fail: value("fail"),
    skip: value("skip"),
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function parseArgs(argv) {
  const taskIdIndex = argv.indexOf("--task-id");
  const outputIndex = argv.indexOf("--output");
  return {
    taskId: taskIdIndex >= 0 ? argv[taskIdIndex + 1] : null,
    performance: argv.includes("--performance"),
    ...(outputIndex >= 0 ? { artifactsRoot: resolve(argv[outputIndex + 1]) } : {}),
  };
}

export async function runKnowledgeTests({
  testRoot = null,
  artifactsRoot = null,
  performance = false,
  taskId = null,
  run = runTasks,
  env = process.env,
  concurrency = Number(env.ZYMAIL_KNOWLEDGE_TEST_WORKERS ?? DEFAULT_KNOWLEDGE_WORKERS),
} = {}) {
  const selectedRoot = testRoot ?? (performance ? performanceTestRoot : defaultTestRoot);
  const files = collectTestFiles(selectedRoot, { performance });
  if (files.length === 0) {
    throw knowledgeError("KNOWLEDGE_V2_TESTS_MISSING", `No knowledge V2 tests found in ${selectedRoot}`);
  }

  const displayFiles = files.map((value) => (
    value.startsWith(`${projectRoot}${sep}`) ? value.slice(projectRoot.length + 1) : value
  ));
  const startedAt = new Date().toISOString();
  const outputRoot = artifactsRoot ?? mkdtempSync(resolve(tmpdir(), "zymail-knowledge-v2-evidence-"));
  assertPathOutsideUserData(outputRoot, env, "Knowledge V2 evidence root");
  const logRoot = taskId ? resolve(outputRoot, taskId)
    : resolve(outputRoot, performance ? "performance-suite" : "test-suite");
  assertPathOutsideUserData(logRoot, env, "Knowledge V2 log root");
  mkdirSync(logRoot, { recursive: true });
  const tasks = files.map((file) => ({
    name: file.startsWith(`${projectRoot}${sep}`) ? file.slice(projectRoot.length + 1) : file,
    command: process.execPath,
    args: ["--test", "--test-reporter=tap", file],
    cwd: projectRoot,
  }));
  const commands = tasks.map((task) => (
    [task.command, ...task.args].map(value => JSON.stringify(String(value))).join(" ")
  ));
  const results = await run(tasks, {
    output: resolve(logRoot, "runs"),
    concurrency,
    isolated: true,
    env,
    log: () => {},
  });
  const summaries = results.map((result) => {
    let output = "";
    try { output = readFileSync(result.log_path, "utf8"); } catch { /* runTasks retains the error in the result */ }
    return parseTapSummary(output);
  });
  const output = results.map((result, index) => {
    let text = "";
    try { text = readFileSync(result.log_path, "utf8"); } catch { /* missing log is represented below */ }
    return `# ${tasks[index].name}\n# exit_code ${result.exit_code}\n${text}`;
  }).join("\n");
  const summary = Object.fromEntries(Object.keys(summaries[0] ?? {
    tests: 0, pass: 0, fail: 0, skip: 0,
  }).map((key) => [key, summaries.reduce((total, row) => total + row[key], 0)]));
  const logPath = resolve(logRoot, "test.log");
  writeFileSync(logPath, output);

  const failed = results.find((result) => result.exit_code !== 0);
  if (failed || summary.fail > 0) {
    throw knowledgeError("KNOWLEDGE_V2_TESTS_FAILED", "Knowledge V2 task tests failed", { logPath });
  }
  if (summary.tests === 0 || (summary.pass === 0 && summary.skip > 0)) {
    throw knowledgeError("KNOWLEDGE_V2_TESTS_ALL_SKIPPED", "Knowledge V2 acceptance requires at least one executed assertion", { logPath });
  }

  const runs = results.map((result, index) => ({
    file: displayFiles[index],
    exit_code: result.exit_code,
    duration_s: result.duration_s,
    log_path: result.log_path,
    environment: result.environment ?? null,
  }));
  const zyMailHomes = runs
    .map(run => run.environment?.zYMAIL_HOME)
    .filter(Boolean);
  const command = commands.length === 1
    ? commands[0]
    : `${commands.length} isolated per-file commands; see commands`;
  const resultPath = resolve(logRoot, "result.json");
  writeJson(resultPath, {
    task_id: taskId,
    performance,
    source_sha: gitBaseline().commit,
    source_fingerprint: sourceFingerprint(),
    reference_kit_fingerprint: fingerprintReferenceKit(),
    branch: gitBaseline().branch,
    command,
    commands,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    exit_code: 0,
    assertions: summary,
    zYMAIL_HOME: zyMailHomes.length === 1 ? zyMailHomes[0] : null,
    zYMAIL_HOMES: zyMailHomes,
    isolation: "per-file",
    workers: Math.min(concurrency, files.length),
    files: displayFiles,
    runs,
    real_user_data_root_touched: false,
    artifact_hashes: { "test.log": `sha256:${sha256(output)}` },
    remaining: [],
  });
  return {
    command,
    summary,
    logPath,
    resultPath,
    zYMAIL_HOME: zyMailHomes.length === 1 ? zyMailHomes[0] : null,
    workers: Math.min(concurrency, files.length),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await runKnowledgeTests(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error?.stack || error);
    if (error.logPath) console.error(`Test log: ${error.logPath}`);
    process.exitCode = error?.code === "KNOWLEDGE_V2_TESTS_FAILED" ? 1 : 2;
  }
}
