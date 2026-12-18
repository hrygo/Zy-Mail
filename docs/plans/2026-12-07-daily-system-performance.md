# Zy-Mail 邮件日报系统性提速实施方案

2026-12-07 · 已实施（真实宿主配对评测待补）

**目标**　缩短从用户触发日报到收到已核验结果的时间，并让分页、重试、交付和呈现结果由程序控制。正常非空批次由模型完成一次结构化判断，确有证据不足时再补读。每封邮件仍有分析记录，待办、知识及投递继续遵循既有准入规则。

**架构**　在 `daily-workflow` 中新增可选的协调入口，复用原 run、证据会话、封存和投递账本。宿主触发任务并调用已配置的模型，协调入口准备材料、处理续步并返回可直接展示的日报。旧入口和已封存产物保留兼容。

**技术栈**　Node.js、现有 JSON Schema 和 SQLite，复用日报视图模型及真实宿主评测框架。

**依据**　[跨宿主日报实施方案](2026-11-25-portable-daily-workflow.md)、[提交防错与补报](2026-11-30-daily-submission-reliability.md)、[日报模板及多通道呈现](../specs/design/2026-12-01-daily-report-template-and-wiring-design.md)、[证据与软件契约](../specs/mail-value-finops.md)。

## 1. 基线与投入顺序

12 月 7 日生产 v1.24.3 共处理 25 封（P0/P1/P2 为 4/6/15），报告和本地交付均核验通过。以下时长用原批次的 `pipeline timeline` 和同一 Codex 会话首轮的时间戳对齐。仅保留统计数据。

| 区间 | 墙钟时间 | 能支持的判断 |
| --- | ---: | --- |
| 宿主开始至日报流水线启动 | 84.7 秒 | 固定入口、Skill 加载和开跑前决策有缩减空间 |
| 快照及分析准备事件间隔 | 30 毫秒 | 当前样本的快照阶段影响很小 |
| 分析开始至封存 | 642.7 秒 | 含证据交接、宿主往返、模型处理及提交 |
| 其中，最后一批证据返回至发出提交请求 | 350.3 秒 | 此区间没有工具调用，优先检验语义输入、输出和推理预算 |
| 封存至部署结束 | 32.5 秒 | 含宿主续步等待。部署事件间隔 5 毫秒，完整 `finish` 工具调用约 1.6 秒 |
| 部署结束至会话完成 | 159.1 秒 | 含回读、工具间等待及模型整理输出 |
| 宿主开始至会话完成 | 919.1 秒 | 整轮可见工具发出至返回累计 16.2 秒 |

12 月 2 日的 17 封日报，分析开始至封存用时 672.2 秒。两条样本支持优先改模型工作量和宿主交接，无法用于估算生产 P95，也无法精确区分模型计算和宿主排队。早期[运行规约](../specs/daily-execution-performance-optimization.md)已加入流水线分段计时。本方案补宿主端分段，用评测验证改进。此前的回执与同批恢复机制继续复用。

按以下顺序投产：① 计时与基线，② 程序续步和确定性会话呈现，③ 紧凑语义输入输出与有界补读，④ 仅在数据支持时投入附件缓存和推理档位优化。增加单页容量只能减少部分往返，也会把更多无关内容放进模型上下文。降低推理档位或并行拆分可作为独立实验，尊重原始批次的完整覆盖和跨信关联。把模型接入移到 Zy-Mail 常驻服务会增加模型凭据和宿主配置的管理面，本轮由现有宿主调用模型。

## 2. 正常路径和约束

```mermaid
sequenceDiagram
    participant H as 宿主
    participant C as Zy-Mail 日报协调入口
    participant M as 宿主已配置模型
    H->>C: start（宿主授权意图）
    C-->>H: analyze（run_id、分析包、提交模板）
    H->>M: 分析材料
    opt 结论依赖尚未读取的材料
        M-->>H: 证据请求
        H->>C: step（证据请求）
        C-->>H: analyze（证据增量）
        H->>M: 补充材料
    end
    M-->>H: 结构化判断
    H->>C: step（判断与原运行身份）
    C-->>H: 已核验报告和可直接展示的正文
```

