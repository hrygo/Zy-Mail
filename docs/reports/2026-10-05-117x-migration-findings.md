# 1.17.x 实库迁移差异与处理（2026-10-05）

本文记录「知识 V2 迁移是否支持真实 1.17.x 安装」的实测结论。迁移方案
（`docs/plans/2026-10-03-knowledge-v2/`）的源审计基线是 83 张表的快照；真实安装
不是那个快照，本文列出两者之间的差异、每一处的处置，以及处置后的端到端验证结果。

## 1. 实测方法

- 源：本机 1.17.14 实库（`~/.zymail/data/mail.db`，101 张表、31 条迁移），全程
  只读；迁移链跑在 `VACUUM INTO` 出来的一致性快照与 `/tmp` 工作目录上。
- 链：`plan → backup → export → transform → import → index → verify → rehearse`，与
  Runbook 的 Phase A–E 一致，未执行 `activate`。
- 实库本身没有被切换，`~/.zymail` 未被写入。

## 2. 差异与处理

| # | 实库现象（1.17.14） | 方案基线 | 处理 |
|---:|---|---|---|
| 1 | 重建过邮件搜索索引：`emails_fts` + 5 张影子表 | 基线无 FTS 表 | 归入「邮件派生索引」，导出与转换都跳过；新库由 `zy-mail search-index rebuild` 按需重建 |
| 2 | 老版本遗留 `knowledge_fts*`、`evidence_fts*` 共 12 张 | 基线无这些表 | 归入「废弃派生索引」，退役、不导入、目标库不保留 |
| 3 | 首次通讯录同步生成 `oab_contacts`（19,664 行） | 基线无该表 | 归入「运行时辅助表」，随迁移带入；新装库在同步前没有该表也是合法状态 |
| 4 | 20 条知识引用停在引用层：`source_version_id` 为 NULL、`source_state='reference_resolved'` | 原转换把「没有版本」一律阻断 | 为每条引用生成确定性的 `reference_verified`/`unverifiable`/`missing` 来源版本：旧指纹能按 1.17.x 配方重算并相等才标 `reference_verified` |
| 5 | `api_idempotency.operation` 有 `mail_draft_create`/`mail_draft_append` 共 57 行 | 操作族前缀表未列 `mail_draft` | 增加 `mail_draft` → `draft_write` 映射（枚举映射，仍不猜未知值） |
| 6 | 核心表按导出清单的字母序装载时，`mail_approval_requests` 早于 `mail_drafts` | 导入未定义核心表顺序 | 为核心表定义触发器依赖顺序：`mail_draft_revisions → mail_drafts → mail_approval_requests → mail_delivery_attempts → mail_recall_approval_requests` |

未知表仍然 fail-closed：4 号以外的额外表、无法解释的 `source_version_id` 悬挂引用、
无法解析的附件稳定引用都继续报阻断项，不静默跳过。

## 3. 处置后的端到端结果（同一份实库快照）

| 阶段 | 结果 |
|---|---|
| plan | ok：101 张表、31 条迁移、0 阻断项；派生索引 18 张、辅助表 1 张、邮件索引 6 张分列 |
| backup | ok：1 张库 + 2,089 个对象文件，`integrity_check`/`foreign_key_check` 通过 |
| export | ok：83 张表、42,122 行（派生索引不入包；原始文件仍由 backup 保留） |
| transform | ok：7 张目标表、42,122 条对账行，0 阻断项 |
| import | ok：9 个条目、11 个修订、51 张普通表 |
| index | ok：9 个条目（9 active）、4,284 条词项，`verified=true` |
| verify | ok：13 项检查通过（含引用边、来源解析、行摘要） |
| rehearse | ok：10 个旅程通过，外部写入 0 |

来源落库分布：14 个一次性来源版本 + 14 个合成引用版本（13 个
`reference_verified`、1 个 `unverifiable`，即 1 条旧指纹与当前邮件不一致）；20 条
引用全部解析到具体 `source_version_id`。

## 4. 回归测试

`test/knowledge-v2/T32.test.js` 固定以上行为：分类派生索引与辅助表、辅助表随迁移
保留、派生索引不入包、未知表仍阻断、引用层引用被物化为可解释版本、核心表按触发器
依赖顺序装载。整仓 `npm run verify` 与知识套件（517 项，含第 7 节新增用例）作为发布门禁。

## 5. 尚未做的部分

- 首次以「只读启动」执行 Runbook 的切换验收时暴露一个真实缺陷：写入被 marker 关闭后
  `getDb()` 开成只读，但 WebUI 启动路径仍要写库（任务管理器启动时的租约回收与历史裁剪、
  定时同步心跳），服务起不来，`install.sh` 的 service 阶段因此失败并回滚。
  处置见第 6 节。

## 6. 实库切换（2026-10-05 补充）

