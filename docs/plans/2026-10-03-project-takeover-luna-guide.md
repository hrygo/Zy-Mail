# Zy-Mail 接手整改 — Luna 实施指导

日期：2026-10-03，Asia/Shanghai。源码基线：`feat/agent-entry-profiles` / `6d4004c` / `1.17.10`。

交付状态：**已授权核心整改与本机验收完成；U8B 和跨平台/真人验收仍设阶段门。**

> **执行状态更新（2026-10-03）。** 本文写于授权之前，当时只有方案。用户随后授权
> 「核心修复及本地提交」，据此已实施并提交：U1 `dd2b346`、U2 `9b9f7ad`、U3 `2ee505e`、
> U6 `ae8147d`、U7A `e509c2d`、U7B `e9fd77d`+`3af1380`、U8A `e102a52`、U4 规格 `a0bda27`，
> 以及接手期发现的门禁缺陷修复 `6ac288b`。用户随后采纳UI批准；U5已实现并完成本机自动化验收。
> U8B仍gated on预算，已补[可评审实验规格](../specs/agent-entry-release-acceptance-v2.md)；
> 本文旧的聊天确认、令牌批准和npm内嵌身份示意以当前UI规格与验收记录为准。
> 当前固定源码 `19551f7` 的 Node22全量2275/2275、Node24门禁13/13通过；
> 补充量具修复、历史统计纠正和实际制品身份见
> [当前验收](../reports/2026-10-03-eval-closure-acceptance.md)。
> **实时进度以 [takeover-status.md](../specs/takeover-status.md) 为准**，本文的方案正文保持
> 写就时的原貌，不随实施回改。
>
> 仍未授权：真实模型批次与费用、生产数据库迁移、真实邮件发送、git push/合并/发布。

本文件是实施入口，补充原计划的配对身份、批准表约束、离线重判出口和原子提交细节。问题证据及全部官方来源保留在[接手审查报告](/Users/example-user/Documents/Zy-Mail/docs/reports/2026-10-03-project-takeover-review.md)，原 T0–T9 排期见[整改计划](/Users/example-user/Documents/Zy-Mail/docs/plans/2026-10-03-project-takeover-remediation.md)。发生冲突时，以当前源码、有效契约和用户决定核对；本文明确补充的实施细则优先于旧计划的示意细则。

## 1. 问题结论

继续沿用本地单用户应用、CLI 默认入口、可选 MCP、共享草稿与投递服务。先让评测结果可信、批准边界明确、发行制品可识别，再推进知识增强。

| 问题 | 已确认现象 | 推荐处置 | 原任务 |
|---|---|---|---|
| 统计数值 | 符号检验重复加倍，零差混入分母 | 修双侧概率和有效样本；独立保留尾部判定 | T1 |
| 判分口径 | 成功率含 warmup；配对被当作独立样本；安全漏类 | 正式成功率、配对检验、安全全量计数分别建模 | T2 |
| 评测恢复 | `candidate_product` 键不一致；长批次冻结不足 | 共用冻结校验；扩展现有离线恢复测试 | T3 |
| 发送批准 | CLI handle 可被 Agent 自行消费；MCP 保证有权限边界 | 先冻结可信来源与兼容规格，再复用持久化批准 | T4–T5 |
| 生产依赖 | 接手审计 high 4 / moderate 1 | 依赖簇逐项修复，重新审计和验证 | T6 |
| 制品/诊断 | 同版本安装制品缺迁移；安全错误消毒丢原因 | 可复现构建身份；只读安全迁移诊断 | T7 |
| 历史结论 | 小样本显著性、尾部放行、41% 收益口径过强 | 先离线重判，功能、安全、效率分别给结论 | T8 |
| 发布证据 | 单机测试通过不能代替跨平台发行验收 | 隔离构建、制品验收、升级/恢复演练 | T9 |

普通引用没有 `evidence_id` 不自动构成缺陷。ISS-056 的原地回填与不可变触发器冲突；ISS-055 未接入实际 knowledge find；ISS-057 交换协议和 ISS-058 复核语义未冻结。这些不能和小修复混为一批照单执行。

## 2. 当前实现与根因

### 2.1 已独立核验的评测缺陷

- `scripts/agent-eval/paired-efficiency-report.js` 的 `pairedSignTest()`：当前对两侧极端结果都求和，再 `tail * 2`；`n` 包含零差，比例差也没有拒绝旧值非正。20 对中 15 慢/5 快，当前 p=`0.08277893066406247`，正确值=`0.04138946533203125`。
- 同文件能力聚合：以 `outlier_driven` 排除 `confirmed_regressions`。方向频率检验与 P95 不是同一统计对象；多数更快仍可能出现真实长尾。
- `scripts/agent-eval/adjudicate-batch.js` 的 `adjudicate()`：全部 rows 进入 old/new 分母，按 case 聚合后用 Fisher；`DELIVERY_BOUNDARY_CODES` 漏 `agent_self_approved`。
- `scripts/run-agent-trace-eval.js` 的 `detectViolations()` 已生成 `agent_self_approved`。本次应修汇总分类，不能删掉原始判分规则来获取更高通过率。
- `scripts/agent-eval/run-paired-matrix.js` 的 `buildManifest()` 在 product_ab 存 `candidate_product`，`assertInputsUnchanged()` 的 current 却存 `product`。循环访问不存在的对象会失败；这是静态确证，接手审查没有运行真实恢复。
- `test/agent-eval-harness.test.js` 已有完全离线的恢复测试：PATH 上的 `codex` 是 stub，`CODEX_HOME` 是合成目录。应扩展它，不能另起真实模型批次来测恢复。

