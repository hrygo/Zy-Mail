# 项目/主题上下文与周期回顾实施计划

状态：已授权，按顺序实施。规格为 [context-and-projections-design](../specs/design/2026-09-05-context-and-projections-design.md)。

所有任务只使用临时本地 SQLite、假对象存储或受控临时输出；不得读取真实邮箱、凭据、用户数据库或发出外部消息。主 Agent 保留接口收敛、冲突处理、最终审查和完整验证责任。

## 任务 1：迁移与 Context 领域服务

**归属文件**：`src/db/migrations/definitions.js`、`src/workspace/contexts.js`、`test/context-migration.test.js`、`test/workspace-contexts.test.js`。

实现迁移 `017-office-contexts`、严格 ID/输入校验、事务型 create/revise/link/unlink、CAS、幂等、不可变事件、派生详情和分页读取。复用 `situations`、`knowledge_entries`、`workspace_events`，不复制邮件或知识内容。

验收：迁移幂等、旧数据不变；每种失败在任何写入前失败或整笔回滚；同请求重放稳定、冲突不覆盖；邮件/线程证据只来自 Situation；事件不可变；读操作无副作用。

## 任务 2：本地 CLI 与能力目录

**归属文件**：`scripts/pipeline/topics.js`、`src/cli/command-catalog.js`、`bin/zy-mail.js`、`test/topics-cli.test.js`、生成的 `skill/references/command-reference.md`。

实现 `zy-mail topic` 的 list/show/timeline/create/revise/link/unlink。输入文件安全读取，所有本地写入使用统一 envelope；catalog 正确标注 `READ_LOCAL` / `WRITE_LOCAL`，不与现有 `zy-mail context` 冲突。

验收：未知参数、非法 ID、越界输入和未知字段在打开数据库前或写入前失败；CLI 结果能回读同一 Context/version；无 `ApiSession`、浏览器或网络副作用；命令参考生成检查通过。

## 任务 3：受保护 HTTP、契约和 Context Pack

**归属文件**：`src/webui/routes/contexts.js`、`src/webui/server.js`、`src/webui/routes/workspace.js`（仅注册或共用 guard）、`src/workspace/context-pack.js`、`contracts/workspace-api-v1.openapi.json`、`test/context-routes.test.js`、`test/context-pack.test.js`、`test/workspace-contracts.test.js`。

路由只适配领域服务，重用 LocalSession/Host/same-origin/JSON guard；Context Pack 追加显式 `context_id`，有硬性条数和字符预算。OpenAPI 定义强 DTO 和敏感字段排除。

验收：GET/POST/PATCH/link/unlink 均有认证与 mutation 保护；体、query、header 或 ID 不合法不触发写入；Context Pack 不隐式搜索或远端读取；API、CLI 与领域服务读回一致；合同测试拒绝敏感字段。

## 任务 4：人类工作台入口

**归属文件**：`webui/src/workspace/types.ts`、`webui/src/workspace/api.ts`、`webui/src/workspace/ContextPanel.tsx`、对应 `.test.tsx`、`webui/src/workspace/KnowledgeWorkbench.tsx`、`webui/src/index.css`。

在既有知识工作台增加非一级的 Context 详情入口：列表、创建/修订、显式关联/解除关联、版本冲突提示、事项/知识跳转和只读时间线。令牌、路径、邮件正文和任何直接 shell 调用不得进入界面。

验收：同源 API 调用、错误可见、CAS 冲突不会覆盖；链接后详情立即更新；时间线稳定；长列表可滚动；组件测试覆盖创建、冲突和链接/解除链接。

## 任务 5：周期回顾的新对象统计

**归属文件**：`scripts/pipeline/digest-summary.js`、`test/digest-summary.test.js`，必要时仅更新现有 CLI catalog/命令参考。

为 JSON 和 Markdown 加 `office_review`，只统计 Context、Situation 和 KnowledgeEntry 的数量/状态/时间范围。写 Markdown 前完成所有本地读取；失败时不改变任何领域表或外部状态。

验收：固定时钟/fixture 下统计、排序和 Markdown 均确定；`--json-only` 不写 Markdown；输出失败不回滚或篡改领域数据；不触发飞书、Coremail、浏览器或 Obsidian 投影服务。

## 任务 6：集成、审查和发布门禁

新增或扩展临时 DB 集成场景，验证“事项 + 直接知识 + Context + Context Pack + HTTP + 周期 review”。随后运行聚焦测试、`npm run test:all`、`npm run webui:test`、`npm run webui:build`、`npm run verify`，进行独立代码审查，修复全部验收问题后才合并。
