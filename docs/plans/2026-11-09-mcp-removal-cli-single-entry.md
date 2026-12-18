# Zy-Mail MCP 退役与 CLI 单入口 实施方案（整洁版）

> 一次性切断，不做兼容层。T0–T5 全部通过后进入 T6，T6 验证通过即进 T7。
> 依据：`issues/2026-11-09/README.md`、ISS-061、ISS-065、ISS-067 ~ ISS-070。

**目标**：CLI 成为唯一 Agent 入口，且回执只有一种形状、副作用只有一个来源、附件正文只有一个命令。

**架构**：命令目录（`src/cli/command-catalog.js`）是命令与副作用的唯一真相；输入 Schema 与之对齐并由测试强制。
`scripts/pipeline/*.js` 只做参数映射与回执装配；业务落 `src/services/`。删除 MCP 后不存在第二套参数校验或回执映射。

**技术栈**：Node.js ESM、`node:sqlite`、`node:test`。

**依据**：`issues/2026-11-09/` 下 ISS-061、ISS-065、ISS-067 ~ ISS-070。

## 整洁规则（本方案硬约束）

1. **删除优先于适配**：不写 deprecated 字段、不留过渡开关、不双写。旧字段直接消失。
2. **一处定义**：命令、子命令、副作用只写在 `command-catalog.js`；Schema 与 help 由测试强制对齐。
3. **一个概念一个名字**：附件正文只有一个入口 `attachment text`；`attachment read` 删除，不并存。
4. **测试跟随契约**：旧契约测试整份删除，不保留「兼容断言」；删掉的门禁由新契约测试等量补上。
5. **提交即断点**：每个 Task 一个提交（T5 两个），破坏性变更带 `!`，任何提交都可单独 `git revert`。
6. **不做版本兼容**：不读旧配置、不迁移旧回执、不为旧安装保留分支。

## 备份与回退（git tag）

先决条件：工作树干净（`git status --porcelain` 为空；有未提交改动先提交或另建分支）。

基线 tag 已建立（2026-11-09，指向 `cab18ebe`，即 v1.18.12 发布提交）：

```bash
git rev-parse --short "pre-mcp-removal-1.18.12^{}"   # → cab18ebe
```

后续四个 tag 在对应阶段收尾时创建。

| Tag | 时点 | 用途 |
| --- | --- | --- |
| `pre-mcp-removal-1.18.12` | T0 | 一切回退的终点（当前 HEAD） |
| `post-cli-parity` | T5 完成 | CLI 能力齐备、契约已收敛、MCP 仍在 |
| `post-entry-switch` | T6 完成 | DSH 已走 CLI，MCP 代码未删 |
| `pre-mcp-deletion` | 进 T7 前一刻 | 最后一个「含 MCP 且可运行」的完整状态 |
| `post-mcp-removal` | T8 完成 | 退役完成 |

回退配方：

```bash
# 恢复被删的 MCP 目录（保留当前其它改动）
git checkout pre-mcp-deletion -- src/mcp src/platform/mcp bin/zy-mail-mcp.js skill-mcp test/mcp-*.test.js

# 整体回到切换前（不碰主分支）
git switch -c rescue pre-mcp-deletion

# 删除已提交后做正向修复
git revert <sha>
```

Tag 只本地创建，不 push（要 push 时由用户明确指示）。

## 执行顺序

| # | Task | 对应 | 出口门禁 | 断点 |
| --- | --- | --- | --- | --- |
| T0 | 基线与备份 | — | 树干净、`test` 全绿、tag 已打 | `pre-mcp-removal-1.18.12` |
| T1 | 附件内容判定 | ISS-061 | 2194 回执 `raw_only`、无 `%PDF` | 提交 |
| T2 | 统一 `attachment text`，删 `attachment read` | ISS-067-C1 | 两种模式都能读；Skill 引用已改 | 提交 |
| T3 | 两个只读命令：`delivery --reconcile`、`capabilities` | ISS-067-C2/C3 | 不发送、不建库、不联网 | 提交 |
| T4 | `todo`/`actions` JSON 与 `outcome` | ISS-067-C4、065 | 4 条待办含 `outcome` | 提交 |
| T5 | 删掉第二份真相：`legacy_result`、副作用双表 | ISS-067-C5/C6 | 只有一种 `data`；声明=实际 | `post-cli-parity` |
| T6 | 宿主与分发切到 CLI | ISS-068 | DSH 冷启动可用 | `post-entry-switch` |
| — | 真实任务观察窗口（2–3 个只读任务） | ISS-066 P2 | 无回执异常 | `pre-mcp-deletion` |
| T7 | 删除 MCP 资产 | ISS-069 | `grep` 零残留、`npm pack` 干净 | 提交 |
| T8 | 重放验收与文档 | ISS-070 | 7871 重放 ≤6 次调用 | `post-mcp-removal` |

