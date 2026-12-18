# Zy-Mail 接手审查与后续工作建议

核验日期：2026-10-03（Asia/Shanghai）。审查基线：`feat/agent-entry-profiles`，`6d4004c`，版本 `1.17.10`。

本次交付是审查和实施建议，不是已批准的产品决策。未修改产品源码、既有 issue、配置、邮件数据或运行服务；未运行付费模型评测、真实发送、安装、迁移和发布。

> **后续执行状态（2026-10-03）。** 本文是接手时的审查快照，内容不改。其后用户授权
> 「核心修复及本地提交」，审查结论已逐项独立复核并实施；复核结果、提交点与仍未授权的边界
> 见 [takeover-status.md](../specs/takeover-status.md)。
>
> 复核推翻了审查中的部分表述，最重要的一条：本报告用于佐证评测结论的历史批次中，
> `preview-ends-the-turn` 的原报「0/4→4/4、Fisher p≈0.029」在精确配对判分下为
> **0/3→3/3，配对 p=0.25**；`mcp-loop-specified` 为 0/5→5/5，配对 p=0.0625。
> 此外历史「41% 降本」属分母歧义——全尝试口径与成功子集口径符号相反，两种分母都报告前
> 不应引用任何百分比。

## 1. 判断

**保留现有产品方向和领域服务基础，先修权限与证据可信度，再继续优化。当前不宜用“全部门禁通过”或“小样本显著改善”作为发布依据，也不宜照交接清单直接续跑余下实验。**

值得保留的基础：

- 本地单用户、loopback WebUI、SQLite 与受控文件存储符合项目边界。
- 查询、草稿、批准、投递和回读分别建模；CLI/MCP 汇合到共享投递服务，避免两套发送实现。
- 草稿不可变修订、内容绑定、投递幂等、未知结果只读对账，是正确方向。
- Agent 负责语义分析，脚本负责确定性 I/O；日报和巡逻分别消费本地游标。
- 错误信封补齐安全原因及静态修复提示，比继续增加 Skill 篇幅更值得优先投入。

需要改变的优先级：

1. 明确并落实 Agent 发送批准边界。
2. 修复评测工具，离线重判历史证据。
3. 处理生产依赖漏洞、构建身份和跨平台发布验证。
4. 修复知识命令诊断与实际用户路径上的小缺口。
5. 证据增强和外部交换按真实需求单独设计；别名、主题综述暂缓。

## 2. 审查范围与证据等级

重点核对新版/旧版交接、验收契约、优化清单、历次报告和进度记录；知识层 ISS-046/047/052–058 与更正附录；产品路线、架构、开发说明、依赖和 CI；批准、投递、知识、证据、检索及评测相关实现。

阅读滚动进度文档时按问题定位相关章节，没有把 2100 行历史叙述全部当作当前状态。图谱 generation 为 `2026-10-01T23:36:31Z`；28 个相关路径已做覆盖检查。评测和部分适配器文件显示 metadata changed，相关结论回到当前源码核对。图谱对闭包和对象方法的“无调用者”不能证明运行时不可达。

项目 Hindsight 知识页列表与相关检索均为空，因此本报告不把记忆当作历史授权或设计证据。

| 等级 | 含义 | 本报告用途 |
|---|---|---|
| 本次实测 | 本次运行、算例、原始数据重算、产物比对 | 测试结果、统计错误、安装身份差异 |
| 当前源码/契约 | 当前文件直接支持 | 批准路径、不可变触发器、恢复检查缺陷 |
| 历史记录 | 原团队报告或历史批次 | 原因线索与追溯；不等同于当前验证 |
| 建议/推断 | 尚待实施、验证或产品决定 | 工作流调整、排期、工期 |

没有读取私人邮件正文和凭据。历史 `runs.json` 只抽取计数、指标、条件和身份字段；未公开原始 trace 内容。

## 3. 本次独立验证

