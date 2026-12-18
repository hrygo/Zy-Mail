# Agent-Native 路线执行台账

状态：本轮授权范围已实现并完成本地验收，正在执行最终发行门禁和本地合并。

用户已授权按全部路线持续推进，由主 Agent 安排顺序，子任务使用 `luna_worker`。

## 执行约定

- 主 Agent 负责设计收敛、任务接口、依赖顺序、规格审查、质量审查与最终验证。
- 每个实施任务只交付一个可独立验证的行为；测试、实现、审查、修复完成后才进入依赖任务。
- 子代理只写明确归属文件，不操作真实邮箱、凭据、用户数据库或外部发布。
- 每个阶段分别验收，不把方向稿、复用的旧能力或成功退出码当作功能完成。
- 保留主工作区已有的未提交文档；后续文档整合先比较差异。

## 阶段与完成标准

| 阶段 | 状态 | 交付与验收 |
|---|---|---|
| A 专业邮件模板 | 已完成 | 安全发现、用户覆盖、初始化、Agent CLI 读取、草稿预检和严格 UTF-8 输入校验；保持既有预览/发送链路 |
| B Agent 数据平面 | 已完成 | 外部 Agent 通过结构化 CLI/Skill 使用有边界的 Context Pack、来源引用和可回读领域服务；没有内置 Agent runtime 或调度 |
| C Today 事项 | 已完成 | Situation 的版本化状态、邮件/线程关联、Today 确定性排序和 CLI/WebUI 回读 |
| D KnowledgeEntry | 已完成 | 一次分析保存为可编辑 Direct Analysis 条目；修订、来源引用/按需快照、精确回读和检索均由共享服务处理 |
| E 长期上下文 | 已完成 | 项目/主题 Context、明确 Situation/Knowledge 关联、不可变时间线、版本冲突、CLI/HTTP/WebUI 和本地周期统计 |
| F 工作台整合 | 已完成 | 人类 WebUI 与外部 Agent CLI 使用同一草稿、Situation、知识和 Context 服务；关联可回到精确记录 |
| G 投影与分析增强 | 本期基础完成 | `office_review` 本地周期统计已交付；Context/Situation 的独立外部投影、语义检索和外部自动化留待显式后续任务 |

阶段 B–G 的设计输入来自 2026-09-01 产品方向稿和当前工作区路线图；上表反映本轮已落地的范围，不把未承诺的外部投影、语义检索或 Agent 运行时算作完成。

## 初始证据

- 开发起点：`a833605`，本地 `main` 的 v1.10.0 文档同步提交。
- 基线：`npm run test:all`，Node 1033 项与 WebUI 206 项通过，失败为 0。
- 代码图 generation 为 `2026-08-31T07:23:52Z`；有变化的文件必须以当前源码补证。
- 专业邮件模板设计已有独立文档；联系人优先绑定已进入 main，不再列为待开发。

## 2026-09-05 早期执行记录（历史）

- `c5e1d66`：模板包发现、读取、逐文件覆盖与内置中性模板；`831bcdd`：修复测试默认 home 隔离。
- T1 规格审查先发现默认实例导入早于临时环境设置的问题，修复后复核通过。
- 主 Agent 在 `831bcdd` 回归：Node 1043 项、WebUI 206 项通过；模块导入检查通过。最终生产代码经 diff 核验未再变化，`4da08b8` 的增强边界测试复跑 10/10 通过。完整模板 CLI/HTML 校验及最终 verify 尚未执行。
- 质量审查中的正则末尾换行意见经主 Agent 和实施者实测不成立，审查者撤回；生产表达式保留原状，仅增加边界测试。T1 最终质量结论 Approve。
- 用户要求重新分析面向 Agent 与人类的邮件办公/知识库最佳方案，见 `../specs/design/2026-09-05-mail-office-knowledge-proposal.md`；新的 Today/知识/草稿模型仍只在设计阶段。
- 决策稿已由独立子代理复核，补齐 Today、修订、来源等级和可预测写入方式的产品语义；等待用户决定后续路线，不能把本文视为新模型的实施批准。

## 2026-09-05 模板验收修复（历史）

