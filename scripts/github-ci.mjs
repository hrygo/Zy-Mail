#!/usr/bin/env node
/**
 * Hosted GitHub CI orchestrator.
 *
 * Uses shallow `git diff` in `quick-check` to run fast static/contract/docs
 * gates first, then fans out affected downstream Linux jobs (`webui-and-compat`,
 * `knowledge-and-probes`, and 4 LPT-balanced `node-suite` shards), Windows smoke,
 * and the macOS desktop check in parallel. Pull requests and main pushes share
 * the same changed-path routing; only release workflows build installers.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runTasks } from "./lib/task-runner.js";
import { discoverTestFiles } from "./lib/test-discovery.js";
import { scheduleTestFiles } from "./lib/test-scheduler.js";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const CLOUD_EXCLUDED_NODE_TESTS = Object.freeze([
  // Writes shared dist/ release bundles; covered by release-validation.yml and npm run verify.
  "test/release-package.test.js",
  // Launches real Playwright Chromium; covered by release-validation.yml and npm run ci.
  "packages/dsh-mail/test/client-shape.test.mjs",
  // Requires complete local Git history / historical release tags absent from shallow CI clones;
  // covered locally by npm run ci and npm run verify.
  "test/release-test-efficiency.test.js",
  "test/upgrade-accept-resume.test.js",
  "test/upgrade-activation.test.js",
  "test/upgrade-archive-verification.test.js",
  "test/upgrade-command.test.js",
  "test/upgrade-frozen-windows.test.js",
  "test/upgrade-install-coordinator.test.js",
  "test/upgrade-install.test.js",
  "test/upgrade-legacy.test.js",
  "test/upgrade-matrix.test.js",
  "test/upgrade-policy.test.js",
  "test/upgrade-resume.test.js",
  "test/upgrade-service.test.js",
  "test/upgrade-skill.test.js",
  "test/upgrade-source-catalog.test.js",
  "test/upgrade-source.test.js",
  "test/upgrade-write-intent-tail.test.js",
]);

const CLOUD_EXCLUDED_SET = new Set(CLOUD_EXCLUDED_NODE_TESTS);

// Empirical runtime weights (seconds on Apple Silicon baseline) used by LPT
// sharding so multi-process suites spread evenly across hosted 2-vCPU shards.
export const TEST_WEIGHT_HINTS = Object.freeze({
  "test/daily-automation-guard.test.js": 108,
  "test/agent-eval-harness.test.js": 67,
  "test/daily-analysis-read.test.js": 53,
  "test/cli-machine-help.test.js": 34,
  "test/mail-draft-cli.test.js": 33,
  "test/migration-command.test.js": 26,
  "test/todo-agent-json.test.js": 22,
  "test/cli-query-schema-precision.test.js": 17,
  "test/cli-strict-input.test.js": 17,
  "test/daily-run-isolation.test.js": 16,
  "test/sync-github-snapshot.test.js": 16,
  "test/login-flow.test.js": 15,
  "test/situations-cli.test.js": 14,
  "test/topics-cli.test.js": 14,
  "test/daily-local-attachment-evidence.test.js": 13,
  "test/send-mail-cli.test.js": 11,
  "test/pipeline-agent-readonly.test.js": 11,
  "test/behavior-eval.test.js": 11,
  "test/context-pack-cli.test.js": 10,
  "test/attachment-text-cli.test.js": 10,
  "test/upgrade-release-identity.test.js": 9,
  "test/workspace-agent-readonly.test.js": 9,
  "test/attachment-import-cli.test.js": 9,
  "test/email-templates-cli.test.js": 9,
  "test/mail-context-cli.test.js": 8,
  "test/daily-automation-guard-integration.test.js": 8,
  "test/online-update-cli.test.js": 8,
  "packages/dsh-mail/test/upgrade-lifecycle.test.mjs": 8,
  "test/measure-agent-efficiency.test.js": 7,
  "test/readonly-operation-boundary.test.js": 7,
  "test/attachment-register-agent-precision.test.js": 7,
  "test/cli-agent-routing.test.js": 6,
  "test/delivery-reconcile-cli.test.js": 5,
  "test/contact-bindings-cli.test.js": 5,
  "test/query-agent-errors.test.js": 5,
});

const DOC_ONLY_PREFIX = /^(?:docs\/(?!plans\/2026-10-03-knowledge-v2\/)|issues\/|\.github\/ISSUE_TEMPLATE\/)/u;

const WEBUI_PREFIXES = ["webui/", "src/webui/", "src/adapters/sidecar/", "contracts/"];
const WEBUI_EXACT = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  ".github/workflows/ci.yml",
  "scripts/github-ci.mjs",
]);

const NODE_FULL_PREFIXES = [
  "src/",
  "bin/",
  "scripts/",
  "packages/",
  "test/",
  "skill/",
  "contracts/",
  "schemas/",
  "config/",
  "templates/",
];
const NODE_FULL_EXACT = new Set([
  "install.sh",
  "setup.ps1",
  "Makefile",
  "package.json",
  "package-lock.json",
  ".github/workflows/ci.yml",
]);

const KNOWLEDGE_V2_PREFIXES = [
  "src/knowledge/",
  "src/db/",
  "src/workspace/",
  "src/operations/",
  "src/cli/",
  "schemas/knowledge-v2/",
  "scripts/knowledge-v2/",
  "test/knowledge-v2/",
  "docs/plans/2026-10-03-knowledge-v2/",
];
const KNOWLEDGE_V2_EXACT = new Set([
  "package.json",
  "package-lock.json",
  ".github/workflows/ci.yml",
  "scripts/github-ci.mjs",
]);

const PROBES_PREFIXES = ["src/", "bin/", "skill/", "contracts/", "scripts/probes/"];
const PROBES_EXACT = new Set([
  "scripts/lib/probe-runner.js",
  "scripts/run-probes.js",
  "package.json",
  "package-lock.json",
  ".github/workflows/ci.yml",
  "scripts/github-ci.mjs",
]);

const WINDOWS_SMOKE_PREFIXES = [
  "src/install/",
  "src/upgrade/",
  "src/update/",
  "src/platform/",
  "packages/dsh-mail/",
  "scripts/",
];
const WINDOWS_SMOKE_EXACT = new Set([
  "setup.ps1",
  "src/auth/browser-runtime.js",
  "package.json",
  "package-lock.json",
  ".gitattributes",
  ".github/workflows/ci.yml",
  "test/install-windows.test.js",
  "test/install-service.test.js",
  "test/install-bootstrap.test.js",
  "test/install-engine.test.js",
  "test/online-bootstrap-launchers.test.js",
  "test/online-update-apply.test.js",
  "test/print-install-command.test.js",
  "test/webui-update-status.test.js",
]);

export const WINDOWS_SMOKE_TESTS = Object.freeze([
  "test/install-windows.test.js",
  "test/install-service.test.js",
  "test/install-bootstrap.test.js",
  "test/install-engine.test.js",
  "test/online-bootstrap-launchers.test.js",
  "test/online-update-apply.test.js",
  "test/print-install-command.test.js",
  "test/webui-update-status.test.js",
  "packages/dsh-mail/test/setup.test.mjs",
  "packages/dsh-mail/test/status.test.mjs",
  "packages/dsh-mail/test/email-routes.test.mjs",
  "packages/dsh-mail/test/launch.test.mjs",
  "packages/dsh-mail/test/agent-cli-readiness.test.mjs",
]);

// Desktop shell and desktop build pipeline paths from the retired
// desktop-release `pull_request` trigger. A desktop change routes to the
// lightweight macOS `desktop-check` job instead of building installers.
const DESKTOP_CHECK_PREFIXES = ["desktop/", "packages/dsh-mail/"];
const DESKTOP_CHECK_EXACT = new Set([
  "package.json",
  "package-lock.json",
  "webui/package.json",
  "webui/brand-define.mjs",
  "webui/vite.config.ts",
  "webui/vitest.config.ts",
  "webui/org-defaults.mjs",
  "webui/src/main.tsx",
  "webui/src/env.d.ts",
  "webui/src/utils/hostSurface.ts",
  "webui/src/components/StandaloneDesktopStatusBanner.tsx",
  "webui/src/utils/orgMailDefaults.ts",
  "webui/src/styles/desktop-bridge.css",
  "config/brand.public.json",
  "config/brand.schema.json",
  "src/product-profile.js",
  "src/webui/routes/auth-session-import.js",
  "src/webui/routes/runtime-surface.js",
  "src/auth/desktop-browser-guard.js",
  "scripts/apply-brand.mjs",
  "scripts/stage-desktop-sidecar.mjs",
  "scripts/desktop-local-build.mjs",
  "scripts/desktop-release-assets.mjs",
  "scripts/desktop-size-report.mjs",
  "scripts/setup-desktop-toolchain.sh",
  "test/apply-brand.test.js",
  "test/product-profile-onboarding.test.js",
  "test/release-workflow.test.js",
  "test/desktop-size-report.test.js",
  ".github/workflows/desktop-release.yml",
  ".github/workflows/ci.yml",
  "scripts/github-ci.mjs",
]);

function normalizePath(file) {
  return String(file).replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
}

function matchesAny(file, prefixes, exactSet) {
  if (exactSet.has(file)) return true;
  return prefixes.some((prefix) => file.startsWith(prefix));
}

export function isDocOnlyFile(file) {
  const normalized = normalizePath(file);
  if (!normalized) return false;
  if (DOC_ONLY_PREFIX.test(normalized)) return true;
  return normalized.endsWith(".md") && !normalized.startsWith("skill/");
}

export function classifyChanges(files = [], { forceFull = false } = {}) {
  const normalized = files.map(normalizePath).filter(Boolean);
  if (forceFull || normalized.length === 0) {
    return {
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
      changedCount: normalized.length,
    };
  }

  if (normalized.every(isDocOnlyFile)) {
    return {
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
      changedCount: normalized.length,
    };
  }

  const webui = normalized.some((file) => matchesAny(file, WEBUI_PREFIXES, WEBUI_EXACT));
  const nodeFull = normalized.some((file) => matchesAny(file, NODE_FULL_PREFIXES, NODE_FULL_EXACT));
  const knowledgeV2 = normalized.some((file) => matchesAny(file, KNOWLEDGE_V2_PREFIXES, KNOWLEDGE_V2_EXACT));
  const probes = normalized.some((file) => matchesAny(file, PROBES_PREFIXES, PROBES_EXACT));
  const windows = normalized.some((file) => matchesAny(file, WINDOWS_SMOKE_PREFIXES, WINDOWS_SMOKE_EXACT));
  const desktop = normalized.some((file) => matchesAny(file, DESKTOP_CHECK_PREFIXES, DESKTOP_CHECK_EXACT));
  const isFull = webui && nodeFull && knowledgeV2 && probes && windows && desktop;

  return {
    scope: isFull ? "full" : "scoped-pr",
    docsOnly: false,
    webui,
    nodeContracts: true,
    nodeFull,
    knowledgeV2,
    probes,
    minNode: true,
    windows,
    desktop,
    changedCount: normalized.length,
  };
}

function tryGitDiff(root, args) {
  try {
    const output = execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output.split(/\r?\n/u).map(normalizePath).filter(Boolean);
  } catch {
    return null;
  }
}

export function detectChangedFiles({
  eventName = process.env.GITHUB_EVENT_NAME ?? "",
  mode = process.env.GITHUB_CI_MODE ?? "auto",
  before = process.env.GITHUB_EVENT_BEFORE ?? "",
  root = PROJECT_ROOT,
} = {}) {
  if (mode === "full") return { forceFull: true, files: [] };
  if (eventName === "push") {
    // push 与 PR 一样按变更路径路由，不再无条件跑完整重套件。优先用 push
    // 事件自带的 before..HEAD 范围；浅克隆取不到 before 时保守回退 full。
    if (/^[0-9a-f]{40}$/u.test(before) && !/^0+$/u.test(before)) {
      const files = tryGitDiff(root, ["diff", "--name-only", before, "HEAD"]);
      if (files && files.length > 0) return { forceFull: false, files };
      return { forceFull: true, files: [] };
    }
    // 本地模拟或事件缺少 before 时：squash merge 的 HEAD^1 即合入前的 main。
    const files = tryGitDiff(root, ["diff", "--name-only", "HEAD^1", "HEAD"]);
    if (files && files.length > 0) return { forceFull: false, files };
    return { forceFull: true, files: [] };
  }
  if (eventName === "pull_request") {
    const files = tryGitDiff(root, ["diff", "--name-only", "HEAD^1", "HEAD^2"]);
    if (files && files.length > 0) return { forceFull: false, files };
    return { forceFull: true, files: [] };
  }
  if (eventName === "workflow_dispatch" && mode === "auto") {
    const files = tryGitDiff(root, ["diff", "--name-only", "HEAD^1", "HEAD"]);
    if (files && files.length > 0) return { forceFull: false, files };
    return { forceFull: true, files: [] };
  }
  return { forceFull: true, files: [] };
}

export function discoverCloudNodeTests(root = PROJECT_ROOT) {
  const discovered = discoverTestFiles(root, { includeUntracked: false });

  const excluded = [];
  const eligible = [];
  for (const file of discovered) {
    if (CLOUD_EXCLUDED_SET.has(file)) excluded.push(file);
    else eligible.push(file);
  }
  return {
    included: scheduleTestFiles(eligible),
    excluded: excluded.sort(),
    total: discovered.length,
  };
}

export function partitionCloudNodeTests(files, shardIndex = 1, totalShards = 1) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new RangeError(`totalShards must be a positive integer, got ${totalShards}`);
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > totalShards) {
    throw new RangeError(`shardIndex must be between 1 and ${totalShards}, got ${shardIndex}`);
  }
  if (totalShards === 1) return scheduleTestFiles(files);

  const buckets = Array.from({ length: totalShards }, () => ({ weight: 0, files: [] }));
  const ranked = [...files].sort((left, right) => {
    const diff = (TEST_WEIGHT_HINTS[right] ?? 1) - (TEST_WEIGHT_HINTS[left] ?? 1);
    return diff !== 0 ? diff : left.localeCompare(right);
  });
  for (const file of ranked) {
    let target = buckets[0];
    for (let index = 1; index < buckets.length; index += 1) {
      if (buckets[index].weight < target.weight) target = buckets[index];
    }
    target.files.push(file);
    target.weight += TEST_WEIGHT_HINTS[file] ?? 1;
  }
  return scheduleTestFiles(buckets[shardIndex - 1].files);
}

export function parseNodeSuiteArgs(argv = []) {
  let shard = 1;
  let totalShards = 1;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let flag = arg;
    let inlineValue = null;
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      flag = arg.slice(0, eqIndex);
      inlineValue = arg.slice(eqIndex + 1);
    }
    if (flag === "--shard" || flag === "--total-shards") {
      const raw = inlineValue ?? argv[++index];
      if (!/^\d+$/u.test(raw ?? "")) {
        throw new RangeError(`${flag} requires a positive integer value, got ${JSON.stringify(raw)}`);
      }
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 1) throw new RangeError(`${flag} must be >= 1, got ${parsed}`);
      if (flag === "--shard") shard = parsed;
      else totalShards = parsed;
    } else {
      throw new Error(`Unknown node-suite argument: ${arg}`);
    }
  }
  if (shard > totalShards) {
    throw new RangeError(`--shard (${shard}) cannot exceed --total-shards (${totalShards})`);
  }
  return { shard, totalShards };
}

export const CLOUD_NODE_TEST_CONTEXT = "isolated";

export function usesModuleMocks(filePath, root = PROJECT_ROOT) {
  const source = readFileSync(resolve(root, filePath), "utf8");
  return /\bmock\.module\b/u.test(source);
}

/**
 * Build one cloud Node test task with a non-`child-v8` NODE_TEST_CONTEXT so `src/`
 * test-mode guards activate while `--test-reporter=tap` emits readable ASCII text.
 */
