---
title: Zy-Mail 用户信任与决策工作台改进总方案
date: 2026-08-25
status: reference
---

# Zy-Mail 用户信任与决策工作台改进总方案

> 状态：已批准设计，待拆分实施计划
> 日期：2026-08-25
> 类型：总方案规格；不直接作为单一实施计划执行

## 1. 背景与判断

Zy-Mail 已具备成熟的本地邮件数据平面：Coremail HTTP API 同步、服务器线程归一、附件本地化、Session 自动恢复、线程回复保护、发送后回读验证、SQLite 持久化和受控 WebUI 均已落地。

下一阶段的主要问题不再是“能否抓到和解析邮件”，而是用户能否清楚回答以下问题：

- 系统是否真正配置完成，而不是仅安装了文件和服务？
- Coremail、同步、日报、飞书和 Obsidian 当前分别是什么状态？
- 一封邮件为什么被判为 P0、P1 或 P2，错误时如何纠正？
- 今天最需要处理什么，哪些事项已经完成或暂缓？
- 搜索、筛选、列表和状态是否始终反映真实数据？
- 升级后是否需要迁移凭据或安装额外系统组件？

本方案把产品从“功能丰富的本地邮件读取器”推进为“可信、可观察、可纠错的本地决策工作台”。

## 2. 已确认的产品决策

### 2.1 采纳范围

| 优先级 | 决策 | 状态 |
|---|---|---|
| P0 | 修复 macOS/Windows 凭据写入回退，确保三平台兼容、零新增安装负担、存量用户零迁移 | 采纳 |
| P0 | 新增 onboarding 和只读 doctor，就绪前不显示 ready | 采纳 |
| P0 | 拆分真实运行状态，修正假绿和隐私表述 | 采纳 |
| P0 | 建立统一测试、构建和跨平台发布门禁 | 采纳 |
| P1 | 新增“今日待处理”首页 | 采纳 |
| P1 | 支持分类和行动项纠错、审计及规则建议 | 采纳 |
| P1 | 使用 SQLite FTS5 增强搜索，并增加高级过滤器 | 采纳 |
| P1 | 收件箱和发件箱继续默认逐封展示，在此基础上优化体验 | 采纳 |
| P2 | 归档过期规格，以 Markdown 为产品指南内容单一来源并生成 HTML | 采纳 |

### 2.2 延期决策

P0“统一自动化与命令语义”暂不实施架构改造。

当前产品有意采用三层职责：

1. CLI 脚本负责机械采集、持久化和部署。
2. Agent Skill 负责语义分析和流程编排。
3. Codex Automations、Claude Code、Hermes、OpenClaw 等外部 Agent 调度器负责定时触发。

本阶段不重命名 `zy-mail daily`，不内置模型供应商，不让 WebUI 接管 Agent 调度。onboarding、状态页和文档只需准确说明“Agent 自动化由外部管理，当前未接入运行观测”。完成状态观测后，再根据真实漏跑率和用户反馈决定是否设计通用 Agent Runner Adapter。

### 2.3 明确非目标

本方案不包含：

- 把 WebUI 扩展为完整邮件客户端。
- 在 WebUI 中内置模型调用或模型供应商凭据。
- Draft Center、自动发送或降低现有发送确认门槛。
- 自动修改 Coremail 服务器已读状态。
- FTS 首期索引附件正文、HTML 正文或二进制内容。
- 全量备份恢复、无关模块重构或版本发布。
- 自动修改关注发件人、关键词或用户配置。

## 3. 全局约束与不变式

### 3.1 安全与隐私

- 密码不得出现在子进程 argv、Shell 命令、日志、异常、测试快照或持久化状态中。
- WebUI 新增写接口继续使用现有 same-origin mutation 防护。
- 页面加载、列表刷新、全文搜索和状态轮询不得改变远端邮件状态。
- 用户纠错和行动项修改只存必要字段，不在审计表重复保存邮件正文或附件内容。
- 状态接口不得返回 SID、Cookie、密码、完整本机绝对路径或外部服务令牌。
- 不增加远程遥测；状态和纠错数据仅保存在本地。

### 3.2 兼容性

- 支持 `package.json` 声明的最低 Node 版本及其后的受支持版本。
- macOS、Linux、Windows 保持一致的 CLI 语义和 doctor JSON 契约。
- 现有 `[credentials]`、旧 `[keychain]`、`env` 和 `file` 配置继续有效。
- 现有 `/api/health`、`/api/emails`、`/api/action-items/:id/complete` 的成功语义和现有响应字段不得被破坏。
- 新字段采用可选、增量方式加入；旧客户端忽略新字段时仍可工作。
- 数据库迁移必须幂等、事务化，并在失败时保留原业务表。

