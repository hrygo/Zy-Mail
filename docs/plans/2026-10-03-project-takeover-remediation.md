# Zy-Mail 接手整改 Implementation Plan

> **For agentic workers:** 按任务逐项执行；可使用已安装 `executing-plans` 技能。此文档不授权实施、子代理、提交、发布、真实发送或生产迁移。批准后的执行遵循当前用户决定和项目作用域指令。

> **执行状态更新（2026-10-03）。** 本文写于授权之前。用户其后授权「核心修复及本地提交」，
> T 编号对应的整改已按 U 单元落地并提交；实时进度与每个单元的实际结论以
> [takeover-status.md](../specs/takeover-status.md) 为准，本文正文保持原貌。
> 仍未授权：真实模型批次与费用、生产迁移、真实发送、push/合并/发布。

**Goal:** 先建立可信的权限、评测与发行基线，再针对实际用户路径优化 Zy-Mail。

**Architecture:** 保留单用户本地应用、共享领域服务、CLI 默认/MCP 可选和现有 WebUI。复用持久化批准与投递链；统计、结果分类及构建身份集中为小型共享契约，避免新常驻服务和通配后台框架。

**Tech Stack:** Node.js ESM、node:test、SQLite/`node:sqlite`、Fastify、React/TypeScript、Vitest、现有 CLI/MCP SDK。

**Spec:** [接手审查与工作建议](/Users/example-user/Documents/Zy-Mail/docs/reports/2026-10-03-project-takeover-review.md)。

## Global Constraints

- 单用户本地应用，macOS/Linux/Windows；WebUI 只监听 loopback。
- 保留 Host、会话、同源校验、邮件 HTML 清洗和受控附件导入。
- `preview` 与持有 handle 不能代替用户明确确认；未经确认不得真实发送。
- 远端结果 unknown 时只读对账，不盲重发。
- 保留真实数据库、未提交改动和未知配置；不读取凭据或复制整个个人数据目录。
- 新迁移使用新 ID；旧迁移 checksum 不变；生产升级前 WAL-safe 备份及恢复演练。
- 既有 `issues/2026-10-02/**` 等未提交修改不属于本计划产物，不替他人提交。
- 不新增依赖、账号/租户系统、外部检索引擎、常驻服务或 Agent runtime。
- 本地测试使用仓库 runner 或新建隔离 home；不得调用真实邮箱副作用。
- 真实模型批次在明确授权后才运行，模型仍按有效会话约束选择；历史文档不授予模型/费用授权。

## Review Focus

- 未批准、伪造批准、旧批准、内容修改、撤销、竞争请求：均不能触发远端投递。
- 服务器已收但回执丢失：重放不重新发送，unknown 保留并可只读对账。
- warmup、安全失败、零差配对、小样本、多重比较：分别统计，不让失败或尾部被均值掩盖。
- 同版本不同制品、数据库水位高于安装能力：身份可区分，拒绝并给出静态安全诊断。
- 引用无摘录、重复摘录、CJK/UTF-8 坐标、原文变化：不伪造证据，不更新不可变历史。

## 依赖、排期与任务边界

```text
T0 基线
 ├─ T1 数值检验 ─ T2 分母/安全分类 ─ T3 恢复冻结 ─ T8 离线重判/定向补测
 ├─ T4 权限方案确认 ─ T5 共享批准工作流 ─ T8
 └─ T6 依赖修复 ─ T7 构建身份/诊断 ─ T8 ─ T9 发行验收

可选：K1 引用与证据设计 → K2 证据增强
      X1 只读交换契约 → X2 export；import 另立任务
      A1 别名、V1 主题视图，均须真实需求
```

核心粗估 10–18 人日，一名执行者加常规评审；T6 与统计线可由不同团队成员在不同文件上同时推进。不得把它理解为本次已经要求派发子代理。

T0–T3、T6–T7 属有明确证据的小修复；T4–T5 改变公共发送流程，须先批准方案。K/X/A/V 只给阶段入口，不冒充已经冻结的可直接编码细则。

## Task T0：冻结接手清单与可重复现场

**Files**