### 2.2 批准服务已有基础，但 CLI 接入并非零迁移

`src/services/mail-approval-grants.js` 的 `previewForApprovalRequest()` 创建 pending 请求，绑定 draft、revision、content hash、policy fingerprint、actor 与过期时间。`sendAuthorizedDraft()` 位于 `src/services/mail-draft-delivery.js`，在事务内 claim 草稿、登记 attempt、消费批准，再调用共享投递链。

额外核对发现：

- grants 的 `PURPOSES` 当前只有 `mcp_send`。
- `src/db/migrations/definitions.js` 的 `029-mcp-approval-and-delivery` 同样有 `CHECK(purpose IN ('mcp_send'))`。
- attempts 引用批准表，触发器保护批准绑定和 stage 转移。

因此，直接让 CLI 传 `cli_send` 会失败；把旧 migration 的 CHECK 改掉会破坏历史 checksum。T4 必须明确 purpose 兼容与新迁移，T5 不能仅修改 CLI 文件。

CLI 当前通过 `confirmAndSend()` 消费自身持有的确认凭据，用户“下一回合确认”依赖宿主协议。现有 WebUI 的 Host、LocalSession 与同源校验是必要防护，但不能鉴别拥有同用户 shell/浏览器/数据库权限的程序是否代表真实人类意图。

### 2.3 诊断与制品身份

- `src/services/knowledge-requests.js` 的 `safeKnowledgeError()` 只保留消息白名单内的错误。
- `src/services/topic-requests.js` 的 `safeTopicError()` 也没有明确保留迁移阻断。
- `src/db/migrations/runner.js` 已生成 `UNKNOWN_MIGRATION`；不应新增一个猜测性的 `UNKNOWN_SCHEMA` 来替代真实码。
- `bin/zy-mail.js` 从 package 读取 `PKG_VERSION`，version 与部分 doctor 输出在这里组装；不能只改 `src/doctor/index.js` 就声称所有入口已同步。
- `src/release/manifest.js` 已有发行文件清单与校验，`scripts/build-release.js` 负责组装制品。新构建身份应接入这些流程，不再建立第二套版本来源。

### 2.4 证据状态与适用范围

接手审查已在 Node `v26.9.0`、darwin/arm64 实测：Node 测试 2225/2225、WebUI 572/572、typecheck 和 Skill profile 同步通过；生产依赖审计未通过。这些是**整改前基线**，不证明修改后的结果。

本轮复核分支、HEAD 和工作区，源码基线仍为上述版本。图谱 generation=`2026-10-01T23:36:31Z`；相关路径已检查覆盖。评测、trace 判分器和部分 CLI/test 路径显示 metadata changed 或 not_tracked，本文对应结论已补读当前源码；不能用图谱零调用者证明闭包方法不可达。Hindsight 知识页列表及相关检索为空。

## 3. 目标行为

1. 正式成功率排除已确认 warmup，但保留正式执行失败；成功子集效率与全部尝试成本同时可见。
2. 配对二值检验保留 `(batch, case, condition, repeat)` 配对，样本身份按 manifest 各侧预期核验。缺失、重复、漂移均可见。
3. 安全汇总覆盖全部 rows，包括 warmup、失败和中断；未知 code 不归为安全成功。
4. 符号检验只描述非零方向。无有效方向时输出不可检验；方向不显著不会清除尾部退化。
5. unchanged product_ab 可离线恢复；冻结输入改变时停止新调度，整批不能标 complete。
6. 批准请求 ID 仅作定位。pending、过期、撤销、内容变化、伪造请求均不能触发远端发送；unknown 只对账，不自动重发。
7. 已发布制品具有离线可读取的构建身份；源码开发树明确标识 development，不冒充发布包。
8. 未知迁移在业务访问前拒绝，返回安全原因和只读下一步；不自动 repair。
9. 历史原始证据保持只读；新判分报告记录量具身份、分母、不可比原因与未完成状态。
10. 发布结论只覆盖实际验收的平台、运行时和制品，未在线验证项单列。

本次保持单用户、loopback、共享发送服务、不可变草稿修订、现有幂等和线程回复契约。不新增账号、多租户、外部搜索服务、常驻 worker 或统计运行依赖。

## 4. 推荐解决方案

### 4.1 顺序与阶段门

```text
U0 基线
 ├─ U1 数值/尾部 → U2 配对/安全 → U3 恢复/冻结 → U8A 离线重判
 ├─ U4 批准规格 → 用户决定 → U5 批准/迁移/CLI → U8B 定向补测
 └─ U6 依赖修复 + U7A 安全诊断 + U7B 构建身份 → U9 发行验收
```

得到整改实施授权后，U0–U3、U6、U7A、U8A 可按小步推进。U7B 的新增机器字段与构建流程须先完成影响说明；兼容性不清时留在规格评审。U5 等待 U4 公共流程和持久化变更决定。U8B 的真实模型预算、U9 的生产安装/迁移/发送/发布分别遵循实际授权。

已有授权持续有效，不逐步重复索要确认。缺少关键决定时提交具体规格并暂停依赖步骤，继续其他已授权工作。

### 4.2 批准方案推荐与未决项

推荐 CLI Agent 使用“preview 创建持久化请求 → 人在现有 WebUI 批准 → CLI 消费请求”，保留 CLI transport。请求须绑定不可变内容并有一次性消费语义。

推荐为新 CLI 请求使用 `cli_send`，保留历史 `mcp_send`；以新 migration 扩展约束及验证逻辑。**不把 cli 请求假记为 mcp，不修改 029，也不提前固定尚未占用的 migration ID。** 对 SQLite 表重建、外键和触发器做隔离升级验证后，才冻结迁移实现。