### 3.3 用户控制

- 应用初始入口为“今日”。
- 进入收件箱或发件箱时，默认仍为逐封模式；会话模式保留为显式切换项。
- “未处理”是用户处置状态，不等同于 Coremail 已读状态。
- 关联飞书任务的外部更新必须在界面中明确告知；通用编辑接口不得默认产生外部写操作。
- 规则建议只提供候选，必须由用户确认后才能改变配置。

## 4. 交付拆分与依赖

本总方案必须拆成独立规格和实施计划，禁止直接生成一个覆盖全部范围的巨型实施计划。

| 子项目 | 主要交付 | 依赖 |
|---|---|---|
| A. 发布门禁 | Node/WebUI/构建/文档统一验证，跨平台 CI | 无 |
| B. 凭据安全 | 三平台安全写入、密码遮罩、零迁移 | A |
| C. Onboarding 与 Doctor | 配置初始化、就绪检查、幂等引导 | B |
| D. 状态与隐私 | `/api/status`、状态机、真实数据流说明 | C |
| E. 今日与逐封体验 | 今日首页、显式处置、增强邮件行与筛选 | D |
| F. 纠错与审计 | 分类覆盖、行动项编辑、审计、规则建议 | E |
| G. FTS5 搜索 | 可降级全文索引、后台重建、高级过滤器 | E、F 的过滤字段契约 |
| H. 文档单一来源 | 过期规格归档、Markdown 生成 HTML | 前述产品契约稳定后 |

每个子项目都必须能独立测试、独立提交、独立回滚。

## 5. 子项目 A：统一发布门禁

### 5.1 命令契约

新增或调整 npm scripts：

| 命令 | 责任 |
|---|---|
| `npm run test:node` | 执行现有 Node 测试 |
| `npm run test:webui` | 执行 Vitest WebUI 测试 |
| `npm run test:all` | 顺序执行 Node 与 WebUI 测试 |
| `npm run verify` | 测试、WebUI 构建、文档检查和差异格式检查 |
| `npm test` | 调用 `npm run test:all`，成为本地统一测试入口 |

`make check` 调用 `npm run verify`。原有仅导入检查若仍有独立价值，应改名为明确的内部命令，不再占用 `check` 的用户语义。

### 5.2 CI 范围

CI 至少覆盖：

- 最低支持 Node 版本和当前 LTS。
- macOS、Ubuntu、Windows。
- Node 测试、WebUI 测试、WebUI 构建、文档生成一致性。
- 凭据单元测试使用假的子进程执行器，不读取真实用户凭据。
- 平台烟测只使用隔离、一次性凭据目标，不依赖私人 Keychain、Credential Manager 或 Secret Service 数据。

CI 不配置真实邮箱账号、Coremail Session、飞书凭据或 Obsidian 路径。

## 6. 子项目 B：跨平台凭据安全

### 6.1 公共接口保持不变

继续暴露：

```js
getPassword(): string
savePassword(password: string): void
```

`src/auth/credentials.js` 保持为公共门面，可把平台实现拆到：

- `src/auth/credential-backends/macos.js`
- `src/auth/credential-backends/linux.js`
- `src/auth/credential-backends/windows.js`
- `src/auth/secret-prompt.js`

调用方不感知平台实现变化。

### 6.2 平台实现

#### macOS

- 继续使用系统自带 `/usr/bin/security`。
- 使用 `add-generic-password -U` 原位更新，不再先删除后新增。
- `-w` 不携带值，密码通过 stdin 提供。
- 设置有限超时；若系统工具未消费 stdin，失败关闭并给出不含密码的提示。

#### Linux

- 保持 `secret-tool store` stdin 方案。
- 不新增 Secret Service 之外的依赖。
- `secret-tool` 缺失时继续给出 `env` 或显式 `file` 模式指引，不自动降级到明文文件。

#### Windows

- 保持 PowerShell 和 Windows Credential Manager，不要求安装 `pwsh`、第三方模块或原生 npm 扩展。
- 复用 CredReadW，并增加 CredWriteW。
- PowerShell 从 stdin 读取密码；脚本文本和 `powershell.exe -Command` 参数中不得出现密码。
- 分配的 Unicode 密码内存必须在 `finally` 中清零并释放。

### 6.3 零迁移保证

- `service`、`account` 和 Windows Target 名称保持不变。
- 已有 macOS Keychain、Linux Secret Service、Windows Credential Manager 项可直接读取。
- 旧 `[keychain]` 配置继续映射到 `method="auto"`。
- 存量用户首次运行新版时不弹出密码输入，除非原凭据本来就不存在或不可读。
- 更新密码覆盖原记录，不创建第二套 Target。

