# Reports 索引

验收、审计与评测报告：记录某一时刻的实测结论。落点与命名规范见 [`../README.md`](../README.md)。

**结论不随时间自动更新**，复用前须重新核验；本目录不进源码包（`build-release.js` 的 `SOURCE_EXCLUDED_PREFIXES` 排除 `docs/reports/`）。

共 47 份报告 + 7 组证据。

| 文件 | 标题 | 要点 |
|------|------|------|
| [2026-12-23-native-desktop-t10-acceptance.md](2026-12-23-native-desktop-t10-acceptance.md) | 小原 Mail 原生桌面能力 T10 双端验收 | macOS / Windows V1–V8：后台事件→通知/徽标链路、DND/隐私、NSIS currentUser 与 HKCU 协议；记录 #117 启动 panic 与 Windows 编译修复及未覆盖项。 |
| [2026-11-25-release-install-journey-review/consolidated_review_report.md](2026-11-25-release-install-journey-review/consolidated_review_report.md) | Zy-Mail 发布与用户旅程 Goldfish 复核 | 五阶段审查追溯、最佳实践依据、晋级前后验收、Folib 离线接力、Windows 整链策略及恢复边界。 |
| [2026-11-23-daily-receipt-recovery/cost-and-host-output-limits.md](2026-11-23-daily-receipt-recovery/cost-and-host-output-limits.md) | 日报 703 秒运行的成本归因与宿主输出上限实测 | 复核失败链；推理 433.9s、命令参数生成 174.4s、工具 7.05s；单次输出上限 10,000 token，52,671 字节单页会被截断，32 KiB 两页可完整交付。 |
| [2026-11-23-daily-receipt-recovery/goldfish_review_report.md](2026-11-23-daily-receipt-recovery/goldfish_review_report.md) | 日报回执会话方案 EGM 审查与优化报告 | 记录原生 Goldfish 额度限制、独立替代审查、8 项设计修正、5 项驳斥意见和宿主 64 KiB 等实施前验证风险。 |
| [2026-11-21-mail-journey-linkage-ux.md](2026-11-21-mail-journey-linkage-ux.md) | 邮件联动旅程与模板实装验证 | 详情/会话入口、搜索/今日/草稿往返、投递定位与原记录核验、审批交接、HTML/Markdown 真实预览与统一 token。 |
| [2026-11-21-ux-design-kit-implementation.md](2026-11-21-ux-design-kit-implementation.md) | UX 设计规范落地：设计层、状态派生与模块接入 | 吸收设计规范的 token 分层与双主题，新增 18 态更新派生并统一 Header 与详情口径，三个模块进入设计作用域；模块信息架构重构列入下一批。 |
| [2026-11-21-compose-drafts-ux.md](2026-11-21-compose-drafts-ux.md) | 写邮件与草稿体验优化 | 保存与导航保护、新建/恢复分离、草稿状态与清理、统一 token；源码验证与运行态验收分别记录。 |
| [2026-11-21-release-1.20.1-retrospective.md](2026-11-21-release-1.20.1-retrospective.md) | Zy-Mail 1.20.1 发布复盘 | MegaCube `dev` 晋级至 1.20.1，六项原生验收与 17 项门禁通过；固化单文件启动闭包、Windows 场景隔离、标签来源和清理要求。 |
| [2026-11-20-static-launcher-egm-review.md](2026-11-20-static-launcher-egm-review.md) | 固定一键安装脚本与 MegaCube 发版方案审查 | 推荐复用受管分发的脚本原件，补齐原样脚本与签名候选的晋级前兼容性门禁。 |
| [2026-11-20-single-file-install-acceptance.md](2026-11-20-single-file-install-acceptance.md) | 单文件在线安装验收 | macOS 隔离目录与 PD Windows 使用各自的单脚本从隔离源匿名取包并验签，完成续装，在线 Doctor 均就绪。 |
| [2026-11-20-legacy-archive-agent-migration.md](2026-11-20-legacy-archive-agent-migration.md) | 窗口外旧版归档安装与 Agent 迁移验收 | 1.17.14 先备份再从 MegaCube 安装 1.19.7，macOS 隔离迁移对账两封邮件及附件，在线 Doctor 就绪，原备份保留。 |
| [2026-11-20-coremail-tls-closure.md](2026-11-20-coremail-tls-closure.md) | Coremail TLS 握手重置结项 | OpenSSL 动态库版本对照、1.19.5 公网回读验签、本机真实在线升级与邮箱和工作台验收。 |
| [2026-11-10-mcp-retirement-acceptance.md](2026-11-10-mcp-retirement-acceptance.md) | MCP 退役与 CLI 单入口验收 | Node 全量、文档 23/23、安装探针 9/9、`npm pack` 无退役资产；真实只读任务 6 次调用 0.7s / 18.3KB 完成定位→正文→附件→先例→待办→先例上下文，两处附件 `raw_only` 与 `id`/`email_id` 命名不一致如实记录；未执行真实发送与安装态升级实测。 |
| [2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md) | DSH 邮件入口与 dsh-mail 实施验收 | 134/134 dsh-mail、138/138 根插件、323/323 Node、15/15 CI 与 test:all 2/2 通过；复审修复认证状态、Client URL/错误、忙碌关闭与完整 runtime 复用；pack 含 Client 与静态说明页。临时 profile 实屏已通过入口、API、说明页、SETUP 面板与键盘验收；临时 HOME 已通过真实 payload 安装与复用；当前 profile、真实登录与三平台服务未执行，不称发布完成。 |
| [2026-11-05-hindsight-activation.md](2026-11-05-hindsight-activation.md) | Hindsight 本机启用验收 | 独立安装态 1.18.7 与邮件专用 bank 已启用；召回、后台 worker、增量起点及活体资源通过；原始证据和历史回填关闭，整体 onboarding 仍有既有自动化登记提示。 |
| [2026-11-05-mail-value-finops-implementation.md](2026-11-05-mail-value-finops-implementation.md) | 邮件任务、知识与可选 Hindsight 实施报告 | C1–B5/H1–H3 源码完成；隔离功能、UI 与契约验证通过，5 项审查问题修复；H4 关闭，安装态未更新。 |
| [2026-10-03-knowledge-v2/implementation-report.md](2026-10-03-knowledge-v2/implementation-report.md) | 知识模块 V2 实施完成报告（T31） | 38 → 7 张知识表重构，T00–T31 全部通过并合入主干；门禁逐条记录在配套 `acceptance.json`。真实用户库迁移在该时点未执行，与工程完成是两个独立状态 |
| [2026-10-03-knowledge-v2/performance.md](2026-10-03-knowledge-v2/performance.md) | 知识模块 V2 性能基准 | T28 提交的 10k 标准集基准与对照，供 S77/S78 预算核对 |
| [2026-10-03-knowledge-v2/release-checklist.md](2026-10-03-knowledge-v2/release-checklist.md) | 知识模块 V2 发布检查单 | 12 条发布门禁的逐条命令与真实退出码；验收表由 `scripts/knowledge-v2/acceptance.js` 从产物推导 |
| [2026-10-06-local-ci-and-release-1.18.3.md](2026-10-06-local-ci-and-release-1.18.3.md) | 主干发布、本机安装与本地 CI 优化验收（1.18.3） | 已合并 main，本机升级并核对最新知识 UI；保留 1.17.14 桥接包。日常 CI 137.34 秒、15/15 通过；升级来源矩阵 33/33，末项验收断言修复后同包复验通过。核心及邮箱就绪，既有自动化待办仍在。 |
| [2026-10-06-test-efficiency.md](2026-10-06-test-efficiency.md) | 完整测试与发布验收提速 | 最终完整 `npm run verify` 200.05 秒、17/17 通过，仍比 3 分钟目标多约 20 秒；完整 Node + WebUI 测试阶段 119.79 秒，分别通过 2485/2485 与 600/600，知识专项 512/512。同包升级矩阵由 327.35 秒降至 78.51 秒（33/33，缩短约 76%）；最终默认 6 个独立进程。无测试成功缓存，未重装应用或覆盖发行制品。 |
| [2026-10-06-release-upgrade-window-acceptance.md](2026-10-06-release-upgrade-window-acceptance.md) | 发布升级窗口验收报告（1.18.2） | 32 来源变体实际包矩阵 32/32、本机小型冒烟 4/4、`npm run verify` 17/17 全绿；三平台其余 smoke 由 CI 覆盖，缺项不称正式发布就绪；10k 复用历史证据，本次不重跑。 |
| [2026-10-05-117x-migration-findings.md](2026-10-05-117x-migration-findings.md) | 1.17.x 实库迁移差异与处理 | 真实 1.17.14 实库（101 张表）与方案基线（83 张表）差异逐项处置：邮件派生索引重建、废弃知识索引退役、`oab_contacts` 辅助表随迁移保留、引用层引用物化、`mail_draft` 操作族映射、核心表装载顺序。相同快照先跑通 plan 到 rehearse，随后对生产库执行完整 Phase A–F 切换并复核；切换后发现的知识详情读不出（记账字段超读取契约、历史内容超单次上限）改由读取投影与分页裁剪修复，迁移验收新增逐条试读兜底，只读启动缺陷也已修复并补回归。 |
| [2026-09-28-unified-mail-search-acceptance.md](2026-09-28-unified-mail-search-acceptance.md) | 统一邮件搜索优化验收报告 | 方案列出的 18 项验收均已实现并有自动化或实屏证据。A 批提交 ，B 批 ，C 批 ，D 批为本报告所在提交。搜索继续使用现有 SQLite FTS5/LIKE 与 `/ap… |
| [2026-09-28-unified-mail-search-performance.md](2026-09-28-unified-mail-search-performance.md) | 统一邮件搜索性能报告 | 在 1 万和 5 万封合成邮件上，默认 FTS 连续匹配、显式全部词 FTS 和结构化收件人筛选的查询端 p95 均低于提案的 300ms 目标。Playwright 实屏提交… |
| [2026-09-28-unified-mail-search-rollback.md](2026-09-28-unified-mail-search-rollback.md) | 统一邮件搜索优化回退方案 | 重建只替换派生索引。不得删除 `mail.db`、附件目录或事实表来“修复”索引问题。 |
| [2026-10-03-agent-contract-release-1.17.12.md](2026-10-03-agent-contract-release-1.17.12.md) | Agent 操作契约发布与本机安装 | Skill、CLI 帮助、输入字段说明与 MCP 指南描述当前能力、参数、授权条件、结果和恢复操作。 研发追踪编号、改写阶段、历史载荷测量和过时批准机制已退出这些操作材料。 协… |
| [2026-10-03-dependency-remediation.md](2026-10-03-dependency-remediation.md) | 生产依赖修复报告 | `npm audit --omit=dev`：**high 4 / moderate 1 / critical 0**，退出码 1。 |
| [2026-10-03-docker-cross-platform-acceptance.md](2026-10-03-docker-cross-platform-acceptance.md) | Docker 跨平台验收收口 | 各组失败和取消均为 0。唯一允许跳过的用例是 `macOS keepalive install waits for launchd bootout to finish`：它明确… |
| [2026-10-03-eval-closure-acceptance.md](2026-10-03-eval-closure-acceptance.md) | 接手整改补充审查与当前验收 | 清单、嵌套与 SQLite 诊断修复后的 Node 22 定向回归 247/247 通过。随后最低版本全量复跑发现 包装检查缺陷，修后全量 2275/2275 通过；继续核验 … |
| [2026-10-03-local-data-restoration-acceptance.md](2026-10-03-local-data-restoration-acceptance.md) | 本机数据备份、测试与恢复验收 | 完整备份、两套本地测试及原数据恢复完成。Node22.16.0和Node24.21.0各通过15项检查， 共30项；真实发送为0。恢复后3172个文件的内容哈希与POSIX权限… |
| [2026-10-03-production-agent-optimization-acceptance.md](2026-10-03-production-agent-optimization-acceptance.md) | 生产 Agent 入口优化验收 | 精简 Skill 与 CLI/MCP 指导：CLI 主文由 180 行减至 156 行，MCP 由 139 行减至 120 行。删除重复路径和过程叙述，明确终态回执、独立操作的… |
| [2026-10-03-project-takeover-review.md](2026-10-03-project-takeover-review.md) | Zy-Mail 接手审查与后续工作建议 | 本次交付是审查和实施建议，不是已批准的产品决策。未修改产品源码、既有 issue、配置、邮件数据或运行服务；未运行付费模型评测、真实发送、安装、迁移和发布。 |
| [2026-10-03-release-1.17.11-local-install.md](2026-10-03-release-1.17.11-local-install.md) | Zy-Mail 1.17.11 本地发行与安装验收 | CLI 已升级到 `zy-mail v1.17.11`；WebUI 注册、启用、运行和健康检查全部通过，Coremail Session 在线验证通过。 安装器最终退出码为0，… |
| [2026-10-03-release-1.17.13-local-install.md](2026-10-03-release-1.17.13-local-install.md) | Zy-Mail 1.17.13 本地发行与安装验收 | 五条校验和与三处内嵌身份一致。源码包纳入分发的 1023 个 tracked 普通文件逐字节匹配固定提交； 另外 211 个 tracked 路径按既有源码分发规则排除，不能把… |
| [2026-10-03-release-1.17.14-local-install.md](2026-10-03-release-1.17.14-local-install.md) | 1.17.14 MCP 读取边界修复与本地安装验收 | 本次修复已本地发行、安装并验证。记录采用 UTC 时间，精确核验时间与原始证据索引见 [同名 JSON](2026-10-03-release-1.17.14-local-in… |
| [2026-10-03-release-acceptance.md](2026-10-03-release-acceptance.md) | U9 发行验收报告 | 首轮门禁在**第 8 步失败**，两个缺陷均已修复（提交 ）。经 git 证明**与本轮整改无关**：`git diff e509c2d..HEAD -- src/ scrip… |
| [2026-10-03-release-source-provenance-acceptance.md](2026-10-03-release-source-provenance-acceptance.md) | 发布源码来源校验验收 | 此前打包器从 `git rev-parse HEAD` 取来源标记，但直接复制工作区内容。实际回归 在独立 clone 修改已提交的 schema 文件，旧实现仍成功打包，并替… |
| [2026-10-03-takeover-completion-audit.md](2026-10-03-takeover-completion-audit.md) | 接手整改完成情况审计 | 四个容器均为 `network=none`、无主机挂载，HOME、CODEX_HOME、ZYMAIL_HOME 与 npm 配置均隔离。 源码归档 SHA256 为 ，运行前确… |
| [2026-10-03-takeover-remediation-delivery.md](2026-10-03-takeover-remediation-delivery.md) | Zy-Mail 接手整改交付报告 | 本文只汇总**已发生的**结果与**已实测**的证据。未实施项、未验证项按原样列出，不折算为完成。 |
| [2026-10-03-ui-approval-delivery.md](2026-10-03-ui-approval-delivery.md) | UI 人工批准与内部评测分发交付记录 | CLI 保留为草稿内容及投递请求入口，批准只经已有受保护的 UI 审阅路由。 preview 不签发 token/handle，send 用已批准请求 ID 与稳定幂等键进入共… |