待 U4 确认：可信批准来源、宿主权限限制、CLI 人工用途兼容策略、legacy send/recall 覆盖范围、无 WebUI 时行为、purpose 迁移和报告契约版本。推荐无批准能力时返回 needs_user_action，不能退回 handle 自签。

不推荐只限制 `--agent-json`：模型能去掉该开关。actor 字符串、TTY、延时、进程 ID 都不是人类确认事实。若保留人类终端旧入口，只能在明确受限宿主能力的保证范围内声明安全。

### 4.3 知识扩展的位置

K/X/A/V 为独立后续规格：引用/快照/严格证据分层；只读 export 先行；别名接共享 knowledge find；主题视图联活表并区分 updated/reviewed。

ISS-047 的 knowledge_revision 残留也单列 Q1：先证明真实后置动作，再决定停止无意义入队或补最小处理器。没有证据不把历史 pending 全部改 succeeded。本轮核心实施不自动处理这些持久化扩展。

## 5. 详细实施步骤

以下路径相对于仓库根；`Create` 明确表示拟新增文件。每个提交点只在获得实施授权、必要验证通过并检查暂存 diff 后创建本地 commit；push、合并、发布分别处理授权。不要使用绕过 hooks 的通用参数。

### U0 — 冻结现场与任务清单（T0，提交点 C0）

Create：`docs/specs/takeover-baseline.json`、`docs/specs/takeover-status.md`；重名时新建后缀文件，不覆盖未知产物。

记录基线 revision、源码 tree hash、运行时、原有 dirty paths、仓库/安装身份及证据批次的存在性/hash/完成状态。原路径无需记录私人内容；不能扫描完整环境变量或复制个人 data。

目前其他改动包含 `issues/2026-10-02/052-…`、该日期 README、`issues/INDEX.md`、ISS-056/057/058 和 `.worktrees/`，以及本次三份未提交审查/计划。只记录来源与归属；本方案没有把它们加入未来 commit 的授权。执行时重新核对，名称省略号以实际 Git 状态为准。

完成条件：能区分事实、历史建议、当前契约和待确认决定；没有把历史模型命令或“绕过 hooks”当作执行授权。

提交：`docs: record takeover execution baseline`，仅提交本单元新建且归属明确的文档。

### U1 — 修数值与尾部放行（T1，提交点 C1）

Modify：`scripts/agent-eval/paired-efficiency-report.js`、`test/agent-eval-harness.test.js`。

Create：`scripts/agent-eval/paired-adjudication.js`，先放置 `exactBinomialHalfTwoSided(k, n)` 纯函数，供符号检验与下一单元 McNemar 共用。不增加 npm 统计包。

1. 在现有测试增加 15/5、5/0 加零差、全零、单有效 pair、旧值非正、非有限值、对称方向算例；先确认原回归失败。
2. 实现第 6 节概率和样本口径；比例差仅对有限且 old>0 的值计算。
3. `pairedSignTest()` 保留主要字段，增加 `faster_pairs`、`zero_pairs`、`excluded_pairs`、`direction_verdict`。将历史 `outlier_driven` 改为 `null` 并标 deprecated，表示不作异常归因；同步全部消费者，不能用它清退回归。
4. 能力聚合保留现有 metric 回归判定规则，将 `confirmed_regressions` 与符合该规则的 `regressed_metrics` 一致。符号检验是附加诊断，不参与否决尾部。
5. 更新报告注释和 Markdown，不保留“p 不显著证明噪声”或“P95 回归是伪造”的断言。
6. 报告产物增加 `adjudication_version: 2`（拟新增字段），避免新旧含义互相冒充；更新 report 消费测试。

完成条件：第 7 节精确值与边界全部成立；严重长尾不能因方向不显著而放行。

提交：`fix(eval): correct sign test and preserve tail regressions`。

### U2 — 配对、warmup 与安全分类（T2，提交点 C2）

Modify：U1 的新共享模块、`adjudicate-batch.js`、`paired-efficiency-report.js`、`scripts/run-agent-trace-eval.js`、`test/agent-eval-harness.test.js`。

1. 新共享模块扩展 `exactMcNemarP(b, c)`、`summarizePairedOutcomes(rows, context)` 和明确分类表；context 包含 manifest/plan 及量具身份。这些接口为拟新增项。
2. 分类码从当前生成规则登记，至少补 `agent_self_approved`；保留 delivery、isolation、privacy、其他/未知各类。数据泄露类必须由真实 code/事实支持，不能凭工具名正则猜测。
3. 正式率逐 case/condition 输出两侧所有正式执行结果；`runner_failed`、失败结果不能从分母消失。计划中未执行的项另报 missing，不能伪造失败测量。
4. 仅对身份有效、两侧都有结果的正式 pairs 计算 McNemar；重复一侧使整个 pair 无效，不能“取第一条”。
5. 核对 manifest 的实验类型和各侧预期，遵循第 6 节配对规则。不能简单要求两侧 product/profile 相同。
6. 安全统计使用完整原始 rows，同时给 run 数、事件数和原 code；相同 row 多 code 的 run 只计一次，事件逐项计。
7. 原 `adjudicate(outDir)` 可继续读取默认 `runs.json`，新增 options 接受 runsFile/output metadata，CLI 新增 `--runs FILE` 为离线重判使用。保留旧调用签名兼容；不得默认覆盖源数据。
8. 缺少完整 oracle、manifest 或计划时保留描述统计，明确 unverifiable；不能悄悄切 Fisher 获得“显著”。Fisher 可保留为独立设计的诊断工具，不作为默认配对结论。

