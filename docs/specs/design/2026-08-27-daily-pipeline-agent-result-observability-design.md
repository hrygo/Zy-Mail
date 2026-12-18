---
title: 日报流水线 Agent 回执与部署可观测性设计
date: 2026-08-27
status: reference
---

# 日报流水线 Agent 回执与部署可观测性设计

## 状态

Proposed

## 日期

2026-08-27

## 背景

工作日自动化日报的实际 CLI 阶段执行很快，但 Agent 端曾因以下行为产生额外路径探查、源码阅读和重复核验：

- `zy-mail daily --agent-json` 通过 `bin/zy-mail.js` 启动 `run-all.js`，而 `run-all.js` 只输出普通日志，没有返回结构化结果，最终回执的 `data` 为空。
- `run-all.js` 的交接提示使用相对路径（如 `data/agent-briefing.json`），而运行时数据实际位于 `ZYMAIL_HOME/data/`。
- 部署阶段的行动项、飞书任务、卡片和通知子步骤捕获错误后继续执行，可能在子步骤失败时仍写入完成状态。
- 日报 Skill 的兼容引用没有把 Agent 所需的最短路径和绝对产物位置表达清楚。

这会延长自动化运行时间，也会使“命令结束”与“日报已完整部署”混淆。WebUI 与邮件读取/写入业务不在本次行为变更范围内，必须保持现有功能。

## 目标

1. 让 `daily`、`init`、`mechanical` 和 `deploy` 的 Agent 模式返回可消费的 `command-result-v1`，包含当前安装实例可直接访问的绝对产物路径、以 `ZYMAIL_HOME` 为基准的可移植路径引用、`run_id`、cursor、计数、下一步和阶段状态。
2. 让部署回执逐项报告 Obsidian、行动项、飞书任务、飞书卡片、通知、归档和流水线完成状态。
3. 任一关键部署步骤失败时返回失败状态，不写入误导性的 `done` 或 `completed` 状态，并保留可恢复的暂存产物。
4. 保持普通文本 CLI 输出可用，保持默认不 `fetch`、游标语义、产物契约和 WebUI 行为不变。
5. 通过回归测试证明 Agent 回执、失败传播、日报产物和 WebUI 相关测试均不回归。

## 非目标

- 不新增独立的 pipeline 状态命令。
- 不改变 `briefing-v2`、`agent-analysis-v1`、Feishu envelope 或 Markdown 内容语义。
- 不改变 `webui/` 路由、同步调度、邮件读取、线程和附件功能。
- 不改变自动化任务的调度、模型或提示词；提示词已在 Codex 自动化配置中单独更新。

## 方案

### 1. Agent 回执边界

`bin/zy-mail.js` 继续负责识别 `--agent-json`、启动子进程并透传已经符合 `command-result-v1` 的子进程结果。它向子进程传递 `ZYMAIL_AGENT_JSON=1` 和调用命令名，供 `run-all.js` 生成正确的命令回执；不再依赖从普通日志中猜测成功状态。

`run-all.js` 在 Agent 模式将自身日志写入 stderr，stdout 只写一个规范化 JSON 回执。普通模式继续输出现有文本日志。回执中的绝对路径只表示本次运行所在安装实例，不能作为跨用户或跨机器的固定配置；同时输出稳定的 `ZYMAIL_HOME` 相对引用，供持久化、转发和其他安装实例重建路径。

### 2. 回执数据

在不改变 `command-result-v1` 顶层结构的前提下，`data` 增加日报流水线信息：

