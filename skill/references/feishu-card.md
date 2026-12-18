# 飞书产物兼容说明

飞书卡片的当前安全边界和版本化产物说明见 [artifact-contracts](artifact-contracts.md) 与
[security-and-authorization](security-and-authorization.md)。Agent 不在 Skill 中手工拼装卡片内容。

`zy-mail send-feishu --reconcile <run_id> --agent-json` 回读当前记录的原巡逻或遗留日报通知。仅有 `FEISHU_DELIVERY_CONFIRMED` 表示读取到原消息。缺少消息 ID 时，CLI 报告原尝试不可验证。带 run 身份的卡片仅可在原运行日期开始通知。当前日报 `daily-wf-*` 的通知由 `daily-workflow` 管理并对账。