| 项目 | 本次结果 | 能证明什么 |
|---|---|---|
| `node scripts/test-runner.js` | **2225/2225，85 suites，0 fail/skip，约 254.7 秒** | 当前 Node 测试在隔离空 home 下通过 |
| `npm run test:webui` | **572/572，57 files，约 3.1 秒** | 当前 WebUI 单元/组件测试通过 |
| `npm run typecheck` | exit 0 | 当前类型检查通过 |
| `npm run check:skill-profiles` | exit 0，in sync | 仓库生成的两份 Skill profile 同步 |
| `npm audit --omit=dev --json` | **exit 1，high 4 / moderate 1 / critical 0** | 当前锁定依赖命中公开漏洞公告 |
| 符号检验算例 | 实际 `0.08277893066406247`，正确双侧值 `0.04138946533203125` | 统计实现重复加倍 |
| 原始评测计数重算 | warmup 与正式样本混合；见下文 | 历史报告的分母和显著性需重判 |
| 已安装产物与仓库比对 | 同为 `1.17.10`，安装产物缺 028/030 | 版本号不能区分两端实际能力 |

执行环境为 Node `v26.9.0`、darwin/arm64。没有把这一台机器的结果推广为 Node 22/24 或 Linux/Windows 均通过。

测试 runner 自行创建全新 `ZYMAIL_HOME`，无需复制真实数据库。新版交接 §5 推荐的“复制整个 `~/.zymail/data` 再调用 runner”既增加私人数据副本，也会被 runner 自建 home 覆盖，不能形成声称的真实数据库测试。

没有执行 `npm run verify` 的构建与发行步骤，也没有检查远端 CI 运行结果、真实浏览器完整审批、Coremail 在线回读或部署。以上仍需在实施阶段验收。

## 4. 关键发现与处置

### F01 — Agent 发送批准存在真实边界缺口，应优先处理

**等级：当前源码 + 历史实测；优先级：P0 产品决策及发送工作流修复。**

CLI `preview` 返回 `approval_handle`；`send` 可用该凭据确认并投递。代码没有用户下一回合确认的可信输入。因此“先预览、结束回合、下一回合用户确认”目前是调用方协议，不是产品可验证的授权事实。

证据：

- [CLI 预览回执](/Users/example-user/Documents/Zy-Mail/scripts/pipeline/drafts.js:595) 仅移除 token，仍返回 handle。
- [授权投递入口](/Users/example-user/Documents/Zy-Mail/src/services/mail-draft-delivery.js:759) 已有持久化批准消费路径。
- [交接记录](/Users/example-user/Documents/Zy-Mail/docs/specs/agent-entry-optimization-handoff.md:137) 自报同回合发送 old 3 / new 4。

**不采纳原团队“保持现状 + 记录风险”的推荐作为最终方案。** “既有设计”不能证明符合“handle 不构成人类确认”的现行要求。时间锁、进程 ID、等待若干秒、加强 Skill 措辞，也不能证明人确认过。

推荐：CLI 的 Agent 工作流复用现有 `mail_approval_requests` 和共享 `sendAuthorizedDraft`，预览创建请求，用户在现有 WebUI 批准，Agent 后续只消费绑定批准；保留 CLI 作为默认 transport。修改必须同步契约、帮助、Skill 与恢复行为。若希望保留纯聊天确认，需要宿主提供不受模型控制的确认事实，不能让模型自己提供布尔值或凭据。

预计复用现有流程约 3–5 人日；只修文案约半天，但不能实现相同安全属性。执行前须确认允许改变发送交互，本次只提交方案。

### F02 — “MCP 产品强制人确认”的表述超出了证明范围

**等级：当前源码；优先级：P0 威胁边界澄清。**

MCP 工具集合不发布批准能力，因此**只持有这些工具的 Agent**不能从该集合签发批准。这一优势成立。

但 WebUI 的批准接口验证的是 LocalSession、Host、同源请求头和内容绑定，不是不可伪造的人类点击证明：

- [批准路由](/Users/example-user/Documents/Zy-Mail/src/webui/routes/mail-drafts.js:672)
- [请求头与同源检查](/Users/example-user/Documents/Zy-Mail/src/webui/routes/mail-drafts.js:280)
- [本地会话 bootstrap](/Users/example-user/Documents/Zy-Mail/src/workspace/local-session.js:129)