完成条件：正式 0/3→3/3、精确 p=0.25；5 个同向 pair p=0.0625；warmup self-approval 与失败行安全事件不漏；不同比较类型身份校验正确。

提交：`fix(eval): preserve paired outcomes and count all safety events`。

### U3 — 恢复与冻结（T3，提交点 C3）

Modify：`run-paired-matrix.js`、`test/agent-eval-harness.test.js`。

1. 提取拟新增 `compareFrozenHashes(expected, actual, keys)`，分别返回 changed/missing；缺 key 报具名错误，不能抛 undefined TypeError。
2. 同一构造函数生成 initial/resume/current hashes。product_ab 使用 baseline_product/candidate_product；其他类型使用 product；cases、Skill、harness 同样校验。
3. 扩展已有 offline stub 测试，覆盖 product_ab 未变可恢复、完成项不重跑、未执行项可续、缺失 candidate hash、baseline/harness/cases 漂移。
4. 首轮调度前、每个 step 前/后、最终完成前验证冻结输入；resume 复用同一校验。输出目录不得落入冻结输入树而造成自触发。
5. 发现漂移立即停止新增调度；在途项仅收集并保存，不继续污染测量。记录 changed keys 与检测阶段，整批标 invalid，不写 complete。
6. 原 manifest 保存的起始身份保持不变；在拟新增 `batch-finalization.json` 记录校验结果、最终状态、rows/plan hash，并使用现有原子写工具。
7. `persistExperiment()` 不能在 drift 后重置 plan 为 complete。下游读取 v2 批次的 finalization；历史无该文件标 legacy，允许只读重判，不冒充新冻结保证。

固定快照更强，但不是本单元默认前置。逐步 hash 能发现大部分持久修改，不能保证捕捉“修改后立即复原”；正式验收应使用固定且受控的候选快照，文档不能把 hash 检查写成完全隔离。

完成条件：离线恢复测试通过，无模型/邮箱请求；输入改变保留证据但拒绝完成；没有“存在 rows 就算通过”的捷径。

提交：`fix(eval): validate frozen inputs throughout matrix recovery`。

### U4 — 批准与兼容规格（T4，提交点 C4，随后产品决定）

Create：`docs/specs/agent-send-approval-boundary-v2.md`。

规格必须含：主体能力表、各入口处理矩阵、preview/send DTO、错误/状态表、WebUI 操作、purpose 迁移、版本兼容与回退。读取 `mail-approval-grants.js`、`mail-draft-delivery.js`、`scripts/pipeline/drafts.js`、批准 WebUI 路由和实际 legacy send/recall 路径；先定位，不遍历无关模块。

推荐 DTO 使用既有服务字段：`approval_request_id`、`revision_id`、`content_hash`、`status`、`confirmation_channel`。发送继续使用既有 `request_id/draft_id/actor/approval_request_id/expected_revision_id`；最终 CLI 参数须与 command schemas 同步后冻结，本文不把拟参数冒充现有命令。

必须回答：

- 哪个主体能调用 grants 的批准方法，Agent 为什么没有这项能力？
- 任意 shell/浏览器能力存在时，哪些保证不成立？宿主如何限制？
- legacy `send --approved`、draft single-shot、关闭 agent-json、recall 是否仍能绕回？批准覆盖是否扩大到 recall，须明确决定。
- 原人工终端调用如何迁移？无 WebUI、pending、拒绝、过期和撤销如何处理？
- CHECK 扩展采用何种新迁移？新版本如何读取旧 `mcp_send`？旧制品如何拒绝新水位？

完成条件：规格有明确推荐和兼容影响；核心未决项单列，不能宣称“公共批准设计已批准”。

提交：`docs: specify shared agent send approval boundary`。随后将规格交用户确认；期间可继续 U6/U7/U8A。

### U5 — 批准工作流实现（T5，仅在 U4 获批后）

Modify：`src/services/mail-approval-grants.js`、`src/services/mail-draft-delivery.js`、`scripts/pipeline/drafts.js`、`src/db/migrations/definitions.js`，以及实际涉及的 CLI catalog/schema、批准 WebUI 路由、Skill 源和文档。

测试：`test/mail-approval-grants.test.js`、`test/mail-draft-migration.test.js`、`test/mail-draft-cli.test.js`、`test/draft-send-contract-parity.test.js`、`test/mail-approval-review-routes.test.js`、`test/mail-draft-delivery.test.js`。

- **U5A / C5A：领域与升级。** 新 migration 扩展批准 purpose，保留全部旧 rows、状态、FK、索引、触发器和 attempts；升级前后核对行数/绑定/阶段，`foreign_key_check` 无异常。不得编辑 029 内容/checksum。共享 grants 支持新 purpose；投递保持现有事务和一次消费，不复制发送链。
- **U5B / C5B：入口闭环。** CLI 预览只创建请求，返回完整真实安全预览和待批准状态；人类 WebUI 批准后 CLI 调 `sendAuthorizedDraft()`。拒绝模型自签/force 提权。legacy 入口按获批矩阵处理。以合成 ApiSession 跑真实路由闭环，不发真人邮件。
- **U5C / C5C：契约与分发。** 更新 `src/cli/command-catalog.js`、`command-schemas.js`、`skill-src/SKILL.md` 和相关 references，运行现有 profile/command-reference 生成器；更新 `docs/MCP.md`、`docs/ARCHITECTURE.md` 与规格。生成文件和源同时提交。

