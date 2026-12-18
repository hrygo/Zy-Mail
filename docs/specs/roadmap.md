---
title: Zy-Mail 产品路线图
date: 2026-11-23
status: draft
---

# Zy-Mail 产品路线图

> 核心定位：Zy-Mail 是个人本地邮件数据平面、注意力工作台与外部 Agent 连接层，而非通用 Agent 运行时或通用知识库。

## 一、产品主线与不变边界

Zy-Mail 保持本地单用户架构，WebUI 与 HTTP API 仅绑定 loopback，本地核心状态由 SQLite 承载，所有高风险外发与撤回动作必须经由受保护的 Zy-Mail 界面由人工批准。

```text
原始邮件 / 线程 / 附件（Coremail + 本地 SQLite 事实源）
        ↓
外部 Agent 通过统一 CLI 契约查询、聚合与分析
        ↓
Today 事项：逾期 / 今日 / 临期 / 等待回执 / 跨线程情况
        ↓
KnowledgeEntry：用户明确保存或整理的可追溯派生知识
        ↓
WebUI 实时工作台：批处理、人工批准、复核与按需外部投影
```

三层对象保持严格职责边界：

| 对象 | 定位 | 是否为事实源 | 说明 |
| --- | --- | --- | --- |
| 邮件 / 线程 / 附件 | 第一手事实与证据底座 | 是 | 以原生 SQLite 缓存、全文检索索引与附件文本/图像状态为准 |
| Today 事项 | 运营态注意力模型 | 否 | 聚合 `action_items`、`situations`、外发等待回执与截止日期梯度 |
| KnowledgeEntry | 派生长期知识 | 否 | 用户主动保存或按阈值规则筛选沉淀，必须附带可回链来源 |

## 二、产品版本演进路线

演进顺序遵循“先打通高频日常闭环，再建设纵深追踪与知识能力，最终完成前端架构轻量化”。

| 版本 | 主题定位 | 核心交付物 | 关联规格与方案 |
| --- | --- | --- | --- |
| **v1.20.5** | 补丁收口与模板体验修复 | 更新日志 Markdown 结构化渲染、办公模板选版进度与 Markdown 导入体验优化；收口审批序列并发（`#18`）、附件敏感度口径（`#1`）与 Windows Agent 启动器 Node 回退（`#3`） | [office-email-templates.md](office-email-templates.md) |
| **v1.21** | 日常体验与实证驱动的 Agent 提效 | 意图级组合读取 `zy-mail context bundle` 与自愈型错误契约；loopback SSE 实时事件流（替代 15 秒盲轮询）；收件箱/搜索多选批处理、统一快捷键流与 Today 临期（`upcoming`）视图；收口 `#18` 等高优及存量问题 | [2026-11-23-daily-efficiency-and-v121-plan.md](../plans/2026-11-23-daily-efficiency-and-v121-plan.md) |
| **v1.22** | 外发派单追踪与人机协同闭环 | 外发派单跟踪雷达（`commitment_receipts`、跨线程/代回/联合交付配对、D-7/D-3/D-1 提醒与催办草稿）；行动项完成结果与证据（`#12`）；无线程回执与正文引用表达（`#11`）；草稿修订 Diff 对比、多场景签名与自定义模板库 | [outbound-commitment-tracking.md](outbound-commitment-tracking.md) |
| **v1.23** | 知识域纵深与多模态附件桥接 | 知识域四步轨道（`#7` 别名归一化 → `#9` 中立导出契约 → `#8` 引用片段核验 → `#10` 确定性主题综述）；区分旧版 `.doc`/`.xls` 与加密/扫描件 PDF 状态（`#16`）；受控本地 PDF 页图像桥接（`attachment render-pages`） | [knowledge-track-scheduling.md](knowledge-track-scheduling.md) |
| **v2.0** | 轻量化架构与周期回顾工作台 | WebUI 路由级代码分包与大文件模块化拆分；全局命令面板（`⌘K`）、完整深色模式与列表密度切换；周期回顾（周报/月报）工作台；联系人与主题 360° 上下文侧栏 | [weekly-digest.md](weekly-digest.md) |

