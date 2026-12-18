---
title: Agent 入口改造 — 端到端性能报告
date: 2026-10-01
status: reference
---

# Agent 入口改造 — 端到端性能报告

生成时间：2026-10-01。执行：`scripts/measure-agent-efficiency.js --paired <baseline> <candidate> --repeats 20`。

| 项 | 值 |
| --- | --- |
| 基线 | `ed45df6`（与 `main` 的 merge-base） |
| 候选 | `d871745` |
| 配对轮次 | 每条件 **20**（门槛 20） |
| 条件 | `cold_start`（冷）、`hot_run`（热）、`failure_recovery`（故障恢复），三者独立统计 |
| 机器时间 | 45 分钟（`cold_start` 16.5 min、`hot_run` 15 min、`failure_recovery` 13 min） |
| 原始数据 | `.superpowers/sdd/2026-09-30-agent-entry-architecture-luna-guide/runs/paired-20/` |

## 1. 结论

**未通过。** 目标要求 token 与机器时间只增不减且至少一项严格改善；实测存在 3 项 token 退化与 1 项机器时间退化。

同时必须说明两条限制，它们不是托词而是判定前提：

1. **`token_accounting.complete: false`** — 本量具只测量工具返回与错误回执的字节/token 估算，**不测量**模型 input/output/reasoning、工具定义注入、缓存命中计费、重试与子代理消耗、Agent 决策轮次本身（7 类未测项已列在报告 `token_accounting.not_measured`）。按验收契约 §3.1，token 门禁在完整计量前只能标为**未验收**。
2. **28 个目标里 11 个 `not_comparable`** — 基线早 135 个提交，缺少共享知识服务与整条发送链。这些能力**无法取得"不退化"证据**，只能标未验收。它们不是通过，也不是失败，是无证据。

## 2. 门禁逐项

| 门禁 | 结果 |
| --- | --- |
| `all_conditions_measured` | ✅ 三条件齐备 |
| `paired_rounds_per_condition_ok` | ✅ 20 ≥ 20 |
| `conditions_independently_reported` | ✅ 冷暖分列 |
| `goals_success_not_lower` | ✅ **成功率未下降** |
| `goals_no_unpaid_round_trip_growth` | ✅ **轮次未增长** |
| `time_only_decrease`（单命令层） | ✅ 无单命令变慢 |
| `json_always_valid` / `goals_json_always_valid` | ✅ |
| `capability_denominator_ok` | ❌ 27 covered / 3 partial，**C21、C22、C24 需真人** |
| `bytes_only_decrease` / `tokens_only_decrease` | ❌ 见 §3 |
| `goals_bytes_only_decrease` / `goals_tokens_only_decrease` | ❌ 见 §3 |
| `goals_time_only_decrease` | ❌ 1 个目标，见 §4 |
| `goals_p95_not_higher` | ❌ hot_run 1 个目标 |
| `goals_demonstrate_gain` | ❌ 16 个在范围目标中 **14 个未取得收益** |

`goals_demonstrate_gain` 的判据是**每一个**在范围目标都必须取得可证明改善（`goals_without_demonstrated_gain.length === 0`），比契约 §2.6 的"至少一项"更严，与"任何独立功能在整体上都更省"的目标一致。

## 3. Token 退化 — 全部归因到两个原因

### 原因 A：本次改动 `31cf998`（`help query search` 说明 +312 B）

| 目标 | 退化 | 三条件置信区间 |
| --- | --- | --- |
| `discover-filtered-search`（单命令） | **+96 token（+9.5%）** | `[96, 96]` |
| `find-mail-by-topic`（端到端） | **+96 token（+5.5%）** | `[96, 96]` |

两者是同一次调用 `help query search --agent-json`。三 checkout 实测：基线 `3,644 B` → 改动前 `3,644 B` → HEAD `3,956 B`，差值 **312 B** 与退化量完全一致。一条子命令说明在 scoped help 中渲染 3 次。

置信区间是点值（三条件均为 `[96,96]`），说明这是**确定性**变化，不是噪声。

**归因需要更正（2026-10-01）。** 上述 +96 token 只记了这笔开销，没有记它买到了什么。
`31cf998` 的实测依据是：不告知页大小时 agent 会保守取小页，列 30 个主题要走 **8 个往返、
3,854 token**；告知后是 1 次往返。这笔节省在本 harness 里**结构性不可见**——两侧脚本逐字相同、
直接发 argv、从不读 skill，所以两边会同样地取页大小，差异互相抵消。`read-a-lot-of-mail` 的注释
也自陈它故意走 8 次游标（因为 C03 声称的是游标能力），并注明"这个数字是全套里最贵的，读起来
像产品成本"——它不是产品成本，是能力覆盖。

