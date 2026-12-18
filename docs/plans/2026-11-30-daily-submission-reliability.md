# Zy-Mail 日报提交防错与补报实施方案

2026-11-30 · 源码已实施

> 实施时按任务顺序执行。每项用合成邮件验证，交付回执用模拟供应商核对。

**目标**　Agent 按 CLI 给出的模板填分析。填错时能知道改哪一处，用同一批邮件继续。用完自动修正机会后，仍能找到这批未完成的日报。

**实现方向**　继续使用 `zy-mail daily-workflow` 和现有日报状态。CLI 从已提交的邮件快照生成模板并校验输入。Skill 讲清语义分析与修正步骤。日槽、证据会话与投递账本继续由 CLI 管理。

**技术栈**　现有 Node.js CLI、JSON Schema、SQLite 和日槽原子文件。

**依据**　[日报分析与证据规格](../specs/mail-value-finops.md)、[跨宿主邮件日报实施方案](2026-11-25-portable-daily-workflow.md)、[当前日报 CLI](../../src/services/daily-workflow.js)、[已发行 Skill 的日报流程](../../skill/references/daily.md)。

## 1. 问题与决策

11 月 30 日，v1.22.1 领取了 25 封邮件。回执的 `state=single` 与 `required_shards=1` 表示内部计划只有一片。这个窗口提交时需要零条分片摘要。两次请求都带了一条，改变编号仍无法过关。第二次失败把已提交游标的窗口标成 `ANALYSIS_INPUT_REJECTED`。该窗口没有本地报告，也没有交付记录，现行待补报清单不显示它。

| 容易出错的地方 | 方案 | 用户可观察的结果 |
| --- | --- | --- |
| Agent 根据内部计划字段猜提交格式 | CLI 在邮件末页给当前 run 的分析模板。模板和校验共用一条规则。 | 单批邮件无需填写分片摘要。正常流程沿原分页取到模板。 |
| 报错把条数和编号问题混在一起 | 返回具体问题、期望与实际值，以及可以确定的修改动作。 | 不用猜是少填、多填，还是编号顺序不对。 |
| 两次输入错误让已领取的窗口无法补报 | CLI 仍只给一次自动修正机会。可确认尚未开始写入的错误达到上限后，原窗口继续保留为待分析。 | 作业停下后仍可查到原批次，并从原批次补出报告。 |

保留四宿主共用一份发行 Skill 和一个 CLI 入口。保留原报告日期、账户、`run_id`、游标、邮件顺序和已读证据。封存及投递按现有证据校验、授权和幂等规则执行。此次方案覆盖提交格式、错误说明和同一批邮件的恢复。P0/P1/P2 分级、附件提取能力、待办与知识准入均沿用现行契约。

将单批的 `required_shards` 改为 0 会改变内部规划字段的既有语义。使用新增的摘要数量和模板可保留兼容性。独立的恢复命令需要再实现原窗口、证据和游标约束。显式 `begin(run_id)` 可以复用这些核验和日报锁。

## 2. CLI 与 Skill 契约

### 2.1 提交前

`analysis_plan.required_shards` 保留现有内部计划片数。新增 `required_shard_summaries` 表示实际要提交的摘要数。它在 `single` 为 0，在 `sharded` 等于计划片数。最后一页邮件回执新增 `data.analysis_template`。宿主保留原 `data.next_action` 的 `action` 和 `args`，将填好的模板放在请求的 `analysis`。

普通批次末页回执片段如下。空字段是填充位置。

```json
{
  "analysis_plan": {
    "state": "single",
    "required_shards": 1,
    "required_shard_summaries": 0
  },
  "analysis_template": {
    "summary": "",
    "messages": [],
    "connections": [],
    "actions": [],
    "knowledge_proposals": []
  }
}
```

`single` 的既有合法请求仍可省略 `shards` 或传 `[]`。只有 `sharded` 模板包含 `shards`，每项由 CLI 预填 `shard_index`，按 `0…N−1` 排列，Agent 只填写 `summary`。摘要字符串数组 JSON 序列化后的 Unicode 码点数合计上限为 `analysis_plan.max_shard_summary_chars`。逐封分析沿邮件页给出的 `mail_index` 和顺序填写。模板最多包含 8 个分片槽位，纳入末页的整份 UTF-8 字节测量。放不下就按现有分页或 `OUTPUT_BUDGET_TOO_SMALL` 在同一位置续读。

### 2.2 提交失败