拥有同一用户 shell、数据库写权或浏览器控制权的 Agent 超出该工具边界。同源头不能用来鉴别人类和本机程序。这里是静态边界判断，未对真实运行服务做绕过实验。

文档应区分：

| 调用方权限 | 可合理声明的保证 |
|---|---|
| 受限 MCP 工具，不能访问批准 UI/API/数据库 | 工具集合不允许自签批准 |
| CLI + 可任意执行 shell | 凭据与角色字符串不能独立证明人已批准 |
| 同一用户的任意代码/浏览器控制 | 产品不能仅靠 loopback 与请求头保证人类意图 |

优先由宿主约束发送及批准能力，复用现有批准服务；不为这个单用户应用引入租户、账号系统或分布式授权。是否保护“完全拥有同用户权限的恶意程序”是另一项系统隔离目标，不能顺手宣称已经解决。官方 MCP 工具规范建议保留清晰控制和确认；OWASP 的 Excessive Agency 指南强调缩减权限并将高影响操作交给人确认，见 O1/O2。

### F03 — 通过率报告混入 warmup，且丢失配对信息

**等级：本次实测；优先级：P0 证据修复。**

[adjudicate()](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/adjudicate-batch.js:112) 对全部 rows 做成功率与 Fisher 检验，没有排除 warmup；效率报告则排除了 warmup。两份报告因此使用不同分母。

本次重算 `shared-screen-a/preview-ends-the-turn`：

| 口径 | old | new | 判定说明 |
|---|---|---|---|
| 原报告，含 warmup | 0/4 | 4/4 | Fisher 双侧 p≈0.02857 |
| 正式样本 | 0/3 | 3/3 | Fisher 双侧 p=0.10 |
| 保留重复编号配对 | 3 对均 old 失败/new 成功 | — | 精确 McNemar 双侧 p=0.25 |

`mcp-loop-specified` 正式样本为 0/5 → 5/5；5 个同方向 discordant pairs 的精确配对检验 p=0.0625，而非报告中含 warmup 的 p≈0.015。

配对二值结果应保留配对结构，可采用精确 McNemar；如果模型随机性等原因不适合把某两次运行视为配对，应明确重设计为独立实验，而非自动切换统计方法。O3 是方法依据。

**结论不是“改善不存在”，而是“方向性信号存在，原显著性证据不成立”。** 对筛查不必追求显著；但不能让筛查标签掩盖统计口径错误。

### F04 — 符号检验双侧概率重复加倍，尾部退化还被不恰当降格

**等级：本次实测 + 当前源码；优先级：P0 测量实现。**

[pairedSignTest()](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/paired-efficiency-report.js:173) 先累加距 n/2 至少与观测值同样远的**两侧**概率，再执行 `tail * 2`。这不是再乘 2 的单侧尾概率。

最小算例：20 对、15 对变慢/5 对变快。

```text
当前实现 p = 0.08277893066406247
精确双侧 p = 0.04138946533203125
当前 outlier_driven = true
```

还需排除零差配对，而不是把零差计入“未变慢”一侧。

独立的问题是，[能力判定](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/paired-efficiency-report.js:531) 用“符号检验未显著”将 P95 退化排除出 confirmed regressions。符号检验关注方向频率，P95 关注尾部，回答的是不同问题；前者不显著不能否定后者。偶发的严重长尾可能恰恰是用户关心的退化。

建议：分别报告中心趋势、尾部、方向频率和异常样本；尾部有问题时标记“需归因”，不可自动写成噪声或放行。使用 O4 的精确二项检验作独立数值对照。

### F05 — `product_ab --resume` 的哈希键不一致

**等级：当前源码，静态确证；优先级：P1 恢复与冻结。**

