import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { runTasks } from "../scripts/lib/task-runner.js";

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for condition");
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("node scheduling keeps every file and starts known long suites first", async () => {
  const { DEFAULT_NODE_WORKERS, scheduleTestFiles } = await import("../scripts/lib/test-scheduler.js");
  assert.equal(DEFAULT_NODE_WORKERS, 12);
  const files = [
    "test/z-last.test.js",
    "test/agent-eval-harness.test.js",
    "test/a-first.test.js",
    "test/daily-automation-guard.test.js",
    "test/upgrade-service.test.js",
    "test/release-package.test.js",
  ];
  const ordered = scheduleTestFiles(files);
  assert.deepEqual([...ordered].sort(), [...files].sort(), "scheduling must not add or drop files");
  assert.ok(ordered.indexOf("test/upgrade-service.test.js") < ordered.indexOf("test/a-first.test.js"));
  assert.ok(ordered.indexOf("test/daily-automation-guard.test.js") < ordered.indexOf("test/a-first.test.js"));
  assert.ok(ordered.indexOf("test/agent-eval-harness.test.js") < ordered.indexOf("test/z-last.test.js"));
  assert.ok(scheduleTestFiles(["test/z-last.test.js", "test/migration-command.test.js", "test/a-first.test.js"]).indexOf("test/migration-command.test.js") === 0);
  assert.equal(ordered.at(-1), "test/release-package.test.js");
});