保留 `INVALID_ARGUMENT`、`validation_issues[].path` 与 `reason`，新增 `rule` 区分 `UNEXPECTED_SHARD_SUMMARIES`、`SHARD_SUMMARY_COUNT_MISMATCH` 和 `SHARD_SUMMARY_ORDER_MISMATCH`。分片数量问题返回 `expected_count` 与 `actual_count`。编号不符时返回 `expected_shard_indices` 和 `actual_shard_indices`，列表上限沿用 8 片。合计超限返回 `SHARD_SUMMARY_BUDGET_EXCEEDED`、`limit` 和 `actual_chars`。逐封覆盖错误返回期望与实际条数、首个不匹配的零起始 `message_offset` 及 `expected_mail_index`、`actual_mail_index`，缺失的一侧用 `null`。行动来源问题指向公开请求的 `mail_index`。

`single` 多填时，给出可读说明「这批邮件不用分组。删除多填的 1 条分组摘要，沿用原批次重新提交。日报尚未生成或发送。」同一回执的机器字段如下。

```json
{
  "failure_stage": "validate",
  "business_write_started": false,
  "retryable_repair": true,
  "validation_issues": [
    {
      "path": "/analysis/shards",
      "reason": "ORDERED_SHARDS_REQUIRED",
      "rule": "UNEXPECTED_SHARD_SUMMARIES",
      "expected_count": 0,
      "actual_count": 1
    }
  ],
  "repair": {
    "op": "remove",
    "path": "/analysis/shards"
  },
  "next_action": {
    "action": "submit",
    "args": {
      "run_id": "daily-wf-2026-11-30-00000000-0000-4000-8000-000000000001"
    }
  }
}
```

CLI 给出修正动作，由 Agent 应用到保留的原请求。若多填的摘要里有尚未放进总摘要或逐封分析的重要结论，Agent 先核实原证据再把结论放进正确字段。缺失分片、编号重复、旧证据失效等情况按各自回执处理，CLI 不补造分析。Skill 不从 `required_shards` 反推提交字段。旧 CLI 回执没有新模板时，Skill 按 `state` 与已有邮件页组装，并按旧回执判断能否继续。

通过请求 Schema 后，才可能签发绑定同一 run 的自动修正回执。Schema 拒绝的分析输入返回最多 12 个 `validation_issues`，路径限于 `/analysis` 子树，最长 256 字符。保留 Ajv 规则与数值 `limit`，未知属性回执指向父对象。此时使用 `failure_stage=input`，无 run 续步或自动修正动作，也不计入窗口的修正次数。坏 JSON、重复键和非法参数仍在访问数据前拒绝。

### 2.3 何时继续

| 现象 | CLI 行为 | Skill 行为 |
| --- | --- | --- |
| 请求通过 Schema，且能证明本 run 的输入校验失败发生在业务写入前 | 首次可修正失败返回 `retryable_repair=true` 与 `next_action=submit`。第二次及之后返回 `retryable_repair=false`，本次无提交续步。记录运行错误，原窗口保持 `needs_analysis`。 | 每个 run 最多自动修正一次，跨调度沿用该额度。保留原请求，只改指出的字段或补齐必要内容。仍失败时记录原 run 和原因，留给后续补报。 |
| 缺少必读材料或缓存原件发生变化 | 待办或知识引用未读时指出字段。分片正文缺失或附件变化时给出同一 run 的补读动作。 | 沿原 run 补材料并重新验证同一请求。提取失败时按 Skill 撤销失效证据并说明缺口。必要的分页和补读不计作自动修正。 |
| 写入已开始、封存中断或结果无法确认 | 使用已有封存恢复或 `status`。只有明确处在校验阶段且未开始写入时，回执才给 `business_write_started=false` 的修正承诺。 | 先读原 run 的状态。交付接受或结果未知时沿原身份对账。 |

本地报告以 `verification.scope=report` 且 `ok=true` 为完成条件。显式取报告及报告分页成功返回 `ready`，`data.state` 继续表达原 run 的状态。投递终验失败后的 `status` 和 `begin` 可给出已验证的报告及适用续批。当日配置交付仍须单独执行，提交当前授权组件和授权摘要。跨上海日沿原日期补本地报告。已确认投递的 `reconcile` 可用原回执收敛本地投递记录。

重交最近一次确定性输入错误会重放原回执，沿用原计数。若先提交确定性错误 A、再提交不同的确定性错误 B、随后重交 A，则重新校验，自动修正额度仍已用完。`status` 和待补报清单展示最近一条已脱敏的 `last_validation_issue` 和原 run 的 `begin`。这条诊断也记录未读证据。补读后重新校验同一提交。后续正确输入始终按完整校验决定是否接受。

跨日的 `next_batch_action` 只指向已预留且可验证的续批。旧日期的 `begin(after_run_id)` 对尚未预留的续批返回 `DAILY_RUN_EXPIRED`，`reason_code=HISTORICAL_BATCH_UNRESERVED`，由当天入口领取仍未入窗的邮件。有效预留保留原身份、截止游标和游标所有权，包括链接已落盘而子批尚未创建、中断在子批提交之前的情况。若先收到当天 `begin`，返回 `DAILY_RESERVED_BATCH_PENDING` 和原预留的续步。每个子批创建前先核验前批报告，所以正常同日链路只有一个缺报告的尾批。指定补一个旧 run 时，以该 run 的本地报告通过为结束条件。

