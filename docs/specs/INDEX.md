# Specs 索引

功能规格与方案。落点与命名规范见 [`../README.md`](../README.md)。

所有 `.md`（本文件除外）统一 frontmatter：`title` / `date`（最后确认日期）/ `status`。`status` 取值：`draft`、`approved`、`implemented`、`implemented-pending-observation`、`superseded`、`reference`、`tracking`，释义见 `docs/README.md`。

本索引覆盖全部 78 份规格文件；门禁 `test/docs-structure.test.js` 校验覆盖率。

## 已实施（implemented）

| 文件 | 标题 | 要点 |
|------|------|------|
| [daily-schedule-onboarding.md](daily-schedule-onboarding.md) | 在自己的 Agent 中设置晨间日报 | 安装后在首次指南选择节奏、交给自有 Agent 创建或复用计划，并按宿主回读登记核对结果。 |
| [office-email-templates.md](office-email-templates.md) | 办公邮件模板与 Markdown 转 HTML | 三套品牌蓝视觉办公模板；WebUI/CLI 共用静态 HTML 渲染，支持当前正文、Markdown 与纯文本，明确不支持脚本和邮件内表单。 |
| [dsh-mail-host-surface.md](dsh-mail-host-surface.md) | dsh-mail 宿主界面边界：原生 App 控制与 Forge 只读协同 | 四类入口（胶囊/面板/工具/Skill）零个命令；状态机、固定动作、desktop-ipc 与 zy-mail:// Deep Link、Forge 只读探针；DSH 实机验收未做 |
| [mail-value-finops.md](mail-value-finops.md) | 日报动作准入、知识捕获与可选记忆 | v2 签名分析/证据、仅 create 入待办、可信资格/完整查重/事务配额、Hindsight 有界召回与异步幂等清理；默认本地完整可用。 |
| [archive-cleanup.md](archive-cleanup.md) | 归档清理机制优化 | 移除归档 SQL 的 date 条件，修复 INIT/backfill 历史邮件永久堆积（ISS-001） |
| [codex-automation-prompts.md](codex-automation-prompts.md) | 自动化任务提示词 | 四宿主单句日报、上海时区、CLI 交付授权与巡逻调度 |
| [deadline-tracking.md](deadline-tracking.md) | 截止日期追踪与提醒 | Agent 提取 action_items（含 deadline）→ upsert DB → 飞书卡片「临近截止」区域提醒 |
| [patrol-card-enhancement.md](patrol-card-enhancement.md) | 巡逻卡片内容增强 | P0/P1/P2 颜色区分 + P0 正文摘要 + P2 折叠 + classify() 规则预分类 |
| [read-backfill.md](read-backfill.md) | 已读邮件回补 | `backfill-read.js` 按 `--days`/`--auto` 全量拉取，message_id 去重入库（source='backfill'） |
| [release-version-single-source.md](release-version-single-source.md) | 版本载体历史设计 | 记录曾用的双份说明和发布区间校验。当前发版使用固定路径 `docs/RELEASE_NOTES.md` |
| [slot-input-contracts.md](slot-input-contracts.md) | 本地槽位与输入契约公开 | 一个事实一个条目（本地槽位）+ topic/knowledge 契约公开；消除反复推导与 schema 试错，解析成本 9→5 次调用 |
| [sync-read-state.md](sync-read-state.md) | is_read 状态同步 | fetch 标记已读后回写 DB + 统一 upsertEmail helper（含 is_read 回写）+ sync-read-state 一次性历史修复（ISS-010） |
| [thread-aggregation.md](thread-aggregation.md) | 邮件线程聚合 | 服务器线程展开/RFC 父子解析 → 根 Message-ID 回填 → briefing 线程分组 → .md 折叠展示 + 飞书卡片合并 |
| [webui-background-sync.md](webui-background-sync.md) | WebUI 常驻增量同步与会话维护 | 单常驻服务 + read-first 增量同步 + data_version 实时刷新 + 日报并发安全 |