**执行进度（2026-11-09）**

| Task | 状态 | 提交 |
| --- | --- | --- |
| T0 | 基线 tag `pre-mcp-removal-1.18.12` → `cab18ebe`；基线与 T3 后各跑过一次全绿 | — |
| T1 | 完成 | `61245afc` |
| T2 | 完成 | `53962f41` |
| T3 | 完成 | `4c6431ef` |
| T4 | 完成 | `7b36b7ff` |
| T5 | 完成（两个提交） | `1cb8e596`、`c0ed3b5b` |
| T6 | 完成 | `dsh-mail` 不再提供 `mcpLaunch`/`evidence`，`status` 去掉 `mcp` 组件，安装器只分发 CLI profile；bundle 146 项、根门禁 150 项通过 |
| T7 | 完成 | `11fadc4f`：`skill-src/` 与 `skill/` 合并为单树，`src/mcp/`、`src/platform/mcp/`、`bin/zy-mail-mcp.js`、`skill-mcp/`、`docs/MCP.md` 删除；`npm pack` 无残留 |
| T8 | 完成 | `62fd558c`、`6e8d2cfd`、`a0980e89`；7871 重放 6 次调用 0.7s / 18.3KB，10 篇文档 + `AGENTS.md` 终态化，验收报告与 ISS-071 归档；`npm test` 全绿后打 `post-mcp-removal` |

T5 之后 `data` 只有一种形状：脚本打印什么，`data` 就是什么。`query`/`attachment`/`todo` 的回执直接读
`data.results`、`data.item`，不再有 `data.legacy_result`。副作用声明的三个手写集合已删除，改由命令目录
的 `sideEffectClass` + `subcommandSideEffectClass` + `flagSideEffectClass` 推出；`mail context` 同时改为
只读打开数据库，声明与实际一致。

**为什么删除可以不留冻结期**：T7 是纯删除提交，不涉及持久化数据与迁移，`git revert` 可完整恢复；
风险由 `pre-mcp-deletion` tag + 观察窗口覆盖，不需要再养一个 minor 的双入口。

---

## T0：基线与备份

**步骤**
- [ ] `git status --porcelain` 必须为空；不空则先提交本次 plans/issues 改动；
- [ ] `npm test` 记录基线（输出存 `/tmp/baseline-test.txt`，不入库）；若有既有失败，先记录再开工；
- [ ] `zy-mail doctor --agent-json > /tmp/doctor-before.json` 存基线；
- [ ] 确认基线 tag 存在：`git tag -l -n1 'pre-mcp-removal*'`（已于 2026-11-09 建立，指向 `cab18ebe`）；
- [ ] 从此刻起每个 Task 收尾打一个轻量 tag 或直接记 commit sha 到 `/tmp/mcp-removal-sha.txt`。

**验收**：`git tag -l 'pre-mcp-removal*'` 能看到基线；测试基线与后续 diff 可比。

---

## T1：附件内容判定（ISS-061）

**文件**：改 `src/services/agent-attachment-read.js`；新增 `test/agent-attachment-read.test.js`。

**接口**

```js
export function classifyAttachmentBytes(buffer) // → { binary, kind, printable_ratio }
// kind: "text" | "pdf" | "ooxml" | "ole" | "image" | "binary"
```

判定顺序：空 → `text`；`%PDF` → `pdf`；`PK\x03\x04` → `ooxml`；`\xD0\xCF\x11\xE0` → `ole`；
`\xFF\xD8\xFF` / `\x89PNG` / `GIF8` → `image`；含 NUL 或可打印率 < 0.9 → `binary`；其余 `text`。

`readAttachmentText` 每个分支都带 `text_state`：`parsed` | `raw_only` | `missing` | `failed`。
非文本：`availability: "not_parsed"`、`text: ""`、`total_chars: 0`、`next_offset: null`、
`truncated: false`、`reason: "binary_payload:<kind>"`。