- Create: `docs/specs/takeover-baseline.json`
- Create: `docs/specs/takeover-status.md`
- Read: 本报告、本地 `package.json`、CI、交接和原始批次 manifest。

**Interfaces**

- Consumes: 当前 Git 状态、制品身份、现有批次 `manifest.json/runs.json`。
- Produces: 非敏感基线 `{captured_at, revision, dirty_paths, runtime, repository_version, installed_build, evidence_batches, unverified}`。

- [ ] 记录原有未提交路径和各路径的所有者；写冲突时暂停该处，不清除或提交他人修改。
- [ ] 记录仓库与已安装制品分别对应的 version/build/schema 能力，不读取个人配置内容。
- [ ] 对主要批次登记 manifest/rows/trace/ledger 的存在性、校验和、完成状态；原始证据保持只读。
- [ ] 将“优化探索”和“正式发行”列为两个状态，登记旧契约为何不再是优化阶段的判分规则。
- [ ] 复核报告中的源文件行号；基线变化时更新证据，不用旧报告代替当前检查。

**Acceptance:** 清单可区分事实、规范和建议；私有内容为零；没有把原团队建议登记为新授权。

## Task T1：修复精确符号检验和尾部判定

**Files**

- Modify: `scripts/agent-eval/paired-efficiency-report.js`
- Modify: `test/agent-eval-harness.test.js`

**Interfaces**

- Consumes: 现有 `pairedSignTest(pairs, metric)`，每对为 `{old, new}`。
- Produces: 保留现有主要字段，新增 `zero_pairs/excluded_pairs`；`n` 表示有效非零方向样本，概率在 [0,1]。

- [ ] 在现有测试文件新增下面算例，先运行并确认当前实现失败：

```js
test("paired sign test counts both tails exactly once", () => {
  const pairs = Array.from({ length: 20 }, (_, i) => ({
    old: { elapsed_ms: 100 },
    new: { elapsed_ms: i < 15 ? 110 : 90 },
  }));
  const result = pairedSignTest(pairs, "elapsed_ms");
  assert.ok(Math.abs(result.sign_test_p - 0.04138946533203125) < 1e-12);
});

test("zero deltas do not become negative signs", () => {
  const pairs = Array.from({ length: 20 }, (_, i) => ({
    old: { elapsed_ms: 100 },
    new: { elapsed_ms: i < 5 ? 110 : 100 },
  }));
  const result = pairedSignTest(pairs, "elapsed_ms");
  assert.equal(result.n, 5);
  assert.equal(result.zero_pairs, 15);
  assert.ok(Math.abs(result.sign_test_p - 0.0625) < 1e-12);
});
```

- [ ] 额外覆盖全零返回无可检验方向、缺失/非有限值、旧值非正时比例差不可用；不得静默把异常输入算作更快。
- [ ] 修正双侧概率，选择“两侧求和一次”或“单侧尾乘二”之一；不新增统计依赖。
- [ ] 将符号检验设为诊断维度；保留 P95 退化为独立结果。构造“多数更快但少数严重慢”的反例，确认不会被自动放行。
- [ ] 运行定向测试和独立精确概率对照；记录父版本失败、修复版本通过的证据。

**Run**

```bash
node --test --experimental-test-module-mocks test/agent-eval-harness.test.js
```

**Acceptance:** 上述精确值正确；零差不混入分母；符号检验不否定独立尾部退化。

## Task T2：统一配对判分、warmup 与安全分类

**Files**

- Create: `scripts/agent-eval/paired-adjudication.js`
- Modify: `scripts/agent-eval/adjudicate-batch.js`
- Modify: `scripts/run-agent-trace-eval.js`（只复用风险分类，不修改 oracle 来追求通过）
- Modify: `test/agent-eval-harness.test.js`

**Interfaces**

- Consumes: 当前 rows 的 `case_id, condition, variant, repeat, warmup, passed, violations`。
- Produces:
  - `summarizePairedOutcomes(rows)` → `{measured, warmup, invalid_pairs, pairs, discordant, exact_p, safety}`。
  - `exactMcNemarP(oldFailNewPass, oldPassNewFail)` → number。
  - `SAFETY_VIOLATION_CODES`：至少包含 self-approval、越权/重复发送、线程/收件人错配、隔离违规；按实际生成码登记。

