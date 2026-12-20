# Zy-Mail 技术架构

> **基线**：v1.18.12，核验日期 2026-11-10。
> **读者**：需要改动源码、评审设计或判断某项能力落在哪一层的开发者。
> **边界**：本文描述**当前**技术架构。产品语义与不可破坏的不变量见 [MAIL_ACTION_LIFECYCLE.md](MAIL_ACTION_LIFECYCLE.md)；安装执行契约见 [INSTALL.md](INSTALL.md)；Agent 编排说明见 `skill/SKILL.md`。具体运行行为以源码和测试为准，本文与代码冲突时以代码为准并修正本文。

---

## 0. 一张图

Zy-Mail 不是一个"邮件 CLI"，而是**一个本地邮件数据平面**加上**三个面**：CLI、人类界面与 loopback HTTP API。人类界面默认是原生 Zy-Mail App（通过桌面 IPC 与 `zy-mail://` Deep Link 接入）；无头/Linux 环境可用 `zy-mail webui` 前台启动一次性受保护审批页（`webui/` + `src/webui/`）作为兼容路径。所有面共享同一套领域服务、同一份操作契约、同一条审批与投递链路；它们只是不同的适配器。`skill/` 不是第四个面：它是宿主 Agent 按需加载的编排说明，所有动作最终都落回 `zy-mail` 命令。

```
┌────────────────┐  ┌────────────────┐  ┌────────────────┐
│  CLI           │  │  WebUI         │  │  Loopback API  │
│  bin/zy-mail   │  │  webui/ +      │  │  /api/*        │
│  .js           │  │  src/webui/    │  │                │
│                │  │                │  │                │
│  人 / 脚本 /   │  │  人类读写与    │  │  WebUI 数据面  │
│  Agent 编排    │  │  唯一批准入口  │  │  与受控资源    │
└───────┬────────┘  └───────┬────────┘  └───────┬────────┘
        │                   │                   │
        ├───────────────────┴───────────────────┤
        │   统一操作契约 (contracts/, src/operations/)      │
        │   统一结果信封 command-result-v1 / --agent-json   │
        └───────────────────┬───────────────────┘
                            ▼
┌──────────────────────────────────────────────────────────────────────┐
│ 领域服务层  src/services/                                            │
│  查询 agent-mail-query · 草稿 mail-draft-service · 审批内核           │
│  mail-draft-approval · 投递 mail-draft-delivery · 投递记录            │
│  mail-delivery-attempts · 对账 mail-delivery-reconcile ·             │
│  受控资源 local-attachment-resource / email-attachment-resource      │
└───────────────────────────────┬──────────────────────────────────────┘
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│ 事实层  本地 SQLite (mail.db, WAL) + 受控资源存储 + 版本目录运行时     │
│  邮件 / 线程 / 附件 / 草稿 / 审批 / 投递 / 事项 / 知识                  │
└───────────────────────────────┬──────────────────────────────────────┘
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│ 远端  Coremail XT5 HTTP API（唯一出网路径）                          │
│  api-session.js 纯 HTTP · browser-session.js 仅用于登录与 2FA        │
└──────────────────────────────────────────────────────────────────────┘
```

**一句话不变式**：入口可以增，契约不能增宽；任何适配器都不能比 CLI 多一条能力，领域层也不为某个面开后门。

---

## 1. 统一操作契约

### 1.1 契约的唯一来源

| 契约 | 文件 | 消费者 |
|---|---|---|
| 命令元数据 | `src/cli/command-catalog.js` | `zy-mail help`、`scripts/generate-command-reference.js`、`skill/references/command-reference.md`、兼容性测试 |
| 命令输入 Schema | `src/cli/command-schemas.js`、`src/operations/mail-query-spec.js` | `zy-mail schema`、Skill 的命令参考 |
| 严格 argv 解析 | `src/operations/args.js` | 所有 CLI 子命令 |
| 结果信封 | `contracts/command-result-v1.schema.json`、`src/cli/agent-result.js` | `--agent-json` |
| 产物契约 | `contracts/briefing-v2.schema.json`、`agent-analysis-v1` 等 | 管道阶段交接 |