**步骤**
- [ ] 写测试：4 个 fixture（PDF 头、ZIP 头、中文文本、空文件），断言 `kind` 与 PDF 下 `not_parsed` + `raw_only`；
- [ ] `node --test test/agent-attachment-read.test.js` 确认失败（当前返回 `ready` + 二进制）；
- [ ] 实现分类，`readFileSync(path)` 读 Buffer 后分类再解码；
- [ ] 测试通过；对 2194/2195 实测，记录 `text_state`（只记状态与计数，不记内容）。

**验收**：PDF/DOC 回执 `raw_only` 且 `text` 为空；纯文本附件分页行为不变。

**提交**：`fix(attachment): 非文本产物按内容嗅探拒绝并暴露 text_state`

---

## T2：统一 `attachment text`，删除 `attachment read`（ISS-067-C1）

**决策**：附件正文只保留一个入口。日报签名需求用 `--run-id` 表达，不再有并列的 `read` 子命令，
也不再接受 `--input` JSON 形式。

**文件**
- 改 `src/cli/command-catalog.js`：`attachment` 的 `options` 增加 `--offset`、`--run-id`、`--max-chars`；
  `subcommands` 删除 `read`、增加 `text`
- 改 `src/cli/command-schemas.js`：删 `attachment read`，加 `attachment text`
- 新增 `scripts/pipeline/attachment-text.js`
- 删 `scripts/pipeline/attachment-read.js`，改 `scripts/pipeline/attachment-register.js:124` 的 `read` 分支为 `text`
- 改 `skill-src/references/query.md:17`、`daily.md:52`、`artifact-contracts.md:41`，然后重建 profile
- 新增 `test/attachment-text-cli.test.js`；删 `test/` 中引用 `attachment read` 的用例

**接口**

```
zy-mail attachment text --id <attachmentId> [--run-id <runId>] \
  [--offset <n>] [--max-chars <1..20000>] [--agent-json]
```

- 无 `--run-id`：`readAttachmentText`，`signed: false`
- 有 `--run-id`：`readDailyEvidence`（原 `attachment read` 行为），`signed: true`

`data`：`{attachment_id, email_id, filename, media_type, size, offset, max_chars, text_state,
availability, content_hash, total_chars, next_offset, truncated, signed, reason?, text}`。

`code`：`parsed` → `ATTACHMENT_TEXT_READY`；否则 `ATTACHMENT_TEXT_UNAVAILABLE`。默认 `--max-chars 4000`。

**步骤**
- [ ] 写测试：临时库一条附件指向文本 fixture，断言分页拼接、`next_offset` 终止、`offset` 越界返回空；
- [ ] 第二组：指向 PDF fixture 时 `code = ATTACHMENT_TEXT_UNAVAILABLE` 且 `text === ""`；
- [ ] 第三组：给 `--run-id` 时带 `signed: true`，不给时为 `false`；
- [ ] 运行确认失败（子命令不存在）；
- [ ] 实现 catalog/schema/脚本/路由四处，删旧脚本；
- [ ] 改 3 处 `skill-src` 引用为 `zy-mail attachment text --id <id> --run-id <runId>`，
      `node scripts/build-skill-profiles.js` 后 `npm run check:skill-profiles` 通过；
- [ ] 跑 `grep -rn "attachment read" skill-src skill src bin scripts docs` 确认无残留（历史 issues/plans 不算）。

**验收**：两种模式可用；`attachment --help` 无 `read`；Skill 不再描述 `attachment read`。

**提交**：`feat(cli)!: 统一附件正文入口为 attachment text，删除 attachment read`

---

## T3：两个只读命令（ISS-067-C2/C3）