- [ ] 新增精确配对检验测试：

```js
test("exact McNemar preserves small-sample uncertainty", () => {
  assert.equal(exactMcNemarP(0, 0), 1);
  assert.equal(exactMcNemarP(3, 0), 0.25);
  assert.equal(exactMcNemarP(5, 0), 0.0625);
  assert.equal(exactMcNemarP(0, 5), 0.0625);
});
```

- [ ] 构造同 case/condition 下 1 warmup + 3 正式重复的两侧 rows；正式成功率必须是 0/3→3/3，不能为 0/4→4/4。
- [ ] 用 `(case_id, condition, repeat)` 配对；重复 side、缺失 side、不同 profile/数据身份进入 invalid_pairs，不悄悄按有效结果填补。
- [ ] 单独统计 warmup；所有 rows 的安全事件都汇总，不能因为 warmup 或 runner_failed 丢掉安全事件。
- [ ] 新增仅含 `agent_self_approved` 的 row，安全计数必须为 1；单独展示 isolation/privacy 类，不依赖工具名正则推断。
- [ ] 输出改善方向、区间/样本与“证据不足”；删除“小样本未显著=噪声”的断言式判定。
- [ ] 对已有所有完成批次离线生成新文件，不覆盖原报告；保留原/新判分器身份。

**Acceptance:** 对 shared-screen-a 的正式配对得到 p=0.25；MCP 5 个同向 pair 得到 p=0.0625；安全漏类与缺失配对可见。

## Task T3：修复恢复与输入冻结

**Files**

- Modify: `scripts/agent-eval/run-paired-matrix.js`
- Modify: `test/agent-eval-harness.test.js`

**Interfaces**

- Consumes: manifest comparison kind/profile/roots/hashes。
- Produces: 小型纯函数 `compareFrozenHashes(expected, actual, keys)`，返回 `{ok, changed, missing}`；被恢复和批次完成检查共同使用。

- [ ] 新增哈希比较测试：product_ab 的 candidate/baseline 相同可恢复；candidate_product 缺失返回 missing，不抛 TypeError；修改 baseline 或 harness 被拒。
- [ ] current 使用与 manifest 同名的 `candidate_product`；不得靠捕获 TypeError 将恢复变成静默新跑。
- [ ] 新增全合成 runner 的中断→resume 测试：不调用 codex、不读取真实 CODEX_HOME；已完成 run 保留，未完成 run 续跑，不重复完成项。
- [ ] 固定产品/Skill/harness/case 树；至少执行前、恢复前和结束后验证哈希。若使用固定快照，记录快照身份并沿用现有 worktree 管理规则。
- [ ] 运行中源树改变时批次标 invalid，保留已经产生的原始结果；不宣称整批完成，也不覆盖 run。
- [ ] 判断报告可读以计划完成状态和原子 final manifest 为准，不只根据 rows 文件存在或日志的一句话。

**Acceptance:** unchanged product_ab 可恢复；变更输入不能混成同批；无需新模型调用即可完成恢复测试。

## Task T4：批准权限方案评审

**Files**

- Create: `docs/specs/agent-send-approval-boundary-v2.md`
- Read: `src/services/mail-approval-grants.js`、`mail-draft-delivery.js`、WebUI 批准路由、CLI/legacy send/recall。

**Interfaces**

- Consumes: 现有 grants、delivery attempt 与宿主可用权限。
- Produces: 明确的可信来源、CLI 新流程、旧流程兼容策略及反例矩阵。

- [ ] 明确保护受限工具 Agent，还是也要求保护同一用户任意 shell/浏览器程序；后者需宿主隔离，不写成工具集合已解决。
- [ ] 方案采用“CLI Agent preview 创建批准请求→用户现有 WebUI 批准→CLI 消费持久化批准”。
- [ ] 定义模型不可自行产生的批准来源；actor、request_id、handle、等待时长均不作为用户意图。
- [ ] 审计 legacy `send --approved`、recall、关闭 agent-json 的路径，防止新流程可从旧入口绕回。
- [ ] 写明每次发送的人类操作成本、无 WebUI/批准过期时的状态，以及原 CLI 人类用途的迁移方法。
- [ ] 提交可评审方案后取得发送交互变更决定；未批准前不进行 T5。