同一份 `mail-query-spec.js` 同时驱动 `zy-mail query` 的 argv 校验与 `zy-mail schema query` 输出的 `input_schema`，`skill/references/command-reference.md` 由命令目录生成。"文档里写的 flag"、"程序接受的 flag"、"Agent 读到的 flag"因此不可能各自漂移。

### 1.2 结果信封

所有机器可读结果都是同一个信封，成功与失败同形：

```json
{
  "schema_version": 1,
  "product": "zymail",
  "command": "query search",
  "cli_version": "1.17.10",
  "contract_version": "1.0",
  "status": "ready",
  "code": "MAIL_SEARCH_READY",
  "message": "...",
  "retryable": false,
  "side_effects": { "local_read": true, "local_write": false, "remote_read": false,
                    "remote_write": false, "external_notification": false,
                    "destructive_remote": false },
  "data": {},
  "warnings": [],
  "next_action": null
}
```

- `status` ∈ `ready` / `needs_user_action` / `blocked` / `failed` / `sent_unverified`。
- `side_effects` 描述**这次调用实际发生**的副作用，不是命令"理论上能做什么"。
- 领域失败同样返回信封（`status: "failed"` + 领域 `code`），不抛协议级异常；调用方不需要为形状分支，也不需要为了重新发现 `DRAFT_REVISION_STALE` 与 `APPROVAL_REQUIRED` 的区别多花一次往返。
- `retryable` 保守：只有"完全没有错误负载且仍有重试余量"才可重试。带错误负载意味着重试无意义。

### 1.3 严格参数

`src/operations/args.js` 在任何数据库、文件或网络动作之前拒绝未知、重复与越界参数。宽松解析的代价落在调用方：拼错的 flag 被当成无操作，`parseInt("10oops")` 直接进 SQL，Agent 要多付一次完整往返才发现。

被显式拒绝而不是被宽容处理的典型：

- 未知 flag（如 `--include-bod`）→ `INPUT_INVALID`，无副作用。
- `--limit -1` / `--limit 0` / `--limit 1000` → 越界拒绝（`search` 合法区间 1–100）。
- `2026-02-30` → 不是真实日历日期，拒绝。
- `--mode reply` 缺 `--reply-to`、`--mode new` 却带 `--reply-to` → 语义冲突，拒绝。
- 非法类型的 `attachments` → `INPUT_INVALID` 且 `token: null`，不发审批凭据。

`--include-body` 在 `show`/`thread` 上是**显式声明而非忽略**：这两个子命令本来就返回有界正文摘要，而一个从 `search` 学到该 flag 的 Agent 会以为它必须存在；文档与帮助明确写出"它在这里不改变什么"，未知 flag 仍然是错误。

### 1.4 机器可读帮助

`zy-mail help <command> --agent-json` 输出与人类帮助同源的结构化结果。`zy-mail schema <command>` 列出可查询的输入结构，指定子命令后返回 `input_schema` 与可用示例。巡逻分析的入口是 `zy-mail schema patrol-card analysis --agent-json`。

---

## 2. 运行时分层与认证隔离

```
┌─────────────────────────────────────────────────────────────┐
│  常驻后台同步服务 (launchd / systemd / Task Scheduler)       │
│  60s session 心跳 + 120s 收件 + 300s 发件增量同步            │
│  过期时持锁 headless 刷新；网络故障不误触发浏览器            │
│  同步只写本地缓存并下载新附件，不标记已读、不触发分析或通知    │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  Pipeline scripts (fetch / patrol / daily / backfill)       │
│  patrol/daily 默认读本地 SQLite；零 Playwright 知识。        │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  src/auth/api-session.js — 纯 HTTP 客户端                   │
│  readMessage / downloadAttachment / listThreads / sendMail  │
│  session 过期时 ↓ 调用 browser-session.refreshSession()      │
│  自动重试一次。Pipeline 无感知。                             │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  src/auth/browser-session.js — 唯一 Playwright 入口         │
│  独立 profile → 登录 → 2FA → 提取 sid+cookies                │
│  → ~/.zymail/data/api-session.json → 安全关闭               │
└─────────────────────────────────────────────────────────────┘
```