export function buildCloudNodeTask(file, { root = PROJECT_ROOT, timeoutMs = 180_000 } = {}) {
  const args = ["--test", "--test-isolation=none", "--test-reporter=tap"];
  if (usesModuleMocks(file, root)) args.push("--experimental-test-module-mocks");
  args.push(file);
  return {
    name: file,
    command: process.execPath,
    args,
    cwd: root,
    env: { NODE_TEST_CONTEXT: CLOUD_NODE_TEST_CONTEXT },
    timeoutMs,
  };
}

function mergeLineRanges(ranges) {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    if (start >= end) continue;
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * Preserve early TAP `not ok` subtest failures plus the trailing summary even in long logs.
 */
export function formatFailureLog(content, { maxLines = 160, tailLines = 40, maxBlockLines = 40 } = {}) {
  if (typeof content !== "string" || !content.trimEnd()) return "(empty output)";
  const allLines = content.trimEnd().split("\n");
  if (allLines.length <= maxLines) return allLines.join("\n");

  const failureRanges = [];
  for (let index = 0; index < allLines.length; index += 1) {
    if (!/^\s*not ok\b/u.test(allLines[index])) continue;
    const prev = failureRanges.at(-1);
    const hasSubtestHeader = index > 0 && /^\s*#\s*Subtest:/u.test(allLines[index - 1])
      && (!prev || prev[1] <= index - 1);
    const start = hasSubtestHeader ? index - 1 : index;
    const limit = Math.min(allLines.length, index + maxBlockLines);
    let end = index + 1;
    while (end < limit && !/^\s*(?:not )?ok\b|^\s*#\s*Subtest:|^1\.\.\d+\s*$/u.test(allLines[end])) {
      end += 1;
    }
    failureRanges.push([start, end]);
  }

  if (failureRanges.length === 0) return allLines.slice(-maxLines).join("\n");

  const tailStart = Math.max(0, allLines.length - tailLines);
  const tailRange = [tailStart, allLines.length];
  const mergedFailures = mergeLineRanges(failureRanges);
  const selected = [];
  let remainingBudget = Math.max(0, maxLines - (tailRange[1] - tailRange[0]));

  for (const [start, end] of mergedFailures) {
    if (start >= tailStart) break;
    if (remainingBudget <= 1) break;
    remainingBudget -= 1;
    const cappedEnd = Math.min(tailStart, end, start + remainingBudget);
    if (cappedEnd <= start) break;
    selected.push([start, cappedEnd]);
    remainingBudget -= cappedEnd - start;
  }
  selected.push(tailRange);

  const output = [];
  for (const [start, end] of mergeLineRanges(selected)) {
    if (output.length > 0 && start > 0) output.push("--- ... ---");
    output.push(...allLines.slice(start, end));
  }
  return output.slice(0, maxLines).join("\n");
}

function readFailureLog(path) {
  try {
    return formatFailureLog(readFileSync(path, "utf8"));
  } catch {
    return "(log file unavailable)";
  }
}

export async function runCloudNodeSuite({
  root = PROJECT_ROOT,
  env = process.env,
  concurrency = Number(env.ZYMAIL_TEST_WORKERS ?? 2),
  timeoutMs = Number(env.ZYMAIL_TEST_TASK_TIMEOUT_MS ?? 420_000),
  shard = 1,
  totalShards = 1,
} = {}) {
  const { included: allIncluded, excluded } = discoverCloudNodeTests(root);
  const included = partitionCloudNodeTests(allIncluded, shard, totalShards);
  const output = mkdtempSync(join(tmpdir(), "zymail-cloud-ci-"));
  const tasks = included.map((file) => buildCloudNodeTask(file, { root, timeoutMs }));
  const active = new Map();
  let completed = 0;
  let failed = 0;
  const start = Date.now();
  console.log(
    `Cloud Node suite [shard ${shard}/${totalShards}]: running ${included.length} of ${allIncluded.length} files (${excluded.length} local-only excluded, workers=${concurrency}, timeout=${Math.round(timeoutMs / 1000)}s)`,
  );
  const heartbeat = setInterval(() => {
    const now = Date.now();
    const activeList = [...active.entries()]
      .slice(0, 4)
      .map(([name, startedAt]) => `${name} (${((now - startedAt) / 1000).toFixed(0)}s)`)
      .join(", ");
    console.log(
      `[shard ${shard}/${totalShards}] progress: ${completed}/${included.length} completed, ${failed} failed${activeList ? `, active: ${activeList}` : ""}`,
    );
  }, 30_000);
  heartbeat.unref?.();

  try {
    const results = await runTasks(tasks, {
      output,
      concurrency,
      isolated: true,
      env,
      timeoutMs,
      log: (line) => {
        if (line.startsWith("FAIL ") || line.startsWith("RETAIN ")) console.log(line);
      },
      onTaskStart: (task) => {
        active.set(task.name, Date.now());
      },
      onTaskComplete: (result) => {
        active.delete(result.name);
        completed += 1;
        if (result.exit_code !== 0) {
          failed += 1;
          process.stderr.write(
            `\n=== FAILED: ${result.name} (${result.duration_s.toFixed(2)}s${result.timed_out ? ", TIMEOUT" : ""}) ===\n${readFailureLog(result.log_path)}\n`,
          );
        }
      },
    });
    const duration = (Date.now() - start) / 1000;
    const failures = results.filter((row) => row.exit_code !== 0);
    const slowest = [...results].sort((left, right) => right.duration_s - left.duration_s).slice(0, 5);
    console.log(
      `[shard ${shard}/${totalShards}] slowest: ${slowest.map((row) => `${row.name}=${row.duration_s.toFixed(1)}s`).join(", ")}`,
    );
    if (env.GITHUB_STEP_SUMMARY) {
      const icon = failures.length === 0 ? "✅" : "❌";
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `- ${icon} **Node shard ${shard}/${totalShards}**: ${results.length - failures.length}/${results.length} passed in ${duration.toFixed(1)}s (slowest: ${slowest[0]?.name ?? "n/a"} ${slowest[0]?.duration_s.toFixed(1) ?? "0.0"}s)\n`,
      );
    }
    const summaryLine = `Cloud Node suite [shard ${shard}/${totalShards}]: ${results.length - failures.length}/${results.length} passed (${excluded.length} local-only excluded) in ${duration.toFixed(1)}s`;
    if (failures.length > 0) {
      process.stderr.write(`\n${summaryLine}\n`);
      process.exitCode = failures[0]?.exit_code ?? 1;
      return {
        passed: results.length - failures.length,
        total: results.length,
        excluded: excluded.length,
        failures,
        duration_s: duration,
      };
    }
    console.log(summaryLine);
    return { passed: results.length, total: results.length, excluded: excluded.length, failures: [], duration_s: duration };
  } finally {
    clearInterval(heartbeat);
    rmSync(output, { recursive: true, force: true });
  }
}

