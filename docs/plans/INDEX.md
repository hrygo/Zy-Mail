# Plans 索引

执行方案：记录某项改动「怎么做、按什么顺序做、怎么验收」。落点与命名规范见 [`../README.md`](../README.md)。

命名一律 `YYYY-MM-DD-<主题>.md`；同一主题的多份产物收敛到 `YYYY-MM-DD-<主题>/` 目录。

共 89 份单文件方案 + 4 个主题包，按月份分组。

## 主题包

| 目录 | 内容 |
|------|------|
| [2026-11-19-online-install-update/](2026-11-19-online-install-update/) | Zy-Mail 在线安装与更新实施方案，包含受管首装与旧版接入、签名制品发布、升级自检提醒、确认更新和试点验收。 |
| [2026-11-05-mail-value-finops/](2026-11-05-mail-value-finops/) | 待办准入、可复用知识捕获、一次有界背景与可选 Hindsight；C1–B5/H1–H3 源码完成，H4 关闭，见实施报告。 |
| [2026-11-04-dsh-mail-integration/](2026-11-04-dsh-mail-integration/) | dsh-mail 的 DSH 集成方案与一页架构图解：Host 薄适配、原生 stdio MCP、固定 MCP Skill、外部 WebUI；包含源码审查、行业依据、实施阶段与验收矩阵；**已实施 P0+P1**（`packages/dsh-mail`），实施记录与实测偏差见方案 §13，P2 未实施。 |
| [2026-10-03-knowledge-v2/](2026-10-03-knowledge-v2/) | 知识模块 V2 重构：编号方案（01–06）、契约、SQL、测试、验收矩阵与可复现证据；**已实施并合入主干**，32 项任务 T00–T31 全部 `passed`，验收表 32/32 verified。方案原文按实施前状态保留；实施结论见 [实施完成报告](../reports/2026-10-03-knowledge-v2/implementation-report.md)，机读产物见 [证据目录](../reports/evidence/2026-10-03-knowledge-v2/) |

## 2026-12

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-12-23-native-desktop-implementation-runbook.md](2026-12-23-native-desktop-implementation-runbook.md) | 小原 Mail 原生桌面能力 — 详细实施手册与依赖规划（团队执行版） | 面向一线实施团队的手把手级执行剧本：明确命名红线与 7 条防踩坑铁律，将 #98/#99/#100 拆解为 Wave 0–3 共 10 张原子任务卡（T01–T10）及并行依赖拓扑，逐卡列出改动文件、函数签名、必写单测、本地验证命令与 PR 自查清单。 |
| [2026-12-23-native-desktop-messaging-capabilities-plan.md](2026-12-23-native-desktop-messaging-capabilities-plan.md) | 小原 Mail 原生桌面能力与 AI 消息联动优化方案 | 结合 macOS/Windows 原生最佳实践、消息类应用规范与 AI 原生审批/DSH 联动，下沉后台事件与通知/徽标策略至 Rust 主进程（macOS `UNUserNotificationCenter` + `set_badge_count`、Windows AUMID Toast + `set_overlay_icon`），涵盖休眠风暴折叠、已读撤回、托盘 AI 健康态、多屏恢复及 P1–P3 详细实施与验收矩阵。 |
| [2026-12-19-mail-brand-architecture-convergence-plan.md](2026-12-19-mail-brand-architecture-convergence-plan.md) | 【品牌化 Mail】架构收敛与全面优化实施方案 | 退役独立常驻 WebUI 服务与 Forge 内置融合运行时，全权收回 `dsh-mail` 控制权；旧线冻结由新线一次性接管，按 Clean Architecture/DRY/SOLID 分四阶段实施全面优化，并与 Forge 保持轻量安装引导与原生互动。 |
| [2026-12-07-daily-system-performance.md](2026-12-07-daily-system-performance.md) | Zy-Mail 邮件日报系统性提速实施方案 | 宿主分段计时、程序接管日报续步、紧凑分析契约、附件证据及真实宿主配对验收。 |
| [2026-12-02-coremail-unified-installation.md](2026-12-02-coremail-unified-installation.md) | Coremail 单一安装与数据源落地方案 | 已有独立安装原地接入，Forge 首装复用标准安装，统一邮箱数据根、授权和升级，记录双 profile、撤回、故障恢复和原生平台验收。 |
| [2026-12-02-daily-schedule-onboarding.md](2026-12-02-daily-schedule-onboarding.md) | 晨间日报首次引导 | 首装交接、工作台设置、宿主回读及隔离验证。 |