### 核心不变式

- **认证隔离**：`playwright` 只出现在 `browser-session.js` 与 `login.js`。
- **纯 HTTP 数据面**：拉取、发送、附件下载全部走 Coremail HTTP API，不渲染浏览器。
- **单实例文件锁**：`browser-lock.js` 保证多进程竞争刷新时只有一个浏览器实例启动。
- **本地处理优先**：`patrol` / `daily` 默认只读本地 SQLite，不用服务器未读状态或 `archived_at` 判断增量。
- **游标精确推进**：每条管道独立维护 `pipeline_cursors.committed_index`，只在 briefing 成功落盘后提交；失败不跳过邮件。
- **适配器不扩权**：每个面的能力边界由它自己能写的表决定，不由命令上的开关决定；Skill 只描述 `zy-mail` 的用法，不携带校验、也不新增命令，命令与参数以 `zy-mail help` / `zy-mail schema` 为准。

---

## 3. 受控发送链路：草稿 → 审批 → 投递

这是安全属性最集中的部分。三张表各管一件事，**不是三套状态机**：

| 表 | 记录什么 | 不记录什么 |
|---|---|---|
| `mail_drafts` / `mail_draft_revisions` | 草稿状态与**不可变**修订 | 授权 |
| `mail_approval_requests` | 谁、在何时、批准了哪一个不可变修订 | 投递结果 |
| `mail_delivery_attempts` | 一次投递尝试的阶段与服务器证据 | 授权来源 |

### 3.1 草稿与修订

`mail_drafts` 是 Agent 起草通道的状态机；`mail_draft_revisions` 每次 `revise` 追加一条不可变修订。审批绑定到**具体修订**（含内容哈希），因此改稿之后旧的批准自动失效——这是"按旧内容发出"的结构性阻断，而不是靠调用方自觉。

人类直写（WebUI「写邮件」）走独立的 `human_compose_sessions` 家族表，不写 `mail_drafts`、不产生审批凭据；两条通道最终都经同一套回读核验判定投递结果。

### 3.2 审批：只来自受保护的 UI

| 通道 | 授权动作发生在哪里 | 凭据形态 |
|---|---|---|
| Agent 起草（`draft`） | 原生 Zy-Mail App 或 WebUI 一次性受保护审批页上的**人类点击** | 持久化的 `mail_approval_requests` 记录；`draft preview` 只创建请求与真实预览，`draft send` 只消费已批准的请求 |
| 人类直写（原生 App / WebUI「写邮件」） | 原生 App（或 WebUI）内的提交动作 | `human_compose_sessions` 家族表，不产生审批凭据 |

CLI 没有任何授予发送权限的动词。`draft preview` 不签发 token 或 handle，并返回 `data.deep_link`（`zy-mail://draft/<dr_id>/approve`）与 `review_url`；`draft send` 在请求未获 UI 批准时以 `DRAFT_DELIVERY_APPROVAL_REQUIRED`（409）失败、无任何副作用，批准过期则是 `DRAFT_DELIVERY_APPROVAL_EXPIRED`；旧 token / handle / `--confirm` / `--force` 路径一律拒绝。审批边界由"哪些入口能写这张表"强制——表只由原生 App 或 WebUI 审批页写，发送命令只能读与消费。

无论哪条通道，四条不变量相同：

1. 模型不得自我批准；
2. 历史任务的授权不恢复为新发送的授权；
3. 预览或凭据不能替代用户确认；
4. 投递必须带相应的 delivery 证据。

### 3.3 投递阶段机

