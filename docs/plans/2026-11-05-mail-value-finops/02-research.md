# 内外部调研与初稿修订依据

核验日期：2026-11-05，Asia/Shanghai。状态：方案依据，不是实施验收。初稿见[01-initial-proposal.md](01-initial-proposal.md)，建议落点见[03-optimized-proposal.md](03-optimized-proposal.md)。

## 1. 调研范围与证据等级

内部：当前源码、已安装1.18.6的公开查询、7封与问题直接相关的本地邮件摘要/正文、已有任务、知识摘要、一个已完成日报的阶段时间线。没有全库正文扫描、Coremail读取、模型实验或外部投递。一次mail context回执声明local_write=true，可能涉及本地资源登记；其余业务查询无远端读写，未变更待办/知识状态。

持久化方案只保留聚合值与去标识案例，不复制真实正文、地址、电话、主题、邮件ID或账户。真实样本只用于理解问题；后续可提交测试必须重写为合成案例，不能把改了姓名的原文当成脱敏fixture。

图谱generation为2026-10-01，部分V2路径未跟踪或有改动；相关结论已按coverage提示直接读当前源码。前次诊断核对的搜索、写入、来源捕获、任务入库和分析输入等关键文件与安装版哈希一致；没有以WebUI源码代替安装界面的实际体验验证。

> 🧠 **From Hindsight memory (Zy-Mail 知识模块 V2 重构实施)** — V2既有约定包括来源追溯、幂等修订、任务与知识分工、限量知识捕获，知识失败不阻断日报部署。此为历史设计背景；当前能力以下列源码和公开回执为准。

## 2. 当前数据与真实样本

### 2.1 聚合与运行证据

| 证据 | 实测/审计结果 | 对方案的影响 |
|---|---|---|
| 公开任务查询 | 259条，done249/pending7/skipped3；4条pending无期限 | 改善任务价值与关闭摩擦；不能将所有历史条目当积压 |
| 完整知识browse | 10条，active9/archived1 | 数量少不只是UI筛选；不以新增配额制造知识 |
| 抽查4次成功日报审计 | 66封生成24条actions，知识创建/实质修订0 | 生成动作数不是净新增；需记录资格、查重、来源与写入各阶段流失 |
| deduplicate短查询 | limit5返回5条、complete=false、cursor=null；limit50返回9条、complete=true | 分页接线是实在阻断；不能靠反复改写query继续 |
| 历史知识operation只读核对 | failed/SOURCE_NOT_AVAILABLE/effect_state=none | 来源链路失败真实存在；未核对原请求，不能断言当次具体字段缺失 |
| 当前自动化配置 | gpt-6-luna / high | 这是实验基线，不是模型已经最优的证据；没有实际usage和账单 |
| 昨日日报timeline，7封 | 启动至部署182.313秒；快照23毫秒；快照至analysis_started间隔67.422秒；分析区间102.528秒；部署4.095秒 | 先改善编排、输入与补证；这些区间不是纯LLM耗时，artifact阶段事件也不能直接当内部构建耗时 |
| 当前快照，8封 | briefing75,913B、input40,449B、scaffold2,838B；前两者各含同一批7,803字符正文 | 三份全文合读119,200B会重复消费正文；只读input/scaffold加身份投影即可减少重复。字节不等于token或账单 |
| 附件引用与事件 | 当前8封中6封标记有附件，逐邮件attachments引用数却为0；昨日日报事件attachment_count为0，而本地样本可确认有附件 | 补齐受控附件引用与同源计数；不能把0当作无附件，不能据其直接做成本分层 |

### 2.2 去标识案例：用于修正判断规则

