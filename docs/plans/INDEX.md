# Plans 索引

执行方案：记录某项改动「怎么做、按什么顺序做、怎么验收」。落点与命名规范见 [`../README.md`](../README.md)。

命名一律 `YYYY-MM-DD-<主题>.md`；同一主题的多份产物收敛到 `YYYY-MM-DD-<主题>/` 目录。

共 9 份单文件方案 + 2 个主题包，按月份分组。

## 主题包

| 目录 | 内容 |
|------|------|
| [2026-11-05-mail-value-finops/](2026-11-05-mail-value-finops/) | 待办准入、可复用知识捕获、一次有界背景与可选 Hindsight；C1–B5/H1–H3 源码完成，H4 关闭，见实施报告。 |
| [2026-10-03-knowledge-v2/](2026-10-03-knowledge-v2/) | 知识模块 V2 重构：编号方案（01–06）、契约、SQL、测试、验收矩阵与可复现证据；**已实施并合入主干**，32 项任务 T00–T31 全部 `passed`，验收表 32/32 verified。方案原文按实施前状态保留；实施结论见 [实施完成报告](../reports/2026-10-03-knowledge-v2/implementation-report.md)，机读产物见 [证据目录](../reports/evidence/2026-10-03-knowledge-v2/) |

## 2026-12

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-12-27-ui-ux-layout-consistency-plan.md](2026-12-27-ui-ux-layout-consistency-plan.md) | 小原 Mail（Zy-Mail）全应用 UI/UX 布局一致性可执行设计方案（v3 · EGM 双轮审查收敛终版） | **已实施完成（T01–T13 全量验收通过）**。经 EGM 两轮对抗审查收敛全部 27 项问题：绑定真实 `data-window-fullscreen`、`tokens.css` 既有 `z-index` 栈（增量 `500/520/1200`）、拆开 `header-bar` 与 `sub-toolbar` 容器阶梯、修复 `1100→1101px` 反向跳变与 `721–748px` Split 溢出、实现同波次零 CSS 文件写冲突的 Wave 0–2 共 13 张原子任务卡（T01–T13）。 |
| [2026-12-27-native-chrome-and-single-row-responsive-plan.md](2026-12-27-native-chrome-and-single-row-responsive-plan.md) | Zy-Mail 原生桌面外壳融合与全应用单行响应式优化方案 | 在 macOS（Overlay 原生红绿灯融合）与 Windows（无边框单层融合、原生比例 Fluent 窗口控制按钮、DWM 圆角阴影与 Win11 Snap Layout）落地贴边一体化桌面外壳，并在全应用范围内建立基于 `@container` 容器查询与四级渐进精简的单行响应式工具栏体系。 |
| [2026-12-23-native-desktop-implementation-runbook.md](2026-12-23-native-desktop-implementation-runbook.md) | 小原 Mail 原生桌面能力 — 详细实施手册与依赖规划（团队执行版） | 面向一线实施团队的手把手级执行剧本：明确命名红线与 7 条防踩坑铁律，将 #98/#99/#100 拆解为 Wave 0–3 共 10 张原子任务卡（T01–T10）及并行依赖拓扑，逐卡列出改动文件、函数签名、必写单测、本地验证命令与 PR 自查清单。 |
| [2026-12-23-native-desktop-messaging-capabilities-plan.md](2026-12-23-native-desktop-messaging-capabilities-plan.md) | 小原 Mail 原生桌面能力与 AI 消息联动优化方案 | 结合 macOS/Windows 原生最佳实践、消息类应用规范与 AI 原生审批/DSH 联动，下沉后台事件与通知/徽标策略至 Rust 主进程（macOS `UNUserNotificationCenter` + `set_badge_count`、Windows AUMID Toast + `set_overlay_icon`），涵盖休眠风暴折叠、已读撤回、托盘 AI 健康态、多屏恢复及 P1–P3 详细实施与验收矩阵。 |
| [2026-12-19-mail-brand-architecture-convergence-plan.md](2026-12-19-mail-brand-architecture-convergence-plan.md) | 【品牌化 Mail】架构收敛与全面优化实施方案 | 退役独立常驻 WebUI 服务与 Forge 内置融合运行时，全权收回 `dsh-mail` 控制权；旧线冻结由新线一次性接管，按 Clean Architecture/DRY/SOLID 分四阶段实施全面优化，并与 Forge 保持轻量安装引导与原生互动。 |

## 2026-11

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-11-25-portable-daily-workflow.md](2026-11-25-portable-daily-workflow.md) | Zy-Mail 跨宿主邮件日报实施方案 | 统一 CLI 日报入口、证据分段和同 run 恢复，明确投递对账、四宿主单句接入、实施阶段及切换验收。 |
| [2026-11-23-daily-efficiency-and-v121-plan.md](2026-11-23-daily-efficiency-and-v121-plan.md) | Zy-Mail v1.21 日常效率改善与实证驱动的 Agent 提效实施方案 | 针对 Agent 往返轮次与日常 WebUI 体感，反对单纯压缩字符导致的盲猜循环；落地 `context bundle` 组合查询、可自愈错误契约、热冷参考对齐、loopback SSE 事件流、邮箱批处理快捷键、Today 临期视图与缺陷收口。 |
| [2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md) | dsh-mail 独立邮件入口与套件发布方案 | 邮件改为独立 DSH 功能：经 Slot 调研选 `sidebar.footer.action` + `shell.overlay`，`panellist` 仅作未来升级；先给出现状差距、两层“未安装”边界、包内静态说明页（`webServer` 只读路由）、状态机/路由/URL 契约、安全边界、测试与发布矩阵；不要求 IAM 登录，配置/登录仍走终端。 |

## 2026-10

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-10-03-ui-approval-and-eval-packaging.md](2026-10-03-ui-approval-and-eval-packaging.md) | UI 批准闭环与内部评测工具分发实施计划 | CLI 保留为草稿与发送请求入口，预览不再签发 token/handle，批准仅由受保护的 UI 路由写入。 投递只使用 `mail-approval-grants`、`mai… |