### 6.4 密码输入

新增 `askSecret()`：

- TTY 中逐字符读取并显示固定掩码或不回显。
- `Ctrl+C`、异常和正常结束都恢复终端模式。
- 非 TTY 环境禁止交互输入，提示使用现有系统凭据或 `EMAIL_PASSWORD`。
- 2FA 的普通确认输入继续使用普通 `ask()`，不与密码输入混用。

## 7. 子项目 C：Onboarding 与 Doctor

### 7.1 命令

```text
zy-mail setup
zy-mail onboard [--if-needed]
zy-mail doctor [--json]
```

职责边界：

- `setup`：幂等创建 `$ZYMAIL_HOME` 和缺失的配置模板，不登录、不覆盖现有配置。
- `onboard`：引导完成必需配置、凭据、登录和可选集成检查。
- `doctor`：默认只读；不写配置、不保存凭据、不启动浏览器、不刷新 Session。

### 7.2 配置写入

- 新用户：从项目模板生成配置，写入前验证姓名和邮箱，对 TOML 字符串进行转义。
- 存量用户：只修改用户明确确认的已知键。
- 修改现有配置时先写临时文件，重新解析成功后原子替换，并保留一个可恢复备份。
- 发现重复 section、重复 key 或无法安全定位的自定义语法时停止写入，保留原文件并给出人工处理位置。
- 不丢弃未知 section、注释或用户自定义键。

### 7.3 Doctor JSON 契约

```json
{
  "status": "ready",
  "checks": [
    {
      "id": "configuration.identity",
      "status": "healthy",
      "required": true,
      "message": "用户身份配置有效",
      "action": null
    }
  ]
}
```

顶层状态只能为：

- `ready`
- `action_required`
- `degraded`

检查项状态只能为：

- `healthy`
- `unknown`
- `stale`
- `failed`
- `needs_action`
- `disabled`

必需检查：Node、配置解析、用户身份、凭据后端、Session 文件、SQLite、WebUI 资源。飞书和 Obsidian 属于可选检查，未配置时显示 `disabled`。外部 Agent 自动化在没有观测接口前固定显示 `unknown` 和“外部管理”，三者均不影响全局 ready。

### 7.4 安装体验

- 交互式 `make setup` 和 Windows 安装脚本完成安装后调用 `zy-mail onboard --if-needed`。
- 非交互环境不启动向导，输出 `zy-mail doctor --json` 的摘要和后续命令。
- 存量用户的配置、凭据和 Session 均健康时，onboard 直接给出完成摘要，不重复登录或触发 2FA。
- 安装脚本只能在所有必需检查通过后使用“已就绪”；否则使用“安装完成，仍需操作”。

## 8. 子项目 D：状态与隐私

### 8.1 Liveness 与 readiness 分离

保留：

```text
GET /api/health
```

它只证明本地 WebUI 服务和本地数据库可访问，不代表 Coremail、Agent、飞书或 Obsidian 正常。

新增：

```text
GET /api/status
```

响应示例：

```json
{
  "overall": "needs_action",
  "components": [
    {
      "id": "coremail.session",
      "state": "needs_action",
      "last_attempt_at": "2026-08-25T08:00:00+08:00",
      "last_success_at": "2026-08-24T18:30:00+08:00",
      "next_expected_at": null,
      "message": "需要重新登录",
      "action": "login"
    }
  ]
}
```

### 8.2 状态来源

| 组件 | 数据来源 | 页面轮询时是否访问外部系统 |
|---|---|---:|
| 本地服务 | 当前请求和数据库连接 | 否 |
| Coremail Session | `webui_sync_state.session` | 否 |
| 收件同步 | `webui_sync_state.inbound`、最近任务 | 否 |
| 发件同步 | `webui_sync_state.outbound`、最近任务 | 否 |
| 日报部署 | `deploy-state.json`、本地日报归档 | 否 |
| 飞书 | 配置状态和最近本地执行结果 | 否 |
| Obsidian | 配置状态和最近本地部署结果 | 否 |
| Agent 自动化 | `unknown`，标注“外部管理，未接入观测” | 否 |

`GET /api/status` 不得为了“更实时”而 ping Coremail 或触发浏览器刷新。显式 `zy-mail doctor` 或手动同步才允许执行网络检查。

### 8.3 状态展示规则

- `unknown` 使用中性色，不能显示绿色。
- `healthy` 必须具有明确、未过期的成功证据。
- `stale` 由组件自己的预期周期判定，不能用统一固定阈值。
- `failed` 显示最近一次有限长度、已脱敏错误。
- `needs_action` 必须给出可执行动作，如登录、重试或打开日志。
- `disabled` 明确表示用户未启用可选能力。