| 案例 | 本次已读事实 | 应有区分与未验证项 |
|---|---|---|
| T1 营销订阅确认 | 正文条件是用户希望继续订阅，现有正式待办也以条件句描述 | 属偏好选择；没有已有偏好或明确采纳时，不默认变成工作承诺 |
| T2 例会纪要 | 正文仅要求收阅，具体事项在本地PDF，当前只读了元数据 | 不能证明没有本人任务，也不能仅因附件未读新建“去查是否有任务”；呈现证据缺口，必要时读取已就绪内容 |
| T3 材料征集与初稿审核 | 同一来源链既有组织材料，也有审阅初稿，后续存在提交材料的邮件 | 两个动作可属同一事项的不同阶段；不能按主题自动合并。提交进展可提示复核旧任务，不证明审核或全部报送已经完成 |
| T4 内部收集与上级报送 | 同一通知链分别给出内部收集和上级汇总日期 | 可能是分层里程碑，不必然矛盾；需绑定对象和责任层级，再判断是否真冲突 |
| K1 两封独立的持续安全要求 | 当前窗口内P0与P2分别传达持续约束，正文足以支持部分规则 | 同时筛选P2；提炼适用范围内的长期约束，与当次宣贯/自查动作分别判断；附件未读部分不能补写 |

这是定向样本，不是随机抽样，不能由此估计全库误建率、重复率或知识召回率。

## 3. 内部可复用实现与缺口

| 主题 | 当前证据位置 | 结论与采用方式 |
|---|---|---|
| 动作准入 | src/contracts/validate.js:190；src/artifacts/builders.js:187 | 检查P0/P1来源，但缺少逐动作的责任、证据和可选性隔离；需升级契约，不能只加中文关键词黑名单 |
| 去重 | scripts/pipeline/upsert-action-items.js:65 | email_id+描述前100字是幂等近似，不是跨邮件工作去重；复用现有Situation，先提供关联建议 |
| 上下文 | src/services/daily-analysis-pack.js:32-93；src/workspace/context-pack.js:184-231 | 当前DTO无既有任务/知识自动召回；context pack只能展开明确ID。有界前置召回是拟新增能力 |
| 附件 | src/services/local-briefing.js:32-47；src/briefing.js:275-297；src/services/agent-attachment-read.js:99-182 | 原始本地附件身份未传到逐邮件DTO；复用共享读取器，CLI能力须按其固定profile补齐，不切MCP来绕过 |
| 附件计数 | scripts/pipeline/run-all.js:632-636 | 统计了未出现在邮件DTO中的attachments数组；应从同一窗口原始附件数据生成计数 |
| 搜索 | src/knowledge/search.js:295-371；scripts/pipeline/knowledge.js:194-211 | 缺游标签名器；过滤前后数量比较可能误报more；查询token截断只进warnings。需分别修复，而非忽略complete |
| 来源 | src/knowledge/source-resolver.js:25-69；src/knowledge/source-capture.js:78-85,173-180 | 示例只给api_mid、实际要求account_key；绑定应由可信入口提供且冲突拒绝，不能取消账户隔离 |
| 阶段观测 | src/services/pipeline-telemetry.js:98-141 | 可直接复用run幂等时间/数量事件；没有线上token账务，不能当作模型trace |
| usage核算 | scripts/agent-eval/usage-accounting.js:68-105,157-252 | 已区分缓存输入/推理输出子集和incomplete；可提炼共享口径，但须验证宿主自动化usage是否可获得 |
| 评测接口 | scripts/run-agent-trace-eval.js:567-587；scripts/agent-eval/zymail-command-map.js:47-53 | 部分oracle仍匹配旧知识工具名；先离线更新到V2，并验证write.action=revise及对象版本 |
| 评测规模 | scripts/agent-eval/run-paired-matrix.js:223-227,323-368 | 正式矩阵至少20对加双侧预热；20案例单条件840计划步骤，单步还可多轮推理。先核对预算与oracle，不直接付费全跑 |
| 模型比较 | scripts/agent-eval/run-paired-matrix.js:42-51,82-98 | 当前矩阵固定单一model/effort/价卡，不是现成跨模型A/B；须为两侧分别绑定配置和价卡 |

2026-09性能规格中的v1.12.0单次耗时属于历史。较窄的旧附件分级示例不能覆盖当前Skill：正文空、截断、明确依赖附件或附件可能改变结论时，需要补充已就绪证据，不能仅因P2跳过。

## 4. 外部官方资料与适用判断

以下在2026-11-05联网核验，仅采用官方/第一方来源，不包含真实邮件或本机配置的外发搜索。

