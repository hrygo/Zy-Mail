# WebUI 邮件优先级规则审查修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复优先级规则首版在重复采集、附件分析产物、输入边界和错误响应方面的审查问题。

**Architecture:** 规则只在新邮件首次建立 `classified_by='rule'` 记录时生效；重复采集只补充邮件事实和附件元数据，不覆盖既有规则分类。所有规则数量及字段长度限制集中在无副作用 matcher 中，由 API 和 JSON store 共同复用；WebUI 只返回稳定错误信息，不暴露本地文件路径。

**Tech Stack:** Node.js ESM、Fastify、`node:sqlite`、Node built-in test runner、React/TypeScript WebUI。

**Spec:** `docs/specs/design/2026-08-31-webui-priority-rules-design.md`

## Global Constraints

- 规则变更只影响后续新同步邮件，已有数据库记录不回算，已有人工覆盖不修改。
- `classify()` 继续作为全项目唯一分类入口；同一采集批次使用一份规则快照。
- 规则 JSON 写入保持原子替换和备份恢复语义，不把规则全文写入普通日志或 API 错误。
- 采用 TDD：每项先写失败回归测试，再实现、运行聚焦测试并提交。
- 不纳入当前工作区已有的安装迁移文件和其它无关改动。

---

### Task 1: 重复采集保留既有规则分类

**Files:**
- Modify: `src/services/mail-capture-store.js:20-67`
- Test: `test/mail-capture-store.test.js`

**Interfaces:**
- Consumes: `persistCapturedMessages(db, messages, { priorityRules })` and `persistEmailAndSenderExactlyOnce()`.
- Produces: inbound existing rows keep their existing `classified_by='rule'` level; new rows use the current batch snapshot.

- [x] **Step 1: Write the failing test**

在内存 SQLite 中先用无规则捕获一封邮件得到 `P2`，再用命中 `P0` 的规则重复捕获同一 `messageId`，并捕获另一封新邮件；断言旧邮件仍为 `P2`、新邮件为 `P0`。

- [x] **Step 2: Run test to verify it fails**

运行 `node --test test/mail-capture-store.test.js`，预期新增断言失败，当前实现会把旧邮件更新为 `P0`。

- [x] **Step 3: Write minimal implementation**

在 `persistEmailAndSenderExactlyOnce()` 事务中使用已经查询到的 `existing` 判断规则分类写入：已有邮件执行 `INSERT ... ON CONFLICT DO NOTHING`，新邮件执行现有 upsert；保留显式 `classification.preserveExisting` 的强制保留语义，并继续允许邮件事实字段和附件元数据补全。

- [x] **Step 4: Run test to verify it passes**

再次运行 `node --test test/mail-capture-store.test.js`，预期全部通过。

- [x] **Step 5: Commit**

提交 `fix: preserve existing priority classifications during recapture`。

### Task 2: 保留 fetch artifact 的分类等级

**Files:**
- Modify: `scripts/pipeline/fetch-unread.js:142-162`
- Test: `test/pipeline-migration-boundary.test.js`

**Interfaces:**
- Consumes: fetch-unread 映射阶段已计算的 `r.level`。
- Produces: 写入 `unread-*.json` 的每封 `email` 对象携带同一 `level`，供 `extract-attachments.js` 使用。

- [x] **Step 1: Write the failing test**

增加源结构回归断言，确认 `r.email` 对象显式包含 `level: r.level`，避免附件阶段只看到缺省等级。

- [x] **Step 2: Run test to verify it fails**

运行 `node --test test/pipeline-migration-boundary.test.js`，预期新增断言在当前版本失败。

- [x] **Step 3: Write minimal implementation**

在 fetch-unread 的 artifact 映射对象中写入 `level: r.level`，不改变 DB 持久化和规则快照逻辑。

- [x] **Step 4: Run test to verify it passes**

再次运行 `node --test test/pipeline-migration-boundary.test.js`，预期全部通过。

- [x] **Step 5: Commit**

提交 `fix: keep fetched priority in attachment artifacts`。

### Task 3: 增加优先级规则输入上限

**Files:**
- Modify: `src/services/priority-rule-matcher.js:9-124`
- Test: `test/priority-rule-matcher.test.js`
- Test: `test/webui-priority-rules.test.js`

**Interfaces:**
- Consumes: 未规范化的规则数组。
- Produces: `validatePriorityRules()` 统一拒绝超限输入；API 继续映射为稳定的 `400 INVALID_PRIORITY_RULES`。

使用以下服务端上限：最多 200 条规则、规则 id 最多 128 个字符、新 sender pattern 最多 512 个字符、keyword pattern 最多 256 个字符。长度检查在 trim/规范化之后进行。

- [x] **Step 1: Write the failing tests**

从 matcher 导入上限常量，分别断言规则数组、id、sender pattern、keyword pattern 超限会抛出 `PRIORITY_RULES_INVALID`；在 WebUI API 测试中断言超限请求返回 `400` 且不会调用 store 的 `replace()`。

- [x] **Step 2: Run tests to verify they fail**

运行 `node --test test/priority-rule-matcher.test.js test/webui-priority-rules.test.js`，预期超限用例失败。

- [x] **Step 3: Write minimal implementation**

在 matcher 导出上限常量，并在 `validatePriorityRules()` 的规范化结果上先检查总量，再检查 id/pattern 长度；继续使用现有 `invalidField()` 结构，不把用户输入写进 API 错误正文。

- [x] **Step 4: Run tests to verify they pass**

再次运行同一组聚焦测试，预期全部通过。

- [x] **Step 5: Commit**

提交 `fix: bound priority rule input sizes`。

### Task 4: 脱敏分类建议采纳错误

**Files:**
- Modify: `src/webui/server.js:25-80`
- Modify: `src/webui/routes/mail.js:67-219`
- Test: `test/webui-priority-rules.test.js`

**Interfaces:**
- Consumes: `buildWebuiServer({ priorityRuleStore })` 注入的规则存储，以及分类建议采纳路由。
- Produces: 建议采纳失败时，500 响应使用固定中文提示；400/404 等已知业务错误仍保留稳定业务信息；建议只有在规则追加成功后才标记 accepted。

- [x] **Step 1: Write the failing test**

向测试 server 注入会抛出带 `/Users/private/...` 路径的 `priorityRuleStore.append()`，创建 pending suggestion 后调用 accept；断言响应为 500、正文不含路径且提示为 `采纳规则失败，请稍后重试。`，数据库状态仍为 `pending`。

- [x] **Step 2: Run test to verify it fails**

运行 `node --test test/webui-priority-rules.test.js`，预期当前路由使用默认 store或原始错误信息，新增用例失败。

- [x] **Step 3: Write minimal implementation**

把已解析的 `priorityRuleStore` 传入 mail routes，并将其传给 `acceptClassificationSuggestion()`；建议采纳路由对 500 统一返回固定提示，对非 500 的稳定业务错误保留其消息，不返回底层异常文本。

- [x] **Step 4: Run test to verify it passes**

再次运行 `node --test test/webui-priority-rules.test.js`，预期全部通过。

- [x] **Step 5: Commit**

提交 `fix: sanitize suggestion acceptance errors`。

### Final Verification

- [x] 运行 `npm run test:all`，确认 Node 与 WebUI 测试全通过。
- [x] 运行 `npm run webui:build`，确认生产构建通过。
- [x] 运行 `git diff --check`，确认无空白错误。
- [x] 复核 `git status --short`，确认本次提交只包含四项修复和对应计划/测试，不触碰已有安装迁移改动。
