import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CLOUD_EXCLUDED_NODE_TESTS,
  CLOUD_NODE_TEST_CONTEXT,
  PROJECT_ROOT,
  TEST_WEIGHT_HINTS,
  WINDOWS_SMOKE_TESTS,
  buildCloudNodeTask,
  classifyChanges,
  detectChangedFiles,
  discoverCloudNodeTests,
  formatFailureLog,
  parseNodeSuiteArgs,
  partitionCloudNodeTests,
  renderStepSummary,
  usesModuleMocks,
} from "../scripts/github-ci.mjs";

test("classifyChanges defaults to full suite when forced or empty", () => {
  for (const plan of [
    classifyChanges(["README.md"], { forceFull: true }),
    classifyChanges([]),
  ]) {
    assert.deepEqual(plan, {
      scope: "full",
      docsOnly: false,
      webui: true,
      nodeContracts: true,
      nodeFull: true,
      knowledgeV2: true,
      probes: true,
      minNode: true,
      windows: true,
      desktop: true,
      changedCount: plan.changedCount,
    });
  }
});

test("classifyChanges routes pure documentation edits to docs-only without dropping knowledge kit checks", () => {
  const docsPlan = classifyChanges(["docs/DEVELOPMENT.md", "CHANGELOG.md", "issues/INDEX.md"]);
  assert.deepEqual(docsPlan, {
    scope: "docs-only",
    docsOnly: true,
    webui: false,
    nodeContracts: false,
    nodeFull: false,
    knowledgeV2: false,
    probes: false,
    minNode: false,
    windows: false,
    desktop: false,
    changedCount: 3,
  });

  const referenceKitPlan = classifyChanges(["docs/plans/2026-10-03-knowledge-v2/tasks.json"]);
  assert.equal(referenceKitPlan.docsOnly, false);
  assert.equal(referenceKitPlan.knowledgeV2, true);
});

test("classifyChanges routes Skill, WebUI, Knowledge, and shared src/webui changes precisely", () => {
  const skillPlan = classifyChanges(["skill/SKILL.md"]);
  assert.equal(skillPlan.docsOnly, false);
  assert.equal(skillPlan.nodeFull, true);
  assert.equal(skillPlan.probes, true);
  assert.equal(skillPlan.webui, false);

  const webuiPlan = classifyChanges(["webui/src/components/Header.tsx", "CHANGELOG.md"]);
  assert.deepEqual(webuiPlan, {
    scope: "scoped-pr",
    docsOnly: false,
    webui: true,
    nodeContracts: true,
    nodeFull: false,
    knowledgeV2: false,
    probes: false,
    minNode: true,
    windows: false,
    desktop: false,
    changedCount: 2,
  });

  const windowsInstallPlan = classifyChanges(["scripts/online-launcher.ps1"]);
  assert.equal(windowsInstallPlan.windows, true);
  assert.equal(windowsInstallPlan.webui, false);

  const windowsServicePlan = classifyChanges(["src/install/service.js"]);
  assert.equal(windowsServicePlan.windows, true);

  const dshPlan = classifyChanges(["packages/dsh-mail/src/status.mjs"]);
  assert.equal(dshPlan.windows, true);

  for (const file of WINDOWS_SMOKE_TESTS) {
    assert.ok(existsSync(resolve(PROJECT_ROOT, file)), `Windows smoke test must exist: ${file}`);
  }

  const knowledgePlan = classifyChanges(["src/knowledge/search.js"]);
  assert.equal(knowledgePlan.scope, "scoped-pr");
  assert.equal(knowledgePlan.nodeFull, true);
  assert.equal(knowledgePlan.knowledgeV2, true);
  assert.equal(knowledgePlan.probes, true);
  assert.equal(knowledgePlan.webui, false);

  const srcWebuiPlan = classifyChanges(["src/webui/server.js"]);
  assert.equal(srcWebuiPlan.webui, true);
  assert.equal(srcWebuiPlan.nodeFull, true);
  assert.equal(srcWebuiPlan.probes, true);
  assert.equal(srcWebuiPlan.knowledgeV2, false);
});

test("classifyChanges routes desktop shell and brand changes to the macOS desktop-check scope", () => {
  const rustPlan = classifyChanges(["desktop/src-tauri/src/desktop_preferences.rs"]);
  assert.equal(rustPlan.scope, "scoped-pr");
  assert.equal(rustPlan.desktop, true);
  assert.equal(rustPlan.webui, false);
  assert.equal(rustPlan.nodeFull, false);
  assert.equal(rustPlan.windows, false);

  assert.equal(classifyChanges(["webui/src/utils/hostSurface.ts"]).desktop, true);
  assert.equal(classifyChanges(["scripts/apply-brand.mjs"]).desktop, true);
  assert.equal(classifyChanges(["test/desktop-size-report.test.js"]).desktop, true);
  assert.equal(classifyChanges(["webui/src/components/Header.tsx"]).desktop, false);
  assert.equal(classifyChanges(["src/operations/mail.js"]).desktop, false);
});

