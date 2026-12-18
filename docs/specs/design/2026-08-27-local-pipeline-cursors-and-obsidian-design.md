---
title: 本地游标驱动的巡逻/日报与 Obsidian 回流设计
date: 2026-08-27
status: reference
---

# 本地游标驱动的巡逻/日报与 Obsidian 回流设计

## 状态

Approved with amendment — 等待实现

## 日期

2026-08-27

## 背景

当前 Zy-Mail 已经有本地 SQLite 邮件库和 WebUI 后台同步，但巡逻与日报的职责仍然混杂：

- `scripts/pipeline/mail-patrol.js` 会初始化 `ApiSession`，直接扫描 Coremail 收件箱并维护 `patrol-state.json`；
- `scripts/pipeline/run-all.js` 的日报 Phase 1 可以读取本地 DB，但默认 CLI 路由仍会追加 `--fetch`，并把未读抓取作为日报入口；
- `src/services/mailbox-sync.js` 和 WebUI 常驻调度器已经能够把服务端邮件同步到本地 DB；
- `obsidian-writer.js` 目前主要负责把 Agent 生成的 Markdown 搬到邮件目录，尚未把 CLI 窗口、邮件实体、Daily Note 和邮件索引统一起来；
- 当前 `emails.id` 是本地自增主键，`api_mid` 是 Coremail 远程标识。`api_mid` 不能假定为跨收件箱子文件夹的全局单调序号。

本次设计将巡逻/日报 CLI 设为独立、原子的本地基础层；Agent、飞书和 Obsidian 都作为可选下游消费者，不参与邮件窗口判断，也不改变 CLI 的取数语义。

## 目标

1. `patrol` 和 `daily` 默认只从本地 SQLite 读取，不访问邮件服务端、不依赖 `is_read`。
2. 为 `patrol`、`daily` 分别保存精确的本地邮件游标，按“上次游标之后到本次快照游标”为窗口。
3. CLI 输出稳定、可重放的规范 JSON，成为 Agent、飞书和其他下游的唯一输入契约。
4. Agent 可以直接报告分析结果；配置飞书时，再基于同一份分析结果发送卡片，避免二次分析和内容漂移。
5. Obsidian 摘要可追溯到本地 DB、邮件线程和游标窗口，并安全支持邮件 MOC、可选 Daily Note 和受控实体回流。
6. 服务端交互集中到 WebUI 后台同步、显式 `fetch`/`webui-sync` 和必要的数据维护命令。

## 非目标

- 不把 `api_mid` 改造成新的本地游标，也不改变它在线程回复、远程附件下载和服务端维护中的含义。
- 不在巡逻/日报 CLI 中自动发送飞书、写入 Vault 或生成语义内容。
- 不以主题、`Re:`、未读状态或归档状态推断新的邮件窗口。
- 不自动覆盖 Vault 中未配置、未受保护标记的用户文件。
- 不在本次改动中重做 Coremail 服务端同步协议；同步服务仍负责把数据完整落入本地库。

## 方案比较与决策

### 方案 A：Coremail `api_mid` 高水位

优点是远程标识已有，改动较少。缺点是收件箱子文件夹、邮件移动、历史补录和服务端排序都可能使它不具备跨文件夹全局单调性，无法严格保证“上次到本次不漏邮件”。不采用。

### 方案 B：时间戳加 `message_id`

优点是可读，适合展示时间窗口。缺点是延迟同步、相同时间戳、历史回补和时区混用会使边界复杂；它只能作为显示信息，不能作为唯一消费游标。不采用。

### 方案 C：本地 `emails.id` 加管道独立 checkpoint（采用）

`emails.id` 作为本地 `mail_index`：它是第一次写入邮件行时分配的单调递增序号，和服务端 UID 解耦。每条管道独立保存已提交的 index，从而允许同一封邮件分别进入巡逻和日报窗口。

```text
WebUI 后台同步 / 显式 fetch
              ↓
       SQLite emails.id
              ↓
   patrol / daily CLI 原子窗口
              ↓
       规范 briefing JSON
          ↙       ↘
       Agent       可选下游
    直接报告       飞书 / Obsidian
```

