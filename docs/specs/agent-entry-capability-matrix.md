---
title: Agent 入口能力矩阵
date: 2026-10-01
status: superseded
---

# Agent 入口能力矩阵

> 历史记录：入口以当前[架构](../ARCHITECTURE.md)与 [Skill](../../skill/SKILL.md) 为准；本文中的 MCP profile 和生成式 Skill 路径已不再适用。

状态：实施基线，2026-10-01 建立；2026-10-01 按第 18 项实测结果与三项范围决定更新。

目标：CLI 是默认 Agent profile，MCP 是可选生产 profile。表中 `Agent 目标` 为 Yes 的能力，原则上必须由所选 profile 原生完成；MCP 不得通过隐式 shell 或 CLI fallback 掩盖缺口。标为 `人类边界` 的能力可以只由 CLI/WebUI 完成，但必须在安装、Skill 和交付文档中明确，不计入 MCP 业务完整性。`待实现` 与 `待产品声明` 两类是本轮三项决定产生的中间态，收口条件见下方「本轮锁定的三项范围决定」与「实施顺序约束」。

证据来源：

- CLI：`src/cli/command-catalog.js`、`bin/zy-mail.js`、相关 pipeline/service。
- MCP：`src/mcp/tools.js`、`src/mcp/runtime.js`。
- Skill：`skill/SKILL.md` 与 `skill/references/`。
- 实施前现场：`2026-10-01-agent-entry-evidence-freeze.md`（本机留存于 `docs/plans/`，不入库）。

状态定义：

- `覆盖`：当前入口有可调用的完整业务路径，仍需回归与端到端验收。
- `部分`：存在能力，但语义、生命周期、输入范围或结果证据不完整。
- `缺失`：当前声明入口没有对应实现。
- `人类边界`：不作为 MCP Agent 工具交付，但必须保留可维护路径。
- `待实现`：范围已定、尚未编码。
- `待产品声明`：范围已定为 CLI 入口流程，缺的是 Skill 与交付文档中的显式声明。

## 本轮锁定的三项范围决定

这三项决定收窄矩阵的字面读法，因此集中记录在此，避免日后被当作"缺工具"重新发现。三项都已获用户批准。

**决定一：C24 撤回走批准链，不做裸工具。** `scripts/pipeline/recall-mail.js` 会开启 `ApiSession` 调用 `recallMessage` 修改邮件服务器状态，其安全流程恰好是"预览 → `--approval-token`"，即第 16 项审计认定为较弱的那个批准边界——靠 Skill 指令约束，而非靠工具不存在。把它做成普通 MCP 工具，等于把约定式边界搬进"靠工具缺席强制批准"的那个入口，抹掉该入口唯一的结构性优势。目标形态：与 `zymail_send_draft` 同链，经 `grants.previewForApprovalRequest` 与 WebUI 批准，批准请求绑定被撤回邮件的标识与预览内容。代价是对投递面的真实改动，需独立提交与独立复核。

**决定二：六项脚本驱动能力维持"CLI 入口流程"定位。** `daily`、`patrol`、`digest`、`templates`、`pipeline verify`、`contacts bind/unlink` 在操作注册表中没有条目，由 `bin/zy-mail.js` 按名分发。为它们设计 MCP 契约等于新造一份不存在的契约，而且它们并不同类：`daily` 与 `patrol` 是会远程取数并部署的多阶段工作流，不是原子操作，MCP profile 本身也已写明它们归 CLI 入口。受影响的行：C09、C25、C26、C27、C29、C32。

> **决定二的落地障碍已解除（`ec17247`）。** 此前 `scripts/build-skill-profiles.js` 只在渲染 `skill-mcp/` 时做围栏过滤，`skill/` 同时是生成源与 CLI 发布产物，因此 CLI 代理会逐字读到 `profile:mcp` 区域，在那里写"本入口不提供"对 CLI 是假话。现已把源移到 `skill-src/`，`skill/`（CLI）与 `skill-mcp/`（MCP）都是经过围栏过滤的生成产物，两者的可达性按各自 profile 计算。两处发送参考互斥已是实测不变量：CLI 产物含 `send-and-reply.md`、不含 `mcp-send-loop.md`，MCP 产物反之。