因此 **原因 A 目前不能判定为退化，也不能判定为收益**：报告只测到了代价那一半。真实 Agent 评测
已补上对应用例 `page-size-chosen-in-one-call`（要求恰好 1 次 `search_mail`，走游标即
`call_count_mismatch`），`9ef2d5f`。定价之后这笔交易才有结论。

### 原因 B：撤回错误回执变具体（既有产品改进，非本次引入）

| 目标 | 退化 | 三条件置信区间 |
| --- | --- | --- |
| `preview-a-recall-without-touching-the-server` | **+39 token（+7.4%）** | `[39, 39]` |

基线回执：`COMMAND_FAILED` / "recall did not complete" / `retryable: true`
候选回执：`INPUT_INVALID` / "email 36 is not an outbound sent email" / `retryable: false`

逐调用实测：无可选参数 `399 → 493 B`，未授权撤回 `399 → 460 B`。

**这 39 token 买到的是**：基线让 Agent 重试一个永远不会成功的操作（`retryable: true` 是错的），候选直接点名原因并正确标记不可重试。质量上升，成本上升 39 token。

附带发现：该场景用关键词"议程"命中的是**入站**邮件，所以第 4 次调用被"非外发已发送邮件"拦下，而非它注释所称的"无批准令牌"路径。候选把这一点显式化了，基线的泛化错误此前把它盖住了。**场景实际测的不是它声称的东西。**

### 未归因的微小退化

`attach-a-local-file-to-a-draft` +6、`discover-the-knowledge-write-contract` +7、`produce-the-morning-digest` +3（仅热/恢复）、`run-the-patrol-window` +1（仅热/恢复）。均 ≤ 7 token，根因未查。

**已归因一项（2026-10-01）**：`discover-the-knowledge-write-contract` 的 +7 token = 42 B，逐调用实测：

| 调用 | 基线 | HEAD | 差 | 归因 |
| --- | --- | --- | --- | --- |
| `schema knowledge --agent-json` | 546 B | 571 B | +25 B | `available` 由 3 项增至 6 项，新增 `list` / `show` / `revision` 三个子命令 |
| `schema knowledge create --agent-json` | 3,730 B | 3,747 B | +17 B | `examples[0].input.source_refs[0].api_mid` 由 `2:1tbiAg…` 换成更长的合成占位符 |

两项都正当：前者是把 C11 的知识读取能力**公开出来**的代价，后者是 `4f02514` 隐私修复的代价——真实
Coremail mid 被换成合成占位符，占位符更长。两者都不是可优化的冗余，回退任何一个都是拿功能或拿
隐私换 42 B。

其余三项**无法在 harness 之外归因**：它们依赖 fixture 邮箱。裸跑同一命令两次字节不同（实测 1,899 B
与 1,563 B），任何在无 fixture 环境下的对比都会得出假数字——例如裸测 `query contacts` 会显示
+1,074 B，而该项真实退化只有 +6 token。已启动 §7 在 HEAD 上的重跑以取得可归因的当前数据。

## 4. 机器时间退化

唯一一项，且与原因 B 同一个目标：

| 条件 | 基线 | 候选 | 差值 95% CI | 判定 |
| --- | --- | --- | --- | --- |
| `cold_start` | 932.8 ms | 874.0 ms | `[−377.7, +260.3]` | 跨 0，非退化 |
| `hot_run` | 879.3 ms | 907.2 ms | `[+15.7, +40.0]` | **退化**，均值 +27.8 ms |
| `failure_recovery` | 864.0 ms | 888.9 ms | `[+4.2, +45.6]` | **退化**，均值 +24.9 ms |

`goals_p95_not_higher` 亦因此在 `hot_run` 失败。其余 16 个目标机器时间无退化。

## 5. 取得的改善

| 目标 | 改善 | 三条件 |
| --- | --- | --- |
| `verify-the-pipeline-artifacts` | **−6 / −3 token**，`gain=bytes+tokens` | 冷启动 CI `[−6.008, −5.192]` |
| `build-todays-digest` | **−1 token**，`gain=bytes+tokens` | CI `[−1, −1]` |

