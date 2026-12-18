# 日报流水线 Agent 回执与可观测性实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `zy-mail daily --agent-json` 和相关日报流水线命令返回可验证、可移植、不会误报完成状态的结构化结果，并保持普通 CLI 与 WebUI 行为不变。

**Architecture:** 新增一个纯数据辅助模块统一生成日报回执的运行时绝对路径、`ZYMAIL_HOME` 相对引用、cursor、计数和步骤结构；`run-all.js` 只在 `ZYMAIL_AGENT_JSON=1` 时切换日志通道并输出单一 `command-result-v1`。部署采用失败关闭策略，只有所有关键步骤完成后才归档暂存产物、邮件和 pipeline run；Feishu 发送成功但没有回读证据时返回 `sent_unverified`，不冒充已验证成功。WebUI 路由、服务和前端文件不参与实现。

**Tech Stack:** Node.js ESM、`node:test`、SQLite、现有 `command-result-v1`/`briefing-v2`/`agent-analysis-v1` 契约、现有 `ZYMAIL_HOME` 路径体系。

**Spec:** `docs/specs/design/2026-08-27-daily-pipeline-agent-result-observability-design.md`

## Global Constraints

- 默认日报不执行 `fetch`；只有用户显式传入 `--fetch` 才访问远端。
- 运行时绝对路径只用于当前安装实例的即时交接；跨用户、跨机器或持久化交接使用 `path_refs` 相对 `ZYMAIL_HOME` 解析。
- 不修改 `webui/` 路由、服务、前端代码、同步调度、邮件读取、线程、附件和既有 briefing/analysis/Feishu/Markdown 语义。
- 普通文本模式继续输出现有可读日志；Agent 模式 stdout 只包含一个 JSON envelope，日志写 stderr。
- 失败时保留可恢复的 Markdown 与 briefing snapshot，不写入当日 `deploy-state.status=done`，不把 `pipeline_runs.status` 标记为 `completed`。
- 不新增依赖，不把凭据、邮件正文或固定用户目录写入回执、Skill、测试和文档。

---

### Task 1: 建立可移植的日报回执数据模型

**Files:**
- Create: `src/services/pipeline-agent-result.js`
- Create: `test/pipeline-agent-result.test.js`

**Interfaces:**
- Produces `PIPELINE_PATH_REFS`，包含 `briefing`、`briefing_snapshot`、`analysis`、`output_dir`、`archive_dir`、`action_items`、`feishu_card`、`deploy_state` 的 `ZYMAIL_HOME` 相对路径。
- Produces `buildPipelinePathData(runtimePaths = paths)`，返回 `{ paths, path_refs }`；`paths` 使用传入安装实例的绝对路径，`path_refs.root` 固定为 `ZYMAIL_HOME`。
- Produces `buildPipelineResultData({ phase, run, briefing, counts, steps, runtimePaths = paths, extraData = {} })`，返回包含 `pipeline: "daily"`、`phase`、`run_id`、`cursor`、`counts`、`steps` 和路径数据的对象。
- Produces `createPipelineAgentResult({ command, status, code, message, phase, run, briefing, counts, steps, runtimePaths = paths, nextAction, sideEffects, retryable, warnings, extraData })`，委托现有 `createAgentResult`，不复制顶层契约逻辑。

- [ ] **Step 1: Write the failing tests**