## 2026-11

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-11-30-daily-submission-reliability.md](2026-11-30-daily-submission-reliability.md) | Zy-Mail 日报提交防错与补报实施方案 | CLI 提供本批分析模板和明确修正动作，写入前的输入错误保留待分析状态，按原批次恢复符合条件的旧阻塞日报。 |
| [2026-11-30-release-branch-integration.md](2026-11-30-release-branch-integration.md) | Zy-Mail 发布分支合并方案 | 恢复精确升级来源、校正正式发布说明区间，移植 MegaCube 启动器发布与候选验收改进。 |
| [2026-11-26-release-install-dsh-plugin-and-latest-channel.md](2026-11-26-release-install-dsh-plugin-and-latest-channel.md) | Zy-Mail 发布与安装流程完善实施方案 | 公网 MegaCube 与企业内网 Folib 同源增发 `dsh-coremail` 插件市场包、公网个人用户切至 `latest` 与 Windows/macOS/Linux 全平台分阶段实施、风险回退及验收矩阵。 |
| [2026-11-25-portable-daily-workflow.md](2026-11-25-portable-daily-workflow.md) | Zy-Mail 跨宿主邮件日报实施方案 | 统一 CLI 日报入口、证据分段和同 run 恢复，明确投递对账、四宿主单句接入、实施阶段及切换验收。 |
| [2026-11-23-daily-remediation-final.md](2026-11-23-daily-remediation-final.md) | Zy-Mail 日报整改最终方案 | 定稿：回执入证据会话、两阶段提交、守卫一次修正、32 KiB handoff 与紧凑投影；分 P0/P1/P2 三批实施，并给出守卫价值评估与宿主绑定取舍。 |
| [2026-11-23-daily-receipt-recovery-and-turn-reduction.md](2026-11-23-daily-receipt-recovery-and-turn-reduction.md) | Zy-Mail 日报回执会话与 Agent 往返削减实施方案 | 详细设计。用受保护的 run 级 evidence session 移除模型搬运签名回执，拆分只读校验与提交写入，增加守卫一次修正、幂等 evidence-open、32 KiB handoff 与配对评测；明确 PR #34 边界。 |
| [2026-11-23-daily-efficiency-and-v121-plan.md](2026-11-23-daily-efficiency-and-v121-plan.md) | Zy-Mail v1.21 日常效率改善与实证驱动的 Agent 提效实施方案 | 针对 Agent 往返轮次与日常 WebUI 体感，反对单纯压缩字符导致的盲猜循环；落地 `context bundle` 组合查询、可自愈错误契约、热冷参考对齐、loopback SSE 事件流、邮箱批处理快捷键、Today 临期视图与缺陷收口。 |
| [2026-11-21-upgrade-capability-assisted-migration.md](2026-11-21-upgrade-capability-assisted-migration.md) | 升级能力判定与 Agent 辅助迁移 | 版本号只判断有无更新；目标运行时按真实 SQLite 状态选择直接升级或保留旧版并生成只读快照交接，提供 `migration inspect/prepare/refresh/status/apply` 完成隔离演练与受控切换。 |
| [2026-11-21-test-verification-speedup.md](2026-11-21-test-verification-speedup.md) | Zy-Mail 测试与验证提速实施计划 | 保留 17 门禁与真实安装边界，优化 Node/Knowledge/probe/Agent fixture 调度、去除 T29 重复 trajectory，并共享只读 npm 内容缓存；以 419.58s 基线量化冷热缓存收益。 |
| [2026-11-21-github-free-ci-and-git-history.md](2026-11-21-github-free-ci-and-git-history.md) | GitHub Free 验收与本地 Git 归档实施计划 | 审计快照、平台候选验证、额度估算、深压缩备份及历史裁剪预演。 |
| [2026-11-20-coremail-body-image-cache.md](2026-11-20-coremail-body-image-cache.md) | Coremail 正文图片本地缓存修复实施方案 | 统一 WebUI 和回补的图片身份校验、附件复用规则和离线验收。 |
| [2026-11-19-dsh-mail-first-run.md](2026-11-19-dsh-mail-first-run.md) | DSH 邮件首次使用验收方案 | 验证空白宿主导入离线包、首配、浏览器登录、工作台及 Agent CLI。 |
| [2026-11-09-mcp-removal-cli-single-entry.md](2026-11-09-mcp-removal-cli-single-entry.md) | Zy-Mail MCP 退役与 CLI 单入口实施方案 | 整洁版 9 个 Task（T0 基线与 git tag 备份起）：修附件内容嗅探、统一 attachment text 并删 attachment read、补 delivery --reconcile 与 capabilities、todo/actions JSON 与 outcome、一次性删除 legacy_result 与副作用双表，再切 DSH profile、删除 3143 行 MCP 资产，最后用 7871 真实任务重放验收。不做兼容层，五个 tag 覆盖回退。 |
| [2026-11-09-dsh-mail-pm-ux-optimization.md](2026-11-09-dsh-mail-pm-ux-optimization.md) | dsh-mail 产品经理与用户双视角深度优化方案 | 聚焦 DSH 交互与用户便利性：分体式智能胶囊、输入框上方锚定气泡面板、指令拼装器、跨端审批接力、深链直达与双轨状态架构。 |
| [2026-11-09-installation-and-dsh-mail-user-journey.md](2026-11-09-installation-and-dsh-mail-user-journey.md) | Zy-Mail 安装部署与 dsh-mail 接入全流程用户旅程推演 | 从真实终端用户视角推演 7 大阶段交互体验摩擦与优化方案。 |
| [2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md) | dsh-mail 独立邮件入口与套件发布方案 | 邮件改为独立 DSH 功能：经 Slot 调研选 `sidebar.footer.action` + `shell.overlay`，`panellist` 仅作未来升级；先给出现状差距、两层“未安装”边界、包内静态说明页（`webServer` 只读路由）、状态机/路由/URL 契约、安全边界、测试与发布矩阵；不要求 IAM 登录，配置/登录仍走终端。 |
| [2026-11-08-dsh-mail-email-entry-implementation.md](2026-11-08-dsh-mail-email-entry-implementation.md) | dsh-mail 独立邮件入口实施计划 | 7 个任务，含可复制签名/断言：payload-only（默认不改 PATH、npm 解析、回滚）、依赖解析与版本锁步、setup 单飞/health 身份/`status.invalidate`、Host 路由与认证矩阵（含包内静态说明页）、footer/overlay 客户端、包与套件发布、三平台验收；删除 IAM 邮件代码，附残余风险。 |
| [2026-11-05-historical-mail-high-confidence-knowledge.md](2026-11-05-historical-mail-high-confidence-knowledge.md) | 历史邮件高质量知识摄取方案与落地计划 | 六项证据门槛、当前／历史／待确认分级、后续修订核查、逐条人工确认及有界 FinOps；先本地知识再投影 Hindsight，五阶段交付，draft，未实施。 |