| 来源 | 调研结论（概述） | Zy-Mail采用/限制 |
|---|---|---|
| [FinOps Foundation：FinOps for AI](https://www.finops.org/wg/finops-for-ai-overview/) | 成本需覆盖模型、编排和相关基础设施，并与成功结果同口径归因；先建立可见性再优化 | 增加每次有效日报、每100封、每类有效成果成本；输出成本范围与缺失项，不只报模型单价 |
| [FinOps Foundation：Unit Economics](https://www.finops.org/framework/capabilities/unit-economics/) | 使用量单位需要与业务价值相连 | 不以待办生成量或知识条数作为收益，不设“每天写满3条”目标 |
| [OpenAI：Latency optimization](https://developers.openai.com/api/docs/guides/latency-optimization) | 减少多余请求和输出、尽量使用确定性计算、仅并行独立工作 | 合并语义任务，压缩重复输入输出；日报/部署仍串行，不增加常驻分类/审稿模型链 |
| [OpenAI：Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) | 缓存依赖稳定前缀、模型和请求设置；不同模型有不同缓存读写计价/存续契约 | 固定契约和工具定义、动态材料后置；按usage实测命中。每日间隔与宿主不可控使缓存收益不应预先保证 |
| [OpenAI：Batch API](https://developers.openai.com/api/docs/guides/batch) | 官方说明异步批处理有50%价格折扣，完成窗口为24小时 | 可作为未来合成离线评测选项；不适合需要晨间交付的主链路，当前也未接入API或授权付费实验 |
| [Anthropic：Effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) | 使用轻量引用、按需展开高信号材料；过多自主探索也增加时延 | 一次确定性候选召回+必要局部读取，避免每封信单独搜索和全库注入 |
| [Anthropic：Building effective agents](https://www.anthropic.com/research/building-effective-agents) | 简单流程起步，只有可测收益才增加复杂度 | 2024年文章仅作稳定架构原则参考，不沿用旧模型或SDK选型；首期不加多Agent生产编排 |

FinOps Foundation来源按其CC BY 4.0许可作归纳与本项目适用分析；表中项目建议是本方案推断，不是来源对本产品的保证。

## 5. 调研后对初稿的主要修订

1. 将可靠阶段/附件计数和usage可用性核验提前；不先设置无法执行的人民币硬限额。
2. 保留当前模型作为基线，先消除重复读取、查询死路和格式返工，再以同输入比较模型/档位。
3. 将知识/任务召回改为确定性摘要批处理，不新加LLM分类器或向量数据库。
4. 将任务粒度定义为责任人+成果+周期；主题/线程只作关联线索，任务完成仍有独立证据与明确操作。
5. 区分内部收集、审核和对外报送期限，修正“不同日期必是冲突”的简化规则。
6. 明确缓存分为可验证的本地精确缓存和供应商prompt缓存；不做跨版本邮件结论的语义答案缓存。
7. 首先修正过期评测oracle，再投入模型预算；正式矩阵与探索性筛查明确区分。
8. 首期不引入内嵌LLM网关、全量向量化、每日多Agent互审、自动任务完成或新的候选审核工作台。

## 6. 后续范围确认与Hindsight依据

2026-11-05用户要求Hindsight作为可选增强加入方案，随后明确“FinOps是方案制定的重要因素，但不要求严格基准测量和最终测试”。因此本文件保留前述调研事实，第5节的测量/矩阵建议不再是必须工作；当前范围以[优化方案](03-optimized-proposal.md)第6、9、12节和[实施总纲](04-implementation-roadmap.md)为准。

同日核对Hindsight官方[Recall API](https://docs.hindsight.vectorize.io/api-reference/recall-memories/)、[Retain API](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs/developer/api/retain.mdx)、[后台处理](https://docs.hindsight.vectorize.io/cloud/retain/)和[Reflect](https://docs.hindsight.vectorize.io/cloud/reflect/)：用于设计召回、增量异步写入、operation核对与成本边界；没有探测本机真实服务、读取邮件bank、写入邮件或执行模型实验。官方当前能力不等于用户部署版已支持，实施时按能力降级。

图谱generation=2026-10-01T23:36:31Z，多个V2路径未跟踪、入口路径已变化；本轮对依赖路径做coverage核对后回读当前源码，不以旧图谱作完整影响证明。现有本地事实与问题复现仍以前文证据为准，拟新增接口均在实施计划中明确标注。