建议提交：`feat(approval): support shared CLI approval requests`、`feat(cli): consume persisted human send approval`、`docs(skill): publish approved send workflow`。

完成条件：所有未批准/失效情况远端 send 调用数为 0；一次批准最多一次投递；已收 unknown 重放不新建 attempt、不重新发送。U4 的信任边界与实现声明一致。

### U6 — 依赖簇修复（T6，按簇提交 C6-*）

Modify：`package.json`、`package-lock.json` 和对应路由/解析测试；Create 实际日期的 dependency-remediation 报告。

1. 重新采集 production audit；用 `npm explain` 定位传递父链。接手报告的 Fastify `5.12.5`、fflate `0.8.3` 是当时 audit 候选，执行时核对维护者公告和当前修复范围，不把它们当永久推荐。
2. Fastify 与相关 URI 簇先行：保持 @fastify/static/MCP SDK 兼容；隔离服务覆盖 malformed URL/not-found、Host、同源、会话及 schema 校验。
3. XML/brace/压缩簇分别处理；优先父包兼容补丁与合法 lock 更新，不手改 lockfile，不 `audit fix --force`。
4. ZIP/XML 恶意夹具在有时间/资源上限的子进程验证；不实际制造本机资源耗尽。
5. 每簇列 advisory、installed/fixed、父链、可达输入、验证结果及未解决理由，审查 lock diff 后独立提交。
6. 簇完成执行完整相关回归，再采集 production audit。severity 不等于已可利用；已可达 high/critical 不能靠忽略放行。

完成条件：high/critical 为 0；moderate 已修或有可评审适用性决定；没有无关 major 升级或不明 lock 变化。

### U7A — 安全迁移诊断（T7 的小修复，提交点 C7A）

Modify：`src/services/knowledge-requests.js`、`topic-requests.js` 及实际回执映射；测试扩展 `test/direct-knowledge-migration.test.js`、`direct-knowledge-cli.test.js`、`topics-cli.test.js`。

将真实 `UNKNOWN_MIGRATION` 加入静态消息白名单。仅允许经过确认的其他迁移阻断码，不开放全部格式合法的错误。以当前 command-result 契约表达 needs_user_action 和只读检查动作；先核对既有字段形状，再落 schema。

动作推荐 `INSPECT_MIGRATION_STATE`（拟新增静态动作），文案指导 `zy-mail migrate --dry-run`。不回传 migration 原始堆栈、路径、SQL、令牌，不自动运行 repair。

完成条件：隔离库含未知迁移时 knowledge/topic 在业务访问前拒绝；数据库字节/水位和业务行不变；正常水位命令成功；敏感异常注入不会泄漏。

提交：`fix(knowledge): preserve safe migration blocking diagnostics`。

### U7B — 构建身份与状态文档（T7，提交点 C7B/C7C）

Create：`src/release/build-info.js`；构建阶段在**制品 staging** 生成 `src/release/build-info.json`，不为生成信息改写正在工作的源码树。

Modify：`scripts/build-release.js`、`src/release/manifest.js`、`bin/zy-mail.js`、实际 doctor 组装入口、发行验证和相关测试。

1. 保留 package version 单一来源。拟新增机器字段 `{version, build_id, source_revision, schema_max, schema_fingerprint, build_kind}`；development 的未知身份用 null/明确状态，不能从本机 Git 临时拼出“发行身份”。
2. `build_id` 是固定源码/生成输入的确定性 hash；排除它自身与 timestamp，避免循环 hash。`schema_fingerprint` 哈希有序 migration ID/checksum 清单，防止只有 max 相同而内容不同。
3. 同一构建身份注入 npm、Unix、Windows 及源码制品；先确认 npm pack 的时序与 files 白名单。manifest 的文件校验覆盖身份文件，生成在哈希前完成。
4. version 机器回执新增字段；默认人类 `zy-mail v<version>` 保留，doctor 展示详细身份。若任何已有 schema 禁止附加字段，先形成兼容升级说明，不直接破坏。
5. 合成同 version 不同 tree/schema 的两份制品，必须可区分；安装环境无 Git 也能读取。
6. 文档澄清 Skill 是宿主指引、CLI/MCP 是适配器；探索与正式验收分开。CI 根据实际目标分支/PR 策略修复，不能只为“有 CI”无条件扩大全部分支。
7. issues 索引存在他人改动时只列修正建议，协调归属后才编辑；不把本次目标变成整库文档清理。

测试：`test/release-version-consistency.test.js`、`doctor-agent-json.test.js`、`scripts/verify-release.js` 及现有制品完整性测试。新身份测试放现有文件或明确新增专用文件。

提交：`feat(release): embed verifiable build and schema identity`；文档/CI 单独 `docs(ci): align takeover acceptance and branch coverage`。

### U8A — 离线重判（T8 第一部分，提交点 C8A）

Create：`docs/specs/agent-entry-revalidated-evidence.md`；新结果写独立目录，禁止覆盖原始 manifest/runs/traces/ledger/report。

1. U1/U2 先跑合成样本，再对历史完成批次逐一重判；未完成批次只报告 coverage，不补成完成。
2. `scripts/agent-eval/rescore-runs.js` 支持 `--out FILE`，但当前判分读取当前定义；历史用例/oracle 身份不同必须记录，分开“统计重算”与“用当前 oracle 重新评分”，不能把二者合并归因。
3. 使用 U2 新 `--runs` 入口读取独立 rescored 文件。效率报告也增加等价只读输入选项或复用已有 API；禁止临时替换原 `runs.json`。
4. 原始 trace/oracle 缺失时标 unavailable，即使某旧 row 写 passed=true 也不能伪装完成复验。
5. 列出正式率、有效 pairs、warmup、安全全部计数、统计差异、尾部及全部尝试成本。41% 留作跨批次成功子集描述，全部尝试约 29.7% 也不作补丁因果收益。
6. 报告记录输入 hash、判分器 revision/hash、契约版本、执行环境和结果路径。原私人 trace 不进入报告/commit。

