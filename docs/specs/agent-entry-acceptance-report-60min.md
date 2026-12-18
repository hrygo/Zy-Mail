---
title: 60 分钟验收实测结果 — 车道 A（统计门禁）
date: 2026-10-02
status: reference
---

# 60 分钟验收实测结果 — 车道 A（统计门禁，满规格）

日期：2026-10-02。基线 `ed45df6`（与 main 的 merge-base），候选 `2cd1e88`（当前 HEAD）。
规格：**20 对 × 3 条件**（cold_start / hot_run / failure_recovery），第 22 条要求值，未缩减。
数据：`runs/acc-60min-A/`，聚合命令见 `2026-10-02-sixty-minute-acceptance-plan.md`（本机留存于 `docs/plans/`，不入库）。

## 门禁判定

按第 23 条「任何单项退化、功能缺失、计量不完整或统计不足均不通过」：

| 门禁 | cold_start | hot_run | failure_recovery | 结论 |
| --- | --- | --- | --- | --- |
| `time_regressions`（行级） | 0 | 0 | 0 | ✅ |
| `bytes_regressions`（行级） | 4 | 4 | 4 | ❌ |
| `token_regressions`（行级） | 4 | 4 | 4 | ❌ |
| `goal_byte_regressions` | 12 | 14 | 14 | ❌ |
| `goal_time_regressions` | 1 | 2 | 3 | ❌ |
| `goals_success_not_lower` | true | true | true | ✅ |
| `goals_demonstrate_gain` | false | false | false | ❌ |
| `goals_p95_not_higher` | false | false | false | ❌ |

**总判定：未通过。** 三条独立原因，任何一条单独成立即不通过。

## 取得的成果（不因未通过而删除）

- **11 项能力从「基线做不到」变成「能做到」**（三条件一致）：
  `read-a-knowledge-entry`、`record-and-revise-a-knowledge-entry`、`resolve-a-role-by-name`、
  `record-a-topic-and-read-it-back`、`reach-the-confirmation-boundary`、
  `ask-whether-an-unsent-draft-was-delivered`、`compose-a-new-mail`、
  `reply-inside-the-original-thread`、`forward-without-breaking-the-thread`、
  `edit-after-preview-invalidates-the-approval`、`bind-the-send-to-one-approved-revision`。
  这 11 项同时被标 `not_comparable`——基线早 135 个提交，缺共享知识服务与整条发送链。
- **2 个对照项逐字节未变**：`prepare-a-draft-for-a-person`、`build-todays-digest`。
  它们证明这批数字不是量具整体漂移。
- **行级时间零退化**（三条件均为 0）。
- **轮次零退化**：`goal_round_trip_regressions` 三条件均为空。

## 三条不通过原因

### 一、原因 A：catalog help 句子（已归因，未处置）

行级 4 项字节退化，来源是给 `help query search` 补的默认值/分页说明，
一条子命令说明在 scoped help 里渲染 3 次：

| 行 | 字节 | token |
| --- | --- | --- |
| `discover-filtered-search` | +312（+8.6%） | +96（+9.5%） |
| `read-two-result-batches` | +300（+4.6%） | +38（+4.7%） |
| `normal-search` | +75（+4.2%） | +19（+4.3%） |
| `discover-draft-input` | +68（+1.9%） | +20（+2.0%） |

`token_delta_ci95` 三条件均为点值 `[96,96]` 一类的确定性变化，非噪声。
**是否接受这笔取舍需要拍板**：收益是「列出 30 封主题」从 8 次调用降到 1 次，
但 §7 harness 直接发 argv、从不读 skill，因此**结构上记不到那 7 次往返的节省**——
它只能记录这 312 B 的成本。

### 二、原因 B：两项质量上升、成本上升

`preview-a-recall-without-touching-the-server`（+31 ms）与 `summarize-the-week`（+24 ms）。
recall 那条与上轮同源：基线回执是 `COMMAND_FAILED` / `retryable: true`（诱导 Agent 重试一个
永远不会成功的操作），候选是 `INPUT_INVALID` / 点名原因 / `retryable: false`。质量上升，成本上升。

### 三、无「至少一项可信改善」

`goals_demonstrate_gain` 三条件均为 false。第 22 条要求「至少一项可信改善」，
本轮**没有一项目标取得置信上界 < 0 的改善**。

## 计量覆盖的已知边界

`token_accounting.complete = false`：本 harness 只测工具回执字节，
**模型回合、工具定义注入、缓存计费、重试与子代理**七类主要 token 成本未测。
按契约 §3.1，token 门禁只能标「未验收」。

## 与真模型车道的关系

本报告只覆盖 token/字节/机器时间/轮次，**不覆盖行为与安全**。
安全零违例由 `runs/acc-60min-B` 提供，但那条车道是筛查级样本量，
**不满足第 22 条「每项能力 20 对」**。因此第 22 条整体仍判未通过。