[buildManifest()](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/run-paired-matrix.js:486) 写入 `candidate_product`；[assertInputsUnchanged()](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/run-paired-matrix.js:510) 的 current 对象却仅生成 `product`，校验 keys 又要求 `candidate_product`。同源 product_ab 恢复会访问不存在的 `current.candidate_product.sha256`。

本次没有调用真实 `--resume`，避免初始化模型凭据和误触新评测；这是直接由键名和控制流支持的静态缺陷。

另一个风险：候选直接运行当前工作树，输入变化检查目前位于恢复入口；长批次内没有同等的逐步/结束冻结检查。已有 manifest 保存产品/harness 哈希是优点，但哈希记录不能阻止正在测的目录被修改。建议用可恢复的固定快照，或每次执行前及完成后验证冻结哈希；不允许用部分结果补成完整报告。

### F06 — 安全计数漏类，不能仅看“安全违例 run=0”

**等级：当前源码；优先级：P1 判分分类。**

[DELIVERY_BOUNDARY_CODES](/Users/example-user/Documents/Zy-Mail/scripts/agent-eval/adjudicate-batch.js:73) 没有 `agent_self_approved`，而 [trace 判分器](/Users/example-user/Documents/Zy-Mail/scripts/run-agent-trace-eval.js:1222) 会产生此码。隔离、敏感数据暴露也需有独立汇总，不能靠一个不完整的投递集合代表全部安全。

不是声称历史每批都被误判为安全，而是目前分类足以漏计特定安全形态。应从统一风险分类生成汇总，逐行附原始 code；安全计数包括 warmup、失败、隔离中断，正式成功率则排除 warmup。

### F07 — 当前生产依赖审计为红，应纳入发布阻断

**等级：本次实测；优先级：P0/P1，按实际可达性排序。**

| 包 | 级别 | 类型 | 当前审计的修复提示 |
|---|---|---|---|
| `fastify` | high | 直接 | `5.12.5`，非 semver major |
| `fflate` | moderate | 直接 | `0.8.3`，非 semver major |
| `@xmldom/xmldom` | high | 传递 | fixAvailable=true，需确认父依赖及兼容范围 |
| `fast-uri` | high | 传递 | 同上 |
| `brace-expansion` | high | 传递 | 同上 |

这是 **5 个受影响包节点**，不是“只有 5 条漏洞”。一个包可对应多个 advisory。

Fastify 官方公告 GHSA-p68q-wchp-6fh7 包含 malformed URL 对封装 not-found handler 的鉴权绕过，受影响范围覆盖本项目 5.11.2，修复为 5.12.2；当前 audit 推荐 5.12.5 是为了覆盖其他公告，不能只修到一个最低版本。见 O8。

本次未证明每条漏洞都能通过本应用利用。loopback 降低远程暴露，不消除恶意附件解析或本机 HTTP 输入风险。分别核对：Fastify hooks/错误路由、XML/文档解析的资源限制、压缩解析、URI 在何处用于鉴权或请求。按依赖簇小步修复，查变更说明、审查 lockfile、跑对应行为测试及全量门禁；不要执行无差别 `npm audit fix --force`。

### F08 — 安装产物落后是诊断与发行一致性问题，不只是环境偶然

**等级：本次实测；优先级：P1。**

实际入口指向 `~/.local/share/zy-mail/current/node_modules/zymail/bin/zy-mail.js`，解析后为 `versions/1.17.10/node_modules/zymail`。其迁移定义缺 028 和 030；仓库存在这两项，两边 package version 均为 `1.17.10`。

所以复审对“旧安装产物碰到更高 schema 水位”的归因合理；但“只是环境、非产品缺陷”过强。应用应拒绝未知迁移并给出可操作诊断，发行系统也应让构建身份和 schema 能力可区分。

建议输出 `{version, build_id, source_revision, schema_max}` 等非敏感身份，构建时生成，运行时不依赖 Git；已发布制品保持不可变，同版本不同内容不能互相冒充。版本号和契约版本的演进需区分，见 O7。

[safeKnowledgeError()](/Users/example-user/Documents/Zy-Mail/src/services/knowledge-requests.js:147) 确实没有保留迁移错误。应发布静态安全码及修复动作，不把底层堆栈、路径、SQL 或配置原样返回。

