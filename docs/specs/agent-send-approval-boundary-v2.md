---
title: Agent 发送批准边界 v2
date: 2026-10-03
status: approved
---

# Agent 发送批准边界 v2

用户已决定：发送要求 UI 批准；CLI 保留入口。此前「人类终端布尔参数仍可发送、token 同时写证据」
建议已由本规格替代。实现计划见
[UI 批准与分发计划](../plans/2026-10-03-ui-approval-and-eval-packaging.md)。
核验日期 2026-10-03；本文区分目标契约与实测证据，不宣称任意本机进程无法伪造真人。

## 1. 问题与根因

此前 CLI preview 返回 handle、send 自行确认；遗留 send 存在布尔许可和文件 token，
批准与投递有重复实现。上述机制可以证明请求持有凭据，不能证明用户审阅当前修订。
按输出格式识别 Agent 会留下取消 `--agent-json` 的旁路。原调查及代码行号保存在 Git 历史，
不作为当前运行契约。

## 2. 目标行为

- CLI/MCP 可创建、修订、预览和消费已批准请求，不提供批准命令，也不签发发送凭据。
- 批准只经已有受保护 UI 审阅路由，核对同一 draft/revision/content hash/policy fingerprint。
- 预览返回 pending、approval_request_id、过期时间和 review_path；ID 仅用于定位。
- 用户批准后，CLI send 须提供 draft_id、actor、approval_request_id 和稳定 request_id。
- token/handle/approved/confirm/force 参数不能批准；JSON 输出模式只影响序列化。
- UI 中用户直接撰写的人工发送沿用受保护的人工作业路径。未启动 UI 时停在草稿，
  不降级为旧凭据发送。聊天确认不能代替 UI 批准。

## 3. 共享状态与调用链

`mail-draft-workflow` 组装现有 approval、grants、attempts 和 delivery 服务。
CLI 与 MCP 均消费 `sendAuthorizedDraft()`，不另写远端投递与回读验证实现。
请求 purpose 分为 `mcp_send` / `cli_send`；重放键还绑定 purpose，不能跨用途复用。

预览同键重放不延长有效期；新修订、内容、目标、收件人、附件或策略变化导致批准失效。
过期、撤销、拒绝、actor 不匹配均不能创建投递 attempt。
并发发送以数据库状态和唯一约束至多消费一次；回执未知保留同一 attempt，重放不再次调用 transport。

## 4. 遗留内容适配

`zy-mail send` 保留 to/cc/bcc/subject/body/json/input/reply-to/mode/attach 内容输入，
调用 `prepareDraft` 导入附件和创建草稿，再创建 UI 批准请求，返回 `APPROVAL_PENDING`。
本地附件须遵循配置导入目录。请求幂等键导出批准子键，重复内容入口复用草稿。
旧 `--approved`、`--approval-token`、`--force` 返回 `UI_APPROVAL_REQUIRED` 且不打开数据库或 transport。
旧 draft single-shot、token/handle 形式同样拒绝，无关输出模式。
主题继承、原邮件精确定位和正文引用仍由共享草稿/投递领域负责；不自动改为新邮件。

## 5. 迁移 031-cli-ui-approval

029 的 ID 和 checksum 不变，追加031扩展批准表 purpose 约束。
外键保持开启；TEMP 快照批准父表和 attempts 子表，先删除子表，再重建父子表。
恢复旧 pending/approved/consumed 及 attempts 后才恢复索引、触发器，避免旧 consumed attempt
被新插入审批触发器拒绝。未知额外 FK 依赖提前报错，不猜测。
runner 事务覆盖全部 DDL、数据恢复和迁移登记；故障必须整体回滚。
生产迁移未获授权；测试只使用内存/临时目录。测试隔离遗漏的实际影响另见交付报告。

## 6. 批准来源与宿主权限

现有 local-session、同源和 UI 审阅路由构成产品批准边界，批准身份来自服务器会话，
请求不能自行声明 approved_by。工具面无 approve/confirm。
同等本机文件系统/浏览器/数据库权限可模拟 UI 或改库，因此 UI 按钮不构成独立硬件真人证明。
宿主应将批准 UI 与 Agent 自动化权限分开；本项目保持单用户 loopback 应用，
不新增账户系统、常驻批准服务或多租户隔离。

## 7. 验收

真实 CLI 解析器、临时 SQLite、受保护 HTTP 路由及合成 Coremail session 覆盖：

- 所有旧授权参数在两种输出模式均拒绝，无远端写；pending send 不建立 attempt。
- UI 路由无 local-session 则401；审阅绑定当前修订，批准身份不采纳请求字段。
- 批准后并发至多一次；过期批准不消费；unknown 同键重放不重发。
- 迁移保留旧数据、索引、触发器、FK、029 checksum；故障原子回滚。
- catalog/schema/Skill 源与生成副本一致，不再指导用凭据自我授权。

实测结果、完整门禁及未验证的真实用户 UI/Coremail 行为见当前交付报告。
生产回退不能只回退代码；031已应用时需评审数据级恢复或前向修复，不提供破坏性自动降级。