`overall` 按 `needs_action`、`failed`、`stale`、`unknown`、`healthy` 的顺序取最严重状态；`disabled` 组件不降低整体状态。

### 8.4 数据流说明

产品文档和 WebUI 增加统一数据流表：

| 数据 | 本地存储 | Agent 处理 | 飞书发送 | Obsidian 写入 |
|---|---:|---:|---:|---:|
| 邮件头 | 是 | 是 | 摘要按需 | 摘要按需 |
| 纯文本正文 | 是 | 日报/巡逻时 | 默认不直接发送原文 | 仅分析结果 |
| 附件二进制 | 是 | 默认不直接上传 | 否 | 否 |
| 附件解析摘要 | 是 | 分析需要时 | 摘要按需 | 分析结果按需 |
| 用户纠错与审计 | 是 | 规则建议时 | 否 | 否 |

“数据默认存于本机”不得表述成“所有数据永远不会被外部处理”。

## 9. 子项目 E：今日首页与逐封体验

### 9.1 导航与默认行为

- 应用启动默认进入“今日”。
- 侧边栏顺序：今日、收件箱、发件箱、本地文件、行动项、任务与日志。
- 进入收件箱或发件箱时默认逐封；继续读取现有用户保存的逐封/会话偏好。
- 从“今日”打开邮件后返回，保留原区块、滚动位置和选择状态。

### 9.2 今日 API

新增：

```text
GET /api/today
```

每个列表区块最多返回 5 条和 `total`，禁止返回无限列表或完整正文：

```json
{
  "generated_at": "2026-08-25T09:00:00+08:00",
  "actions": { "total": 3, "items": [] },
  "open_p0": { "total": 2, "items": [] },
  "unread_threads": { "total": 5, "items": [] },
  "failures": { "total": 1, "items": [] },
  "latest_report": null
}
```

区块规则：

1. 行动项：pending 且已逾期，或未来两个 CST 日历日内到期。
2. 未处理 P0：有效分类为 P0、方向为 inbound、处置状态为 open，首次上线只纳入最近 7 个 CST 日历日。
3. 未读会话：会话中至少一封 inbound 邮件 `is_read=0`。
4. 故障：Session、收件同步、发件同步或最近本地任务处于 failed、stale、needs_action。
5. 最新日报：从 `deploy-state.json` 与批准的日报归档根定位最近成功记录；只返回标题、日期、状态和受控文件定位符。

### 9.3 邮件处置模型

新增 `email_triage`：

| 字段 | 约束 |
|---|---|
| `email_id` | 主键，外键指向 `emails(id)`，级联删除 |
| `state` | `open`、`handled`、`snoozed` |
| `snoozed_until` | 仅 snoozed 使用，CST 可解析时间 |
| `version` | 乐观锁版本，默认 0 |
| `created_at` | 创建时间 |
| `updated_at` | 最近更新时间 |

缺少记录时：

- 最近 7 天 inbound P0 视为 open。
- 其他邮件不自动进入 open。
- 升级不为全部历史邮件批量创建处置记录。
- 已存在显式 triage 记录时不再受 7 天窗口限制。
- snoozed 且 `snoozed_until` 已到期时，有效状态按 open 计算；读取过程不必立即改写原记录。

写接口：

```text
PATCH /api/emails/:id/triage
```

请求包含 `state`、可选 `snoozed_until` 和必需 `version`。版本冲突返回 HTTP 409。

### 9.4 逐封列表增强

`GET /api/emails` 保留现有分页和默认时间倒序，增量返回：

- `is_read`
- `snippet`，纯文本最多 160 字符
- `reply_status`
- `triage_state`
- `pending_action_count`
- 现有 `level`、`has_attachment` 保持不变

新增查询参数：

| 参数 | 值 |
|---|---|
| `read_status` | `all`、`unread`、`read` |
| `has_attachment` | `true`、`false` |
| `action_status` | `all`、`pending`、`none` |
| `reply_status` | `all`、`replied`、`unreplied` |
| `triage_state` | `all`、`open`、`handled`、`snoozed` |
| `since` / `until` | CST 日期 `YYYY-MM-DD` |
| `sort` | `latest`、`attention` |

现有 `direction`、`level`、`keyword`、`page`、`limit` 继续有效。所有参数在路由边界统一校验，不把未知值静默解释为默认值。

对 inbound 邮件，`reply_status=replied` 表示同一规范 `thread_id` 中存在日期晚于该邮件的 outbound 邮件；缺少规范线程身份时返回 `unknown`，不能仅按 `Re:` 主题推断已回复。outbound 邮件的 `reply_status` 固定为 `not_applicable`。

### 9.5 邮件行信息层级

逐封列表从高到低显示：