- 日报只消费已提交的本地入站窗口，保持上海日期、账户、邮件身份、顺序、P0/P1/P2 计数和原游标边界。空窗立即返回，已领取的旧批次按原规则补本地报告。超过单窗上限时由程序沿既有 `next_batch_action` 继续，重新校验每批交付权限。
- 宿主把触发意图与结构化分析分开提供。模型输出不含命令、路径、目标、授权散列或交付模式。协调器从既有配置和用户已批准的组件与目标建立执行意图，调用已有授权校验。首次未批准、目标变化、权限失效或跨日时可先交付本地报告，配置交付由原规则决定。仅当宿主携带用户已批准的组件与目标且它们和当前设置一致时，协调器才从该 run 的回执取完整组件和散列并继续。散列绑定该批次，不能代替用户授权。运行期间不会从邮件正文扩大权限。
- 提交继续经过逐封覆盖、同源已读区间和业务规则校验。待办只有在有证据支持本人责任和交付成果时才创建，期限冲突继续显示来源。知识仍受信任策略、来源快照、完整去重和配额约束。部分外部效果未知时沿原账本对账。
- 复用现有 `presentation_version` 和视图模型，保持 WebUI、Markdown 和飞书的展示契约。固定规则处理标题、计数、排序、风险提级、待办分组和交付文案。模型只写需要判断的事实与结论。报告正文由宿主直接展示，交付异常和未核实项由回执生成；能透传的宿主不额外发起一次报告写作。只能经正常助手消息展示的宿主使用一条简短终态消息，并单独计入端到端测量。

## 3. 协调入口与语义契约

### 3.1 调用与恢复

保留 `zy-mail daily-workflow --input - --agent-json`，在其 request Schema 中新增 `coordinate` 分支。宿主调用 `start`、`resume` 或 `step`。新旧入口共享同一批次，命令或版本回退时可通过旧入口继续原 run。内层直接复用现有服务方法，每次执行固定且有上限的工作；在校验锁外等待宿主模型。协调入口先由 Codex 实测，其他宿主可继续使用现有 Skill，逐一完成原生验证后再切换。

| 操作 | 关键输入 | 结果与边界 |
| --- | --- | --- |
| `start` | 宿主运行关联 ID、用户授权意图、字节预算 | 复用当日原窗口或领取新窗口。合并现有分页后，只向宿主交付有界材料、模板和能力状态 |
| `resume` | 原 `run_id` 或首次超时前的关联 ID | 从原日槽、已读区间与账本恢复。已封存直接读取结果或按已授权范围推进，结果未知先查原操作 |
| `step` | 原 `run_id`、`packet_id`，加一个 `evidence_request`、`decision` 或 `knowledge_decisions` | 批读证据、封存分析或处理合格知识候选。状态见下文 |

协调回执使用 `command-result-v1`。在 `data` 带上已确定的 `run_id`、`report_date`、`cursor`、`counts` 和下一步。 `analyze` 提供当前分析包，`knowledge_review` 提供候选及查重结论，`continue` 代表程序仍有可执行的机械续步，`reconcile` 仅用于回读原效果。 `finished`、`empty`、`blocked` 回传对应终态，其中已生成的报告带 `report_hash`、可直接展示的 `presentation.markdown` 及原有 `verification` 和 `effects`。同一 `resume` 返回同一套报告身份。当前批次完成且仍有已预留续批时，先处理 `continue`，最终按原顺序呈现各批结果。

宿主在首次 `start` 前生成关联 ID。协调器用现有日报锁核对账户、上海日期和原窗口，并在公布材料包前记录关联。首次返回丢失时按关联 ID 定位原窗口，不以第二次日期判断领新窗。已知任务终态或存在原投递但状态不明时，分别回传终态和原对账动作。并发提交在同一把锁内判断分析封存，只接受第一个合法结果。之后同内容读回，异内容报冲突。锁不跨模型轮次持有。

