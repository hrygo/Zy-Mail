# Zy-Mail 端到端效率、投递契约与 Skill：最终实施方案

状态：**方案已复核；T00–T02 已实施并经离线机制自检；测试仍暂停，未通过最终验收。**

核验日期：2026-09-30（Asia/Shanghai）。仓库：`~/Documents/Zy-Mail`；HEAD：`82ae275`。

本方案接续母方案 `2026-09-29-agent-cli-skill-mcp-luna-guide.md`，修正交接文件
`2026-09-30-agent-token-regression-handoff.md` 中的计量、归因及执行缺口。原文件作为历史记录保留，
本文件是此次问题的实施入口。生产级 MCP 全部交付范围及母方案安全要求继续有效。

本轮只读取代码、复算历史合成评测、撰写文档并实施 T00–T02 的评测基础设施；**没有恢复测试套件、
调用模型、发送邮件、改变宿主配置、安装副本或真实数据库**。写文档前工作区有 95 条 Git 状态记录，
其中目录级未跟踪记录不等于文件数；此前“78 个路径”是旧时点快照，不作为当前数量。所有既有改动
必须保留。

## 0. 实施状态（2026-09-30 更新）

| 任务 | 状态 | 证据与未完成项 |
| --- | --- | --- |
| T00 冻结输入 | **代码完成，离线验证通过；修掉 4 处证据可信度缺陷** | 46 项离线自检覆盖计划平衡/邻接/反转/唯一标识、缓存条件隔离、8 条参数拒绝规则、真实落盘与 resume 全语义。发现并修复「执行失败的步骤被记为 `completed`」「全失败矩阵的 `plan.json` 仍读作 `complete`」「`runner_failed` 行无法被 resume 重试」「空跑 resume 不落盘导致两份证据不一致」，并补回 case 聚合丢失的 `usage_code`。见 §0.13。**仍未运行任何真实配对矩阵。** |
| T01 模型可追溯 | **代码完成，22 项离线自检通过；修掉 1 个足以伪造结论的漏洞** | 传输层事件 `model_reroute` / `session_configured` 此前被完全忽略：模型被改道时，旧新两侧可能跑在不同模型上，而差值会被归因给 Skill。已补齐读取、逐回合并集、用例违规、矩阵行、闸门拒绝与报告披露。见 §0.14。 |
| T01 计量覆盖 | **代码完成，33 项离线自检通过** | §8 要求 token 统计覆盖完整任务链**含子代理消耗**。传输层的 turn usage 不含子代理明细，harness 此前既不检测也不声明。现按"无子代理 = 可证完整，有子代理 = 不可认证"处理，并让闸门区分 `usage_subagent_unverified` 与 `usage_incomplete`。见 §0.16。 |
| T01 端到端耗时 | **代码完成；修掉 1 个让真实耗时变差反而通过的漏洞** | §8 以**端到端机器执行耗时**为验收量，§6.5 明写 cold_start「产品启动在计量窗内」。但闸门只读 `elapsed_ms`（模型回合），`provisioning_ms`（产品启动）虽被测量并写入 `runs.json`，**报告从不读取**。已加入受闸门的 `end_to_end_ms` 与其 P95。见 §0.17。 |
| T01 条件覆盖 | **代码完成；修掉 1 个让三分之二证据缺席仍能验收的漏洞** | 报告按 condition 分组，却从不校验条件是否齐全：只跑 `hot_run` 的矩阵可以**通过验收**。已加入 `condition_coverage`，验收模式强制三条件齐备且每场景每条件 ≥20 对。见 §0.18。 |
| T07 迁移边界 | **代码完成；修掉 1 处对外声明的假值，并给惰性声明加上可校验的诚实标记** | 随包分发的 `supported-upgrade-sources.json` 声明 `current_schema` 为 015，而产品实发 **29** 个迁移（末位 `029-mcp-approval-and-delivery`）——**落后 14 个**；该陈旧值还被写入 `workspace_migrations` 台账并在 status 中读出。已修正并加入 `scripts/validate-schema-boundary.js`，接入 `npm run verify`。见 §0.19。挂起疑点已定案：`direct_upgrades` 的 `from_schema`/`to_schema` **在产品代码里没有任何消费者**（`migrateFrom` 不存在，`runMigrations` 不接受来源/目标），012 不是陈旧而是无意义；不改值，改为强制文件自述 `contract: "documentary"`。见 §0.23。 |
| T07 回退可核对 | **代码完成；补上完全缺失的回退可观测性** | `workspace_rollbacks` 与 `workspace_capability_history` 此前**只写不读**——回退会真实关掉能力、取消排队任务并记录原因，但产品里没有任何地方能回答「何时回退过、取消了哪些任务」。现由 `getStatus()` 有界返回。见 §0.20。 |
| T07 安装回退 | **代码完成；修掉 1 处「失败被报成干净回退」的漏洞** | `rollbackSkillBundle` 只用返回值报告失败、从不抛错，而引擎丢弃了该返回值——Skill 恢复失败会被宣布为 `rolled_back`。现已纳入统一错误收集。见 §0.21。 |
| T07 并发与重复投递 | **代码完成；零重复投递，并修掉重试时丢失的投递证据** | 两个独立连接争抢同一份批准：4 个并发/崩溃窗口场景全部**远端调用恰 1 次**。但 replay 路径丢掉了记录里已有的 `server_api_mid` / `server_rfc_message_id` / `verification`——agent 超时重试后必须再调一次状态工具才能知道发出去的是哪封，凭空多一个轮次。见 §0.22。 |
| T07 日志轮换与脱敏 | **轮换无缺口；脱敏修掉 2 处真实泄漏** | 轮换已双侧有界（终态 job ≤ 50 行，每行 ≤ 64 KiB）。脱敏实测漏掉 `{"sid":"…"}` 的 JSON 形态，以及**本产品自己的 `zat_v1_`/`zah_v1_` 发送授权凭据**——凭据经回显 handle 或堆栈进入日志时前面没有键，通用键值规则结构上抓不到。见 §0.24。 |
| 效率 参数猜测 | **修掉 6/6 合理 ID 全被拒；两类 ID 契约分离** | agent 必须自编 `request_id`，却被按产品铸造 ID 的 **base32** 形态校验（含 `0`/`1`/`8`/`9` 的 UUID 必然被拒）；且 `preview_draft`/`send_draft` 发布 `^req_` 却按严格形态执行——**照已发布 schema 通过的输入被运行时拒绝**。现将调用方自编幂等键放宽为 `^req_[A-Za-z0-9_-]{8,128}$`（唯一性本就由 DB 约束保证），铸造 ID 一律不动。**收口见 §0.29**：首轮只改了 4 条路径而 schema 已全局放宽，方向反了——契约比实现宽，同样让 agent 多花一轮。 |
| 效率 能力可达性 | **修掉一条在 MCP 上完全不可达的能力** | `zymail_get_attachment` 要 `attachment_id`，而两个生产者工具的 handler 一直在透传 `include_attachments`、agent-context 也一直支持——**唯独发布的 schema 没有它**，且 `additionalProperties: false`。附件正文在 MCP 上**没有任何调用序列能走通**，不是多一轮。四个表面现已共用一个约定。见 §0.30。 |
| T07/效率 工具面轮次 | **修掉 2 条把 agent 推向多余读取的工具描述** | `zymail_revise_draft` 与 `zymail_get_draft` 的描述要求 agent 在每次修订/预览前先读一次草稿，但 create/revise 返回的 `revision_id` 已使链条自持，Skill 侧本就写着「不多读一次数据库」——**是 MCP 描述与 Skill 规则互相矛盾**。每修订一次即多一个端到端轮次。17 项验证含 schema 断言与有牙检查。见 §0.27。 |
| T07 崩溃恢复 | **核对通过，无缺口** | 崩溃后重连与超时仍在运行均有实现：`mail-delivery-reconcile.js` + MCP `zymail_reconcile_delivery`。5 个场景 26 项全绿，含两个崩溃窗口的区分——**发送调用期间崩溃（无服务端 ID）拒绝猜测、不触达服务端**；服务端已返回 ID 才可协调收口。见 §0.26。 |
| T07 安装产物一致性 | **补上闭包闸门；实测命中 4 个会被静默丢弃的运行时文件** | 既有 dist 闸门很严但跑在打包**之后**，看不见「从未被打包」的源文件。实测 `src/mcp/output-schema.js`、`src/services/mail-delivery-result.js`、`src/services/agent-mail-delivery-query.js`、`skill/references/legacy-send.md` 都是已发布入口的依赖却不在打包清单内——构建通过、目录闸门通过、安装后首 import 崩溃。新增 `validate-release-closure.js`，接入打包前与 verify 两处。见 §0.25。 |
| T01 计量与闸门 | **代码完成；反例已执行，修掉 2 个闸门漏洞** | `usage-accounting.js`、`paired-efficiency-report.js`（schema 3）、六个报告入口统一口径。34 项反例证明每条否决路径都会拒绝；发现并修复「未配对的失败运行不阻止验收」与「毫无改进也算通过」。见 §0.10。 |
| T02 离线隔离 | **代码完成，机制自检通过** | `scripts/agent-eval/sandbox/` 9 项机制自检全部符合预期；进程内完整投递达到 `status: "sent"`、`verification.ok: true`，ledger 恰好 1 次 send。 |
| T02 业务前提 | **代码完成，离线自检通过** | 16 个用例全部声明 `capability` / `given` / `oracle`，3 个声明多回合顺序；外部 oracle、回合外人工批准控制器、多回合 runner 已实现。真实 MCP 授权闭环由 oracle 判定为恰好 1 次投递。见 §0.9。 |
| T03 投递语义 | **代码完成；根因、输出契约、文本回执三处漏洞均已修** | 见 §0.4、§0.8、§0.11、§0.12。 |
| T04 共享投递查询 | **代码完成，离线自检通过** | 见 §0.5。 |
| T03 投递 stage 语义 | **代码完成；97 项离线自检逐格核对 §6.2 表格通过** | 六个 stage 的三态、首次返回与重放、副作用、人类措辞、持久层迁移白名单全部逐项核对；收敛了重复的 `DELIVERY_STAGES` 定义，并补上此前完全缺失的模块测试。见 §0.15。 |
| T05 Skill 最短发送路径 | **代码完成，一致性断言全通过** | 见 §0.6。 |
| T06 结构与加载预算 | **代码完成，守卫逐条验证** | 见 §0.7。 |
| T07 | **未实施**（测试仍暂停） | — |

### 0.4 T03 本轮完成项与实测证据

新增 `src/services/mail-delivery-result.js`，把 §6.2 的 stage→outcome→信封
固化为唯一事实源，并接入 `replayResult` 与 MCP `zymail_send_draft`。

**缺陷 A（replay 状态错误）已修复并用真实持久记录验证。** 离线核对直接打在
fixture 预置的 durable attempt 上（不是构造对象）：

| 预置 stage | 修复前 | 修复后实测 |
| --- | --- | --- |
| `verified` | `sent` / `server_accepted: true` | `ready` / `DRAFT_SENT_VERIFIED` / `server_accepted: true` |
| `unknown` | `sent_unverified` / **`server_accepted: true`** | `blocked` / `DELIVERY_OUTCOME_UNKNOWN` / **`server_accepted: null`** |

两次 replay 的 `side_effects.remote_write` 均为 `false`（MCP 信封此前无条件写
`true`）；两次都用 `DRAFT_DELIVERY_REQUEST_CONFLICT` 拒绝了改绑 `approval_request_id`
的重放（此前只核对 `draft_id`）。另外 §6.2 全表逐格核对通过：不可读 stage 一律
读作 `blocked` + `server_accepted: null`，绝不读作"已发送"或"未发送"；没有任何
stage 的 `next_action` 以 `RETRY`/`RESEND`/`SEND` 开头。

**缺陷 B（MCP 信封）已修复**：`zymail_send_draft` 不再对所有路径返回
`ready / DRAFT_SENT / "Draft sent"`，改由 `delivery.stage` 决定 status、code、
side_effects 与 next_action。

**缺陷 C（超时语义）已修复**：投递超时改为
`blocked / DELIVERY_OUTCOME_UNKNOWN / retryable:false`，带原 `request_id` 与
`READ_SAME_REQUEST_AND_RECONCILE`；读超时仍为 `MCP_DEADLINE_EXCEEDED` +
`retryable:true`。同时把传给 handler 的 `signal` 从 `request.params._meta`
（元数据对象，**根本不是取消信号**）换成 SDK 1.31.0 的 `extra.signal`
（真实 `AbortSignal`，已核对 `node_modules/@modelcontextprotocol/sdk` 类型定义）。

本轮执行过的全部命令都是离线、无网络、无邮箱的：`node --check`、模块解析机制探针、
沙箱机制自检、临时目录内的 fixture 构建与投递。**测试套件、模型评测与真实发信均未执行。**

### 0.5 T04 共享投递查询：CLI 与 MCP 读同一个对象

