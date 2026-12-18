import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { collectTestFiles, runKnowledgeTests } from "../scripts/knowledge-v2/test.js";
import { runVerification } from "../scripts/verify.js";

const root = resolve(import.meta.dirname, "..");
test("the normal verification graph never invokes the capacity benchmark or performance suite", async () => {
  const calls = [];
  const result = await runVerification({
    spawn: (command, args) => { calls.push({ command, args }); return { status: 0 }; },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 0);
  assert.ok(calls.some(call => call.args.includes("test:knowledge-v2")));
  assert.ok(calls.some(call => call.args.includes("scripts/run-upgrade-matrix-step.js")));
  assert.ok(calls.some(call => call.args.includes("scripts/verify-release.js")));
  assert.ok(calls.every(call => !/benchmark|performance|BENCH_ENTRIES/i.test(JSON.stringify(call))));
});

test("the verification graph runs the static upgrade-window gate and the actual-package matrix", async () => {
  const calls = [];
  const result = await runVerification({
    spawn: (command, args) => { calls.push({ command, args }); return { status: 0 }; },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 0);
  const argv = calls.map(call => call.args.join(" "));
  const windowIdx = argv.findIndex(line => line.includes("scripts/verify-upgrade-window.js"));
  const knowledgeIdx = argv.findIndex(line => line.includes("test:knowledge-v2"));
  const matrixIdx = argv.findIndex(line => line.includes("scripts/run-upgrade-matrix-step.js"));
  const releaseIdx = argv.findIndex(line => line.includes("scripts/verify-release.js"));
  assert.ok(windowIdx >= 0, "verify must run the static upgrade-window gate");
  assert.ok(windowIdx < knowledgeIdx, "static window gate runs before the knowledge suite");
  assert.ok(matrixIdx > knowledgeIdx, "actual-package matrix runs after the suites that build dist");
  assert.ok(releaseIdx > matrixIdx, "release verification runs after the matrix");
  assert.ok(!argv.some(line => line.includes("verify-upgrade-matrix.js --")),
    "verify must call the matrix through its step wrapper, not the raw matrix argv");
});

test("a failing functional gate still prevents the release build", async () => {
  const calls = [];
  const result = await runVerification({
    spawn: (_command, args) => { calls.push(args); return { status: args.includes("test:knowledge-v2") ? 7 : 0 }; },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 7);
  assert.ok(calls.every(args => !args.includes("scripts/build-release.js")));
});

test("normal knowledge test selection runs one isolated task per file and excludes nested performance files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "zymail-performance-routing-"));
  try {
    const testRoot = join(temp, "tests");
    mkdirSync(join(testRoot, "knowledge-v2-performance"), { recursive: true });
    for (const name of ["T01.test.js", "T28.test.js"]) writeFileSync(join(testRoot, name), "");
    writeFileSync(join(testRoot, "knowledge-v2-performance", "T28.performance.test.js"), "");
    let scheduled;
    const result = await runKnowledgeTests({ testRoot, artifactsRoot: join(temp, "reports"),
      run: async (tasks, options) => {
        scheduled = { tasks, options };
        return tasks.map((task, index) => {
          const logPath = join(options.output, String(index).padStart(3, "0"), "output.log");
          mkdirSync(join(options.output, String(index).padStart(3, "0")), { recursive: true });
          writeFileSync(logPath, "# tests 1\n# pass 1\n# fail 0\n# skipped 0\n");
          return { name: task.name, exit_code: 0, duration_s: 0.01, log_path: logPath };
        });
      } });
    assert.equal(result.summary.pass, 2);
    assert.deepEqual(scheduled.tasks.map(task => basename(task.args.at(-1))), ["T01.test.js", "T28.test.js"]);
    assert.equal(scheduled.tasks.some(task => task.args.some(arg => arg.endsWith(".performance.test.js"))), false);
    assert.equal(scheduled.options.concurrency, 4);
    assert.equal(scheduled.options.isolated, true);
    assert.ok(scheduled.options.output.startsWith(temp));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("T28 retains functional coverage and the 10k comparison is reachable only by its explicit command", () => {
  const functional = readFileSync(join(root, "test/knowledge-v2/T28.test.js"), "utf8");
  const performance = readFileSync(join(root, "test/knowledge-v2-performance/T28.performance.test.js"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json")));
  assert.match(functional, /goldenFixture/);
  assert.match(functional, /a draft is written, not indexed/);
  assert.doesNotMatch(functional, /\brunSize\b|\brunBaseline\b|KNOWLEDGE_V2_BENCH_ENTRIES/);
  assert.match(performance, /\brunSize\b/);
  assert.match(performance, /\brunBaseline\b/);
  assert.match(pkg.scripts["test:knowledge-v2:performance"], /scripts\/knowledge-v2\/test\.js --performance/);
  assert.deepEqual(collectTestFiles(join(root, "test/knowledge-v2-performance"), { performance: true }),
    [join(root, "test/knowledge-v2-performance/T28.performance.test.js")]);
  assert.doesNotMatch(pkg.scripts.verify, /performance|benchmark/);
});

test("explicit performance mode selects only the performance suite in an isolated child", async () => {
  const temp = mkdtempSync(join(tmpdir(), "zymail-performance-selection-"));
  try {
    let scheduled;
    const result = await runKnowledgeTests({ performance: true, artifactsRoot: join(temp, "reports"),
      run: async (tasks, options) => {
        scheduled = { tasks, options };
        return tasks.map((task, index) => {
          const runRoot = join(options.output, String(index).padStart(3, "0"));
          const logPath = join(runRoot, "output.log");
          mkdirSync(runRoot, { recursive: true });
          writeFileSync(logPath, "# tests 1\n# pass 1\n# fail 0\n# skipped 0\n");
          return { name: task.name, exit_code: 0, duration_s: 0.01, log_path: logPath };
        });
      } });
    assert.equal(result.summary.pass, 1);
    assert.deepEqual(scheduled.tasks.map(task => task.args.at(-1)),
      [join(root, "test/knowledge-v2-performance/T28.performance.test.js")]);
    assert.equal(JSON.parse(readFileSync(result.resultPath)).performance, true);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
