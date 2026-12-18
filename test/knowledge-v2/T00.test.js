import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  fingerprintReferenceKit,
  gitBaseline,
  projectRoot,
  referenceKitRoot,
  sourceFingerprint,
  verifyReferenceKit,
} from "../../scripts/knowledge-v2/baseline.js";
import {
  assertIsolatedHome,
  collectTestFiles,
  runKnowledgeTests,
} from "../../scripts/knowledge-v2/test.js";

function temporaryDirectory(t) {
  const directory = mkdtempSync(resolve(tmpdir(), "zymail-knowledge-v2-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("T00 S01: reference kit manifest is valid and detects modified source files", (t) => {
  assert.equal(verifyReferenceKit().valid, true);

  const copy = resolve(temporaryDirectory(t), "knowledge-v2");
  cpSync(referenceKitRoot, copy, { recursive: true });
  const before = fingerprintReferenceKit(copy);
  assert.equal(verifyReferenceKit(copy).valid, true);

  writeFileSync(resolve(copy, "tasks.json"), `${readFileSync(resolve(copy, "tasks.json"), "utf8")}\n`);
  assert.notEqual(fingerprintReferenceKit(copy), before);
  const verification = verifyReferenceKit(copy);
  assert.equal(verification.valid, false);
  assert.deepEqual(verification.mismatches, ["tasks.json"]);
});

test("T00 S02: seven baseline reproductions are frozen as fixtures", () => {
  const fixture = JSON.parse(readFileSync(
    resolve(projectRoot, "test/knowledge-v2/fixtures/baseline-reproductions.json"),
    "utf8",
  ));
  assert.deepEqual(
    fixture.tests.map(({ id }) => id),
    [
      "R01-idempotency-claim",
      "R02-edit-omitted-fields",
      "R03-index-sensitivity",
      "R04-find-sensitivity",
      "R05-stale-index",
      "R06-summary-n-plus-one",
      "R07-find-fullscan",
    ],
  );
  assert.equal(fixture.tests.every(({ reproduced }) => reproduced), true);
});

test("T00 S03: missing task tests fail before spawning", async () => {
  assert.deepEqual(collectTestFiles(resolve(projectRoot, "test/knowledge-v2/does-not-exist")), []);
  await assert.rejects(
    () => runKnowledgeTests({ testRoot: resolve(projectRoot, "test/knowledge-v2/does-not-exist") }),
    { code: "KNOWLEDGE_V2_TESTS_MISSING" },
  );
});

test("T00 S04: an all-skip suite cannot satisfy acceptance", async (t) => {
  const root = temporaryDirectory(t);
  const testRoot = resolve(root, "tests");
  const artifactsRoot = resolve(root, "artifacts");
  mkdirSync(testRoot, { recursive: true });
  const source = resolve(projectRoot, "test/knowledge-v2/T00.test.js");
  cpSync(resolve(projectRoot, "test/knowledge-v2"), testRoot, { recursive: true });
  // Every task test has to go, not just this one: the assertion is about a
  // suite that asserts nothing, and leaving a later task's real tests in the
  // copy would make it a suite that mostly passes instead.
  for (const file of readdirSync(testRoot)) {
    if (/^T\d{2}\.test\.js$/.test(file)) rmSync(resolve(testRoot, file));
  }
  writeFileSync(
    resolve(testRoot, "T01.test.js"),
    'import test from "node:test";\ntest("skipped", { skip: true }, () => {});\n',
  );
  assert.ok(source);
  await assert.rejects(
    () => runKnowledgeTests({ testRoot, artifactsRoot }),
    { code: "KNOWLEDGE_V2_TESTS_ALL_SKIPPED" },
  );
});

test("T00 S05: the real user data root is rejected", () => {
  assert.throws(
    () => assertIsolatedHome(resolve(process.env.HOME || "", ".zymail")),
    { code: "KNOWLEDGE_V2_HOME_NOT_ISOLATED" },
  );
});

test("T00 S06: every child file gets its own temporary ZYMAIL_HOME", async (t) => {
  const root = temporaryDirectory(t);
  const testRoot = resolve(root, "tests");
  const artifactsRoot = resolve(root, "artifacts");
  mkdirSync(testRoot, { recursive: true });
  const probe = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("child process uses an isolated data root", () => {',
    '  assert.ok(process.env.HOME);',
    '  assert.ok(process.env.ZYMAIL_HOME);',
    '  assert.notEqual(process.env.ZYMAIL_HOME, `${process.env.HOME}/.zymail`);',
    '  console.log(`ENV=${JSON.stringify({ home: process.env.HOME, app: process.env.ZYMAIL_HOME })}`);',
    "});",
  ].join("\n");
  writeFileSync(resolve(testRoot, "T01.test.js"), probe);
  writeFileSync(resolve(testRoot, "T02.test.js"), probe);
  const result = await runKnowledgeTests({ testRoot, artifactsRoot, taskId: "isolation-probe", concurrency: 2 });
  const evidence = JSON.parse(readFileSync(result.resultPath, "utf8"));
  assert.equal(result.summary.pass, 2);
  assert.equal(result.summary.fail, 0);
  assert.equal(result.workers, 2);
  assert.equal(result.zYMAIL_HOME, null);
  assert.equal(evidence.zYMAIL_HOMES.length, 2);
  assert.equal(new Set(evidence.zYMAIL_HOMES).size, 2);
  assert.deepEqual(evidence.commands.length, 2);
  assert.ok(evidence.commands.every(command => !command.includes("--test-concurrency")));
  const observed = [...readFileSync(result.logPath, "utf8").matchAll(/^# ENV=(.+)$/gm)]
    .map(match => JSON.parse(match[1]));
  assert.equal(observed.length, 2);
  assert.equal(new Set(observed.map(row => row.home)).size, 2);
  assert.equal(new Set(observed.map(row => row.app)).size, 2);
  assert.deepEqual(evidence.zYMAIL_HOMES, observed.map(row => row.app));
  assert.ok(observed.every(row => row.app.startsWith(tmpdir())));
  assert.ok(observed.every(row => !row.app.startsWith(artifactsRoot)));
  assert.ok(evidence.runs.every(run => existsSync(run.environment.root) === false));
});

test("T00 S06b: evidence output cannot be placed in the real user data root", async (t) => {
  const root = temporaryDirectory(t);
  const testRoot = resolve(root, "tests");
  const home = resolve(root, "home");
  const userData = resolve(home, ".zymail");
  mkdirSync(testRoot, { recursive: true });
  mkdirSync(userData, { recursive: true });
  writeFileSync(resolve(testRoot, "T01.test.js"), 'import test from "node:test"; test("ok", () => {});\n');
  await assert.rejects(
    () => runKnowledgeTests({
      testRoot,
      artifactsRoot: resolve(userData, "reports"),
      env: { ...process.env, HOME: home },
    }),
    { code: "TEST_PATH_NOT_ISOLATED" },
  );
  assert.equal(existsSync(resolve(userData, "reports")), false);
});

test("T00 S07: an entry point that is not built yet fails closed, and a built one cannot claim a result it did not produce", () => {
  // Every knowledge-v2 entry point now has its implementation, so the
  // placeholder branch is gone for good and the property that still has to hold
  // is the second half: validate.js may only print its success line for a sweep
  // it actually completed. A run that cannot get a workspace has to fail closed
  // instead of claiming a result. The storage claim itself, and the
  // tampered-database counterexample, are asserted in T30.
  const unstartable = resolve(projectRoot, "package.json", "no-such-tmp");
  const pending = spawnSync(process.execPath, [resolve(projectRoot, "scripts/knowledge-v2", "validate.js")], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: unstartable, TMP: unstartable, TEMP: unstartable },
  });
  assert.notEqual(pending.status, 0, "validate.js must not report success for a sweep it could not run");
  assert.doesNotMatch(`${pending.stdout}${pending.stderr}`, /^knowledge V2 gate:/m);
  assert.match(`${pending.stdout}${pending.stderr}`, /"ok": false/);
  assert.doesNotMatch(`${pending.stdout}${pending.stderr}`, /KNOWLEDGE_V2_.*_NOT_IMPLEMENTED/);

  // benchmark.js is implemented by T28, so the placeholder guard no longer
  // applies to it; what must still hold is that it never prints a report for a
  // run it could not perform. The gate itself is asserted by T28, where the
  // standard set is actually measured.
  const blocked = spawnSync(
    process.execPath,
    [
      resolve(projectRoot, "scripts/knowledge-v2", "benchmark.js"),
      "--sizes", "1",
      "--dir", resolve(projectRoot, "package.json"),
    ],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.notEqual(blocked.status, 0, "benchmark.js reported a measurement without a workspace");
  assert.doesNotMatch(`${blocked.stdout}${blocked.stderr}`, /KNOWLEDGE_V2_.*_NOT_IMPLEMENTED/);
});

test("T00 S08: Git baseline is explicit and current", () => {
  const baseline = gitBaseline();
  assert.match(baseline.commit, /^[a-f0-9]{40}$/);
  // 分支名属于工作流状态；游离 HEAD 时 Git 返回空字符串，提交身份仍须可核验。
  const current = spawnSync("git", ["branch", "--show-current"], {
    cwd: projectRoot,
    encoding: "utf8",
  }).stdout.trim();
  assert.equal(baseline.branch, current);
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" });
  assert.equal(commit.status, 0);
  assert.equal(baseline.commit, commit.stdout.trim());
  assert.equal(baseline.repository, projectRoot);
});

test("T00 S09: a modified source tree changes the source fingerprint", (t) => {
  const root = temporaryDirectory(t);
  const run = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  run("init");
  run("config", "user.name", "Knowledge V2 Test");
  run("config", "user.email", "knowledge-v2@example.invalid");
  writeFileSync(resolve(root, "source.txt"), "baseline\n");
  run("add", "source.txt");
  run("commit", "-m", "baseline");
  const before = sourceFingerprint(root);
  const attached = gitBaseline(root);
  assert.ok(attached.branch);
  assert.equal(attached.dirty, false);
  run("switch", "--detach");
  const detached = gitBaseline(root);
  assert.equal(detached.branch, "");
  assert.equal(detached.commit, attached.commit);
  assert.equal(detached.dirty, false);
  assert.equal(sourceFingerprint(root), before);

  writeFileSync(resolve(root, "source.txt"), "modified\n");
  assert.equal(gitBaseline(root).dirty, true);
  assert.notEqual(sourceFingerprint(root), before);
});