```js
import assert from "node:assert/strict";
import test from "node:test";
import { buildPipelinePathData, buildPipelineResultData } from "../src/services/pipeline-agent-result.js";

test("pipeline paths expose runtime paths and portable ZYMAIL_HOME references", () => {
  const runtimePaths = {
    agentBrief: "/tmp/user-a/.zymail/data/agent-briefing.json",
    obsidianOut: "/tmp/user-a/.zymail/data/obsidian-output",
    obsidianArchive: "/tmp/user-a/.zymail/data/obsidian-archive",
    agentAnalysis: "/tmp/user-a/.zymail/data/agent-analysis.json",
    actionItems: "/tmp/user-a/.zymail/data/action-items.json",
    feishuCard: "/tmp/user-a/.zymail/data/feishu-card.json",
    deployState: "/tmp/user-a/.zymail/data/deploy-state.json",
  };

  const result = buildPipelinePathData(runtimePaths);
  assert.equal(result.paths.briefing, runtimePaths.agentBrief);
  assert.equal(result.path_refs.root, "ZYMAIL_HOME");
  assert.equal(result.path_refs.briefing, "data/agent-briefing.json");
  assert.equal(result.path_refs.output_dir, "data/obsidian-output");
  assert.doesNotMatch(JSON.stringify(result.path_refs), /user-a|tmp/);
});

test("pipeline result data preserves committed cursor and normalized counts", () => {
  const result = buildPipelineResultData({
    phase: "mechanical",
    run: { runId: "daily-run-1", startIndex: 4, endIndex: 7, status: "ready" },
    briefing: {
      run_id: "daily-run-1",
      cursor: { start_exclusive: 4, end_inclusive: 7, committed: true },
      emails: [{ level: "P0" }, { level: "P1" }, { level: "P1" }],
    },
    steps: [{ name: "mechanical", status: "ready" }],
    runtimePaths: {
      agentBrief: "/tmp/test/data/agent-briefing.json",
      obsidianOut: "/tmp/test/data/obsidian-output",
      obsidianArchive: "/tmp/test/data/obsidian-archive",
      agentAnalysis: "/tmp/test/data/agent-analysis.json",
      actionItems: "/tmp/test/data/action-items.json",
      feishuCard: "/tmp/test/data/feishu-card.json",
      deployState: "/tmp/test/data/deploy-state.json",
    },
  });

  assert.equal(result.run_id, "daily-run-1");
  assert.deepEqual(result.cursor, { start_exclusive: 4, end_inclusive: 7, committed: true });
  assert.deepEqual(result.counts, { total: 3, p0: 1, p1: 2, p2: 0 });
  assert.deepEqual(result.steps, [{ name: "mechanical", status: "ready" }]);
});
```

- [ ] **Step 2: Run the focused test and verify it fails**

Run: `node --test test/pipeline-agent-result.test.js`

Expected: FAIL because `src/services/pipeline-agent-result.js` does not exist.

- [ ] **Step 3: Implement the minimal pure helper**

Implement `buildPipelinePathData` with a fixed relative map and the seven fields above. Implement count normalization from either `{ total, p0, p1, p2 }` or briefing email levels, and derive the committed cursor from the briefing when available, otherwise from `run.status` (`ready`/`completed` means committed). `createPipelineAgentResult` must pass `data: buildPipelineResultData(...)` to `createAgentResult` and leave all top-level envelope validation to the existing helper.

- [ ] **Step 4: Run the focused test and verify it passes**

Run: `node --test test/pipeline-agent-result.test.js`

Expected: PASS with no changes to any WebUI file.

- [ ] **Step 5: Commit**

```bash
git add src/services/pipeline-agent-result.js test/pipeline-agent-result.test.js
git commit -m "feat: add portable daily pipeline result data"
```

### Task 2: 让 daily/mechanical/init/deploy 输出单一 Agent envelope

**Files:**
- Modify: `scripts/pipeline/run-all.js`
- Modify: `src/services/pipeline-briefing-recovery.js`
- Modify: `bin/zy-mail.js`
- Create: `test/pipeline-agent-json.test.js`

**Interfaces:**
- `bin/zy-mail.js` 的 `runAgentScript` 继续透传合法子进程 envelope，并额外传递 `ZYMAIL_COMMAND=commandName`。
- `run-all.js` 读取 `ZYMAIL_AGENT_JSON=1`，通过 `log(...args)` 将普通日志写 stderr；底部 `main().then(...)` 在 stdout 写一次 `writeAgentResult(...)`，catch 分支写一次失败 envelope。
- `run-all.js` 为机械阶段返回 `DAILY_BRIEFING_READY`、`DAILY_OUTPUT_STAGED` 或对应阶段结果；回执包含 `paths`、`path_refs`、`run_id`、cursor、`counts`、`date_count`、`thread_count` 和 `next_action`。

- [ ] **Step 1: Write the failing integration tests**

