# Reports 索引

验收、审计与评测报告：记录某一时刻的实测结论。落点与命名规范见 [`../README.md`](../README.md)。

**结论不随时间自动更新**，复用前须重新核验；本目录不进源码包（`build-release.js` 的 `SOURCE_EXCLUDED_PREFIXES` 排除 `docs/reports/`）。

共 8 份报告 + 3 组证据。

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-12-23-native-desktop-t10-acceptance.md](2026-12-23-native-desktop-t10-acceptance.md) | 小原 Mail 原生桌面能力 T10 双端验收 | macOS / Windows V1–V8：后台事件→通知/徽标链路、DND/隐私、NSIS currentUser 与 HKCU 协议；记录 #117 启动 panic 与 Windows 编译修复及未覆盖项。 |
| [2026-11-21-mail-journey-linkage-ux.md](2026-11-21-mail-journey-linkage-ux.md) | 邮件联动旅程与模板实装验证 | 详情/会话入口、搜索/今日/草稿往返、投递定位与原记录核验、审批交接、HTML/Markdown 真实预览与统一 token。 |
| [2026-11-21-ux-design-kit-implementation.md](2026-11-21-ux-design-kit-implementation.md) | UX 设计规范落地：设计层、状态派生与模块接入 | 吸收设计规范的 token 分层与双主题，新增 18 态更新派生并统一 Header 与详情口径，三个模块进入设计作用域；模块信息架构重构列入下一批。 |
| [2026-11-21-compose-drafts-ux.md](2026-11-21-compose-drafts-ux.md) | 写邮件与草稿体验优化 | 保存与导航保护、新建/恢复分离、草稿状态与清理、统一 token；源码验证与运行态验收分别记录。 |
| [2026-11-05-mail-value-finops-implementation.md](2026-11-05-mail-value-finops-implementation.md) | 邮件任务、知识与可选 Hindsight 实施报告 | C1–B5/H1–H3 源码完成；隔离功能、UI 与契约验证通过，5 项审查问题修复；H4 关闭，安装态未更新。 |
| [2026-10-03-knowledge-v2/implementation-report.md](2026-10-03-knowledge-v2/implementation-report.md) | 知识模块 V2 实施完成报告（T31） | 38 → 7 张知识表重构，T00–T31 全部通过并合入主干；门禁逐条记录在配套 `acceptance.json`。真实用户库迁移在该时点未执行，与工程完成是两个独立状态 |
| [2026-10-03-knowledge-v2/performance.md](2026-10-03-knowledge-v2/performance.md) | 知识模块 V2 性能基准 | T28 提交的 10k 标准集基准与对照，供 S77/S78 预算核对 |
| [2026-10-03-knowledge-v2/release-checklist.md](2026-10-03-knowledge-v2/release-checklist.md) | 知识模块 V2 发布检查单 | 12 条发布门禁的逐条命令与真实退出码；验收表由 `scripts/knowledge-v2/acceptance.js` 从产物推导 |

## 证据（evidence/）

报告的原始数据与可复现脚本，按 `<日期>-<主题>/` 分组。

| 目录 | 内容 |
|------|------|
| [2026-09-28-search-ui/](evidence/2026-09-28-search-ui/) | 15 张 UI 验证截图、4 份 JSON 数据（2251KB） |
| [2026-10-03-knowledge-v2/](evidence/2026-10-03-knowledge-v2/) | T00–T31 逐任务 `result.json`、验收表、门禁运行记录与场景覆盖（236KB）；原 `artifacts/knowledge-v2/`，2026-10-06 按 `docs/README.md` 归并入本目录 |
| [2026-11-05-mail-value-finops/](evidence/2026-11-05-mail-value-finops/) | 逐文件隔离功能计数、UI/契约/文档检查和独立审查结果；不含邮件正文、凭据或性能基准。 |
