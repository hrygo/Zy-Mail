# Specs 索引

功能规格与方案。落点与命名规范见 [`../README.md`](../README.md)。

所有 `.md`（本文件除外）统一 frontmatter：`title` / `date`（最后确认日期）/ `status`。`status` 取值：`draft`、`approved`、`implemented`、`implemented-pending-observation`、`superseded`、`reference`、`tracking`，释义见 `docs/README.md`。

本索引覆盖全部 31 份规格文件；门禁 `test/docs-structure.test.js` 校验覆盖率。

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
| [release-install-user-journeys.md](release-install-user-journeys.md) | Zy-Mail 版本发布、安装与更新用户旅程（已归档） | 旧 MegaCube / 启动器旅程。现行口径见 [INSTALL.md](../INSTALL.md) 与 [UPGRADE.md](../UPGRADE.md)。 |
| [agent-send-approval-boundary-v2.md](agent-send-approval-boundary-v2.md) | Agent 发送批准边界 v2 | 发送要求 UI 批准、CLI 保留入口；补齐遗留 `send` 通道的 8 入口覆盖矩阵与可信来源分级，取代 `approval-and-send-boundary.md` 的建议 |
| [optimization-plan.md](optimization-plan.md) | Coremail 邮件自动化 — Agent-Native 端到端优化方案 | 当前有效方案（v2.0）+ 六类 Workspace 处置 + 外部 Agent 数据平面与 Today/KnowledgeEntry 路线；旧版方案保留为历史附录 |

## 草案（draft）

| 文件 | 标题 | 要点 |
|------|------|------|
| [release-upgrade-window.md](release-upgrade-window.md) | 升级能力与辅助迁移契约 | 目标运行时按真实数据库完整性、schema 方向和迁移前缀选择直接升级、Agent 辅助迁移或阻止；旧版保持运行，迁移工具隔离准备并受控切换。 |
| [daily-time-window.md](daily-time-window.md) | 日报时间窗口定义与增量机制 | 方案 C（最小改动）：patrol 合并用 `cstDateFromTimestamp()` 做 JS 层 CST 过滤（ISS-003/004/005） |
| [knowledge-track-scheduling.md](knowledge-track-scheduling.md) | 知识域能力独立排期 | ISS-055 别名层 → ISS-057 中立导出契约（硬依赖 055 的 `normalizeAliasKey()`）→ ISS-056 证据物化 → ISS-058 主题视图；四项均为能力增强而非整改缺陷，各自独立授权与回归 |
| [outbound-commitment-tracking.md](outbound-commitment-tracking.md) | 外发派单跟踪与提前提醒 | outbound 派单跟踪体 + 按人回执配对 + 完成门禁 + D-7/D-3/D-1 提醒阶梯；P0 不改库、P1 一张子表、P2 通道防扰 |
| [replied-signal.md](replied-signal.md) | 发件箱同等同步与已回复信号 | sent 与 inbox 对等入库同步（不进 emails[]/不巡逻/永驻）+ briefing 用 sent 作「已回复」证据打标（ISS-011） |
| [roadmap.md](roadmap.md) | Zy-Mail 产品路线图 | 以 `v1.20.5 → v2.0` 分阶段推进日常效率、实证驱动 Agent 提效、外发追踪、知识纵深与架构轻量化，严守本地数据平面与 UI 批准边界 |
| [weekly-digest.md](weekly-digest.md) | 周/月邮件摘要 | 只读聚合 DB，生成周期统计 JSON + Obsidian 笔记（P3 #6） |

## 审计、评审与实测记录（reference）

记录某一时刻的审查结论、审计事实或实测数据；结论不随时间自动更新，复用前须重新核验。

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-entry-performance-report.md](agent-entry-performance-report.md) | Agent 入口改造 — 端到端性能报告 | 2026-10-01 由 `measure-agent-efficiency.js --paired` 生成，配对样本 20 repeats |
| [approval-and-send-boundary.md](approval-and-send-boundary.md) | 批准与发送边界审计 | 2026-10-01 静态审计：内容绑定、过期、修改失效、竞争、未知投递恢复五项由代码强制；MCP 是代码强制，CLI 是一半代码、一半约定。其建议已由 `agent-send-approval-boundary-v2.md` 取代 |
| [knowledge-issue-corrections.md](knowledge-issue-corrections.md) | knowledge 族 issue 确诊与更正意见 | 2026-10-02 只读实测结论，已写入 `issues/2026-10-02/` 各文件顶部「复审结论」块 |
| [trusted-permission-boundary.md](trusted-permission-boundary.md) | 可信权限边界审计 | 2026-10-01 静态审计：shell、数据库、凭据、批准写入四面均无 Agent 可达提权路径；唯一实质暴露是本地附件导入无范围限制 |

## 历史设计文档（reference）

共 1 份，位于 `specs/design/`。早期专项的设计方案，保留用于追溯「当初为什么这么设计」。**实施状态不在此维护**——某功能是否落地、是否仍有效，以对应的功能规格（`status: implemented`）和 `docs/reports/` 下的验收报告为准；被后续方案取代的文档会在正文标注取代关系。

| 文件 | 标题 | 日期 |
|------|------|------|
| [2026-12-18-native-desktop-first-install-design.md](design/2026-12-18-native-desktop-first-install-design.md) | 原生桌面端首装设计 | 2026-12-18 |

## 已被取代（superseded）

保留仅为追溯，不再更新；接手时以现行文档为准。

| 文件 | 标题 | 要点 |
|------|------|------|
| [agent-entry-capability-matrix.md](agent-entry-capability-matrix.md) | Agent 入口能力矩阵 | 双入口能力比较的历史记录；保留原能力编号供追溯 |