**文件**：`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`scripts/pipeline/query-emails.js`、
新增 `scripts/pipeline/capabilities.js`；新增 `test/delivery-reconcile-cli.test.js`、`test/capabilities-cli.test.js`。

**接口 A：投递对账**

```
zy-mail query delivery --reconcile <delivery_id> --agent-json
```

调用 `reconcileDelivery({db, attemptsService, deliveryId})`（`src/services/mail-delivery-reconcile.js:84`），
`attemptsService` 取 `src/services/mail-delivery-attempts.js`。`data` 是投递 DTO 本身再挂一个 `reconcile` 字段
（`{...delivery, reconcile: {reconciled, reason, detail?, note?}}`），不另造第二份投递形状；
`stage: unknown` 时 `next_action` 必须写明「可能已投递，禁止重发」。副作用 `{local_read, remote_read}`。

**接口 B：能力自述**

```json
{"profile":"cli","mailbox_db_present":true,"mailbox_reachable":true,"approval_ui_available":true,
 "limits":{"body_chars":20000,"attachment_chars":20000},
 "commands":[{"name":"mail","subcommands":["context"],"side_effect_class":["READ_LOCAL"]}]}
```

`commands` 从 catalog 派生；库不存在时只报 `mailbox_db_present: false`，不创建、不迁移、不联网。

**步骤**
- [ ] 先读 `scripts/pipeline/query-emails.js` 的分派结构（`search` 可续页，别破坏）；
- [ ] 写测试：stub `attemptsService` + stub session，断言无发送调用、`server_accepted` 三态成立；
- [ ] 写测试：空 `ZYMAIL_HOME_DIR` 下 `capabilities` 不创建目录与库文件；
- [ ] 运行确认失败；
- [ ] 实现两处命令；
- [ ] 测试通过；无网络环境跑一次 `--reconcile`，必须给可诊断错误而非重试。

**验收**：对账三态确定且零发送；`capabilities` 冷启动零副作用、热环境字段齐全。

**提交**：`feat(cli): 新增投递对账与 capabilities 只读命令`

---

## T4：`todo`/`actions` JSON 与 `outcome`（ISS-067-C4、ISS-065）

**文件**：`scripts/pipeline/todo-manager.js`、`src/services/action-item-service.js`、`src/services/mail-report.js`；
新增 `test/todo-agent-json.test.js`、扩 `test/action-item-service.test.js`。

**接口**

`todo list --agent-json` → `data: {items: [{action_id, email_id, description, deadline, priority, status, outcome, planned_for}], count}`；
空集合为 `items: []`。`todo done <id> [--outcome <text>]`：缺省写 `完成（未记录结果）`，不写空串——
没记录结果这件事本身要说出来，不能拿一个像结果的默认值盖过去。
未支持 JSON 的子命令返回 `AGENT_JSON_UNSUPPORTED`，不以 `ready` + 空 `data` 收场。

**步骤**
- [ ] 写测试：2 条待办（pending + 带 outcome 的 done），断言字段齐全；
- [ ] 运行确认失败（当前 `data === {}`，`todo-manager.js` 无 agent-json 分支）；
- [ ] 写测试：`todo done <id> --outcome 已报送` 落库；不带参数时为 `已完成`；
- [ ] 实现 agent-json 分支、`outcome` 写入、`mail-report.js` 的 actions 投影补字段；
- [ ] 测试通过；真实库只读核对历史 `outcome` 为空的行保持为空（不伪造）。

**验收**：本机 `todo list --agent-json` 返回 4 条；`query actions` 可见 `outcome`。

**提交**：`feat(todo): todo/actions 支持 Agent JSON 与行动项 outcome`

---

## T5：删掉第二份真相（ISS-067-C5/C6，两个提交）

### 提交 A：删除 `legacy_result`

**决策**：一次性删除，不做双形状过渡。2026-09-29 旧计划第 1241 行写过「不能静默删除」；
把 CLI 定为唯一入口后，双形状的长期维护成本高于一次改完这 6 个调用点，故推翻该结论。

**文件**
- 改 `bin/zy-mail.js:267`：`data` 直接承载 payload，删除 `legacy_result` 与相关注释
- 删 `test/legacy-result-envelope.test.js`（整份契约已不存在）
- 改 `test/cli-strict-input.test.js:42`（`data.legacy_result || {}` → `data`）
- 改 `test/agent-eval-harness.test.js:1031-1037`（4 处断言）
- 改 `scripts/measure-agent-efficiency.js`（`530/538` 附近的双形状兼容逻辑简化为单形状）
- 改 `skill-src/references/query.md:75`，重建 profile

**步骤**
- [ ] 写测试：`query search --limit 1 --agent-json` 的 `data.results` 存在，且 `data.legacy_result` **不存在**；
- [ ] 运行确认失败（当前只有 `legacy_result`）；
- [ ] 改包装层，逐一把 6 个调用点改为单形状；
- [ ] 删除旧测试文件，跑全量 `npm test`；
- [ ] `grep -rn "legacy_result" src bin scripts skill-src skill test` 零命中（`issues/`、`docs/plans/` 历史不计）。

**提交**：`refactor(cli)!: 删除 legacy_result 包装，data 即命令结果`

### 提交 B：副作用声明单一来源

**文件**：`src/cli/command-catalog.js`（补按子命令粒度的 `subcommandSideEffects`）、`bin/zy-mail.js:137`（改为查表，
删除 `:158-166` 手写列表）、新增 `test/cli-side-effects.test.js`。

**规则**：`side_effects` 只由 catalog 推导；没有声明就是缺陷——由 catalog 完整性测试拦截，
不设默认回落。`mail` 的 `sideEffectClass` 改为 `["READ_LOCAL"]`。

**步骤**
- [ ] 写 catalog 完整性测试：每个命令必须有 `sideEffectClass`，每个写子命令必须有显式声明；
- [ ] 写表驱动断言：`mail context`、`attachment text`、`query search` → 仅 `local_read`；
      `draft preview`、`draft create`、`topic create` → 含 `local_write`；
- [ ] 运行确认失败（`mail context` 当前带 `local_write`）；
- [ ] 实现查表，删手写列表与回落；
- [ ] 测试通过；确认写命令仍报 `local_write`（防过度收敛）。

**提交**：`refactor(cli)!: 副作用声明收敛为命令目录单一来源`

**T5 收尾**：`git tag -a post-cli-parity -m "CLI 能力齐备、契约收敛，MCP 未删"`。

---

## T6：宿主与分发切到 CLI（ISS-068）

**前置**：T0–T5 全绿。**本 Task 不删代码**，删 `mcp-zymail` 行后若启动异常，就地修 bundle，不加 shim。

**文件**
- 改 `src/platform/skills/hosts.js:28`（`["dsh", ".dsh", "mcp", "bundle"]` → `["dsh", ".dsh", "cli", "bundle"]`），
  改写文件头注释（原「CLI profile 等于给没有工具的 Agent 一份说明书」已被实测推翻）
- 改 `packages/dsh-mail/src/index.mjs`：`SKILL_SUBDIRECTORY` → `join("skill")`；删 `mcpLaunch` 及其导出、状态行 `mcpPrefix`
- 改 `packages/dsh-mail/cordis.patch.yml`：删除 `mcp-zymail` 注入块，改写头注释
- 改 `packages/dsh-mail/package.json`：`keywords` 去 `mcp`
- 改 `src/install/skill.js`：移除 mcp profile 分支；`--profile mcp` 直接失败（不留迁移包装）
- 改 `packages/dsh-mail/test/skill.test.mjs` 等断言 `skill-mcp` 的用例

**步骤**
- [ ] 改 `hosts.js` 与 Skill 目录，DSH 冷启动确认 Skill 是 CLI profile；
- [ ] 删 patch 的 `mcp-zymail` 块，重启 DSH：确认「工具消失」而非「启动失败」；
      若失败，在 bundle 侧修正（不留兼容 shim），并把结论写进 ISS-068 风险表；
- [ ] `--profile mcp` 非 0 退出；
- [ ] `packages/dsh-mail` 测试 + `zy-mail doctor --agent-json`：dsh 报 `served_by_bundle` 且 profile=cli；
- [ ] `git tag -a post-entry-switch -m "DSH 已走 CLI，MCP 代码未删"`。

**验收**：DSH 加载 CLI Skill；`doctor` 无 mcp 条目；安装器拒绝 mcp profile。

**提交**：`feat(skill)!: DSH 改取 CLI profile，bundle 停止发布 MCP 工具`

---

## 观察窗口（ISS-066 P2 调整）

不再冻结一个 minor。T6 之后用真实只读任务验证，确认无回执异常即进 T7。

2026-11-10 实测三个任务（源码树 `node bin/zy-mail.js`，真实本地库）：

| 任务 | 调用 | 结果 |
| --- | --- | --- |
| 7871 上下文 + 附件 | `mail context --email 7871 --include-attachments` → `attachment text --id 2194` | 成功；PDF 返回 `ATTACHMENT_TEXT_UNAVAILABLE` + `text_state=raw_only` + `reason=binary_payload:pdf`，无 `%PDF` 垃圾 |
| 关键词检索 + 线程 | `query search --keyword 同业案例征集` → `query thread 7871` | 成功；线程 1 封，`thread_id` 与 7871 一致 |
| 待办与状态 | `query actions --status pending`、`doctor --agent-json` | 成功；行动项带 `outcome`，`doctor` 的 4 个 Skill host 全为 `cli`，其中 DSH 为 `served_by_bundle` |

发现的遗留不一致（记录在案，不阻塞 MCP 退役）：`query search`/`query thread` 的行用 `id`，
`query actions`/`mail context` 用 `email_id`，`attachment text` 用 `attachment_id`；同一对象三种名字，
与本次「一个概念一个名字」的收敛方向相反。改名会牵动 WebUI 与全部断言，留作 T8 之后的独立收敛。

进 T7 前：

- [x] `git tag -a pre-mcp-deletion -m "最后一个含 MCP 的可运行状态"`
- [x] 记录 `git rev-parse HEAD` 到 `/tmp/mcp-removal-sha.txt`

---

## T7：删除 MCP 资产（ISS-069）

**文件删除**：`bin/zy-mail-mcp.js`、`src/mcp/`、`src/platform/mcp/`、`test/mcp-*.test.js`（7 个）、
`skill-mcp/`、`docs/MCP.md`。**打包**：`package.json` 的 `bin.zy-mail-mcp`、`files` 里的 `skill-mcp` 与 `docs/MCP.md`。

**不迁移任何断言**：parity 测试的存在意义是「两个入口一致」；只有一个入口时它没有对象，整份删除。
schema 漂移由 T5 的 catalog 测试覆盖。

**保留**：`served_by_bundle` 分支（DSH 仍由 bundle 供 Skill，profile 已是 cli）。

**步骤**
- [x] 删 7 个 `test/mcp-*.test.js`、`src/mcp`、`src/platform/mcp`、`bin/zy-mail-mcp.js`、`skill-mcp`、`docs/MCP.md`；
- [x] 合并 Skill 单树：`skill-src/` 删除，`skill/` 同时是源与发行物，`scripts/build-skill-profiles.js` 一并删除（原计划只留 cli，实际连生成步骤一起不需要了）；
- [x] 改 `package.json` 的 `bin`/`files`，去掉 `build:skill-profiles` / `check:skill-profiles`；
- [x] 11 个提及 MCP 的探针：MCP 专属删除，通用改调 CLI；
- [x] `npm test`、`npm run validate:skill`、`npm pack --dry-run`；
- [x] `grep -rn "zy-mail-mcp" --exclude-dir=node_modules --exclude-dir=dist .` 只命中 `CHANGELOG.md`、`issues/` 与 `docs/UPGRADE.md` 的迁移说明。

**验收**：干净安装后 `command -v zy-mail-mcp` 为空；包内无 MCP 资产；全测试绿。

**提交**：`chore(mcp)!: 删除 MCP 服务、测试、生成物与打包项`

---

## T8：重放验收与文档（ISS-070）

**文件**：`docs/` 9 篇（ARCHITECTURE、INSTALL、USER_GUIDE、QUICK_START、PRODUCT_GUIDE、
MAIL_ACTION_LIFECYCLE、DEVELOPMENT、README、UPGRADE）、`AGENTS.md`（删「MCP 维护约束」整节）、
`test/docs-structure.test.js`（`MCP.md` 不再是必需文件）。

**步骤**
- [x] 6 步重放（ISS-070）：`mail context` → 2194 分页 → 2195 → 搜索先例 → `query actions` → 6870，
      记录调用次数与每步回执摘要，确认无字段清单、无 `%PDF`；
- [~] 升级实测：本机是源码工作树而非安装态，未执行；改为在 `docs/UPGRADE.md` 写清宿主残留的手动清理路径（产品不改写宿主配置）；
- [x] 三类宿主：有 shell 的 Agent（主路径）、WebUI 人类、（无 shell 宿主）文档写明不支持；
- [x] 更新 10 篇文档 + `AGENTS.md`，删 `--profile mcp`、`--mcp-permission-profile`、`--import-root` 说明；
- [x] `docs/UPGRADE.md` 增「从旧版的 MCP 入口迁移」；`docs/reports/2026-11-10-mcp-retirement-acceptance.md` 记录调用次数、耗时与两处缺口；
- [x] `node --test test/docs-structure.test.js test/docs-build.test.js test/install-docs.test.js`；
- [x] `git tag -a post-mcp-removal -m "MCP 退役完成"`。

**验收**：重放 6 次调用、每步有内容（两份附件因既有缺陷返回 `raw_only`，见 ISS-071）；
文档无 MCP 入口描述，升级说明给出宿主残留的清理路径。

**提交**：`docs(entry)!: 收敛为 CLI 单入口并记录退役验收`

---

## 门禁

执行环境（本机实测，2026-11-09）：`node` 与 `npm` 是 mise shim，直接调用会因 mise 配置未信任而报
`error parsing config file`；`npm pack` 又会因沙箱禁止写 `~/.npm` 报 `EPERM`。两项都是环境问题，
不是仓库问题。统一用下面的前缀跑门禁，并保证**工作树已提交**（`upgrade-*`、`release-package`
要求干净树，脏树会报 `RELEASE_SOURCE_DIRTY` 或升级用例 `failed`）：

```bash
PATH="~/.local/share/mise/installs/node/26/bin:$PATH" \
npm_config_cache=/tmp/npm-cache npm test
```

已知环境故障（2026-11-09 晚间复现两次）：`npm test` 偶发停在 `test/upgrade-install-coordinator.test.js`、
`test/upgrade-source*.test.js` 一类的升级 fixture 上，`output.log` 只有 `TAP version 13`。这些文件单独跑
（29/18 tests，24–33s）是绿的；挂起时能看到残留的 `.../zymail-upgrade-source-*/.../scripts/pipeline/upgrade.js
--phase prepare|db-switch` 子进程一直在跑。处理办法是先清干净这些孤儿进程与 `zymail-upgrade-source-*`、
`zymail-frozen-converter-*` 临时目录再重跑，不要在它们还活着的时候重跑——跟随重跑会再挂一次。

另：任何 `src/` 改动都会让 `src/db/migrations/supported-upgrade-sources.json` 的两个散列过期，
必须在同一提交里执行 `node scripts/generate-upgrade-policy.js` 重新绑定，否则
`upgrade-*` 与 `release-package` 报 `UPGRADE_POLICY_STALE`。

| 时点 | 命令 |
| --- | --- |
| 单 Task | `node --test test/<新测试>.test.js` |
| 阶段出口 | 上述前缀的 `npm test` |
| Skill | `node scripts/build-skill-profiles.js && npm run check:skill-profiles` |
| 打包 | `npm pack --dry-run` 后核对 `files` |
| 文档 | `node --test test/docs-structure.test.js test/docs-build.test.js` |
| 端到端 | T8 的 6 步重放 + `zy-mail doctor --agent-json` |

## 回滚矩阵

| 已到 | 回滚 | 代价 |
| --- | --- | --- |
| T1–T5 | 逐个 `git revert`；回执已单形状，`pre-mcp-removal-1.18.12` 是终点 | 低 |
| T6 | `git checkout pre-mcp-removal-1.18.12 -- src/platform/skills/hosts.js packages/dsh-mail` | 低 |
| T7 | `git revert <T7 sha>` 或 `git checkout pre-mcp-deletion -- src/mcp bin/zy-mail-mcp.js skill-mcp` | 中（需重建包） |
| 任何时点 | `git switch -c rescue <tag>` 另开分支，不动主分支 | 低 |

## 不做的事

- 不写兼容层、不留弃用字段、不为旧安装保留分支。
- 不重写 `src/parsers/`；T1 只做内容判定与状态暴露。
- 不为无 shell 宿主提供 HTTP/stdio 兜底。
- 本计划不发版、不改 `package.json.version`（走 `zymail-release` SOP）。
- 不合并 ISS-064（线程归因），独立排期。

## 审查焦点

1. **假成功**：非文本、空结果、未实现能力是否仍以 `status: ready` 收场；
2. **残留第二真相**：是否又出现「一处查表、一处手写」或双形状；
3. **惰性初始化**：命令发现与执行是否偷建库、迁移或联网；
4. **删除完整性**：`grep` 是否还在非历史文件中命中旧名词（`legacy_result`、`attachment read`、`zy-mail-mcp`）；
5. **回退可用性**：每个 tag 是否真的能回到可运行状态（T7 前必须自己验证一次回退）。