### v1.20.5：体验修复与高优稳定性缺陷

- 完成更新公告查看全部时的完整 Markdown 渲染及模板写信面板选版、引导与 Markdown 导入交互对齐。
- 修复高并发/极短间隔场景下同毫秒审批计数漏报（`#18`）、托管附件导入敏感度回执一致性（`#1`）与 Windows Agent 启动脚本 Node 探测回退（`#3`）。

### v1.21：高频日常工作流优化与 Agent 提效

第一阶段优先解决每天都会触达的摩擦，细节与验证门槛见 [`2026-11-23-daily-efficiency-and-v121-plan.md`](../plans/2026-11-23-daily-efficiency-and-v121-plan.md)。

- **实证驱动的 Agent 提效**：以减少端到端对话轮次、消除盲目重试和保持 Prompt Cache 前缀稳定为主导目标，反对仅以缩减帮助/Skill 字符数代替效率衡量。提供组合读取原语 `zy-mail context bundle`，补齐高频失败场景下的 `retryable` 与 `next_action` 修复指令，并在固定日常场景上以成功率、总轮次、总耗时及分项 token 做配对回归评测。
- **WebUI 实时事件流**：新增受 LocalSession 与 Host/Origin 校验保护的 `GET /api/events` SSE 通道推送轻量数据变更脉冲，失效或断链时自动降级回 `/api/health` 轮询。
- **每日收件、搜索与工作台人体工学**：为收件箱与搜索列表提供多选批处理（已读、已处理、垃圾邮件）及统一焦点快捷键，同时在 Today 工作台补充 D-3/D-1 临期待办投影。
- **存量 Issue 清理**：核实并闭环 `#2`、`#4`、`#13`、`#15`、`#17`、`#19` 的升级、迁移与宿主加载验证。

### v1.22：外发派单追踪与人机协同

- **外发派单闭环**：围绕 [`outbound-commitment-tracking.md`](outbound-commitment-tracking.md)，在 SQLite 引入最小化的 `commitment_receipts` 追踪结构，支持按收件人逐条配对直回、组员代回（待人工确权）与联合交付拆分，并以“全部责任方关闭”作为整体结案门禁；只生成催办草稿，不越权自动发信。
- **待办与线程关联补完**：支持查询行动项的完成结果与支撑证据（`#12`），以及表达无标准邮件头的回执和正文引文历史（`#11`）。
- **人机协同写信增强**：提供草稿修订版本对比（Diff 视图），直观区分 Agent 起草、用户修改与预览锁定边界；支持多场景签名切换与本地自定义模板维护。

### v1.23：知识域纵深与多模态附件桥接

- **知识域四步轨道**：严格按 [`knowledge-track-scheduling.md`](knowledge-track-scheduling.md) 顺序实施，先构建共享别名归一化（`#7`），再基于同一归一化函数提供可移植中立导出契约（`#9`），补齐结论引用片段与快照一致性核验（`#8`），最后提供无 LLM 参与的确定性主题综述（`#10`）。
- **附件解析分级与视觉页桥接**：细化附件解析错误与 `text_state` 分级，明确区分旧版二进制 Office（`.doc`/`.xls`）、口令保护文件与纯图片扫描 PDF（`#16`）；提供受页预算与沙箱路径约束的 `attachment render-pages` 能力，输出安全缩略页图供多模态 Agent 直接识别印章、表格与手写批注。

### v2.0：架构轻量化与周期决策

- **WebUI 模块化与分包**：对首屏单包进行路由级懒加载拆包，并将超大前端组件（如 `ComposeMailView`、`MailDraftsPanel`）与全局样式按功能域拆解，降低首屏加载耗时与维护复杂度。
- **高级桌面级交互**：引入全局命令面板（`⌘K`）、完整深色模式（Deep/Light Token 体系完善）与列表紧凑/舒适密度切换。
- **周期回顾与 360° 上下文**：落盘并前端化 [`weekly-digest.md`](weekly-digest.md) 的只读周/月回顾面板；在阅读或检索上下文中提供联系人/项目维度的历史邮件与关联知识侧栏。