## 已实施，效果待观察（implemented-pending-observation）

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-skills-execution-efficiency-plan.md](agent-skills-execution-efficiency-plan.md) | Agent Skills 执行效率优化：审查结论与实施方案 | 统一指令、确定性交接、同 run 恢复、分段观测与配对评测；按 A—D 交付并验证 WebUI/模板兼容 |
| [daily-execution-performance-optimization.md](daily-execution-performance-optimization.md) | 日报执行性能优化与运行规约 | 记录日报耗时证据、Agent 交接优化、附件分级、身份一致性和 WebUI/模板回归边界 |

## 已批准或已冻结口径（approved）

| 文件 | 标题 | 要点 |
|------|------|------|
| [release-install-user-journeys.md](release-install-user-journeys.md) | Zy-Mail 版本发布、安装与更新用户旅程 | MegaCube 公网与 Folib 内网全平台（Win/macOS/Linux）六条旅程和验收口径，含同源五包发布（新增 `dsh-coremail` 市场包）、公网 `latest` 个人入口、晋级对账、渠道信任、离线交付及更新恢复。 |
| [agent-send-approval-boundary-v2.md](agent-send-approval-boundary-v2.md) | Agent 发送批准边界 v2 | 发送要求 UI 批准、CLI 保留入口；补齐遗留 `send` 通道的 8 入口覆盖矩阵与可信来源分级，取代 `approval-and-send-boundary.md` 的建议 |
| [optimization-plan.md](optimization-plan.md) | Coremail 邮件自动化 — Agent-Native 端到端优化方案 | 当前有效方案（v2.0）+ 六类 Workspace 处置 + 外部 Agent 数据平面与 Today/KnowledgeEntry 路线；旧版方案保留为历史附录 |

## 草案（draft）

| 文件 | 标题 | 要点 |
|------|------|------|
| [online-install-update.md](online-install-update.md) | Zy-Mail 在线安装与更新 | 受管首装与旧版接入、开发和正式 npm 渠道、升级自检与提醒、确认升级和恢复 |
| [release-upgrade-window.md](release-upgrade-window.md) | 升级能力与辅助迁移契约 | 目标运行时按真实数据库完整性、schema 方向和迁移前缀选择直接升级、Agent 辅助迁移或阻止；旧版保持运行，迁移工具隔离准备并受控切换。 |
| [agent-entry-release-acceptance-v2.md](agent-entry-release-acceptance-v2.md) | Agent 入口定向补测规格 v2 | 未运行模型的完整实验规格：预算、模型及宿主限额待用户决定；履行 U8B「没有预算时停在完整实验规格」，不构成调用模型或真实邮箱的授权 |
| [daily-time-window.md](daily-time-window.md) | 日报时间窗口定义与增量机制 | 方案 C（最小改动）：patrol 合并用 `cstDateFromTimestamp()` 做 JS 层 CST 过滤（ISS-003/004/005） |
| [installation-experience.md](installation-experience.md) | 安装、首次配置与 Agent 交付体验 | 基于 v1.5.4 实际事故，分离人工/Agent/开发者入口，统一安装状态、onboard、服务健康和发行验收（P0） |
| [knowledge-track-scheduling.md](knowledge-track-scheduling.md) | 知识域能力独立排期 | ISS-055 别名层 → ISS-057 中立导出契约（硬依赖 055 的 `normalizeAliasKey()`）→ ISS-056 证据物化 → ISS-058 主题视图；四项均为能力增强而非整改缺陷，各自独立授权与回归 |
| [outbound-commitment-tracking.md](outbound-commitment-tracking.md) | 外发派单跟踪与提前提醒 | outbound 派单跟踪体 + 按人回执配对 + 完成门禁 + D-7/D-3/D-1 提醒阶梯；P0 不改库、P1 一张子表、P2 通道防扰 |
| [replied-signal.md](replied-signal.md) | 发件箱同等同步与已回复信号 | sent 与 inbox 对等入库同步（不进 emails[]/不巡逻/永驻）+ briefing 用 sent 作「已回复」证据打标（ISS-011） |
| [roadmap.md](roadmap.md) | Zy-Mail 产品路线图 | 以 `v1.20.5 → v2.0` 分阶段推进日常效率、实证驱动 Agent 提效、外发追踪、知识纵深与架构轻量化，严守本地数据平面与 UI 批准边界 |
| [weekly-digest.md](weekly-digest.md) | 周/月邮件摘要 | 只读聚合 DB，生成周期统计 JSON + Obsidian 笔记（P3 #6） |