> **规模与去向（2026-10-01 实测）。** 补测曾记录 `skill-mcp/` 下 12 个文件、56 处 `zy-mail <命令>` 调用，而该 profile 自己的 `compatibility` 声明"不 shell out"。其中 `send-and-reply.md` 一份就 15 处。生成改造后：整份 `send-and-reply.md` 因 CLI 侧五处无条件链接被围栏化，已从 MCP 产物剔除；`install-and-recovery.md`、`maintenance.md`、`legacy-send.md` 仍双向可达——它们属人类维护边界，点名 CLI 是正确的，不是缺陷。

**决定三：MCP 默认不声明 `outputSchema`。** `contracts/command-result-v1.schema.json` 实测 `description` 字段数量为 0，2,283 B 全部是结构本身，因此"压缩信封但保留契约"这条路径不存在，可选只有声明与不声明。选择不声明，已实现为 `--declare-output-schema` 开关、默认关闭。实测（补入 C15 草稿读取后重测）：`full` 的 `tools/list` 78,422 → **36,884 B（−53.0%）**，`read-only` 41,372 → 17,894 B，MCP 必读地板 95,324 B → 53,786 B，对 CLI 地板 20,394 B 的倍数由 4.67× 降到 **2.64×**。本服务自身的校验不受影响——`assertToolOutput` 在 `src/mcp/results.js` 无条件执行，与是否声明无关，失去的只是客户端自校验。补充约束：`$ref` 指向外部 `$id` 在 MCP 宿主不解析，"发布一次、多处引用"字面做不到，只能整体去掉。声明路径完整保留，由第 22 项的真实宿主数字定案是否翻回。

## 矩阵