停止 WebUI 服务并确认无进程持有 `mail.db` 后，对真实 `~/.zymail/data/mail.db`
（101 张表、31 条迁移、2,089 个对象文件、42,122 行导出）执行 Runbook Phase A–F：

| 阶段 | 结果 |
|---|---|
| plan | ok：101 张表、31 条迁移、0 阻断 |
| backup | ok：101 张表、2,089 个对象文件，`integrity_check`/`foreign_key_check` 通过 |
| export / transform | ok：83 张表、42,122 行；7 张目标表、42,122 条对账行、0 阻断 |
| import / index | ok：51 张基表、9 个条目、11 个修订；4,284 条词项，9 active，`verified=true` |
| verify / rehearse | ok：13 项检查；10 个旅程，外部写入 0 |
| activate / accept / enable-writes | ok：51 张基表落到活动路径，14 个对象资源核对通过，`user_version=2` |

切换后以 1.18.1 复核：`zy-mail doctor --online --json` 的 CLI 版本为 v1.18.1、Coremail
会话在线；`query stats` 读到 1,513 封邮件（1,272 入站 / 241 出站）与 1,754 个附件；
`knowledge search` 返回 9 条当前条目（含标题、结论、敏感级别与来源数）；`search-index status --verify`
为 ready / integrity ok，`emails_fts` 重建后与 `emails` 同为 1,513 行。知识来源落库 28 条
（14 个一次性来源版本 + 14 个合成引用版本），其中 27 条 `reference_verified`、1 条
`unverifiable`（旧指纹与当前邮件不一致），与快照预演一致。

### 只读启动缺陷与处置

激活后按 Runbook 先只读启动，服务在 `createJobManager` 的启动期维护处退出：
`attempt to write a readonly database`。修复落在两处，语义都是「写入门禁关闭时不伪装成功」：

- `src/webui/routes/jobs.js`：写入被关闭时跳过启动期的租约回收与历史裁剪，构造不再抛错；
  该窗口内发起同步任务以 `DB_WRITES_BLOCKED`（HTTP 503）拒绝，而不是把 SQLite 的只读错误
  当成未知 500 抛出。
- `src/webui/services/sync-scheduler.js`：写入被关闭时保持停机并打印一条明确提示，
  避免每轮刷新远程会话却无法落库、每分钟刷一条失败日志；`enable-writes` 后随服务重启恢复。

回归见 `test/webui-jobs.test.js`（子进程走真实 marker 路径，断言只读库能构造任务管理器、
启动期不改写任务行、任务请求被具名拒绝）与 `test/webui-background-sync.test.js`
（写入关闭时调度器不排定时器、不发任务、不写 `webui_sync_state`）。

### 仍未做与已知边界

- 迁移当天的真实耗时、磁盘峰值以实际切换记录为准；本次耗时均在秒级，磁盘充裕。
- `activate` 报告的 `objects.copied=0` 是因为 14 个对象资源在受管对象根中已按内容寻址存在，
  哈希核对通过；不是跳过复制。
- 记录一个与本次迁移无关的既有观察：`knowledge` 子命令在**不加** `--agent-json` 时，
  错误路径只打印 `{}`（`fail()` 走 `result.data ?? result`，而错误信封的 `data` 为空对象），
  加 `--agent-json` 时信封完整。本次未改，留作后续。

## 7. 知识读取契约缺陷与处置（2026-10-05 补充）

切换完成后，WebUI 的「知识」列表能显示全部 9 条，但点开任一条详情报「无法读取知识 /
无法加载数据」。列表读摘要、详情读文档，两条路径的差别暴露了两个只影响**读取**的缺陷：
切换后的数据本身完整，是读者把库里的形状原样交了出去。

### 7.1 根因 A：迁移记账超出了 `state.origin` 的封闭集合

`schemas/knowledge-v2/state.schema.json` 的 `origin` 是 `additionalProperties: false`
的封闭对象（只允许 `migration_id`、`source_row_hash`、`archive_manifest_hash`、
`legacy_artifact_source_version_id`、`original_entry_status`、`empty_legacy_entry`）。
迁移按其映射表把 `legacy_entry_id`、`source_ordinals`、`degraded_blocks`、
`legacy_paragraph_count`、`legacy_body_bytes` 等记账一并写进 `origin`——计划明确要求
「原无正文事实留在 origin」——而 `read.js` 的 `stateOf()` 把它原样透传，于是 CLI/MCP
的 `assertKnowledgeOutput` 在输出校验处失败，整体报 `COMMAND_FAILED`。

### 7.2 根因 B：历史内容没有经过新写入限额，超限形状读者答不出