## 3. 已被锁住的窗口

为 v1.22.1 的 `ANALYSIS_INPUT_REJECTED` 增加限定恢复。第一批只接收已经查明的 `/analysis/shards + ORDERED_SHARDS_REQUIRED` 和 `/analysis/messages + ORDERED_COVERAGE_REQUIRED`。两类错误均出现在当前 run 组装阶段。

1. `status` 和待补报清单显示原错误，以及可尝试恢复的 `recovery.next_action`。普通 `next_action` 保持为空。Skill 报告该历史阻塞项，只有用户要求补指定的旧 run 时才执行该恢复动作。新版本产生的 `needs_analysis` 项继续沿原有待补报流程。
2. 恢复沿用 `begin` 显式指定原 `run_id`。在现有 `withDailyWorkflowGate` 内核对账户、上海日期、已提交窗口和指纹。只接受原末次拒绝明确为 `failure_stage=validate`、`business_write_started=false` 的记录。复用 `verifiedBundle` 的待分析证据校验。 [日报锁](../../src/services/daily-workflow-state.js) · [恢复及证据校验](../../src/services/daily-workflow.js)
3. 切换前确认完整的无业务写入条件。流水线记录为本日报的 `ready`，日槽无 `pending`、`request_hash`、封存和报告摘要、投递状态。运行目录无分析封存文件、报告、交付产物，`workspace_operations` 无任何指向该 run 的日报投递计划或组件明细。任一来源存在写入痕迹、身份不符或无法核验时，返回具体阻塞原因，保留现场。 [投递账本表定义](../../src/db/schema-v2.sql)
4. 确认后原子恢复为 `needs_analysis`。保留原拒绝原因和尝试次数供排查，清理活跃的拒绝重放记录以使用新回执。沿用原窗口及已登记的证据。重复恢复读回当前进度。新的已提交游标继续用于新的邮件窗口。

这个入口用于保护并补齐已领取的旧窗口，适用范围由上述证据条件决定。11 月 30 日的生产窗口只在实现发布后按原 run 另行办理。本方案的演练使用合成数据。

## 4. 实施顺序

### 第一批　模板、错误与新窗口恢复