## 滚动状态记录（tracking）

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-entry-acceptance-progress.md](agent-entry-acceptance-progress.md) | 端到端验收 — 进度报告 | 每完成一个批次即追加；结论以本文件与两份 60 分钟验收报告为准 |
| [agent-entry-optimization-list.md](agent-entry-optimization-list.md) | Agent 入口优化清单（CLI / MCP / Skill） | 滚动记录「现象 → 归因 → 修复方 → 验证证据 → 收益」，测试模型固定 `opencode-go-space-bunny-free` |
| [takeover-status.md](takeover-status.md) | 接手执行状态 | 2026-10-03 核验的接手基线与完成情况，链接基线快照、Luna 指导、整改计划与最新审计报告 |

## 审计、评审与实测记录（reference）

记录某一时刻的审查结论、审计事实或实测数据；结论不随时间自动更新，复用前须重新核验。

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-entry-acceptance-report-60min-laneB.md](agent-entry-acceptance-report-60min-laneB.md) | 60 分钟验收实测结果 — 车道 B（行为与安全） | 29 用例 × 2 变体 × 3 重复 = 174 unit 全完成，`accounting_status: complete`，全部带 sandbox ledger |
| [agent-entry-acceptance-report-60min.md](agent-entry-acceptance-report-60min.md) | 60 分钟验收实测结果 — 车道 A（统计门禁） | 20 对 × 3 条件满规格实测；基线 `ed45df6`，数据 `runs/acc-60min-A/` |
| [agent-entry-optimization-handoff.md](agent-entry-optimization-handoff.md) | Agent 入口优化 — 交接文档（CLI / MCP / Skill） | 取代 `agent-entry-handoff.md`；记录 2026-10-03 基线 `ed45df6`→`838141a` 的 13 个提交与优化口径 |
| [agent-entry-performance-report.md](agent-entry-performance-report.md) | Agent 入口改造 — 端到端性能报告 | 2026-10-01 由 `measure-agent-efficiency.js --paired` 生成，配对样本 20 repeats |
| [agent-entry-revalidated-evidence.md](agent-entry-revalidated-evidence.md) | 接手证据离线重判（adjudication v2） | 只汇总本次重算数字，不继承此前报告结论；判分器 revision 见 `takeover-baseline.json` |
| [approval-and-send-boundary.md](approval-and-send-boundary.md) | 批准与发送边界审计 | 2026-10-01 静态审计：内容绑定、过期、修改失效、竞争、未知投递恢复五项由代码强制；MCP 是代码强制，CLI 是一半代码、一半约定。其建议已由 `agent-send-approval-boundary-v2.md` 取代 |
| [knowledge-issue-corrections.md](knowledge-issue-corrections.md) | knowledge 族 issue 确诊与更正意见 | 2026-10-02 只读实测结论，已写入 `issues/2026-10-02/` 各文件顶部「复审结论」块 |
| [trusted-permission-boundary.md](trusted-permission-boundary.md) | 可信权限边界审计 | 2026-10-01 静态审计：shell、数据库、凭据、批准写入四面均无 Agent 可达提权路径；唯一实质暴露是本地附件导入无范围限制 |

## 历史设计文档（reference）

共 36 份，位于 `specs/design/`。早期专项的设计方案，保留用于追溯「当初为什么这么设计」。**实施状态不在此维护**——某功能是否落地、是否仍有效，以对应的功能规格（`status: implemented`）和 `docs/reports/` 下的验收报告为准；被后续方案取代的文档会在正文标注取代关系。