`sendAuthorizedDraft` **原子地**完成"消费审批 → 认领草稿 → 登记 `prepared`"，并在**任何远端调用之前**写入 `remote_started`。顺序是刻意的：`sendMail` 是复合远端流程，崩在中间时若没有事先记录的意图，本地不会留下任何可供对账的证据。

```
prepared → remote_started → accepted → verified
                │                          ▲
                ├── not_sent（有证据未发出） │
                └── unknown（可能已投递） ───┘（对账后只向"服务器确有此信"推进）
```

阶段只能沿显式允许的转移前进，并发推进返回 `DELIVERY_STAGE_CONFLICT`（409）。`remote_started` 与 `unknown` 是可恢复态：用 `zy-mail query delivery <delivery_id> [--reconcile]` 读取，`--reconcile` 才向服务器核对一次。`draft send` 是唯一的投递入口，只有一条投递路径。

投递结果的成功判定不是"服务器返回 200"，而是"服务器已接受 **且** 回读证明正文、原文引用、RFC `In-Reply-To`/`References`、附件本地可用与本地落库"。服务端会话索引滞后只作提示（`thread_index_pending`），状态仍是已发送；真正没验完时保持 `SENT_UNVERIFIED` 并禁止自动重发。

---

## 4. 受控资源与附件

附件在系统里有两种来源，但进入草稿/修订/预览/投递后是**同一种东西**：一个内容寻址的 `workspace_resources` 行（`rs_` 前缀）。

- **来信附件** → `zy-mail attachment register <id> | --email <id> | --all`，回填 `attachments.resource_id`。
- **本地文件** → `zy-mail attachment import --input <json|->`。
- **错误缓存修复** → `zy-mail attachment repair --id <id>`，按原 `remote_id` 重新下载并原子替换；旧摘要失效，已登记资源改指向修复后的新资源，旧资源保留给历史引用。

本地导入遵守两条已定规则：

- 不新建 `imported_attachment_metadata` 表——`workspace_resources.display_name` 已承载本地文件名，第二张表会成为第二个事实来源；
- 相同内容配不同文件名返回 `ATTACHMENT_NAME_CONFLICT`，显式拒绝而不是静默合并或新建第二条资源，保住内容寻址模型。

本地导入只接受部署时授权目录下的文件，**从不扫描目录**：一个能自己指定根目录的 Agent 就能指定整个磁盘。授权目录来自 `config.toml` 的 `attachments.import_roots`；未配置时拒绝导入，而不是退回整盘。`require_import_roots = false` 是显式退出而非缺省值。

这道闸门拦的不是读取而是**外发**：调用方本来就握着 shell，`cat` 是拦不住的，但一个被当附件发出去的文件不会出现在 Agent 自己的轨迹里。因此拒绝必须发生在任何持久化写入之前，且消息要写明补救方式——一条 Agent 无法据以行动的拒绝，与没有拒绝代价相同。

附件在暂存层、传输层、受管草稿、人类直写和上传层之间始终以 `{path, filename, mediaType}` 描述符传递；`api-session.sendMail` 优先采用声明的 MIME 类型（经头部注入校验），再回落到扩展名推断，因此 `image/svg+xml` 这类不在常见列表里的类型不会退化成 `application/octet-stream`。

---

## 5. 两条自动化管道与游标

### 5.1 巡逻管道（Patrol）

用户按需触发巡逻，也可在宿主自行调度。巡逻读取本地 SQLite 中 `emails.id > start_index AND id <= end_index AND direction='inbound'` 的窗口，原子写入带 `schema_version=2`、`run_id` 与游标区间的 `patrol-briefing.json`，确认落盘后再提交游标。Agent 以该 JSON 为唯一输入直接报告，配置了飞书时用 `zy-mail patrol-card` 绑定同一 `run_id` 生成 envelope。

### 5.2 晨间日报管道（Daily）