`packet_id` 绑定 run、分析契约、可提交的槽位和证据版本。日槽只持有用来验证当前包和续步的摘要、版本与预算计数，原报告、用户授权及业务效果仍由现有账本管理。包过期或证据变化时返回新包和受影响字段。重复请求沿同一封存分析或原提供方身份读回。已确认写入前且可完全确定的修正由程序做一次并留痕，例如去除普通批次的多余空分片。缺失风险判断、归属冲突、旧证据指向新内容等情形返回结构化缺口，沿用原 run。程序不能补造业务结论。

本地交付的常规路径可在一次提交续步内完成。存在合格知识候选时，协调器使用现有查重与版本证据生成候选页，需要语义判断才交宿主。完全相同或证据不足按既有规则跳过。投递状态未知时限制为现有对账续步。进程中断后沿原身份恢复，达到每轮机械工作上限时返回续步。材料包超出预算时保留既有有序分页与分片机制，普通批次才以一次分析为目标。

### 3.2 分析包、证据补读和输出

- `daily-semantic-packet-v1` 为协调入口的分析包。系统附上分级、有序槽位、正文预览、已有待办的身份与版本，以及可读附件的状态和证据引用。点击或粘贴的外部链接留作邮件内容。交付配置、完整回执、历史日志和无关收抄送信息留在程序侧；判断责任所需的收件关系由结构字段表示。
- `daily-semantic-decision-v1` 只有模型判断字段。每槽必填简要事实、影响与行动状态，可带风险、证据缺口和知识判断。低风险重复通知可引用同一关联主题，仍保留该封邮件的独立事实和来源。行动、知识、跨信关联单独表达；总览只提供需要语义归纳的内容。报告身份、顺序、统计及默认字段由 CLI 从已验证包填充。程序把简化提交装配为现有 `agent-analysis-v2`，继续使用原封存、校验及产物构建。
- 模型用 `evidence_request` 按槽位、来源和区间一次列出需要补读的项目，并标明影响风险、责任、期限、知识来源或既有待办判断的理由。首期限制每轮最多 12 项，每批最多两轮新增可选证据请求，每个响应默认 32 KiB、上限 64 KiB，沿现有诊断返回同一来源的续步。必读分片、附件变更后重新核验与已有续页继续走原预算及恢复契约。预算用尽仍不足时保留证据缺口，缺必读证据的语义提交按原门禁拒绝。
- 证据包显式区分 `report_readable` 与 `knowledge_eligible`，未知资格也明确标记。前者由来源和区间决定，后者还受来源快照和信任政策限制，最终仍由知识校验裁决。仅本地解析、尚未形成可捕获快照的附件可支撑日报阅读，提前标为知识来源不可用。首期沿用原件校验，不为提高命中率自动保存来源快照。
- 如果基线表明重复解析有实质收益，才增加可清理的本地提取缓存。绑定账户、邮件及附件身份、原件 SHA-256、解析器版本和解析参数，输出仍由已读区间签发。发现原件变化时拒绝旧页，返回原附件从头重读的续步。缓存缺失时重新解析，校验前后的原件身份保持一致。日志只记命中、大小、时长和错误码。

## 4. 实施任务与验收

### T1　建立端到端基线和指标

**落点**　`src/services/pipeline-telemetry.js`、`scripts/agent-eval/daily-workflow-benchmark.js` 与真实宿主评测目录。复用现有流水线事件及宿主配对和用量核对逻辑，新增日报场景。产品事件记录 `run_id`、阶段、持续时间、结果码、计数和字节数。宿主记录调度、首包、模型请求/首 token/末 token、终态回执和会话完成。通过宿主关联 ID 与 `run_id` 联结。无法观测的阶段保留空值，精确标注时间来源。

- [ ] 在固定合成样本回放现有 CLI 和真实 Codex 入口，记录启动到快照、证据 I/O、模型轮数及 token、提交和交付、最终显示各段。把无模型的 CLI 基准用于机械耗时与协议覆盖门禁。
- [ ] 验证普通、失败、空窗与中断样本均可对齐事件。测试重复事件、缺失模型时间和计时倒挂，禁止把未知阶段记为零。仅归档脱敏数据和合成样本版本。

### T2　实现确定性续步和会话呈现

