# Zy-Mail 测试与验证提速 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不删除任何现有门禁、真实 subprocess、真实 npm 安装、Chromium/WebUI 或升级制品检查的前提下，把本机完整验证的实测基线 419.58s 降到约 220–240s。

**Architecture:** 保留 `verify.js` 的 17 个门禁和五阶段依赖图，只优化阶段内调度与隔离。Node 套件把默认 worker 数从 8 提到 12 并按历史长任务优先排队；Knowledge V2 改成每个文件独立可写环境、受限并行；Agent probe 与 fixture 构造改为有界并行；T29 复用同一次 trajectory 结果；matrix 与 release verifier 共享只读 npm `_cacache` 内容种子，但仍分别执行真实安装。

**Tech Stack:** Node.js 26、`node:test`、`child_process`、现有 `runTasks()` 有界进程池、npm `_cacache`、现有 `npm run verify` 门禁。

**Spec:** 本轮用户要求“全行前面和这个的所有测试方案优化，提升速度”，以及 `/var/folders/f7/cfvjdwts7w92czcyy1vwf56r0000gn/T/zymail-full-verify-B9TlZL/results.json` 中的基线与已有 12/16 workers、probe、Knowledge、fixture、cache 基准证据。

## Global Constraints

- 保留全部 17 个 `npm run verify` 门禁及其顺序依赖。
- 不缓存测试通过结果、安装结果或 runtime；只复用内容寻址的 npm 下载缓存。
- Knowledge V2 并行时每个测试文件必须拥有独立 `HOME`、`ZYMAIL_HOME` 和 `npm_config_cache`。
- CLI、hook、install、upgrade matrix、Chromium、WebUI 继续使用真实进程和真实边界。
- 失败必须全部收集并以非零退出码返回，不能因并行而漏报。
- 不修改或删除既有未跟踪文件 `.agents/skills/zymail-megacube-release/harness/.windows-pd-acceptance-retry.mjs`。

## Review Focus

- Knowledge 文件并行后仍隔离 SQLite 迁移锁和临时目录，不能出现共享 home 的 `migration-maintenance` 竞争。
- Probe 并行后所有失败仍被报告，输出仍把可行动的错误尾部送到 stderr。
- npm cache seed 不完整时必须 fail closed，不能偷偷回退网络或复用旧安装树。
- Matrix 仍从候选 tarball 执行真实 npm install，并重新校验 artifact 与完整 runtime 哈希。
- 调度优化不能靠删除或跳过长测试缩短时间；测试数量与文件集合必须保持不变。

---

### Task 1: Node 文件调度

**Files:**
- Create: `scripts/lib/test-scheduler.js`
- Modify: `scripts/test-runner.js`
- Test: `test/local-ci-runner.test.js`

**Interfaces:**
- Produces: `DEFAULT_NODE_WORKERS = 12`。
- Produces: `scheduleTestFiles(files: string[]): string[]`，保留全部输入并按历史长任务优先、其余字典序排列。

- [ ] **Step 1: 写失败测试**
  在 `test/local-ci-runner.test.js` 断言默认 worker 为 12，且 scheduling 同时包含 `upgrade-resume`、`daily-automation-guard`、`agent-eval-harness` 等长任务且不丢文件。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/local-ci-runner.test.js`；Expected: FAIL because `test-scheduler.js`/`DEFAULT_NODE_WORKERS` does not exist.
- [ ] **Step 3: 实现 scheduler**
  导出默认 worker 数和纯排序函数；`test-runner.js` 使用 12 作为未覆盖默认值并调用 scheduler。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/local-ci-runner.test.js`；Expected: PASS.

### Task 2: Agent probes 有界并行

**Files:**
- Modify: `scripts/run-probes.js`
- Test: `test/script-path-portability.test.js`

**Interfaces:**
- Produces: `runProbes({ probeDir?, concurrency?, run?, log?, error? }): Promise<{ failures: string[], duration_s: number }>`。
- Consumes: `runTasks()`，默认 concurrency 4，环境变量 `ZYMAIL_PROBE_WORKERS` 可覆盖。

- [ ] **Step 1: 写失败测试**
  增加测试覆盖所有 probe task 一次进入 bounded runner、默认并发 4、两个失败都被收集。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/script-path-portability.test.js`；Expected: FAIL because `runProbes` is not exported.
- [ ] **Step 3: 实现并行 runner**
  每个 probe 独立 log，完成后按原顺序读取摘要；失败输出尾部；结束清理临时 evidence 目录。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/script-path-portability.test.js`；Expected: PASS.

### Task 3: Knowledge V2 每文件隔离并行

**Files:**
- Modify: `scripts/knowledge-v2/test.js`
- Modify: `test/knowledge-v2/T00.test.js`
- Modify: `test/release-performance-routing.test.js`

**Interfaces:**
- Consumes: `runTasks(tasks, { concurrency, isolated: true })`。
- Produces: default Knowledge concurrency 4；每个文件一个 `node --test --test-reporter=tap <file>` 子进程和独立环境。
- Preserves: `runKnowledgeTests()` result `summary`, `logPath`, `resultPath`, `zYMAIL_HOME`。