## 2026-10

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-10-05-release-upgrade-window.md](2026-10-05-release-upgrade-window.md) | Zy-Mail 发布升级窗口实施方案 | 11 项顺序任务将两个 minor 升级窗口接入安装器；包含历史来源目录、旧库副本归一化、V2 增量、崩溃恢复、制品身份、全来源小型回归与已通过容量专项复用，任务均待实施。 |
| [2026-10-01-agent-entry-evidence-freeze.md](2026-10-01-agent-entry-evidence-freeze.md) | Agent 入口改造：实施前证据冻结 | 用途：为 `-agent-entry-architecture-luna-guide.md` 的 U0–U8 提供可复核的起点。本文件只记录当前状态，不把历史数据、计划标签或安… |
| [2026-10-01-agent-entry-execution-todo.md](2026-10-01-agent-entry-execution-todo.md) | Agent 入口改造 — 顺序执行清单 | 每项完成后的固定动作：更新台账 → 跑门禁（`check:imports`、`check:skill-profiles`、`validate:skill`、`scan:sens… |
| [2026-10-02-sixty-minute-acceptance-plan.md](2026-10-02-sixty-minute-acceptance-plan.md) | 60 分钟端到端验收方案 | 第 23 条写死了「统计不足即不通过」，所以**不存在「少跑但诚实就算过」的路径**。 本方案不缩规模冒充达标，而是把两类结论拆给两台量具。 |
| [2026-10-03-project-takeover-luna-guide.md](2026-10-03-project-takeover-luna-guide.md) | Zy-Mail 接手整改 — Luna 实施指导 | 交付状态：**已授权核心整改与本机验收完成；U8B 和跨平台/真人验收仍设阶段门。** |
| [2026-10-03-project-takeover-remediation.md](2026-10-03-project-takeover-remediation.md) | Zy-Mail 接手整改 Implementation Plan | 先建立可信的权限、评测与发行基线，再针对实际用户路径优化 Zy-Mail。 |
| [2026-10-03-ui-approval-and-eval-packaging.md](2026-10-03-ui-approval-and-eval-packaging.md) | UI 批准闭环与内部评测工具分发实施计划 | CLI 保留为草稿与发送请求入口，预览不再签发 token/handle，批准仅由受保护的 UI 路由写入。 投递只使用 `mail-approval-grants`、`mai… |