export async function runWindowsSmokeSuite({
  root = PROJECT_ROOT,
  env = process.env,
  concurrency = Number(env.ZYMAIL_TEST_WORKERS ?? 2),
  timeoutMs = Number(env.ZYMAIL_TEST_TASK_TIMEOUT_MS ?? 600_000),
} = {}) {
  const output = mkdtempSync(join(tmpdir(), "zymail-win-ci-"));
  const tasks = WINDOWS_SMOKE_TESTS.map((file) => buildCloudNodeTask(file, { root, timeoutMs }));
  const start = Date.now();
  console.log(
    `Windows smoke suite: running ${tasks.length} isolated files (workers=${concurrency}, timeout=${Math.round(timeoutMs / 1000)}s)`,
  );
  try {
    const results = await runTasks(tasks, {
      output,
      concurrency,
      isolated: true,
      env,
      timeoutMs,
      log: (line) => {
        if (line.startsWith("FAIL ") || line.startsWith("RETAIN ")) console.log(line);
      },
      onTaskComplete: (result) => {
        if (result.exit_code !== 0) {
          process.stderr.write(
            `\n=== FAILED: ${result.name} (${result.duration_s.toFixed(2)}s${result.timed_out ? ", TIMEOUT" : ""}) ===\n${readFailureLog(result.log_path)}\n`,
          );
        }
      },
    });
    const duration = (Date.now() - start) / 1000;
    const failures = results.filter((row) => row.exit_code !== 0);
    const slowest = [...results].sort((left, right) => right.duration_s - left.duration_s).slice(0, 5);
    // PowerShell start-up dominates these files and varies between runners, so
    // record the per-file clock even on a green run: the next budget decision
    // needs the real distribution, not the timeout that happened to fire.
    console.log(`[windows] slowest: ${slowest.map((row) => `${row.name}=${row.duration_s.toFixed(1)}s`).join(", ")}`);
    if (env.GITHUB_STEP_SUMMARY) {
      const icon = failures.length === 0 ? "✅" : "❌";
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `- ${icon} **Windows smoke suite**: ${results.length - failures.length}/${results.length} passed in ${duration.toFixed(1)}s (slowest: ${slowest[0]?.name ?? "n/a"} ${slowest[0]?.duration_s.toFixed(1) ?? "0.0"}s)\n`,
      );
    }
    const summaryLine = `Windows smoke suite: ${results.length - failures.length}/${results.length} passed in ${duration.toFixed(1)}s`;
    if (failures.length > 0) {
      process.stderr.write(`\n${summaryLine}\n`);
      process.exitCode = failures[0]?.exit_code ?? 1;
      return { passed: results.length - failures.length, total: results.length, failures, duration_s: duration };
    }
    console.log(summaryLine);
    return { passed: results.length, total: results.length, failures: [], duration_s: duration };
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

const QUICK_GATES = [
  ["Dependency audit (`npm audit --omit=dev`)", "CI_OUTCOME_AUDIT"],
  ["Source, contracts & docs build", "CI_OUTCOME_CONTRACTS"],
  ["Doc & release consistency", "CI_OUTCOME_DOCS_TESTS"],
  ["Selected CLI/release contracts", "CI_OUTCOME_NODE_CONTRACTS"],
];

function formatOutcome(outcome) {
  if (!outcome || outcome === "skipped") return "⏭️ skipped";
  if (outcome === "success") return "✅ success";
  if (outcome === "failure") return "❌ failure";
  if (outcome === "cancelled") return "🚫 cancelled";
  return outcome;
}

function formatScheduled(flag) {
  return flag === "true" ? "🔄 scheduled" : "⏭️ skipped";
}

export function renderStepSummary(env = process.env) {
  const scope = env.CI_SCOPE || "unknown";
  const changedCount = env.CI_CHANGED_COUNT ?? "0";
  const webuiOrMinNode = env.CI_PLAN_WEBUI === "true" || env.CI_PLAN_MIN_NODE === "true" ? "true" : "false";
  const knowledgeOrProbes = env.CI_PLAN_KNOWLEDGE_V2 === "true" || env.CI_PLAN_PROBES === "true" ? "true" : "false";
  const lines = [
    "### Zy-Mail CI Gate Plan & Quick-Check Summary",
    "",
    `- **Scope**: \`${scope}\` (${changedCount} changed files inspected)`,
    `- **Runner**: \`${env.RUNNER_OS || process.platform}\` (${env.RUNNER_ARCH || process.arch})`,
    "",
    "| Quick-Check Gate | Outcome |",
    "| --- | --- |",
    ...QUICK_GATES.map(([label, key]) => `| ${label} | ${formatOutcome(env[key])} |`),
    "",
    "| Downstream Parallel Job | Routing |",
    "| --- | --- |",
    `| WebUI tests, build & Node 22.16.0 compat (\`webui-and-compat\`) | ${formatScheduled(webuiOrMinNode)} (webui=\`${env.CI_PLAN_WEBUI ?? "false"}\`, min_node=\`${env.CI_PLAN_MIN_NODE ?? "false"}\`) |`,
    `| Knowledge V2 & Agent probes (\`knowledge-and-probes\`) | ${formatScheduled(knowledgeOrProbes)} (knowledge_v2=\`${env.CI_PLAN_KNOWLEDGE_V2 ?? "false"}\`, probes=\`${env.CI_PLAN_PROBES ?? "false"}\`) |`,
    `| Cloud-eligible Node suite (\`node-suite\`, 4 LPT shards) | ${formatScheduled(env.CI_PLAN_NODE_FULL)} |`,
    `| Windows scripts dry-run & smoke (\`windows-smoke\`, \`windows-2025\`) | ${formatScheduled(env.CI_PLAN_WINDOWS)} |`,
    `| Desktop Rust, WebUI & sidecar check (\`desktop-check\`, \`macos-15\`) | ${formatScheduled(env.CI_PLAN_DESKTOP)} |`,
    "",
    `> Excluded from hosted \`ci.yml\` (${CLOUD_EXCLUDED_NODE_TESTS.length} files): 1 packaging writer (\`test/release-package.test.js\`), 1 real Chromium launch (\`packages/dsh-mail/test/client-shape.test.mjs\`), and 17 historical-git upgrade fixtures — covered by \`npm run ci\` / \`npm run verify\` and \`release-validation.yml\`.`,
    "",
  ];
  return lines.join("\n");
}

function writePlanOutput(plan, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  const lines = [
    `scope=${plan.scope}`,
    `docs_only=${plan.docsOnly}`,
    `webui=${plan.webui}`,
    `node_contracts=${plan.nodeContracts}`,
    `node_full=${plan.nodeFull}`,
    `knowledge_v2=${plan.knowledgeV2}`,
    `probes=${plan.probes}`,
    `min_node=${plan.minNode}`,
    `windows=${plan.windows}`,
    `desktop=${plan.desktop}`,
    `changed_count=${plan.changedCount}`,
  ];
  appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === "plan") {
    const detected = detectChangedFiles();
    const plan = classifyChanges(detected.files, { forceFull: detected.forceFull });
    writePlanOutput(plan);
    console.log(JSON.stringify(plan, null, 2));
  } else if (command === "node-suite") {
    const { shard, totalShards } = parseNodeSuiteArgs(process.argv.slice(3));
    await runCloudNodeSuite({ shard, totalShards });
  } else if (command === "windows-suite") {
    await runWindowsSmokeSuite();
  } else if (command === "summary") {
    const markdown = renderStepSummary();
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
    } else {
      process.stdout.write(markdown);
    }
  } else {
    console.error("Usage: node scripts/github-ci.mjs <plan|node-suite|windows-suite|summary>");
    process.exitCode = 1;
  }
}