**落点**　`scripts/pipeline/daily-workflow.js`、`src/services/daily-workflow.js`、新增 `src/services/daily-workflow-coordinator.js`，复用 `src/services/daily-workflow-report.js` 和 `src/artifacts/daily-view-model.js`。先接受已有结构化分析，单独量化移除机械往返的效果。采用现有 command catalog 和 Schema 管理入口。

- [ ] 在现有 `test/daily-workflow*.test.js` 基础上增加协调器集成场景，断言空窗无模型请求、无任务候选不调用任务读取、分页不丢条目、完整终态不再次读取分页、不重复交付。验证确定性会话输出与 WebUI 在关键风险、期限和计数上对齐。
- [ ] 实现 `start/resume/step` 和终态渲染。把本地验收与配置交付状态各自从原回执取值，空窗和受阻批次各有可展示终态。减少 Skill 中的机械步骤，同时保留旧入口描述。
- [ ] 故障注入验证封存前后进程中断、重复调度、权限目标在分析后变化、跨上海日续批、供应商接受后进程退出。核对原游标、封存哈希、供应商调用次数和账本，确保未知效果只对账。

### T3　缩减语义提交并加入批量补读

**落点**　新增 `contracts/daily-semantic-packet-v1.schema.json` 与 `contracts/daily-semantic-decision-v1.schema.json`，实现源码放在新增的 `src/services/daily-workflow-semantic.js`。经 `daily-workflow-coordinator.js` 调用，复用 `daily-evidence-read.js`。发行 Skill 只表达语义取舍、授权及回执边界。

- [ ] 测试 25 封混合邮件及 40 封长正文窗口。覆盖低优高风险、正文末尾期限、跨信期限冲突、仅抄送、已有待办和知识重复。加入缺槽、重复槽、错 run/错版本证据、引用未读页、模板字段修正和无权限目标场景。
- [ ] 生成有界包和模板，批量补读后只交付增量证据。将模型结果装配到既有分析契约，再走原证据校验和封存。测试越界请求、未读材料明确暴露的证据缺口，以及退回旧入口沿同一批次继续。
- [ ] 用固定模型和推理档位配对比较 T2、T3 与旧版，分开测量协调器和紧凑语义协议的收益。

### T4　按量测决定附件缓存和推理档位

- [ ] 仅当附件重复解析占附件型场景 P95 墙钟至少 10% 时，实现按来源版本缓存。使用 `test/daily-local-attachment-evidence.test.js` 与同类隔离用例，验证多页同版复用、原件换版拒绝旧页、缓存失败回退解析，以及无权限附件不可通过缓存读出。
- [ ] 仅当 T3 后模型阶段仍主导端到端耗时，使用同一版本的分析包和同批样本独立比较推理档位。先采用同时满足正确性与尾延迟门槛的档位，高复杂度场景未经评测继续沿用原设置。

涉及契约的实现阶段运行 `node scripts/generate-command-reference.js` 及 `--check`、`npm run validate:skill`。修改 `src/` 后按项目约定重算升级策略并执行升级和发布闭包校验。正常入口联验使用现有测试隔离，不读取或重跑生产邮件。

## 5. 性能门槛、质量门槛与切换

真实宿主以相同可用模型、推理档位、合成内容、授权和工具条件做前后配对。样本含空窗、25 封混合窗口、40 封长正文窗口、附件与跨邮件判断、同 run 恢复及未知交付故障。附件型和普通型分别报告。每个计时场景先做 3 对筛选，正式验收使用至少 20 对并固定顺序交替、冷暖条件与版本。记录端到端 P50/P95、提交前模型时间、模型轮数、输入与输出 token、解析次数和首次通过率。成本只用同一冻结价卡和完整用量记录推导。对成功样本统计耗时，对全部样本报告失败率及恢复时间。候选失败率高于基线时不放量。已有实现参见 [真实宿主评测说明](../../scripts/agent-eval/README.md)。