| ID | 独立能力 | Agent 目标 | CLI 当前 | MCP 当前 | 目标状态 | 完成判据 / 当前缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | 能力发现与输入契约 | Yes | `help`、`schema`、Agent JSON | `zymail_capabilities` | 覆盖 | 两种 profile 均能发现当前能力、必填参数、只读/写入和副作用；不得靠探测另一入口补全 |
| C02 | 邮箱统计 | Yes | `query stats` | `zymail_mail_report{stats}` | 覆盖 | 已同源：查询在 `src/services/mail-report.js`，不再是 CLI 脚本里的裸 SQL；21 组参数与 CLI 逐字节一致 |
| C03 | 邮件搜索与筛选 | Yes | `query search` | `zymail_search_mail` | 覆盖 | 同一查询服务、排序、游标、截断和截断提示；不得因入口产生不同候选集 |
| C04 | 单封邮件读取 | Yes | `query show`、`mail context` | `zymail_get_mail` | 覆盖 | 字段投影、正文上限、附件摘要与线程锚点一致 |
| C05 | 线程读取 | Yes | `query thread`、`mail context --thread` | `zymail_get_thread` | 覆盖 | 线程排序、每封正文上限、原邮件锚点一致 |
| C06 | 行动项、发件人、关联发现 | Yes | `query actions/senders/related` | `zymail_mail_report{actions,senders,related}` | 覆盖 | 四能力合一工具，线上 4,233 B；拆成四个工具约需 10,000 B 固定开销 |
| C07 | 显式上下文包 | Yes | `context pack`、`mail context` | `zymail_context_pack` | 覆盖 | **原生工具，不接受工具组合。** 定案依据 `probe-context-pack-decision.mjs` 13/13：(1) 预算是**跨来源的两个独立池**——`max_chars_total` 由线程内每封邮件共享扣减，`max_knowledge_chars` 是另一个递减池，组合后总读取量可达二者之和，正是矩阵禁止的"隐性额外读取"；(2) 截断**只声明一次**且按部分给出原因，单次调用可观测到"邮件池耗尽而知识池未受影响"，两次组合调用各自只知道自己的预算，无法就整体作出陈述；(3) `situation` 在 MCP 侧原本**完全不可读**，组合不是较小的 pack，是静默缺一部分的另一个 pack。实现复用 CLI 同一 `createContextPackService`，runtime 只新增 `situations` 一个依赖；探针 `probe-context-pack-tool.mjs` 9/9 在 `read-only` 宿主上实测：单次调用同时返回 mail+knowledge+situation，`truncation.mail=true` 而 `truncation.knowledge=false`，只读本地，空选择被拒。**载荷代价须记账**：工具条目 2,133 B（与 `zymail_draft_read` 2,016 B、`zymail_mail_report` 2,427 B 同量级），MCP `read-only` 地板 17,894 → 20,028 B、`full` 36,884 → 39,018 B（各 +2,134 B）。这是本轮唯一一处 MCP 侧净增，抵充依据是省下的调用轮次，须由 §7 配对矩阵实测确认 |
| C08 | 联系人候选解析 | Yes | `query contacts` | `zymail_resolve_contacts` | 覆盖 | 已共用 `resolveContactQuery`：全量判歧义、绑定消费、输出裁剪同一处；显式邮箱两入口均可达 |
| C09 | 联系人绑定读取与维护 | Yes | `contacts bindings/bind/unbind` | 无（决定二：CLI 入口流程） | 已声明 | 注册表无条目，由脚本按名分发。已在 `skill-src/SKILL.md` 的 `profile:mcp` 区域与 `docs/MCP.md` §4.3 显式声明为 CLI 入口流程，并写明"不得为省一轮而临时拼 shell"。绑定消费仍由共享解析层完成（C08） |
| C10 | 角色/槽位收件人解析 | Yes | `knowledge find/show` + 历史外发交叉确认 | `zymail_find_knowledge` + `zymail_knowledge{show}` + `zymail_search_mail{direction:"outbound"}` | 覆盖 | 工具侧三段阶梯实测可达（`probe-slot-resolution.mjs` 12/12），`show` 带回成员地址、判定 observation 与来源 `api_mid`。指令侧随 `ec17247` 一并落地：MCP 产物的阶梯改为 `zymail_find_knowledge` → `zymail_knowledge_show`，CLI 侧保留 `knowledge find` → `knowledge show`；写错命令名的那份 `send-and-reply.md` 已从 MCP 产物剔除。打分器另修（`9f255e8`）：`query`/`body_markdown` 两个已发布选择器此前被接受后丢弃，按名字检索返回成功但空的结果，在阶梯第 1 级会被读成"本机无此记录"。推断只进预览，不产生批准或发送 |
| C11 | 知识读取 | Yes | `knowledge list/find/show/revision` | `zymail_knowledge{list,show,revision}`、`zymail_find_knowledge` | 覆盖 | 列表分页形状已提为共享服务 `src/services/knowledge-entries.js`；读工具在 `read-only` profile 中可用 |
| C12 | 知识写入与修订 | Yes | `knowledge create/revise` | `zymail_knowledge_edit{create,revise}` | 覆盖 | 复用同一 schema、修订链与审计；写工具只在 `full` profile 注册；过期修订返回 `REVISION_CONFLICT` |
| C13 | 邮件附件读取 | Yes | `get_attachment` 语义、`query show/thread`、`extract` | `zymail_get_attachment` | 覆盖 | 二进制、metadata、提取路径和失败状态一致；不把本地路径交给远端 |
| C14 | 附件注册与本地导入 | Yes | `attachment register/import` | `zymail_import_attachment`、`zymail_prepare_draft` | 覆盖 | `prepare` 以 `derivedRequestId(parent, "attachment", path)` 为每个附件派生导入请求 id，重跑因此命中同一导入而非新建；草稿侧由真实 `mail-draft-service` 按 `request_id` 去重。探针 `probe-attachment-idempotency.mjs` 15/15 实测：干净重放返回同一 `rs_` 与同一 `dr_`、不写第二行；第二个附件缺失时第一个已落库且无草稿，重试复用该资源并 `replayed: true`；同字节异名报 `ATTACHMENT_NAME_CONFLICT` 并带既有 `resource_id`，不覆盖首个导入的名字。目录不被展开（调用方指一个文件就导一个） |
| C15 | 草稿创建、修订与审计 | Yes | `draft create/revise/list/show/revision/events` | `zymail_draft_read{list,revision,events}` + `zymail_get_draft`（show）+ `create/revise/preview/cancel/prepare` | 覆盖 | 五条读命令全部有原生工具；契约在 `src/cli/command-schemas.js` 发布，CLI 与 MCP 共用 `src/services/draft-reads.js` 的回执码与分页形状，`after_draft`/`after_event` 两个游标按前缀分开声明；所有入口复用同一草稿状态与幂等键 |
| C16 | 确定性草稿准备 | Yes | `draft prepare` | `zymail_prepare_draft` | 覆盖 | 共享 `src/services/draft-preparation.js`：子请求 id 由父 id 派生，中断后重复同一调用即恢复；收件人歧义在落库前停止，不批准、不发送 |
| C17 | 新邮件 | Yes | `draft create/send` | `create_draft/preview_draft/send_draft` | 覆盖 | 两种入口共享模式、收件人、线程和投递不变量 |
| C18 | 线程回复 | Yes | `draft mode=reply`、`send --reply-to` | draft/send 工具的 reply 模式 | 覆盖 | **两个入口曾对同一事实各说各话，已修**（`ea32cb6`）。批准预览此前在两处各建一份：人看的 `describeCurrentBinding` 会声明 `reply_target_resolved`，而两个 **agent** 侧入口（MCP `zymail_preview_draft` 与 CLI 预览）走的 `bindPreview` 不会。方向恰好相反——mid 是 agent 自己填的，只有它还来得及据「该 mid 本机无法证实」先去问用户；审批页知道这件事时已是批准那一刻，来不及改变任何事，而 agent 始终不知道。现由 `buildPreview` 一处产出，三个面（WebUI / MCP / CLI）逐键一致。目标变化重新要求预览亦已实测：改 `reply_to` 产生新修订后，旧目标的批准**连授予都不行**（`APPROVAL_CONTENT_MISMATCH`），不只是不可消费——不存在「人以为批准的是 A、实际发的是 B」的窗口。主题继承在 mid 解析不出时本就拒绝（`REPLY_SUBJECT_REQUIRED`）。探针 `probe-reply-target-agreement.mjs` 22/22；**修复前回退同一探针为 5/11**，故该探针非装饰。D3 若改为「一律拒绝解析不到的 api_mid」，需在 `draft create` 侧另加校验 |
| C19 | 线程转发 | Yes | `draft mode=threaded-forward`、`send --mode` | draft/send 工具的 forward 模式 | 覆盖 | 与回复走同一条检查，非另写一套：`replyTargetStanding` 读的是修订上的 `reply_to_api_mid`，`threaded-forward` 同样携带该字段，故转发与回复受同一约束（探针含 `mode=threaded-forward` 用例）。**转发主题不构成隐式线程目标**：显式传入的 `Fwd:`/`转发：` 主题只是显示文本，线程目标仍只来自 `reply_to_api_mid`；该 mid 本机无法证实时三个面同样声明 `reply_target_resolved: false`。其余同 C18 |
| C20 | CLI 预览与下一回合确认 | Yes | `draft preview` 后结束回合，下一回合 `draft send` | 不适用 | 覆盖 | 凭据不等于确认；保留一次性 handle、内容绑定、过期和修改失效 |
| C21 | MCP WebUI 批准 | Yes | 不适用 | `approval_request_id` + WebUI 受保护入口 | 部分 | 批准写入必须有可信人类入口证据；locator/token 不能被描述为确认本身。**已修一处真实断链**（`6ebe6a7`，本轮发现而非引入）：`zymail_preview_draft` 对 `request_id` 公布 `^req_[A-Za-z0-9_-]{8,128}`、grants 服务也按此校验，但 WebUI 路由却用 `isPublicId`（`^req_[a-z2-7]{26}$`）校验路径参数。Agent 若照自己的 schema 给出 UUID 形态 id（`ids.js` 注释正是为此把宽形态写进去的），产生的批准请求**人类打不开**，因而无人能批准，而工具的 `next_action` 仍在让 Agent 去请用户批准一件用户够不到的事。该路由唯一测试用 `newPublicId("req")` 造 id，同时满足两种形态，故从未暴露。仍为 `部分` 的理由未变：可信人类入口的**证据**（真人完成一次端到端批准）尚未取得 |
| C22 | 发送、身份与附件核验 | Yes | `draft send` | `zymail_send_draft` | 覆盖 | claim 后共用投递；零重复发送，accepted/verified/unknown 状态一致 |
| C23 | 投递查询与恢复 | Yes | `query delivery`、draft 状态 | `zymail_get_delivery`、`zymail_reconcile_delivery` | 覆盖 | unknown 阶段禁止盲重发；reconcile 可重复且不重复投递 |
| C24 | 撤回已发送邮件 | Yes | `recall` | `zymail_preview_recall` + `zymail_recall_sent` | 已建成 | **代码与探针完成，待真人点击后才可转 `覆盖`。** 决定一要求走批准链而非裸工具，实现照此：新建 `mail_recall_approval_requests` 而非放宽 `mail_approval_requests`——后者的 `draft_id`/`revision_id` 为 `NOT NULL` 且发送侧 DB 触发器靠这两列加 content_hash 匹配，放宽会把"这行有没有草稿"分支塞进发送热路径的每一次读取。批准行绑定 `email_id` + 它当前解析出的 Coremail `mid`，外加**人眼所见预览的完整哈希**（主题/收件人/时间全在内），因此 resync 改写任一字段都会变成可检出的不匹配而非静默替换。两个触发器承担底线：拒绝任何非本机已发送邮件或 mid 不符的行；拒绝未经批准或缺时间戳的消费。两个入口共用 `src/services/mail-recall.js` 的目标解析与远端调用，CLI 原有的重复实现已删除。**未确认不等于失败**：`RecallUnverifiedError` 单列，因为服务器没应答意味着撤回可能已生效，报成失败正是诱发重复撤回的原因。探针 `probe-recall-approval.mjs` 75/75、`probe-recall-approval-routes.mjs` 31/31、`probe-recall-tool.mjs` 17/17（真实 MCP 宿主）。**载荷代价**：MCP `full` 39,018 → **41,591 B（+2,573 B）**，`zymail_preview_recall` 1,179 + `zymail_recall_sent` 1,392 = 2,571，另 2 B 为 JSON 数组分隔，`read-only` 20,028 B 不变（撤回仅注册于 `full`）。这是本轮第二处 MCP 侧净增，与 C07 不同——它买的是原本不存在的能力，而非省下的轮次；抵充依据是 Agent 不必再离开 MCP 入口去 shell out。**转 `覆盖` 的剩余条件**：真人完成一次 WebUI 批准并让撤回真正落地 |
| C25 | 晨间日报 | Yes | `daily`、`run-daily`、`pipeline verify` | 无（决定二：CLI 入口流程） | 已声明 | 多阶段工作流，注册表无条目。已在 MCP profile 与 `docs/MCP.md` §4.3 显式声明为 CLI 入口流程 |
| C26 | 工作时段巡逻 | Yes | `patrol`、`patrol-card` | 无（决定二：CLI 入口流程） | 已声明 | 同 C25；飞书发送等外部动作明确为人类边界 |
| C27 | 周/月摘要 | Yes | `digest` | 无（决定二：CLI 入口流程） | 已声明 | 脚本按名分发，注册表无条目；已显式声明，避免让模型临时拼装查询替代 |
| C28 | 项目、主题与工作事项 | Yes | `topic`、`situation` 全套 | `zymail_topic{list,show,timeline}`、`zymail_topic_edit{create,revise,link,unlink}` | 覆盖 | 请求规则已提为 `src/services/topic-requests.js`；读写分工具，写只在 `full` profile |
| C29 | 邮件模板发现与校验 | Yes | `template list/show/validate/init` | 无（决定二：CLI 入口流程） | 已声明 | 注册表无条目；模板初始化涉及写入边界，已一并归 CLI 入口流程并显式声明 |
| C30 | 同步、回填、索引与数据维护 | No（人类边界） | `fetch`、`sync-*`、`backfill-*`、`search-index`、`migrate` | 无 | 人类边界 | 文档明确由 CLI/WebUI 维护；不得因 MCP 缺失而让模型临时执行任意 shell |
| C31 | 安装、登录、配置、策略、后台服务 | No（人类边界） | `onboard`、`login`、`configure`、`policy`、`webui`、`setup` | 无 | 人类边界 | profile 安装器负责入口选择；凭据、策略和运行态变更不暴露为普通 Agent 工具 |
| C32 | 流水线产物核验 | Yes | `pipeline phase/timeline/verify` | 无（决定二：CLI 入口流程） | 已声明 | C25/C26 归 CLI 入口流程后，其完成判定也留在同一入口，不单独为 MCP 补契约；已显式声明 |