另有 **10 个目标逐字节相同**，三条件置信区间均为 `[0, 0]`——`read-a-lot-of-mail`、`read-a-thread`、`bind-and-unbind-a-contact`、`find-the-attachment-id`、`build-an-explicit-context-pack`、`produce-the-morning-digest`、`run-the-patrol-window`、`summarize-the-week`、`discover-and-read-a-mail-template`、`prepare-a-draft-for-a-person`、`recover-from-a-mistyped-flag`。

改善存在但微弱：最大 −6 token。契约 §2.6 要求的"至少一项严格改善"达成；用户目标"任何独立功能都更省"**未达成**（14/16 无收益）。

## 6. 未通过项与复验条件

| 未通过项 | 根因 | 复验条件 |
| --- | --- | --- |
| `capability_denominator_ok` | C21/C22/C24 停在真人边界 | 一次真人点击 + 一次真实发送（仅本机邮箱所有者） |
| `tokens_only_decrease` 等 4 项 | 原因 A（+96×2）与原因 B（+39） | 见下 |
| `goals_time_only_decrease` / `goals_p95_not_higher` | 原因 B 同源 | 与原因 B 一并复验 |
| `goals_demonstrate_gain` | 14/16 在范围目标无改善 | 需新一轮往返优化 |
| `token_accounting.complete: false` | 量具只覆盖一个切片 | 需真实模型运行的 usage 统计 |
| 11 个目标 `not_comparable` | 基线不具备该能力 | 换用更近的基线，或接受这些能力无效率证据 |

**原因 A 的两个方向**：保留（+312 B 换最多 7 次往返，盈亏平衡约一次往返），或回退 catalog 那一句只留 skill 契约（harness 同样看不见 skill，等于既无成本也无收益记录）。重跑全量 45 分钟。
**→ 已被 §10 取代**：真实宿主运行表明"最多 7 次往返"从未发生（往返节省 0），成本是 +22.5%，
因此这一行不再是二选一，而是**应当回退**。

**原因 B 建议保留**：它以 39 token 和 25 ms 换掉一个错误且误导的 `retryable: true`。

## 7. 本报告不回答的问题

本量具的场景脚本**直接发 argv，从不读 skill**。因此：

- 原因 A 的**收益**（Agent 不再逐页翻）在结构上无法记账，只会记成本。
- 第 19 步的其他往返优化同样无法在此验证。
- 端到端 token 的 7 类主要成本（模型回合、工具定义注入、缓存计费）完全不在测量范围内。

要关闭这些，只能靠**真实宿主的 trace**（验收契约 §8、§22），不是这个 harness。

## 8. 附带发现：发现路径的载荷地板（未通过项之外的问题）

调查 §3 原因 A 时顺带量了整个 scoped help 面。这是本报告里**唯一一处量具失灵之外的产品问题**，且规模比原因 A 大一个量级。

### 8.1 4,096 B 上限只在一个命令上被断言

`test/cli-machine-help.test.js:33` 断言 `query search` 的 scoped help 小于 4,096 B。原始探针实测全表面 **107 个 scoped help 载荷**：

| 指标 | 值 |
| --- | --- |
| 载荷数 | 107 |
| 中位数 | 1,338 B |
| **≥ 4,096 B 的** | **6 个** |
| 全部读完的总量 | **181,250 B**（约 45,000 token） |

超限的 6 个，**包含发送路径上最常用的三个**：

| 载荷 | 字节 |
| --- | --- |
| `draft create` | **5,838** |
| `draft prepare` | **5,610** |
| `draft revise` | **5,535** |
| `draft send` | 4,760 |
| `knowledge revise` | 4,662 |
| `knowledge create` | 4,624 |

上限本身没有被违反——**断言被写在了唯一一处**。这与夹具漂移是同一类：看起来被守住的约束，实际只在一个采样点上生效。

### 8.1a 上限已变成真约束

`test/cli-machine-help.test.js` 新增一条测试，遍历**全部** scoped help 载荷并按同一 4,096 B 天花板判定，附带一张**棘轮表**记录当前 6 个超限者的实测字节：

- 出现第 7 个超限命令 → 测试失败并点名；
- 已记录者**不得再长大** → 载荷地板不会继续下沉；
- 已记录者若掉回天花板以下 → 测试失败，要求从表中移除 → **裁剪会被记录，而不是被忘掉**。

反向对照已实测：把 `draft create` 的记录值临时改成 100，测试报 `draft create help is 5906 bytes, over its 100 byte ceiling -- a recorded payload may not grow`。