## 2026-09

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-09-01-internal-single-artifact-release.md](2026-09-01-internal-single-artifact-release.md) | Internal single-artifact release plan | Make the internal Zy-Mail release self-contained: a Git-excluded YAML supplies the real … |
| [2026-09-01-patch-release-1.9.7.md](2026-09-01-patch-release-1.9.7.md) | Patch Release 1.9.7 Implementation Plan | 发布本地 `zy-mail` `1.9.7` patch 版本，并验证公共发行包与仓库外私有策略包的边界。 |
| [2026-09-01-release-domain-cleanup.md](2026-09-01-release-domain-cleanup.md) | Release Domain Cleanup Implementation Plan | Remove obsolete public/private release terminology and duplicate artifact rules while pr… |
| [2026-09-02-contact-name-binding.md](2026-09-02-contact-name-binding.md) | Contact Name Binding Implementation Plan | Add an explicit, local SQLite-backed name-to-email preference so duplicate-name contacts… |
| [2026-09-05-agent-native-execution.md](2026-09-05-agent-native-execution.md) | Agent-Native 路线执行台账 | 用户已授权按全部路线持续推进，由主 Agent 安排顺序，子任务使用 `luna_worker`。 |
| [2026-09-05-agentic-email-templates.md](2026-09-05-agentic-email-templates.md) | Agentic Email Templates Implementation Plan | 外部 Agent 可以发现和读取正式邮件模板、校验最终草稿，并继续现有安全发送流程。 |
| [2026-09-05-context-and-projections.md](2026-09-05-context-and-projections.md) | 项目/主题上下文与周期回顾实施计划 | 所有任务只使用临时本地 SQLite、假对象存储或受控临时输出；不得读取真实邮箱、凭据、用户数据库或发出外部消息。主 Agent 保留接口收敛、冲突处理、最终审查和完整验证责任… |
| [2026-09-05-direct-knowledge-entry.md](2026-09-05-direct-knowledge-entry.md) | Direct Knowledge Entry Implementation Plan | 为已授权的普通交互式文档增加 `analysis` 直接知识条目写入链，复用同一服务供 CLI 与 WebUI 使用，并保留现有 Candidate 接受链和严格 Eviden… |
| [2026-09-05-situation-foundation.md](2026-09-05-situation-foundation.md) | Situation Foundation Implementation Plan | Add a local, versioned Situation domain that lets a human or external Agent persist and … |
| [2026-09-08-today-focus-workbench.md](2026-09-08-today-focus-workbench.md) | TODAY 聚焦工作台实施方案 | 用户打开 TODAY 后，能快速找到今天需要处理的工作、理解出现原因，并明确每次完成操作的影响范围。 |
| [2026-09-08-today-token-experience.md](2026-09-08-today-token-experience.md) | Today token experience implementation plan | Implement the approved Today UX with the existing system design tokens. |
| [2026-09-09-run-scoped-deployment-consistency.md](2026-09-09-run-scoped-deployment-consistency.md) | Run-Scoped Deployment Consistency Implementation Plan | Prevent stale same-day deployment state and malformed Agent analysis from being reported… |
| [2026-09-09-webui-local-todo-completion.md](2026-09-09-webui-local-todo-completion.md) | WebUI Local Todo Completion Implementation Plan | Make WebUI action-item completion local-only while keeping Feishu task completion availa… |
| [2026-09-13-human-compose-reply-forward.md](2026-09-13-human-compose-reply-forward.md) | Human Reply and Forward Compose Implementation Plan | Move Zy-Mail human reply/forward from the Agent draft approval path into the existing hu… |
| [2026-09-13-human-compose-unified-tokens.md](2026-09-13-human-compose-unified-tokens.md) | Human Compose with Unified Design Tokens Implementation Plan | Implement the approved ISS-040 human Compose capability as a first-class human-writing l… |
| [2026-09-14-global-search-compose-shell.md](2026-09-14-global-search-compose-shell.md) | Global Mail Search and Compose Shell Implementation Plan | 将已确认的 Zy-Mail 壳层方案落地：在 Header 提供跨收件/发件的全局邮件搜索，在 Sidebar 顶部提供独立的人类“写邮件”主操作，保持一级菜单扁平，并让列表搜… |
| [2026-09-16-agent-execution-friction-remediation.md](2026-09-16-agent-execution-friction-remediation.md) | Agent 执行摩擦修复计划 | 收口 一次真实任务（邮件 7387 → 起草 → 转发四位组长）暴露的 24 项执行摩擦，使同类任务的契约类返工归零、投递结果可自证、完成同一任务的命令调用数显著下降。 |
| [2026-09-24-global-webui-design-token-standards.md](2026-09-24-global-webui-design-token-standards.md) | Global WebUI Design Token Standards Implementation Plan | 依照已批准的设计规范，把 Zy-Mail 应用自有 WebUI 的全局视觉变量收敛到统一 token，并统一按钮、圆角、颜色、对比度与焦点标准。 |
| [2026-09-24-mail-action-lifecycle-roadmap.md](2026-09-24-mail-action-lifecycle-roadmap.md) | 邮件与待办闭环：渐进落地路线图 | 产品目标：用户在今日工作台处理一封邮件后，立刻知道这封邮件已经处理、关联工作是否仍未完成，以及如何回到该工作；不增加默认流程的点击或决策。 |
| [2026-09-29-agent-cli-skill-mcp-luna-guide.md](2026-09-29-agent-cli-skill-mcp-luna-guide.md) | 1. 问题结论 | CLI 现有两回合发送路径继续保留；Agent single-shot 发送入口必须拒绝。MCP 通过同一领域审批与投递服务执行，不能用模型填写的 `confirmed: tr… |
| [2026-09-29-mail-send-contract-hardening.md](2026-09-29-mail-send-contract-hardening.md) | 邮件发送链路真实问题核准与 Luna 可执行方案 | 以下 4 个问题均有代码路径、现场症状或可复现命令支撑，核准为真实问题。 |
| [2026-09-30-agent-efficiency-final-luna-guide.md](2026-09-30-agent-efficiency-final-luna-guide.md) | Zy-Mail 端到端效率、投递契约与 Skill：最终实施方案 | 本方案接续母方案 `-agent-cli-skill-mcp-luna-guide.md`，修正交接文件 `-agent-token-regression-handoff.md… |
| [2026-09-30-agent-entry-architecture-luna-guide.md](2026-09-30-agent-entry-architecture-luna-guide.md) | Zy-Mail Agent 入口架构：最佳实践调研与最终实施方案 | 适用仓库：`~/Documents/Zy-Mail`。`~/.zymail` 为运行目录，不是源码仓库。 |
| [2026-09-30-agent-token-regression-handoff.md](2026-09-30-agent-token-regression-handoff.md) | Agent token 回退：根因与优化交接方案 | 新 Skill 在**发信路径**上使 agent 端到端 token 上升。配对实测 28 次运行，**合计 +31.1%** （旧 476,299 → 新 624,685）… |