test("detectChangedFiles routes main pushes by changed path and falls back to full without a diff", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-ci-routing-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "ci@example.invalid");
    git("config", "user.name", "CI");
    writeFileSync(join(root, "README.md"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    writeFileSync(join(root, "README.md"), "two\n");
    writeFileSync(join(root, "desktop.txt"), "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "two");
    const expected = ["README.md", "desktop.txt"];

    const push = detectChangedFiles({ eventName: "push", mode: "auto", root });
    assert.equal(push.forceFull, false);
    assert.deepEqual([...push.files].sort(), expected);

    const withBefore = detectChangedFiles({ eventName: "push", mode: "auto", before: base, root });
    assert.equal(withBefore.forceFull, false);
    assert.deepEqual([...withBefore.files].sort(), expected);

    const zeroBefore = detectChangedFiles({ eventName: "push", mode: "auto", before: "0".repeat(40), root });
    assert.equal(zeroBefore.forceFull, false);
    assert.deepEqual([...zeroBefore.files].sort(), expected);

    const missingBefore = detectChangedFiles({ eventName: "push", mode: "auto", before: "a".repeat(40), root });
    assert.deepEqual(missingBefore, { forceFull: true, files: [] });

    const forced = detectChangedFiles({ eventName: "push", mode: "full", root });
    assert.deepEqual(forced, { forceFull: true, files: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discoverCloudNodeTests covers >350 files and excludes only valid existing local-only suites", () => {
  for (const excludedFile of CLOUD_EXCLUDED_NODE_TESTS) {
    assert.ok(existsSync(resolve(PROJECT_ROOT, excludedFile)), `excluded file must exist: ${excludedFile}`);
  }

  const { included, excluded, total } = discoverCloudNodeTests(PROJECT_ROOT);
  assert.ok(total > 350, `expected >350 Node test files, got ${total}`);
  assert.ok(included.length > 350, `expected >350 cloud-eligible tests, got ${included.length}`);
  assert.equal(included.length + excluded.length, total);

  const excludedSet = new Set(CLOUD_EXCLUDED_NODE_TESTS);
  for (const file of included) {
    assert.equal(excludedSet.has(file), false, `excluded suite leaked into included set: ${file}`);
  }
});

test("renderStepSummary reports scope, gate outcomes, downstream routing, and the 19-file exclusion boundary", () => {
  const markdown = renderStepSummary({
    CI_SCOPE: "scoped-pr",
    CI_CHANGED_COUNT: "4",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    CI_OUTCOME_AUDIT: "success",
    CI_OUTCOME_CONTRACTS: "success",
    CI_OUTCOME_DOCS_TESTS: "skipped",
    CI_OUTCOME_NODE_CONTRACTS: "success",
    CI_PLAN_WEBUI: "true",
    CI_PLAN_MIN_NODE: "true",
    CI_PLAN_KNOWLEDGE_V2: "false",
    CI_PLAN_PROBES: "false",
    CI_PLAN_NODE_FULL: "false",
    CI_PLAN_WINDOWS: "true",
    CI_PLAN_DESKTOP: "true",
  });

  assert.match(markdown, /\*\*Scope\*\*: `scoped-pr` \(4 changed files inspected\)/);
  assert.match(markdown, /\| Selected CLI\/release contracts \| ✅ success \|/);
  assert.match(markdown, /\| WebUI tests, build & Node 22\.16\.0 compat \(`webui-and-compat`\) \| 🔄 scheduled \(webui=`true`, min_node=`true`\) \|/);
  assert.match(markdown, /\| Knowledge V2 & Agent probes \(`knowledge-and-probes`\) \| ⏭️ skipped \(knowledge_v2=`false`, probes=`false`\) \|/);
  assert.match(markdown, /\| Cloud-eligible Node suite \(`node-suite`, 4 LPT shards\) \| ⏭️ skipped \|/);
  assert.match(markdown, /\| Windows scripts dry-run & smoke \(`windows-smoke`, `windows-2025`\) \| 🔄 scheduled \|/);
  assert.match(markdown, /\| Desktop Rust, WebUI & sidecar check \(`desktop-check`, `macos-15`\) \| 🔄 scheduled \|/);
  assert.match(markdown, /\| Desktop Rust check \(`desktop-check-windows`, `windows-2025`\) \| 🔄 scheduled \|/);
  assert.match(markdown, new RegExp(`Excluded from hosted \`ci\\.yml\` \\(${CLOUD_EXCLUDED_NODE_TESTS.length} files\\)`));
});

test("partitionCloudNodeTests balances weighted suites across 4 disjoint shards covering all files", () => {
  const { included } = discoverCloudNodeTests(PROJECT_ROOT);
  const shardSets = [1, 2, 3, 4].map((shard) => partitionCloudNodeTests(included, shard, 4));
  const flattened = shardSets.flat();

  assert.equal(flattened.length, included.length);
  assert.equal(new Set(flattened).size, included.length);
  assert.deepEqual([...flattened].sort(), [...included].sort());

  const shardWeights = shardSets.map((files) => {
    assert.ok(files.length > 0, "every shard must be non-empty");
    return files.reduce((sum, file) => sum + (TEST_WEIGHT_HINTS[file] ?? 1), 0);
  });
  const totalWeight = included.reduce((sum, file) => sum + (TEST_WEIGHT_HINTS[file] ?? 1), 0);
  const spread = Math.max(...shardWeights) - Math.min(...shardWeights);
  assert.ok(spread <= 5, `expected balanced LPT weights (${shardWeights.join(",")}), spread=${spread}, total=${totalWeight}`);

  assert.deepEqual(partitionCloudNodeTests(included, 1, 1), included);
  assert.throws(() => partitionCloudNodeTests(included, 0, 4), RangeError);
  assert.throws(() => partitionCloudNodeTests(included, 5, 4), RangeError);
  assert.throws(() => partitionCloudNodeTests(included, 1, 0), RangeError);
});

test("parseNodeSuiteArgs and usesModuleMocks validate CLI sharding and mock opt-in", () => {
  assert.deepEqual(parseNodeSuiteArgs([]), { shard: 1, totalShards: 1 });
  assert.deepEqual(parseNodeSuiteArgs(["--shard", "2", "--total-shards", "4"]), { shard: 2, totalShards: 4 });
  assert.deepEqual(parseNodeSuiteArgs(["--shard=3", "--total-shards=4"]), { shard: 3, totalShards: 4 });
  assert.throws(() => parseNodeSuiteArgs(["--shard", "5", "--total-shards", "4"]), RangeError);
  assert.throws(() => parseNodeSuiteArgs(["--shard", "0"]), RangeError);
  assert.throws(() => parseNodeSuiteArgs(["--bogus"]), /Unknown node-suite argument/);

  assert.equal(usesModuleMocks("test/attachment-parsers.test.js", PROJECT_ROOT), false);
  assert.equal(usesModuleMocks("test/api-session.test.js", PROJECT_ROOT), true);
});

test("buildCloudNodeTask sets isolated NODE_TEST_CONTEXT and module-mock flags without V8 binary IPC", () => {
  assert.equal(CLOUD_NODE_TEST_CONTEXT, "isolated");

  const parserTask = buildCloudNodeTask("test/attachment-parsers.test.js", { root: PROJECT_ROOT, timeoutMs: 120_000 });
  assert.equal(parserTask.env.NODE_TEST_CONTEXT, "isolated");
  assert.notEqual(parserTask.env.NODE_TEST_CONTEXT, "child-v8");
  assert.equal(parserTask.timeoutMs, 120_000);
  assert.ok(parserTask.args.includes("--test-isolation=none"));
  assert.ok(parserTask.args.includes("--test-reporter=tap"));
  assert.equal(parserTask.args.includes("--experimental-test-module-mocks"), false);
  assert.equal(parserTask.args.at(-1), "test/attachment-parsers.test.js");

  const mockTask = buildCloudNodeTask("test/api-session.test.js", { root: PROJECT_ROOT });
  assert.equal(mockTask.env.NODE_TEST_CONTEXT, "isolated");
  assert.ok(mockTask.args.includes("--experimental-test-module-mocks"));
});

test("formatFailureLog retains early subtest failure details alongside trailing TAP summary", () => {
  const lines = [
    "TAP version 13",
    "ok 1 - first test passes",
    "ok 2 - second test passes",
    "# Subtest: failing early subtest",
    "not ok 3 - failing early subtest",
    "  ---",
    "  duration_ms: 60123.4",
    "  error: 'AssertionError [ERR_ASSERTION]: boom'",
    "  ...",
  ];
  for (let i = 4; i <= 180; i += 1) lines.push(`ok ${i} - passing test #${i}`);
  lines.push("1..180", "# tests 180", "# pass 179", "# fail 1");

  const formatted = formatFailureLog(lines.join("\n"));
  assert.match(formatted, /# Subtest: failing early subtest/);
  assert.match(formatted, /not ok 3 - failing early subtest/);
  assert.match(formatted, /AssertionError \[ERR_ASSERTION\]: boom/);
  assert.match(formatted, /--- \.\.\. ---/);
  assert.match(formatted, /# fail 1$/);
  assert.ok(formatted.split("\n").length <= 160);
});