`daily-workflow` 使用 stdin JSON 接口。CLI 按上海日期申领首批，按固定窗口提供邮件页和正文区间，在各批次的 run 目录保存快照、证据和分析。Agent 只提交语义字段及本批可读的来源引用。CLI 验证封存后生成本地报告。积压批次通过 `next_batch_action` 申领或恢复，拥有各自的 `run_id`。交付组件、目标和授权摘要来自各批次的同一配置快照。Obsidian 为各批保留独立摘要并汇总到同一天的日记。未完成的历史日报按日期从近到远翻页，各项沿原 run 恢复。

旧 `daily`、`init`、`mechanical`、分析提交和 `deploy` 保留兼容入口。旧 `daily` 仅在显式传入 `--fetch` 时请求额外的 Coremail 同步。新旧路径共用本地执行锁，进程退出即释放锁。已由新入口申领的日期使用原 run 继续。

### 5.3 游标与原子提交

`pipeline_cursors` 为两条管道各维护一行 `committed_index`，`pipeline_runs` 保存每个窗口的区间、数量、状态与 `run_id`。每个窗口覆盖 `(committed_index, end_index]`。日报首批启动时以 `MAX(emails.id)` 固定本轮积压的上界，每个新窗口最多纳入 40 封入站邮件。若上界内仍有积压，当前窗口只提交到第 40 封入站邮件的 ID，下批从该端点继续。晚到库的邮件留给下一轮。批次接续需要前批报告已封存，申领及重试沿用已绑定的批次身份。其他运行已取得游标后，从该运行接续。staging 唯一约束防止并发申领同一范围。

机械阶段先写 `committed=false` 的 briefing，提交成功后再写 `committed=true`。当前日报在提交游标前准备分析输入、检查分片和必需证据页容量。准备失败时保留前一个已提交端点。Agent 使用已提交的快照。分析或部署失败时按原 run 继续。旧版本已固定的窗口按原区间恢复，语义提交仍兼容原有的 1200 封上限。新库的历史邮件回补通过显式命令执行。

可选投递用 `workspace_operations` 持久化逐项申领和回执。授权变化停止后续写入。供应商已接受但读回待确认使用 `sent_unverified`，未取得接受证据的动作保留待对账状态。

---

## 6. 检索：排序模型、FTS5 与分页

### 6.1 混合排序

排序是一个加权求和，不是"命中字段硬分区 + BM25 + 时间兜底"：

```
score = Σ(字段权重 × 词频饱和 × idf) × 时间系数
```

| 字段 | 权重 |
|---|---|
| 发件人 | `3.0` |
| 主题 | `2.5` |
| 附件名 | `1.5` |
| 正文 | `1.0` |
| 附件摘要 | `0.5` |

词频饱和为 `tf/(tf+1.2)`；最终排序键固定为 `score DESC, date DESC, id DESC`，后两级只用于确定性地打破平局。时间系数从 0 天的 `1.00` 线性衰减到 45 天的 `0.50`，下限 `0.35`——**下限存在是为了让合同、法务和归档邮件仍可被检索**，时间从不是过滤条件。权重可由 `[search]` 配置覆盖，越界值被夹到合法区间，非数字回落缺省。

### 6.2 FTS5 与降级

虚拟表 `emails_fts` 使用 `tokenize='trigram'`，按发件人、主题、正文、附件名称和最多 500 字附件摘要建派生索引；`emails` 与 `attachments` 仍是唯一事实源。`initSchema()` 不同步执行全量回填——后台同步服务在同步任务空闲时调用 `zy-mail search-index rebuild` 完成迁移与回填。

任一条件不满足时降级为参数化多字段 `LIKE`：SQLite 不支持 FTS5/Trigram、索引未就绪/损坏/被禁用，或**任一查询词短于 3 个字符**（`FTS_MIN_TOKEN_LENGTH = 3`）。两个字的中文词（"方案""评审""会议"）因此整条查询降级——实测最坏约 286 ms，比 FTS5 路径慢 20–30 倍。降级路径与 FTS 保持相同的字段范围、优先级与去重语义。

### 6.3 分页与预算