| 验收项 | 拟定放量门槛 |
| --- | --- |
| 25 封混合窗口性能 | T3 相对同条件旧入口，端到端 P50 降低至少 30%，P95 降低至少 20%。输出 token 中位数降低至少 25%。未实测前数值只作验收目标 |
| 其他窗口 | 空窗零模型调用，40 封及附件型场景端到端 P95 不高于其配对基线。必读证据和长正文续页可完整续做 |
| 语义正确性 | 标注的高风险、关键期限及其冲突处理全部命中。逐封覆盖 100%，零错归属待办、无证据知识写入、错误的外部送达确认。其他标注事实的召回率和首次合法提交率不低于基线 |
| 恢复和授权 | 故障矩阵全部通过。原 run/游标/封存身份一致，目标变化阻止原授权继续投递，未知效果只对账，重复投递次数为零 |

先以候选版本在 Codex 隔离环境走同一句日报任务。其他已支持宿主各做一轮正常入口实测和一次关键中断恢复。通过后再向现有调度提供显式启用方式，先在已授权的试点中观察至少三个工作日，记录和对照阶段趋势。三个生产样本用于观察异常，正式 P95 来自配对验收。发现误建待办、证据归属失配、重复投递或报告与回执不一致时停止放量。关闭协调入口后，在同一产品版本用旧入口恢复原 run。跨版本降级须先验证运行时与存储兼容，默认使用功能开关回退。账本、用户授权、游标和已经接受的投递沿原身份保留。

本方案交付的是实施顺序和验收标准。代码改动、隔离模型评测、生产试点和切换在后续实施时分别记录实际结果。

## 6. 实施记录与当前状态

本节记录本 PR 已落地的代码、契约与验证结果，以及仍未实测的部分。上面的核对清单与门槛保持原样；未实测项不勾选。

| 交付 | 落点 | 验证 |
| --- | --- | --- |
| 协调入口 `start`/`resume`/`read`/`step` | `src/services/daily-workflow-coordinator.js`、`scripts/pipeline/daily-workflow.js`、`src/cli/command-schemas.js` | `test/daily-workflow-coordinator.test.js` **34/34**；覆盖空窗、完整决策、缓存分页、证据补读、必读分片、终端预算、积压续批、受阻恢复、展示损坏与关联别名有界恢复 |
| 程序化预处理与上下文 Map-Reduce 规划 | `preprocessPacket()`（`src/services/daily-workflow-semantic.js`）、`contracts/daily-semantic-packet-v1.schema.json` | 重点/常规分流（含 `existing_tasks` 提级）、按服务端 `thread_id` 聚合线程、无 `thread_id` 主题仅保留为独立 `subject_cluster` 提示、多格式日期归一化与冲突候选、按线程聚合的 `single_pass`/`map_reduce` 分批 |
| 分析包与精简判断契约 | `contracts/daily-semantic-packet-v1.schema.json`、`contracts/daily-semantic-decision-v1.schema.json` | `validate-skill`、`validate-schema-boundary`；常规邮件允许省略 `knowledge_assessment`；`shards` 缺漏/乱序提前 fail-fast（`ORDERED_SHARDS_REQUIRED`） |
| 紧凑语义装配、缓存与预算保护 | `src/services/daily-workflow-semantic.js`、`src/services/daily-workflow-coordinator.js` | 幂等冲突拒绝、防幽灵已读回执、多页 packet 缓存、首包紧预算优雅降级、超长分片中段续读、真实附件 DTO 与 `local_parse` 自动推断；终端优先完整 `presentation.markdown`，超限降级为有界报告与可恢复 `report_next_action` |
| 确定性会话呈现与多批续跑 | `readDailyPresentation()`（`src/services/daily-workflow.js`）、`terminalContinuation()`（`src/services/daily-workflow-coordinator.js`） | 本地与配置交付 `finished` 均带 `presentation.markdown`；`configured_delivery` 遇 `DAILY_KNOWLEDGE_DECISIONS_REQUIRED` 幂等回退 `knowledge_review`；`finish`、`resume`、已封存 `read` 与受阻态均保留同 run `reconcile`/`finish` 或积压 `after_run_id` 续步 |
| 阶段计时与运行目录验证 | `src/services/pipeline-telemetry.js`、`src/services/daily-workflow.js`、`src/services/daily-workflow-delivery.js`、`scripts/pipeline/pipeline-control.js`、`src/services/daily-verification.js` | `briefing_ready` 至 `deploy_completed` 写入 `input_count`/`attachment_count`；`pipeline verify` 对 `daily-wf-*` 自动解析 run 目录，旧 run 保留默认路径；`test/daily-verification.test.js` 2/2、`test/pipeline-telemetry.test.js` 9/9 |
| 命令目录、Skill 与升级策略 | `src/cli/command-catalog.js`、`skill/references/command-reference.md`、`skill/references/daily.md`、`src/db/migrations/supported-upgrade-sources.json` | 新日报默认走协调入口，旧 run 保留兼容入口；`generate-command-reference --check`、`verify-upgrade-window`、`validate-release-closure` 全通过 |