```json
{
  "phase": "mechanical|deploy|complete",
  "paths": {
    "briefing": "/absolute/.../agent-briefing.json",
    "briefing_snapshot": "/absolute/.../obsidian-output/.briefing-snapshot.json",
    "analysis": "/absolute/.../agent-analysis.json",
    "output_dir": "/absolute/.../obsidian-output",
    "archive_dir": "/absolute/.../obsidian-archive",
    "action_items": "/absolute/.../action-items.json",
    "feishu_card": "/absolute/.../feishu-card.json",
    "deploy_state": "/absolute/.../deploy-state.json"
  },
  "path_refs": {
    "root": "ZYMAIL_HOME",
    "briefing": "data/agent-briefing.json",
    "briefing_snapshot": "data/obsidian-output/.briefing-snapshot.json",
    "analysis": "data/agent-analysis.json",
    "output_dir": "data/obsidian-output",
    "archive_dir": "data/obsidian-archive",
    "action_items": "data/action-items.json",
    "feishu_card": "data/feishu-card.json",
    "deploy_state": "data/deploy-state.json"
  },
  "run_id": "daily-...",
  "cursor": { "start_exclusive": 1, "end_inclusive": 2, "committed": true },
  "counts": { "total": 1, "p0": 0, "p1": 1, "p2": 0 },
  "steps": [
    { "name": "obsidian", "status": "ready" },
    { "name": "feishu_send", "status": "skipped" }
  ]
}
```

字段只报告本次运行实际发生的状态；当前进程交接优先使用统一 `paths` 中的运行时绝对路径，不从 CWD 推断；跨用户、跨机器或持久化场景使用 `path_refs`，由目标安装实例自己的 `ZYMAIL_HOME` 解析。绝对路径不得写死进 Skill、配置、测试固定值或跨安装文档。`next_action` 提供如 `ANALYZE_BRIEFING`、`DEPLOY_STAGED_OUTPUT` 或 `REVIEW_DEPLOY_FAILURE` 的机器可读动作，并附带所需路径。

### 3. 部署失败语义

- Obsidian、行动项、已配置的飞书任务/卡片/通知、Markdown 归档、邮件归档和流水线完成标记均记录为独立步骤。
- 关键步骤失败时，整体状态为 `failed`，保留暂存 Markdown 和 briefing snapshot，不写入当日 `deploy-state.status=done`，不把 pipeline run 标为 `completed`。
- 未配置的可选集成记录为 `skipped`，不视为失败。
- 成功路径保持现有顺序和幂等写入；普通文本模式保留可读摘要。

### 4. Skill 交接

更新日报引用，明确 Agent 在当前运行中消费回执中的绝对 `briefing` 路径，按 `briefing-v2 → agent-analysis-v1 → build artifacts → deploy` 执行；恢复或跨安装交接时，使用 `path_refs.briefing` 相对 `ZYMAIL_HOME` 解析。不要求扫描 projectless CWD 或读取无关源码。内容只补充交接协议，不复制分类名单或邮件正文。

## 测试策略

- 新增 Agent 模式日报/部署回执测试：验证 stdout 为单一合法 envelope，包含运行时路径、可移植路径引用、run_id、cursor、计数和步骤；测试使用临时 `ZYMAIL_HOME`，不绑定任何用户目录。
- 新增部署子步骤失败回归测试：验证失败状态、暂存文件保留、没有 `done/completed` 误标记。
- 保留并运行现有 `build-artifacts`、`pipeline-deploy`、契约、Skill 和安装测试。
- 运行现有 WebUI 状态、邮件、文件、任务、同步调度测试，确认本次不改变 `webui/` 行为。
- 最终运行仓库完整测试命令和发布/导入检查。

## 风险与回退

- `command-result-v1.data` 为开放对象，本次新增字段向后兼容；旧 Agent 可继续读取既有顶层状态。
- 任何回执或部署契约失败都应在产物清理前停止，保留快照供人工复核或重试。
- 运行时绝对路径随安装用户和平台变化；`path_refs` 是跨用户/跨机器的稳定契约，路径解析必须以目标实例的 `ZYMAIL_HOME` 为准。
- 如步骤状态实现引入回归，可回退本次新增的 Agent 模式分支；普通模式、WebUI 和现有产物格式保持独立。