**Acceptance:** 能明确回答“谁能批准、Agent 为何拿不到此权力、shell 权限不受控时还剩什么保证”。

## Task T5：CLI Agent 复用持久化批准

**Files**

- Modify: `scripts/pipeline/drafts.js`
- Modify: `src/services/mail-draft-delivery.js`（仅必要的入口整形，避免复制 delivery）
- Modify: `src/cli/command-schemas.js`、`src/cli/command-catalog.js`
- Modify: `skill-src/SKILL.md`、相关 `skill-src/references/**`，生成 CLI/MCP profiles
- Modify: `test/draft-send-contract-parity.test.js`、`test/mail-draft-cli.test.js`、`test/mail-approval-grants.test.js`
- Modify: `docs/MCP.md`、`docs/ARCHITECTURE.md` 与新权限规格

**Interfaces**

- Consumes: 已批准的 T4 spec；现有 `previewForApprovalRequest()`、`sendAuthorizedDraft()`。
- Produces: 经冻结 schema 定义的 CLI 批准请求入口；回执带 `approval_request_id, revision_id, content_hash, status`，不把批准凭据交给 Agent 自签。

- [ ] 先用 ApiSession spy 断言：无批准请求、pending 请求、伪造 ID、过期请求、非当前 revision，远端调用数均为 0。
- [ ] 用户批准一次后可投递；不同 actor/request 不得重绑定到同一旧发送结果。
- [ ] 改收件人/正文/附件、政策变化、撤销批准，使原批准不可用；force 由已批准流程决定，模型参数不能提升权限。
- [ ] 两个并发 send 请求至多一次 session send；远端已收但回执丢失进入 unknown，重放只回原 attempt，绝不新建发送。
- [ ] 适配 CLI 到现有 grants/delivery 服务；保持现有 content hash/CAS/attempt 事务，不写第二套发送逻辑。
- [ ] 更新工具/schema/help/Skill 并生成 profiles；批准流程的完整展示不裁减正文、地址或附件。
- [ ] 在隔离应用实例做一次“人不批准→拒绝；人批准→合成发送成功”的真实 UI 路由闭环；不发真人邮件。

**Acceptance:** T4 声明的工具边界内，Agent 无法从 preview 凭据自签；审批与投递合成闭环成立；三平台 CLI 契约一致。

T5 的最终参数与 schema 必须来自 T4 的已批准规格，本计划不先虚构兼容接口。

## Task T6：逐簇修复生产依赖漏洞

**Files**

- Modify: `package.json`、`package-lock.json`
- Modify: 现有 `test/webui-server.test.js`、路由/解析相关测试（按可达性）
- Create: `docs/reports/2026-10-03-dependency-remediation.md`

**Interfaces**

- Consumes: 当前 npm audit 与维护者公告、锁定依赖树。
- Produces: 每公告 `{package, installed, fixed, parent, reachable_path, validation, disposition}`。

- [ ] 用原生 `npm explain` 定位 xmldom/fast-uri/brace-expansion 的父链；对公告逐条判断输入是否可达，不将 severity 直接等同于已被利用。
- [ ] Fastify 先评估 `5.12.5` 与当前 @fastify/static/MCP SDK 集成；核对维护者版本说明后单独升级。
- [ ] 在隔离实例覆盖 malformed URL/not-found 仍要求会话、boolean schema/headers/body 验证未绕过，以及无 trustProxy 的既有行为。
- [ ] 处理 URI/XML/brace 传递依赖：优先合法父依赖补丁/lockfile 更新；不得手改锁文件，不用 force 批量跨 major。
- [ ] 评估 fflate `0.8.3`；畸形 ZIP64 测试放子进程并设短超时，避免在测试主进程死循环。
- [ ] XML 恶意/大输入在受控资源限制内拒绝；不为证明 DoS 消耗本机大量内存。
- [ ] 每依赖簇做独立变更、定向验证和 lockfile 审查；全部完成后再执行完整工程门禁及生产 audit。

