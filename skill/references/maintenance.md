# 维护与破坏性操作

先界定对象、范围、时间和回滚方式；有 dry-run 就先运行 dry-run。维护命令的本地写入、远端读取、
远端写入和破坏性影响必须在结果中分开说明。

- 线程维护使用 `zy-mail sync-threads`；优先 `--dry-run`，正式写入前确认备份和审计文件。
- 附件、已读状态、日期和历史记录回补只按用户给出的范围执行；没有范围先询问。
  **只想读附件内容或附件清单不在本页**，去 [query](query.md)：那是只读路径。`zy-mail extract`
  会取远端附件并写本地，属于上条的写入，**需要用户明确授权**，不得因为「读不到附件」就顺手执行。
- 已确认本地缓存内容错误时，用 `zy-mail attachment repair --id <attachmentId> --agent-json` 按原 Coremail `remote_id` 重新下载并原子替换；这也是本地写入，只修用户明确点名的附件。
- `zy-mail sync-read-state`、`zy-mail normalize-dates` 和回补命令不得被查询流程隐式触发。
- 待办状态以本地行动项为收敛点；完成或跳过前展示目标，保留飞书联动失败信息。

维护失败时不扩大范围；结果未知时保留原对象和回执，不重复执行远端写入，也不推断未生效。

## 撤回已发送邮件

从 `query search --direction outbound` 唯一定位本地已发送邮件。用本地 ID 预览，也可用能唯一匹配本地发件的 `--mid`。预览只处理本地数据。

```text
zy-mail recall --preview --id <email_id> --actor <actor> --request-id <req_id> --agent-json
```

交付预览里的主题、邮件 ID、时间、缓存的收件人与抄送、已指定的邮箱目录和 `review_url`（一次性受保护审批页；原生 App 可用 `zy-mail://open` 导航），然后结束当前回合。`RECALL_APPROVAL_REQUIRED` 和退出码 `10` 表示等待用户批准。用户必须在原生 Zy-Mail App 或受保护审批页核对并批准，回到原会话明确确认后才执行。

```text
zy-mail recall --status <approval_request_id> --agent-json
zy-mail recall --approval-request <approval_request_id> --preview-hash <preview_hash> --actor <actor> --agent-json
```

`--status` 只读。只有 `data.status=approved`、`binding_current=true` 且 `expired=false` 时才用预览回执中的身份和指纹继续。更换目标、内容变化、过期或被拒时按权限重新预览。批准请求 ID 和 `preview_hash` 是定位与绑定字段，实际批准由原生 App（或受保护审批页）保存。

`RECALL_COMPLETED` 提供 Coremail 的逐收件人状态。`RECALL_UNVERIFIED` 或已消费的批准缺失结果时，请用户在 Coremail 已发送邮件夹核对原邮件，禁止重复提交撤回。
`RECALL_SESSION_UNAVAILABLE` 表示提交前没有本地会话。恢复登录后用新预览重新批准。