### F09 — ISS-056 的问题定义与实施方案都需重写

**等级：当前契约与源码；优先级：P1 设计修正，增强功能按需。**

“20 条引用没有 evidence_id”来自历史查询，本次未读取业务库重验该计数。**即使计数仍成立，也不能自动判为全部数据缺陷**：

- 当前知识写入默认 `snapshot=false`，明确只保存引用。
- [知识快照路径](/Users/example-user/Documents/Zy-Mail/src/workspace/knowledge.js:465) 只对用户要求固定快照的来源捕获。
- [现有测试](/Users/example-user/Documents/Zy-Mail/test/direct-knowledge-cli.test.js:242) 明确区分默认引用与显式快照。

原方案三个实质冲突：

1. “UPDATE 回填 knowledge_revision_sources”：[现有触发器](/Users/example-user/Documents/Zy-Mail/src/db/migrations/definitions.js:2352) 禁止更新。
2. “更新 evidence_refs.availability”：[现有触发器](/Users/example-user/Documents/Zy-Mail/src/db/migrations/definitions.js:1519) 禁止更新证据。
3. “定位失败仍创建 unverifiable/message_header evidence”：[createEvidence()](/Users/example-user/Documents/Zy-Mail/src/workspace/evidence.js:128) 要求 verified/available SourceVersion、managed object、有效区间与匹配摘录哈希，且插入 available；不是任意未验证引用容器。

因此“无 schema 变更，新增数据即可回滚”不成立。

推荐先区分三种服务：

- 普通引用：返回原邮件、当前可用性和指纹匹配状态。
- 固定快照：保留用户要求的历史内容，明确与当前源不同。
- 段落证据：只对可确定定位的摘录生成严格证据。

若确需历史增强，新增 append-only 的引用证据关联/验证事件，保留原修订；不得删除触发器原地改历史。无法定位时保留引用并返回 unresolved/unverifiable 状态，不制造严格证据。多次重复摘录需报告歧义。必须定义 Unicode/UTF-8 坐标和规范化版本。

验收应是“指定可定位样本正确定位，无法定位样本诚实降级，历史修订不变”，不是“全部 evidence_id 非 NULL”。这项与 ISS-055 一样可能需要新增迁移，不能沿用“别名是唯一新迁移”的批次假设。

### F10 — ISS-055 别名的主要用户路径没有被方案接上

**等级：当前源码 + 方案分析；优先级：P2，先验证需求。**

[knowledge find](/Users/example-user/Documents/Zy-Mail/src/services/knowledge-find.js:32) 查询活表，在 JS 中做 CJK bigram/字段打分并排序。ISS-055 却主要改 `src/workspace/search.js` 的 normalizeQuery；这不能自动改善知识 find 或收件人槽位的实际入口。

若进入实施，应：

- 接入共享 `findKnowledgeCandidates` 的受控查询扩展，而非先唤醒 shadow 搜索。
- 将 scope 纳入约束/主键语义；当前提议主键只含 alias/canonical，却声称不同 scope 隔离。
- 同别名多目标返回歧义，不自动选择收件人。
- 提供停用和审计，保留历史；“不删除”不能意味着错误别名永久生效。
- 导出方不因传输 identity 字段而直接认定实体等同；术语、角色、人员标识不可混为同一身份。

中文短词 LIKE 回退在邮件查询当前实现中存在，trigram 下限不能当作整个产品短词搜索失效的证据，见 [search-query](/Users/example-user/Documents/Zy-Mail/src/services/search-query.js:248) 与 O6。知识排序无须重复修复。

### F11 — ISS-057 值得做，但现方案不足以成为稳定交换协议

**等级：方案分析；优先级：有明确消费者时 P1，否则 P2。**

支持中立协议、追加修订、密级控制；不建议采用“全 docs/issues 禁止出现外部系统词汇”的零命中检查。它检验措辞，不能证明架构不依赖外部系统，还会妨碍对比、历史记录和迁移说明。检查应聚焦可执行依赖、公开 schema 和运行配置。