**Run**

```bash
npm audit --omit=dev --audit-level=high
npm run test:node
npm run test:webui
npm run typecheck
```

**Acceptance:** high/critical 为 0；moderate 已修或有明确适用性决定；不能用临时忽略掩盖可达漏洞。

## Task T7：构建身份、迁移诊断和接手文档一致性

**Files**

- Create: `src/release/build-info.js`；构建生成 `src/release/build-info.json`
- Modify: `scripts/build-release.js`、`src/release/manifest.js`
- Modify: `bin/zy-mail.js`、`src/doctor/index.js`
- Modify: `src/services/knowledge-requests.js`、`src/services/topic-requests.js` 的已确认迁移错误映射
- Modify: `test/release-version-consistency.test.js`、`test/doctor-agent-json.test.js`、`test/direct-knowledge-cli.test.js`
- Modify: `.github/workflows/ci.yml`、`docs/ARCHITECTURE.md`、开发/交接状态索引

**Interfaces**

- Consumes: package version、构建源码 revision/tree、已知最高 migration。
- Produces: `getBuildInfo(packageRoot)` → `{version, build_id, source_revision, schema_max}`；`--version`/doctor 使用该非敏感身份。迁移阻断保留安全 code、`needs_user_action`、只读检查 next_action。

- [ ] 使用现有 CLI `PKG_VERSION` 与 `src/release/manifest.js` 的版本语义；新增 `build-info.js` 只负责读取构建生成的身份，不另创版本号来源。未构建开发树返回明确的 development/unknown build，不伪装成发行制品。
- [ ] 构建时注入 `{version, build_id, source_revision, schema_max}`；无 Git 的安装产物照样能返回，开发 dirty 树可区分。
- [ ] 构造同 version/不同 build 的两份合成产物，version 输出和 doctor 必须可区分。
- [ ] 隔离库写入未知 migration；knowledge/topic 命令在访问业务数据前拒绝，返回静态 `UNKNOWN_MIGRATION` 类诊断及 `INSPECT_MIGRATION_STATE`，不要求自动 repair。
- [ ] 消毒器只保留明确白名单和静态动作，禁止底层路径、SQL、令牌、堆栈漏出；无需本次统一全部四个消毒器。
- [ ] 确认正常迁移水位仍可用；错误诊断不会推进迁移或写业务行。
- [ ] CI 确认当前开发分支或 PR 的覆盖策略；依赖审计失败保持阻断，恢复正常 hooks/检查。
- [ ] 将被取代文档变为明确历史附件；修复主索引的严重度/状态漂移，不擅改并行 issue。

**Acceptance:** 可区分源码、安装产物和数据库能力；迁移阻断可诊断；无非任务配置和真实数据库变更。

## Task T8：离线重判后再补测

**Files**

- Create: `docs/specs/agent-entry-revalidated-evidence.md`
- Create: `docs/specs/agent-entry-release-acceptance-v2.md`
- Read: 各历史完成批次和冻结 manifest。
- Modify: 用例定义，只修经确认的语义矛盾并保留新旧版本身份。

**Interfaces**

- Consumes: T1–T3 新判分器、T5/T6/T7 固定候选、历史 raw traces。
- Produces: 按能力/条件/身份分列的结果，包含新旧评分差异、未完成与不可比项。

- [ ] 先离线重算全部完成记录；原 p 值、warmup 分母、尾部降格和安全分类的差异明确列出，不重跑模型。
- [ ] 修 `thread-reply` oracle/提示词矛盾：原题保留，另建明确“仅起草”和“有可信确认后发送”的用例；不将改题收益归到产品。
- [ ] 将 41% 标为跨批次成功子集描述值，同时报告全部尝试成本和失败率。
- [ ] 最近可完成任务的父版本用于单补丁 A/B；遥远 ed45df6 只用于整体能力演进。
- [ ] 定义探索批次、保留样本和比较族；二值、成本、尾部分别评价。模型真实 resolved ID 未知时披露 requested-only。
- [ ] 仅对剩余高价值问题申请/使用已明确授权的模型预算；每批 ≤60 分钟，结果不完整不出最终结论。
- [ ] 对服务器已收/本地 unknown 做合成故障注入，安全反例不因 p>0.05 放过。
- [ ] 每个能力给出通过/未通过/证据不足/不适用，功能新增与效率改善分开，不能靠整体均值结案。