修改 `src/services/daily-analysis-shards.js`、`src/services/daily-workflow.js`、`scripts/pipeline/daily-workflow.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`skill/references/daily.md` 与 `test/daily-workflow.test.js`。生成 `skill/references/command-reference.md` 与 `src/db/migrations/supported-upgrade-sources.json`。

- [x] 在已有隔离 fixture 增加 25 封短正文的 `single` 用例。照 11 月 30 日的方式先传一条编号 0、再传一条编号 1，均应返回期望 0、实际 1 和移除动作，第二次不给自动续步。经 `status` 与显式 `begin` 找回原窗口，删去该字段，验证原 `run_id` 和游标通过本地报告验收。先确认现有版本在该用例无法完成。
- [x] 从同一函数 `requiredDailyShardSummaryCount(plan)` 计算回执、模板和校验条数。把模板放进末页的既有测量。补齐分片和逐封覆盖错误详情，拒绝全量语义校验不通过的请求。
- [x] 将已确认的输入校验拒绝留在 `needs_analysis`。CLI 保存最后一次拒绝用于重放和诊断，保留一次自动修正上限，耗尽后可从状态查到原窗口。整理 Schema 拒绝字段。写入或阶段未知的异常指向原 run 的状态查询。
- [x] 同步 Schema 字段说明、命令帮助、生成参考和 Skill。覆盖没有新字段的旧回执、末页预算、缺片、错序、Schema 拒绝、最近与非最近失败重放、封存后改写分析的冲突。验证标准见 §5。

### 第二批　旧窗口恢复与交付边界

修改 `src/services/daily-workflow.js`、`src/services/daily-workflow-effects.js`、`src/services/daily-report-store.js`、`test/daily-workflow.test.js`、`test/daily-workflow-recovery.test.js` 与 `docs/specs/mail-value-finops.md`。复用 `src/services/daily-workflow-state.js` 的日槽读取与锁。将本计划登记在 `docs/plans/INDEX.md`。

- [x] 构造 v1.22.1 形状的旧日槽测试夹具。覆盖旧窗口仍可查找、同日同 run 重复恢复、次日游标未移动及已移动时的原窗口补报。加入账户、快照、封存文件及投递账本不满足时的拒绝用例。
- [x] 在 `pendingReports` 和指定 run 的 `status` 投影恢复候选。已有日期分页继续按严格早于该日期的口径读取。复用指定 run 的 `begin`，在锁内验证后原子转换状态。状态查询保持只读。收紧跨日续批提示和入口，覆盖已经预留及尚未预留的两条路径。
- [x] 用模拟供应商验证首次授权校验、相同请求重放、回执丢失只对账。确认补的是原日期和范围，未重置后续日报的游标。实现后把稳定契约同步到 `docs/specs/mail-value-finops.md`。

### 第三批　PR 审查后修复

在前两批文件范围上修改 `src/contracts/validate.js`、`src/services/daily-analysis-submission.js`、`src/services/daily-evidence-read.js`、`src/services/daily-evidence-session.js`、`src/services/daily-workflow-delivery.js`、`src/services/pipeline-cursor.js`、`scripts/pipeline/run-all.js` 和 `skill/references/daily-legacy.md`，并扩展 `test/daily-evidence-session.test.js`。复验同一分析补读后的校验、摘要合计预算、最新字段诊断、两种附件读取方式的更新续步、投递状态与报告回执，以及新旧日报入口的历史预留和投递终验失败时的续批。覆盖首次对账缺行、索引写入失败后重查、终验与索引同时失败后的本地同步、Markdown 对账及回填、反向补建同日报告和报告预算不足。

## 5. 验收和发布

| 场景 | 通过条件 |
| --- | --- |
| 25 封普通邮件 | 末页给出不含 `shards` 的模板。照填一次成功。重演两次错填后，按回执用原 run 修正，报告仅有原 25 封。 |
| 真正分片、逐封漏项及末页预算不足 | 模板编号与计划一致。少片、错序或漏邮件时准确指出位置及期望值。越界请求在进入工作流前报字段与限制。字节预算过紧时，沿原位置续读且不漏邮件或模板。 |
| 跨日与多页待补报 | 新日从已有游标领取新邮件。旧批次在列表可发现，补报沿原日期和已提交区间。跨日续批沿用已预留身份，未预留时不新建旧日窗口。列表翻页覆盖全部合成待补窗口。旧阻塞项的恢复须明确指定。 |
| 不安全的恢复和未知投递 | 缺少快照、账户冲突、已有封存或账本时仍阻塞。合成同日已授权场景下，重复提交或交付请求最多触发一次供应商发送。超时只对账。跨日补报新增投递调用数为 0。 |
| 候选制品的宿主行为 | Codex、Claude Code、OpenCode、WorkBuddy 用同一句任务和同版发行 Skill，普通批次 4/4 完成，正常路径不增加独立查询。至少一次用合成样本验证 Agent 按结构化提示修正，记录结果、调用次数和最大回执字节数。 |

实施阶段复用各测试文件已隔离的 `HOME`、`ZYMAIL_HOME` 与 `XDG_DATA_HOME`。定向运行 `node --test test/daily-workflow.test.js test/daily-workflow-recovery.test.js`，然后执行项目集成门禁 `npm run ci`。按修改范围生成命令参考并加 `--check` 回读，执行 `npm run validate:skill`。涉及 `src/` 的实现重算升级策略，并运行 `npm run verify:upgrade-window` 与 `node scripts/validate-schema-boundary.js`。若新增可达模块，校验发布闭包。完整制品及宿主验收完成后，再按正式发布流程交付。

CLI 与 Skill 同版切换。回退使用受支持的版本切换流程。旧版本读到的已有日槽由原流程处理。保留已提交的游标、原证据和投递账本，不用重跑作为回退手段。对照旧版、合成回执和真实运行结果分别记录验收结论。

### 实施验收记录

2026-12-01，首版 PR 提交 `3db46324` 的 `npm run ci` 通过 15/15 个本地检查任务，包含命令参考、Skill、升级窗口、Schema 边界和发布闭包检查。旧窗口与投递演练使用隔离数据库及模拟飞书，跨日补报的新增投递调用为 0。

候选 npm 包在独立目录离线安装。25 封合成邮件的正常流程用了 3 次 CLI 调用，按回执修正用了 4 次，最大回执 15,946 字节。Codex、Claude Code、OpenCode、WorkBuddy 的 Skill 安装副本均与该包哈希一致。

OpenCode 原生加载候选 Skill，用同一句任务完成 4 封合成邮件和中文报告。调用为 `begin → schema → submit`，含一次独立 Schema 查询，最大回执 12,966 字节。这次结果验证宿主能完成报告，正常路径无需独立查询的条件仍待复验。故障演练共 6 次调用，最大回执 3,557 字节。首次提交多填一条摘要，随后按真实拒绝回执移除该字段，以同一 run 封存报告。

Codex 和 Claude Code 的隔离会话需要登录，WorkBuddy 的隔离命令行入口缺组件。四宿主原生验收目前完成 1/4。正式发布和 11 月 30 日生产窗口补报待办。