1. 未读状态、发件人或收件人、时间。
2. 主题。
3. 一行正文摘要。
4. P0/P1/P2、附件、待办、已回复、已处理或稍后处理信号。

打开邮件不改变 Coremail 已读状态。首次看到未读标识时提供一次性说明：“此处展示服务器状态；在 Zy-Mail 中阅读不会自动标记已读。”

## 10. 子项目 F：分类与行动项纠错

### 10.1 可解释分类

新增内部接口：

```js
classifyDetailed(input): {
  level: "P0" | "P1" | "P2",
  reasonCode: string,
  matchedField: "to" | "from" | "subject" | "body" | null,
  matchedValue: string | null,
  ruleVersion: string
}
```

原 `classify()` 继续只返回级别，并调用 `classifyDetailed()`，保持所有现有调用方兼容。

分类表增量增加：

- `rule_version`
- `reason_code`
- `evidence_json`

`evidence_json` 只保存匹配字段和值，不保存整段正文。

### 10.2 有效分类优先级

有效分类必须显式按以下顺序选取：

1. `classified_by='user'`
2. 其他来源中最新记录

不得继续依赖“最大 classification id 恰好就是用户选择”。删除用户覆盖后，自动恢复最新非用户分类。

### 10.3 分类反馈审计

新增 `classification_feedback`：

| 字段 | 用途 |
|---|---|
| `id` | 主键 |
| `email_id` | 来源邮件 |
| `event_type` | `override`、`reset` |
| `previous_level` | 修改前有效级别 |
| `new_level` | 修改后有效级别，reset 可为空 |
| `reason` | 用户可选短说明 |
| `rule_version` | 当时规则版本 |
| `actor` | 固定 `local_user` |
| `created_at` | 审计时间 |

接口：

```text
PUT    /api/emails/:id/classification
DELETE /api/emails/:id/classification
```

成功响应同时返回兼容的顶层 `level`、`classified_by`，以及新的 `classification` 解释对象。

历史分类没有原始解释时显示“历史记录无解释”。只有重新分类且结果与原级别一致时，才可补充“按当前规则重新计算”的独立说明，不能冒充历史证据。

### 10.4 行动项编辑与状态机

`action_items` 增加 `version INTEGER NOT NULL DEFAULT 0`。

允许状态转换：

- pending → done
- pending → skipped
- done → pending
- skipped → pending

禁止 done 与 skipped 直接互转。

新增通用接口：

```text
PATCH /api/action-items/:id
```

可修改字段：

- `description`
- `deadline`
- `priority`
- `status`
- `version`
- `sync_feishu`

`version` 必需。`sync_feishu` 默认 false；只有界面明确告知并由用户确认后才传 true。现有 `/complete` 接口保留并成为同一服务层的兼容包装。

`sync_feishu=true` 只允许用于已经过能力验证的飞书操作。若当前 lark-cli 不支持对应的描述、截止日或状态更新，服务端必须在本地事务开始前返回 422，不得先修改本地再伪称已同步。

### 10.5 行动项审计

新增 `action_item_events`：

- `action_item_id`
- `email_id`
- `event_type`
- `before_json`
- `after_json`
- `actor='local_user'`
- `external_sync_status`
- `created_at`

JSON 只保存 description、deadline、priority、status 和 version，不保存邮件正文。

本地事务成功、飞书失败时不回滚本地修改；响应返回稳定 warning 和可重试状态。skip 和 reopen 默认不改变飞书任务。

### 10.6 规则建议

规则建议初期不增加自动学习模型。系统只在本地反馈中发现至少三次一致模式后生成候选，例如：

- 同一发件人连续被 P2 改为 P1。
- 同一主题关键词连续被 P2 改为 P1。
- 某类群发报告连续从 P0 改为 P2。

候选必须展示证据数量和影响范围。用户确认后才修改配置；拒绝的候选记录为已拒绝，避免重复提示。

新增 `classification_suggestions` 保存候选决策：

| 字段 | 用途 |
|---|---|
| `id` | 主键 |
| `fingerprint` | 由建议类型、模式和值生成的唯一指纹 |
| `suggestion_type` | `watched_sender`、`keyword`、`routine_downgrade` |
| `pattern` | 建议写入或匹配的最小模式 |
| `proposed_level` | 建议目标级别 |
| `evidence_count` | 支撑该候选的纠错数量 |
| `status` | `pending`、`accepted`、`rejected` |
| `created_at` / `decided_at` | 创建和决策时间 |

同一 fingerprint 被拒绝后不再自动呈现；后续证据只更新 evidence_count。用户可在设置中显式重新打开该候选，系统不得自行把 rejected 改回 pending。

## 11. 子项目 G：FTS5 搜索