## 2026-08

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-08-07-local-mail-webui.md](2026-08-07-local-mail-webui.md) | Local Mail WebUI Implementation Plan | Deliver a local-only WebUI that reads the ZyMail SQLite database and approved text roots… |
| [2026-08-09-session-keepalive-services.md](2026-08-09-session-keepalive-services.md) | Session Keepalive 与 WebUI 服务编排优化实施计划 | 在不合并 WebUI 与 keepalive 运行生命周期的前提下，复用 session 健康检查、降低 keepalive 日志噪声，并提供统一的后台服务安装入口。 |
| [2026-08-09-webui-read-workspace-completion.md](2026-08-09-webui-read-workspace-completion.md) | WebUI Read Workspace Completion Implementation Plan | Complete the high-ROI reading loop for the local ZyMail WebUI with reliable attachment m… |
| [2026-08-10-ai-native-email-prompts.md](2026-08-10-ai-native-email-prompts.md) | AI Native Email Agent Prompts Implementation Plan | Add deterministic, safe, one-click “交给 Agent” prompts for whole-email, thread, action-it… |
| [2026-08-10-attachment-analysis-context.md](2026-08-10-attachment-analysis-context.md) | Attachment Analysis Context Implementation Plan | Remove the duplicate all-attachment action for single-attachment emails and require ever… |
| [2026-08-10-email-body-image-reliability.md](2026-08-10-email-body-image-reliability.md) | Email Body Image Reliability Implementation Plan | Ensure Coremail inline images are downloaded during patrol, manual inbox sync, and daily… |
| [2026-08-10-email-image-lightbox.md](2026-08-10-email-image-lightbox.md) | Email Image Lightbox Implementation Plan | Add a page-level, keyboard-accessible lightbox for successfully loaded HTML email body i… |
| [2026-08-10-webui-mail-reading-optimization.md](2026-08-10-webui-mail-reading-optimization.md) | WebUI Mail Reading Optimization Implementation Plan | Make per-mail browsing the default for new users, compress the mode switch, and add lazy… |
| [2026-08-10-webui-thread-workspace.md](2026-08-10-webui-thread-workspace.md) | WebUI Thread Workspace Implementation Plan | Make thread-grouped browsing the default WebUI mail experience while preserving accurate… |
| [2026-08-11-thread-reply-send.md](2026-08-11-thread-reply-send.md) | Threaded reply sending | Make email sending distinguish ordinary new mail from replies. A reply must initialize a… |
| [2026-08-12-reply-quote-and-thread-integrity-repair.md](2026-08-12-reply-quote-and-thread-integrity-repair.md) | Coremail 回复原文与线程完整性修复方案 | 已发送回复 fixture-reply 的 `html_body` 只有 172 字节，只包含新回复正文，不含 `blockquote.ReferenceQuote`，确认不是… |
| [2026-08-25-webui-files-ux.md](2026-08-25-webui-files-ux.md) | WebUI Local Files User Experience Implementation Plan | Reorder and rename the WebUI local file roots from the user's perspective, make `邮件附件` t… |
| [2026-08-26-installation-completion-profiles.md](2026-08-26-installation-completion-profiles.md) | Installation Completion Profiles Implementation Plan | Give human users and installation Agents one resumable path to an honest final receipt c… |
| [2026-08-26-installation-config-ownership.md](2026-08-26-installation-config-ownership.md) | Installation Configuration Ownership Implementation Plan | Make every installation value have one explicit owner so human and Agent installation bo… |
| [2026-08-26-installation-experience.md](2026-08-26-installation-experience.md) | Installation Experience Implementation Plan | Deliver a resumable one-command installer for humans and a non-interactive JSON installe… |
| [2026-08-26-installation-terminal-readiness.md](2026-08-26-installation-terminal-readiness.md) | Installation Terminal Readiness Implementation Plan | Make the distributed human and Agent installers reach an honest mandatory ready state an… |
| [2026-08-26-online-runtime-dependencies.md](2026-08-26-online-runtime-dependencies.md) | Online Runtime Dependencies Implementation Plan | Make the default end-user release package install production dependencies from the user'… |
| [2026-08-26-tag-release-actions.md](2026-08-26-tag-release-actions.md) | Tag Release GitHub Actions Implementation Plan | Make a matching `v<package.version>` tag build, verify, package, and publish all Zy-Mail… |
| [2026-08-26-windows-installation-fixes.md](2026-08-26-windows-installation-fixes.md) | Windows Installation Reliability Fixes Implementation Plan | Make the Windows user installer and service lifecycle safe to execute from the final rel… |
| [2026-08-27-daily-pipeline-agent-observability.md](2026-08-27-daily-pipeline-agent-observability.md) | 日报流水线 Agent 回执与可观测性实施计划 | 让 `zy-mail daily --agent-json` 和相关日报流水线命令返回可验证、可移植、不会误报完成状态的结构化结果，并保持普通 CLI 与 WebUI 行为不变… |
| [2026-08-27-installation-session-close-guard.md](2026-08-27-installation-session-close-guard.md) | Installation Session Close Guard Implementation Plan | Make interactive Coremail authentication close its browser only after the Session has be… |
| [2026-08-27-local-pipeline-cursors-and-obsidian.md](2026-08-27-local-pipeline-cursors-and-obsidian.md) | 本地游标驱动的巡逻/日报与 Obsidian 回流实现计划 | 将 `zy-mail patrol` 与 `zy-mail daily/mechanical` 改造成只消费本地 SQLite 增量窗口的原子 CLI，并让 Agent、飞书和… |
| [2026-08-27-portable-zy-mail-agent-skill.md](2026-08-27-portable-zy-mail-agent-skill.md) | Portable Zy-Mail Agent Skill and CLI Contract Implementation Plan | 将 Zy-Mail 的 Agent Skill、CLI、结构化产物、安装分发、平台适配和 SQLite 升级收敛为可在 macOS、Linux、Windows 及多个 Agen… |
| [2026-08-27-search-index-readiness.md](2026-08-27-search-index-readiness.md) | 邮件搜索索引可靠性优化实施计划 | 修复历史邮件因 FTS 未回填而无法搜索的问题，并建立可验证、可降级、可后台重建的邮件搜索索引生命周期。 |
| [2026-08-28-email-search-ranking.md](2026-08-28-email-search-ranking.md) | 邮件搜索五级排序 Implementation Plan | 让 WebUI 逐封邮件、WebUI 会话和 `zy-mail query search` 都能搜索发件人、主题、正文、附件名称及 500 字附件摘要，并严格按该顺序排序。 |
| [2026-08-28-release-1.7.2.md](2026-08-28-release-1.7.2.md) | Zy-Mail v1.7.2 Release Implementation Plan | 发布包含邮件搜索字段优先级、附件名称与 500 字附件摘要索引能力的 Zy-Mail v1.7.2，并明确最终用户必须执行的升级动作。 |
| [2026-08-29-private-policy-package.md](2026-08-29-private-policy-package.md) | 双包敏感策略分发实施计划 | 将组织固定收件保护策略和其他可识别运行 profile 从公共源码边界移出，同时保持发送保护行为、跨平台安装和发布流程可验证。 |
| [2026-08-31-controlled-local-knowledge-workspace-release-1.md](2026-08-31-controlled-local-knowledge-workspace-release-1.md) | 受控本地知识工作区 Release 1–后续切片 Implementation Plan | 以已完成的 Release 1 切片 0–2 为基线，继续按规格 v1.2 交付切片 3–7：运营解耦、可解释搜索、可选 Obsidian 投影、自动应用 Shadow，以及逐… |
| [2026-08-31-controlled-workspace-acceptance-closure.md](2026-08-31-controlled-workspace-acceptance-closure.md) | Controlled Workspace Acceptance Closure Implementation Plan | Close the Release 1 workspace API, WebUI, security, and upgrade-contract gaps without ch… |
| [2026-08-31-knowledge-workbench.md](2026-08-31-knowledge-workbench.md) | Knowledge Workbench Implementation Plan | Replace six disconnected workspace/file entries with one production-ready “知识工作台” that e… |
| [2026-08-31-private-policy-upgrade-hardening.md](2026-08-31-private-policy-upgrade-hardening.md) | Private Policy Upgrade Hardening Implementation Plan | Keep the public application and manually distributed private policy separate while makin… |
| [2026-08-31-runtime-matched-migrations.md](2026-08-31-runtime-matched-migrations.md) | Runtime-Matched Migration Upgrades Implementation Plan | Ensure a Zy-Mail upgrade never activates or reuses a runtime whose migration registry ca… |
| [2026-08-31-webui-priority-rules-review-fixes.md](2026-08-31-webui-priority-rules-review-fixes.md) | WebUI 邮件优先级规则审查修复 Implementation Plan | 修复优先级规则首版在重复采集、附件分析产物、输入边界和错误响应方面的审查问题。 |
| [2026-08-31-webui-priority-rules.md](2026-08-31-webui-priority-rules.md) | WebUI 邮件优先级规则 Implementation Plan | 在 WebUI 中提供可排序、可启停、可保存的邮件优先级规则配置；新规则作用于之后新同步的邮件，保留系统 To 收件人 P0 保护，并把现有 watched.senders /… |