## 报告原始数据（配套 JSON）

与同名 `.md` 报告配套的机读结论，字段口径以报告正文为准。

| 文件 | 对应报告 |
|------|----------|
| [2026-10-03-agent-contract-release-1.17.12.json](2026-10-03-agent-contract-release-1.17.12.json) | 2026-10-03-agent-contract-release-1.17.12.md |
| [2026-10-03-docker-cross-platform-acceptance.json](2026-10-03-docker-cross-platform-acceptance.json) | 2026-10-03-docker-cross-platform-acceptance.md |
| [2026-10-03-eval-closure-acceptance.json](2026-10-03-eval-closure-acceptance.json) | 2026-10-03-eval-closure-acceptance.md |
| [2026-10-03-local-data-restoration-acceptance.json](2026-10-03-local-data-restoration-acceptance.json) | 2026-10-03-local-data-restoration-acceptance.md |
| [2026-10-03-production-agent-optimization-acceptance.json](2026-10-03-production-agent-optimization-acceptance.json) | 2026-10-03-production-agent-optimization-acceptance.md |
| [2026-10-03-release-1.17.11-local-install.json](2026-10-03-release-1.17.11-local-install.json) | 2026-10-03-release-1.17.11-local-install.md |
| [2026-10-03-release-1.17.13-local-install.json](2026-10-03-release-1.17.13-local-install.json) | 2026-10-03-release-1.17.13-local-install.md |
| [2026-10-03-release-1.17.14-local-install.json](2026-10-03-release-1.17.14-local-install.json) | 2026-10-03-release-1.17.14-local-install.md |
| [2026-10-03-release-source-provenance-acceptance.json](2026-10-03-release-source-provenance-acceptance.json) | 2026-10-03-release-source-provenance-acceptance.md |
| [2026-10-03-takeover-completion-audit.json](2026-10-03-takeover-completion-audit.json) | 2026-10-03-takeover-completion-audit.md |
| [2026-10-03-ui-approval-acceptance.json](2026-10-03-ui-approval-acceptance.json) | 2026-10-03-ui-approval-delivery.md（文件名与报告不同名） |