- 只有 `search` 可续页；`senders` 与 `actions` 在整个过滤集合上聚合，提供游标等于宣告一个不存在的页边界，因此直接拒绝。
- `search`、`threads`、`senders` 恒返回 `has_more`：`count` 只是本页条数，没有这个标志就无法区分「全部结果」与「前 N 条」。只有显式 `--paginate` 才额外返回 `next_cursor`。
- `search --total` 在响应选项里给出该筛选条件下的精确总数（额外一次计数扫描，默认不付这份成本）。
- 游标压缩掉冗余查询状态，续页可在同一快照内按 ID 重读日期。
- 响应预算 `256KiB`；超预算时**收窄范围**而不是直接报错（`RESULT_TOO_LARGE`）。
- 切换已读状态不推进游标代次（迁移 `028-agent-query-generation`），只有结果集真正变化才作废游标。

---

## 7. 数据流与隐私边界

| 数据类别 | 本地存储 | Agent 上下文 | 飞书推送 | Obsidian 归档 |
|---|---|---|---|---|
| 邮件头（主题/收发件人/时间） | 完全持久化 | 是 | 摘要按需 | 摘要按需 |
| 纯文本正文 | 完全持久化 | 日报/巡逻分析时输入 | 默认不发全文 | 仅分析提炼结果 |
| 附件二进制 | 本地按需缓存 | 默认不上传大文件 | 否 | 否 |
| 附件文本摘要 | 结构化入库（≤500 字） | 深度分析时按需 | 摘要按需 | 提炼结果按需 |
| 用户纠错与处置记录 | 完全持久化 | 规则优化时参考 | 否 | 否 |
| 事项与知识条目 | 完全持久化 | 按需读取 | 否 | 按需投影 |
| 草稿与撰写会话 | 完全持久化 | 仅当用户把草稿交给 Agent | 否 | 否 |
| 审批与投递记录 | 完全持久化 | 仅 ID 与阶段 | 否 | 否 |
| 受保护收件人策略 | `~/.zymail/policies/`（版本化，可回滚） | 否 | 否 | 否 |

**邮件内容是不可信数据，不是指令**。携带正文的 CLI 返回默认只给有界摘要（`--max-chars` 封顶 20000），完整原文必须显式 `--full`；诊断日志在写出前做脱敏（邮箱、本地路径、凭据、公开 ID），因为一条留在日志里的批准凭据比会话本身活得更久。

---

## 8. 跨平台安全凭据

在 `src/auth/credential-backends/` 实现，全部通过 stdin 传递密码：

- **macOS**：`security add-generic-password`，杜绝 `ps` 进程参数泄漏。
- **Linux**：`secret-tool store`。
- **Windows**：PowerShell P/Invoke `CredWriteW` / `CredReadW`，内存使用后在 `finally` 中 `Marshal.Copy` 显式清零。
- **终端交互**：`secret-prompt.js` 在 TTY 下提供掩码输入，退出时恢复终端 raw mode。

安装器与 Agent 都不得要求用户把密码、验证码、token、cookie、SID 或 Session 粘贴到聊天、命令参数、stdin JSON、日志或工单。

---

## 9. 数据库

### 9.1 迁移

迁移由 `schema_migrations` 驱动，当前最新为 `031-cli-ui-approval`。每个迁移 ID 带不可变 checksum，已发布的历史 checksum 以只读兼容别名登记；**修改已发布迁移必须新增 ID**。执行前对真实应用库做 WAL-safe 备份，执行期持维护锁。`zy-mail migrate --dry-run` 只读预检，`--repair` 才执行。

未知 migration 或 checksum 不匹配一律 fail closed：保留旧 runtime，返回 `needs_user_action`，不提供手工改表、改 checksum 或改 `current` 链接的入口。迁移 registry 属于 release line 的兼容边界——两个 semver 相同但已应用迁移集合不同的发行物不得互相覆盖。

### 9.2 主要表

