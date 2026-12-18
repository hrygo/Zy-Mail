---
title: Run-Scoped Deployment Consistency Design
date: 2026-09-09
status: reference
---

# Run-Scoped Deployment Consistency Design

## 状态

已获用户批准，进入实现前规格固化阶段。

## 背景与问题

日报 Phase 3 当前将 `deploy-state.json` 按日期保存，但 `run-all.js` 只检查
`deployState[date].status === "done"`，没有先核对 `run_id`。同一天出现第二个
daily run 时，旧 run 可以让新 run 提前返回 `DEPLOY_ALREADY_DONE`，跳过当前分析
校验、产物构建、Feishu envelope 生成和本地部署。

本次事故还暴露出第二个独立问题：Agent 产出的 `agent-analysis-v1` 可能包含
非法的 `action_state` 或 action 字段。虽然构建器最终会拒绝它，但幂等判断在
构建器之前，错误被陈旧的“已部署”状态遮蔽，导致用户看到成功语义而没有当前
Feishu 消息。

## 目标

1. `DEPLOY_ALREADY_DONE` 只代表同一个 `run_id` 的本地部署已经完成，不能由同日
   其他 run 的状态触发。
2. 任何分析契约、快照、manifest、action items 或 Feishu artifact 不匹配时，
   在产生外部副作用前返回可定位的失败结果。
3. 旧 manifest、action items 和 deploy state 不能被当前 run 复用或解释为成功。
4. Feishu 本地生成、provider 接受和回读确认保持三个可区分状态；缺少 envelope
   时不得调用发送器。
5. 保留既有 `agent-analysis-v1` 契约，不静默把 `proposed`、`due_date` 等旧或
   非法字段升级为合法输入。

## 非目标

- 不自动修复或重发已经失败的历史日报。
- 不改动 Coremail 邮件、游标、用户配置、凭据或外部 Feishu 数据。
- 不引入按 run 建立全新目录树；先用现有固定路径加严格身份校验解决问题。
- 不改变 `sent_unverified` 的保守语义，也不通过自动重试规避外部回读缺失。

## 设计

### 1. 当前 run 上下文优先

部署开始时先读取并验证当前 briefing/snapshot，解析当前 `run_id`、pipeline、
cursor 和邮件计数。只有得到当前 run 上下文后，才读取部署状态并执行幂等判断。

当日期记录满足以下全部条件时，才允许返回 `DEPLOY_ALREADY_DONE`：

- `status === "done"`；
- `entry.run_id === currentRunId`；
- DB 中对应 pipeline run 为 daily 且状态为 `completed`；
- manifest 存在且 run_id、pipeline、cursor、counts 与当前 briefing/analysis 一致；
- 需要的 action-items、Feishu artifact 和已归档 Markdown 均通过当前 run 的身份校验。

旧格式无 `run_id`、run_id 不一致或产物不一致时，视为陈旧状态，记录
`DEPLOY_STATE_STALE` 诊断并继续当前 run 的严格构建流程；不得删除旧状态或用旧
状态覆盖当前状态。

### 2. 分析契约前置门禁

构建 artifacts 前调用现有 `validateAnalysisAgainstBriefing()`。失败结果必须保留
明确的字段路径和契约错误，且：

- 不写 `deploy-state.status=done`；
- 不调用 `obsidian-writer`、`upsert-action-items`、`sync-tasks` 或 `send-feishu`；
- 不返回 `DEPLOY_ALREADY_DONE`；
- 保留可恢复的 briefing snapshot 和 staging 内容。

`agent-analysis-v1` 仍只接受 `required | optional | none | unknown`；action 仍需
`message_id | description | deadline | priority`。

### 3. 产物身份一致性

每次当前 run 构建成功后原子替换 action-items、Feishu envelope 和 manifest。
manifest 继续记录当前 run 的 `run_id`、cursor、counts 及 Markdown 文件名。部署和
只读 verify 都必须以当前 manifest 为准，并逐项检查：

```text
briefing.run_id == analysis.run_id == manifest.run_id
briefing.cursor == analysis.cursor == manifest.cursor
briefing.counts == analysis.counts == manifest.counts
artifact message identities == briefing message identities
```

旧固定路径文件即使存在，也只有在上述等式成立时才是当前产物。

### 4. 外部交付状态

部署结果继续区分：

1. 本地 artifact 已生成；
2. Feishu provider 已接受；
3. provider 回读已确认。

缺少 `feishu-card.json` 或身份不匹配时，状态为本地失败，不进入发送器。发送器
接受但没有回读时返回 `sent_unverified`，并保留 `VERIFY_FEISHU_DELIVERY`，不把它
写成已确认送达。

### 5. 状态写入顺序

只有所有必需的本地步骤完成、外部步骤达到其允许的终态后，才写入当前日期下的
`{ status: "done", run_id, completed_at }`，随后再把 DB pipeline run 标记为
`completed`。任一失败都不得留下一个能让后续 run 静默跳过的“完成”记录。

## 测试要求

- 同日旧 run 的 `done` 状态不能让新 run 返回 `DEPLOY_ALREADY_DONE`。
- 同 run 但分析 `action_state=proposed` 时，部署必须失败且不能触发发送器。
- action 缺少 `description/deadline/priority` 时，部署必须失败。
- 旧 manifest、旧 action-items 或旧 Feishu 文件不得通过当前 run 的校验。
- 当前 Feishu artifact 缺失时，verify 必须报告失败，且发送器调用次数为零。
- 只有 manifest、action-items、Feishu artifact、Markdown 和 deploy state 全部匹配
  当前 run 时，verify 才能通过。
- 保留现有成功部署、空窗口和 `sent_unverified` 回归覆盖。

## 迁移与恢复

现有按日期的 `deploy-state.json` 保留兼容读取，但无 `run_id` 的旧记录不再用于
`DEPLOY_ALREADY_DONE`。本次事故的 `2026-09-09` 旧记录不会被自动删除；修复后的
部署会在成功时以当前 run_id 覆盖该日期条目。

当前失败 run 需要人工确认后，以当前 briefing 重新生成合规 analysis 和产物，再
执行一次受控 deploy + verify；本设计不在代码修复阶段自动触发该动作。