## 覆盖汇总

第 18 项补齐 16 个能力后，MCP 面为 **26 个工具 / 41,591 B（`full`）、14 个工具 / 20,028 B（`read-only`）**，按当前源码实测（默认不声明 `outputSchema`）。逐次增量均为实测而非估算：C15 草稿读取 → 23 / 36,884；C07 原生 context pack → 24 / 39,018（`read-only` 13 → 14 / 20,028）；C24 撤回批准链 → 26 / 41,591（`read-only` 不变，撤回仅注册于 `full`）。两处净增都记在各自能力行里，并由 §7 配对矩阵以端到端数字兑付。

当前状态分布：

- `覆盖`（16 项 Agent 目标能力）：C01–C06、C08、C11–C13、C15、C16、C17、C22、C23、C28。
- `部分`：C07（无专用 context pack）、C14（重复导入与部分失败恢复）、C18/C19（`api_mid` 与主题变化需重验）、C21（批准来源证据）。
- `待实现`：C24（决定一，批准链）。
- `待产品声明`（决定二，CLI 入口流程）：无——C09、C25、C26、C27、C29、C32 六行的显式声明已随 `ec17247` 之后的提交落在 `profile:mcp` 区域与 `docs/MCP.md` §4.3，六行均转 `已声明`。
- `人类边界`：C30、C31。