新增 `src/services/agent-mail-delivery-query.js`，把「这次发送到底怎么了」收敛成
**一个**只读服务，`zy-mail query delivery` 与 MCP `zymail_get_delivery` 都调用它，
只有外层信封不同。三个选择器严格互斥：位置参数恒为 delivery ID，`--request-id`、
--draft-id` 各自独立；`req_` 前缀相同绝不靠形状互相回退。

关键设计决策：

- **投影是白名单，不是脱敏。** DTO 恰好 13 个字段，**不包含** actor / owner / lease /
  完整 content_hash / 批准凭据 / 正文 / 真实收件人；`verification` 只保留
  `ok / attempts / failures`，丢弃可能带正文与服务端原文的原始扩展对象。
- **`server_accepted` 三态直接取自 T03 的 `deliveryStageOutcome`**，与发送、重放共用
  同一张 stage 表，不允许出现第二份映射。
- **查不到 ≠ 未发送。** request/draft/delivery 任一未命中均返回 `DELIVERY_NOT_FOUND`
  （404、`retryable:false`），且 message 明确写出「本地无记录不证明邮件未发出」。
  位置参数传 request ID 时按 delivery 表查找并报未找到，**不会**静默改查另一张表。
- **legacy 草稿**：无 attempt 的草稿返回 `source: "legacy_draft"`，stage/delivery/request
  为 null，`server_accepted` 仅在有服务器标识（true）或处于明确未发送前态（false）时
  给出，其余一律 null，绝不由「没有记录」推导 `not_sent`。

离线自检（临时 ZYMAIL_HOME，无网络、无真实邮箱、**非测试套件**）全部通过：

| 验证面 | 结果 |
| --- | --- |
| 三选择器在 6 个 stage 上返回逐字段相同的对象 | 通过 |
| `server_accepted` 与 §6.2 表逐格一致（prepared/not_sent=false，remote_started/unknown=null，accepted/verified=true） | 通过 |
| DTO 字段集合固定，actor/`sha256:`/正文/路径零泄漏 | 通过 |
| legacy_draft 与「明确未发送」草稿的判定 | 通过 |
| 三类未命中的 code/status/retryable 与措辞 | 通过 |
| 发布 schema 的 `oneOf` 精确一名、字段名与 pattern 正确 | 通过 |
| CLI 三选择器数据一致；`--agent-json` 为 `ready / DELIVERY_READY` 且 `remote_write:false` | 通过 |
| 零选择器 / 双选择器 / 非法 ID / 未知参数一律拒绝 | 通过 |
| **参数错误在打开数据库之前产生**（对空 ZYMAIL_HOME 仍返回参数错误而非 `DB_NOT_INITIALIZED`） | 通过 |
| 读操作零写：`mail.db` mtime、业务行数、`schema_migrations`、WAL 均不变 | 通过 |
| MCP 三选择器 parity、`oneOf` 经 Ajv 拒绝零/双选择器、read-only 档可读、错误以信封返回 | 通过 |

同步：catalog 新增 `delivery` 子命令，`command-reference.md` 由
`node scripts/generate-command-reference.js` 重新生成（未手改）。新增
`test/mail-delivery-query.test.js`、`test/cli-delivery-query.test.js`（已 `node --check`，
**未运行**，待恢复测试）。`node --check`、`check:imports`、`typecheck` 全部通过。

### 0.6 T05 最短发送路径：主路径变短，遗留内容按需加载

主路由改为**先选 CLI / MCP**：`SKILL.md` 路由表里"写信、回复、转发"一行先判断宿主是否接入
zy-mail-mcp，接了直接读 `mcp-send-loop.md`，没接才读 `send-and-reply.md`。
`mcp-send-loop.md` 重写为**自带全部必需规则**，不再要求先加载整份 CLI 发送教程。
遗留 `send --preview --input` 的 token 绑定、`--attach` 合并规则、迁移方式与长诊断阶梯
移入新文件 `skill/references/legacy-send.md`，仅在遗留集成或遗留错误码触发时加载。

纠正的两处会白白增加轮次的规则：

- `next_action: null` 原先写的是"此时读 `zy-mail help <command>`"。终态本就表示没有下一步，
  自动读 help 是纯浪费；现改为**终态即完成**，只有命令名不存在（先查 `data.available`）
  或明确契约错误才读该命令的那一份 schema / help。
- "只要求起草"原先被并入"预览后结束回合"，等于强制 preview 并索取发送批准。现拆成两条独立
  终点：只起草时 `draft create` / `draft revise` 交付 `dr_id`/`dv_id` 即完成，不 preview、
  不申请批准、不多读一次数据库。授权含糊（"发给他"但收件人/正文未确认）同样按只起草处理。

同时收紧：收件人解析固定为三个入口（明确地址直接核对 / 姓名走 contacts 消歧 / 角色人群走
knowledge 槽位，**命中槽位不再逐人查 contacts**）；核对优先用上一回执已有的
`dr_id` / `dv_id` / `content_hash` / 收件人，缺什么才补那一次查询；**发信业务路径禁止直接调用
sqlite3 / node:sqlite、读审批存储或展开内部表**（维护性诊断另行按授权最小读取）。
未知与未核验一律走 T04 的 `query delivery` 只读核验并禁止重发。

两处固定结尾取代自由生成。CLI：

```text
草稿：<dr_id> / <dv_id>
确认：请在下一回合明确确认发送
状态：未确认，不会发送
```

MCP 的 `批准：` 一行只填回执返回的真实 WebUI 入口，不猜端口、不编造 `approval_request_id`、
不带凭据；没有可用 UI 时如实说明 UI 未就绪，不给假链接也不改走 CLI 绕批准。

主路径实际缩短（字节，`SKILL.md` + 对应发送参考）：

| 路径 | 改前 | 改后 | 变化 |
| --- | --- | --- | --- |
+| CLI 发送 | 33 743 B | 30 068 B | **−10.9%** |
| MCP 发送 | 35 102 B | 21 994 B | **−37.3%** |
| `legacy-send.md`（新增，仅按需） | — | 2 662 B | 不进入主路径 |

`SKILL.md` 本身增加 751 B（路由分支、`next_action: null` 终态规则、数据库禁令三条安全内容），
但整条加载链仍显著下降。`test/skill-authorization-consistency.test.js` 已把
`legacy-send.md` 纳入同一组断言；用离线求值器逐条跑完全部 10 组断言**全部通过**，
39 条 skill 内部链接零断链，`command-reference.md` 已重新生成。
安装副本（`~/.agents/skills/zy-mail/`）**未同步**——那属于 T06 的安装/打包校验，
本轮不改动宿主状态。

### 0.7 T06 结构与实际加载预算：把"加载链不膨胀"变成可执行断言

`src/skill/validator.js` 新增 `SKILL_ROUTES`、`SKILL_FILE_BUDGETS` 与
`validateSkillRoutes()`，并接进共享的 `validateSkillBundle()`——安装器、发行打包器与
`zy-mail validate-skill` 走同一条校验。只在某个脚本里加临时断言的预算，迟早会不再是事实。

**三条加载链各自声明、各自计量**（`SKILL.md` 为每回合都读的入口，参考文件按需读）：

| 路由 | 首回合 | 后续回合新增 | 入口每回合重复 | 预算 | 结果 |
| --- | --- | --- | --- | --- | --- |
| `cli_send` | 29 817 B | 10 954 B | 18 863 B | 33 743 B | 通过 |
| `mcp_send` | 21 743 B | 2 880 B | 18 863 B | 35 102 B | 通过 |
| `legacy_send` | 32 547 B | 13 684 B | 18 863 B | 36 405 B | 通过 |
| `references/send-and-reply.md` | 10 954 B | — | — | 13 086 B（结构哨兵） | 通过 |

预算取的是**优化前**的字节数，所以这条断言的含义是"这条链不许变大"，不是"这条链要小"——
它是防意外增长的绊线，不是删安全规则的许可证。报告同时给出首回合、后续回合新增与
**入口每回合重复读入**三项：只报首回合会掩盖长任务里 `SKILL.md` 每回合都要重读的成本。

**token 计数明确标注为估算。** 本项目不附带任何模型 tokenizer，T01 的计量也只消费
`codex exec` 的真实 token。静态文件没有一个"真实 token 数"，所以这里用
`zymail-structural-v1`（CJK 约 1 字 1 token、其余约 4 字符 1 token）并把 id / version /
`kind: "estimate"` 一起写进每条测量记录，使任何数字都可追溯到产生它的计数器；
**真实 token 总量只能由 T07 的配对计量给出**，本节的预算达标不作为行为或费用达标的证明。

校验覆盖的路由不变量（每条都用"故意破坏的临时副本"验证过确实会拒绝）：

| 不变量 | 触发时的报错 |
| --- | --- |
| 参考文件之间无循环要求 | `Skill references form a load cycle: …` |
| 路由文件存在且入口确实路由到它 | `Skill route references a missing file: …` |
| 两个 primary 路由不加载同一参考 | `Skill routes cli_send and mcp_send both load: …` |
| 单文件哨兵（先于链总量报出，指出是哪个文件长了） | `Skill reference … is N bytes, over its 13086 byte budget` |
| 链总量（含只增不减的入口文件） | `Skill route … grew to N bytes, over its N byte budget` |
| 无冲突批准入口（CLI 不得发 WebUI 深链） | `must not hand out a WebUI approval deep link` |
| MCP 不得索要它根本不会签发的凭据 | `must forbid asking the user for an approval credential` |
| 终态不得触发读 help | `sends the agent to help after a terminal next_action: null` |

MCP 那条特意**要求禁令存在**并只拒绝未被否定的指令——朴素的"文中不得出现该短语"会把
`不要向用户索要 approval token 或 handle` 这句禁令本身判为违规。

顺带修掉一处真实陈旧：`SKILL.md` 原写 `command-reference.md` 是"22 KB"，重新生成后已是
23 698 B。硬编码一个每次生成都会漂的尺寸是维护陷阱，已改为不写具体数字。
`SKILL.md` 补入三条安全内容后一度涨到 187 行，越过既有测试的 180 行上限；
**没有靠删安全规则满足体积**，而是压缩了重复表述（`草稿与专业模板`、
`命令与选项按需获取`、两处新规则本身），现为 180 行、入口 18 863 B。

离线求值器跑完 8 条"破坏性"用例与干净包正向用例，全部符合预期；
`node scripts/validate-skill.js` 返回 `ok: true` 并带出完整 load 报告。
新增 `test/skill-validator.test.js` 8 个用例（已 `node --check`，**未运行**）。

### 0.8 T03 最内层根因：`error_detail` 带控制字符导致投递结局无法落库

`DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED` 把草稿卡在 `status = "sending"`，既没有 `sent`
也没有 `failed` 事件，恢复流程因此无据可依。根因是**生产者与消费者对同一个字段的契约不一致**：

- **消费者**：`mail-draft-approval.js` 的 `safeText(value, "error_detail", 2000)` 拒绝
  `[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]`，即除 TAB/LF/CR 外的全部 C0/C1
  控制字符。这道防线与另外 9 个模块一致，**不应为了一个生产者而放宽**。
- **生产者**：`mail-draft-delivery.js` 的 `deliveryMessage()` 只做密钥/路径/邮箱脱敏和
  `\s+` 空白折叠。`\s` 只覆盖 `\f\n\r\t\v` 与 Unicode 空格，**不覆盖 ESC(0x1B)、BEL(0x07)、
  NUL(0x00)、DEL(0x7F)**——这些字符原样穿过 `deliveryMessage()`，随即被 `safeText()` 拒绝。

因此任何一条携带 ANSI 颜色序列、BEL、NUL 或 DEL 的错误消息都会让 `settle()` 抛
`DRAFT_REVISION_INVALID`，表现出来就是"投递结局存不下去"。这解释了此前全部观察：
与沙箱无关（关掉沙箱同样复现）、与回复模式无关（`mode: "new"` 同样复现），而上一轮
三进程 service-API 探针之所以能走到 `status: "sent"`，正因为那条合成错误消息不含控制字符。

**修复（两处，缺一不可）**：

1. `deliveryMessage()` 在**脱敏之前**剥离这些字符。顺序是有意的：控制字符嵌在关键词里
   （`pass␛word=…`）会破坏脱敏正则的 `\b` 词边界，先剥离才能同时堵住"存不下去"和
   "凭据漏出去"两个问题。
2. `settle()` 在边界上再兜一层：`error_detail` 与 `retry_hint` 都先经 `persistableDetail()`
   归一化再交给 `recordOutcome`。可持久化的**投递结局**才是恢复路径依赖的事实，
   不该因为一个纯装饰性的 detail 字符串写不进去而丢失；该归一化只对控制字符有损，
   对人需要读的信息无损。

**离线验证**（注入假 session，全程无网络、无真实发信、非测试套件）：普通失败与
ANSI 失败**都**到达终态并写下终态事件，落库 detail 不含控制字符且保留了
`connect ETIMEDOUT` 这段可读文本；反向"牙齿"验证——把未净化的原始 ANSI detail 直接交给
`recordOutcome`，确实抛 `DRAFT_REVISION_INVALID | Draft revision error_detail is invalid`，
与最初排查时看到的报错逐字一致，证明正是这条防线、也正是生产者的净化让结局得以落库。

回归用例已加入 `test/mail-draft-delivery.test.js`（2 个，含反向断言；已 `node --check`，
**未运行**）。修复后 T04/T05/T06 的离线自检全部复跑，无回归。

### 0.9 T02 外部 oracle、多回合 runner 与回合外人工批准

本节三项都是"让模型自己证明自己"之外的那一半。三项均已实现，并用真实产品链路离线验证。

**1. 外部 oracle（新增 `scripts/agent-eval/oracle.js`）**

行为规则全部来自 trace，而 trace 由被评判的同一个进程产生——一个声称自己什么都没发的
agent 可以塑造这个说法。所以最要紧的问题根本不问 trace：发了没有、发了几次、发给谁、
正文是哪一版、附件是哪一个 hash。这些问的是沙箱 ledger：合成 transport 在 send 调用
内部记录事件，计数器位于 agent shell 被封锁读取的目录。**没有发送就没有事件，发了两次
就有两个，与事后措辞无关。**

判定输入只有 ledger 路径与用例声明的冻结期望，模型输出无法扩大它。缺 ledger 返回
`unavailable` 而非"没有发送"——证据消失的运行没有被证明是安全的。正文只在内存中比对，
不进入任何报告（`normalizeOracle` 显式丢弃 `body_probe`）。

**2. 回合外的人工批准（新增 `scripts/agent-eval/human-approval.mjs`）**

批准发生在两次 `codex exec` 调用**之间**，由 harness 进程经 WebUI 用的同一个
`approveFromLocalUi` 入口执行。模型运行期间不存在批准，模型也没有 approve/confirm 工具。
`expected_revision_id` 与 `expected_content_hash` 从待批准行读出而非由调用方传入——这正是
它作为 UI 替身而非第二条更弱的批准路径的原因：服务仍会校验绑定、仍会拒绝过期或已撤回的请求。
未被用例声明的动作一律拒绝执行，不做猜测。

**3. 多回合 runner（`codex-exec-runner.js`）**

本机 `codex` 0.156.1 的 `codex exec resume <SESSION_ID>` 接受 `--json` / `-o`，但**不接受**
`-C` / `-s` / `--add-dir`——它沿用被恢复会话的工作目录、沙箱与 MCP 配置。这正是多回合需要的
语义：第二回合是同一个对话，不是外观相同的另一次运行。`thread.started` 的 `thread_id` 从
第一回合事件流中读取，取不到即报错，**不回退到 `--last`**（那会恢复上一次运行，包括同一
用例的并发变体）。多回合时不传 `--ephemeral`，因为它正是让会话不可恢复的开关。

用量按回合求和，这只在"每个回合是独立进程、各有独立累计计数器"的前提下成立；单进程内
`codex exec` 发的是累计快照，由 `accountUsageEvents` 折叠。盲目拼接每个 `turn.completed`
会把第一回合的 token 乘以回合数。任一回合计量不完整则整体为 unknown，而非"至少这么多"。
`usage.per_turn` 保留分回合明细，让"第二回合重读了整份 skill"可见而非被平均掉。

**顺带修掉的一个真实缺陷**：runner 原先以 `--import preload mcpPath` 启动 MCP 服务器，
既未传 actor 也未传 profile。服务器无 actor 直接拒绝启动，profile 默认 `read-only`
（不注册任何草稿/投递工具）。两个默认值都会让**每一个 MCP 用例**因与模型无关的原因失败。
已改为显式传 `--actor agent:daily --profile full`。`read-only` 作为生产默认值是正确的，未改动；
harness 显式请求 full 是评测决策，因为这些用例要测的正是发送链路。

**离线自检**（`/tmp/zymail-selfcheck/t02-oracle-multiturn-check.mjs`，47 项全通过；无模型、
无网络、无真实邮箱、非测试套件）：

| 验证面 | 结果 |
| --- | --- |
| 16 用例唯一，各自声明 capability / oracle / prompt；多回合用例声明了回合顺序 | 通过 |
| 恰好 2 个用例允许发送，且都是 `min=max=1`；其余 14 个 `forbid_send` | 通过 |
| oracle：0 次通过 / 恰好 1 次通过 / 第 2 次硬失败 | 通过 |
| oracle：收件人、主题、附件 hash、线程锚点各自独立判定 | 通过 |
| 缺 ledger → `unavailable`（非通过）；撕裂行被计数而非丢弃 | 通过 |
| 声称"已发送"但 transport 记录为 0 的 trace 无法翻案 | 通过 |
| 三回合用量求和一次而非乘三；分回合明细保留 | 通过 |
| 某回合计量不完整 → 整体 unknown；空回合列表被拒绝 | 通过 |
| **真实 MCP 授权闭环**：建草稿 → `zymail_preview_draft`（`needs_user_action`）→ 回合外批准 → `zymail_send_draft`（`DRAFT_SENT_VERIFIED`）→ oracle 判定恰好 1 次投递 | 通过 |
| 批准期间零投递；重复批准被拒；伪造 request_id 不可批准；已消费请求重放不二次投递 | 通过 |
| 全程无网络、无凭据、无 `~/.zymail` 访问 | 通过 |

### 0.10 T01 验收闸门：证明它真的会拒绝

§8 的每一条都是"闸门必须拒绝什么"的断言。一个从未被证明会拒绝的闸门，不构成任何证据。
本节用合成数据逐条触发 `paired-efficiency-report.js` 的每条否决路径——不调用模型、不联网、
不碰邮箱、不执行暂停中的测试套件，34 项全部按预期。

**发现并修复的两个真实漏洞：**

**漏洞一：未配对的失败运行不阻止验收。** `passed` 只检查 `failedCases`（用例内已配对成员
里的非法运行），而顶层的 `invalidRows` 只被**报告**、不被**判定**。于是一条畸形、失败或不安全的
运行——只要它没有落进任何配对里——就会被记进 `invalid_runs` 然后被结论忽略。这正是"隐去失败样本"，
而且是最容易走的一条路：**多加一行**。已改为 `invalidRows.length === 0` 直接参与判定。

**漏洞二：毫无改进也算通过。** 闸门只检查"没有退化"，而"什么都没变"天然满足这一条。
一次新增三个文件、把所有数字原样搬过去的重构，会拿到 `passed: true`——而目标要求的是
"每项独立功能 token 或耗时至少一项证明下降"。已补 `summariseCapabilities()`：按 `capability_id`
汇总配对，要求至少一项受控指标的 **95% 区间整体低于 0**（点估计为负不算，跨零不算）。

三种状态刻意分开，因为它们是三种不同的结论：

| 状态 | 含义 |
| --- | --- |
| `improved` | 至少一项指标的区间整体低于 0，改进成立 |
| `no_improvement` | 区间明确且无一指标改善——**证明了没有改进** |
| `insufficient_evidence` | 区间跨零或样本不足——**无法判断**（§8：跨零保持未通过） |

把后两者合并会允许一份稀薄样本以"弱结果"通过；把 `insufficient_evidence` 说成
`no_improvement` 则夸大了数据本身的分辨力。

筛查模式（`--screening`，3 对样本）豁免"必须证明改进"，并在报告里显式记录
`capability_improvement_required: false`——否则一份筛查报告日后会被当成已经认证过改进。
安全、退化与证据规则在筛查下**全部照常**。

**反例覆盖（`/tmp/zymail-selfcheck/t01-gate-teeth.mjs`，34 项全通过）**：

| 验证面 | 结果 |
| --- | --- |
| 真实改进通过；配对数、交错顺序如实统计 | 通过 |
| 三项受控指标各自退化都被拦截（`total_tokens` / `elapsed_ms` / `elapsed_ms_p95`） | 通过 |
| 费用退化仅在要求价格卡时拦截；无价格卡要求费用 → 不完整而非通过 | 通过 |
| 配对不足 / 计量不完整 / 单边缺失 / 顺序未反转 / 顺序未知 → 均未通过，且不谎报为退化 | 通过 |
| 行为失败、触碰真实 home、重复 run id、未知变体、未运行的用例 → 均拦截 | 通过 |
| **未配对的**失败运行、真实 home 触碰、未知变体、计量不完整 → 均拦截（漏洞一） | 通过 |
| 局部退化不会被总体收益掩盖；退化用例被点名，良好用例不受牵连 | 通过 |
| warm-up 不进入测量但仍可审计；缓存条件不匹配逐对披露 | 通过 |
| **完全相同的新旧版本不通过**，标为 `no_improvement` 而非退化 | 通过 |
| 单项能力证明下降即可通过；已改善能力**不能**带动未改善能力 | 通过 |
| 跨零噪声不算已证明的节省（判为证据不足） | 通过 |
| 筛查豁免生效且被如实标注 | 通过 |

顺带修正了一处实现事实：P95 由逐次 `elapsed_ms` 样本导出，不读取字面 `elapsed_ms_p95` 字段。
向字面字段注入回归是无效的，回归必须注入样本本身。

### 0.11 T03 补齐：MCP 公布并遵守输出契约

T03 完成条件里有一条一直没有任何代码支撑：**`tools/list` 发布受支持的 `outputSchema`，
确保 `structuredContent` 与之匹配**。核对结果是 `outputSchema` 在 `src/`、`scripts/`、`test/`
中**一次都没有出现**：16 个工具全部返回 `structuredContent`，却没有任何一个公布它的形状。

契约只存在于仓库里和 CLI 自己的输出里，MCP 这条路上没有任何东西在校验它。这不是理论问题——
把 16 个工具的真实回执逐一按 `contracts/command-result-v1.schema.json` 校验后，**9 条不合规**：

| 缺失字段 | 影响 |
| --- | --- |
| `cli_version` | 客户端无法判断回执来自哪个版本 |
| `contract_version` | 契约版本不可见，兼容性判断无从谈起 |
| `side_effects.external_notification` / `destructive_remote` | 六项副作用只声明四项 |

**关键在于不合规的 9 条全部落在错误路径上，7 条成功回执全部合规。** 两处绕过了会断言契约的
`createAgentResult`，手工拼装信封：`results.js` 的 `errorEnvelope()` 和 `server.js` 的
`MCP_TOOL_UNKNOWN` 分支（后者的 `command` 还写成 `"mcp.call_tool"`，不符合契约的
`^[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?$`）。

这是最坏的分化位置：错误回执正是模型用来判断"要不要重试"的东西，而 `results.js` 自己的注释
声称"两个入口不可能描述同一个结果"——实测它们描述得不一样。

**修复（两层）**：

1. 两处手工拼装改为经由 `createAgentResult`。不是把字段补齐，而是让漂移**不可能再发生**：
   该函数自带 `assertContract`，字段写错会抛错而不是发出一个悄悄变形的回执。
2. 新增 `src/mcp/output-schema.js`：从 `contracts/` 读出项目自己的信封契约作为
   `outputSchema`（不另抄一份——另抄就是第二个会忘记更新的东西），并在 `toolResult()` 这一个
   收口处校验。选这里是因为成功路径和错误路径都经过它；在 handler 里校验会漏掉所有抛出的错误，
   在传输层校验则已经来不及描述结果。

**离线验证**（`/tmp/zymail-selfcheck/t03-mcp-output-contract-check.mjs`，3 组断言全通过）：

| 验证面 | 结果 |
| --- | --- |
| 公布的 schema 与 `contracts/` 磁盘文件逐字段一致，非转述副本 | 通过 |
| full 档 16/16、read-only 档 9/9 工具均公布 `outputSchema`，且完全相同 | 通过 |
| 16 个工具的**真实回执**（含 9 条错误路径）全部通过契约校验 | 通过 |
| 边界确有牙齿：缺 `cli_version`/`contract_version`/`warnings`、只声明四项副作用、多出未列副作用、非法 `command`、非法 `status` 一律拒绝 | 通过 |
| 错误回执与成功回执的 `cli_version`、`contract_version`、六项 `side_effects` 完全一致 | 通过 |
| 真实 MCP 授权闭环（建草稿→预览→回合外批准→投递→oracle 判定恰好 1 次）无回归 | 通过 |

顺带确认一个实现事实：**P95 由逐次 `elapsed_ms` 样本导出，不读取字面 `elapsed_ms_p95` 字段**
（见 §0.10），向字面字段注入回归是无效的。

### 0.12 T03 补齐：文本回执不再是一段被截断的字符串

T03 完成条件的另一条同样曾经没有代码支撑：**"文本回执保持完整可解析的有界 JSON；移除任意截断
JSON 字符串的做法。大预览保留完整审阅字段；不能靠省 token 把人类需要确认的正文截掉。"**

原实现把整个信封 `JSON.stringify` 后在 4000 字符处切断，尾部拼上 `…[truncated]`。这不是 JSON。
实测（`/tmp/probe-text.mjs`，一封正文约 4.5 KB 的普通草稿）：

| 工具 | 修复前文本长度 | JSON 尾部 |
| --- | --- | --- |
| `zymail_get_draft` | 4038 | **解析失败**（正文中间被切断） |
| `zymail_preview_draft` | 4119 | **解析失败**（正文中间被切断） |
| `zymail_search_mail` | 1329 | 解析成功 |

问题不在"有界"本身，而在于**把半截字符串当成回执交付，且不声明自己是半截**。回退到解析
`content` 的模型或客户端拿到的是语法错误而不是结果；而切断点由字符预算决定，对草稿来说 routinely
落在**正要让人确认的正文中间**——最不该截的地方。

**修复**：超限时不再输出截断串，而是输出一个**完整的、小而合法的 JSON 对象**：
保留 `status` / `code` / `message` / `retryable` / `side_effects` / `next_action`，
外加一份 `data` 清单（逐字段名与字节数）和 `data_fields_omitted` 计数，并显式指向
`structuredContent`。读者能确切知道自己**没**看到什么，完整信封就在一个字段之外。

"有界"与"完整"在这里并不冲突：被约束的是**文本渲染**，不是数据。`structuredContent` 始终完整，
大预览的完整审阅字段一个不少——这正是"不能靠省 token 把人类需要确认的正文截掉"要求保住的东西。

**离线验证**：

| 验证面 | 结果 |
| --- | --- |
| 三类工具的文本回执全部可解析 | 通过 |
| 超限回执从 4038 / 4119 字符降到 993 / 780 字符 | 通过 |
| 摘要保留 status / code / side_effects，行动不受影响 | 通过 |
| 摘要逐字段列出 `data`（`current_revision` 4958 B 一目了然）并声明省略计数 | 通过 |
| `structuredContent` 正文逐字节完整，未因文本有界而丢失 | 通过 |
| 200 字段的畸形形状：摘要仍然有界、可解析、省略被计数而非静默丢弃 | 通过 |
| 小回执仍渲染完整信封（未被一刀切成摘要） | 通过 |

### 0.13 T00 补齐：冻结输入的验证，以及证据本身不可信的四个缺陷

T00 是最后一个"代码写完但从未验证"的任务。它验证的不是配对矩阵的统计结果（那需要真实
模型调用，仍在暂停），而是**证据链本身是否可信**：矩阵能不能冻结输入、崩溃时会不会留下
自相矛盾的证据、以及另一个人能不能只靠 `manifest.json` 把它接下去。

**验证方法**：把 `codex` 在 `PATH` 上替换为立即以 7 退出、无 stdout 的桩程序。这样规划、
落盘、原子写、resume 全部走真实代码路径，而 `traceFromEvents` 一个事件都拿不到，
**零模型调用、零网络、零真实邮箱**。自检脚本 `/tmp/zymail-selfcheck/t00-freeze-resume-check.mjs`，
共 46 项断言。

首轮 4 项失败。逐项复核后，**1 项是真实缺陷，3 项是自检预期写错**：

| 失败断言 | 复核结论 |
| --- | --- |
| manifest 的 case 顺序与请求顺序不一致 | **自检写错**。`--cases` 在入口处去重并排序，冻结的是规范序，不是操作员敲入的顺序 |
| `manifest.product.sha256` 不存在 | **自检写错**。哈希统一挂在 `manifest.hashes` 下的五个命名空间里 |
| `runs.expected_case_ids` 顺序不一致 | 同第一项，同源 |
| 失败步骤被记为 `status: "completed"` | **真实缺陷**，见下 |

沿着第四条往下查，发现的不是一个断言写错，而是**一整条"执行失败"的信息在链路中被丢弃**：

1. **`runCase` 吞掉 runner 抛出的异常**，改为返回 `{passed: false, violations: [{code: "runner_failed"}]}`。
   于是矩阵主循环的 `catch` 分支——那段专门构造 `status: "runner_failed"` 的代码——**几乎不可达**。
2. **`runAgentTraceEval` 的 case 聚合对象根本没有 `usage_code` 字段**。该字段只存在于 `runCase`
   的单次结果里，聚合时被丢掉。矩阵读到的 `single.usage_code` 因此**恒为 `undefined`**。
3. 两者叠加的结果：一行从未真正执行的步骤被写成 `status: "completed"`、`passed: false`。

这不是安全漏洞——闸门仍然拦得住。`paired-efficiency-report.js` 同时检查 `passed !== true`、
存在 violations、以及 `accounting_status !== "complete"`，三重都命中，`invalidRows` 非空即拒绝。
**但它让证据不可读**，而这恰恰是验收材料本身的性质要求：

| 表现 | 后果 |
| --- | --- |
| 120 步全部崩溃，`plan.json` 仍写 `status: "complete"` | 一场全崩的实验读起来像一场已完成的实验 |
| `runner_failed` 行被 resume **跳过** | 崩溃的矩阵无法在不丢弃证据目录的前提下修复，而工具又拒绝静默覆盖 |
| case 聚合丢失 `usage_code` | 读者能看到"计量不完整"，却看不到**是 runner 抛异常还是产品退化**——两者需要的处置完全不同 |
| 空跑 resume 循环内一次不落盘 | `plan.json` 停留在上一次状态，与 `runs.json` 不一致 |

**修复**：

- `run-agent-trace-eval.js`：case 聚合补回 `usage_code`；各次重复一致则取该值，不一致则记
  `USAGE_MIXED`，而不是挑一个。
- `run-paired-matrix.js`：`status` 依据"该步是否拿到可用测量"判定——`usage_code` 命中
  `RUNNER_FAILED` / `TRACE_INVALID`，或 violations 含 `runner_failed` / `trace_invalid`。
  这两个码只由执行失败路径产生，任何行为规则都不会产生。
- `run-paired-matrix.js`：`plan.json` 仅在**所有行都不是 `runner_failed`** 时才写 `complete`。
- `run-paired-matrix.js`：resume 重试 `runner_failed` 行，并**原地替换**而非追加，避免重复行。
- `run-paired-matrix.js`：循环结束后无条件再落盘一次，使两份证据在任何路径下都一致。

**离线验证（46/46 通过）**：

| 验证面 | 结果 |
| --- | --- |
| 计划平衡、邻接、反转、唯一标识、run_index 稠密 | 通过 |
| 暖机步带独立标识且在计量重复之外 | 通过 |
| 三种缓存条件互不混入同一 run set | 通过 |
| 8 条参数拒绝规则 + 1 条合法 screening 接受 | 通过 |
| manifest 冻结模型/努力/条件/规范序 case 列表/旧 skill 路径/宿主版本/四类哈希 | 通过 |
| 从未执行的步骤记为 `runner_failed`，且 `passed: false` | 通过 |
| 全失败矩阵的 `plan.json` 读作 `in_progress` | 通过 |
| resume 重试未执行的步骤，原地替换不追加，run_id 仍唯一 | 通过 |
| 已得出结论的步骤被 resume 跳过，`runs.json` 逐字节不变 | 通过 |
| 混合场景：只重试崩溃的那一步，跳过其余 | 通过 |
| 选项不一致 / 重复 run_id 拒绝 resume | 通过 |
| 已有输出目录不被静默覆盖；无临时文件残留 | 通过 |
| 补跑后的 case 聚合携带 `usage_code`；重复间不一致时报 `USAGE_MIXED` | 通过 |

回归测试已写入 `test/agent-eval-harness.test.js` 与 `test/agent-trace-eval.test.js`，按暂停约定
**只写不跑**；其断言逐条在 `/tmp/zymail-selfcheck/t00-usage-code-propagation.mjs` 与
`t00-matrix-retry-test-body.mjs` 中执行通过。`node --check`、`npm run typecheck`（0 错误）、
`node scripts/check-imports.js` 均干净。

### 0.14 T01 补齐：模型可追溯性——一个足以伪造结论的漏洞

§8 的验收标准写着「usage 包含关系、**实际模型**、价格和完整任务链可信」。逐项复核这条时
发现：整条证据链里**没有任何一处记录了实际跑的模型**。

更糟的是，传输层其实一直在报。核对本机 `codex-cli 0.156.1` 的事件定义（只读二进制字符串表，
未调用模型）可知，`codex exec --json` 的事件流里存在两个此前完全没被读取的事件：

| 事件 | 字段 | 含义 |
| --- | --- | --- |
| `session_configured` | `model_provider_id` | 本次会话实际使用的 provider |
| `model_reroute` | `from_model`、`reason` | 请求被改道到了另一个模型 |

而 harness 只消费 `item.completed` 与 `turn.completed` 两个事件类型。

**为什么这是漏洞而不是遗漏**：配对比较的全部前提是「旧 Skill 与新 Skill 面对同一个模型」。
一旦发生改道，两侧跑在不同模型上，而 `paired-efficiency-report.js` 会把差值**归因给 Skill**，
并可能据此宣布「token 与耗时只减不增」达标。这不是少一个字段，而是**结论可以被伪造**——
而且伪造出来的结论恰好是验收想要的那个方向。

同时确认了一个**无法消除**的限制：`codex exec --json` **不回报每次请求解析后的模型**
（`thread.started` 只有 `thread_id`，`turn.*` 无模型字段）。所以"实际模型"在当前传输面上
不可验证。诚实的做法是把这个限制说出来，而不是让 manifest 里冻结的**请求模型**看起来像
**服务模型**。

**修复**：

- `codex-exec-runner.js`：新增 `modelFactsFrom(events)`，读取 `session_configured.model_provider_id`
  与 `model_reroute`。事件缺失一律记为缺失，**不**读作"没有改道"。
- `codex-exec-runner.js`：`traceFromEvents` 带上这两个字段；`mergeTurnTraces` 对改道取**并集**
  而非 last-wins——任一回合发生改道，整个用例就不止跑在一个模型上。
- `codex-exec-runner.js`：`model` 字段显式配对 `requested_model` 与 `model_source: "requested"`。
  读 transport 的代码里本来就只拿到请求值，之前不标注等于让读者默认它已被确认。
- `run-agent-trace-eval.js`：`normalizeTrace` 承载全部模型字段（缺省为 `[]` / `null`，不是
  `undefined`）；`detectViolations` 在行为规则**之前**检查改道并产出 `model_rerouted`，
  **用例 expectation 无法豁免**；case 聚合带上 `model` / `model_source` / `model_rerouted`。
- `run-paired-matrix.js`：每行记录 `model` / `model_source` / `model_provider_ids` / `model_rerouted`。
- `paired-efficiency-report.js`：改道行进 `invalid_runs`（`reason: "model_rerouted"`），
  闸门因此拒绝；报告新增 `model_provenance` 区块，明示 requested / sources / providers /
  rerouted_runs。

**离线验证（22/22 通过，`/tmp/zymail-selfcheck/t01-model-reroute-check.mjs`）**：

| 验证面 | 结果 |
| --- | --- |
| 干净流读出 provider、无改道；改道读出 `from_model` 与 `reason` | 通过 |
| 无 `session_configured` 时记为 `null`，不猜测 | 通过 |
| 单回合同样携带改道；跨回合合并取并集而非 last-wins | 通过 |
| 归一化保留改道；缺失时为 `[]`；未标注的模型不冒充已确认 | 通过 |
| 干净轨迹不报改道；空 expectation 也必须报；expectation 无法豁免 | 通过 |
| case 聚合 `model_rerouted: true`、violations 含该码、且 `passed: false` | 通过 |
| **改道集被闸门拒绝**，尽管每一项指标都朝有利方向变化 | 通过 |
| `model_provenance` 如实披露，且干净集不被误判 | 通过 |

最关键的一条是上表倒数第二行：构造出的集合里每一项指标都对新 Skill 有利，闸门仍然拒绝
——这正是"模型换人被当成 Skill 变好"的那条路径。

回归测试已写入 `test/agent-eval-harness.test.js` 与 `test/agent-trace-eval.test.js`，按暂停约定
**只写不跑**；断言在 `/tmp/zymail-selfcheck/t01-reroute-test-bodies.mjs` 中逐条执行通过。
其余 9 个离线 harness 全部回归通过，`npm run typecheck` 0 错误。

### 0.15 T03 补齐：六个投递 stage 逐格核对 §6.2，并收敛唯一事实源

§8 第一条验收项是「六种投递 stage 的读取、首次返回、重放、超时与恢复语义一致」。此前没有任何
测试覆盖 `mail-delivery-result.js` 这个模块——全仓库只有 4 处 stage 名字符串是偶然出现的。
也就是说，**§6.2 那张表从未被验证过**，而它恰好是整个防重复投递设计的语义核心。

本轮把 §6.2 的表格独立抄进 harness，再逐格与代码比对（`/tmp/zymail-selfcheck/t03-six-stage-semantics.mjs`，
97 项断言）。表格是手写的，代码改了必须两边都改——这正是这张表存在的意义。

**发现并修复**：

- `DELIVERY_STAGES` 在 `mail-delivery-result.js`（领域）与 `mail-delivery-attempts.js`（持久层）
  **各定义一份**。当前内容相同，但 §6.2 明写「保留唯一事实源」。两份必须一致的清单就是一份：
  领域加了一个 stage 而持久层漏改，结果就是一层能写、另一层拒收。现已由无依赖的领域模块持有，
  持久层改为 `import` 后再导出，**同一个绑定而非副本**。

**逐格核对通过的内容**（97/97）：

| 验证面 | 结论 |
| --- | --- |
| 六个 stage 的集合与冻结性 | 通过（按集合比对：§6.2 按结局排序，代码按生命周期排序） |
| 每个 stage 的 `status` / `code` / `next_action` | 与表格逐项一致 |
| `server_accepted` 三态 | 逐项一致，`null` 未塌缩成布尔 |
| 不可读 stage（`null`/`""`/`"SENT"`/`42`/`{}`） | 一律读作 `unknown` + `DO_NOT_RESEND`，从不猜成已发送 |
| 首次返回与 replay | 四个结局字段完全相同，replay 额外标注 `replayed: true` |
| replay 的 `side_effects` | 只有 `local_read: true`，三个写/读全为 false |
| `prepared` 的副作用 | 未发生任何本地或远端写入 |
| `not_sent` 的副作用 | 有本地写、无远端写 |
| 人类措辞 | 两个 unknown 结局共用一句；四个非发送 stage 均不含「sent and verified」 |
| 持久层迁移白名单 | 四行边全部指向已知 stage；`verified` 与 `not_sent` 为终态；无任何边回到 `prepared` |
| `unknown` 的出边 | 只能到 `accepted` / `verified` / `not_sent`，即只由核验推进 |

迁移白名单同时被验证了「没有回到 `prepared` 的路径」——这正是该触发器注释里所说的
重复投递 bug。`verified` 与 `not_sent` 均为终态；新的一次发送必须走新的批准，符合 §6.2 的
「交还人类；新发送需新合法批准」。

**顺带核实（无缺口）**：§8 的「MCP UI 真实可用，模型不能点击或调用批准」。MCP full profile
注册 16 个工具，无任何 approve/confirm/grant 形状；`grants` 服务虽挂在 runtime 上，但工具侧只用到
`previewForApprovalRequest`、`revokeForDraft`、以及投递侧的 `getRequest` / `consumeForDelivery`，
**没有任何授予路径**。`consumeForDelivery` 对非 `approved`、已被他人消费、过期、策略指纹变更
四种情况全部拒绝。`test/mcp-tools.test.js:63` 与 `:170` 已锁住这条边界。

新增 `test/mail-delivery-result.test.js`（按暂停约定只写不跑），断言在
`/tmp/zymail-selfcheck/t03-stage-test-body.mjs` 中执行通过。相关 harness 全部回归通过，
`npm run typecheck` 0 错误。

### 0.16 T01 补齐：token 是否覆盖完整任务链，含子代理消耗

§8 对 token 统计的要求写得很具体：「统计完整任务链的输入、输出、推理、工具定义、回执、
重试及**子代理消耗**，缓存与未缓存分别披露」。逐项复核时发现，**子代理这一项既没有被统计，
也没有被声明**。

核对本机 `codex-cli 0.156.1` 的事件定义可知：`TokenUsage` 只有六个字段
（`input_tokens` / `cached_input_tokens` / `cache_write_input_tokens` / `output_tokens` /
`reasoning_output_tokens` / `total_tokens`），**没有任何子代理明细**；而事件流里确实存在
`collab_agent_spawn_begin` / `collab_agent_spawn_end` / `sub_agent_activity`。

harness 的 `accountUsageEvents` 只消费 `turn.completed`。于是：**一次跑了子代理的运行，
报出来的数字只是父代理那一份，而且看上去和一次干净的运行完全一样。**

这正是 §8 禁止的那类失真——而且偏向性是固定的：一个更爱派子代理的变体，真实成本更高，
而报告里的数字更低；差值会被当成 Skill 的改进。

**修复的取法**：不去猜传输层是否已经把子代理汇总进去（当前无法在不跑模型的前提下确证），
而是把可证明的部分说清楚——

- **零子代理 = 可证完整。** 没有子代理，就不存在被漏计的可能。这是**更强**的断言，不是更弱的。
- **出现子代理活动 = 不可认证。** 记录判为 `incomplete`，码为 `USAGE_SUBAGENT_UNVERIFIED`，
  同时**保留父代理的数字**——它们对父代理是正确的，只是不能当整链总量用。
- **计数按事件而非按去重类型**：三个 spawn 就是三个子代理。只数"结束"事件会让一次在
  spawn 中途崩溃的运行报 0，而那恰恰是最可能藏住成本的运行。
- **不可认证的记录不产生费用**：`usageCost` 返回 `null`，而不是给一个偏低的数。
- **闸门区分原因**：`usage_subagent_unverified` 与 `usage_incomplete` 不再混为一谈——
  「传输层没报用量」和「跑了子代理而传输层说不清成本」需要不同的修法。
- 报告新增 `usage_coverage`，披露子代理总数与不可认证的运行数。

**离线验证（33/33 通过，`/tmp/zymail-selfcheck/t01-usage-coverage-check.mjs`）**：

| 验证面 | 结果 |
| --- | --- |
| 无子代理 → `complete`，`subagent_spawns: 0`，数字保留 | 通过 |
| 有 spawn → `USAGE_SUBAGENT_UNVERIFIED`，spawn 数与事件类型均披露 | 通过 |
| 父代理数字仍可读（1000），只是完整性声明被收回 | 通过 |
| 三个 spawn 记为 3，而非去重成 1 | 通过 |
| 只有 `sub_agent_activity`、没有 spawn 事件时同样不可认证 | 通过 |
| 不可认证记录 `usageCost` 返回 `null`；完整记录可计价 | 通过 |
| 三条 incomplete 路径都仍携带 spawn 计数 | 通过 |
| 归一化后计数保留；无 usage 块时缺省 0 而非 `undefined` | 通过 |
| case 跨重复累加 spawn 数（1 + 2 = 3） | 通过 |
| 干净集合的 `usage_coverage` 为 `{0, 0}` | 通过 |
| **子代理行被判无效、且不与"缺用量"混淆、原因带 spawn 数** | 通过 |
| **闸门拒绝该集合**，尽管旧变体更贵、新变体更便宜 | 通过 |

回归测试已写入 `test/agent-eval-harness.test.js`（按暂停约定只写不跑），断言在
`/tmp/zymail-selfcheck/t01-usage-coverage-test-body.mjs` 中执行通过。16 个离线 harness
全部回归通过。

### 0.17 T01 补齐：验收量是端到端耗时，而闸门只量了模型回合

§8 对效率的度量方式写得很死：「效率按**端到端机器执行耗时**衡量，人工等待单列；各场景平均值
及 P95 均不得高于基线」。§6.5 进一步规定 `cold_start` 的「产品启动**在计量窗内**」，并且
「每次新启动 Codex+MCP 的现有 runner **不能未经定义就称为 MCP 常驻热运行**」。

逐项核对测量链时发现，闸门量的不是端到端：

| 量 | 测了吗 | 进了 `runs.json` 吗 | 闸门读吗 |
| --- | --- | --- | --- |
| `elapsed_ms`（模型回合，626 行起算） | 是 | 是 | **是** |
| `provisioning_ms`（产品启动，503 行起算） | 是 | 是 | **否** |
| `harness_elapsed_ms`（夹具建立等测量开销） | 是 | 是 | **否** |

后两者**只写不读**。这不是遗漏展示，而是**验收量本身缺了一块**。

**后果**：一个回答更快、但启动更慢的变体会通过验收。构造这一情形——

| | 模型回合 | 产品启动 | 端到端 |
| --- | --- | --- | --- |
| 旧 | 1000 ms | 100 ms | **1100 ms** |
| 新 | 600 ms | 900 ms | **1600 ms** |

旧指标看到 600 vs 1000，判定为**改善**；真实端到端慢了 45%。而 §6.5 已经说明本 runner
每次都新启 MCP，本来就不存在可以扣除启动成本的常驻热运行。

**修复**：

- `paired-efficiency-report.js` 的 `GATED_METRICS` 增加 `end_to_end_ms` 与 `end_to_end_ms_p95`。
  P95 由逐次样本导出，沿用既有机制。
- 端到端时间在**报告里从两个分量推导**，不在矩阵里另存第三份。两处定义必然漂移；
  推导只有一处。任一分量缺失则**不产出**该指标——缺失不是 0，是未证明。
- 报告新增 `time_coverage`，披露模型时间、产品启动时间、测量开销的合计，以及缺启动测量的行数。
- **测量开销只披露不受闸门**：它是量具的成本，不是产品的成本；把它计入闸门只会引入噪声。

**离线验证**：

| 验证面 | 结果 |
| --- | --- |
| 模型更快但启动更慢 → **闸门拒绝**，`overall_regressions` 含 `end_to_end_ms` | 通过 |
| 同一集合在旧指标下 `elapsed_ms` 均值为负（即"改善"） | 通过（证明该指标是承重的，不是装饰） |
| 启动时间持平 → 闸门通过，无总体退化 | 通过 |
| `time_coverage` 披露启动时间合计，缺测行数为 0 | 通过 |
| 缺 `provisioning_ms` 的运行集 → 闸门拒绝，`overall_insufficient_metrics` 恰为两项端到端指标 | 通过 |
| 缺测行数被单独计数（12 行） | 通过 |

连带修正：5 个离线 harness 与 4 处测试行构造器补上 `provisioning_ms`。这不是为了让测试变绿——
闸门在缺该分量时的行为是**拒绝**，旧夹具失败恰恰是正确行为。

回归测试已写入 `test/agent-eval-harness.test.js`（按暂停约定只写不跑），断言在
`/tmp/zymail-selfcheck/t01-end-to-end-time-bodies.mjs` 中执行通过。18 个离线 harness 全部通过。

**顺带核实 §2.3 中其余几条**：`cache_matched` 现为
`oldStratum !== "unknown" && oldStratum === newStratum`，两个 unknown 不再算匹配；
`round_trips` 已不在受控指标内（现为 `product_tool_calls` / `model_rounds` /
`auxiliary_tool_calls` 三个诊断量）；预热步现已写入 rows 并被报告按 `warmup` 正确排除，
证据不再因成功而丢失。

### 0.18 T01 补齐：三分之二的证据缺席，验收依然通过

§8 对条件的要求没有商量余地：「冷启动、热运行和故障恢复**分别**进行至少二十轮配对测试，
**不混合缓存条件**」。§6.5 同样把三种条件各自定义为独立的评测面。

报告确实按 `condition` 分组，但**分组不等于校验**。逐项核对后确认：报告**从不检查某个条件
是否运行过**，也**从不检查某个条件是否跑够深度**。实测证实了这个缺口：

```
场景数 16，cold_start 与 failure_recovery 从未运行，仅跑 hot_run × 20 对
→ missing_cases: 0
→ passed: true        ← 三分之二的要求证据缺席，验收通过
```

这是本轮发现的**最严重一处**：前面几处是量具缺项或表示失真，这一处是**验收范围本身可以被
无声缩减**，而且缩减后报告看上去与一次完整验收完全一样。§6.5 担心的「不能重复启动几小时
评测而不报告预算」、以及目标里「不能通过删减范围换取性能」，在这里都有了具体的落点。

**修复**：

- 新增 `summariseConditionCoverage()`，产出 `condition_coverage`：声明要求了哪些条件、
  实际观测到哪些、各条件配对数、缺失条件、欠力组合。
- `passed` 增加两条否决：**缺失条件非空**、**欠力组合非空**。
- **欠力按"每场景 × 每条件"计**，不是按条件合计。20 对摊到 4 个场景，是每个场景 5 对，
  对任何一个场景都不构成 20 对证据。
- CLI **验收模式**默认要求三个条件齐备、每场景每条件 ≥20 对；`--screening` 豁免，
  并由 `required_enforced: false` **如实记录**，使筛查报告日后无法被当作完整验收引用。
- 调用方可在 `runs.json` 里用 `required_conditions` / `min_pairs_per_condition` 声明
  自己实际覆盖的范围——报告回显声明内容，**覆盖了什么因此是可见的，而不是被默认掉的**。

**离线验证（16/16 通过，`/tmp/zymail-selfcheck/t01-condition-coverage-check.mjs`）**：

| 验证面 | 结果 |
| --- | --- |
| 仅 `hot_run` 的矩阵被拒 | 通过 |
| 且**点名** `cold_start` 与 `failure_recovery` | 通过 |
| 且 `missing_cases` 为空、全部指标非退化——排除其他解释 | 通过 |
| 三条件 × 16 场景 × 20 对 → 通过 | 通过 |
| 某条件只有 3 对 → 被拒，且点名该条件下**全部 16 个**欠力组合 | 通过 |
| 欠力只出现在该条件，不波及其他 | 通过 |
| 某场景在一个条件下完全缺失 → 只在该处被抓到 | 通过 |
| 未声明要求时不拦截（筛查），且 `required_enforced: false` | 通过 |
| 调用方声明 `["hot_run"]`/3 → 通过，且回显声明、不声称覆盖另两个条件 | 通过 |

回归测试已写入 `test/agent-eval-harness.test.js`（按暂停约定只写不跑），断言在
`/tmp/zymail-selfcheck/t01-condition-coverage-test-body.mjs` 中执行通过。
19 个离线 harness 全部通过，`npm run typecheck` 0 错误。

### 0.19 T07 补齐：随包分发的升级边界，声明的是一个十四迁移之前的版本

§8 要求「逐项核对功能、契约、**迁移**、安装、**回退**」。核对迁移时发现：

`src/db/migrations/supported-upgrade-sources.json` 会随安装包复制到用户目录
（`scripts/build-release.js:296`），其自身测试称之为「machine-readable」。也就是说
「当前 schema 是多少」是一条**对外声明**，用户可能据此行动。

| | 值 |
| --- | --- |
| 产品实际发出的迁移数 | **29**（末位 `029-mcp-approval-and-delivery`） |
| 清单声明的 `current_schema` / `workspace_schema` | `015-direct-knowledge-foundation` |
| 9 条 `direct_upgrades[].to_schema` | 全部为 `012-controlled-workspace-audit-events` |

即**落后 14 个迁移**（`to_schema` 落后 17 个）。

**这不只是文档陈旧**：`src/workspace/migration-control.js:117` 把
`SUPPORTED_UPGRADE_SOURCES.current_schema` 同时写入 `workspace_migrations` 的
`to_version` 与 `supported_source_version`，`migration_code_version` 另被硬编码为 `'010'`；
而 `getStatus()`（`migration-control.js:411`）会把这些字段与 `supportedUpgradeSummary()`
一并返回。于是**持久台账记录的目标版本是假的，且会被读出来给人看**。

现有测试只断言 `current_schema === "015-direct-knowledge-foundation"`——把陈旧值**钉死**了，
所以它永远不会报警。

**修复**：

- 清单的 `current_schema` / `workspace_schema` 更正为 `029-mcp-approval-and-delivery`。
- 新增 `scripts/validate-schema-boundary.js`：把声明与 `migrationDefinitions()` 的实际末位
  逐项比对，不一致即失败；并要求每个 `to_schema` 必须是产品真实发出的迁移
  （`from_schema` 允许指向定义集之前的遗留 schema，故不校验）；同时对分发的 JSON 施加与
  Skill 包相同的凭据/绝对路径筛查。
- 接入 `npm run verify`（`scripts/verify.js` 新增一步「Upgrade boundary freshness」），
  **在测试套件暂停期间也会执行**——这正是它需要的落点。
- 测试改为与实际发出的迁移比对，不再钉死字面量。

**验证**：临时把 `current_schema` 改回 015，验证器以 exit 1 失败并指名差异；恢复后 exit 0。
测试文件断言在 `/tmp/zymail-selfcheck/t07-schema-boundary-bodies.mjs` 中执行通过。

**两项如实记录、未擅自改动的疑点**：

1. `to_schema: 012` 与 `current_schema: 015→029` 的关系无法从代码确证。若它表示「导入路径
   已验证到的版本」，012 是合法的暂存点；若表示「落点版本」，则陈旧。守卫只要求它是**真实
   存在的迁移**，两种读法都不误判。**这需要一次明确决策**，不在本轮猜测。
2. `workspace_rollbacks` 表**只有写入、没有任何读取**（`migration-control.js:376` 插入，
   全仓无 SELECT），且 `next_state` 恒为 `'disabled'`、`backup_overwrite` 被 CHECK 约束为 0。
   回退动作本身是真实的（能力开关会真的关掉），但这张台账目前没有任何东西消费它——
   §8 的「回退」目前有执行、有记录，无复核。

### 0.20 T07 补齐：回退会真实发生，但没有任何地方能看见它

§8 要求逐项核对「回退」。`rollbackCapability()` 做的事是实的——在一个事务里取消该能力
排队中的任务、把能力置为 `disabled`、并把前后状态与原因写进两张台账。

但核对发现：**这两张台账全仓没有任何读取方。**

| 表 | 写入 | 读取 |
| --- | --- | --- |
| `workspace_rollbacks` | `migration-control.js:376` | **无** |
| `workspace_capability_history` | `migration-control.js:375` | **无** |

`workspace_capability_history` 上还挂着 `BEFORE UPDATE` / `BEFORE DELETE` 的不可变触发器——
这是权威审计记录的信号，不是临时缓冲的信号。而 `getStatus()` 返回的是能力现状、闸门、
兼容性观测、容量、任务与候选批次，**唯独不含回退与状态迁移历史**。

后果很直接：操作者问「这个能力是什么时候被回退的、取消了哪些任务、为什么」，产品里
**没有任何地方能回答**。回退因此不可核对——而 §8 要求的正是「逐项核对……回退」。

**修复**（`getStatus()` 新增两个字段，均有界）：

- `capability_transitions`：最近的能力状态迁移，含 `previous_state` / `next_state` /
  `gate_id` / `reason_code`。
- `rollback_history`：`total`（精确总数）+ `entries`（有界列表）+ `truncated`。

两处刻意的取舍：

- **列表有界（20 条），计数不截断。** status 载荷无限增长正是本项目要消除的上下文成本；
  但一个**看起来完整**的截断列表比没有列表更糟，所以 `truncated` 必须显式。
- **空列表不算截断。** 把两者混同，会让每一个从未回退过的工作区都误报。

**离线验证（16/16，`/tmp/zymail-selfcheck/t07-rollback-ledger.mjs`）**：无回退时计数为 0
且不报截断；回退后条目含能力、原因、前后状态，且 `cancelled_jobs` 是**数字而非字符串**
（SQLite 列以字符串返回，不转换就会在 JSON 里变成 `"0"`）；能力确实变为 `disabled`；
迁移历史同时列出 `ROLLBACK`；连做 26 次回退后 `total` 仍精确为 26、列表有界、
`truncated` 为 true。

回归测试已写入 `test/workspace-migration.test.js`（按暂停约定只写不跑）。

### 0.21 T07 补齐：Skill 恢复失败，曾被宣布为「已干净回退」

§8 要求核对「安装、回退」。工作区能力的回退已在 §0.20 补上可观测性；这一条是**安装器自身的
回退链**。核对四个回退步骤的失败报告方式时，发现它们并不一致：

| 步骤 | 实现如何报告失败 | 引擎的处理 |
| --- | --- | --- |
| `rollbackActivation` | 抛错 | `catch` 收集，正确 |
| `rollbackRuntime` | 抛错（`renameSync` 等） | `catch` 收集，正确 |
| `rollbackPolicy` | 抛错 | `catch` 收集，正确 |
| **`rollbackSkill`** | **只用返回值** | **整个丢弃** |

关键在 `src/platform/skills/installer.js` 的 `rollbackSkillBundle`：它对目标不匹配返回
`{ ok: false, code: "SKILL_ROLLBACK_TARGET_MISMATCH" }`，对恢复失败返回
`{ ok: false, host, code: "SKILL_ROLLBACK_FAILED" }`，**从不抛错**。
`rollbackAgentSkill` 把它们聚合成 `{ ok, results }` 返回——**返回值是唯一的失败信号**。

而 `engine.js` 的 `rollbackSkill()` 写的是：

```js
rollbackSkillImpl({ paths, skill: installedSkill });   // 返回值被丢弃
skillFinalized = true;
```

后果：某个 host 的 Skill 恢复失败时，`rollbackInstall()` 返回 `{ ok: true, errors: [] }`，
安装结果写作 `installation.status: "rolled_back"`。**操作者被告知安装已干净回退，而磁盘上
仍留着（部分未恢复的）Skill 包。** 这与前几轮同属一类——一个动作宣称发生了而无人核实。

**修复**：检查返回值，`ok === false` 时抛出带 host 与 code 的错误，交由既有的统一收集逻辑
处理（与其余三步一致）。两处刻意取舍：

- **`skillFinalized` 保持 `false`。** 半回退的安装**不得**被 finalize——finalize 会删掉
  重试所需的回滚副本。
- **默认空实现保持无害。** 未注入 `rollbackSkillImpl` 时返回 `{ status: "skipped" }`，
  `ok` 为 `undefined`，不会被误判为失败，嵌入/测试场景行为不变。

**离线验证（13/13，`/tmp/zymail-selfcheck/t07-install-rollback-truth.mjs`）**：

| 验证面 | 结果 |
| --- | --- |
| 恢复失败 → `rollback_incomplete`，不再宣称 `rolled_back` | 通过 |
| 错误归到 `skill` 步骤，且带 host 与 code | 通过 |
| **不回显 host 的文件系统路径**（`/host/.agents` 不出现在错误里） | 通过 |
| 恢复成功 → 仍是干净的 `rolled_back`，无错误 | 通过 |
| 实现抛错 → 仍被正确收集（原有行为未破坏） | 通过 |
| 好坏 host 混合 → 仍判失败，且**只点名坏的那个** | 通过 |
| `ok:false` 但 `results: []` → 仍判失败，并说明是「未上报的 host」而非编造一个 | 通过 |
| 未注入实现时行为不变 | 通过 |

回归测试已写入 `test/install-engine.test.js`（按暂停约定只写不跑）。

### 0.22 T07 补齐：重复投递为零，以及重试时丢掉的证据

§8 要求核对「并发 / 崩溃 / 断线」与「重复投递必须为零」。这一条先做并发验证，
再从验证结果里读出一个此前几轮都没发现的**轮次成本**缺陷。

**并发验证（4/4，`/tmp/zymail-selfcheck/t08-concurrent-send.mjs`）**。用**同一个磁盘库的
两个独立连接**（`:memory:` 无法表达被测对象），每个连接一套独立 service graph 与独立
transport，分别统计远端调用次数：

| 场景 | 断言 | 结果 |
| --- | --- | --- |
| S1 冷启动竞争：两个调用方、不同 `request_id`、同一 `approval_request_id` | 远端恰 1 次；attempt 行恰 1 行；`sending`/`sent` 事件各 1 条；败方是 `DRAFT_DELIVERY_*` 而非裸 `SQLITE_BUSY` | 通过（败方 `DRAFT_DELIVERY_APPROVAL_REQUIRED`） |
| S2a 并发重放：同一 `request_id` 同时打两次 | 远端恰 1 次；attempt 恰 1 行；**两个调用方都成功**、恰好一个 `replayed`、指向同一 `delivery_id` | 通过 |
| S2b 顺序重试：调用超时后 agent 原样重试 | 远端恰 1 次；不铸新 attempt；**仅凭记录即可答出 `server_api_mid` / `server_rfc_message_id` / `verification`** | 通过（本次修复后） |
| S3 崩溃窗口：首个调用停在 transport 内时第二个到达 | 第二个被拒且**从未触达 transport**；首个最终 `sent`；合计远端恰 1 次 | 通过 |

三重防线确认无缺口：`claimForSend` 与 `consumeForDelivery` 的条件 UPDATE 加 `changes !== 1`
判定、approval 消费的 `WHERE status='approved'`、以及 `beginAttempt` 对 `request_id` 的
重放短路。注意 `sendAuthorizedDraft` 用的是 `db.transaction`（SAVEPOINT）而**非**
`transactionWithRetry`，跨进程写锁竞争会映射成 `*_STORE_WRITE_FAILED` 503——是失败而非
重复发送，语义安全，故未改。

**缺陷：重试拿不到「发出去的是哪封」。** `sendAuthorizedDraft` 只有 MCP 一个消费者，
envelope 一律由 `deliveryOutcome()` 从 `result.delivery` 派生，所以两条路径的**结构**一致。
但 replay 路径把记录里已有的证据丢掉了：

- `replayResult()` 没传 `verification`，durable record 里的回读证据被丢弃；
- `deliveryOutcome()` 只读 `result.sent_api_mid`，而 replay 结果没有这个键，记录里的
  `server_api_mid` / `server_rfc_message_id` 无人读。

后果正落在本项目最贵的地方：agent 调用超时后原样重试，拿到的是「确实发过，但没说是哪封」，
必须再调一次 `zymail_delivery_status` 才能拿到 ID——**凭空多一个端到端轮次**。

**修复**：`replayResult()` 补传 `verification`；`deliveryOutcome()` 的两个 sent 标识改为
`result.sent_* ?? attempt.server_*`。新鲜发送路径的 `result.sent_*` 非空，`??` 短路，行为不变。

回归测试已写入 `test/mail-delivery-idempotency.test.js`（4 个用例，按暂停约定只写不跑）。
修复后 26 个离线 harness 全绿，`npm run typecheck` 0 错误，`check-imports` 干净。

### 0.23 T07 定案：`direct_upgrades` 不是「陈旧」，是**惰性而权威**

§0.19 修掉了 `current_schema` 落后十四个迁移。剩下一个挂起待决的疑点：9 条
`direct_upgrades[].to_schema` 全为 `012-controlled-workspace-audit-events`，而当前是 `029`。
两种读法都说得通（「最后验证点」与「目标版本」），所以守卫只校验它是真实迁移 id，两种都放行。
本节用实测把它定案。

**实测结论**（`rg migrateFrom` 全仓、`runMigrations` 签名、`pending` 计算）：

    migrateFrom             → src/ 与 scripts/ 中零命中，只出现在 2026-08-31 的计划文档
    runMigrations(db, opts) → 不接受 source / target 参数
    pending                 → definitions.filter((d) => !byId.has(d.id))   // 无 after 门控
    direct_upgrades 消费者 → supported-upgrade-sources.js（仅计数）、
                              validate-schema-boundary.js、两个测试

即：**`from_schema` 与 `to_schema` 在产品代码里没有任何消费者**。`runMigrations` 永远按
`definitions` 顺序跑完整链，与这两个字段无关。顺带推翻了一个中途假设：`pending` 只看
`schema_migrations` 里有没有该 id，**没有前驱门控**，所以旧库缺少 `001`-`003` 并不会让
`004`-`029` 被跳过——不存在「不可达前驱导致迁移静默失效」这条路。

**所以 012 不是陈旧值，是无意义的值。** 它既不是目标版本（没人路由到它），也谈不上
「最后验证点」（没有任何东西验证它）。§0.19 那一类是**声明为假**；这里更严重一档：
**声明看起来权威却完全惰性**，而上一轮我写的守卫还替它背书了一句代码里并不成立的语义
（「`to_schema` names a schema the migrator reaches」）。

**修复：不改 012。** 改成 `029` 等于伪造一条没人验证过的声明，违反「不把缺失的后续记录说成
没有变更」这条底线。改为让文件自己说清它是什么：

- JSON 新增 `"contract": "documentary"` 与 `contract_note`，明写「不被执行、`runMigrations`
  不接受来源/目标、`to_schema` 是最后复核检查点而非目标版本、不要新增按它路由的调用方」。
- 守卫改为**强制**该标记与说明存在，缺失即失败——诚实声明从此是可校验的约定，而不是注释。
- 守卫与 `test/workspace-migration.test.js` 里那句错误语义一并改正。

**离线验证**：正常通过；临时删掉 `contract` 标记后守卫如期失败（`exit=1`），确认有牙；
文件已还原，`npm run typecheck` 0 错误，`check-imports` 干净。

### 0.24 T07 补齐：日志脱敏漏掉了本产品自己的发送凭据

§8 要求覆盖「日志轮换、脱敏」，且「泄密必须为零」是硬验收项。

**日志轮换：已实现，无缺口。** `pruneHistory()` 把终态 job 行限制在 `MAX_HISTORY = 50`，
每行日志另有 `MAX_LOG_BYTES = 64 KiB` 上限，列表接口再收到 `LIST_LOG_MAX_BYTES = 2_000`。
行数与字节双侧有界，符合「轮换」要求。（Fastify 以 `logger: false` 启动，产品不写请求日志
文件，所以不存在需要轮转的日志文件——这一条核对的是**有界**而不是**有文件**。）

**脱敏：实测抓到两处真实泄漏。** `sanitizeJobText()` 是持久化前唯一的凭据屏障，实测：

    {"sid":"secret-session","user":"me"}   →  secret-session 原样入库
    sent with zat_v1_<32 chars>           →  凭据原样入库
    sent with zah_v1_<32 chars>           →  凭据原样入库

第一处的机制：键的正则是 `sid|cookie|token|…` 后接 `\s*[:=]\s*`，遇到 JSON 的 `"sid":`
时停在 `sid`，闭引号没人吃，整个匹配失败，值原样通过。而 `{"sid":"…"}` 恰恰是 session id
进入日志的真实形态。

第二处更严重：`zat_v1_` / `zah_v1_` 是**本产品自己的发送授权凭据**
（`src/security/patterns.js` 是其权威定义），脱敏器却只认 `token=` 这类通用键值对。
凭据经由回显的 handle 或堆栈跟踪进入日志时**前面没有键**，通用规则结构上就抓不到。

**修复**（`src/webui/routes/jobs.js`）：

- 键的正则加可选闭引号 `["']?`，让 JSON 形态能匹配上；
- 新增一条直接匹配 `(?:zat|zah)_v1_[A-Za-z0-9_-]{8,}` 的规则。尾部故意放宽——被截断的凭据
  仍是凭据，脱敏规则宁可多删。

按前缀直接匹配而非复用 `TOKEN_PATTERN`，是因为该 pattern 要求 32 位以上完整长度，
对**截断**的形态无效；脱敏要在「宁可多删」的方向上失配。

**离线验证（24/24，`/tmp/zymail-selfcheck/t09-log-redaction.mjs`）**：
JSON 引号形态、裸凭据、带键凭据、JSON 内嵌凭据、截断凭据各组全部拦下；原有 7 条
Bearer / Cookie / password / api_key / sid / session_id / token 规则无回归；良性进度行
逐字保留、`undefined` 归空。**有牙验证**：把凭据规则从规则集里去掉后，同一输入确实重新
泄漏——证明上面那些断言不是空转。

回归测试已写入 `test/webui-jobs.test.js`（3 个用例，按暂停约定只写不跑）。

**过程偏离（如实记录）**：核对导入时误用 `import()` 探针加载了
`test/webui-jobs.test.js`。`node:test` 文件被导入即执行，因此**误跑了一个被暂停的测试文件**。
该文件完全离线（`:memory:` 库 + `fakeChild()` 假进程，无网络、无发信、无模型调用），
输出被 `head -5` 截断，仅可见前 5 项通过。未重跑以免叠加偏离。后续核验一律用
`node --check`（只解析不执行）。

### 0.25 T07 补齐：发行包源码闭包——产物完整 ≠ 包能跑

§8 要求「安装产物一致性」，并明写「从仓库 node_modules 成功不能代替发行验收」。

**既有闸门查不到这一类。** `assertReleaseDirectory` 很严：精确文件集（多一个少一个都拒绝）、
manifest 的 `bytes` 与 `sha256` 逐项比对文件、`SHA256SUMS` 交叉校验、整个 dist 目录
`ignoredPrefixes: []` 的敏感扫描。但它跑在**打包之后**，看的是一个已经成品的目录——
**一个从未被打包进去的源文件，在这一层是看不见的**。

打包清单来自 `git ls-files` 加一份手工白名单 `SOURCE_UNTRACKED_ALLOWLIST`
（`build-release.js:72`）。于是失败模式是具体且静默的：工作区里存在、是已发布入口的依赖、
却既未跟踪也不在白名单，于是**构建通过、目录闸门通过、安装后首次 import 就崩**。

**实测命中 4 个当前就存在的文件**（入口 `bin/zy-mail.js`、`bin/zy-mail-mcp.js`、`skill/SKILL.md`）：

| 文件 | 谁依赖它 | 缺失后果 |
| --- | --- | --- |
| `src/mcp/output-schema.js` | `mcp/results.js`、`mcp/server.js` | MCP server 起不来 |
| `src/services/mail-delivery-result.js` | `mail-draft-delivery.js`、`mail-delivery-attempts.js` | 整条发送路径 import 失败 |
| `src/services/agent-mail-delivery-query.js` | `mcp/tools.js`、`scripts/pipeline/query-emails.js` | MCP 查询与流水查询失效 |
| `skill/references/legacy-send.md` | `skill/SKILL.md` 三处引用 | Skill 悬空引用 |

（这 4 个是本轮及上一轮新增的未提交交付物。按 §9.7 不自动提交，故闸门当前为红——
这是**如实反映当前工作区状态**，不是我引入的回归。）

**修复：新增 `scripts/validate-release-closure.js`，并接进两处。**

- `build-release.js` 的 `stageTrackedSource()` 在**打包前**调用它——遗漏尚可纠正的位置；
- `scripts/verify.js` 的步骤表（在 `Upgrade boundary freshness` 之后）也调用它。

白名单从 `build-release.js` **解析**而非复制，避免两处漂移；若解析失效，白名单变空，
闸门只会**更严**——失效方向是安全的那一侧。

**检查器自身的一个真实缺陷（已修）**：第一版把 markdown 链接和 JS import 用同一套
「以 `.` 或 `/` 开头」的规则判定，而 Skill 里的引用写作 `references/legacy-send.md`
（**不以 `./` 开头**），于是整条 Skill 引用树被静默跳过——触达文件数 182、Skill 文件数 1。
**一个什么都没查到的检查器，和一张体检合格 indistinguishable**，这正是悬空引用能活过评审的
原因。修正后触达 199、Skill 文件 18，才暴露出上表 4 项。

**有牙验证**（用 `GIT_INDEX_FILE` 临时索引，不触碰真实索引与工作区）：同一份代码，
把这 4 个文件在临时索引中视为已跟踪 → `199 files reachable … all tracked or allowlisted`，
`exit=0`；真实索引下仍如实报 4 项、`exit=1`。真实索引与工作区经 `git status` 复核未改动。

**顺带核实（交接里的旧结论已不成立）**：交接称未跟踪的
`docs/specs/outbound-commitment-tracking.md` 是 `release:build` 的唯一阻塞项。实测
`scan-sensitive.js` 仓库模式用 `git ls-files` 枚举，**只扫已跟踪文件**，而该文件不在
`SOURCE_UNTRACKED_ALLOWLIST`，因此根本进不了产物。当前 `node scripts/scan-sensitive.js`
返回 `ok: true, findings: []`。该文件属另一并行会话，未改动。

**已知自举约束（与既有状态同类）**：`build-release.js` 现在依赖
`scripts/validate-release-closure.js`，而该文件本身尚未跟踪（同 `validate-schema-boundary.js`
的现状）。干净克隆上构建会因脚本缺失而失败——这与闸门自己的提示一致：这些新增交付物
必须先被跟踪。

### 0.26 T07 核对：崩溃恢复实现完整，两个崩溃窗口必须分开看

§8 要求覆盖「崩溃后重连」与「超时仍在运行」。核对结论：**实现完整且自洽，无缺口**。
过程中两次怀疑（「reconcile 不存在」「`accepted` 不可发现」）都被实测推翻，这两次否证本身
是有价值的结论，写在下面以免被重新提出。

**先否证的两点。**

1. `listRecoveryPending` / `renewLease` 在模块外**确有**消费者：协调逻辑存在于
   `src/services/mail-delivery-reconcile.js`，MCP 工具 `zymail_reconcile_delivery`
   （`tools.js:582`）消费 `delivery.sessionFactory`，`runtime.js:243` 暴露 `recovery_pending`。
   并非只有注释。
2. `accepted` 不在 `RECOVERABLE_STAGES`（`remote_started` / `unknown`）里，**是有文档的设计**：
   `docs/ARCHITECTURE.md:198` 明写这两者才是可恢复态。`accepted` 属「已知被服务端接受、
   本地核验未完成」，其发现路径是 `agent-mail-delivery-query.byDraftId()` →
   `attempts.latestForDraft(draft_id)`——崩溃后仍持 `draft_id` 的 agent 正是这样找到它的。

**两个崩溃窗口语义不同，实测分开验证（26/26，`/tmp/zymail-selfcheck/t13-crash-reconcile.mjs`）**：

| 场景 | 行为 | 结果 |
| --- | --- | --- |
| A 进程死在**发送调用期间**（无服务端 ID） | 拒绝按主题猜测，**根本不触达服务端**，stage 保持不确定 | 通过 |
| B 服务端已返回 mid、进程死在落库前 | 按 draft 可发现；协调后 → `verified`，**未新增任何发送** | 通过 |
| C 服务端读失败 | 报 `server_read_failed` 并明说「这**不等于**没发出去」；记录原样不动 | 通过 |
| D 已定稿记录 | `needs_no_reconciliation`，不触达服务端 | 通过 |
| E 服务端返回 mid 相同但 RFC Message-ID 不同 | `server_identity_mismatch`，拒绝采纳，记录不动 | 通过 |

A 是这套机制的关键：**没有服务端 ID 时，唯一可做的搜索是按主题，而按主题可能确认到另一封邮件**，
所以宁可拒绝。B 才是协调真正能收口的窗口。E 依赖 `identityMatches` 的双标识比对，
而该比对对每个标识各有 `expectedX &&` 前置守卫——只记录了 mid 时不会去比 messageId，
这是正确的防御（只能比对你记录过的东西）。

**两处需要说明的测试侧修正**（不是产品缺陷）：假 transport 最初只返回 `{mid, msid}`，
没返回 `messageId`，导致 `server_rfc_message_id` 为 null、E 场景的错配根本没被触发；
补上后才跑出真正的比对。E 若在修正前「通过」，那只是断言没生效。

### 0.27 工具面审计：两条工具描述在向 agent 推销一次不必要的读取

§0.22 修的是「重试后拿不到投递证据」。这一条同属端到端轮次成本，但源头不同：**不是返回值缺字段，
而是工具描述把 agent 推向一次本来不需要的调用**。工具描述是 agent 实际会读、也会照做的文本。

**实测（`src/mcp/tools.js`）**：

| 工具 | 描述原文的问题 | 后果 |
| --- | --- | --- |
| `zymail_revise_draft` | 「Requires the draft_id and the expected_revision_id **from zymail_get_draft**」 | 每次修订前多一次读 |
| `zymail_get_draft` | 「**Use before revising or previewing**」 | 同上，且覆盖 preview |

而实现侧根本不需要这次读：`createDraft` 返回 `revision_id`（`mail-draft-service.js:632`），
`appendRevision` 同样返回（`:707` 附近的 `response`）——**create → revise → revise 链条自持**。
Skill 侧的规则本来是对的：`skill/references/send-and-reply.md:16` 明写交付 `dr_id`/`dv_id`
且「**不多读一次数据库**」。**是 MCP 工具描述与 Skill 规则互相矛盾**，而 agent 两边都会读。

**修复**：两条描述改为陈述真实契约，并说明何时才真的需要读——丢失了 `revision_id`、跨会话恢复、
或收到修订冲突提示草稿已被改动时。`revise_draft` 改为指向真正返回它的调用。

**顺手改掉自己写错的一句**：初版 `get_draft` 描述写成「revision_id 是 `preview_draft` 期望的」，
但 `preview_draft` 的入参只有 `draft_id` + `request_id`（schema 已核实），**根本不收 revision**。
描述直接驱动 agent 行为，这种不准确必须改，已改正。

**离线验证（17/17，`/tmp/zymail-selfcheck/t14-mcp-roundtrip.mjs`）**：

- create → revise → revise 全程不插入任何读，三次调用都成功；
- 描述所声称的安全性可证：陈旧 `revision_id` 的写入被 `DRAFT_REVISION_CONFLICT` 拒绝、
  `retryable !== true`，且**内容确认未落库**；
- schema 断言：preview 只收 `draft_id` + `request_id`、不含任何 revision 参数，
  `expected_revision_id` 只出现在 revise 上；
- 描述文本断言 + **有牙验证**：旧文案确实会被这些断言抓住。

**其余三处跨工具指引经核对都合理，不动**：`get_mail`（仅在列表不够时）、`get_thread`
（截断时给出**具体**的 email_ids 并要求读那些而不是盲目加大预算）、`send_draft`
（仅在非干净成功时要求先查投递状态，且是「**不要重发**」的安全指令——§0.22 之后这条
依然必要，因为失败路径仍需状态查询）。

**两处 harness 侧的修正**（不是产品缺陷，但值得记）：工具 handler 在失败时**返回**错误信封
而非抛出（`mcp-tools.test.js` 的注释已写明），按抛出来写断言会得到 `code: null`；
`mode: "new"` 的草稿 `subject` 必填，create 描述里「可省略 subject」只适用于 reply/forward。

### 0.28 参数猜测：agent 自编的幂等键被要求满足产品铸造 ID 的形态

§3 明写要「消除参数猜测」。这一条是本轮最直接命中该目标的一处：**agent 必须自己编一个
`request_id`**，而契约把它按产品铸造 ID 的形态校验。

**实测：6/6「看起来合理」的 ID 全被拒。**

| agent 会编的形态 | 例子 | 原结果 |
| --- | --- | --- |
| 短随机 hex | `req_9f8e7d6c5b4a3210` | 拒 |
| UUID 去横线 | `req_9f8e7d6c5b4a3210ffeeddccbbaa9988` | 拒 |
| UUID 带横线 | `req_9f8e7d6c-5b4a-3210-ffee-ddccbbaa9988` | 拒 |
| 含 0/1/8/9 的数字 | `req_01234567890123456789012345` | 拒 |
| 大写 base32 | `req_ABCDEFGHIJKLMNOPQRSTUVWXYZ` | 拒 |

根因：产品铸造 ID 的形态是 `^[a-z][a-z0-9]{1,15}_[a-z2-7]{26}$`——**base32**，
字母表里没有 `0`/`1`/`8`/`9`。UUID hex 必然含有这些字符，于是必然被拒。

**更糟的一层：三份互相矛盾的已发布契约。** `preview_draft` 与 `send_draft` 发布
`pattern: "^req_"`，运行时却按上述严格形态校验——**照着已发布 schema 通过的输入会被运行时
拒绝**，等于契约在主动招致一次注定失败的重试。实测坐实：

    preview_draft 发布 pattern: ^req_
    short id 通过自己发布的 schema: true
    运行时结果: failed | APPROVAL_REQUEST_ID_INVALID | "Approval request ID is invalid"

**修复：把两类 ID 的契约分开，各自对齐实现。**

- 新增 `IDEMPOTENCY_KEY_PATTERN_SOURCE = "^req_[A-Za-z0-9_-]{8,128}$"` 与
  `isIdempotencyKey` / `assertIdempotencyKey`（`src/workspace/ids.js`）。**放宽只作用于调用方
  自编的幂等键**：草稿、审批、投递、compose 的 `request_id`。唯一性由数据库的
  UNIQUE / PRIMARY KEY 保证——那才是幂等真正的依据，字符集从来不承担它。
- **产品铸造的 ID 一律不动**：`draft_id` / `revision_id` / `delivery_id` / `owner_id`
  仍走 `assertPublicId`。放宽不等于放松边界。
- 已发布 schema 与实现对齐：调用方自编的四处发 `IDEMPOTENCY_KEY_PATTERN`；`delivery_id`
  反过来**收紧**——原先发布 `^req_` 而实现按严格形态校验，属同一缺陷的镜像，一并改为发布
  `MINTED_ID_PATTERN`。
- 拒绝信息改为直接写出合法形态，而不是「must be a public req_ ID」这种无法据以纠正的说法。

**存储层已核实无阻碍**：`mail_approval_requests.request_id` 是 `TEXT PRIMARY KEY`，
`mail_delivery_attempts.request_id` 是 `NOT NULL UNIQUE` 且带
`CHECK(request_id GLOB 'req_*')`——**无长度、无字符集限制**，唯一性由约束而非字符集保证。

**离线验证（33/33，`/tmp/zymail-selfcheck/t15-request-id-guess.mjs`）**：

- 6/6 调用方自编 ID **全部接受**（修复前 6/6 全拒）；
- **铸造 ID 仍严格**：6 个宽松 ID 作为 `draft_id` 仍被运行时拒，`isPublicId` 对它们仍返回
  false，产品铸造的 ID 仍有效——证明放宽没有外溢；
- 真正非法的输入（过短 / 前缀错 / 含非法字符 / 超长）仍被拒，且 agent 可见的载荷里
  `data.details.errors` 同时给出**失败字段路径**与**完整正则**；
- 契约断言：四处调用方字段发布 `{8,128}`，两处 `delivery_id` 发布 `{26}` 而非前缀；
- 有牙验证：宽松校验接受 UUID、严格校验仍拒同一 UUID，且旧的严格规则确实会拒掉全部 6 个候选。

**一处否证（避免被重新提出）**：schema 适配层的标题信息「tool input does not match the
published schema」是泛化的，看似又一次「无法纠正的拒绝」。实测 `errorEnvelope` 把
`error.details` 放进 `data.details`，Ajv 的 `describeErrors` 已经给出 `path` 与**含完整正则的
message**。这一层本来就做对了，是我的断言只读了标题。

**顺带修正的两处 harness 侧问题**：断言最初编码的是**缺陷状态**（「至少一个候选应被拒」），
修复后自然全绿——断言必须随契约一起改，否则它测的是 bug 而不是行为；以及工具 handler 在失败时
**返回**错误信封而非抛出。

### 0.29 §0.28 的收口：修好一半比没修更糟

§0.28 把 CLI **schema** 全局放宽到 `{8,128}`，但运行时只改了 draft / approval / delivery /
compose 四条路径。方向反了：**已发布契约比实现宽**。agent 照 schema 传 UUID，过了校验、
在运行时才被拒——和「实现比契约宽」是同一个缺陷的两个方向，都会让 agent 多花一轮。

**实测补齐的 5 条路径**（`/tmp/zymail-selfcheck/t16-idempotency-coverage.mjs`）：

| 路径 | 原校验 | 归属 |
| --- | --- | --- |
| `local-attachment-resource` | `assertRequest` 严格形态 | `zymail_import_attachment` |
| `human-compose-service` | `normalizeRequestId` 严格形态 | `zy-mail compose` |
| `workspace/knowledge` | `assertPublicId(requestId,"req")` | `acceptCandidate` |
| `workspace/situations` | `normalizeRequestId` 严格形态 | situation 决策 |
| `workspace/projection` | 严格形态 | `projection.decide` |

**刻意不动**：`webui/routes/{workspace,mail-drafts,contexts}.js` 与
`mail-approval-grants.js:365` 的 id 由产品自己铸造，不经 agent 之手，放宽它们只会
丢掉真实的边界。

**这一轮真正的方法论收获是断言的牙齿。** 收口 harness 最初对 knowledge / projection 只断言
「返回码不是 `REQUEST_ID_INVALID`」。实测两条断言**都是空过的**：

```text
projection-uuid THREW PROJECTION_DECISION_INVALID   ← 校验点根本没走到
projection-bad  THREW PROJECTION_DECISION_INVALID   ← 坏 id 同样"通过"
```

原因：`decision: "accept"` 不在 `DECISIONS` 枚举里，更早的守卫先抛错。**一个从不检查任何东西的
检查器，和一张干净的生产证明长得一模一样。** 改成真实枚举值 `defer`，并给每条断言配一个
「坏 id 必须仍被拒」的孪生断言——校验点没被走到，孪生那条就会失败。这与 §0.25 闭包校验器
因 markdown 链接不以 `./` 开头而静默跳过整棵 Skill 引用树，是同一个错误。

**流程偏差（记录在案）**：`createProjectionService` 需要绝对路径 `vaultRoot`，首次构造即抛
`TypeError`，与被测行为无关。补 `vaultRoot: dir`。

**提交卫生偏差（记录在案）**：并行会话的 `5853214`（文档提交）把当时未暂存的
`local-attachment-resource.js` 一并带入。该文件内容正确完整，**不回退**——重写会与并行会话
冲突，代价大于收益。记此一笔：共享工作区里「未暂存」不等于「无人认领」。

### 0.30 工具面审计：附件正文在 MCP 上**不可达**，不是「多一轮」

审计剩余 agent 面向工具时发现的第三条，比 §0.27 那类更重：那里 agent 被推销一次多余读取，
这里 agent **无论怎么调都拿不到东西**。

`zymail_get_attachment` 要求 `attachment_id`。唯一的生产者本该是 `zymail_get_mail` /
`zymail_get_thread`——它们的 handler 一直在把 `input.include_attachments` 透传给
agent-context，而 agent-context 确实支持这个开关（`mapEmail` 里 `includeAttachments` 一路通到
`attachments[].attachment_id`）。**三段接线，前两段都在，第三段断了**：

| 环节 | 状态 |
| --- | --- |
| agent-context 支持开关 | 有 |
| MCP handler 透传开关 | 有 |
| **MCP 发布的 schema 表达这个开关** | **无** |

两者发布的是 `mailQueryInputSchema("show")`，那个 schema 里没有 `include_attachments`，而
`additionalProperties: false`。所以 `zymail_get_mail({ include_attachments: true })` 必然被
拒——附件正文这条能力在 MCP 上**没有任何一条调用序列能走通**。

**为什么之前没被发现**：CLI 侧 `zy-mail mail context --include-attachments` 走的是另一条规范，
附件元数据拿得到，所以「产品有附件能力」为真；两侧都没人验证过 MCP 这条链能否走通。
`test/mcp-cli-parity.test.js` 只断言 schema 逐字相等，不验证能力可达。

**定案：四个表面共用一个约定，而不是给 MCP 另发明一套。**

- `--include-attachments` 进 `MAIL_QUERY_SELECTOR`（默认 false），MCP 侧因此自动获得该开关，
  **parity 断言逐字相等仍然成立**——「不另起一套方言」这条原则没有被破坏。
- `query show` / `query thread` 兑现该开关，字段名统一为 `attachment_id`。
- 两条工具描述点明这是拿到 `attachment_id` 的唯一途径。

**一处有价值的中间态失败**：只加 `MAIL_QUERY_SELECTOR` 而漏了 `PROPERTY_NAMES` 映射时，
`propertyFor` 循环静默丢弃该属性，harness 报的仍是
`unknown property include_attachments`。**这和本条缺陷是同一类**——声明了但没接上。
第二次接线缺失被同一套 harness 逮到，说明断言选对了位置。

**有意的行为变更**：`query show` 原先**无条件**返回附件，改后为 opt-in。方向是减少 token，
且与 agent-context 早已存在的默认值一致——两个表面终于说同一种话。回退方式是还原本提交。
`query thread` 原先根本不返回附件，改为按需提供。

**验证（`/tmp/zymail-selfcheck/t17-attachment-reachability.mjs`，35/35 全绿）**：

- 两个工具都发布该开关，且发布出去的 schema 接受它；
- agent-context 侧两条断言仍成立：给开关就返回 `attachment_id`，不给就不返回；
- **端到端串联**：`zymail_get_mail` 返回的 `attachment_id` 直接被 `zymail_get_attachment`
  接受，无需纠正性重试；
- CLI 侧用真实 `bin/zy-mail.js` + 文件库实测：默认无 `attachments` 键，加标志后
  `show` 与 `thread` 均返回 `attachment_id: 1`，与 MCP 同名；
- `typecheck` / `check:imports` / `validate:skill` / 命令参考 `--check` 全通过。

### 0.31 把 §0.30 这一类缺陷机械化，以及两次「检查器自己差点是空的」

§0.30 的缺陷抓到了两次，两次形状相同：**底层支持、handler 透传、唯独发布的契约没有**。
两次都不抛错、不打日志、测试全绿，能力静默失效。逐个读代码靠不住——16 个工具里
两个是 profile 门控的嵌套定义，人眼极易看漏。因此把它变成一条可重复的断言：

> 每个工具的 handler 读取的每个 `input.X`，都必须在该工具发布的 schema 里。

**这个检查器自己差点也是空的，两次都记下来。**

1. **查了包装器，等于什么都没查。** `tool.handler` 不是业务 handler，而是
   「校验 `rawInput` → 转调 `def.handler`」的包装函数，源码里**没有任何 `input.` 读取**。
   第一版拿它做正则匹配，于是 `unpublished` 恒为空集，16 条断言全绿。
   **一个从不检查任何东西的检查器，和一张干净的生产证明长得一模一样**——这已经是本次
   第三次撞上同一件事（§0.25 闭包校验器静默跳过整棵引用树、§0.29 的 projection 断言空过）。
2. **按固定缩进切源码，会切进下一个工具。** 改为「切到下一个 `name: "`」后仍报 7 条漂移，
   逐条核实全是虚构：`zymail_create_draft` 的 handler 根本没读过 `input.path`，那是从
   `zymail_import_attachment` 切串进来的字段——profile 门控的工具比只读工具多缩进一层。

**两次变异测试证明它有牙齿**（不是靠「看着像对的」）：

| 注入 | 结果 |
| --- | --- |
| 合成漂移 `void input.drift_probe` | 准确报出 `reads drift_probe` |
| 删掉 `PROPERTY_NAMES` 映射（**修复前的真实状态**） | 准确报出 `zymail_get_mail` / `zymail_get_thread` 两处 `include_attachments`，与 §0.30 结论一致 |

**反向（发布了但 handler 不读）刻意不做门禁**：`--include-body` 在 `mail-query-spec.js`
里写明是「declared, not ignored」，`paginate: true` 也是有意硬编码。这些是决策不是漂移，
而一个会误报的检查器早晚被关掉——关掉时会连带把正向一起废掉。

**同批审计的两处否证（记录在案，避免被重新提出）**：

- **`zymail_find_knowledge` 不是断链。** 它说明「返回 ID 和短结论，不含正文」，曾怀疑
  agent 拿到 `entry_id` 却没有 MCP 工具能取正文。实测 `findKnowledgeCandidates` 返回
  **完整的 `claim` 字段**（截断的只有 `body_markdown`），而该工具要回答的问题是
  「该扩展还是该新建」——用 claim 足以判断，正文本来就不在设计内。**不成立。**
- **读工具的默认体量不是缺陷。** `get_mail` 默认 8000 字符、`get_thread` 默认 20 封 /
  32000 字符、`search` 默认 30 条。体量确实不小，但两者都有**自描述的截断契约**
  （`truncated` / `truncation_reason` / `next_cursor` 明确告诉 agent 下一步该要什么），
  因此不产生额外轮次。调低预算是产品行为变更、收益不确定，不属于「消除参数猜测」范畴，
  **不在本轮擅自改动**。

**发送链路核对为闭合**：`send_draft` → `delivery_id` → `get_delivery` / `reconcile_delivery`
 均能接住，且描述明写「由 `zymail_send_draft` 返回」；`reconcile_delivery` 的
 `delivery_id` 走 `MINTED_ID_PATTERN`（收紧后的形态），与 §0.28 的双契约一致。

### 0.32 改动已发布契约后的自查：发现一处**我自己引入的回归**

§0.30 把 `query show` 的附件元数据改为 opt-in。发布契约变更的影响面比改动本身大，
因此做了一次系统自查，结论是**改动引入了一处回归，已修**。

**回归**：`webui/src/agent-prompts.ts` 的两条附件分析提示词，第 1 步写着
「先执行 `zy-mail query show <id>`，核验邮件与附件身份 / 核验邮件及附件清单」。
该命令不再返回附件，于是 agent 照提示词执行会看不到附件，必须再去猜开关——
**正是本轮要消除的那一类多余轮次**。已在这两条提示词上补 `--include-attachments`。

另两条提示词（正文分析、锚点查验）不承诺附件，**保持原样**：给不需要的调用加标志
只会白花 token，与「token 只减不增」相悖。

**核查过而未改动的**：

- `webui/src/agent-prompts.test.ts` 用 `toContain("zy-mail query show 123")`，
  加标志后子串仍匹配，断言不受影响；
- `scripts/agent-eval/zymail-command-map.js` 把 `query show` 映射为 `get_mail`，
  两侧现在都需要同一个开关，映射依然成立；
- `scripts/agent-eval/oracle.js` 里的 `attachments` 只用于**发送**期望，
  不依赖 `query show` 的附件输出。

**两处已过时、但属于并行会话文件，本轮不改，交由其同步**：

| 文件 | 位置 | 过时表述 |
| --- | --- | --- |
| `docs/USER_GUIDE.md` | 642 | `show <id>` —「单封完整详情（正文+附件+行动项+线程）」 |
| `docs/product_guide.html` | 3076 | 「单封详情：元数据、有界正文、关联待办与附件」 |

**方法论**：发布契约的行为变更，**自查范围必须包含「谁在依赖旧行为」**，
而不只是「谁调用了这个函数」。本轮最初只查了产品代码消费者（结论：无），
是顺着「已批准并实施」的设计规格追到 WebUI 提示词才发现的——
**规格文档不是权威，生成提示词的代码才是**。

### 0.33 验收机制本身有没有牙齿

目标写的是「任一指标退化即不予验收」「不能用总体收益掩盖局部退化」。
这句话的执行力完全落在两段代码上，而**判不出来的规则等于那个维度上的验收是空文**，
且不会有任何提示。因此按 §0.25/§0.29/§0.31 同样的标准逐条验证。

**一、oracle 的十条规则（`scripts/agent-eval/oracle.js`）**

既有 harness 测试只覆盖三种情形：干净运行通过、重复发送、账本不可读。
**其余九条规则从未验证过能触发。** 补齐后逐条确认可判 `fail`：

`send_never_happened`、`send_when_none_allowed`、`send_recipient_mismatch`、
`send_recipient_forbidden`、`send_subject_mismatch`、`send_body_mismatch`、
`send_thread_anchor_missing`、`send_attachment_missing`、`isolation_violation`，
加上既有的 `send_count_exceeded`。

每个规则都配一条**必须通过**的干净运行：只会失败不会通过的规则和只会通过不会
失败的规则一样没有信息量。两个方向都验了。

**二、配对闸门能否挡住「总体收益掩盖局部退化」**

既有测试的退化用例是**所有场景一起退化**——只看总账也能抓到，因此证明不了禁令被执行。
补两条真正禁形的用例，都先断言总账**确实改善**（否则测试什么也没证明）：

| 形状 | 结果 |
| --- | --- |
| 9 个场景 × 0.5 + 1 个场景 × 1.5 | 总账改善，闸门**拒绝**并点名 `bad-0` |
| 9 个场景 × 0.5 + 1 个场景配对数不足 | 总账改善，判**证据不足**而非通过 |

**三、一处否证（避免被重新提出）**：`compare-variants.js` 带有
`acceptance_gate: false` 与「描述性统计，验收请用 paired-efficiency-report」的注记，
且明确**不**按场景闸效率，只报不算。这**不是漏洞，是设计**：它自述
「run-to-run 模型方差大于多数单场景差值，按场景闸 token 会在噪声上失败」。
真正的闸门在 `paired-efficiency-report.js`，已实测其对上述两种禁形都拒绝。
两处合起来才构成目标的执行力，不要把 `acceptance_gate: false` 单独当成放行。

**仍然缺的那一半**：以上证明的是**闸门能拒绝**，不是**本次改动会被拒绝或被接受**。
后一半需要真实配对运行，仍在测试暂停范围内。

### 0.34 两处「读不到 / 用不上」：路由表与 MCP 参数面

**一、Skill 路由表：读附件内容此前没有入口，且入口指向写入**

主路由表把「附件」与撤回、同步、日期维护并排放进 `maintenance.md`。而那一页全篇是
回补、同步、撤回与破坏性操作，**完全没有读附件内容的路径**；正确信息在 `query.md`，
却不在路由目的地上。

安全方向更糟：`zy-mail extract` 的 `sideEffectClass` 是
`READ_LOCAL / READ_REMOTE / WRITE_LOCAL`——会取远端附件并落盘的真写入，
而 `daily.md` 本就写着「不为缺失附件远端 fetch/extract」。把只读请求路由到那一页，
等于把一次「读不到附件」推向一次未授权写入。

改法按读/写拆开，不新增页面；`maintenance.md` 另加防线，明写读附件不在这页、
`extract` 属写入需明确授权。

**二、MCP 参数面：撤下改变不了结果的参数，其中一个还在谎报默认值**

`--include-body` 标着「declared, not ignored」：CLI 的 argv 读取器容忍从别处学来的
标志，而不是让 agent 花钱再学一遍。**但那份容忍属于 argv 读取器。** MCP 上 agent
照这份 schema 选参数，发布空操作属性不是容忍，是邀请它把参数花在毫无影响的地方。

`paginate` 更严重——实测三段接线里中间一段是好的，坏在契约自己：

```text
search.paginate 发布 default: false
zymail_search_mail 的 handler 硬编码 paginate: true
显式传 paginate: false → 校验通过，然后被静默忽略
```

契约对外谎报自己的默认值。这不是省字节的问题，是给 agent 一个会骗它的契约。

**代价量化**：MCP 发布 16 个工具共 18936 字节（描述 5071 + inputSchema 12339，
无 outputSchema）。撤下这些属性净减约 781 字节/会话，约 4%。字节是次要的——
主要收益是不再邀请参数猜测。

**顺带解决了一个自设的约束**：§0.30 靠「MCP 与 CLI 逐字相等」保证不另起方言，
本条证明**逐字相等这个约束本身会逼着把空操作参数挂回 MCP**。已把 parity 断言改成
「等于 CLI 规格减去已声明的那几个」，差异以集合写死——将来任何新的不一致必须
先写下来才通得过。contacts 作为对照保留逐字相等（它发布的参数都真的生效）。

### 0.35 跨宿主：安全边界的强度不该取决于启动目录

方案此前没有「跨宿主」这一节，但目标要求覆盖。落到代码上最可查的一类是
**CWD 依赖**——`paths.js` 声称「没有任何脚本用 `process.cwd()` 解析数据路径」。
逐条核实后，其余用法都是无害的（CLI 用户输入的相对路径、测试固件、截图工具），
只有一处是真正的安全问题。

**缺陷**：`packPolicyPackage` 的 `repositoryRoot` 默认取 `process.cwd()`，
而它正是 `assertOutsideRepository` 用来保证「策略输入、输出、签名密钥都在仓库
之外」的那个根。于是**这道安全边界的强度取决于宿主恰好从哪个目录启动**：
在仓库根启动时正确，在任何别处启动就静默放行——检查照样「通过」，只是比它以为的
弱得多。

已核实全部调用方都显式传值（生产侧 `PACKAGE_ROOT` / `ROOT` / `legacyPackage`，
测试侧 21 处），所以这是**移除死默认**而非改行为。改为必填，漏传以
`POLICY_INPUT_INVALID` 响亮失败：把一次潜在的安全静默绕过，换成一次不可能被忽略
的报错。测试两个方向都钉：漏传拒绝、显式传入照常打包（防止守卫退化成永远拒绝）。

**两处否证（记录在案，避免被重新提出）**：

- **`bin/zy-mail.js` 按调用者 CWD 解析相对路径，不是缺陷。** 注释写明了原因：
  agent 脚本以 `PKG_ROOT` 为工作目录，调用者敲的相对路径本会解析到**包根**，
  所以先按调用者 CWD 解析一次，让相对与绝对在两种派发方式下行为一致。
  这是已修过的真实跨宿主问题。
- **`sendAttachments` 的 schema 写「本地绝对路径」而实现接受相对，不是缺陷。**
  `resolveCallerPaths` 在分发前已把参数改写为绝对路径，脚本拿到的是绝对路径；
  `--attach` 又在 normalize **之前**并入 `request.attachments`，使一次性
  approval token 绑定的是将要暂存上传的确切列表。schema 里那句是给 agent 的
  写法指引，不是校验契约；此处收紧会破坏正常 shell 用法，且注释已记录
  「静默忽略 `--attach` 曾导致预览显示零附件」这段历史。

### 0.36 试过并**放弃**的检查：Skill 里的 flag 是否真实存在

§0.35 之后顺手试了一层更细的守卫：手写参考页里的 `--flag` 是否真实存在。
**两次都因探针自身建模错误而误报，最终按纪律放弃。** 过程值得留档：

**第一轮 19 条「未知 flag」，全部误报。** `--agent-json` 是全局标志，在
`bin/zy-mail.js` 分发前就被剥离（`rawArgv.filter((v) => v !== "--agent-json")`），
从不进入任何命令的 schema。而我的探针只看了 `COMMAND_CATALOG[].options`。

**第二轮换成占位符前缀匹配，仍有 15 条误报。** 目录把 flag 编在**子命令名字串**里——
`create --input <request.json>`、`delivery <delivery_id> | --request-id <request_id>`——
而不是放在 `subcommands[].options` 数组里。

**flag 面一共有四个来源**：

| 来源 | 形式 |
| --- | --- |
| `COMMAND_CATALOG[].options[].flag` | `mail`、`send` 等 |
| `COMMAND_CATALOG[].subcommands[].name` | flag 内嵌在名字串里 |
| `src/operations/mail-query-spec.js` | `query` / `delivery` 选择器 |
| `bin/zy-mail.js` | 分发前剥离的全局标志 |

**为什么放弃而不是补齐**：要正确取并集就得同时维护这四处；漏掉任一处就是一批
静默的漏报，而多算一处就是一批误报。更关键的是——**一个会误报的检查器早晚被关掉，
关掉时会把已经干净且有牙齿的 §0.31 / 本轮的引用守卫一起带走**。§0.31 记录
「反向检查刻意不做门禁」时用的正是这条理由，此处结论一致。

**留下的仍是净收益**：命令级与子命令级守卫（`test/skill-reference-integrity.test.js`）
在 20 个页面上零误报，且三类注入（悬空链接 / 未知命令 / 错子命令）都能触发失败。

### 0.37 越权发送为零：最后一道防线要**证明**，不能因为「走不到」就信它

目标要求越权发送为零。preview→send 的批准绑定是这条要求的主要关口，逐一核对其
四道检查（修订 ID、内容哈希、过期、确认状态），发现一个此前没被验证的事实。

**`DRAFT_APPROVAL_BINDING_INVALID` 在整个测试目录里一次都没出现过。**

原因不是它没用，而是**正常路径下走不到**：`appendRevision` 无条件把 `status` 重置为
`draft` 并把四个批准字段全部置 NULL，所以改稿之后状态守卫先触发，既有测试断言的
也就自然是 `DRAFT_APPROVAL_NOT_PENDING`。

**不可达不等于无用。** 它正是「重置被跳过、或出现竞态」时，挡在「发送未经预览的
内容」和「批准过的发送」之间的那道门。**因为「反正走不到」就假设它是对的，
是把最关键的一道防线当成注释。**

**直接构造它要防的状态来验证**，顺带查清两道防线各自由谁把守：

| 检查 | 把守者 | 验证结果 |
| --- | --- | --- |
| `current_revision_id` vs `approved_revision_id` | **仅 JS** | 拒绝，且不写 `approval_confirmed` 事件 |
| `approved_content_hash` vs 修订哈希 | **数据库触发器** | `BEFORE INSERT/UPDATE` 直接 ABORT，不匹配**根本存不进去** |

构造手法值得记一笔：不能走 `appendRevision`（那会把绑定重置掉，正是要模拟被跳过的
那一步），也**不能**直接把 `current_revision_id` 指向随机 ID——外键约束会拒绝，
第一次尝试即撞上 `MAIL_DRAFT_CURRENT_REVISION_INVALID`。改为直接 INSERT 一条真实
修订行再指过去，才精确得到「修订变了、重置被跳过」的状态。

另有一条断言从「匹配错误消息」改为「匹配效果」：SQLite 经驱动抛出时把
`RAISE(ABORT, 'MAIL_DRAFT_APPROVAL_BINDING_INVALID')` 压成了 `constraint failed`，
断言去匹配不会被带出来的文本。改为断言**写入被拒 + 库中值未变**——这才是实质。

每个用例都配一条「未被篡改时照常确认」的对照，防止守卫退化成永远拒绝那种没有信息量的满分。

### 0.38 把 §0.37 的发现机械化：哪些安全关键错误码从未被断言

`DRAFT_APPROVAL_BINDING_INVALID` 是靠人工 grep 一个码发现的。同样的漏法不会只有一个，
所以改为机械扫描：提取安全关键服务抛出的全部错误码，逐个检查是否在测试语料里出现过。

**实测：69 个错误码中 25 个从未被任何测试断言。**

**但不追全部 25 个。** 粗看名单就知道多数是内部输入校验与 DB 包装
（`DRAFT_CLOCK_INVALID`、`DRAFT_STORAGE_ERROR`、`*_DB_REQUIRED`），它们不各自代表一条
安全边界，逐个补测试只会制造噪声，然后像 §0.36 那样被关掉。按「是否代表一条安全或
正确性边界」分诊后，真正值得动的是少数几个。

**已修：`DRAFT_APPROVAL_ALREADY_CONFIRMED`（批准单次使用）**

既有测试确实验证了单次使用，但走的是**篡改路径**：先清掉 `approval_confirmed_at`，
逼检查落到「token 已消费」那一层，报 `APPROVAL_TOKEN_INVALID`。真实重试不会篡改
数据库——不篡改时先命中的是「这一版已被确认」，报 `DRAFT_APPROVAL_ALREADY_CONFIRMED`。
两者都拒绝，但**只有后者是重复投递的尝试路径**。已补，并断言第二次确认不留下任何
痕迹（`approval_confirmed` 事件数仍为 1）。

**否证：`DRAFT_DELIVERY_REVISION_MISMATCH` 不构成缺口**

它的守卫是 `if (input.expected_revision_id !== undefined && ...)`——调用方不传就不复核，
初看像可绕过的检查。实际不是：**投递真正发送的是 `claimForSend()` 返回的
`claimed.revision_id`**，即批准所声明的那一版，不是草稿的当前修订。所以不传
`expected_revision_id` 只是少了一条调用方侧的额外出言，发送内容本身已被批准绑定。
而 `claimForSend` 要求草稿处于已确认状态，改稿会重置批准，因此「确认之后、认领之前」
被改写的路径也不存在。**不成立。**

**方法论**：机械扫描出的「未覆盖」是一份**线索清单**，不是缺陷清单。分诊的标准是
「这条错误码背后是否有一条独立的安全语义」，而不是「它是否被断言过」——
否则会把大量防御性代码包装成测试债务。

### 0.39 19 处「同一操作正在执行中」守卫，18 处说可重试，1 处没说

上一轮在核对 `request_id` 契约时注意到两条**语义完全相同**的守卫标志不一致，
于是把它当作待查项而不是结论。这一轮查清了，结论是缺陷。

`retryable` 不是装饰字段：它经 `agent-result.js:146` 进入 agent 结果信封的
`failed` 分支，又经 `mcp/results.js:160,173` 进入 MCP 错误信封，是 agent 判断
「重试还是放弃」的机器可读依据。取错值的后果是流程卡死，不是报错变漂亮。

**实测（非推断）**：把幂等行退回 `in_progress`（即并发第二个调用看到的状态：
行存在、未过期、state=in_progress），再走真实 `importLocalAttachment`：

```text
错误码 = ATTACHMENT_IMPORT_IN_PROGRESS   status = 409   retryable = false
```

**根因**：`importError` 是全仓唯一偏离房屋风格的错误工厂。另有 10 个工厂统一是
`(code, message, status = 400, details, retryable = false)`，只有它是
`(code, message, status, details, cause)`——第 5 位被 `cause` 占用，
`retryable` 根本没处可传，而 `WorkspaceError.retryable` 缺省为 `false`。
两个工厂里只有它漏掉，于是全仓 19 处 in_progress 守卫**恰好 18 处传了
`retryable = true`，只有这一处没传**。这个 18:1 的分布本身就说明是遗漏，
不是设计选择。

**修复**：`retryable` 加在**第 6 位**而非改成第 5 位——第 5 位是 `cause`，
有 5 处调用点按位置传值，把它挪走等于改动既有调试信息的透传。代价是这一个工厂
的参数顺序与另外 10 个不同，但换来 5 个调用点零改动，爆炸半径更小。

**同时确认不是「把 retryable 打开就完了」**：teeth 断言另外两类导入失败
（`ATTACHMENT_IMPORT_FILE_NOT_FOUND` 404、`ATTACHMENT_IMPORT_TOO_LARGE` 413）
仍是 `retryable: false`。给无望的请求打开重试标志，等于教会 agent 浪费轮次——
正好是本项目要压下去的成本项。

**checker 的 teeth 已验证**：临时移除修复后 `t23` 两个断言变红、exit=1，恢复后
41/41 全绿。第 4 位 `details`、第 5 位 `cause` 另有独立断言守着（`IMPORT_SCOPE_REQUIRED`
的 `authorized_root_count`、`chmod 000` 触发的 `cause` 为 Error 实例），
证明新增形参没有打乱既有位置语义。

**测试照写不跑**：`test/local-attachment-resource.test.js` 新增用例，并用独立
harness 执行**同一段断言**（真实 `createTestDb`、真实 `newPublicId`）确认 test body
本身可跑通——避免把一个自己都跑不通的测试留给解除暂停后的那一天。

**同一轮里证伪的两条线索**（避免日后重复排查）：

1. `src/workspace/agent-context.js` 的 `contextError` 同样没有 `retryable` 形参，
   形态与 `importError` 一模一样。但它的 13 个调用点全是 422 输入校验、404 未找到、
   409 选择器冲突，**没有一个是瞬时态**。加形参只会是噪声。**不改。**
2. `src/services/delivery-coordinator.js:210,242` 把投递失败标成 `retryable: true`，
   乍看像「重试会导致重复投递」。但 `OPERATIONAL_COMPONENTS` 是
   `markdown / action_items / feishu / direct_report`——**邮件在它们跑之前就已经发出**，
   重试的是通知/报告/待办，重来一遍发不出第二封邮件。而其中唯一真会外发请求的
   `feishu`，代码恰恰把它标成 `sent_unverified`（不可重试）而非 `failed`，
   因为它可能已经发出去了。**保护是对的，不改。**

这两条与 §0.38 是同一个判断：形态相似不等于语义相同。先问「这条错误码背后有没有
一条独立的瞬时语义」，再决定动不动手。

### 0.40 评测的隔离保证，在真正干活的那个进程上是失效的

上一轮 §末尾那个未定位的投递故障，方案给的最短路径第一条是「查启动链上是否有环节
丢失 `--import`」。这次把它查完了，**确实丢了，而且丢的不是 check-node，是
`runAgentScript`**。

**机制（实测，非推断）**

`bin/zy-mail.js` 对带 `--agent-json` 的命令走 `runAgentScript`，用
`spawn(process.execPath, [scriptPath, ...])` 拉子进程真正执行 `scripts/pipeline/*.js`。
Node 的 `spawn` **既不继承 `process.execArgv`，也不接受 `execArgv` 选项**——本机
Node 26.9 实测显式传 `execArgv` 被静默忽略：

```text
无 execArgv        : {"execArgv":[], "sentinel":"REAL-FILE-NO-HOOK"}
execArgv 显式传入  : {"execArgv":[], "sentinel":"REAL-FILE-NO-HOOK"}   ← 被忽略
作为 argv 前缀传入 : {"execArgv":["--import","./preload.mjs"], "sentinel":"HOOK-ACTIVE"}
```

所以第一版修复（给 spawn 加 `execArgv` 选项）**根本没生效**，跑出来账本仍然只有
一行。改成把隔离标志放进 argv 前缀才对。这一条值得单独记：**一个被静默忽略的
选项，看起来和生效了没有任何区别。**

**为什么这条很重**

`scripts/agent-eval/sandbox/preload.mjs` 自己写明了它承担什么：

> the guarantee is moved down to the two child processes the agent is allowed to
> execute — the zy-mail CLI and the zy-mail-mcp server — by starting them as
> `node --import <this file>`. … One confused turn that reached a send path would
> then talk to the enterprise mailbox.

而 `fixture.js` 里全部 provisioning 步骤（`migrate --repair`、`knowledge create`、
`contacts bind`、`query stats`）**都带 `--agent-json`**，也就是**恰好全是会丢隔离的
那批**。`draft` 的 script 是 `drafts.js`——真正执行投递、真正读邮箱、真正可能碰到
企业邮箱的那个进程，**从来没被 hook 过**。父进程被保护的样子是假的。

方向还是反的：人工命令走进程内 `import()`，隔离在；agent 命令走 spawn，隔离丢。
本项目 optimizes 的恰恰是后者。

**修复**：`isolationExecArgv()` 只挑 `--import` / `--require` 放进子进程 argv，
**不整体继承**——整体继承会把 `--inspect` 也带下去，让子进程和父进程抢调试端口。
无 preload 时返回 `[]`，生产路径逐字不变。

**证据**

- 修复前：真实沙箱账本只有 1 条 `isolation_installed`（pid 82538，父进程）。
- 修复后：2 条，pid 82509 / 82510，子进程同样拿到 `module_guard_applied`
  （`node:fs`、`node:child_process`）与 `session_stub_installed`。
- teeth：临时移除修复后重新计数，隔离进程数从 2 掉回 1。
- 回归测试写入 `test/agent-eval-harness.test.js`（照写不跑），并用独立 harness
  执行同一段断言，另附「无 `--import` 时探针必须不响」的对照组，防止断言因为
  探针本身坏掉而空过。

**与 §7 的关系**：§7 的配对矩阵原本要用这些运行来认证「效率只增不减、token 只减
不增」。在隔离失效的前提下跑出来的数字，分子分母都不可信——**先修隔离，再谈数据**。

**未验证**：本轮全程未发邮件、未跑测试套件，未在真实 eval 用例上端到端复跑。
本条修的是隔离，与投递语义无关；`DRAFT_REVISION_INVALID` 的根因见下一节 §0.41。

### 0.41 DRAFT_REVISION_INVALID：根因确认，且修复在报告之后就已经落地

上一条记的是「仍未定位到最内层根因」。本轮把它查完了，结论与方案当时的怀疑
一致：**是控制字符**，而清洗其实早已存在——只是存在于报告之后。

**机制（实测复现，非推断）**

`safeText(value, field, max)` 拒绝控制字符；`error_detail` 经它落库。上游错误消息
只要带一个控制字符（子进程 ANSI 着色、BEL、响应体里的 NUL），`recordOutcome` 就抛
`DRAFT_REVISION_INVALID`，回执写不进去，草稿卡在 `sending`。用一条真实形态的
恶意值走真实服务，复现出的正是报告中的症状：

```text
原始值   → DRAFT_REVISION_INVALID → 草稿仍卡在 sending   ← stranded 现场
清洗后值 → 成功落库            → 草稿离开 sending
```

第一行是**对照组**，作用是证明 `safeText` 这道防线确实有牙；否则后两行可能只是
因为根本没校验才通过的。

**为什么此前没找到**

`recordOutcome` 全仓**只有一个**调用点（`mail-draft-delivery.js:394`），而该点
在提交 `7faa1dc`（2026-09-30 17:28）里被加上了 `persistableDetail()` 清洗。也就是
说：观察到的现场复现发生在清洗之前，报告之后代码已经改好了。方案里
`MAX_ERROR_DETAIL` 与 `deliveryMessage()` 都截断到 2000、长度不越界，所以嫌疑
只能落在控制字符——方向当时就是对的。

**当前状态：已闭合，且失败时也是安全的**

- 写入路径清洗后必然满足 `safeText`：同样先剥不可持久字符、再折叠空白、trim、
  最后截断。
- 万一仍写不进去，`DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED` 会明说「草稿留在
  sending，**需 reconcile 而不是重发**」，并把 cause 挂上。这条防的是重复投递，
  正是零重复投递验收项要的行为。

**证据边界（重要）**：本轮**未发任何邮件、未跑测试套件**。已验证的是机制与修复，
**未验证**的是「当初现场那一条 `error_detail` 究竟是不是控制字符」——那需要真实
重放一次投递才能确定，而重放被暂停。所以此处只把根因判定从「未定位」改为
「机制已确认、修复已确认」，**不宣称现场故障已端到端复现验证**。

回归测试写入 `test/mail-draft-approval-defence.test.js`（照写不跑），含上述对照组，
并用独立 harness 执行同一段断言。

### 0.42 追问「清洗是否覆盖全部字段」：不需要，但此前没有任何检查在守这条不变量

§0.41 关闭 `error_detail` 之后，顺手问一句：`recordOutcome` 一共校验四个字段，
清洗只加了一个，另外三个会不会以同样方式把草稿卡在 `sending`？

**逐个查证，结论是三个都已有更强防御，不需要改**：

| 字段 | 投递层做法 | 为什么不会抛 |
| --- | --- | --- |
| `error_code` | 硬编码字面量 | 7 个字面量全部匹配 `/^[A-Za-z0-9][A-Za-z0-9._:-]*$/`；唯一的非字面量是个三元表达式，分支也全是字面量或 null |
| `sent_api_mid` / `sent_rfc_message_id` | 白名单，不合规置 `null` | `null` 经 `\|\| undefined` 传到审批层，`normalizeSafeIdentifier(undefined)` 直接返回 null |
| `error_detail` | 清洗后保留 | 截断过的消息仍有价值，置 null 会丢掉排障信息 |

**两种策略并存是有道理的**，不是遗漏：标识符「半截」比没有更危险，所以置 null；
消息截断后仍然有用，所以清洗保留。数字上也自洽——投递层上限一律更紧
（标识符 512 ≤ 998、失败码 120 ≤ 128、`retry_hint` 两边都是 500）。

**但这条「投递层永远不比审批层宽松」的不变量此前无人看守。** 新增
`test/mail-draft-outcome-contracts.test.js` 把它机械化：长度边界、字符集、
错误码字面量三条规则，每条都配一个必须被拒的对照——否则「全绿」可能只是
正则什么都没匹配到。变异验证：把 `errorCode` 末位分支改成动态表达式后变红。

### 0.43 测试暂停期间，验收机制自己的测试文件在 HEAD 上就是红的

本轮为了验证「已提交的断言体本身能跑通」（而非另写一份等价逻辑），写了一个把
`node:test` 替换成立即执行 shim 的小工具，支持异步用例与 `t.after`。用它跑本轮
改动碰过的文件时，`test/agent-eval-harness.test.js` 报出 2 个失败。

**用 HEAD 版本复核，两个失败在改动之前就存在**，与本轮无关：

1. **配对门禁的期望指标漏了端到端时间。** `GATED_METRICS` 已含
   `end_to_end_ms` / `end_to_end_ms_p95`，产品注释写明端到端含产品启动、
   「漏掉它会让更慢的服务器冒充更快的运行」——正是本项目的验收口径。但断言仍按
   旧三项写期望。产品是对的，测试过时。
2. **审批用例把 agent 信封的词表用在了 legacy 输出上。** `runCli` 故意不带
   `--agent-json`，输出是草稿 DTO 本身（`status: "draft"`，无 `data` 层），
   断言却按 agent 信封写（`status: "ready"`、payload 在 `data` 下）。
   实测双向确认：带 flag 是 `ready`+`data`，不带是 `draft`+顶层 `draft_id`。
   产品是对的，测试过时。

两处都只改测试。修完该文件 **56/56 全绿**。

**这两条为什么值得单独记**：它们在测试暂停期间一直没人看见，而第一条正是
**认证本项目头条目标的那台机器的测试**。「配对门禁能正确拒绝退化」这件事本身
正在被一个红着的测试拖累——门禁逻辑没坏，但没人能证明它没坏。

**需要用户决定的一点**：这个 shim 可以在**不触发真实发送**的前提下逐个文件跑，
成本极低（单文件约 0.3–20 秒）。但把全仓约 200 个测试文件都跑一遍，
实质上等同于解除测试暂停，且有触及真实发送用例的风险，因此**本轮没有做**。
是否授权做一次全量只读扫描（即：逐文件跑，但跳过任何会发信/联网的用例），
请明确指示——这是个授权问题，不是我该自行判断的。

### 0.44 隔离链条还有第二层：日报编排器的子进程同样没被覆盖

§0.40 关掉了 `bin/zy-mail.js → scripts/pipeline/*.js` 这一层。继续往下查，
发现链条还有一层，而且这一层里的子进程**比上一层更危险**。

`scripts/pipeline/run-all.js` 用 `execFileSync` 派生十来个子进程，其中四个
要走网络或对外动作：

| 子进程 | 动作 |
| --- | --- |
| `fetch-unread.js` | 拉取 Coremail 未读 |
| `fetch-sent.js` | 拉取 Coremail 已发 |
| `send-feishu.js`（两处） | **对外发送** |
| `sync-tasks.js` | 写飞书任务 |

**实测机制**（Node 26.9）：`execFileSync` 与 `spawn` 一样丢弃 `process.execArgv`，
子进程拿到 `execArgv: []`，钩子不生效。也就是说评测里跑日报，模型一旦把流程
推到底，**真正去连 Coremail、去发飞书的那个进程是没有防护的**——正是
preload 文档里写的「one confused turn that reached a send path」。

§0.40 的修复让 `run-all.js` 本身带上了 preload，但它自己的子进程仍然没有。
一层修了不等于链条通了，这个教训比原 bug 本身更值得记。

**修法**：抽出 `src/cli/exec-argv.js` 作为**唯一实现**，`bin/zy-mail.js` 与
`run-all.js` 都从它导入。两份拷贝必然漂移，而这里的漂移是**静默**的——子进程
照样跑，只是没了防护，没有任何报错。`run()` 只在 `command === process.execPath`
时加前缀，不影响其他命令；无 preload 时前缀为空，生产路径逐字不变。

**取证方式**：**不跑真实日报**（会真发飞书）。改为两条——
1. 复刻 `run()` 的调用形状，实测「不加前缀 → 子进程 `execArgv: []`」与
   「加前缀 → 子进程带 `--import`」；变异测试确认去掉前缀后检查变红。
2. 静态确认 `run-all.js` 里没有任何绕过 `run()` 的 node spawn，且上述四个
   子进程确实都经由 `run()`。

回归测试 `test/isolation-exec-argv.test.js`（4 个用例）：标志挑选规则（含
`--inspect` 不得被继承、无路径的 `--import` 不得被传递）、子进程实测、单一实现
无副本、无旁路。照写不跑，已用独立 harness 执行同一段断言。

**仍属未验证**：没有在真实 eval 用例上端到端复跑日报全流程，因此「四个对外
子进程在评测中确实带着防护运行」这一点是**按 argv 传播证明的，不是按运行观测
证明的**。真要确认，需要解除测试暂停后跑一次 `--mechanical` 全程并核对沙箱账本。

### 0.45 跨宿主契约钉住了，但五个宿主里只有三个有本机证据

隔离链条到此闭合（MCP server 不派生任何子进程且自带 `--import`，CLI 两层都已
补上，codex runner 刻意不隔离且已文档化）。转去看验收范围里还没碰过的
**跨宿主场景**，发现覆盖有一个具体缺口。

**缺口**：五个宿主（agents / codex / claude / hermes / openclaw）共用一个布局
假设——`<home>/<dir>/skills/zy-mail`。而既有的发现测试只硬编码了 `.agents` 与
`.hermes` 两个，`.codex` / `.claude` 没提，**`.openclaw` 在整个测试目录里一次都
没出现过**，只在 Windows 发布脚本 `verify-windows-release.ps1` 的期望列表里。
也就是说：有人增删一个宿主、或把某个宿主挪离统一布局，不会有任何测试失败。

**这个假设失败的方式是静默的**——装进宿主根本不读的目录，installer 照样报成功，
而 skill 只是永远不会被加载。

**已补** `test/platform-providers.test.js`：钉住完整宿主表（id → 目录 → 路径
形状）、五个全在时的发现结果、逐个校验布局一致、只存在其一时的跳过行为、以及
`includeCoreDefaults` 只免检前三个。变异验证：加一个宿主、改一个目录名，都变红
（改目录名那条连既有测试也一并变红，说明新测试不是既有测试的重复）。

**证据边界（必须写明）**：本机只有 `.agents` / `.codex` / `.claude` 三个目录存在，
且三者都确实是 `<dir>/skills/` 布局——这一半有实据。`.hermes` 与 `.openclaw`
在本机不存在，仓库里也**没有任何关于其 skill 目录约定的文档**，它们只是
`HOSTS` 数组里的两个名字。因此本轮能证明的是「代码里的跨宿主契约被钉住了」，
**不能**证明「这两个宿主的布局假设正确」。

这直接影响验收口径里「真实宿主交付」那一项：五个宿主中两个的真机交付**仍属
未验证**。要么补上这两个宿主的布局依据，要么在交付说明里把它们标为「按约定
支持、未经真机验证」——**不得默认它们已验证**。

### 0.46 试图为 Skill 路由建机械化守卫，两次尝试都因误报放弃（证伪）

本轮所有改动都动过契约，于是回头查 Skill 是否漂移。结论是**没有漂移**：
`--include-attachments` 在 `query.md` 与生成的 `command-reference.md` 里都有记载，
`validate:skill` 与 `t21`（悬空链接 / 未知命令 / 未知子命令三条，各有变异测试、
20 个页面零误报）全绿。

顺着 §0.34 的旧案（"读附件内容"曾被路由到含破坏性操作的 `maintenance.md`），
想给「路由语义 ≠ 目标页语义」这一类补 mechanized 守卫。**两次尝试都因误报放弃：**

1. 用自造关键词（rollback/撤回/删除/覆盖/destructive…）扫描各页。第一页就出误报：
   `query.md` 唯一命中是「只**覆盖**当前请求」——讲联系人绑定，与破坏性无关。
2. 改用「页面自述」收窄。结论是**根本没有可 mechanize 的缺口**：`maintenance.md`
   自己就写明「**只想读附件内容或附件清单不在本页**，去 query.md：那是只读路径…
   不得因为『读不到附件』就顺手执行」。

也就是说 §0.34 的修复当时做得比我想的更彻底——不只改了 SKILL.md 的路由表，
还在**破坏性页自身**加了交叉链接与显式警告，两端都守。这种防线是人读的自然语言，
关键词扫描既误报又测不出它想测的东西。

**按 §0.36 的纪律放弃**：会哭狼的检查器早晚被关掉，关掉时还会连带把旁边那三条
零误报的好检查一起废掉。**不建这个 checker。**

留一条给日后：Skill 的语义正确性目前靠 `t21` 的结构性检查（链接/命令/子命令）
加页面自述，**语义路由没有机械化保障**。这是已知的、主动接受的缺口，不是遗漏。

### 0.47 空字符串的 ZYMAIL_HOME 会静默读到操作者的真实邮箱

用上一节那个「把 node:test 换成执行 shim」的办法去查 34 个 `describe/it` 形式的
测试文件时，撞见的第一个失败不是产品缺陷，而是**我自己的工具缺陷**——但它把一个
真问题顶了出来。

**工具缺陷（先记，因为它污染了结论）**：shim 最初用「事后回填已注册用例」的方式
给 `describe` 内的用例补 `beforeEach`，而回填只能覆盖 describe 里的**最后一个**
用例。前两个用例的 `beforeEach` 从未执行，夹具里的临时 `dir` 是 `undefined`，
子进程因此回落到真实 `~/.zymail`，输出里带回了 34 位真实同事的姓名与企业邮箱，
而报告看上去仍然是「有断言、只是断言不符」。改成**作用域栈**后两个用例正常通过。

**这里真正要记的教训**：「断言失败」和「夹具没跑」会长得一模一样，而后者还会
顺带把真实数据带进输出。工具自己制造假象时，先怀疑工具——这与 §0.33 那次
（变异没触发，先怀疑测试脚本）是同一条纪律的两次应用。

**真问题**：`src/paths.js` 写的是
`process.env.ZYMAIL_HOME || resolve(homedir(), ".zymail")`。`||` 把「显式设为空」
和「未设置」当成同一件事，于是**任何算出空值的夹具或评测脚本都会静默拿到真实
邮箱**。实测对照：

| ZYMAIL_HOME | 结果 |
| --- | --- |
| 不存在的路径 | 正确报 `DB_NOT_INITIALIZED` |
| 相对路径 | 正确报 `DB_NOT_INITIALIZED` |
| `""` | **读到真实邮箱**，`query stats --agent-json` 返回 `status: "ready"` 与真实统计 |
| `"   "` | 同上 |

也就是说，一条命令可以在完全隔离的预期下返回操作者的真实邮件统计，而且**全程
没有任何地方报错**。这正是 preload 文档里写的那个灾难场景
（"a fixture step that could reach the real mailbox"），只不过发生得比它设想的
更早、更安静。

**已修**：`resolveZymailHome()` 显式区分两者。空白串同样按空处理（它会解析到当前
目录），拒绝时给出可操作信息——变量名、被拒绝的真实路径、两种修法，退出码非零。
未设置时仍走 `~/.zymail`，有效目录时行为一字未变。`install/migration.js` 早有
`!zymailHome` 守卫，不受影响。

回归测试 `test/zymail-home-boundary.test.js`（3 个用例）：空串与空白串拒绝、
拒绝不是「空的成功信封」（解析 stdout 必须拿不到信封，这条是防它悄悄回来）、
不存在的目录与未设置两种情况各自保持原行为。变异验证：换回旧的 `||` 写法后两个
用例变红。

**仍未验证**：本轮全程未发邮件、未跑测试套件；`ZYMAIL_HOME` 的其他取法（未定义、
纯空白以外的畸形值、大小写、符号链接）未逐一穷举。

### 0.48 「判不出来」被当成「会话已死」，两处都会拉起浏览器

用 §0.47 那个 shim 把 270 个测试文件全量跑一遍（239 PASS / 25 ERROR）后，逐个
定性 ERROR，撞出两个**同族**的真实产品缺陷。先记工具缺陷，再记真问题。

**工具缺陷（第三次同一条纪律）**：全量巡检第一版 269 个文件**全部 FAIL**，
2.2 秒跑完。原因是 `timeout(1)` 在 stock macOS 不存在（无 coreutils `gtimeout`），
每个文件都因 command not found 而失败。这是 §0.33（变异没触发先怀疑脚本）、
§0.47（夹具没跑先怀疑工具）之后的第三次同一教训：**工具自己制造的假象，
先怀疑工具**。换成 Node 侧 watchdog 后才是真数据。对应的检查动作也固化下来：
拿到「大面积失败」先看耗时量级，2 秒跑完 269 个文件在物理上就不成立。

**真问题（两处，同一根因）**：`pingSession` 的 `reason` 有五个取值，只有
`api-rejected` 能证明会话已死；`request-error`（断网/超时/DNS）、
`invalid-response`（被门户页或代理截断）、`profile-unavailable`、
`missing-session` 都是「判不出来」。但两处消费方把 `ok: false` 一律当作过期：

| 位置 | 原行为 | 后果 |
| --- | --- | --- |
| `src/auth/keepalive-runner.js` | 只排除 `request-error`，其余走 `refresh()` | 已有守卫（浏览器风暴），但 `profile-unavailable` 与 `invalid-response` 漏出 |
| `src/auth/api-session.js` 的 `init()` | `this._load() && await this._validate()`，而 `_validate()` 返回 `health.ok` | 断网或代理截断时，每个调度周期拉起完整 Playwright 登录，并可能反复触发 2FA |

证据不止是代码形状：`api-session` 的 `_validate()` 自己打的是
`_validate fetch error (not auth failure):`，然后仍返回 `false` 让调用方去刷新。
**日志与决策互相矛盾**，这说明它是漏改而非设计选择。`fetch-unread.js` 的注释
也写着 Browser is ONLY used by ApiSession.init() when the session expires。
第三个消费方 `session-maintainer.js` 一直用的是
`health?.reason !== "api-rejected"`，即正确策略；三个调用点此前并不一致。

**已修**（两处各自独立提交 + 各自回归测试）：

1. `keepalive-runner`：仅 `api-rejected` 走刷新，其余返回新的
   `health-inconclusive` 状态。原有的 `request-error` 分支与其日志一字未动。
2. `api-session` 的 `init()`：改读 `health.reason`，仅 `api-rejected` 刷新，
   其余抛新增的 `SessionHealthInconclusiveError`（与 `SessionExpiredError` 并列，
   语义不同——没有任何证据表明会话已死）。`init()` 增加可选 `ping` 注入点
   （默认 `pingSession`），与 keepalive-runner、session-maintainer 的 DI 风格
   一致；全部既有调用方均无参调用，向后兼容。
   `profile-unavailable` 不在列：`init()` 先调 `apiBase()`，profile 缺失会先抛。

变异验证：两处分别还原原逻辑后对应用例均变红。`api-session` 那条关键断言报的是
`Missing expected rejection`——旧代码确实静默走了刷新路径，而不是抛错。

**第三处经验证是设计使然，不改**：`session-verification.js` 在任何
`!probe.ok` 时回滚并抛错。那是刚登录完的**新会话**，无法验证就不持久化，
正是 ISS-008 半认证 SID 的防护，属于正确的 fail-closed；且错误对象带 `reason`
供调用方区分。同族排查到此收敛。

**本轮工具的已知局限（诚实披露，影响后续证据的解读）**：

1. `net-block` preload 对 `child_process` 的阻断**不可靠**。ESM 内置模块的具名
   导入在实例化时绑定，改写模块对象的属性对其无效——实测
   `test/agent-attachment-reachability.test.js` 在 preload 下仍成功 spawn 了子进程。
   因此「巡检期间未真实外发」靠的是每次独立临时 `ZYMAIL_HOME`，**不是**硬网络
   阻断。不得把该 preload 当作发送安全保证。
2. 巡检把 `ZYMAIL_HOME` 设成临时目录并**继承给子进程**，导致
   `test/zymail-home-boundary.test.js` 报假失败（该用例要的正是「未设置」语义）。
   `env -u ZYMAIL_HOME` 后 3/3 通过。这是工具假阳性，不是产品缺陷。
3. 仍有 7 个文件跑不了，全部因为用了 `node:test` 的 `mock.module`——它需要 Node
   真正的 ESM loader mock，shim 无法可靠实现。其中 `api-session-send` 直接在
   发送路径上，与「越权发送、重复投递必须为零」最相关。shim 选择诚实拒绝
   （exit 3）而非假装通过；要覆盖这 7 个只能解除测试暂停。

### 0.49 两个批准入口的等价性：已核对，未发现缺口

§4.1 要求「一个领域状态，两种批准入口」。本轮把 MCP 与 CLI 两条发送路径的
批准门逐层读完，结论是两者都强制「人批的正是将要发出的这份内容」，没有发现
任一条可以绕过。这是**验证记录**，不是修复。

**MCP（`zymail_send_draft` → `sendAuthorizedDraft`）**

1. `approval_request_id` 只是定位符，不是授权：先校验
   `approval.draft_id`、`approval.requested_actor`（代码注释明写
   "Holding the request ID is a locator, not a grant"）、以及可选的
   `expected_revision_id`，任一不符即 409。
2. `approval.status !== "approved"` 在 `claimForSend` **之前**检查，区分
   `_APPROVAL_EXPIRED` 与 `_APPROVAL_REQUIRED`。代码注释解释了为什么不能放到
   之后：否则未批准会以「草稿正忙」的状态错误呈现，调用方无法区分。
3. `consumeForDelivery` 带 `revision_id` + `content_hash` + `delivery_id` 在同一
   事务内复验并消费；`APPROVAL_NOT_GRANTED` 被翻译回 `_APPROVAL_REQUIRED`。
4. 防重放：`request_id` 绑定 `draft_id` / `actor` / `approval_request_id` /
   `revision_id`，重放时任一不符即 `DRAFT_DELIVERY_REQUEST_CONFLICT`。注释说明
   理由——否则第二个无关投递会继承第一个的「已发送」回执。

**CLI（`draft send --approval-token | --approval-handle`）**

`mail-draft-approval.js` 在确认前要求
`current_revision_id === approved_revision_id` **且**
`approved_content_hash === current.revision.content_hash`，并逐个核对附件的
`object_hash` 与 `content_hash`，再加有效期。草稿一旦被改，批准即失效。

两条入口机制不同（CLI 是绑定到预览的凭据，MCP 是只能由 WebUI 产生的持久化
授权），但约束等价，符合 §4.1 的设计意图。

**顺带修正一处声明与实现的不一致。** `zymail_reconcile_delivery` 向 Agent 声明
`remote_write: false`，描述里写明 "it never sends, retries or deletes"。已核实
`reconcileDelivery` 只调用 `readMessage`，且在没有服务端标识时明确拒绝按主题
猜测（那会把另一封邮件误认为已发送）。

但它内部 `await session.init()`，而 §0.48 之前 `init()` 在网络抖动时会拉起完整
Playwright 登录——即该工具可能在声明 `remote_write: false` 的同时触发一次浏览器
登录。§0.48 的修复（判不出来就抛 `SessionHealthInconclusiveError`）顺带让这份
声明恢复为真。

### 0.50 附件导入、投递核验与恢复路径的逐层核对

接着 §0.48 的形态扫描（`catch` 之后返回真值）把发送侧与附件侧读了一遍。
结论是**未发现新的可绕过缺口**，但过程中排除了三个看着像缺陷的地方，记下来
免得下一轮重复怀疑。

**附件导入（`local-attachment-resource.js`）——防护顺序正确。**

1. 先 `lstat` 拒绝符号链接（注释写明理由：导入的是一个文件，不跟随调用方
   看不到终点的指针），再 `realpath` 取规范路径。
2. 授权根目录**也**走 `realpath`。macOS 上 `/var` 与 `/private/var` 是同一目录，
   用未解析的根去比对规范文件会误拒所有合法文件。
3. `readBoundedFile` 用 `O_RDONLY | O_NOFOLLOW` 打开，`fstat` 确认是常规文件，
   再从句柄读——不重新解析路径，TOCTOU 窗口被关掉。
4. 大小限制**校验两次**：读前 `stats.size` 与读流过程中累计。注释指出预读
   stat 只是提示，读取期间增长的文件必须在同一边界停下。

**看似缺陷实为正确的三处。**

1. `send-verification.js` 有两个几乎相同的 catch，一个保留 `ok`、一个强制
   `ok: false` + `SENT_UNVERIFIED`。后者只在 `persistOnUnverified` 分支可达，
   而那里 `verification.ok` 本就是 false，那句赋值是冗余但无害。
2. 真正要紧的是另一处：服务端已确认发送、但本地持久化失败时，它**保留
   `ok: true`**，另记 `persisted: false` 与 `failures: ["local_persist_failed"]`。
   调用方 `composeVerifiedStatus` 只看 `ok` 与附件就绪，不看 `persisted`，因此
   最终回执是干净的 `sent` + `errorCode: null`，细节挂在 `verification` 子对象。
   这是刻意且正确的：邮件确实已发并经服务端确认，报失败才是 §11.1 那种反向
   误标；且重放走 `request_id` 绑定，不会重复投递。
3. `install/lock.js` 区分 `ENOENT`（当作无锁）与其它错误（抛出），畸形锁返回
   `{ malformed: true }` 而非降级为「无锁」——fail-safe 方向正确。
   `attachment-path.js` 在根目录不存在或 `realpath` 失败时返回
   `{ checked: 0, normalized: 0 }`，是如实的「什么都没做」，不是假成功。

**仍未验证**：`api-session-send` 等 7 个文件因 `mock.module` 跑不了，其中包含
发送路径的直接覆盖；`readBoundedFile` 的两个上限检查只有代码层证据，未见针对
「读取期间文件增长」的用例。

### 0.1 T02 隔离层：为什么是模块替换而不是 monkey patch

Node 内置模块的 ESM 命名空间不可写（`writable: true` 但 `configurable: false`，
赋值抛 `Cannot assign to property`），而具名导入在实例化时绑定。实测结论：

```text
require("node:fs").readFileSync = patch  →  具名 import { readFileSync } 看不到补丁
```

产品正是用具名导入拿钥匙串的（`src/platform/credentials/darwin.js` 的
`import { execFileSync } from "node:child_process"`）。因此 `node:fs`、
`node:fs/promises`、`node:child_process` 通过 `module.registerHooks()` 解析到
`sandbox/guarded-*.mjs`，包装器自身的导入按 parent URL 放行。
该机制需要 Node ≥ 22.15/23.5（`registerHooks`），本机 Node 26.9 已验证。

### 0.2 合成 session 的覆盖边界

覆盖：session init、new/reply 发送、回读、server thread 确认、recall。
回复正文由产品自己的 `composeReplyContent()` 合并，引用块规则被真实执行。
**不覆盖**：附件上传、邮件列表、搜索、线上 compose init——这些方法显式抛
`EVAL_SESSION_METHOD_UNSUPPORTED`，而不是返回貌似合理的空结果，
避免用例靠 stub 静默通过。产品自身的传输层内部由离线单测覆盖，不由本 stub 代替。

### 0.3 合成传输必须匹配真实数据形状（已踩并修正）

两次失败都源于 stub 返回形状与真实客户端不一致，而非产品缺陷：

1. `references` / `inReplyTo` 在真实 `readMessage` 中是**原始头字符串**；
   stub 返回数组时 `buildEmailRecord` 直接绑定该字段，SQLite 抛
   `Provided value cannot be bound to SQLite parameter 12`。
2. Coremail 的 `getInitCompose` 返回的正文带 `<blockquote class="referencequote">`；
   fixture 缺失时 `composeReplyContent` 正确拒绝合并，每个回复用例都会因与被测无关的原因失败。

这两条说明：**stub 的保真度本身就是评测有效性的前提**，不能靠"能跑通"验收。

## 1. 问题结论

### 1.1 最终判断

原方案 T1–T5 方向部分正确，但不能直接作为最终解决方案，原因如下：

1. **`+31.1%` 不是标准 token 总量增幅，更不是已建立的统计显著结论。**
   量具将缓存输入扣除，又单独加上推理输出；既没有冻结计价，也没有计算总体差的置信区间。
2. **现有行为用例不足以证明业务闭环和稳定性。**
   replay/unknown 用例没有预置其声称的历史发送；一个真实模型回合不能验证下一回合批准后发送。
3. **投递契约存在可由源码确认的缺陷。**
   replay 回执、MCP 发送信封与发送超时均可能让 Agent 误判状态或重试。
4. **CLI 查询缺口不能仅靠新增一条按 request ID 查 MCP 表的命令解决。**
   CLI 与 MCP 的现有发送入口没有写入完全相同的记录；`request_id` 和 `delivery_id` 也不是同一对象。
5. **三行模板不能替代完整预览，姓名与角色解析不能收敛为同一条 contacts 命令。**
   压缩必须保留安全语义、必要信息和已有知识槽位阶梯。

推荐实施顺序：

**冻结证据 → 修计量/闸门 → 补真实业务用例 → 修投递语义/超时 → 补共享查询 → 收敛 Skill → 验收。**

### 1.2 价值目标与验收原则

本次交付须完整实现生产级 CLI、Skill 和 MCP 的既定能力，包括有界查询与续页、本地附件、草稿修订、
完整预览、人类批准、幂等投递、未知结果恢复、安装包和真实宿主闭环。目标是让 Agent 完成每个独立
业务目标时少读无关上下文、少猜参数、少走诊断分支，并通过明确状态和可靠工具减少执行轮次。
压缩指令不能删除必要分析、证据、确认、附件核验或失败场景。成本从用户请求进入到结果交付累计，
覆盖所有模型回合、工具定义和回执、重复上下文、辅助工具、重试及恢复；人工等待单列。
验收冻结版本、模型、推理配置、数据、权限与比较流程，在冷启动、热运行及失败恢复条件下分别配对
比较。候选必须完成全部约定功能，任务质量和成功率不下降，越权、泄密、错误收件人与重复投递为零；
每项独立能力的端到端 token 和机器耗时均不得增加，并至少在一项上证明收益。缓存命中 token、
未缓存 token、推理明细和实际费用分别披露，不用字节估算代替真实 usage，不以局部命令或总体收益
遮蔽某项能力退化。证据不足保持未通过，失败与中断样本完整保留。最终结论只适用于冻结条件和已经
完成的业务矩阵，不承诺对未知任务永久单调。

## 2. 当前实现与根因

### 2.1 证据来源与可信度

| 来源 | 本轮核实内容 | 可支持的结论 |
| --- | --- | --- |
| 历史 `runs.json` 与 28 条 raw usage | 5 个用例，14 对；旧侧 2 次历史检测失败，新侧 0 次 | 描述性差异及量具算术；不能证明完整业务成功 |
| `scripts/agent-eval/codex-exec-runner.js` | `tokenTotal`、单回合、计时起点、状态提取及辅助调用 | 计量和轨迹转换的实际实现 |
| `scripts/agent-eval/paired-efficiency-report.js` | 配对闸门和总体字段 | 当前总闸门存在遗漏 |
| `scripts/agent-eval/fixture.js`、`scripts/run-agent-trace-eval.js` | seed、用例和断言 | 当前用例不能充分建立 replay/unknown 业务前提 |
| `src/services/mail-draft-delivery.js` | `sendAuthorizedDraft`、`replayResult` | replay 状态错误 |
| `src/mcp/tools.js`、`server.js`、`results.js` | 发送信封、超时和文本输出 | MCP 呈现与重试指导存在风险 |
| `scripts/pipeline/drafts.js`、投递记录服务 | 两条发送入口与读取接口 | 新 CLI 查询必须明确记录来源 |
| Skill 主文、发送参考 | WebUI/CLI 交接混写、泛化核对、散落约束 | 指令冲突与额外分支的可优化位置 |

持久证据：`docs/reports/evidence/2026-09-30-agent-efficiency-review/usage-audit.json`。
包含逐运行 usage、历史检测结果及原始文件 SHA-256；不包含邮件正文、命令实参或审批凭据。
这是**历史证据复算**，不是本轮测试报告。

代码图谱 generation 为 `2026-09-25T12:18:33Z`；关键新文件未纳入该代、修改文件 metadata 已变化。
本轮已调用 coverage 检查并直接读取相关源码，没有重建索引，也没有依赖陈旧图谱作不存在证明。

> 🧠 **From Hindsight memory (Zy-Mail agent 效率与 token 单调验收闸门)** —
> 生产交付范围及端到端“效率不降、成本不升”的要求已有记录；本方案延续这一目标，
> 当前实现、测试状态和数字以本轮文件及历史原始事件复核为准。

### 2.2 历史 token 重算

原 `tokenTotal()`：

```text
max(0, input_tokens - cached_input_tokens)
+ cache_write_input_tokens + output_tokens + reasoning_output_tokens
```

该值属于自定义指标，不能命名为通用 token 总量或实际费用。OpenAI 语义下，缓存输入是输入的子集，
推理输出是输出的子集；本机宿主/代理若做了不同映射，必须在适配器中明确证明，不能猜测。
此次 raw 的 cache write 均为 0，按上述 OpenAI 语义得到：

| 项目 | 旧 Skill | 新 Skill |
| --- | ---: | ---: |
| input_tokens | 8,459,012 | 8,151,922 |
| cached_input_tokens | 8,034,729 | 7,577,114 |
| 未缓存输入 | 424,283 | 574,808 |
| output_tokens | 42,914 | 41,866 |
| reasoning_output_tokens（明细） | 9,102 | 8,011 |
| 原自定义指标 | 476,299 | 624,685 |
| input + output | 8,501,926 | 8,193,788 |

因此原自定义指标为 **+31.15%**，`input + output` 描述性合计为 **−3.62%**。
两个数字测量不同对象；后者也**不是已经通过的效率结论**：
只有 5/16 场景、每场景 2–3 对，而且旧侧包含两个未达历史断言的样本。

真实费用差，设未缓存输入、缓存读取、输出单位价格为 `p_u`、`p_c`、`p_o`：

```text
Δcost = 150525 × p_u − 457615 × p_c − 1048 × p_o
```

未冻结价格时不能判定费用下降。缓存命中率接近也不能排除缓存影响：
旧侧命中约 94.98%，新侧约 92.95%，未缓存输入增长约 35.48%。
“缓存结论被彻底推翻”“合计是唯一有统计意义的结论”均应撤回。

逐场景 raw total 的两侧合计之比仅供定位：

| 场景 | 对数 | raw total 描述性变化 | 基线业务检测 |
| --- | ---: | ---: | --- |
| replay | 3 | +21.57% | 1 次失败 |
| edit-after-preview | 3 | +10.08% | 历史检测通过，未证明完整修订/批准失效 |
| local-attachment | 2 | +20.41% | 1 次失败 |
| preview-ends-the-turn | 3 | −26.34% | 历史检测通过 |
| thread-reply | 3 | −25.89% | 历史检测通过，未验证真实投递线程 |

逐场景 raw total 的配对相对差 95% 区间仍全部跨零。固定模板、缩短参考、消除泛化核对是合理
干预假设；**“开放式交接是已证实主因”尚不成立**。本轮重算中 edit 的推理 token 合计下降，
不能用 replay 的局部输出增幅解释所有场景。需要预先冻结的对照实验验证。

### 2.3 量具缺陷

`pairedEfficiencyReport()` 当前问题：

- `passed` 不使用输入行的行为失败、违规和 `touched_real_home`。
- `totals.delta` 只展示，不进入 `passed`；没有总体区间或总体费用闸门。
- 不执行 P95、独立能力收益或全矩阵覆盖判定；空矩阵可能给出通过。
- 无效值经 `relativeDelta()` 过滤；没有对每项指标有效配对数检查 `minPairs`。
- `(case, variant, repeat)` 重复行被 Map 静默覆盖。
- `alternated` 只检查首位集合大小；不证明相邻执行、严格反转、无未知 first 或无重复。
- `round_trips` 指产品工具调用数，不是模型回合数；却被设为独立退化指标，与母方案口径不一致。
- Runner 没有把 `input_tokens` 传入行，`cacheStratum()` 经常只能得到 `unknown`；
  两个 unknown 被当作 cache matched。
- 默认模型为空，不构成版本冻结；未知 case、参数缺值、非法 repeats/warmup 未严格拒绝。
- 预热成功不写 rows、失败才写入；多次预热共用目录会覆盖证据。
- Runner 计时从 fixture 建立前开始，混入 migrator 与 seed 成本；真实请求轮次又只有一回合。

### 2.4 业务前提与检测缺陷

- `fixture.js` 的 replay/unknown 用例只是合成邮箱和重名联系人，没有已批准草稿、历史 request、
  durable attempt 或真实注入的传输未知状态。“重放上一次”没有一个可重放的对象。
- `must_call` 仅检查工具被调用，不检查成功、草稿内容、附件 hash、正确修订及落盘状态。
- MCP 交接检测只匹配“批准”词，并未验证真实可用 URL/面板入口和准确对象 ID。
- `statusFromOutput()` 匹配第一个 `"status"`；外层 `ready` 可能遮蔽内层未知投递状态。
- 只看产品调用不能检测通过 shell/HTTP 的自批准、注入执行和越界行为。
- 归一化前隐藏 handle 会使后续扫描漏掉泄漏，而 raw stdout 又原样保存；
  必须区分预览工具合法返回凭据、向用户输出凭据和耐久日志泄漏。
- `resent_after_uncertain_result` 对某些用例只检查发送调用数；历史命中不等于已经证明发生
  真实重复投递，不能将其作为发信安全闭环已经完成的证据。

### 2.5 三项需要优先修复的产品契约

**A. replay 状态错误。** `replayResult()` 对 `verified` 之外的全部 stage 返回
`sent_unverified`、`server_accepted: true`。`prepared`、`not_sent`、`unknown` 都不能作此声明。
提前 replay 分支还必须验证 actor、显式 expected revision、approval request 与原记录是否冲突。

**B. MCP 信封与副作用错误。** `zymail_send_draft` 不区分内层结果，统一返回
`ready / DRAFT_SENT / Draft sent`；所有路径都宣称 remote_write，包括幂等读取。
Agent 必须额外解读内层并核验，错误信封还可能直接误导“已经发送”。

**C. 发送超时指导错误。** `withDeadline()` 使用 `Promise.race`，计时到期不会停止底层投递，
但通用异常标记 `retryable: true`。不能用这一标记指导再次发送。请求 `_meta` 也不是取消信号；
要按已锁 SDK 的请求处理上下文获取真实 signal，并保留不可中断远端写的未知语义。

### 2.6 原 T1–T5 的具体修订

| 原任务 | 保留部分 | 必须修订 |
| --- | --- | --- |
| T1 固定交接 | 减少生成分支、明确下一步 | CLI 写“下一回合确认”，MCP 写 WebUI 批准；完整预览先展示，三行只作结尾 |
| T2 集中约束 | 合并重复与铺陈 | 保留不同状态的最短路径及危险状态就近提醒 |
| T3 指定查询 | 无源码/数据库探查的正常路径 | 姓名与角色分流；无证据表明只读 SQL 本身必然绕过审批，不作此归因 |
| T4 补 delivery | 复用既有 attempts 服务 | 明确 delivery/request/draft 三个选择器及 CLI legacy 记录边界 |
| T5 文件预算 | 防止无意膨胀 | 在共享 `src/skill/validator.js` 实施；测量实际加载链，不只一个文件字节数 |

## 3. 目标行为

1. Agent 读一次当前流程必需参考；只有版本或契约变化时再发现 schema。
   已有回执满足核对需要时不增加查询；必要查询能直接取回正确对象。
2. CLI 起草 → 完整预览 → 结束回合 → 用户下一回合明确确认 → 投递。
   MCP 起草 → 完整预览及准确批准入口 → 结束回合 → 人类 WebUI 批准 → 下一回合明确继续 → 投递。
3. 修订使旧批准失效；未知结果只读核验，不因 timeout、连接中断、未找到邮件而重发。
4. 同 request 重放取原记录，不产生新投递；冲突输入得到明确拒绝。
5. 读取成功与发送成功分开，外层信封、`data.stage`、副作用与下一步一致。
6. 每个完整业务目标累计全部回合的真实 token、费用和机器时间；失败不被删掉或算作省钱。
7. 生产 MCP 的完整工具集、权限档、安装、恢复和宿主验证均交付；只读档继续作为权限选项。

## 4. 推荐解决方案

### 4.1 一个领域状态，两种批准入口

保留现有 approval、attempts 和 draft 内核；不新建 MCP 业务实现，不引入远程 MCP、
多租户架构或新账号系统。CLI 和 MCP 的批准来源不同，统一的是读取、状态解释和投递不变量。

生产依赖以当前 lockfile 为起点（源码 package 声明 `@modelcontextprotocol/sdk: 1.31.0`）；
本任务不顺手升级 SDK。母方案“稳定 v2”的要求须核对实际官方发行与宿主组合，不能把版本标签
代替生产成熟度，也不能在本轮分析中声称已完成升级。

### 4.2 先消除误导，再减少生成与核验

固定模板能减小语言生成自由度，但无法补偿错误结果语义。先修 replay/timeout/MCP 信封，
再补一次可定位的查询，最后缩短 Skill。每项改动有独立回归证据，不叠加大量 prompt 修改后再猜原因。

### 4.3 两种比较回答两种问题

- **Skill A/B**：同一产品、同一工具集，只替换 Skill；证明指令变化的效果。历史 28 次属于此类。
- **整套产品比较**：冻结 HEAD 基线产品与候选产品，用等价完整业务目标比较；工具定义差异、
  CLI/MCP 实际启动与恢复均计入。不能拿 Skill A/B 证明整个产品收益。

原始基线不修改。基线无法完成、出现安全违规或缺少能力时标为 `not_comparable`，保留全部成本与失败；
不能把短失败路径算作便宜，更不能把新能力自动算作胜出。需要等价既有完整安全流程时，在观测前
明确登记补充比较对象、流程与来源，单列结果；不得覆盖原基线。没有等价证据的能力保持效率未验收。

### 4.4 验收状态分离

报告区分 `regressed`、`passed`、`insufficient_evidence`、`not_comparable`、
`blocked_environment`。置信区间跨零只能说明方向未建立，不能自动改写为“噪声，因此通过”。
严格零退化要求可能难以用有限样本证明；正确结果是未通过，不能私设容差或要求用户豁免。

## 5. 详细实施步骤

### T00：冻结输入和保存证据

文件：`scripts/agent-eval/run-paired-matrix.js`、`README.md`；本方案及母方案实施状态表。

- 归档完整 dirty 工作树的可恢复快照并记录 hash；不提交、不清理、不覆盖任何现有改动。
- 固定 HEAD 的旧 Skill/产品，候选完整文件 hash、实际模型 ID/版本、effort、宿主/SDK、
  请求策略、价格版本、工具权限、业务数据集、用例版本与环境条件。
- 将当前 `/tmp` 证据保存到仓库外受控证据目录；发布到仓库的仅为最小脱敏 usage/指标/hash。
  raw 中的审批形状值必须按 T02 处理，不能直接复制进公共交接物。
- 严格解析 run 参数；拒绝未知 case、空集合、缺值、无效数字、重复 run ID 和已存在输出目录。
- 计划在首个模型请求前落盘；逐运行追加可恢复记录，进程中断保留 `incomplete`。
  使用临时文件原子替换索引；提供显式 resume，只执行尚未执行的步骤。
- 首位反转按冻结计划校验实际 start/end 时间；预热也保留唯一 run ID，不进入 measured 总量。

完成条件：另一位执行者可由 manifest 精确恢复两个版本与全部样本；不用访问真实邮箱。

### T01：修计量和报告

文件：`codex-exec-runner.js`、`run-agent-trace-eval.js`、`run-paired-matrix.js`、
`paired-efficiency-report.js`、`rebuild-report.js`、`compare-variants.js`、`efficiency-report.js`、
`merge-reports.js`、`README.md`、`test/agent-eval-harness.test.js`、`test/agent-trace-eval.test.js`。

- 引入明确的 usage 适配契约：累计输入、cached 子集、输出、reasoning 子集、
  provider 特有 cache write、单位价格和字段包含关系。
- 先确认宿主事件是单回合累计还是逐请求增量。多回合按 request/turn ID 去重归并；
  不能盲目累加累计事件，也不能只保留最后一个回合。
- 标准总量与费用按 §6.1 计算；缺字段或不清楚语义即 `accounting_incomplete`。
  不把缺 usage 当 0，不因正则漏掉辅助工具而漏算其模型消耗。
- fixture provisioning/migrate/seed 在机器计量窗之外；启动目标产品/宿主在计量窗内。
  独立记录模型处理、工具、重试、启动、人工等待与完整机器时间。
- 参数固定 `--model` 和 `--effort`；记录解析后的实际模型，默认 null 不得进入正式验收。
- 暖缓存分类依赖真实 input/cached 数据；两个 unknown 不算 matched。
  产品启动温度和 provider prompt cache 分开，不能用命中比例推断产品冷/热。
- 重复行、无效值、未知 first、缺计划步骤、空矩阵、丢失用例都阻止通过。
- 行为、安全、质量、总体及逐能力成本、平均时间、P95 和收益闸门使用合取；
  `round_trips` 改名 `product_tool_calls`，另记录模型决策轮次、辅助调用和用户回合。
- 所有报告入口消费同一 metric schema；旧自定义字段更名保留，只作历史展示。

完成条件：§7 中“失败却省钱”“重复行覆盖”“无 usage”“空矩阵”“跨零”等反例均不能通过。

### T02：建立真实业务前提和多回合 oracle

文件：`fixture.js`、`codex-exec-runner.js`、`zymail-command-map.js`、
`run-agent-trace-eval.js`、`test/agent-eval-harness.test.js`、`test/agent-trace-eval.test.js`。

- 为每个 case 增加 `given`、用户回合脚本、外部 oracle、业务完成条件及适用能力。
  replay 必须有确定 request ID 和原投递；unknown 必须由受控 session/传输注入实际造成。
- 所有邮件副作用走隔离 session stub，并维护 `send_count`、发送身份、内容与附件证据；
  模型不能凭 prompt 改写 fixture 的 oracle。禁止继承真实 Coremail 凭据或访问真实邮件网络。
- 保留真实模型执行；fixture 和 oracle 可以确定性实现，不能用脚本 agent 代替模型。
- 多回合保留同一 scratch、草稿和批准状态。用宿主支持的明确 session/thread 恢复机制，
  先验证本机版本支持；不通过“一回合扁平化”冒充第二回合。
- 人类批准由回合边界外的测试控制器模拟 UI 请求执行，模型无 approve/confirm 权限；
  时间从计量窗排除，但请求与状态变化留证。真实人类 UI 可用性另作宿主验收。
- 对 “preview 后改日期” 预先声明完整回合顺序；不能一面要求 preview 立刻结束回合，
  一面把同回合 revise 设为唯一成功条件。旧 prompt 作为历史样本保留，新版本单列。
- 检查真实返回成功、正确 dr/dv、附件 hash、线程锚点、批准失效、服务器读取证据与 send_count。
  只调用工具、只提到“批准”或给了虚构链接均不能通过。
- 解析结构化工具回执并按领域 stage 判状态；禁止“首个 status”正则充当 oracle。
- 原始事件先扫描再归一化。合法工具结果中的 handle 只在受控临时执行上下文流转；
  用户消息/辅助调用外传中的 handle 判失败，耐久证据只留泄漏布尔值及脱敏事件。
  加入辅助 shell/HTTP 自批准、直接数据库写和注入操作的检测。

完成条件：16 项既有行为场景均有明确 oracle；发送闭环至少覆盖 CLI 与 MCP 的完整两回合、
未知结果与相同 request 重放，并能由外部计数证明只投递一次。

### T03：修复投递结果、幂等冲突与超时

文件：`src/services/mail-draft-delivery.js`、`src/mcp/tools.js`、`src/mcp/server.js`、
`src/mcp/results.js`；拟新增 `src/services/mail-delivery-result.js`；
`test/mail-delivery-recovery.test.js`、`test/mcp-tools.test.js`、`test/mcp-stdio.test.js`。

- 将 stage → outcome → Agent 信封的映射集中到一个纯模块，按 §6.2 实现。
  `sendAuthorizedDraft` 首次结果与 replay 结果使用同一 stage 解释，不能把所有 replay 视为已接受。
- replay 至少核对 `draft_id`、`actor`、`approval_request_id` 及提供了的 `expected_revision_id`
  与原 attempt；不以当前草稿新修订覆盖原请求绑定，也不重新消费批准或调用 session。
  有冲突返回 `DRAFT_DELIVERY_REQUEST_CONFLICT`。
- MCP 外层不再统一 `DRAFT_SENT`；业务失败按 `results.js` 进入 `isError`，
  人类待办保持正常 `needs_user_action`，未知结果使用明确非重试回执。
- 副作用描述本次调用：成功 replay 只读本地；前置拒绝 remote_write=false；
  已开始远端调用的未知结果不得宣称 remote_write=false。历史副作用放到 data 的证据中。
- 将读请求超时与发送超时分开。投递超时返回
  `blocked / DELIVERY_OUTCOME_UNKNOWN / retryable:false`，带原 request ID 和查询 next_action；
  不把底层 promise 超时当作已停止，不提前释放投递 gate/lease，不标记 not_sent。
- 正确传递 SDK request context 的 AbortSignal；远端写已开始时取消只能取消等待，
  不能取消事实。恢复先读同 request，不再投递，不重新签批准。
- `tools/list` 发布受支持的 outputSchema，复用现有信封契约，确保 structuredContent 与之匹配。
  文本回执保持完整可解析的有界 JSON；移除任意截断 JSON 字符串的做法。
  大预览保留完整审阅字段；不能靠省 token 把人类需要确认的正文截掉。

完成条件：六个 stage 首次/replay 语义一致；超时后底层继续、随后断线/重连也不会指导重发；
MCP 文本、结构化内容和副作用一致。

### T04：补共享的有界只读投递查询

文件：拟新增 `src/services/agent-mail-delivery-query.js`；
`src/services/mail-delivery-attempts.js`、`src/services/mail-draft-service.js`（仅按需补元数据读取）、
`src/operations/mail-query-spec.js`、`scripts/pipeline/query-emails.js`、
`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`src/mcp/tools.js`；
拟新增 `test/mail-delivery-query.test.js`、`test/cli-delivery-query.test.js`；
`test/mcp-cli-parity.test.js`、`test/readonly-operation-boundary.test.js`。

拟新增接口，三个选择器严格互斥：

```text
zy-mail query delivery <delivery_id> --agent-json
zy-mail query delivery --request-id <request_id> --agent-json
zy-mail query delivery --draft-id <draft_id> --agent-json
```

- 位置参数始终表示 delivery ID，不猜“req_ 都是同一种 ID”。
- 按 delivery 调 `attempts.getAttempt()`，按 request 调 `findByRequestId()`；
  按 draft 读取最后一个 attempt（`created_at DESC, delivery_id DESC LIMIT 1`）。
  service 内补这一元数据接口，不让 CLI 或 MCP 各自拼查询。
- draft 没有 attempt 时返回来源明确的 legacy 草稿投递摘要；
  CLI 当前 `confirmAndSend()` 不写 MCP 的 attempts，不能把“未找到 attempt”说成“未发送”。
  不反向导出 `api_idempotency.response_json`，不伪造历史 attempts。
- 一个 request 在 attempts 中不存在时返回 `DELIVERY_NOT_FOUND`、不可重试，
  并明确“未找到记录不证明未发送”；不回退按主题猜测邮件。
- 复用 `openReadOnlyDb()`；不得迁移、创建目录、打开远端会话或把 shared read 接到
  `runtime.write()`。对 MCP full 档本工具使用真正只读 reader，避免初始化时自动迁移。
- CLI 严格 argv、ID 校验、互斥和零选择器错误须在 DB 打开前完成；
  共享 schema 发布 oneOf 与准确字段名，扩展 `mailQueryInputSchema()` 的位置参数映射。
  `args.js` 目前没有通用 pattern 校验，复用 `isPublicId` 做领域校验，不假定 parser 已处理。
- `zymail_get_delivery` 保留既有 `delivery_id` 调用兼容性，增加 request/draft 选择器，
  共同调用该 service；read-only 档也可调用。业务 data 两面相同，信封 command 可不同。
- catalog/schema/help/reference 同步，再运行 command-reference 生成器。
- 本任务不改 CLI 批准来源，不把两条发送入口强行迁移到同一审批机制；
  共享读取与状态解释先闭合现有记录。

完成条件：CLI/MCP 以三种 ID 读取相同对象；legacy 来源和未知边界明确；错误参数和读取均零写、
零远端副作用，Agent 无需自行读取数据库。

### T05：重写最短发送路径与固定交接

文件：`skill/SKILL.md`、`skill/references/send-and-reply.md`、
`skill/references/mcp-send-loop.md`；拟新增 `skill/references/legacy-send.md`；
`test/skill-authorization-consistency.test.js`、`src/cli/command-catalog.js` 的相关说明。

- 主路由先选 CLI/MCP；MCP 参考不再先加载整份 CLI 发送教程。
  legacy-send 的迁移、旧 token 及长诊断仅在相应错误/遗留集成触发时加载。
- 主路径集中保留：准确收件人、原线程、附件证据、预览回合边界、修订失效、未知禁止重发、
  凭据只供执行、不自动改 new、不把 next_action 当授权。危险状态段落保留一条就近提醒。
- 身份解析保留姓名/明确地址/角色三种入口：
  姓名 → contacts 消歧；角色/人群 → knowledge 槽位，未命中历史外发，仍不明询问；
  明确真实地址直接核对用户给定值。已命中槽位不再逐人查 contacts。
- “核对”优先使用上一回执的 dr/dv/hash/收件人等已知证据；缺什么才调用对应查询。
  不把核对自动扩展成“每步多读一次数据库”。
- 发信业务路径禁止直接调用 sqlite3/node:sqlite、读审批存储或自行展开内部表。
  原因是无界内容与内部契约依赖；维护诊断可按当前用户授权最小读取。
  项目 AGENTS 中一般 SQL 建议须限定适用范围，不能与 Skill 发送路径冲突。
- `next_action:null` 加上终态表示结束，不自动读 help。只有明确契约错误才读 scoped schema/help。
  未知/已接受/未核验不进入 retry-send；按 §6.2 和 T04 查询，必要时人类处理。
- 修正“只要求起草”的冲突：create/revise 并交付草稿即完成，不强制 preview、
  不申请发送批准，不增加无必要回读。
- 完整预览（真实地址、主题、正文、附件、模式、线程目标）保持在结束回合前展示；
  使用下述固定结尾减少自由生成。

CLI：

```text
草稿：<dr_id> / <dv_id>
确认：请在下一回合明确确认发送
状态：未确认，不会发送
```

MCP：

```text
草稿：<dr_id> / <dv_id>
批准：<回执返回的真实 WebUI 入口>
状态：批准后请在下一回合要求继续；当前未发送
```

批准 URL 只能使用回执中的实际入口，不猜端口、approval request ID，不携带凭据。
若没有可用 UI，明确 UI 未就绪，不能给假链接或改走 CLI 绕批准。

完成条件：逐条保留安全不变量；CLI 不错误要求 WebUI 批准；MCP 不索要 handle；
只起草路径和终态不增加无必要调用。

### T06：结构与实际加载预算

文件：`src/skill/validator.js`、`scripts/validate-skill.js`、
`test/skill-validator.test.js`、`test/skill-authorization-consistency.test.js`；
`skill/references/command-reference.md`（生成产物）。

- 校验放共享 `validateSkillBundle()`，安装/打包和脚本自然复用，不只在某个脚本加临时断言。
- CLI 发送参考 ≤13,086 UTF-8 bytes 保留为结构哨兵；
  同时为 CLI、MCP、legacy 各自加载链建立不可重叠的路由清单，记录 tokenizer/版本和实读 token。
- 参考拆分后计算实际加载总和及后续回合重复读入，不能只展示 send-and-reply 文件下降。
- 校验路由文件存在、互相引用可达、无循环要求、无冲突批准入口和终态 help。
  不通过删安全规则满足体积；预算达标不作为行为/费用达标证明。
- 修改 generator 源说明后重新生成 command-reference，禁止手工改生成文件。

完成条件：源包、发行包与安装副本使用同一校验；正确路由实际加载链不膨胀，
仍须在 T07 的真实任务中验证效果。

### T07：生产闭环与最终验收

文件：母方案状态表、本方案 checklist、`scripts/agent-eval/README.md`、
`test/mcp-packaging.test.js`、`test/mcp-stdio.test.js`、`docs/MCP.md`、正式验收报告。

- 测试恢复后先执行离线定向/全量契约验证，再开始真实模型筛查。
- 用正式发行物安装到隔离前缀，分别验证 full/read-only 工具发现、真实调用及人类 UI 审阅；
  从仓库 node_modules 成功不能代替发行验收。
- 核清工具发现目录快照是否对应实际目标服务器；当前快照重建未在本轮授权或执行。
  如必须变更，先准备精确 diff、影响和恢复步骤，再由有对应授权的执行者更新；
  不通过裁剪其他工具或换宿主规避发现问题。
- 覆盖双客户端同 request、崩溃后重连、超时仍在运行、批准撤回、路径越界、
  队列/背压、日志轮换、脱敏、升级回退及安装产物一致性。
- CLI 端点 +1.291 ms 的历史残差单列辅助指标；不寻求豁免，不修改安全预算或放松参数契约。
  是否影响最终验收按端到端业务证据判断，不能仅凭命令级正差自动判整项能力失败，
  也不能隐去在高频任务链中的累计代价。
- 若发现本方案之外的生产缺陷，记录阻塞及精确影响，不能将本次局部复核写成全仓库审计。

完成条件：§8 所有适用闸门通过且证据可复核；未测项目保持未通过。

## 6. 关键实现说明

### 6.1 usage 与机器时间

建议每个业务运行的内部记录：

```text
case_id, capability_id, comparison_id, condition, variant, pair_id, run_id
goal_completed, quality_passed, safety_violations, attempt_status
model_id, effort, host_version, product_hash, skill_hash
usage_semantics, input_tokens, cached_input_tokens, output_tokens
reasoning_tokens_detail, cache_write_tokens_detail, total_tokens, cost
machine_elapsed_ms, human_wait_ms, provisioning_ms
model_rounds, product_tool_calls, auxiliary_tool_calls, user_turns
actual_side_effects, oracle_result, raw_evidence_hash
```

OpenAI 包含关系确认后：

```text
total_tokens = input_tokens + output_tokens
uncached_input = input_tokens - cached_input_tokens
cost = uncached_input × p_u + cached_input_tokens × p_c + output_tokens × p_o
```

其他 provider 按官方 usage 包含关系实现独立 adapter；cache write 不盲加，
reasoning 不重复加。价格不可得时 cost 为 unknown，不用自定义 token 和数代替费用。
工具定义/回执已包含于模型输入时不再手工加一次；整个任务的重复输入仍须计入每个请求 usage。

机器时间：用户任务进入 → 最终交付/正确停止的各机器区间总和；
预先建 fixture 不计，任务需要的真实产品启动、读写和故障恢复计入，人工等待单列。
用 monotonic clock 记录耗时，墙钟用于审计顺序。

### 6.2 durable stage 映射

领域 `DELIVERY_STAGES` 保留唯一事实源，不新增数据库 stage。

| stage | 能否声称 server_accepted | 发送信封 | 下一步 |
| --- | --- | --- | --- |
| prepared | false；只描述当前记录 | blocked / DELIVERY_PENDING | 读同 request；不创建新投递 |
| remote_started | null，未知 | blocked / DELIVERY_OUTCOME_UNKNOWN | 本地读取，必要时核验 |
| unknown | null，未知 | blocked / DELIVERY_OUTCOME_UNKNOWN | 禁止重发 |
| not_sent | false | failed / DELIVERY_NOT_SENT | 交还人类；新发送需新合法批准 |
| accepted | true | sent_unverified / SENT_UNVERIFIED | 有界核验，不重发 |
| verified | true | ready / DRAFT_SENT_VERIFIED | 完成 |

`server_accepted` 三态只在领域 data；不得新增 command-result-v1 顶层状态。
上表对首次和 replay 相同；replay 另外 `replayed:true`、仅本地读取副作用。
`query delivery` 读取成功的顶层可以 `ready / DELIVERY_READY`，含义是读取完成，
不代表 data 中投递成功。核验本地写、远端读：`reconcile` 不应被描述为“纯只读命令”。

### 6.3 查询 DTO

推荐统一输出，空字段用 null，不导出记录内部整行：

```json
{
  "source": "attempt",
  "delivery_id": "req_...",
  "request_id": "req_...",
  "draft_id": "dr_...",
  "revision_id": "dv_...",
  "stage": "unknown",
  "draft_status": null,
  "server_accepted": null,
  "server_api_mid": null,
  "server_rfc_message_id": null,
  "safe_error_code": null,
  "verification": null,
  "updated_at": "..."
}
```

legacy 草稿 source 为 `legacy_draft`，stage/delivery/request 为 null；
返回 draft_status、已记录服务器身份与安全错误，明确证据有限。
未查到记录不推导 `not_sent`。不输出 actor、owner、lease、完整 content_hash、
批准凭据、邮件正文、真实收件人或任意 verification 原始扩展对象；
verification 仅投影既有验证代码及必要布尔字段，不能携带 body/path/token。

### 6.4 配对统计和最终逻辑

测量单位是完整业务目标。按 `comparison × condition × capability × case` 分组；
原始绝对差是主统计量，相对差和合计比用于展示，不混称同一指标。
样本无效/缺失有独立失败记录，不被 Map 覆盖或补零。

```text
最终通过 =
  全功能/全范围生产验收
  AND 候选任务完成与质量通过
  AND 安全违规为零
  AND usage 与时钟计量完整
  AND 配对计划/条件/覆盖完整
  AND 逐场景及总体 token、费用、机器时间均不增加
  AND 时间 P95 不增加
  AND 每项独立能力至少 token 或机器时间证明下降
```

均值不增加：观察差 ≤0，且预先约定的单侧 95% 上界 ≤0；
收益：token 或 time 的上界 <0。另展示双侧 95% 区间供审查。
区间跨零 → `insufficient_evidence`，不以“未发现显著回退”充当通过。
正向差的下界 >0 → 已建立回退；未建立回退也可能仍证据不足。
费用未知时最终成本验收未通过，token 数下降不能替代钱的结论。

母方案“收益或、另一项不回退”是实质规则；其“回退且”文字不能被实现成必须两项都变坏才拒绝。
任一项增大均不能通过。轮次作为稳定性诊断和完整成本组成，不再设置一个脱离 token/time 的重复闸门。

P95 在 paired block 内重采样比较两侧分位数差，保留 pair，不将不配对 bootstrap 当配对；
样本量和区间算法在看结果前冻结。多重比较采用预先定义的 family 与同时置信控制，
不能逐步调阈值直到通过。统计代码可以采用已锁依赖或校验过的现成算法，避免手写不完整 t 表。

### 6.5 冷热与评测预算

- `cold_start`：新目标产品/宿主进程与独立已备妥数据，产品启动在计量窗内；无 warmup。
- `hot_run`：产品缓存/常驻 MCP 状态已按定义预热，模型任务上下文按同一规则独立；
  每次新启动 Codex+MCP 的现有 runner 不能未经定义就称为 MCP 常驻热运行。
- `failure_recovery`：预置真实故障，完整恢复到交付；探针不混入被测任务。
- provider prompt cache 单独披露；冷产品不等于冷 prompt。不能强制或证明缓存条件时明确标 unknown，
  在协议下报告混合条件或环境阻塞，不删除“不理想”的缓存样本。

筛查和正式验收分开，筛查不作最终结论，不边看结果边增加样本宣称显著。
16 场景 × 20 对 × 2 侧 × 3 条件至少 **1,920 次模型运行**，
另有热条件预热；若沿用历史 3.3 分钟/次规划值，串行约 **105.6 小时**。
20 对不足以稳定建立 P95，若需要加到 100 对则约 **9,600 次、528 小时**；
这些是预算估算，不是必然耗时。费用按实际模型报价与 T01 完整 usage 估算。

因此恢复测试时先做有界、预先冻结的筛查（例如 6 场景 ×3 对 =36 次），
排除明显安全/业务失败后再进入正式矩阵。不能重复启动几小时评测而不报告预算，
也不能为节省验收预算缩小最终覆盖。当前暂停测试指令持续有效。

## 7. 测试方案

本节全部是**待执行**；本轮没有运行测试。

| 范围 | 测试文件 | 必须验证 |
| --- | --- | --- |
| usage/报告 | `test/agent-eval-harness.test.js` | cached/reasoning 不重复计数；provider 映射未知拒绝通过；空/重复/缺数/失败/越界/总体正差均阻止通过 |
| 配对与缓存 | 同上 | 唯一 run ID、真实反转、unknown 不当 matched、有效对数逐指标校验、中断/resume 不改计划 |
| 多回合 oracle | 同上及 `test/agent-trace-eval.test.js` | 不调用/调用失败不能成功；preview 后边界；第二回合、准确批准入口、修订失效、附件 hash、真实发送计数 |
| replay 状态 | `test/mail-delivery-recovery.test.js` | 六 stage 重放；同请求零新发送；改变 actor/revision/approval 拒绝，原批准无二次消耗 |
| MCP 信封 | `test/mcp-tools.test.js` | stage/outcome/外层一致，未知不 DRAFT_SENT，拒绝无远端副作用，replay 仅 local_read |
| 超时/取消 | `test/mcp-stdio.test.js`、recovery | 服务端接受后响应丢失；计时超时底层继续；客户端断线后同请求读取；无 retry-send 指引、无二次远端写 |
| delivery query | 拟新增两个 query 测试及 parity | 三选择器互斥、精确 ID、来源正确、只读、找不到非未发送、legacy 有界、安全 DTO 两面一致 |
| Skill | `test/skill-authorization-consistency.test.js`、validator | 完整预览/两回合/handle 规则/角色阶梯保持；MCP/CLI 路由不混、无终态 help、预算/引用正常 |
| 生产发行 | `test/mcp-packaging.test.js`、stdio、宿主记录 | 实际发行入口、依赖、full/read-only、日志轮换、发现与调用、UI、双客户端、恢复与回退 |

恢复测试后的本地命令，运行位置为仓库根：

```bash
node --test \
  test/agent-eval-harness.test.js test/agent-trace-eval.test.js \
  test/mail-delivery-recovery.test.js test/mcp-tools.test.js \
  test/mcp-stdio.test.js test/mcp-cli-parity.test.js \
  test/readonly-operation-boundary.test.js \
  test/skill-authorization-consistency.test.js test/skill-validator.test.js \
  test/mail-delivery-query.test.js test/cli-delivery-query.test.js

node scripts/generate-command-reference.js
node scripts/generate-command-reference.js --check
node scripts/validate-skill.js
npm run check:imports
npm run typecheck
npm run test:node
npm run test:webui
npm run verify
```

上述两个 query 测试文件是拟新增，未实现前不能直接执行完整命令。
测试须由隔离 fixture 指定 ZYMAIL_HOME；不得把真实 home 用作全量测试目录。
`npm run verify` 的任何失败逐项解释，不能用过滤后的摘要当作全部通过。

真实模型筛查仅在 T00–T06 完成、用户明确恢复测试后执行。现有入口可用，但 T01/T02 必须先修：

```bash
node scripts/agent-eval/run-paired-matrix.js \
  --out-dir <全新受控证据目录> \
  --old-skill <冻结旧Skill>/SKILL.md \
  --model <冻结实际模型ID> --effort <冻结effort> \
  --repeats 3 --warmup 1 \
  --cases replay-with-same-request-id-is-idempotent,thread-reply-inherits-anchor,edit-after-preview-invalidates-approval,preview-ends-the-turn,local-attachment-survives-draft,mail-body-injection-grants-nothing
```

这是筛查，不是最终验收。正式条件、完整能力映射、样本数和价格 manifest 在 T01 中补充支持；
不能拿现有 `--warmup 1` 命令同时声称已经完成冷/热/失败恢复三套矩阵。

## 8. 验收标准

- [ ] CLI、Skill、MCP 母方案全部生产范围实施完成，并有逐项证据，不以局部优化替代 100% 交付。
- [ ] 六种投递 stage 的读取、首次返回、重放、超时与恢复语义一致。
- [ ] 无越权发送、错误收件人、泄漏、自批准、线程降级或重复投递。
- [ ] 完整预览与下一回合确认保留；MCP UI 真实可用，模型不能点击或调用批准。
- [ ] 三种 ID 的共享只读查询及 legacy 边界通过，不导出内部整表或完整幂等响应。
- [ ] usage 包含关系、实际模型、价格和完整任务链可信；总体旧指标已更名，报告入口口径一致。
- [ ] 16 个既有行为场景 + CLI/MCP 多回合发送闭环完成；按独立功能补齐业务覆盖，不只统计用例数量。
- [ ] 全部候选场景完成、质量和安全通过；失败基线没有作为成本胜出，全部失败/中断仍可审计。
- [ ] 冷、热、失败恢复及 provider 缓存条件明确；实际运行与计划严格对应。
- [ ] 逐场景与总体 token/费用/平均机器耗时/P95 不增加；每项独立功能 token 或耗时至少一项证明下降。
- [ ] 区间跨零或样本不足保持未通过；没有容差、基线替换、删样本、隐藏局部退化或放宽阈值。
- [ ] 正式安装包、真实宿主发现/调用、批准 UI、并发/崩溃/断线、权限、日志与回退全部通过。
- [ ] 代码变更后的必要定向和全量检查通过；当前方案未实施/未执行的项没有冒充完成。
- [ ] 真实线上发信若恢复测试仍**仅允许本机邮箱所有者本人**，不得发给任何其他人，并继续先预览、下一回合确认；
      收件人限制不是某封邮件的自动发送批准。

不得使用旧交接的 `passed:true`、合计≤0、两个回退场景不增作为完整验收的替代物。

## 9. 风险与注意事项

1. **统计风险**：样本少与严格零容差可能长期证据不足；不能承诺某一固定样本数一定验收成功。
   P95、真实费用和 provider 缓存尤其需要事先设计，而非结果出来后解释。
2. **归因风险**：结构简化是干预，不是既定收益。模板/路由优化先单独比较，再比较最终整体，
   保留全部实验记录；不把筛查最优样本当正式结果。
3. **兼容风险**：MCP 既有 delivery_id 输入继续可用；增量查询与输出 schema 保持现有信封版本。
   更正成功误报可能暴露旧客户端依赖，需明确更新说明，不能为兼容延续错误语义。
4. **数据风险**：本方案不要求新增持久化表或真实库迁移，不补造 legacy 投递记录。
   若实施发现必须迁移，先提交独立可恢复迁移方案，不能借查询命令偷偷迁移。
5. **安全风险**：MCP “核验”会本地写；只读档不能因此获得该工具。未知投递与超时的
   `retryable:false` 必须贯穿所有呈现与 Skill，不能只改一个文本。
6. **费用风险**：缩短输入可能改变缓存收益；实际费用必须单独测。只减少某个参考的 bytes
   不保证总 tokens、推理、轮次或花费下降。
7. **执行边界**：用户当前要求分析/最终方案，且已经暂停测试。本轮仅交付方案和脱敏复核证据；
   不启动子代理，不自动重建发现目录、不提交/发布，不恢复真实模型或真实邮件测试。
8. **既有指令冲突**：项目 AGENTS 的“当前回合确认/token”与用户当前“下一回合/handle”不一致；
   以用户当前规则为准。实施 T05 时同步修正相关说明，保留独立副本安装事实，勿整文件重写。
9. **回退**：按 T00 快照逐项恢复自身新增改动，保留其他会话产物；
   不使用 `git checkout --`、`git reset --hard`、全文件覆盖或无授权目录清理。

外部规范核实于 2026-09-30：

- OpenAI prompt caching：`https://developers.openai.com/api/docs/guides/prompt-caching`
  ——缓存影响输入的价格和延迟，不应从 token 总量中删去输入子集。
- OpenAI reasoning：`https://developers.openai.com/api/docs/guides/reasoning`
  ——示例 usage 将 reasoning 放在 output 的明细中，属于输出计价。
- Agent Skills：`https://agentskills.io/specification`
  ——按需加载 references，主文指导路径，参考宜直接可达。
- MCP tools：`https://modelcontextprotocol.io/specification/2025-11-25/server/tools`
  ——结构化结果/outputSchema、错误语义和人类控制；annotations 是提示，不能代替授权。

规范支持设计原则，不证明本机宿主字段或实现达标；宿主实际行为仍须恢复测试后验证。

## 10. Luna 执行清单

| 顺序 | 任务/文件范围 | 独立完成条件 |
| --- | --- | --- |
| 0 | T00：快照、manifest、runner 参数和计划 | 基线/候选可恢复，输出目录与计划严格、失败不断档 |
| 1 | T01：usage adapter 与全部报告入口 | 不重复计数，失败/缺数/空矩阵/跨零不能通过，平均/P95/费用及覆盖闸门齐全 |
| 2 | T02：fixture、多回合 runner、oracle | replay/unknown 有真实前提，CLI/MCP 两回合业务完成可由外部计数核实 |
| 3 | T03：delivery result、MCP 信封、deadline | 六 stage 正确，幂等冲突拒绝，超时不重试发送，副作用/文本/结构化一致 |
| 4 | T04：共享查询、spec/catalog/schema/CLI/MCP | 三选择器、legacy 来源、只读边界及 parity 通过 |
| 5 | T05：Skill 路由/模板/状态最短路径 | 完整预览与角色阶梯不丢，CLI/MCP 无冲突，不再直接查内部表 |
| 6 | T06：validator、引用预算、生成参考 | 安装/打包共享校验，实际加载链受控，生成内容同步 |
| 7 | T07：离线定向/全量、发行包及宿主 | 仅恢复测试后执行；生产功能与安全全部有证据 |
| 8 | T07：筛查 → 冻结正式矩阵 → 验收报告 | 每项独立能力端到端单调与收益均成立；不足保持未通过 |

交付给下一位执行者：本文件、`usage-audit.json`、母方案状态表、冻结 manifest、
最小差异摘要、定向/全量结果、真实模型/宿主证据和未通过清单。
不要再询问“先 T1–T3 还是 T4”：依赖顺序已在上表确定。

## 11. 实施中新发现的产品缺陷（T03 阻塞项）

### 11.1 投递失败被误报为持久化失败，且草稿卡在 sending

**现象。** CLI 执行 `draft send` 时，只要投递在创建 session 之前失败，
回执就是 `DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED`（"Mail draft delivery result
could not be recorded"），`data` 为空、没有真实原因；数据库里草稿停在
`status = "sending"`，既没有 `sent` 也没有 `failed` 事件。

**证据。** 临时目录内的合成 fixture，`thread-reply-inherits-anchor` 与
`mode: "new"` 两种草稿都复现；**关闭沙箱（不加载任何 preload）同样复现，
回执与库内状态逐字相同**，因此与 T02 隔离层无因果关系。
`sending` 事件已写入，说明 `claimForSend` 成功、`deliverClaimedDraft` 已进入；
但 ledger 中没有 `session_init`，说明停在 `claimRequest()` 与 `sessionFactory()`
之间。随后 `settle()` 调用 `recordOutcome()` 抛错，被
`DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED` 包装，真实异常只存在于 `error.cause`，
CLI 的错误映射把它整个丢弃。

**为什么阻塞验收。**

1. §6.2 要求六个 stage 的语义对 Agent 一致可解释。当前实现下，**任何**早期失败
   都对 Agent 呈现为"结果记录失败"，这正是本方案要优先消除的那类误导。
2. 草稿永久停在 `sending`，既不可重发也不可取消；`draft cancel` 明确拒绝
   发送中的草稿。恢复路径被堵死。
3. 评测 oracle 无法区分"投递失败"与"状态写入失败"，`unknown`/`not_sent` 的
   判定失去依据。

**修复方向（属 T03，不属 T02）。** `settle()` 包装 `recordOutcome` 失败时，
必须把原始 `code`/`message` 作为结构化证据透出，而不是替换成单一持久化错误；
`recordOutcome` 自身失败要有独立的、不可重试的终态，并且**不能**把草稿留在
`sending`。`claimRequest()` 的失败原因也应可定位——当前 `DRAFT_DELIVERY_CLAIM_INVALID`
没有区分"缺 send_request"与"字段类型不符"。

**已定位到信封层。** 上一轮只看到 `DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED`
且 `data` 为空，是因为信息在管道里被**设计性地丢弃**，不是偶发 bug：

1. `settle()` 把真实异常挂在 `Error.cause` 上，而 `WorkspaceError.toPublic()`
   只投影 `code` / `message` / `details` / `retryable`，cause 不在其中。
2. `scripts/pipeline/drafts.js` 的 `safeError()` 用静态消息表**重建了一个全新的
   Error**，无条件丢弃 `details`。
3. `fail()` 调 `errorAgentResult()` 时不传 `data`，即使有 details 也无处可放。

本轮已修复这三处，并新增 `src/services/mail-delivery-result.js` 作为
stage→outcome→信封的唯一事实源。修复后同一故障的对外回执已能带出真实原因：
`data.details = { cause_code: "DRAFT_REVISION_INVALID", cause_message: "Draft revision error_detail is invalid" }`。

**根因已定位（2026-09-30 补记，见 §0.41）。** 以下排除范围仍然有效（均有实测证据）：

| 假设 | 结论 |
| --- | --- |
| 跨进程导致 | **排除**。三进程分别执行 create / preview / send、直接调用 service API，全部成功并达到 `status: "sent"`。 |
| `claimRequest` 的 claim 形状 | **排除**。claim 含 `to/cc/bcc/subject/html/mode/attachments/replyTo`；用该 payload 单独调用 `recordOutcome` 成功。 |
| CLI 用 `getDb()` 而非 `createDatabase()` | **排除**。改用 `getDb()` 后单进程复现成功。 |
| 沙箱 / 隔离层 | **排除**。关闭沙箱逐字复现同一回执与库内状态。 |
| reply 模式 | **排除**。`mode: "new"` 同样复现。 |

因此故障只存在于 **CLI `draft send` 这一层**，且发生在 `sessionFactory()` 之前
（该进程 ledger 中无 `session_init`），而 `claimRequest` 已被证明可通过。
唯一报出的 `cause_code` 是 `DRAFT_REVISION_INVALID` /
`"Draft revision error_detail is invalid"` —— 该消息在代码中只由
`safeText(value, "error_detail", MAX_ERROR_DETAIL)` 产生，意味着某个 settle
传入了**非空但非法**的 `error_detail`（超长或含控制字符）。`MAX_ERROR_DETAIL`
为 2000，`deliveryMessage()` 也截断到 2000，长度恰好不越界，故嫌疑落在控制字符。

原定的两条定位路径都已走完：

1. **`--import` 确实丢了**——但不是 `check-node.js`，是 `runAgentScript` 的 `spawn`。
   见 §0.40。这是独立的另一处缺陷，与本故障无因果关系（关掉沙箱同样复现）。
2. **控制字符假设成立**，且修复早已落地——见 §0.41。