## 三、核心规范映射

| 领域 | 权威规范 / 执行入口 | 覆盖范围 |
| --- | --- | --- |
| 邮件与待办生命周期 | [`../MAIL_ACTION_LIFECYCLE.md`](../MAIL_ACTION_LIFECYCLE.md) | 邮件分类、待办推进与人类决策语义 |
| 发送批准与安全边界 | [`agent-send-approval-boundary-v2.md`](agent-send-approval-boundary-v2.md) | 两回合草稿预览、UI 批准、内容修订失效与遗留入口矩阵 |
| DSH 宿主适配边界 | [`dsh-mail-host-surface.md`](dsh-mail-host-surface.md) | 胶囊/面板/工具/Skill 四类入口、斜杠命令零注册与安装状态 |
| 日报与 FinOps 策略 | [`mail-value-finops.md`](mail-value-finops.md) | v2 签名流水线、待办准入、知识去重配额与可选 Hindsight |
| Agent Skill 效率工程 | [`agent-skills-execution-efficiency-plan.md`](agent-skills-execution-efficiency-plan.md) | 统一指令路由、确定性交接、同 run 恢复与配对评测基础 |
| 外发派单追踪 | [`outbound-commitment-tracking.md`](outbound-commitment-tracking.md) | outbound 派单、按人回执配对与 D-7/D-3/D-1 提醒梯 |
| 知识域独立轨道 | [`knowledge-track-scheduling.md`](knowledge-track-scheduling.md) | `#7`、`#9`、`#8`、`#10` 的硬依赖关系与回归边界 |
| 周期回顾 | [`weekly-digest.md`](weekly-digest.md) | 只读周期统计 JSON 与 Markdown 投影 |

## 四、明确不纳入路线的方向

为守住单用户本地工作台与外部 Agent 连接层的定位，以下方向长期排除在产品路线之外：

- **强制资源化**：不要求把所有邮件先复制为 Workspace Resource 才可检索或分析。
- **全量强制审校**：不要求交互式保存的每条 Agent 分析先经 Candidate 排队审核。
- **替代邮件事实检索**：不用 Workspace 语义表取代邮件 SQLite 数据库与 FTS 全文检索。
- **内置大模型运行时**：不在 Zy-Mail 内部内置 Agent runtime、模型网关或多 Agent 编排器。
- **AI 取代兜底规则**：不用模型推断取代确定性 P0/P1/P2 优先级规则与同步/线程结构约束。
- **外部载体反向支配闭环**：不以 Obsidian 回流或飞书卡片作为个人邮件处置的前置步骤。
- **重型企业权限系统**：不建设多租户、逐 Agent ACL 或分布式调度系统。
- **唯字节压缩 KPI**：不以单命令载荷字节数或 Skill 行数缩减作为 Agent 效率的独立目标，拒绝通过剥离关键参数约束、分页边界或自愈错误提示来“美化”静态体积指标。

## 五、路线完成标准

各阶段演进以不破坏既有同步、线程聚合、草稿预览/批准与本地隔离边界为前提，端到端达成以下产品闭环：

1. 外部 Agent 能在极少对话轮次内拿到准确且带证据边界的邮件、线程、附件及关联知识上下文，并在遇到非法参数或范围歧义时一轮内获得可执行修复指引。
2. 用户在 WebUI 中能够实时感知新邮件与草稿/投递状态变化，高效率完成批量清理、快捷键处置、派单回执跟踪与草稿修订审查。
3. 长期沉淀的知识条目标注稳定来源与别名覆盖，多模态附件与扫描件可被外部 Agent 直接读取利用，而核心前端保持轻快可维护。