- 用户授权以 `luna_worker` 执行原子修复；两项确认缺陷分别提交，主 Agent 负责复验。
- `c73ccf0`：发行验收不再要求固定策略版本。内置包校验真实策略和产品配置；中性包通过原始 manifest 校验后，仅在临时解压目录加入合成策略夹具，验收结果明确区分来源。相关测试 22/22 通过。
- `e4befc9`：模板文件严格解码 UTF-8；损坏覆盖文件返回 `EMAIL_TEMPLATE_ENCODING_INVALID`，不静默替换或回退。有效中文、emoji、真实 U+FFFD 与原有 BOM 行为保持，模板测试 13/13 通过。
- 两项修复分别通过独立规格审查和代码质量审查，均为 Approve；质量审查复跑聚焦测试 19/19 通过。
- 模板根目录祖先符号链接意见经契约与实际路径验证撤回：T1 允许根目录 canonicalization，根目录以下仍拒绝符号链接；未扩大为未承诺的路径绑定机制。
- 2026-09-05 10:31 CST，主 Agent 在 `e4befc9` 执行 `npm_config_fetch_timeout=30000 npm run verify`，九项门禁全部通过：Node 1050 项、WebUI 206 项；模块、Skill、行为安全、构建及发行包隔离安装检查均通过。单次下载超时仅作用于本轮测试进程，用于恢复此前停滞的 npm 下载。
- 发行安装实际确认 SQLite、Chromium、Skill 和 loopback WebUI 健康状态；策略来源为 `synthetic-sidecar`，隔离环境已清理。发行制品及 manifest 的五项 SHA-256 校验全部匹配。
- 验证范围为当前 macOS 环境；Windows 发行包已构建，未在 Windows 主机运行安装。可选外部 Agent 路由评估为 `not_run`，不计为已通过。此段记录当时的模板验收边界；后续阶段状态以上表和本轮完成记录为准。

## 2026-09-05 持续实施授权

- 用户明确要求按全部路线持续推进，并指定所有子任务使用 `luna_worker`。
- 采用 `2026-09-05-mail-office-knowledge-proposal.md` 的推荐默认值：CLI 与 WebUI 复用共享领域服务；知识以可编辑完整文档为主；来源默认稳定引用、内容指纹和必要引用片段，仅在需要时固定不可变快照。
- 开发在 `feature/agent-native-office` 上以原子提交进行；不触碰真实邮件、个人配置、用户数据库或外部服务。

## 本轮完成记录

- 以共享领域服务为唯一业务状态：外部 Agent 从 Skill 获得操作方法、经 CLI 调用结构化适配器；人经受保护 loopback WebUI 调用同一服务。Zy-Mail 不新增模型调用、Agent runtime 或调度职责。
- Situation 与 Direct Analysis 已具备版本、幂等、来源和精确回读。邮件/线程仍是原始事实；知识保存默认保留稳定引用、指纹和必要片段，只有明确需要时才固定不可变快照。
- 本地 Mail Draft 已覆盖版本、预览、确认、送达状态和发送后验证；人类工作台与 CLI 使用同一状态机，确认后的实质修改会使批准失效。
- `017-office-contexts` 为追加式迁移：Context 自己拥有 `context_events` 与 `context_audit_events`，不重建既有 `workspace_events`。项目/主题只显式关联 Situation 和 KnowledgeEntry，邮件与线程始终从 Situation 派生。
- `zy-mail topic`、受保护 Context HTTP API、知识工作台 Context 面板和 Context Pack 已接线。Context 详情在 SQL 层限制各关联集合；Context Pack 只读打开当前数据库，并对公开数据再次施加数量、敏感度和私密字段边界。
- 周期 digest 已增加仅本地的 `office_review`。它统计 Context、Situation 和 KnowledgeEntry，外部 Markdown/投影失败不会回滚本地状态。
- 验收修复覆盖：Context Pack 不会写入、迁移或改变 WAL；knowledge sensitivity 以公开枚举输出且异常值失败关闭；关联详情跳到精确对象；前端取消或乱序响应不能显示过期 Context。
- 已完成全量 Node/WebUI 测试、WebUI 构建、命令参考校验和分支 diff 检查；本文档更新后执行的 `npm run verify` 九项门禁全部通过，其中 Node 1334/1334、WebUI 262/262，且生产构建、文档构建、发行包构建和隔离发行包验证均成功。

## 明确延后项

- 不自动将 Context 或 Situation 投影为独立 Obsidian/飞书对象，也不因周期回顾自动发送外部通知。
- 不提供成员、层级、任务分配、按标题自动合并或自动从邮件创建 Context。
- 不引入语义检索、本地模型下载、MCP 业务旁路或内置 Agent 调度；这些需求需要独立产品决策和验收。