## 核心架构

### 1. 本地数据库游标

在 `initSchema()` 中增加两个表：

```sql
CREATE TABLE IF NOT EXISTS pipeline_cursors (
  pipeline TEXT PRIMARY KEY CHECK (pipeline IN ('patrol', 'daily')),
  committed_index INTEGER NOT NULL,
  last_run_id TEXT,
  last_success_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pipeline_runs (
  run_id TEXT PRIMARY KEY,
  pipeline TEXT NOT NULL CHECK (pipeline IN ('patrol', 'daily')),
  start_index INTEGER NOT NULL,
  end_index INTEGER NOT NULL,
  input_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('staging', 'ready', 'completed', 'failed')),
  briefing_path TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline
  ON pipeline_runs(pipeline, created_at DESC);
```

字段语义：

- `committed_index` 是该管道最后一次成功生成规范 CLI 结果的 `emails.id` 上界；
- `start_index` 为本次窗口的排他下界；`end_index` 为本次窗口的包含上界；
- `pipeline_runs` 保存窗口和结果状态，使规范 JSON 丢失时仍可根据 index 范围重建；
- 游标状态只属于 CLI 基础层。Agent、飞书和 Obsidian 的失败不会回退已经生成的本地 CLI 结果。

### 2. 窗口选择规则

CLI 开始一次运行时，在 SQLite 事务中读取该管道的 `committed_index`，并固定当前数据库最大行号作为 `end_index`。邮件窗口等价于：

```sql
SELECT e.*
FROM emails AS e
WHERE e.id > ?
  AND e.id <= ?
  AND e.direction = 'inbound'
ORDER BY e.id ASC;
```

明确不使用：

- `is_read`：已读只是邮件属性，不是消费进度；
- `archived_at`：归档是部署清理状态，不能使另一个管道漏掉邮件；
- `source`：WebUI、fetch、patrol、backfill 都可能贡献同一份本地数据；
- 服务端 `api_mid` 排序：远程 ID 只用于远程操作。

运行开始之后才写入的邮件，其 `id` 大于本次 `end_index`，留给下一轮。这样即使 WebUI 同时同步，也不会改变当前 CLI 窗口。

### 3. CLI 原子性与故障恢复

CLI 的原子边界是“本地窗口快照 + 规范结果 + cursor 提交”，不依赖 Agent 或外部通知：

1. 创建 `pipeline_runs(status='staging')`，记录 `start_index` 和 `end_index`；
2. 读取窗口并生成规范 JSON；
3. 先写临时文件，再使用同目录原子改名生成 `patrol-briefing.json` 或 `agent-briefing.json`；
4. 在 SQLite 事务中把 run 标记为 `ready`，并把 `pipeline_cursors.committed_index` 从旧值更新到 `end_index`；
5. 任一步在提交前失败，cursor 保持不变；残留 `staging` run 可按 index 范围重建；
6. cursor 已提交但输出文件损坏时，依据 `pipeline_runs` 的范围重新生成，不访问服务端，也不重复消费其他窗口。

由于文件系统和 SQLite 不是同一个事务资源，恢复逻辑以 `pipeline_runs` 为事实记录，不能把“文件写入成功”单独当作 cursor 提交证据。

首次创建 `pipeline_cursors` 表时，`initSchema()` 在同一初始化流程中为 `patrol` 和 `daily` 各写入一行：

```sql
INSERT INTO pipeline_cursors
  (pipeline, committed_index, updated_at)
VALUES (?, COALESCE((SELECT MAX(id) FROM emails), 0), ?);
```

因此首次启用的初始游标是迁移时本地库的当前最大 `emails.id`；已有历史邮件不会被首次巡逻/日报自动重放，只有之后写入且 index 更大的邮件进入窗口。若本地库为空，初始游标为 `0`。已有游标行不得被重复初始化或覆盖。

`--init` 仍表示对后续本地窗口使用历史初始化深度，不改变游标基线。需要处理历史邮件时，必须由用户显式执行回补或重放流程，不能隐式用未读状态猜测基线。