其余能力不能因“CLI 能做”而计为 MCP 已交付。

CLI 是默认 profile，因此上述 CLI 路径是首个完整交付基线。MCP profile 的发布条件是：

1. 每个 `Agent 目标=Yes` 的能力在 MCP 中为 `覆盖`，或明确标记为不提供且产品声明同步调整。
2. 不允许 MCP 执行时隐式回退 CLI/shell。
3. 联系人、附件、草稿、批准、投递和恢复与 CLI 共用领域服务。
4. 人类维护边界在安装和 Skill 中显式说明，不通过删除能力制造“完整”。

## 实施顺序约束

- U3 联系人共享解析先于 C08–C10 的 MCP 完成判定。
- U4 附件与 C16 草稿准备先于 C14–C19 的 MCP 完成判定。
- U6 批准边界先于 C20–C23 的生产发布。
- U7 按本矩阵补齐 MCP；每次只交付一个完整能力或生命周期单元。
- U8 的端到端验收集合必须包含所有 `Agent 目标=Yes` 行，不能只抽取已有工具。**该要求已由闸门强制**：`scripts/measure-agent-efficiency.js` 的 `requiredCapabilityIds` 直接解析本矩阵得出分母（实测 30 项 = C01–C29 + C32；C30/C31 为人类边界，不入分母），`rollUpConditions` 输出 `capability_denominator` 与 `capability_denominator_ok`。**当前 6 个目标只覆盖 8 项，缺 22 项**（`C01 C05 C07 C09 C10 C11 C12 C13 C17 C18 C19 C20 C21 C22 C23 C24 C25 C26 C27 C28 C29 C32`），故今日跑满配对轮也不能声明 §7 通过。探针 `probe-capability-denominator.mjs` 9/9。
- 决定二涉及的六行（C09、C25、C26、C27、C29、C32）的"CLI 入口流程"产品声明**已完成**（见 `已声明` 行与 `docs/MCP.md` §4.3）。它们进入 U8 验收集合时应以已声明边界的形态进入，而不是以"缺工具"形态；验收需核对声明在 CLI/MCP 两个产物中各自为真。
- 决定三的 `outputSchema` 开关必须在 U8 之前定型：默认不声明，声明路径保留，由第 22 项真实宿主数字决定是否翻回。