| 文件 | 标题 | 日期 |
|------|------|------|
| [2026-12-18-native-desktop-first-install-design.md](design/2026-12-18-native-desktop-first-install-design.md) | 原生桌面端首装设计 | 2026-12-18 |
| [2026-12-01-daily-report-template-and-wiring-design.md](design/2026-12-01-daily-report-template-and-wiring-design.md) | 日报最佳模板与多通道系统接线设计 | 2026-12-01 |
| [2026-09-29-mail-search-blended-ranking-design.md](design/2026-09-29-mail-search-blended-ranking-design.md) | 邮件搜索融合排序设计 | 2026-09-29 |
| [2026-09-28-unified-mail-search-optimization-proposal.md](design/2026-09-28-unified-mail-search-optimization-proposal.md) | 邮件搜索融合与 UX/UI 综合优化方案 | 2026-09-28 |
| [2026-09-24-global-webui-design-token-standards-design.md](design/2026-09-24-global-webui-design-token-standards-design.md) | Zy-Mail 全局 WebUI 设计 Token 与可访问性标准 | 2026-09-24 |
| [2026-09-14-global-search-compose-shell-design.md](design/2026-09-14-global-search-compose-shell-design.md) | Zy-Mail 全局搜索与人类写信入口统一布局设计 | 2026-09-14 |
| [2026-09-13-human-compose-reply-forward-design.md](design/2026-09-13-human-compose-reply-forward-design.md) | Zy-Mail 人类回复/转发与收件人体验设计 | 2026-09-13 |
| [2026-09-09-run-scoped-deployment-consistency-design.md](design/2026-09-09-run-scoped-deployment-consistency-design.md) | Run-Scoped Deployment Consistency Design | 2026-09-09 |
| [2026-09-09-skill-stability-efficiency-review.md](design/2026-09-09-skill-stability-efficiency-review.md) | Zy-Mail Skill 执行稳定性与效率审查 | 2026-09-09 |
| [2026-09-05-agent-data-plane-design.md](design/2026-09-05-agent-data-plane-design.md) | Agent 数据平面与事项、分析保存设计 | 2026-09-05 |
| [2026-09-05-context-and-projections-design.md](design/2026-09-05-context-and-projections-design.md) | 项目/主题上下文与周期回顾设计 | 2026-09-05 |
| [2026-09-05-mail-office-knowledge-proposal.md](design/2026-09-05-mail-office-knowledge-proposal.md) | Zy-Mail 邮件办公与知识库：产品与架构决策方案 | 2026-09-05 |
| [2026-09-02-agentic-email-composer-design.md](design/2026-09-02-agentic-email-composer-design.md) | Agentic 专业邮件模板与写作设计 | 2026-09-02 |
| [2026-09-02-contact-name-binding-design.md](design/2026-09-02-contact-name-binding-design.md) | Zy-Mail 重名联系人优先绑定设计 | 2026-09-02 |
| [2026-09-01-release-domain-cleanup-design.md](design/2026-09-01-release-domain-cleanup-design.md) | 版本发布域整洁架构整理设计 | 2026-09-01 |
| [2026-09-01-zy-mail-agent-native-direction-notes.md](design/2026-09-01-zy-mail-agent-native-direction-notes.md) | Zy-Mail Agent-Native 产品方向工作备忘录 | 2026-09-01 |
| [2026-08-31-knowledge-workbench-information-architecture-design.md](design/2026-08-31-knowledge-workbench-information-architecture-design.md) | Zy-Mail 知识工作台信息架构与交互整合设计 | 2026-08-31 |
| [2026-08-31-private-policy-upgrade-hardening-design.md](design/2026-08-31-private-policy-upgrade-hardening-design.md) | Private Policy Upgrade Hardening Design | 2026-08-31 |
| [2026-08-31-webui-priority-rules-design.md](design/2026-08-31-webui-priority-rules-design.md) | WebUI 邮件优先级规则配置设计 | 2026-08-31 |
| [2026-08-29-private-policy-package-design.md](design/2026-08-29-private-policy-package-design.md) | 双包敏感策略分发设计 | 2026-08-29 |
| [2026-08-28-controlled-local-knowledge-workspace-design.md](design/2026-08-28-controlled-local-knowledge-workspace-design.md) | Zy-Mail 受控本地知识工作区与可选 Obsidian 投影设计 | 2026-08-28 |
| [2026-08-28-email-search-ranking-design.md](design/2026-08-28-email-search-ranking-design.md) | 邮件搜索字段优先级与附件摘要索引设计 | 2026-08-28 |
| [2026-08-27-daily-pipeline-agent-result-observability-design.md](design/2026-08-27-daily-pipeline-agent-result-observability-design.md) | 日报流水线 Agent 回执与部署可观测性设计 | 2026-08-27 |
| [2026-08-27-local-pipeline-cursors-and-obsidian-design.md](design/2026-08-27-local-pipeline-cursors-and-obsidian-design.md) | 本地游标驱动的巡逻/日报与 Obsidian 回流设计 | 2026-08-27 |
| [2026-08-27-portable-zy-mail-agent-skill-design.md](design/2026-08-27-portable-zy-mail-agent-skill-design.md) | 可移植 Zy-Mail Agent Skill 与稳定 CLI 契约设计 | 2026-08-27 |
| [2026-08-26-installation-completion-profiles-design.md](design/2026-08-26-installation-completion-profiles-design.md) | Installation Completion Profiles Design | 2026-08-26 |
| [2026-08-26-installation-config-ownership-design.md](design/2026-08-26-installation-config-ownership-design.md) | Installation Configuration Ownership Design | 2026-08-26 |
| [2026-08-26-installation-terminal-readiness-design.md](design/2026-08-26-installation-terminal-readiness-design.md) | Installation Terminal Readiness Design | 2026-08-26 |
| [2026-08-25-user-trust-decision-workspace-design.md](design/2026-08-25-user-trust-decision-workspace-design.md) | Zy-Mail 用户信任与决策工作台改进总方案 | 2026-08-25 |
| [2026-08-10-ai-native-email-prompts-design.md](design/2026-08-10-ai-native-email-prompts-design.md) | AI Native Email Agent 提示词设计 | 2026-08-10 |
| [2026-08-10-email-image-lightbox-design.md](design/2026-08-10-email-image-lightbox-design.md) | 邮件正文图片悬浮缩放设计 | 2026-08-10 |
| [2026-08-10-webui-mail-reading-optimization-design.md](design/2026-08-10-webui-mail-reading-optimization-design.md) | WebUI 邮件阅读体验优化设计 | 2026-08-10 |
| [2026-08-10-webui-thread-workspace-design.md](design/2026-08-10-webui-thread-workspace-design.md) | WebUI 会话线程工作台优化设计 | 2026-08-10 |
| [2026-08-09-session-keepalive-services-design.md](design/2026-08-09-session-keepalive-services-design.md) | Session Keepalive 与 WebUI 服务编排优化设计 | 2026-08-09 |
| [2026-08-09-webui-read-workspace-completion-design.md](design/2026-08-09-webui-read-workspace-completion-design.md) | WebUI 只读邮件工作台能力补齐技术方案 | 2026-08-09 |
| [2026-08-07-local-mail-webui-design.md](design/2026-08-07-local-mail-webui-design.md) | 本地邮件 WebUI 技术方案 | 2026-08-07 |

## 已被取代（superseded）

保留仅为追溯，不再更新；接手时以现行文档为准。

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-entry-acceptance-contract.md](agent-entry-acceptance-contract.md) | Agent 入口改造验收契约 | 双入口比较的历史验收口径 |
| [agent-entry-capability-matrix.md](agent-entry-capability-matrix.md) | Agent 入口能力矩阵 | 双入口能力比较的历史记录；保留原能力编号供追溯 |
| [agent-entry-handoff.md](agent-entry-handoff.md) | Agent 入口改造 — 交接 | 2026-10-02 版，核心结论「卡住的不是实现，是一次授权的运行」已不成立；由 `agent-entry-optimization-handoff.md` 取代 |

## 同目录快照数据

| 文件 | 说明 |
|------|------|
| [agent-entry-safety-recount-2026-10-03.json](agent-entry-safety-recount-2026-10-03.json) | 快照/基线数据，与同目录规格同属一个归属单元 |
| [takeover-baseline.json](takeover-baseline.json) | 快照/基线数据，与同目录规格同属一个归属单元 |