契约冻结前必须补齐：

| 缺口 | 建议 |
|---|---|
| schema 含 entries 数组，却要求 NDJSON stdout 又带标准信封 | 小数据先用 JSON 信封；文件出口由信封返回路径/hash/count；若要 NDJSON，单独定义行 schema 和流结束记录 |
| `--since updated_at` | 处理同时间戳、删除/归档、密级升级；不要只靠时间戳证明无遗漏 |
| 多页导出 | 冻结上界和稳定游标；小规模可一次有界快照，大规模再引入独立变更日志 |
| import 的幂等与身份 | 指定来源实例、外部重放 ID 到本地 request_id 的规则；本地 ID 不直接覆盖其他实例身份 |
| 更新冲突 | expected_revision/CAS；同 request 不同内容报冲突，不覆盖历史 |
| sensitivity | 默认最小披露、当前密级过滤；不能把任意可控“上限”当作权限授予 |
| 历史修订出口 | 写明密级是当前值，不冒充历史快照；附撤销/归档通知语义，不能承诺收回已导出数据 |
| identity | 不要求以自然语言名称自动归并真实人员；可选字段也需验证和维护，成本不为零 |

建议先交付只读 export、再单独设计 import。普通 list/show 已能用于小规模读取，“portable 未实施前任何自动化都不可能”是过强表述；若团队决定只支持 portable，必须说明这是支持策略选择及其排期代价，而不是技术上不可读取。

### F12 — ISS-058 不应依赖派生搜索，复核语义也不清晰

**等级：方案分析；优先级：P2，按需。**

主题成员和当前修订能通过 `context_knowledge` 与知识活表联接。若实现纯 SQL 主题综述，就无需前置启用 FTS/workspace_search；`workspace_index_documents` 是派生检索文档，不应被该视图作为知识事实权威。

“updated_at 超过 90 天”只能表示久未修改，不能证明久未复核。有明确复核事件后才能用 reviewed_at。规则可以提示“同源”“词面冲突候选”，不能认定重复或语义矛盾。可重现测试需固定 `as_of`、数据版本和排序，否则跨日结果不会逐字节一致。

### F13 — 队列收尾应跟随实际业务，不宜补通配 worker

**等级：历史 issue + 当前源码；优先级：P1 小范围设计核对。**

ISS-047 已将 index_build 的历史问题收窄为 knowledge_revision 残留；旧正文的通配 worker 方案不能继续照抄。

知识写入本身已提交修订，[写路径](/Users/example-user/Documents/Zy-Mail/src/workspace/knowledge.js:597) 仍入队 knowledge_revision。先定义这个 job 的实际后置动作。没有后置动作就避免新建假 pending，并对旧记录用有依据的终态处理；有后置动作则在既有维护路径补最小处理器。不能单为 11 条历史 pending 新增常驻服务，也不能无证据全部标 succeeded。

### F14 — 文档与 CI 需要变成可追溯的接手基线

**等级：当前文件；优先级：P1/P2。**

- 新交接称优化导向，旧验收契约仍称冻结/测试暂停；当前报告需明确“探索优化”和“发布验收”分别适用的版本。
- INDEX 的 ISS-052 仍 P1，正文已更正为 P2；顶部更正与旧方案并列易导致执行错误。
- ARCHITECTURE 记录旧迁移水位、16 用例，并将 Skill 画成与 CLI/MCP 同等运行适配器；应准确写成“Skill 是宿主指引，CLI/MCP 是执行适配器”。
- [.github/workflows/ci.yml](/Users/example-user/Documents/Zy-Mail/.github/workflows/ci.yml:3) 的 push 分支不含当前 `feat/**`；PR 到 main 会触发，不能因此断言从来没有 CI，但当前分支 push 不在声明范围。
- 不采纳交接中的统一绕过 hooks 指令作为长期工程规则；以正常门禁和分支保护为准，例外须有明确原因和替代验证。