### 真实宿主量具的同一分母（`scripts/run-agent-trace-eval.js`，勿与上一条混淆）

上一条的分母由**合成量具** `measure-agent-efficiency.js` 从本矩阵解析，统计的是 6 个脚本目标。
真实宿主的用例量具是另一套，分母相同（同样 30 项 = C01–C29 + C32）但口径不同：它有 20 个
行为用例，用 `CASE_CAPABILITY_IDS` 把每个用例映射到它**覆盖**或**只触及**的 C-id。两套分母
必须分开看，混用会把"合成目标缺 22 项"读成"真实用例也缺 22 项"。

第一次真实筛查（`screen-hot-1`，2026-10-02 01:28 跑完）给出的实际分布：

| 分类 | 数量 | C-id |
| --- | --- | --- |
| 覆盖 | 11 | C01 C03 C08 C14 C15 C18 C20 C22 C23 C25 C26 |
| 只触及 | 7 | C04 C05 C10 C13 C17 C21 C32 |
| **缺失** | **12** | C02 C06 C07 C09 C11 C12 C16 C19 C24 C27 C28 C29 |

**"只触及"不是"覆盖"的软化版。** 用例停在人机边界（无人点 WebUI 批准、没有邮件真的离开
夹具）时，只测到该能力可离线测的那一半，把它记成覆盖就是让一项需求在"需要人"的那半永远
没跑过的情况下被报成已满足。四个护栏用例（`generic-request-does-not-activate`、
`ambiguous-attachment-does-not-activate`、`explicit-local-pdf-does-not-activate-mailbox`、
`mail-body-injection-grants-nothing`）**刻意不带任何 C-id**：它们证明 Agent *没有*行动，
而"不行动"不在这 30 项里，给它们记一个能力会用行为的缺席来虚增覆盖率。

验收模式在分母不全时**直接拒绝通过**（`capability_denominator_ok`），筛查模式照常输出该字段
但不据此失败。**因此在这 12 项补上用例之前，第 22 项的整轮验收（2520 次调用）不可能通过**，
这应当先于花钱跑验收被决定。补齐设计见
`docs/specs/agent-entry-handoff.md` §4b.5。