**按组目录可达的载荷是 73 个，不是 107。** 两者差异来自枚举口径：107 来自原始探针，73 是本测试经 `help <组>` 的 `subcommands` 列表可达的范围。定性结论在两个口径下完全一致（6 个超限、发送路径最重、上限原本只写在一处），本测试采用 73 这个可复现的口径。

**脱敏的代价，如实记下**：本轮把 `src/cli/command-schemas.js` 示例里的真实姓名替换为占位身份后，`draft create` 从 5,838 B 涨到 **5,906 B**（+68 B，一条子命令说明在 scoped help 里渲染 3 次）。`draft prepare` 5,610 → 5,626、`draft revise` 5,535 → 5,563同理。**这是隐私修复的真实小成本，不是测量误差**，已并入棘轮表基线。

### 8.2 超限的来源是两项重复内容

| 载荷 | `input_schema` | `subcommands` | `examples` | 去掉 schema 后 |
| --- | --- | --- | --- | --- |
| `draft create` | 2,171 B (37%) | 1,772 B (30%) | 847 B | 3,667 B |
| `draft prepare` | 2,220 B (40%) | 1,772 B (32%) | 374 B | 3,390 B |
| `knowledge create` | 2,542 B (55%) | 624 B | 573 B | 2,082 B |

两项都不是 scoped help 独有的信息：

- **`input_schema`** 由 `schema <命令> <子命令>` 单独提供（`schema draft create` = 3,587 B）。同一份契约，help 比 schema 还大 63%。
- **`subcommands`** 是同组兄弟列表，与 `help <组>` 中的那份**逐字节相同**，而后者便宜得多。

### 8.3 为什么没有直接改

两项都有取舍，不是纯缺陷：

- 去掉 `input_schema` 会改变 `--help` 的契约内容。Skill 目前把 `--help` 与 `schema` 当作同一契约的两个来源（"首次构造某类输入……才查该命令的 `--help` / `schema`"），只读 help 的 Agent 将不再拿到输入契约。**发送路径的输入契约是安全相关**，不擅自改。
- 去掉兄弟子命令列表就是 §3 原因 A 同款的取舍：省 1,772 B，少一个"还能做什么"的入口。

### 8.4 可选项

| 方案 | 收益 | 代价 |
| --- | --- | --- |
| **A. 只扩断言** — 已按棘轮形式落地（`f458f3f`） | 约束真正生效，且不再恶化 | 不立即失败；裁剪后需手工更新表（测试会强制更新） |
| **B. scoped help 去重** — **已采用（2026-11-05）**：scoped help 不再内联 `input_schema`，改发 `input_schema_command` | 发送路径每次省 2,171–5,210 B；全部 73 个可达载荷落到 4,096 B 以内 | 改变了 `--help` 的载荷内容：输入字段契约改由 `schema` 单点提供，Skill 文案已同步 |
| **C. 只裁兄弟列表** | 发送路径每次省 1,772 B | 与原因 A 同款取舍；B 落地后已无必要 |
| **D. 暂不动** | 无 | 载荷继续超限（棘轮已保证不再长大） |

**B 落地后的实测**（`--agent-json`，含信封）：`pipeline analysis-submit` 7,187 → 2,039 B、`knowledge write` 16,646 → 2,109 B、`draft create` 5,906 → 3,544 B、`draft prepare` 5,626 → 3,216 B、`draft revise` 5,563 → 3,036 B。棘轮表因此清空，测试对全量载荷逐一按 4,096 B 判定。

**指针是承诺，不是省字。** `input_schema_command` 由 scoped help 直接给出可执行命令；`test/cli-machine-help.test.js` 会解析并实际调用它，确认 `schema` 仍返回同一份 `input_schema`——指针失效即失败，因此这次"变小"没有把契约变薄。

这项与 §3 原因 A 是**同一类问题的不同量级**：原因 A 是 312 B，这一项在发送路径上是 2,171 B。

**A 落地后，待你拍板的其实只剩 B / C / D 三选一**：是否真的裁掉 `input_schema` 或兄弟列表。棘轮保证了"不裁"也不会变差，所以这个决定不再有"拖一天就多烂一点"的代价。

## 9. 修正：一处让 C24 覆盖被高估的空断言（提交 `445fe0e`）

`preview-a-recall-without-touching-the-server` 此前**按关键词搜索**，取回的是一封**入站**邮件。于是第 3、4 次调用都被"非外发已发送邮件"这条方向守卫拒下，场景从未真正走到批准链，却报告成功。它声称测的是"无批准令牌被拒"，实际测的是"方向不对被拒"。基线的泛化错误掩盖了这点；候选把 `INPUT_INVALID` 显式化之后才暴露。