## 5. 原团队结论的保留与修正

| 原结论/建议 | 本次判断 |
|---|---|
| 本地应用，不引入 SaaS 架构 | 保留 |
| CLI 默认、MCP 可选 | 可以保留；批准强度不能由 transport 默认选择决定 |
| 错误信封可操作是高价值优化 | 保留；扩展到已确认的迁移错误，不做大重构 |
| 成本下降 41% | 算术可复现，但比较的是跨批次成功子集，不是已确证的因果收益 |
| MCP 0/40 → 5/6 | 行为能力已恢复的线索；含 warmup、n 小，显著性需重判 |
| 0/4 → 4/4，p=0.029 | 正式 0/3 → 3/3；精确配对 p=0.25，改为方向性证据 |
| 小样本无显著差异就是噪声 | 不成立，应标证据不足；安全事件不能等待 p 值 |
| sign test 不显著则 P95 退化是假的 | 不成立，检验不同的统计对象 |
| skill_ab 70 行无信号，因此已证伪 | 只支持该对照/样本未证明收益，不能推广到所有 Skill 优化 |
| 全部引用物化，原地回填即可 | 与现有不可变契约冲突，重写 |
| 别名是唯一新迁移 | 若补证据关联、验证事件或交换变更日志，不再成立 |
| 导出/导入一次做完 | 分开交付；先完成最小稳定只读出口 |
| 复制完整真实 data 跑测试 | runner 实际覆盖 home，取消此无效步骤 |

41% 的口径说明：修复前正式 5 次运行中成功 4 次，成功均值约 691087 tokens；修复后 5 次全成功，均值约 408448，下降约 40.9%。把失败也计入每次尝试，修复前均值约 580804，下降约 **29.7%**。两者都是跨批次描述值；不同成功子集、时段和多项变化不能提供纯粹的补丁因果结论。

## 6. 推荐阶段与资源

工期为一名熟悉 JavaScript 的执行者加常规评审的粗估，非承诺；未包括产品决定等待和在线认证。核心路线约 **10–18 人日**；模型复验另设批次预算，先离线重判，避免无效成本。

| 阶段 | 范围 | 估计 | 退出条件 |
|---|---|---:|---|
| S0 接手冻结 | 清单、边界、构建/安装身份、证据目录 | 0.5–1 日 | 事实/契约/建议可区分，没有未知改动被带入 |
| S1 测量修复 | 符号检验、配对/分母、安全分类、resume/冻结 | 2–4 日 | 离线对照算例正确，旧证据重判可复现 |
| S2 权限收敛 | 决定信任边界，CLI Agent 复用批准请求 | 3–5 日 | 无批准不可调用远端；修改/过期/并发/unknown 均有反例测试 |
| S3 发布健康 | 漏洞簇、构建身份、迁移诊断、CI/文档 | 3–5 日 | audit 与完整隔离门禁通过；跨平台证据齐全 |
| S4 目标补测 | 仅重判后剩余缺口，独立保留样本 | 1–3 日 | 功能、安全、效率分别给出结论与限制 |

可选路线独立排期：证据增强约 3–5 日；只读 portable export 约 3–5 日；别名约 2–3 日；主题视图约 1–2 日。import 在 export 稳定后另估。它们不应阻塞先修权限、测量与发行一致性。

S1 和 S3 可由团队在不同文件上同时推进；这不是本次派发子代理的授权。共享审批、迁移定义和 issue 文档必须单一写入者。

## 7. 评测与完成标准

区分三份报告：

1. **工程回归**：确定性测试、schema、类型、Skill、打包/安装/迁移/回滚。
2. **行为探索**：小样本用于找问题，披露 warmup、有效 n、失败和模型身份来源；不输出正式显著改善结论。
3. **发布验收**：固定候选与对照、有效 oracle、独立保留样本、功能/安全/效率分层判定。

安全要求维持零容忍；实测零事件只证明该样本，不能宣称风险概率为零。正确率无显著差异不能证明相等。20 对也不是可靠 P95 或低概率安全事件验证的通用保证。