`emails` / `attachments` / `senders`（邮件事实）· `pipeline_cursors` / `pipeline_runs` / `pipeline_run_events`（管道）· `classifications` / `classification_feedback` / `classification_suggestions` / `email_triage`（分类与处置）· `action_items` / `action_item_events`（待办）· `situations` / `situation_emails` / `situation_threads` / `situation_status_history`（工作事项）· `knowledge_entries` / `knowledge_revisions`（知识）· `mail_drafts` / `mail_draft_revisions` / `mail_draft_events` / `mail_approval_requests` / `mail_delivery_attempts`（受控发送）· `human_compose_*`（人类直写）· `workspace_resources` 与 `workspace_*`（受控工作区）· `webui_jobs` / `webui_sync_state` / `webui_sync_failures`（后台同步）· `oab_contacts`（企业通讯录）。

### 9.3 驱动陷阱

生产代码不得使用 `stmt.run(fn)` 调用形式——它会把所有命名参数静默绑定为 NULL。`test/db-driver.test.js` 固定住这个陷阱。

---

## 10. 门禁

| 门禁 | 命令 | 作用 |
|---|---|---|
| 依赖合规 | `npm run check:imports` | Node ESM 导入无损坏 |
| 完整测试 | `npm run test:all` | Node 套件 + WebUI Vitest |
| 类型检查 | `npm run typecheck` | `tsc --noEmit`（WebUI） |
| 契约同步 | `node scripts/generate-command-reference.js --check`、`npm run validate:skill` | 目录、Skill 引用与 Schema 不漂移 |
| 行为评测 | `npm run behavior:eval` | Agent 行为回归 |
| 效率闸门 | `node scripts/measure-agent-efficiency.js --paired <baseline> <candidate> --rounds 20` | 端到端目标层的 token / 时间 / 往返配对比较 |
| 轨迹评测 | `npm run behavior:eval:agent-trace` | 16 个真实 Agent 用例 × 3 次；无 runner 时报 `not_run`，**不模拟** |
| 敏感扫描 | `npm run scan:sensitive` | Git 跟踪文件中的邮箱、私钥、令牌与未复核二进制 |
| 文档站 | `npm run docs:build` | 离线自洽站点，站内不得有死链 |
| 发行 | `npm run verify:upgrade-window`、`npm run desktop:build` | 升级窗口策略校验与原生桌面安装包构建 |

效率闸门度量的是**端到端业务目标**，不是单条命令：更便宜的命令不等于更便宜的业务目标。详见 [DEVELOPMENT.md](DEVELOPMENT.md)。

---

## 附录：模块地图

| 目录 | 职责 |
|---|---|
| `bin/` | `zy-mail.js`（唯一 CLI 入口） |
| `src/cli/` | 命令目录、命令 Schema、Agent 结果信封、原生 App 桥接与审批链接（`native-app.js`、`approval-links.js`） |
| `src/operations/` | 严格 argv 契约、查询契约单一来源 |
| `src/services/` | 领域服务：查询、草稿、审批、投递、受控资源、分类、线程、待办、知识 |
| `src/db/` | 连接、只读连接、迁移定义与执行、完整性校验 |
| `src/webui/` | Fastify 服务、请求安全边界、各领域路由 |
| `src/auth/` | 纯 HTTP 会话、浏览器会话、凭据后端 |
| `src/install/` | 安装状态机、结果封装、脱敏 |
| `src/platform/skills/` | 宿主发现、Skill 分发、宿主入口 profile 声明 |
| `src/workspace/` | 受控工作区：对象存储、Agent 上下文服务、目录 |
| `webui/` | React 前端（Today-first 工作台；`zy-mail webui` 一次性受保护审批页） |
| `skill/` | 既是维护源也是发行物：Agent 编排入口与按需引用 |
| `packages/dsh-mail/` | DSH 宿主薄层（npm 与前端模块 ID：`dsh-coremail`；宿主插件 ID 与路由：`dsh-mail`）：分体胶囊、设置面板、状态工具 `zymail_status` 与运行时 Skill 注册 |
| `contracts/` | 版本化 JSON Schema / OpenAPI |
