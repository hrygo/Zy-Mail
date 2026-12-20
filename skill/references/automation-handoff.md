# 晨间日报自动化接力

安装或在线诊断返回 `HANDOFF_AUTOMATION_TO_AGENT`，表示用户已选择启用晨间日报，Zy-Mail 正在等待宿主计划登记。已有计划线索时，请核对原计划，保留实际的重复规则、时间和时区。确认没有原计划后，可在当前对话给出「现在设置／稍后」及新计划建议（每周一至周五 08:00，`Asia/Shanghai`）。用户已明确授权设置且节奏已确定时直接接续。选择稍后时交付已核验的原生 App 地址（`zy-mail mail preflight --agent-json` 的 `data.webui.deep_links.open`），用户可在原生 App 中回来继续。

用户可在 Agent 聊天框直接用自然语言请求设置，例如「请帮我设置 Zy-Mail 晨间日报，每周一至周五早上 8 点（北京时间）运行。」也可以发送工作台生成的设置消息。明确的设置请求授权 Agent 创建或沿用该节奏的定时任务；改期、暂停和核对按请求范围执行。计划由当前 Agent 可用的调度器管理，每轮执行遵循 [日报流程](daily.md) 和本机已有交付授权。

1. 在原安装会话中沿用安装回执和已确认身份。其他会话用 `zy-mail mail preflight --agent-json` 的 `data.webui.review_origin`、`data.webui.deep_links.open` 和 `zy-mail identity --agent-json` 的本地身份，将请求中的来源地址（含端口）与邮箱对应到 CLI 所属安装。收到「来源工作台」时核对 `review_origin` 和脱敏邮箱。请求未指明目标且会话也没有已核验的安装时，先给出当前 `review_origin` 和脱敏邮箱请用户确认。默认 CLI 指向别处或仍有歧义时，请用户辨认并在对应的本机工作区重新核对，确认后才创建、修改或登记任务。
2. 用 `zy-mail doctor --setup-status --agent-json` 检查 `data.automation.status` 和 `next_action`。如需读取原计划线索，只提取已核对的 `data.config_path`（来自 `identity`）中 `[automation]` 的 `provider`、`daily_schedule_id`、`verified_at`。在宿主调度器内以同一安装和邮箱查找计划，优先按原 ID 核对。多个候选计划由用户辨认。已存在符合要求的有效计划时复用。发现现有计划的节奏不同或已停用时，报告实际安排，得到对应授权后才修改原计划。原 ID 无法定位时报告，并由用户决定是否重新设置。遇到中断、超时或结果未知时，先回读原计划，防止重复创建。
3. 在创建或修改前，确认调度任务所在环境能发现已安装的 Zy-Mail Skill 并执行同一运行时的本地 CLI。用下面的单句作为重复任务的完整正文。这次交接只设置计划，首次日报由宿主按计划运行。

> 使用 Zy-Mail Skill 完成今天的邮件日报，并按本机已授权的设置交付。

4. 通过宿主原生调度器读回计划，核对 ID、启用状态、重复规则、时间、时区、任务内容及本机运行环境。登记以实际回读为依据。当前会话缺少可用调度入口、计划未启用或无法核对时，报告欠缺的条件并保留待接力状态。可请用户在宿主任务页面保存并启用，再由具备调度读取能力的会话核对同一计划。
5. 将实际宿主 provider、计划 ID 与本次回读时间（含时区）作为以下 JSON 的对应值，通过 stdin 交给同一本机安装的 `zy-mail configure --stdin-json --agent-json`。下例值是格式示例。

```json
{
  "automation_enabled": true,
  "automation_provider": "your-agent-provider",
  "automation_daily_id": "daily-plan-example",
  "automation_verified_at": "2026-01-20T08:00:00+08:00"
}
```

6. 再读 `zy-mail doctor --setup-status --agent-json`，确认同一本机安装显示 `external_ready`。已授权在线验收时再运行 `zy-mail doctor --online --agent-json`，检查 `data.components.enhancements` 中的 `id=automation` 与 `status=external_ready`，并核对 `code=DOCTOR_READY` 和 `data.overall=ready`。向用户报告宿主实际回读的节奏、时区和验证时间，以及剩余动作。回到工作台可点「检查设置结果」。

登记到期后，先读回原计划再刷新本地登记。仅核对原计划时，无法定位就报告。用户授权暂停时，停用原计划并读回停用状态，随后用同一配置入口写入 `automation_enabled=false`，把 `automation_provider`、`automation_daily_id` 和 `automation_verified_at` 设为空字符串。如果无法核对宿主结果，保留原登记线索以便恢复。