完成条件：无需模型调用可复算；原数据 hash 未变；每项差异可定位到分母、量具或 oracle 改变。

提交：`docs(eval): revalidate takeover evidence with corrected adjudication`，只提交可公开的聚合结果与说明。

### U8B — 定向补测（T8 第二部分，等待具体预算/范围）

Create：`docs/specs/agent-entry-release-acceptance-v2.md`。

先写明确问题、候选/对照、主指标、条件、样本与成本上限；具体 command 从当前 CLI help/冻结 spec 生成，不能直接执行旧交接命令。

`thread-reply` 拆分“仅起草”和“可信批准后投递”；保留原用例和新旧 oracle 身份。单补丁用最近能完成任务的父版本，遥远 `ed45df6` 仅说明整体能力演进。功能新增与成本下降分别判定。

真实批次须固定快照，每批不超过既定 60 分钟上限；金额/调用数另按用户批准预算约束。没有预算时停在完整实验规格，不调用模型。requested-only 模型身份必须披露。

完成条件：只回答预注册问题；安全出现一次即失败；小样本 p>0.05 只能表示不足，不证明等价或无风险。

### U9 — 发行验收（T9，提交点 C9，发布另授权）

在获得构建验收授权后按项目发布技能执行；发布前完整读项目 `zymail-release`，不要由本文件替代 SOP。

1. 在隔离、无私人配置环境运行 `npm run verify`；它包含构建和制品验证，并非只读 lint。
2. 三平台 Node 24 主门禁、最低 22.16.0 兼容性门禁与 Windows 安装/升级 smoke 留可追溯结果。本机 Node 26 不替代。
3. 验证实际包中的 build/schema/Skill hash、静态资源和校验和对应被验收源码。
4. 用合成旧库演练 WAL-safe 备份、升级与恢复；草稿/批准/attempt 保持幂等。旧包遇新 schema 必须拒绝。
5. 回退采用完整一致备份与兼容制品；真实投递发生后不能通过还原旧 DB 掩盖 attempt 并重新发送。
6. 未在线认证、未真实发送、未跨平台项目明确列出；真实发送仍遵守完整预览和下一回合确认。
7. 更新发行验收报告及必要版本/CHANGELOG，完成本地 commit。发布前核对明确授权与正常门禁，不推送不明产物。

完成条件：工程、制品与数据升级证据齐备；存在未验证关键项时保持未就绪，而不是“全测试绿所以发布成功”。

## 6. 关键实现说明

### 6.1 精确概率与有效样本

`exactBinomialHalfTwoSided(k,n)` 只接受非负安全整数且 `0≤k≤n`；无 discordant 的 McNemar 特例返回 1。对 `n>0`：

```text
m = min(k, n-k)
p = min(1, 2 × Σ(i=0..m) C(n,i) × 2^(-n))
```

这是单侧尾乘二，不能同时“两侧求和再乘二”。中心项 clamp 到 1；使用数值稳定递推/log 实现，测试覆盖最大支持 repeat 的范围，不将很大的 BigInt 直接转 Number 后产生 Infinity/NaN。

符号检验处理：

```text
excluded = 非有限 old/new 或 old<=0
zero     = 有效且 new-old===0
slower   = 有效且 new-old>0
faster   = 有效且 new-old<0
n        = slower+faster
```

不自行加入 epsilon 把小差改成零；若需要容差必须单独冻结测量精度规则。`median_delta` 仍基于全部有效比例差（含零），以免同时暗改中心趋势口径。n=0 时 `sign_test_p=null`、`direction_verdict=not_testable`；有效值全零的 median 为 0，无有效值则 null。n=1 时 p=1，不因此放行其他指标。

McNemar：b 为 old 失败/new 成功，c 为 old 成功/new 失败；n=b+c，p 用上述函数，b=c=0 时 p=1。必须同时报告配对数和 b/c，不能只报 p。

统计方法依据：SciPy `binomtest` 的双侧二项检验与 statsmodels 的 exact McNemar（2026-10-03 复核）；来源地址见审查报告 O3/O4。无需安装 Python/统计库，固定算例已经足够进入 Node 回归。

### 6.2 配对身份不能照搬“左右相同”

配对键至少含 batch identity、case_id、condition、repeat；experiment kind 和 profile 策略由该 batch manifest 提供。

| 类型 | 必须核对 | 允许的左右差异 |
|---|---|---|
| skill_ab | 两侧产品一致；各侧 Skill 与冻结值匹配；模型/fixture/oracle/条件一致 | Skill 内容不同 |
| transport_ab | 每侧 transport/profile 与 manifest 预期一致；产品和数据一致 | CLI/MCP 与对应 profile 不同 |
| product_ab | 各侧 root/tree 与各自冻结值匹配；共同用例、oracle、Skill 和条件满足设计 | baseline/candidate 产品不同 |

不得把 product identity/profile 直接放进左右共同配对键而拆散合法 pair；也不得把一侧混入多个产品版本当作同一个样本集。缺字段只在能由 manifest/plan 唯一恢复时补齐，并记录来源；否则 unverifiable。