```js
test("public daily agent mode returns one portable structured result", () => {
  const fixture = createCliFixture();
  insertInbound(fixture.db, { message_id: "daily-agent-1", subject: "Daily", date: "2026-08-27T08:00:00+08:00" });
  fixture.db.close();
  const result = spawnSync(process.execPath, [CLI, "daily", "--agent-json", "2026-08-27"], {
    cwd: projectRoot,
    env: { ...process.env, ZYMAIL_HOME: fixture.home },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.schema_version, 1);
  assert.equal(envelope.command, "daily");
  assert.equal(envelope.code, "DAILY_BRIEFING_READY");
  assert.equal(envelope.data.paths.briefing, join(fixture.home, "data", "agent-briefing.json"));
  assert.equal(envelope.data.path_refs.root, "ZYMAIL_HOME");
  assert.equal(envelope.data.path_refs.briefing, "data/agent-briefing.json");
  assert.equal(envelope.data.cursor.committed, true);
  assert.equal(envelope.data.counts.total, 1);
  assert.doesNotMatch(result.stdout, /=== Email Pipeline/);
  assert.match(result.stderr, /Email Pipeline|Phase 1|briefing/i);
  cleanupFixture(fixture);
});
```

Import `createCliFixture`, `insertInbound` and `cleanupFixture` from `test/helpers/cli-fixtures.js`; the fixture creates `mail.db`, runs `initSchema`, inserts one inbound email, and sets no `--fetch`. Use `join` for the expected path; do not use the real mailbox or a fixed home directory.

- [ ] **Step 2: Run the focused test and verify it fails**

Run: `node --test test/pipeline-agent-json.test.js`

Expected: FAIL because the child currently emits human logs on stdout and the wrapper receives an empty legacy `data` object.

- [ ] **Step 3: Implement the Agent-mode boundary**

Add `const AGENT_JSON = process.env.ZYMAIL_AGENT_JSON === "1"` and `const COMMAND_NAME = process.env.ZYMAIL_COMMAND || ...` before the first pipeline log. Replace only `run-all.js` `console.log` calls with `log`, leaving `console.warn`/`console.error` on stderr. Track the current briefing/run and named steps in local context. Return a result object from every early return (`staged output`, `recovered briefing`, `mechanicalOnly`, `no Agent output`, `already deployed`, successful deploy). In the top-level catch, call `errorAgentResult` with the same path/step context and set exit code 1; natural mode keeps the existing `Fatal:` text and nonzero exit.

Pass `ZYMAIL_COMMAND: commandName` in `bin/zy-mail.js` while preserving the existing child environment, stdin inheritance, result pass-through and legacy fallback for non-pipeline scripts. Do not change the default `--fetch` dispatch or any WebUI branch.

- [ ] **Step 4: Run the focused test and verify it passes**

Run: `node --test test/pipeline-agent-json.test.js test/cli-compatibility.test.js test/pipeline-deploy.test.js`

Expected: PASS; human-mode pipeline tests continue to see readable logs and WebUI source remains unchanged.

- [ ] **Step 5: Commit**

```bash
git add bin/zy-mail.js scripts/pipeline/run-all.js test/pipeline-agent-json.test.js
git commit -m "feat: return structured daily pipeline receipts"
```

### Task 3: 让部署步骤失败关闭并区分未验证发送

**Files:**
- Modify: `scripts/pipeline/run-all.js`
- Modify: `scripts/pipeline/upsert-action-items.js`
- Modify: `scripts/pipeline/sync-tasks.js`
- Modify: `test/pipeline-deploy.test.js`
- Modify: `test/pipeline-agent-json.test.js`
- Create: `test/deployment-step-errors.test.js`

**Interfaces:**
- Named step records use `{ name, status, duration_ms, error? }`; allowed statuses are `ready`, `skipped`, `failed`, and `sent_unverified`.
- `run(command, commandArgs, { name })` records a named step before and after `execFileSync`; a nonzero child exit records `failed` and rethrows.
- Missing optional `action-items.json` is `skipped`; malformed JSON or a write/upsert failure is `failed`.
- Missing Feishu configuration records `feishu_tasks`, `feishu_card`, and `feishu_send` as `skipped`; configured send command exit 0 records `feishu_send` as `sent_unverified` because no readback is performed.

- [ ] **Step 1: Write failing regression tests**

Add these cases. Reuse the existing `createDeployFixture` shape from `test/pipeline-deploy.test.js`; define `runAgentDeploy(home)` as a `spawnSync` of `scripts/pipeline/run-all.js --deploy 2026-08-12` with `ZYMAIL_HOME=home` and `ZYMAIL_AGENT_JSON=1`. Define `createDeployFixtureWithBlockedVault()` by setting the existing fixture's `config.toml`, staged Markdown, briefing snapshot, and ready daily pipeline row exactly as the current blocked-Obsidian test does. Define `createDeployFixtureWithSuccessfulLocalDeployAndFakeFeishu()` with a temporary vault, a valid staged Markdown/snapshot, a matching ready daily pipeline row, a valid `feishu-card.json`, and a fake `lark-cli` executable that exits 0 without performing a readback. Define `readPipelineStatus(dataDir, runId)` by opening `join(dataDir, "mail.db")` and selecting `status` from `pipeline_runs`.