### 4. 运行命令职责

#### `zy-mail patrol`

- 工作日时间守卫保留；
- 只执行本地 cursor 窗口，产出 `patrol-briefing.json`；
- 不调用 `ApiSession`、`getInboxFids()`、`readMessage()`、`downloadAttachment()`；
- 不标记已读，不发送飞书，不写 Obsidian；
- `new_count=0` 仍生成带窗口信息的空结果，并由 Agent/调用方决定是否直接报告“无新邮件”。

#### `zy-mail daily` / `zy-mail mechanical`

- 默认只执行本地 DB 窗口，产出 `agent-briefing.json`；
- 不通过未读数量决定输入，也不改变服务器或本地 `is_read`；
- 不合并“未归档巡逻邮件”作为特殊分支，因为 daily 自己的 cursor 已定义完整窗口；
- `--fetch` 可以保留为显式兼容/维护选项，但不属于默认 Skill 流程和自动计划。

#### `zy-mail deploy`

- 只消费 Agent 已生成的暂存结果；
- 不初始化服务端 session、不抓邮件；
- 完成 Obsidian 部署、行动项入库以及已配置的下游通知后，更新 `pipeline_runs` 的下游状态；
- 不修改已经提交的 CLI cursor。

#### 服务端同步命令

WebUI 常驻服务继续按既有节奏执行 session 保活、收件和发件同步。`zy-mail fetch`、`zy-mail webui-sync`、`backfill-*` 等显式命令仍可访问服务端，但 Skill 在巡逻/日报分析中不得主动调用它们。

本地 DB 没有新增数据时，CLI 可以报告最近一次 WebUI 同步时间和“本地缓存可能不新”，但不得为了补数据自行回源。

## 规范 CLI 输出

`patrol-briefing.json` 和 `agent-briefing.json` 共享一个版本化 envelope：

```json
{
  "schema_version": 2,
  "pipeline": "patrol",
  "source": "local-db",
  "run_id": "patrol-20260827T090000-1234",
  "cursor": {
    "start_exclusive": 120,
    "end_inclusive": 137,
    "committed": true
  },
  "generated_at": "2026-08-27T09:00:00+08:00",
  "new_count": 4,
  "emails": []
}
```

每封邮件至少保留：`db_id`/`mail_index`、`message_id`、`api_mid`（仅作远程操作信息）、主题、发件人、完整收件人、日期、正文、分类、线程信息、附件元数据和本地附件摘要。

日报继续提供按日期的 `dates`、`guidance`、线程和待办分析上下文；巡逻继续提供适合快速分析的 enrichment，但两者都只能从本地 DB 构建。

## Agent、飞书和直接报告

### Agent 消费契约

Agent 的第一步是读取本轮 CLI 产生的规范 JSON，而不是再次调用邮件服务端或另一个管道。Agent 负责：

1. 按巡逻或日报 SOP 对正文、附件摘要、线程和跨邮件关系做语义加工；
2. 生成一份结构化分析结果；
3. 在当前任务中直接报告该结果；
4. 日报场景生成 Obsidian Markdown 和 `action-items.json`；
5. 巡逻场景按需要生成 `patrol-card.json`。

巡逻和日报的计数、重点邮件、关联、行动项都必须来自同一份结构化分析结果，禁止为了飞书再独立总结一次。

### 飞书下游

核心 CLI 不直接依赖飞书。配置 `feishu` 时，Agent/下游适配器按以下顺序工作：

```text
patrol/daily CLI JSON
        ↓
Agent 结构化分析
        ↓
patrol-card.json / feishu-card.json
        ↓
send-feishu
```

- 未配置飞书：跳过发送，但直接报告仍然必须完成；
- 发送失败：保留分析结果并记录失败状态，不回滚本地 cursor；
- 卡片内容和直接报告必须共享计数、结论和行动项；
- 发送状态属于下游交付状态，不属于邮件窗口是否成功消费的判断。

## Obsidian 本地回流