实现边界：

- **程序化优先 + 上下文分批 / Map-Reduce**：首包 `preprocessed` 由程序确定性产出 `triage`（重点/常规/已回复/含附件，关联 `existing_tasks` 的邮件自动提级至 `focus_mail_indexes`）、`groups`（服务端 `thread_id` 决定线程身份；无 `thread_id` 的同主题邮件仅形成各自独立的 `subject_cluster` 提示，不并入服务器线程）、`deadline_signals`（归一化 `YYYY年M月D日`/`/`/`.` 消除伪冲突并保留非 ISO 期限）及 `work_plan`（小窗 `single_pass`，大窗或分片窗口给出按线程聚合的 `map_reduce` 分批与 `reduce_inputs`）。
- **输出减负与兼容**：`daily-semantic-decision-v1` 允许无知识候选的常规槽位省略 `knowledge_assessment`，由 `normalizeDecision` 确定性回填 `not_reusable`；缺失或乱序 `shards` 在触发必读分片前 fail-fast（`ORDERED_SHARDS_REQUIRED`）；新日报默认走协调入口，旧入口请求形状保持兼容，同一 run 不中途切换入口。
- **状态安全与防陈旧**：`step` 强制要求 `run_id` 与 `packet_id`（缺 `packet_id` 时返回结构化 `validation_issues` 与 `resume` 续步）；`analysis_ready` 重放严格校验 `contentDigest(analysis)` 与 `slot.request_hash`，异内容报 `IDEMPOTENCY_CONFLICT`；`packetDigest` 纳入 `attachment.availability`，附件缓存状态跃迁即时令旧 `packet_id` 失效；`correlation_id` 在 `begin` 后第一时间落盘（含空窗与阻塞态），并在有界别名内淘汰最旧项、保留最近同步请求供后续 `resume` 定位同一 run。
- **分页与终态**：待办候选沿 `task_context.next_action` 收齐并去重，超过 5 条后自动翻页；附件页按 ID 去重，达到页上限或收到不支持的续步时 fail-closed；协调器所有终态响应遵守 `max_bytes`，优先完整 `presentation.markdown`，正文超限时返回 `presentation_omitted=true` 与 `report_next_action`。
- **预算与缓存**：`evidenceStep` 与 `mandatoryReadBatch` 在调用底层 `read` 前按剩余字节与单条元数据开销计算 `itemBudget`，避免写盘「幽灵已读回执」；已读到 ≥1 条时遇 `OUTPUT_BUDGET_TOO_SMALL` 优雅截断（可选补读返回 `partial: true`，必读分片保留未读中段尾块 `next_offset..targetEnd` 继续续读）；`start` 构建的 packet 按 `packet_id` 与 `source_digest` 缓存在 run 目录，翻页与补读不再重跑全量 `collectHandoff`；`packetResponse` 采用二分查找分页，首包紧预算下按序降级内联 `existing_tasks` 与 `preprocessed` 确保至少容纳 1 封邮件。
- **附件与交付**：`attachmentEligibility` 与 `validateEvidenceRequest` 对齐真实 `unread` / `raw_only` + `read_mode` DTO，可解析 `raw_only` 附件自动启用 `local_parse: true` 并标记 `knowledge_eligible: "no"`；配置交付与本地报告终态均返回 `presentation.markdown` 与积压续批 `next_action`。
- 尚未完成：真实 Codex 与其他宿主的配对计时（T1）、供应商接受后进程退出与跨上海日续批的故障注入实测、生产试点与 T4 条件投入项。当前 Skill 默认入口已切换到协调入口，但真实宿主端到端时延降幅仍需配对实测后才能确认。