```js
test("Agent deploy failure reports steps and preserves completion state", () => {
  const fixture = createDeployFixtureWithBlockedVault();
  const result = runAgentDeploy(fixture.home);
  const envelope = JSON.parse(result.stdout);

  assert.notEqual(result.status, 0);
  assert.equal(envelope.status, "failed");
  assert.equal(envelope.data.steps.find((step) => step.name === "obsidian").status, "failed");
  assert.equal(existsSync(join(fixture.output, "20260812-digest.md")), true);
  assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
  assert.equal(readPipelineStatus(fixture.data, "daily-run-1"), "ready");
  cleanupFixture(fixture);
});

test("configured Feishu send is reported as sent_unverified", () => {
  const fixture = createDeployFixtureWithSuccessfulLocalDeployAndFakeFeishu();
  const result = runAgentDeploy(fixture.home);
  const envelope = JSON.parse(result.stdout);

  assert.equal(result.status, 0);
  assert.equal(envelope.status, "sent_unverified");
  assert.equal(envelope.data.steps.find((step) => step.name === "feishu_send").status, "sent_unverified");
  assert.equal(envelope.next_action.code, "VERIFY_FEISHU_DELIVERY");
  cleanupFixture(fixture);
});
```

Also make the existing human-mode blocked-Obsidian and partial-archive tests assert that the database run remains non-`completed` and no `deploy-state.status=done` is written.

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/pipeline-deploy.test.js test/pipeline-agent-json.test.js test/deployment-step-errors.test.js`

Expected: FAIL because action-item/Feishu errors are currently swallowed, steps are not returned, and configured sends are treated as ordinary success.

- [ ] **Step 3: Implement fail-closed deployment**

In `run-all.js`, validate `action-items.json` before invoking its child. Rethrow action-item, task-sync, card-generation, card-validation, send, archive, mail-archive, pipeline-completion, snapshot cleanup, and deploy-state write failures before the final completion log/state. Keep staged Markdown and snapshot untouched on any failure. Record optional integrations as `skipped` only when they are genuinely not configured or no artifact is required. After local deployment and cleanup succeed, choose top-level status `sent_unverified` if a Feishu send step occurred, otherwise `ready`; use `VERIFY_FEISHU_DELIVERY` as the read-only next action and never auto-resend.

In `upsert-action-items.js`, distinguish a missing file or a valid empty array from malformed JSON; set a nonzero exit code for malformed input and for individual upsert failures. In `sync-tasks.js`, set a nonzero exit code when task creation fails or the completed-task read fails; retain the existing precision filter and no-config skip behavior. These changes let the parent trust child exit codes without changing WebUI action-item APIs.

- [ ] **Step 4: Run the focused tests and verify they pass**

Run: `node --test --test-concurrency=1 test/pipeline-deploy.test.js test/pipeline-agent-json.test.js test/deployment-step-errors.test.js test/feishu-pipeline.test.js test/action-item-service.test.js`

Expected: PASS with staged output retained on failures, no false `done/completed`, and no changes to WebUI routes or services.

- [ ] **Step 5: Commit**

```bash
git add scripts/pipeline/run-all.js scripts/pipeline/upsert-action-items.js scripts/pipeline/sync-tasks.js test/pipeline-deploy.test.js test/pipeline-agent-json.test.js test/deployment-step-errors.test.js
git commit -m "fix: fail closed on daily deployment errors"
```

### Task 4: 更新 Skill 交接并加入分发/回归保护

**Files:**
- Modify: `skill/SKILL.md`
- Modify: `skill/references/daily.md`
- Modify: `skill/references/artifact-contracts.md`
- Modify: `test/skill-routing.test.js`
- Modify: `test/install-docs.test.js`

**Interfaces:**
- Skill 日报流程首先消费 `zy-mail daily --agent-json` 的 `data.paths.briefing`；恢复或跨安装交接时按 `data.path_refs.*` 相对目标 `ZYMAIL_HOME` 解析。
- Skill 明确区分 `ready`、`sent_unverified`、`failed` 和 `needs_user_action`，不扫描 projectless CWD，不读取无关源码，不把退出码单独当验收证据。

- [ ] **Step 1: Write failing documentation assertions**

```js
const daily = readFileSync(resolve(ROOT, "skill/references/daily.md"), "utf8");
const contracts = readFileSync(resolve(ROOT, "skill/references/artifact-contracts.md"), "utf8");
assert.match(daily, /data\.paths\.briefing/);
assert.match(daily, /path_refs|ZYMAIL_HOME/);
assert.match(daily, /sent_unverified/);
assert.match(contracts, /path_refs/);
assert.doesNotMatch(daily, /扫描.*CWD|读取.*无关源码/);
```

- [ ] **Step 2: Run the focused documentation tests and verify they fail**

Run: `node --test test/skill-routing.test.js test/install-docs.test.js`

Expected: FAIL because the current references do not describe the structured path handoff.

- [ ] **Step 3: Update only the handoff documentation**

Document the exact sequence `daily --agent-json → data.paths.briefing → agent-analysis-v1 → build artifacts → deploy`, the portable fallback `path_refs` resolution rule, and the conservative report wording for `sent_unverified`/`failed`. Do not add hardcoded local paths, recipient lists, classification lists, or duplicated email content.

- [ ] **Step 4: Run the documentation and behavior tests**

Run: `node --test test/skill-routing.test.js test/install-docs.test.js test/local-pipeline-docs.test.js`

Expected: PASS; generated command reference and existing Skill validation remain valid.

- [ ] **Step 5: Commit**

```bash
git add skill/SKILL.md skill/references/daily.md skill/references/artifact-contracts.md test/skill-routing.test.js test/install-docs.test.js
git commit -m "docs: document portable daily result handoff"
```

### Task 5: 全量验证、代码审查和交付核验

**Files:**
- Verify only: `bin/zy-mail.js`, `scripts/pipeline/run-all.js`, `scripts/pipeline/upsert-action-items.js`, `scripts/pipeline/sync-tasks.js`, `src/services/pipeline-agent-result.js`, `skill/`, `test/`

- [ ] **Step 1: Run import, Skill and behavior gates**

Run: `npm run check:imports`

Run: `npm run validate:skill`

Run: `npm run behavior:eval`

Expected: all commands exit 0.

- [ ] **Step 2: Run the complete Node and WebUI suites**

Run: `npm run test:all`

Expected: Node tests and WebUI tests both pass. In particular, `test/webui-status.test.js`, `test/webui-files.test.js`, `test/webui-jobs.test.js`, `test/webui-action-items.test.js`, and `test/webui-cli.test.js` remain green.

- [ ] **Step 3: Run production/build verification**

Run: `npm run webui:build`

Run: `npm run docs:build`

Run: `npm run verify`

Expected: builds and the repository verification gate pass without modifying WebUI behavior.

- [ ] **Step 4: Review the final diff across five axes**

Check correctness, readability, architecture, security and performance. Confirm no new dependency, credential, fixed user path, unconditional fetch, WebUI source change, swallowed deployment exception or dead compatibility branch remains. Run `git diff --check` and inspect `git status --short`.

- [ ] **Step 5: Perform the final command-level smoke checks**

Run with a temporary `ZYMAIL_HOME` fixture:

```bash
node bin/zy-mail.js daily --agent-json
node bin/zy-mail.js deploy --agent-json
```

Parse stdout as JSON, confirm stderr carries logs, verify `data.paths` points inside that fixture, verify `data.path_refs` has no user-specific prefix, and report any Feishu result as `sent_unverified` unless a separate readback was actually performed.

- [ ] **Step 6: Commit the verification notes if needed and report accurately**

If verification changes no files, report the exact commands and results without adding a documentation-only noise commit. If any gate fails, report the failing command, confirmed completed steps, unverified results and the smallest next action; never report the pipeline as successful based only on a zero exit code from an intermediate child.

## Self-Review Checklist

- Spec goal 1 is covered by Tasks 1–2; goal 2 by Task 3; goal 3 by Task 3; goals 4–5 by Tasks 4–5.
- Portable paths are tested with temporary homes and never hardcoded into distributed Skill content.
- Existing human output, default no-fetch behavior, artifact contracts and WebUI boundaries are covered by focused and full regressions.
- No step relies on an unspecified helper or an unbounded “implement later” action; every code-producing step names the file, interface and verification command.
