# 遗留邮件内容通道（按需加载）

仅维护现有 `zy-mail send` 集成时读取。本文件将旧内容请求转换为本地草稿与持久化 UI 批准请求，
不直接发送，不签发 token/handle。新任务优先使用草稿流程。

```text
zy-mail send --preview --input <request.json> --actor <actor> --request-id <prepare_req_id> --agent-json
zy-mail draft send <dr_id> --actor <actor> --approval-request <approval_req_id> --request-id <delivery_req_id> --agent-json
```

首条返回 `APPROVAL_PENDING`、`draft_id`、`approval_request_id`、`review_path`，并在可用时返回 `data.deep_link`（原生 Zy-Mail App）。
用户必须在原生 Zy-Mail App 或一次性受保护审批页（`review_url`）批准后才能执行第二条；聊天确认和旧布尔/文件令牌均不能批准。
`--approved`、`--approval-token`、`--force` 无论输出模式均返回 `UI_APPROVAL_REQUIRED`。
本地附件必须位于配置导入目录；`--attach` 与内容 `attachments` 合并后导入，
实际批准绑定导入后的附件资源。草稿资源引用请通过草稿命令传递。

一次式预览绑定准备回执中的原修订和内容摘要。原草稿已修改时，同键重放返回
`APPROVAL_CONTENT_MISMATCH`。先读取当前修订，核对内容和发送授权后再预览及请求 UI 批准。
投递用稳定的 `request_id`。收到 `DRAFT_DELIVERY_ALREADY_ATTEMPTED` 时，按 `next_action.args`
读取原投递。持续 `prepared` 时，用 `zy-mail query delivery <delivery_id> --reconcile --agent-json` 检查原租约。返回 `prepared_attempt_recovered` 和 `not_sent` 后，仍获授权才能重新预览批准。结果未知或已经接受时继续用同一投递 ID 对账。具体回执见[原投递的状态与对账](send-and-reply.md#原投递的状态与对账)。

回复原线程须提供 Coremail `api_mid`。省略主题时由共享草稿服务继承本地原邮件主题，
原邮件不可用则返回 `REPLY_SUBJECT_REQUIRED`；不可自动改为新邮件。
主题偏离原线程可返回 `SUBJECT_BREAKS_THREAD`，先核对原邮件和意图。

故障按回执 `next_action` 处理，契约不清时按需读取 schema/help；不得修改安装目录代码、
读取审批存储或自行修改批准表来绕过保护。维护性诊断仅在当前用户明确授权范围内进行。