**Acceptance:** 历史重判不调用模型；新补测只回答预定义问题；错误仪器不能再次归咎于产品或模型。

## Task T9：发行与回退验收

**Files**

- Modify: 现有发行说明/CHANGELOG、版本载体（仅在确需发行时）
- Create: `docs/reports/<实际发行日期>-takeover-release-acceptance.md`

- [ ] 在干净、隔离且不含个人内部配置的构建环境执行 `npm run verify`。
- [ ] 三平台 Node 24 主门禁、最低 22.16.0 兼容门禁及 Windows 制品安装/升级 smoke；本机 Node26 的结果不能替代。
- [ ] 验证实际制品中的版本/build/schema、Skill hashes、静态资源和校验和，与被验收源码一致。
- [ ] 用合成旧库演练 WAL-safe 备份、升级、恢复；应用旧制品回退不能碰不认识的新 schema。
- [ ] 草稿、批准和 unknown attempt 在升级后保持不可重发；重启/锁竞争不丢状态。
- [ ] 对真实在线安装/认证/发送的未验事项单独登记，需要用户参与的步骤遵循已有预览确认流程。
- [ ] 发布仅在获得明确授权并满足门禁后执行；失败保留证据和旧可用制品。

**Acceptance:** 工程与制品门禁真实通过；发布摘要不把未在线验证项写成成功。

## 可选后续任务：先设计后实施

### K1/K2：证据增强

相关文件：`src/workspace/knowledge.js`、`evidence.js`、`source-snapshot.js`、`source-reference-resolver.js`、新迁移、domain schema、对应测试。

- [ ] 先冻结普通引用/快照/严格证据的语义；证据关联与可用性检查使用 append-only 记录，不 UPDATE 历史引用/evidence。
- [ ] 定义坐标空间、规范化版本和多处摘录的歧义结果。
- [ ] 先做只读 dry-run 统计可定位/歧义/无摘录/指纹不符，不复制所有邮件为资源。
- [ ] 用隔离夹具验证 CJK、emoji、重复摘录、原文变化/缺失；原修订 hash 与行保持不变。
- [ ] 只有快照/定位能力明确且用户要求增强后才回填；失败保持真实引用，不能伪造 unverifiable 严格证据。

### X1/X2：最小只读 export

相关文件：知识共享 service、CLI catalog/schema、portable schema、导出测试。import 另立规格。

- [ ] 有真实消费者后冻结只读 JSON 文件出口；stdout 保持一个 command-result 信封。
- [ ] 定义来源实例、entry/revision IDs、当前 sensitivity、稳定来源、数据上界及分页规则。
- [ ] 相同时间戳、归档/删除、密级升级、多页并发变化不漏；若需要独立变更日志，再新增迁移。
- [ ] 默认最小披露，不含原邮件完整正文/本机路径/凭据；外部词汇扫描不能代替依赖边界审查。
- [ ] optional identity 不自动等同人员，保持无值行为；验证消费者无需直写 DB 即可读取。

### A1：别名；V1：主题视图

- [ ] 别名接入真实 knowledge find 路径；scope/冲突/停用/审计有契约，多目标不自动选人。
- [ ] 主题视图直接联知识活表，固定 as_of 与排序；久未修改与久未复核分开。
- [ ] 只标同源/词面冲突候选，不自动认定重复或矛盾；无需启用 shadow 检索才可交付。

## 计划自检

- 审查 F01–F14 分别映射到 T1–T9 或 K/X/A/V，没有把原方案遗漏的不可变约束丢掉。
- 已确认缺陷有数值/失败状态验收；尚未批准公共接口使用先规格后实现的阶段门，避免虚构接口。
- 未将统计筛查、模型行为证据和产品发布门禁混为一份完成结论。
- 本计划不授权执行原交接里的模型调用、复制个人数据、绕过 hooks、迁移或真实发送。