### 11.1 方案选择

采用 SQLite FTS5 external-content 表和内置 trigram tokenizer，不增加独立搜索服务、原生扩展或运行时第三方分词依赖。

索引字段：

- `subject`
- `text_body`
- `from_name`
- `from_addr`
- `to_addr`
- `to_list`
- `cc_addr`
- `cc_list`

不索引：

- `html_body`
- 附件正文与二进制
- 审计 JSON
- SID、Cookie 或其他认证数据

“有附件”仅作为结构化过滤器使用。

### 11.2 运行时能力探测

启用前执行：

1. 检查 SQLite compile options 是否包含 `ENABLE_FTS5`。
2. 在内存数据库尝试创建 trigram FTS5 表。
3. 任一步失败则记录 degraded 状态，并继续使用现有参数化 LIKE 搜索。

FTS5 不得成为 WebUI 启动、邮件同步或 CLI 查询的硬依赖。

### 11.3 索引一致性

创建 external-content FTS 表后，使用触发器维护：

- emails INSERT → FTS INSERT
- emails DELETE → FTS DELETE
- 索引字段实际变化的 UPDATE → 删除旧文档并插入新文档

UPDATE 触发器必须比较 OLD/NEW 值，避免重复 upsert 在正文没有变化时重建索引。

首次创建必须显式执行 FTS rebuild；仅创建触发器不能补齐历史记录。提供完整性检查和 rebuild 命令。

### 11.4 后台构建

FTS 创建和历史 rebuild 不放入通用 `initSchema()`，因为该函数被大量 CLI 和 WebUI 路径调用，且 `DatabaseSync` 会同步阻塞当前进程。

后台流程：

1. WebUI 检测索引缺失，继续使用 LIKE。
2. 没有活动同步任务时启动独立 Node 子进程。
3. 子进程在数据库事务内创建索引、触发器并 rebuild。
4. 成功后写入 `webui_meta`：版本、状态、完成时间。
5. 中断或失败时事务回滚，记录脱敏错误，下次空闲重试。

跨进程 `search-index.lock` 保证同一时间只有一个 rebuild。锁记录持有者 PID 和开始时间；只有持有进程已不存在且锁超过限定 TTL 时才可回收。

`webui_meta` 使用固定键：

- `search_index_version`
- `search_index_status`
- `search_index_started_at`
- `search_index_completed_at`
- `search_index_last_error`

CLI：

```text
zy-mail search-index status
zy-mail search-index rebuild
zy-mail search-index disable
```

disable 只删除 FTS 表、触发器和索引状态，不删除 emails 或其他业务数据。

### 11.5 查询语义

- 用户输入始终参数绑定。
- 普通关键词转义为字面短语，不直接暴露 FTS 运算符语法。
- 三个及以上 Unicode 字符使用 trigram FTS。
- 一至两个 Unicode 字符使用参数化 LIKE。
- 无关键词时不连接 FTS，保持现有日期排序。
- 有关键词时按 FTS 相关度、邮件日期、邮件 id 形成稳定排序。
- 搜索结果继续使用原 `/api/emails` 分页响应，不创建第二套邮件列表协议。

### 11.6 成本与容量

预计 7–11 工程日：

| 工作 | 估算 |
|---|---:|
| 能力探测、触发器、后台构建、回滚 | 2–3 日 |
| 查询解析、过滤器与分页 | 2–3 日 |
| WebUI 筛选与索引状态 | 2–3 日 |
| 基准、迁移与故障测试 | 1–2 日 |

当前开发环境的合成基准：10,000 封、13.06 MiB 文本数据，trigram FTS rebuild 约 451ms，数据库总量增长到 34.75 MiB。该数据高度重复，只用于证明索引可能显著扩大磁盘占用，不能作为真实邮箱容量承诺。

### 11.7 风险控制

| 风险 | 等级 | 控制 |
|---|---:|---|
| 首次 rebuild 阻塞写入 | 高 | 独立进程、空闲构建、未完成时 LIKE 降级 |
| trigram 磁盘膨胀 | 中高 | 首期不索引附件、显示索引状态、支持 disable/rebuild |
| 两字中文搜索退化 | 中 | 自动回退 LIKE |
| FTS 与 emails 不一致 | 中 | 触发器、完整性检查、显式 rebuild |
| 某些 Node 构建缺少 FTS5 | 低中 | doctor 探测、功能降级而非启动失败 |
| 用户输入改变 FTS 语义 | 中 | 参数绑定、字面短语转义、长度上限 |

参考：