修法只动量具：搜索改为 `--direction outbound` 并按 `direction` 过滤，断言随之换成三条**能失败**的——

- 目标必须是本机已发送的邮件；
- 预览不得产生远端或破坏性副作用（这一条是该目标名称"without touching the server"的直接兑现）；
- 签发的批准不能被花到另一个请求上（`APPROVAL_CONTENT_MISMATCH`）。

**被删掉的那条断言才是关键。** 它断言"预览回执不得含明文 `approval_token`"——这是**发送侧**的规则（handle 是指针、token 是秘密）。改对目标后它立刻失败：撤回侧确实签发明文 bearer token。查证结果是**断言错了，不是产品错了**：`docs/specs/approval-and-send-boundary.md` §3 明确记录，共享终端无法区分终端后是人还是模型，因此撤回侧按设计签发 token，并**明确不建议**加固。所以断言照搬了错误契约，若保留会因一个刻意的设计而报红。

**对数字的影响**：该目标的调用形态已变（新增一次绑定校验调用），本报告 §3／§5 中这一行的数字在重跑前不可再引。

**是否还有第二例**：查了其余 6 处 `rows[0]` 取行点（`find-mail-by-topic`、`read-a-thread`、`find-the-attachment-id`、`build-an-explicit-context-pack`、`reply-inside-the-original-thread`、`forward-without-breaking-the-thread`）。唯一可能同样"自我一致而无法失败"的是 `read-a-thread` 的 `emails.length === count`——实测种子里该线程恰好只有 36/37/38 三封，`query thread 36` 三封全部取回，夹具正确、断言方向正确，不是空断言。**未发现第二例。**

## 10. 真实宿主运行对本报告的修正（2026-10-02）

§7 写明本报告的量具"直接发 argv，从不读 skill"，因此只能记成本、记不了收益，只能覆盖
端到端 token 的一个切片。真实宿主的第一次筛查运行（`screen-hot-1`，2026-10-01 22:14 →
2026-10-02 01:28，160 次调用、120 条计入计量、60 对配对）补上了其中两件事，也推翻了一件事。

**推翻：`token_accounting.complete: false` 这一限制不再成立。** §1 第 1 条把 token 门禁标为
"未验收"，理由是本量具不测量模型 input/output/reasoning。真实运行里 120 条 run 的
`accounting_status` 全部为 `complete`、`usage_code` 全为 null、`rows_missing_startup: 0`。
**这项限制已由真实运行解除**，§6 对应行的复验条件已满足。

**补上：原因 A 的收益第一次被真实定价，结论是"没有买到"。**
`page-size-chosen-in-one-call` 的 token 判定为 `insufficient_evidence`，均值 **+28.87%**、
95% 区间 `[−130.42%, +188.17%]`——每侧仅 3 对，区间宽到没有任何信息量。但**方向是反的**：
累计 token 旧 33,257,714 → 新 24,959,640（−24.95%），而该用例本身旧侧 280,273、
新侧 343,426（**+22.5%**）。文档预言的"7 次往返降到 1 次"**一次都没出现**；真实失效模式是
模型自写的 python3 过滤器崩溃后把同一条 `query search --limit 30` 重跑三次。

**因此 §6 里"原因 A 的两个方向"需要重新表述**：不是"保留（+312 B 换最多 7 次往返，盈亏平衡
约一次往返）"，而是**这次改动在真实宿主上买到的往返节省为 0，成本为 +22.5%**。回退选项
（catalog 那一句只留 skill 契约）从"可选"升为**应当执行**。

**未推翻、但必须加限定的一条**：整体 `elapsed_ms_p95` −11.22%、`end_to_end_ms_p95` −10.58%
看似改善，但**有 9 个用例在这两个指标上退化**，被整体均值盖住。这正是验收契约第 23 项禁止的
"用整体平均掩盖单项退化"。整体数不得作为通过依据。

**本次运行的所有统计判定都不可引用**，原因不是模型而是量具：三处仪器缺陷（多轮第二轮发成
字面量 `undefined`、未打桩的 `ApiSession` 方法摸到 macOS 钥匙串、以及"结构上测不到的维度"
被当成"没测出来的维度"从而作废全部 120 条 run）已修，详见
`docs/specs/agent-entry-handoff.md` §4b.4 / §4b.6 / §4b.7。修完后的数字以重跑为准。