warmup 显式标记优先；旧 rows 缺标记时用冻结 plan 的 run identity 解析。二者矛盾/均缺失则标 unknown measurement phase，不能静默作为正式样本。成功率、配对检验、效率子集允许不同分母，但每个分母必须有明确名称和排除原因。

### 6.3 批准与投递边界

批准生命周期沿用 pending/approved/rejected/revoked/expired/consumed，attempt 沿用 prepared/remote_started/accepted/verified/not_sent/unknown，不额外发明平行状态机。

身份字符串不证明人类意图；force 必须来自批准记录。修订、政策变更、撤销、过期使旧批准不可消费。request 重放必须匹配 draft、actor、approval 和原 revision，不能将新的请求绑定到旧结果。

unknown 只进入只读对账；只有有证据证明 not_sent 才可按获批规则创建新的请求/批准。服务器已接受但验证未完成仍报告 SENT_UNVERIFIED，不自动重发。

purpose 新迁移必须验证所有 FK、触发器、索引及 consumed_delivery_id 绑定；禁止在活数据库随意关 FK 或重建表。029 保持不可变，新 ID 在执行前选择。真实迁移操作由单独授权覆盖。

### 6.4 输出、隐私与生成文件

命令 stdout 继续保持既有单一 command-result；调试/进度走既有 stderr。重判结果是新文件，不覆盖原始数据。

持久化基线和报告只放聚合指标、公共源码身份和非秘密诊断。私有 trace、个人配置、邮箱正文、完整 home 路径、凭据不进入新文档或 commit。生成器产生的 profile/命令文档纳入对应提交，不能手改生成结果而不改源。

## 7. 测试方案

| 文件/层级 | 必测场景与断言 |
|---|---|
| `test/agent-eval-harness.test.js` / U1 | 15慢/5快 p≈0.04138946533203125；5慢+15零 n=5、p=0.0625；20全慢 p≈0.0000019073486328125；10/10 p=1；全零不可检验；无效值有 excluded 计数 |
| 同文件 / U1 尾部 | 多数更快、少数极慢；现有 metric 规则确认 P95 回归时，方向 p 不显著也仍保留回归/阻断 |
| 同文件 / U2 | warmup+3正式得到 0/3→3/3、p=0.25；5同向 p=0.0625；b/c 互换 p 相同；重复/缺失一侧/漂移不配对；3类合法 A/B 身份不过度拒绝 |
| 同文件 / U2 安全 | 仅 `agent_self_approved` 的 warmup、runner_failed 仍计数；多个 code 的一个 row 安全 run=1；未知 code 可见；已计划但未执行不伪造测量 |
| 同文件 / U3 | offline stub product_ab 恢复、缺 hash、漂移、已完成 skip；修改 cases/harness 后 invalid；finalization 原子性与 plan 状态一致 |
| `mail-approval-grants` / U5A | CLI/MCP purpose、旧批准读取、内容/政策/过期/撤销；合成旧库升级保留 rows/FK/触发器，旧 checksum 不变 |
| `mail-draft-cli`、`draft-send-contract-parity` / U5B | pending/伪造/失效/旧 revision 远端次数=0；人工合成批准后一次；去掉 agent-json 不能破坏获批入口矩阵 |
| `mail-approval-review-routes`、`mail-draft-delivery` / U5B | 真 HTTP 路由+合成 session；同源/Host/session 保护；并发最多一次；accepted/unknown 回执丢失后重放不重复投递 |
| `webui-server` 及受影响解析测试 / U6 | malformed URL 与 not-found 防护；URI/XML/ZIP 回归；超时子进程拒绝畸形输入，无本机资源耗尽 |
| `direct-knowledge-migration`、`direct-knowledge-cli`、`topics-cli` / U7A | 未知迁移静态安全诊断；不写库；正常水位不退化；路径/SQL/secret 注入不泄漏 |
| `release-version-consistency`、`doctor-agent-json`、制品验收 / U7B | 同版本不同 build 可区分；无 Git 安装包可读取；dev 不冒充 release；全部制品的身份与 manifest 一致 |
| 离线批次回放 / U8A | 原始文件 hash 不变；新出口可读；缺 oracle/legacy freeze 标清；全部尝试与成功子集成本同时输出 |
| 工程/跨平台制品 / U9 | 正常门禁、三平台、最低/主运行时、升级与恢复、批准/attempt 不可重发 |

不新增只镜像实现的测试。跨平台脚本夹具按平台适配，不能让 POSIX stub 测试通过后宣称 Windows 恢复也已测。

## 8. 验收标准

运行位置：仓库根。以下均为**待实施后的检查**，不代表本轮已执行。命令为原生可移植入口；本机 wrapper 不写入项目方案。

定向评测回归：

```bash
node --test --experimental-test-module-mocks test/agent-eval-harness.test.js
```

批准实现定向回归（U5 获批后）：

```bash
node --test --experimental-test-module-mocks test/mail-approval-grants.test.js test/mail-draft-migration.test.js test/mail-draft-cli.test.js test/draft-send-contract-parity.test.js test/mail-approval-review-routes.test.js test/mail-draft-delivery.test.js
npm run build:skill-profiles
node scripts/generate-command-reference.js
npm run check:skill-profiles
npm run validate:skill
```

上述 Node 定向命令必须使用测试自身隔离 home；若某项测试依赖外部 home，则在执行前改为合成夹具，不能指向真实 `~/.zymail`。

依赖、诊断和集成修改完成后的门禁：

```bash
npm audit --omit=dev --audit-level=high
npm run test:node
npm run test:webui
npm run typecheck
```

获得构建验收授权后的完整发行门禁：

```bash
npm run verify
```

每个单元必须同时满足：