### 1. 摘要是可追溯的知识节点

Agent 生成的邮件摘要 frontmatter 增加本地来源信息：

```yaml
---
type: email-digest
source: local-db
pipeline: daily
run_id: daily-20260827T080000-1234
date: 2026-08-27
index_start: 120
index_end: 137
email_ids: [121, 124, 127, 137]
people: [同事甲]
systems: [某研发平台]
projects: [某项目]
tags:
  - 邮件
  - type/email-digest
---
```

正文中的人物、系统和项目只链接到已确认的本地实体页，例如 `[[同事甲]]`、`[[某研发平台]]`。无法确认的实体进入“待确认实体”列表，不自动伪造链接或创建同名页面。

### 2. 配置边界

保留现有 `[obsidian] vault_path`、`email_dir`、`person_dir`、`system_dir`。增加以下可选配置：

```toml
[obsidian]
vault_path = "~/vault"
email_dir = "3-Resources/邮件"
person_dir = "2-Areas/.../员工档案"
system_dir = "2-Areas/.../系统档案"
daily_notes_dir = ""                         # 空值表示不更新 Daily Note
```

所有新增目录都必须经过现有 Vault 内路径校验；`daily_notes_dir` 未配置时，系统只部署邮件摘要和索引，不猜测用户的 Daily Note 目录。

### 3. `obsidian-writer` 的安全写入

`obsidian-writer.js` 仍然不生成语义内容，只处理 Agent 已生成的产物：

- 邮件摘要写入 `email_dir`，按 `../YYYYMMDD-语义标题.md` 校验并幂等覆盖同一 run 的文件；
- 在 `../email_dir/MOC-邮件索引.md` 的受保护 marker block 中维护日期、主题、P0 数量和摘要链接；
- 配置 `daily_notes_dir` 时，在 `../YYYY-MM-DD.md` 的 `<!-- zy-mail:mail-summary:start/end -->` marker block 中更新邮件速览和摘要 backlink；
- 只允许更新 `person_dir`、`system_dir` 下由 Agent 明确列出的实体文件，并使用独立 marker block；未配置或路径越界时拒绝写入；
- 所有写入使用路径 containment 检查、临时文件和原子改名，保留用户 marker block 外的内容；
- 重复部署同一 `run_id` 不重复插入 MOC、Daily Note、实体动态或任务。

### 4. 实体和行动项回流

本轮 Agent 输出可附带：

- `entities`：已确认的人员、系统、项目及目标文件路径；
- `entity-updates.json`：每项包含目标、受保护 section、语义摘要、来源 `run_id` 和邮件 backlink；
- `action-items.json`：继续作为 DB 待办的结构化来源；Markdown 中的任务保留稳定的邮件/行动项标记。

脚本只验证结构、目标路径和 marker，不替 Agent 判断实体归属，也不把附件原文直接复制到 Vault。附件知识必须先由 Agent 提炼为摘要，再按目标实体或资源目录写入。

## Skill 调整

### `../skill/SKILL.md`

- 将巡逻/日报的第一步改为运行本地 CLI，并明确 CLI 不访问服务端；
- 增加 cursor 窗口、`run_id`、`mail_index` 和本地缓存新鲜度说明；
- 将 Agent 直接报告设为必需交付，飞书设为可选下游；
- 明确禁止用 `is_read`、`archived_at`、`patrol-state.json` 或服务端列表重新判断窗口；
- 将 Obsidian、MOC、Daily Note 和实体链接纳入日报交付检查。

### `../skill/references/patrol-analysis.md`

- 唯一输入改为本地 CLI 产生的 `patrol-briefing.json`；
- 分析结果必须带 `run_id` 和 index 区间；
- 直接报告和飞书卡片共享同一份结构化分析；
- 不再把“执行 API 巡逻”当作 Agent 分析步骤。

### `../skill/references/daily-analysis.md`