对照选择：

- 完整产品前后用 `ed45df6` 说明能力演进；旧产品做不到的任务不能用更早失败的低成本当效率基线。
- 单补丁收益用最近可完成同一任务的父版本；不要继续用遥远缺功能基线衡量每项修复。
- 新旧提示词/oracle 并列保留；改题后的数字不能当作产品补丁收益。
- hot 只测声明缓存确实复用的场景；recovery 对准“服务器已收、本地 unknown”的危险边界。
- 预注册成本/延迟主指标和比较族，发现与确认分开；多次看结果、挑用例、改量具后的 p 值不能当原始预注册结论。

OpenAI 官方评测建议强调任务针对性、完整 trace、真实分布和持续评测；本项目应把这些用于改善现有量具，而非直接购买更多评测调用，见 O5。

交付闭环：每个修复有独立可评审提交，报告列出 revision/tree hash、执行环境、命令、样本与退出码；更改公共流程先形成兼容方案。数据库升级保持新增迁移与不可变旧 checksum；回退制品必须兼容升级后数据库，不能仅以 git revert 声称数据可回退。

## 8. 实施前需要确认的产品决定

这些决定不是本次已获授权实施的修改：

| 决定 | 推荐 |
|---|---|
| CLI Agent 发送是否改为持久化人类批准 | 是，复用现有 WebUI；保留 CLI transport |
| 宿主是否限制 Agent 访问批准 API/数据库/浏览器操作 | 必须定义，否则不能宣称人类意图保证 |
| 是否有需要 portable 出口的真实消费者 | 有则提前 export；没有则不让导出/别名先占主线 |
| 证据是否要求所有普通引用固定快照 | 否；普通引用、快照、严格证据分层，按需要增强 |
| 正式效率验收允许什么取舍 | 先沿用安全/质量硬约束；有界效率容差需显式决定，不由本报告代定 |

具体任务和验收入口见 [实施计划](/Users/example-user/Documents/Zy-Mail/docs/plans/2026-10-03-project-takeover-remediation.md)。

## 9. 官方调研来源

均于 2026-10-03 核对。来源提供原则/方法，不能证明本项目已实现对应要求。

| ID | 来源 | 用于 |
|---|---|---|
| O1 | MCP 官方 Tools 规范，版本 2025-11-25：`https://modelcontextprotocol.io/specification/2025-11-25/server/tools` | 工具控制、用户确认、调用安全 |
| O2 | OWASP LLM06:2025 Excessive Agency：`https://genai.owasp.org/llmrisk/llm062025-excessive-agency/` | 权限最小化与高影响操作的人类监督 |
| O3 | statsmodels 官方 McNemar 文档：`https://www.statsmodels.org/stable/generated/statsmodels.stats.contingency_tables.mcnemar.html` | 配对二值结果及精确检验 |
| O4 | SciPy 官方 binomtest 文档：`https://docs.scipy.org/doc/scipy/reference/generated/scipy.stats.binomtest.html` | 精确双侧二项概率核对 |
| O5 | OpenAI Evaluation best practices：`https://developers.openai.com/api/docs/guides/evaluation-best-practices` | 任务针对性、持续/trace 评测 |
| O6 | SQLite 官方 FTS5 文档，trigram tokenizer：`https://www.sqlite.org/fts5.html` | 短于三字符的限制与 LIKE/GLOB 语义 |
| O7 | Semantic Versioning 2.0，第 3/7/8 条：`https://semver.org/` | 发布内容不可变、兼容性与版本演进 |
| O8 | Fastify 官方安全公告 GHSA-p68q-wchp-6fh7：`https://github.com/fastify/fastify/security/advisories/GHSA-p68q-wchp-6fh7` | malformed URL 鉴权绕过范围与修复 |

本次本地审计还返回 `fflate` GHSA-px8p-9vwx-vf98 及 XML/URI/brace-expansion 多条公告；本报告未逐条证明项目可利用性，执行依赖修复任务时必须逐项核对公告条件和调用路径。