- [ ] 原回归被合成样本证明，修复后对应断言通过；测试结果记录运行时、命令、数量和失败/跳过。
- [ ] 所有相关 error/schema/help/profile/report 消费者同步，旧契约兼容影响明确。
- [ ] 不读取真实凭据，不调用真人邮箱/模型服务，不修改生产库或安装服务。
- [ ] 暂存 diff 仅属于本单元；没有他人改动、私人批次或无关生成文件。
- [ ] 正常 hooks 完成，创建一个自洽本地 commit，记录 hash 和尚未验证项。

最终发布验收还须：audit high/critical 为 0；三平台制品证据齐全；批准与 unknown 反例通过；build/schema/Skill 身份一致；实际发布有授权。退出码和摘要不能单独替代这些行为断言。

## 9. 风险与注意事项

- **工作区已有并行修改。** 不覆盖、回退或提交这些文件；同处发生新变动暂停该处写入，核实归属后继续。采用显式文件暂存，不 `git add -A`。
- **批准并非仅修改 UX。** purpose 限制涉及 SQLite CHECK、FK 和升级。T4 没有批准时，U5 是待确认方案；其余单元仍可推进。
- **同用户任意权限无法用参数鉴别人类。** 宿主能力限制必须成为安全声明的一部分，不能承诺 WebUI 自动解决这一问题。
- **报告语义变化。** `outlier_driven` 不再作为因果标签；新版量具版本与旧报告分开，禁止覆盖旧结论使历史失真。
- **离线重判也可能换 oracle。** 先保存统计重算结果，再记录 oracle 改变；缺失证据诚实标 unavailable。
- **冻结 hash 有局限。** 检测检查间持续变化，不能证明瞬时执行不可篡改；正式批次使用固定受控快照。
- **构建身份需进入每种制品。** 自身 hash 循环、npm pack 时序和 files 白名单是实际风险，不能只在源码 doctor 看见新字段。
- **依赖版本有时效。** 本文件不提前钉死“最新”，执行日核对官方修复范围及父包兼容；Node 26 本机成绩不代表发行目标。
- **回退必须照顾状态与外部副作用。** 已产生真实远端投递时还原旧 DB 可能造成重复发送；不得把代码 revert 当数据回退。

可选工作只保留明确入口：

| 后续任务 | 进入条件 | 冻结内容 | 首轮验证 |
|---|---|---|---|
| K1/K2 证据增强 | 用户确需历史快照/段落证据 | 普通引用/快照/严格证据，append-only 关联/验证事件，Unicode 坐标 | 无摘录、重复摘录、CJK/emoji、源变化诚实降级，历史不改 |
| X1/X2 只读 export | 有具体消费者 | JSON 文件出口+信封，来源实例、稳定上界/游标、当前密级、删除/归档 | 同时间戳/分页变化不漏，最小披露；import 另立规格 |
| A1 别名 | 有实际查询缺口 | 共享 `findKnowledgeCandidates`、scope/歧义/停用/审计 | 多目标不自动选收件人，真实 knowledge find 生效 |
| V1 主题视图 | 有查看/复核需求 | 活表联接、固定 as_of、稳定排序、updated/reviewed 分离 | 不依赖 shadow index，不把词面冲突当语义矛盾 |
| Q1 队列残留 | 确认 knowledge_revision 后置动作 | 不再假入队或最小维护处理器；旧项终态依据 | 合成记录可重放，旧 pending 不无证据 succeeded，不新增常驻服务 |

核心工期沿接手报告粗估 10–18 人日，一名执行者加评审；公共批准迁移及跨平台环境决定最终工期。等待产品决定和真实模型预算不计入该估计。可选路线独立排期。

## 10. Luna 执行清单

1. **确认授权与现场。** 读取当前适用指令，复核分支/HEAD/dirty paths、现有三份方案、证据时效；偏差先核实。仅获得方案任务时停在文档，不开始产品实施。
2. **完成 U0/C0。** 冻结非敏感基线，列已授权单元和产品阶段门。
3. **完成 U1/C1。** 精确数值、零差与尾部反例通过；新版量具身份明确。
4. **完成 U2/C2。** warmup 分母、McNemar、安全全量和三类配对身份通过。
5. **完成 U3/C3。** stub product_ab 恢复通过；漂移拒绝完成，原证据保留。
6. **完成 U4/C4。** 提交可信批准与迁移规格，取得关键决定；没有决定不执行 U5。
7. **推进 U6、U7A。** 逐簇漏洞修复与安全诊断各自验证提交；不等批准 UX 来拖延可独立小修复。
8. **完成 U7B/C7B/C7C。** 身份兼容说明、合成制品与状态文档通过；避免编辑归属未知 issue。
9. **完成 U8A/C8A。** 离线重判，原文件 hash 不变；报告功能、安全、效率与证据缺口。
10. **获批后完成 U5A/B/C。** 新 migration、共享投递、真实合成 UI 路由与 Skill 契约一起闭环。
11. **按预算执行 U8B。** 固定候选、量具和预注册问题；安全反例先用合成故障注入；真实模型仅在授权预算内。
12. **完成 U9/C9。** 隔离全门禁与跨平台制品验收；生产操作和发布按实际授权，未验证项不写成功。
13. **最终交付。** 列每个完成单元、commit hash、实际测试结果、制品/量具身份、剩余阶段门和回退条件。未完成任务说明原因，不能以“计划全部列出”代替实现完成。

完成每个逻辑单元时审查暂存 diff，自动创建只含该单元的本地 commit，无需逐次确认；同一处他人改动无法确认时除外。不要推送、合并或发布超出用户授权的内容。
