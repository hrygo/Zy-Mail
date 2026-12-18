# 巡逻流程

`zy-mail patrol --agent-json` 从独立的 patrol 游标读取本地邮件并提交窗口。开始和恢复窗口都遵循北京时间工作日 09:00–21:59 的守卫。
`PATROL_SKIPPED_OUTSIDE_WINDOW` 表示本次跳过。`PATROL_BRIEFING_READY`、`PATROL_BRIEFING_RESTORED` 和 `PATROL_BRIEFING_REBUILT` 返回
`data.run_id`、`run_date`、`cursor`、`counts`、`paths.briefing` 和 `path_refs`。优先用回执的路径，核对
briefing 的 `pipeline=patrol`、`run_id`、游标和 `cursor.committed=true`。路径缺失或文件校验失败时报告未获得可验证的输入。

## 分析窗口

逐封核对邮件的 `message_id`、`mail_index`、级别和计数。按线程和期限报告事实、影响、下一步和证据缺口，并覆盖 P2。
`actions` 的所有 disposition 仅引用 P0/P1。P2 写入逐封事实、判断和摘要。
把非空窗口的结论写入按 `run_id` 命名的分析文件。运行 `zy-mail schema patrol-card analysis --agent-json` 查询
`data.input_schema`。以下是单封 P2 邮件的最小示例，实际输入须沿用 briefing 的身份及计数，并让 `messages` 逐项覆盖该窗口。

```json
{
  "schema_version": 1,
  "pipeline": "patrol",
  "run_id": "patrol-example",
  "counts": {"total": 1, "p0": 0, "p1": 0, "p2": 1},
  "summary": "收到例行通知，无需跟进。",
  "messages": [{
    "message_id": "example-message",
    "facts": ["邮件公布了已确认的会议时间。"],
    "interpretation": "知悉即可。",
    "action_state": "none"
  }],
  "connections": [],
  "actions": []
}
```

## 通知与对账

1. 对当日且已获通知授权的非空窗口，以同一份分析生成卡片。已有通知尝试时按原身份对账。
   `zy-mail patrol-card --briefing <data.paths.briefing> --analysis <analysis.json> --output <card.json> --agent-json`。
   `PATROL_CARD_READY` 返回同一 `run_id` 和 `data.paths.card`，`PATROL_CARD_SKIPPED_EMPTY` 表示空窗，无卡片输出。
2. 核对卡片后调用 `zy-mail send-feishu --card <data.paths.card> --agent-json`。该命令按原 run 记录一次提交和目标。
   `FEISHU_SKIPPED_NOT_CONFIGURED` 表示未配置，通知已跳过。
3. `FEISHU_SENT_UNVERIFIED` 的 `data.message_id` 是飞书供应商身份。用
   `zy-mail send-feishu --reconcile <run_id> --agent-json` 回读这条消息。只有 `FEISHU_DELIVERY_CONFIRMED`
   表示已回读确认。提交中断、`FEISHU_DELIVERY_UNKNOWN` 或 `FEISHU_DELIVERY_UNCONFIRMABLE` 只按原 run 对账。
   没有消息 ID 时报告无法确认，保留原尝试。

## 完成与恢复

- 非空分析完成后执行 `zy-mail patrol --finish <run_id> --analysis <analysis.json> --agent-json`。空窗执行
  `zy-mail patrol --finish <run_id> --agent-json`，报告无新邮件和窗口身份。`PATROL_COMPLETED` 封存原窗口，
  已完成的 run 可幂等回读。终结动作也可在守卫时段外执行。报告时分别说明分析结论和通知状态。
- `PATROL_BRIEFING_RESTORED` 重新使用原快照，可复用与该快照匹配的分析。`PATROL_BRIEFING_REBUILT` 用当前本地数据重建原窗口，重新阅读证据并生成分析。两种状态沿用原 run 及既有通知尝试。`PATROL_WINDOW_MISMATCH` 保留原 run、区间与邮件数，按回执报告阻塞。
- `data.recovered_prior_day=true` 时按 `data.run_date` 报告所属日期，`data.notification` 给出原提交状态。已有消息 ID 时按原 run 回读。跨日窗口无提交记录时，完成分析并本地终结。提交旧卡片会返回 `FEISHU_PATROL_RUN_EXPIRED`。本轮终结后，下一次 `patrol` 继续消费后续邮件。