- [SQLite FTS5 官方文档](https://www.sqlite.org/fts5.html)
- [Node.js v22.13.0 `node:sqlite` 文档](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html)

## 12. API 通用约定

### 12.1 命名和兼容

现有 WebUI API 已广泛使用 snake_case 字段。本方案延续该约定，避免在同一资源中混合命名风格。旧字段不删除、不改类型；新增字段均为可选或具有稳定默认值。

### 12.2 错误格式

沿用项目现有平面错误格式：

```json
{
  "code": "VERSION_CONFLICT",
  "message": "数据已被其他页面修改，请刷新后重试",
  "details": {
    "current_version": 3
  }
}
```

状态码：

- 400：格式或枚举无效。
- 403：same-origin mutation 校验失败。
- 404：资源不存在。
- 409：版本冲突或非法状态转换。
- 422：字段格式正确但业务语义无效。
- 500：内部错误；不得泄漏路径、SQL、凭据或外部响应原文。

### 12.3 并发与幂等

- triage 和 action item 修改使用 version 乐观锁。
- 重复提交相同分类覆盖返回当前有效结果，不生成重复业务行；审计只记录真实状态变化。
- reset classification 在已经没有用户覆盖时仍返回成功和当前自动分类。
- 索引 rebuild 重复执行必须安全。

## 13. 数据库迁移与回滚

### 13.1 轻量迁移

以下结构可由幂等 schema 初始化创建：

- `email_triage`
- `classification_feedback`
- `action_item_events`
- classifications 的解释字段
- action_items.version

迁移顺序：

1. 开启事务。
2. 创建新表和索引。
3. 增加缺失列。
4. 验证约束和 `PRAGMA quick_check`。
5. 提交事务。

不批量改写历史邮件、分类或行动项。

### 13.2 FTS 迁移

FTS 属于可重建派生数据，独立于业务 schema：

- 构建失败不影响 emails 查询。
- 禁用或回滚只删除 FTS 表和触发器。
- 业务表始终是唯一事实来源。
- LIKE 降级必须一直保留并有测试覆盖。

### 13.3 凭据迁移

凭据不执行数据迁移；继续读写同一平台原生记录。代码升级不能删除、复制或重命名现有凭据 Target。

## 14. UI 状态、错误与恢复

### 14.1 今日首页

- 每个区块独立加载失败，其他区块继续显示。
- 失败区块展示简短错误、最后成功时间和重试入口。
- 空态区分“没有事项”“功能未启用”“状态未知”。
- 最新日报不可用时显示原因：未运行、未部署、未启用 Obsidian 或本地文件缺失。

### 14.2 逐封列表

- 筛选变化取消或忽略旧请求，避免慢请求覆盖新条件。
- 搜索时保留当前已加载数据，显示非阻塞更新状态。
- FTS 构建中明确显示“首次索引中，当前使用兼容搜索”。
- 索引失败不禁用搜索。

### 14.3 纠错

- 分类修改在原位置即时反馈，但服务端失败时恢复原状态。
- action item 版本冲突不自动覆盖，要求用户刷新后重新确认。
- 飞书失败使用 warning，不把本地成功显示成整体失败，也不能把外部失败隐藏成成功。

## 15. 测试策略

### 15.1 凭据

- 三平台 argv 均不包含测试密码。
- macOS 使用 stdin 和 `-U`，不先删除。
- Windows CredWriteW 脚本从 stdin 读取并清理内存。
- Linux 保持 stdin。
- 旧 `[keychain]`、`env`、`file` 行为回归。
- TTY 终止后恢复终端状态。
- 日志和异常脱敏。

### 15.2 Onboarding 与状态

- 新安装、健康存量安装、缺配置、缺凭据、Session 过期、可选集成未启用。
- doctor 默认无文件、网络和浏览器副作用。
- `/api/health` 不扩展成外部健康检查。
- `/api/status` 的 unknown 不呈现为 healthy。
- 状态错误不泄漏路径、SID 或 Cookie。

### 15.3 今日与纠错

- CST 跨日、周末和不同时间戳格式。
- 首次只纳入最近 7 天 P0。
- open、handled、snoozed 以及到期自动返回 open 的语义。
- user 分类优先级、reset、历史无解释。
- action item 全部合法和非法状态转换。
- version 冲突与重复请求。
- same-origin mutation 拒绝。
- 飞书成功、失败和未请求同步。

### 15.4 FTS

- FTS5 存在、缺失和 trigram 不可用三种运行时。
- INSERT、有效 UPDATE、无变化 UPDATE、DELETE 的索引一致性。
- 历史 rebuild、中断回滚、重复 rebuild、disable 后 LIKE 降级。
- 中文一字、两字、三字及以上；英文、邮箱、标点和引号。
- 原始 FTS 运算符不能改变普通搜索语义。
- 结构化过滤器与 keyword、分页、排序组合。
- 使用 `EXPLAIN QUERY PLAN` 验证三字以上查询走 FTS 路径。

### 15.5 文档与端到端

- `npm test` 同时覆盖 Node 和 WebUI。
- WebUI production build 成功。
- 产品指南 HTML 可复现生成。
- 生成文件与 Markdown 不漂移。
- 浏览器烟测覆盖今日入口、逐封默认、状态非假绿、分类纠错和搜索降级。

## 16. 验收标准

### 16.1 P0

- 任一平台密码均不出现在 argv、日志或异常中。
- 存量用户不需要修改配置或重新保存凭据。
- 健康存量安装执行 onboard 不触发登录或 2FA。
- 必需检查失败时，CLI 和 WebUI 均不显示“已就绪”。
- 缺失 Session 状态显示 unknown 或 needs_action，不显示绿色健康。
- 用户能查看本地、Agent、飞书和 Obsidian 的数据流边界。
- 根 `npm test` 覆盖 Node 和 WebUI；统一 verify 在三平台 CI 通过。

### 16.2 P1

- 应用默认进入今日；收发件箱默认逐封。
- 今日同时展示到期行动项、最近未处理 P0、未读会话、故障和最新日报。
- 打开邮件不改变服务器已读状态。
- 用户可修改和恢复分类，并看到真实解释来源。
- 用户可编辑、跳过、完成和重新打开行动项；全部变化有本地审计。
- 用户修改不会自动更改飞书，除非明确确认。
- FTS 不可用、构建中或失败时，搜索仍可通过 LIKE 使用。
- 三字以上关键词在 release qualification 中达到交互目标 p95 小于 300ms；测试报告同时记录数据库行数、正文规模、索引大小和硬件环境。
- 一至两个 Unicode 字符得到正确结果，不因 trigram 限制返回假空。

### 16.3 P2

- 旧 optimization plan 保留历史但明确标为 superseded，并从当前规格索引移出。
- `../PRODUCT_GUIDE.md` 是产品指南唯一内容源。
- `product_guide.html` 由命令生成，保留品牌主题和打印能力，不要求像素级保持旧 DOM。
- CI 能检测手工修改生成 HTML 或忘记重新生成。

## 17. 文档单一来源方案

### 17.1 过期规格

把 `../docs/specs/optimization-plan.md` 移到 `docs/specs/archive/`，保留原始内容并增加：

- `status: superseded`
- superseded 日期
- 当前架构规格和路线图链接
- 历史文档免责声明

不删除历史文件，不把旧假设继续列为当前缺口。

### 17.2 产品指南生成

`../docs/PRODUCT_GUIDE.md` 是权威内容源。生成链路：

```text
PRODUCT_GUIDE.md
       ↓
Markdown renderer + HTML shell/theme
       ↓
product_guide.html
       ↓
现有 PDF / screenshot 工具
```

约束：

- 使用 `markdown-it` 作为 Markdown renderer，仅列入开发依赖；发布用户不新增运行时安装步骤。
- HTML 模板、CSS 和打印样式独立维护，不复制产品事实和命令表。
- 生成 HTML 顶部写明“由 PRODUCT_GUIDE.md 生成，请勿手工修改”。
- `npm run docs:build` 生成文件。
- `npm run docs:check` 在临时位置生成并比较，不在 CI 中静默改工作区。
- 优先保证内容一致、可访问性和打印能力；不要求保留旧 HTML 的每一个手工卡片结构。

## 18. 发布与回滚顺序

建议按以下批次发布：

1. 测试门禁与凭据安全。
2. Onboarding、doctor、状态和隐私说明。
3. 今日首页、处置模型和逐封列表增强。
4. 分类与行动项纠错审计。
5. FTS5 与高级搜索。
6. 规格归档和产品指南生成。

回滚原则：

- 凭据修复回滚代码即可，原生凭据记录未迁移。
- onboarding/status 为增量命令和接口，旧命令保持可用。
- 新审计表和 triage 表是附加数据；停用 UI 不影响邮件主表。
- FTS 是派生数据，可删除后回到 LIKE。
- 生成文档失败不阻止运行时启动，但阻止发布门禁通过。

## 19. 后续规格与实施计划边界

本文件是总方案和决策记录，不包含逐文件、逐测试、逐提交的实现步骤。

用户审阅本文件后，应按第 4 节顺序为子项目分别创建设计补充和实施计划。每份实施计划必须：

- 只覆盖一个可独立验收的子项目。
- 明确新增和修改文件。
- 使用测试驱动步骤。
- 给出数据库迁移和回滚验证。
- 保留当前未提交改动，不混入无关文件工作台修改。
- 在进入下一子项目前完成代码审查与统一验证。