迁移**故意不**对历史内容施加新写入限额（计划明文）。而读取契约把它返回的形状限制在
`document.schema.json` / `citation-stored.schema.json` / `read-result.schema.json`：
blocks ≤ 200、block `text` ≤ 32768、block `citation_ids` ≤ 100、citations ≤ 100、
`excerpt` ≤ 4096、selector 的 `prefix`/`suffix` ≤ 256、`warnings` ≤ 20 条。
真实 1.17.x 条目完全可以超过：正文与段落都按块写入，一个引用了很多来源的段落会带着
上百个 `citation_ids`，长引用摘录也会超过 4096。旧 `readDocument` 只在字符预算超限时
打 `truncated` 标记却仍返回完整 document，于是「列表可显示、详情读不出」对任何超过
上限的条目都会复现。本机实库恰好全部在限内（最大 7 块 / 3 条引用 / 块正文 652 字 /
摘录 136 字），因此只在其他 1.17.x 用户的库上暴露。

### 7.3 处置：存储保留记账，读取按契约投影；迁移验收逐条试读

两处修改，覆盖两类用户：

- **已迁移用户**（库已是 V2、可能已经激活）：修在读取路径
  （`src/knowledge/read.js`），升级代码即恢复，不动其数据。
  `projectOrigin()` 只回显契约命名的 `origin` 字段，其余记账转为可读警告；
  `legacyFidelityWarnings()` 把 `degraded_blocks`、`legacy_excerpt_truncations` 报出来，
  不静默消失。`readDocument()` 每次最多返回 200 块，按 `cursor.position.blocks` 分页，
  块正文/引用列表/引用总数/摘录/selector 按 7.2 的上限裁剪，每一处省略或裁剪都写进
  `warnings`；只有确实还有后续块才签发 `next_cursor`，且该游标能被下一次读取消费
  （续读从上一页停止的块继续）。库里的修订仍保存完整内容。
- **未迁移用户**（仍是 1.17.x、尚未执行迁移）：`src/migration-v2/verify.js` 新增
  `read_contract` 检查，用**发行版自己的读取服务**逐条打开每个本地作用域条目并
  `assertKnowledgeOutput("knowledge_read", …)`；任何条目读不出契约即写
  `blocking_errors`（`reason: "read_contract_violated"`）并点名条目，迁移在激活前
  失败关闭，不会激活一个点不开的库。

根因 A 的修复（`edb559e`）先落地并实测：真实库 9/9 条 `document` 读取通过，对 DB 副本
执行 revise 后新修订仍可读。根因 B 与迁移验收同批提交。

### 7.4 回归

- `test/knowledge-v2/T11.test.js`：原「截断即给游标」用例改为 400 块的真实分页
  （断言首页 200 块、警告说明扣下多少块、续读从 `bk_201` 开始、末页不再签发游标），
  并新增「单块超长、无下一页」用例（断言 `next_cursor` 为 null 但警告说明裁剪与超预算）。
  该用例暴露并修掉一个实现缺陷：分页位置此前读的是 `cursor.position`，而 `cursors.parse`
  把载荷放在 `p`，游标因此从不生效。
- `test/knowledge-v2/T32.test.js`：新增「迁移条目按读取契约应答而不是回显存储 origin」、
  「260 块 / 150 引用 / 40000 字块 / 5000 字摘录能被答成契约形状（200/100 + 警告）」、
  「发行版读不出的暂存库被拒绝」三个用例，并在既有 verify 用例中断言 `read_contract`
  检查存在且覆盖迁移条目。
- 知识套件 `node --test --test-concurrency=1 test/knowledge-v2/T*.test.js`：**517 项全部通过**。

### 7.5 本机复核（已迁移用户的等价场景）

本机库就是「已迁移」形态（`user_version=2`、51 张基表、phase `writes_enabled`），因此它的
复核结果可以代表已迁移用户升级后的状态。全量门禁通过（`npm run verify`，15/15，538s，
`dist/release-manifest.json` 的 `source_revision` = `45066c1`）后重新安装并重启服务：

| 复核项 | 命令 / 路径 | 结果 |
|---|---|---|
| 迁移验收新增检查 | `readContractCheck`（发行版代码，真实库只读） | ok：`entries=9`、`checked=9`、`other_scopes=0`、`failed_entries=0` |
| 详情读取（CLI，与 WebUI 同一 read service） | `zy-mail knowledge read --input … --agent-json` | 退出码 0，9/9 条 `view=document`，`returned_chars=11120` |
| WebUI 服务 | `launchctl kickstart -k gui/501/com.zymail.webui` → `/api/health` | `status=ok`，`dataVersion=379`，同步调度器正常 |
| 只读复核 | `zy-mail doctor --online --json` | `core_ready`/`profile_ready`/`policy_ready`/`send_ready` 均 ready，Coremail 会话在线；`overall=needs_action` 仅因既有的 `HANDOFF_AUTOMATION_TO_AGENT` 待办 |

边界如实说明：WebUI 详情页走 `POST /api/knowledge/read`，该路由需要本机 LocalSession，
本次用同一服务的 CLI 入口与直接调用验证，未在浏览器里逐条点击；路由代码只把服务结果转发，
没有第二处投影。