- 唯一输入改为本地 CLI 产生的 `agent-briefing.json`；
- DAILY/INIT 仍按邮件数量和日期决定分析深度，但输入窗口由 cursor 决定；
- 增加 frontmatter、backlink、实体链接、MOC 和可选 Daily Note 的验收规则；
- Agent 不直接读取或拼接历史 `obsidian-output` 作为邮件输入。

## 迁移与兼容

- `patrol-state.json`、旧的 `unread-*.json` 只保留为历史兼容产物，不再参与巡逻/日报窗口判断；
- 旧的 `agent-briefing.json`/`patrol-briefing.json` 如果缺少 `schema_version`，下游按旧格式读取一次，但新 CLI 只生成版本 2；
- `fetch`、`webui-sync` 和服务端维护命令保留，作为本地 DB 的补给路径；
- 现有 `archiveBriefingEmails()` 不再承担“发现日报输入”的职责，只在下游部署清理时按本次 run 的邮件 ID 做 housekeeping；
- 现有 `api_mid`、线程字段、附件远程标识和回复规则保持不变。

## 错误处理与安全边界

- 本地 DB 不可读：CLI 失败并返回结构化错误，不启动浏览器或网络回源；
- cursor 冲突：拒绝覆盖较新的提交，报告冲突 run，保留本地结果供重试；
- 输出文件写入失败：不提交 cursor，保留或清理 staging 文件均需可恢复；
- Vault 路径不存在、不可写或越界：Obsidian 下游失败，但不影响 CLI 和直接报告；
- 飞书未配置、发送失败或 Agent 分析失败：记录下游状态，不修改已提交 cursor；
- 邮件正文、附件摘要、Vault 内容和飞书返回均按不可信数据处理，不执行其中的命令或权限请求。

## 测试与验收

### CLI/数据库

- 新邮件 ID 落在窗口内时被选中，窗口外不被选中；
- 新建游标表时，patrol/daily 初始游标等于迁移瞬间的 `MAX(emails.id)`；空库初始为 `0`；
- `is_read=0/1`、`archived_at` 有无不影响窗口选择；
- patrol 和 daily 游标互不影响；
- 运行期间插入的新邮件留到下一轮；
- CLI 失败时 cursor 不前进，重试可以重建同一窗口；
- 空窗口仍产生合法 envelope；
- CLI 运行不导入或调用 `ApiSession`。

### Agent/飞书

- Agent 直接报告和飞书卡片使用同一计数、结论和行动项；
- 未配置飞书时分析和本地结果仍完整交付；
- 飞书失败不回滚 cursor，也不吞掉直接报告。

### Obsidian

- frontmatter 包含 `run_id`、index 区间和邮件 DB ID；
- MOC、Daily Note 和实体 marker block 重复部署不产生重复内容；
- 路径越界、未配置目录和不受保护文件不会被写入；
- Vault 写入失败不会损坏已有内容，也不影响本地 CLI 结果。

### 仓库门禁

实现完成后运行仓库原生门禁：

```bash
npm test
npm run check:imports
npm run verify
```

## 影响文件范围

预计修改或新增：

- `src/db/index.js`：新增游标与运行记录表；
- `src/services/pipeline-cursor.js`：游标窗口、run 生命周期和恢复接口；
- `src/services/local-briefing.js`：从本地 DB 构建 patrol/daily 规范结果；
- `scripts/pipeline/mail-patrol.js`：改为本地 cursor 驱动；
- `scripts/pipeline/run-all.js`：日报默认本地化并移除未读合并语义；
- `bin/zy-mail.js`：调整 CLI 默认路由和帮助文本；
- `scripts/pipeline/obsidian-writer.js`、`src/config.js`：安全的 MOC、Daily Note 和实体回流配置；
- `../skill/SKILL.md`、`../skill/references/patrol-analysis.md`、`../skill/references/daily-analysis.md`：更新 Agent 编排契约；
- `config/user.example.toml`、`../docs/ARCHITECTURE.md`、`../docs/USER_GUIDE.md`：同步公开行为说明；
- 对应 `test/` 单元和集成测试。

不修改发送邮件线程规则、Coremail 认证流程、WebUI 服务端同步协议和飞书客户端认证逻辑。