- [ ] **Step 1: 写失败测试**
  更新 T00 S06 与 routing 测试，要求两个文件进入两个 task、runner 收到 concurrency 4 和 `isolated: true`，并断言不同文件的 `ZYMAIL_HOME` 不相同。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/knowledge-v2/T00.test.js test/release-performance-routing.test.js`；Expected: FAIL on the old single-child shared-home execution.
- [ ] **Step 3: 实现 per-file runner**
  用 `runTasks` 运行每个文件，聚合 TAP 计数和日志；任何子进程失败都产生 `KNOWLEDGE_V2_TESTS_FAILED`。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/knowledge-v2/T00.test.js test/release-performance-routing.test.js`；Expected: PASS.
- [ ] **Step 5: 跑完整 Knowledge 套件**
  Run: `npm run test:knowledge-v2`；Expected: all 512 assertions pass.

### Task 4: Agent fixture identity 有界并行

**Files:**
- Modify: `test/agent-eval-harness.test.js`
- Reference: `scripts/lib/task-runner.js`

**Interfaces:**
- Fixture identity test runs at concurrency 4, preserving one fixture per case and cleanup in `finally`.

- [ ] **Step 1: 写失败测试**
  先加一个小的并发上限断言 helper test，证明 32 个 fixture 同时运行不超过 4 个，并在失败时继续收敛所有 fixture 结果。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/agent-eval-harness.test.js`；Expected: FAIL because the fixture identity walk is still serial.
- [ ] **Step 3: 实现 bounded map**
  增加局部 `mapWithConcurrency()`；将 fixture identity 测试改为 async 并使用 4 个 worker。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/agent-eval-harness.test.js`；Expected: PASS.

### Task 5: T29 trajectory 去重

**Files:**
- Modify: `test/knowledge-v2/T29.test.js`

**Interfaces:**
- Produces: one memoized `runTrajectories({ home })` result shared by S74/S75 and S76; one cleanup after both suites.\n+
- [ ] **Step 1: 写失败测试/观测**
  在 T29 内记录 `runTrajectories` 实际调用次数应为 1，而不是现有 2 次。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/knowledge-v2/T29.test.js`；Expected: FAIL against the duplicate trajectory setup.
- [ ] **Step 3: 共享 immutable rows**
  以单个 memoized promise 生成 rows，两个 describe 只读取同一 `Map`；最后一个 suite 结束后清理一次。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/knowledge-v2/T29.test.js`；Expected: 11/11 pass and trajectory run count 1.

### Task 6: Matrix 与 release verifier 共享 npm 内容缓存

**Files:**
- Modify: `scripts/lib/matrix-runtime.js`
- Modify: `scripts/verify-upgrade-matrix.js`
- Modify: `scripts/run-upgrade-matrix-step.js`
- Test: `test/release-test-efficiency.test.js`
- Test: `test/upgrade-matrix.test.js`

**Interfaces:**
- `prepareMatrixRuntime({ ..., npmCacheSeed })` copies only `<seed>/_cacache`, sets `npm_config_offline=true`, then performs a real install.
- Matrix CLI accepts `--npm-cache-seed`; step wrapper forwards `ZYMAIL_VERIFY_NPM_CACHE_SEED` if present.

- [ ] **Step 1: 写失败测试**
  断言 seed 只复制 `_cacache`、install 看到 offline env、缺失/不完整 seed fail closed、artifact 与 runtime 哈希仍校验。
- [ ] **Step 2: 运行 RED**
  Run: `node --test test/release-test-efficiency.test.js test/upgrade-matrix.test.js`；Expected: FAIL because matrix ignores the seed.
- [ ] **Step 3: 实现 cache seed 参数**
  复用 release verifier 的 content-cache 语义，禁止缓存成功安装结果。
- [ ] **Step 4: 运行 GREEN**
  Run: `node --test test/release-test-efficiency.test.js test/upgrade-matrix.test.js`；Expected: PASS.

### Task 7: 端到端验收与量化

**Files:**
- Modify: `docs/plans/INDEX.md`

- [ ] **Step 1: 运行受影响的 runner 测试**
  Run: `node --test test/local-ci-runner.test.js test/script-path-portability.test.js test/release-performance-routing.test.js test/release-test-efficiency.test.js test/upgrade-matrix.test.js test/knowledge-v2/T00.test.js test/knowledge-v2/T29.test.js`；Expected: PASS.
- [ ] **Step 2: 运行两端完整组件验收**
  Run: `npm run test:knowledge-v2` and `node scripts/run-probes.js`；Expected: 512/512 assertions and 13/13 probes pass.
- [ ] **Step 3: 运行完整门禁**
  Run: `npm run verify`；Expected: 17/17 gates pass with a fresh `results.json`.
- [ ] **Step 4: 记录收益**
  对比 419.58s 基线；分别报告 Node、Knowledge、probes、matrix/release warm-cache 的实测节省和端到端结果，不把目标值写成实测值。