test("parallel checks retain every exit status and separate their logs", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-runner-test-"));
  try {
    const results = await runTasks([
      { name: "passes", command: process.execPath, args: ["-e", "console.log('first')"] },
      { name: "fails", command: process.execPath, args: ["-e", "console.error('second');process.exit(7)"] },
      { name: "missing", command: join(output, "missing-command"), args: [] },
    ], { output, concurrency: 2, log: () => {} });
    assert.deepEqual(results.map(row => row.exit_code), [0, 7, 1]);
    assert.match(readFileSync(results[0].log_path, "utf8"), /first/);
    assert.match(readFileSync(results[1].log_path, "utf8"), /second/);
    assert.match(readFileSync(results[2].log_path, "utf8"), /ENOENT/);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("a failing fast gate cancels its running sibling and skips queued work within five seconds", { timeout: 9000 }, async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-fail-fast-"));
  const active = join(output, "active.pid");
  const queued = join(output, "queued");
  const started = performance.now();
  try {
    const results = await runTasks([
      { name: "slow gate", command: process.execPath, args: ["-e", `
        require('node:fs').writeFileSync(${JSON.stringify(active)}, String(process.pid));
        setInterval(() => {}, 1000);
      `] },
      { name: "Skill and contracts", command: process.execPath, args: ["-e", `
        const timer = setInterval(() => {
          if (!require('node:fs').existsSync(${JSON.stringify(active)})) return;
          clearInterval(timer);
          process.exitCode = 7;
        }, 10);
      `] },
      { name: "queued gate", command: process.execPath, args: ["-e", `
        require('node:fs').writeFileSync(${JSON.stringify(queued)}, 'ran');
      `] },
    ], { output, concurrency: 2, isolated: true, stopOnFailure: true, timeoutMs: 6000, log: () => {} });

    assert.ok(performance.now() - started < 5000);
    assert.deepEqual(results.map(({ name, exit_code }) => [name, exit_code]), [["Skill and contracts", 7]]);
    assert.equal(processAlive(Number(readFileSync(active, "utf8"))), false);
    assert.equal(existsSync(queued), false);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("two test files cannot share HOME, application data or npm configuration", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-isolation-test-"));
  try {
    const results = await runTasks([0, 1].map(index => ({
      name: `isolation-${index}`, command: process.execPath,
      args: ["-e", `const fs=require('node:fs'),p=require('node:path');
        fs.writeFileSync(p.join(process.env.ZYMAIL_HOME,'same-file'),String(${index}));
        fs.writeFileSync(p.join(process.env.TMPDIR,'temporary-file'),String(${index}));
        console.log(JSON.stringify({home:process.env.HOME,app:process.env.ZYMAIL_HOME,
          temp:process.env.TMPDIR,cache:process.env.npm_config_cache,config:process.env.npm_config_userconfig,
          value:fs.readFileSync(p.join(process.env.ZYMAIL_HOME,'same-file'),'utf8'),
          temporary:fs.readFileSync(p.join(process.env.TMPDIR,'temporary-file'),'utf8'),
          credentialInherited:!!(process.env.EMAIL_PASSWORD||process.env.OPENAI_API_KEY)}))`],
    })), { output, concurrency: 2, isolated: true,
      env: { ...process.env, EMAIL_PASSWORD: "synthetic-forbidden", OPENAI_API_KEY: "synthetic-forbidden" },
      log: () => {} });
    const values = results.map(row => JSON.parse(readFileSync(row.log_path, "utf8")));
    assert.equal(values[0].value, "0");
    assert.equal(values[1].value, "1");
    assert.equal(values[0].temporary, "0");
    assert.equal(values[1].temporary, "1");
    assert.equal(values[0].credentialInherited, false);
    assert.equal(values[1].credentialInherited, false);
    for (const field of ["home", "app", "temp", "cache", "config"]) {
      assert.notEqual(values[0][field], values[1][field]);
    }
    assert.equal(results[0].environment.home, values[0].home);
    assert.equal(results[0].environment.zYMAIL_HOME, values[0].app);
    assert.equal(results[0].environment.temp, values[0].temp);
    assert.equal(results[0].environment.npm_config_cache, values[0].cache);
    assert.equal(results[1].environment.home, values[1].home);
    assert.equal(results[1].environment.zYMAIL_HOME, values[1].app);
    assert.equal(results[1].environment.temp, values[1].temp);
    assert.equal(results[1].environment.npm_config_cache, values[1].cache);
    for (const result of results) {
      assert.ok(result.log_path.startsWith(output));
      assert.ok(result.environment.root.startsWith(tmpdir()));
      assert.equal(existsSync(result.environment.root), false);
      assert.equal(existsSync(result.environment.temp), false);
    }
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("successful tasks are cleaned while failed task evidence stays reviewable", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-retention-test-"));
  try {
    const results = await runTasks([
      { name: "passes", command: process.execPath, args: ["-e", "process.exit(0)"] },
      { name: "fails", command: process.execPath, args: ["-e", "process.exit(7)"] },
    ], { output, concurrency: 2, isolated: true, log: () => {} });
    assert.equal(results[0].exit_code, 0);
    assert.equal(results[1].exit_code, 7);
    assert.equal(existsSync(results[0].environment.root), false);
    assert.equal(existsSync(results[1].environment.root), false);
    assert.equal(existsSync(results[1].environment.temp), true);
    assert.ok(results[1].environment.temp.startsWith(dirname(results[1].log_path)));
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("release tasks use production mode without escaping their isolated environment", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-production-test-"));
  try {
    const args = ["-e", "console.log(JSON.stringify({mode:process.env.NODE_ENV,home:process.env.HOME,secret:!!process.env.OPENAI_API_KEY}))"];
    const results = await runTasks([
      { name: "test", command: process.execPath, args },
      { name: "release", command: process.execPath, args, nodeEnv: "production" },
    ], { output, concurrency: 2, isolated: true,
      env: { ...process.env, OPENAI_API_KEY: "synthetic-forbidden" }, log: () => {} });
    const [testEnv, releaseEnv] = results.map(row => JSON.parse(readFileSync(row.log_path, "utf8")));
    assert.equal(testEnv.mode, "test");
    assert.equal(releaseEnv.mode, "production");
    assert.notEqual(testEnv.home, releaseEnv.home);
    assert.equal(results[1].environment.home, releaseEnv.home);
    assert.equal(existsSync(results[1].environment.root), false);
    assert.equal(releaseEnv.secret, false);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("task evidence cannot be written inside the user's persistent data root", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-ci-user-data-test-"));
  try {
    const home = join(root, "home");
    mkdirSync(join(home, ".zymail"), { recursive: true });
    const forbidden = join(home, ".zymail", "evidence");
    await assert.rejects(
      () => runTasks([{ name: "must-not-run", command: process.execPath, args: ["-e", "process.exit(9)"] }], {
        output: forbidden,
        isolated: true,
        env: { ...process.env, HOME: home, ZYMAIL_HOME: join(home, ".zymail") },
        log: () => {},
      }),
      { code: "TEST_PATH_NOT_ISOLATED" },
    );
    assert.equal(existsSync(forbidden), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("terminating the runner removes its isolated environment and child process", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-ci-interrupt-test-"));
  const report = join(root, "report");
  const marker = join(root, "task.json");
  const taskRunnerUrl = pathToFileURL(join(import.meta.dirname, "../scripts/lib/task-runner.js")).href;
  const childSource = [
    'const fs = require("node:fs"), path = require("node:path");',
    `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({`,
    "  pid: process.pid, root: path.dirname(process.env.HOME),",
    "  home: process.env.HOME, app: process.env.ZYMAIL_HOME",
    "}));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const wrapper = join(root, "runner.mjs");
  writeFileSync(wrapper, [
    `import { runTasks } from ${JSON.stringify(taskRunnerUrl)};`,
    "await runTasks([{",
    '  name: "long-running",',
    "  command: process.execPath,",
    `  args: ["-e", ${JSON.stringify(childSource)}],`,
    "}], {",
    `  output: ${JSON.stringify(report)},`,
    "  concurrency: 1,",
    "  isolated: true,",
    "  env: process.env,",
    "  log: () => {},",
    "});",
  ].join("\n"));
  const runner = spawn(process.execPath, [wrapper], { stdio: "ignore" });
  t.after(() => {
    try { runner.kill("SIGKILL"); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  try {
    await waitFor(() => existsSync(marker));
    const observed = JSON.parse(readFileSync(marker, "utf8"));
    assert.ok(observed.app.startsWith(observed.root));
    runner.kill("SIGTERM");
    await waitFor(() => runner.exitCode !== null || runner.signalCode !== null);
    await waitFor(() => !existsSync(observed.root));
    await waitFor(() => !processAlive(observed.pid));
  } finally {
    try { runner.kill("SIGKILL"); } catch {}
  }
});

test("the verified npm content cache seed survives isolation without carrying credentials", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-cache-seed-test-"));
  try {
    const seed = join(output, "npm-content-seed");
    const results = await runTasks([{
      name: "cache-seed",
      command: process.execPath,
      args: ["-e", "console.log(JSON.stringify({seed:process.env.ZYMAIL_VERIFY_NPM_CACHE_SEED,secret:!!process.env.OPENAI_API_KEY}))"],
    }], { output, concurrency: 1, isolated: true,
      env: { ...process.env, ZYMAIL_VERIFY_NPM_CACHE_SEED: seed, OPENAI_API_KEY: "synthetic-forbidden" },
      log: () => {} });
    const observed = JSON.parse(readFileSync(results[0].log_path, "utf8"));
    assert.equal(observed.seed, seed);
    assert.equal(observed.secret, false);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("runTasks terminates timed-out tasks with exit 124 and preserves task.env and callbacks", async () => {
  const output = mkdtempSync(join(tmpdir(), "zymail-ci-timeout-test-"));
  const logs = [];
  const started = [];
  const completed = [];
  try {
    const results = await runTasks([
      {
        name: "with-env",
        command: process.execPath,
        args: ["-e", "console.log(process.env.NODE_TEST_CONTEXT || '')"],
        env: { NODE_TEST_CONTEXT: "child-v8" },
      },
      {
        name: "hangs",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        timeoutMs: 150,
      },
    ], {
      output,
      concurrency: 2,
      isolated: true,
      env: { ...process.env, OPENAI_API_KEY: "synthetic-forbidden" },
      log: (line) => logs.push(line),
      onTaskStart: (task) => started.push(task.name),
      onTaskComplete: (result) => completed.push({
        name: result.name,
        code: result.exit_code,
        timedOut: Boolean(result.timed_out),
        hasLog: existsSync(result.log_path),
      }),
    });
    assert.equal(results[0].exit_code, 0);
    assert.equal(readFileSync(results[0].log_path, "utf8").trim(), "child-v8");
    assert.equal(results[1].exit_code, 124);
    assert.equal(results[1].timed_out, true);
    assert.match(readFileSync(results[1].log_path, "utf8"), /Task timed out/);
    assert.ok(logs.some((line) => line.startsWith("FAIL hangs [TIMEOUT]")));
    assert.deepEqual([...started].sort(), ["hangs", "with-env"]);
    assert.equal(completed.length, 2);
    assert.ok(completed.every((entry) => entry.hasLog));
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("runLocalCi runs FAST_TASKS before TEST_TASKS and BUILD_TASKS, and fails fast without resolving Playwright", async (t) => {
  const { BUILD_TASKS, FAST_TASKS, TEST_TASKS, runLocalCi } = await import("../scripts/ci.js");
  assert.equal(FAST_TASKS.length, 9);
  assert.ok(FAST_TASKS.some((task) => task.name === "Zero-legacy static gate"));
  assert.equal(TEST_TASKS.length, 5);
  assert.equal(BUILD_TASKS.length, 2);
  assert.equal(
    BUILD_TASKS.find((task) => task.name === "WebUI production build")?.nodeEnv,
    "production",
  );

  // 1) Fail-fast when a fast task fails: TEST_TASKS, BUILD_TASKS, and resolveEnv are skipped.
  const callsFailFast = [];
  let resolveEnvCount = 0;
  const failResult = await runLocalCi({
    log: () => {},
    resolveEnv: async () => {
      resolveEnvCount += 1;
      return process.env;
    },
    run: async (tasks, { stopOnFailure }) => {
      assert.equal(stopOnFailure, true);
      callsFailFast.push(tasks.map((task) => task.name));
      return tasks.map((task, idx) => ({
        name: task.name,
        exit_code: idx === 1 ? 1 : 0,
        duration_s: 0.01,
      }));
    },
  });
  t.after(() => rmSync(failResult.output, { recursive: true, force: true }));
  assert.equal(failResult.exit_code, 1);
  assert.equal(failResult.failed_fast, true);
  assert.equal(resolveEnvCount, 0);
  assert.equal(callsFailFast.length, 1);
  assert.deepEqual(failResult.skipped, [...TEST_TASKS, ...BUILD_TASKS].map((task) => task.name));
  const failReport = JSON.parse(readFileSync(join(failResult.output, "results.json"), "utf8"));
  assert.equal(failReport.total_tasks, 16);
  assert.equal(failReport.failed_fast, true);
  assert.deepEqual(failReport.skipped, failResult.skipped);

  // 2) Full green executes three strictly ordered stages and cleans up its report directory.
  const callsGreen = [];
  const greenResult = await runLocalCi({
    log: () => {},
    resolveEnv: async () => ({ ...process.env, PLAYWRIGHT_BROWSERS_PATH: "/synthetic" }),
    run: async (tasks) => {
      callsGreen.push(tasks.map((task) => task.name));
      return tasks.map((task) => ({ name: task.name, exit_code: 0, duration_s: 0.01 }));
    },
  });
  assert.equal(greenResult.exit_code, 0);
  assert.equal(greenResult.failed_fast, false);
  assert.deepEqual(greenResult.skipped, []);
  assert.deepEqual(callsGreen, [
    FAST_TASKS.map((task) => task.name),
    TEST_TASKS.map((task) => task.name),
    BUILD_TASKS.map((task) => task.name),
  ]);
  assert.equal(existsSync(greenResult.output), false);
});