## 证据（evidence/）

报告的原始数据与可复现脚本，按 `<日期>-<主题>/` 分组。

| 目录 | 内容 |
|------|------|
| [2026-09-28-search-ui/](evidence/2026-09-28-search-ui/) | 15 张 UI 验证截图、4 份 JSON 数据（2251KB） |
| [2026-09-30-agent-efficiency-review/](evidence/2026-09-30-agent-efficiency-review/) | 1 份 JSON 数据（24KB） |
| [2026-10-01-mcp-capability-payload/](evidence/2026-10-01-mcp-capability-payload/) | 3 个复现脚本、说明文档（21KB） |
| [2026-10-03-eval-closure/](evidence/2026-10-03-eval-closure/) | 1 个复现脚本（10KB） |
| [2026-10-03-knowledge-v2/](evidence/2026-10-03-knowledge-v2/) | T00–T31 逐任务 `result.json`、验收表、门禁运行记录与场景覆盖（236KB）；原 `artifacts/knowledge-v2/`，2026-10-06 按 `docs/README.md` 归并入本目录 |
| [2026-11-05-mail-value-finops/](evidence/2026-11-05-mail-value-finops/) | 逐文件隔离功能计数、UI/契约/文档检查和独立审查结果；不含邮件正文、凭据或性能基准。 |
| [2026-11-05-hindsight-activation/](evidence/2026-11-05-hindsight-activation/) | 本机安装、能力、召回、后台 worker、预算及配置保留的脱敏验收摘要。 |
