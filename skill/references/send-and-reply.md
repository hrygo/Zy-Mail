# 写信、回复与转发

核对收件人、抄送、密送、主题、正文和附件。回复或转发先定位原邮件。旧 `send` 集成见 Skill 入口。

- [只起草或发送](#只起草-vs-发送) · [UI 批准](#ui-批准与交接) · [收件人解析](#收件人解析三种输入)
- [线程回复示例](#线程回复草稿示例) · [本地草稿命令](#人机共用的本地草稿cli-主路径) · [专业模板](#专业模板)
- [批准失效](#批准绑定与失效) · [投递状态及恢复](#原投递的状态与对账)

## 只起草 vs 发送

| 用户要求 | 动作 | 何时结束 |
| --- | --- | --- |
| **只起草**（"写个草稿""先拟一封"） | 准备或修订草稿，交付 `dr_id`/`dv_id` 和安全摘要 | **立即完成**。不强制 preview，不申请发送批准，不多读一次数据库 |
| **发送** | 内容与附件就绪 → `draft preview` → 展示 UI 批准入口并结束当前回合 → UI 批准后 `draft send` | 投递结果判定完成 |

## 最短路径：核对 next_action 再执行

执行候选 `next_action` 前，核对它指向的对象、参数和当前授权。

| 上一步 | `next_action` |
| --- | --- |
| `draft create` / `draft revise` | 用户要求发送时按 `PREVIEW_DRAFT.args` 继续，原样传递 `draft_id` 和 `actor` |
| `draft preview` 等待批准 | `AWAIT_HUMAN_APPROVAL`：交付 UI 批准入口并结束当前回合 |
| `draft preview` 重放 | 按 `data.status`、`binding_current`、`expired` 和 `next_action` 判断原批准（见下文） |
| `draft send` 已验证投递 | `null`（已完成） |
| `draft send` 仅服务端接受 | `READ_ONLY_VERIFY_SENT_MID`：用原投递身份只读核对 |
| `draft send` 云端原邮件已删除回退（`data.fallback.applied=true`） | `PREVIEW_DRAFT`：已自动追加无损 `mode: "new"` 修订，重新 `draft preview` 并交 UI 重新批准 |
| `DRAFT_DELIVERY_ALREADY_ATTEMPTED` | `READ_DELIVERY_STATUS`：按 `next_action.args` 读取原投递 |

`next_action.retry_with` 是修复模板，替换占位符并确认副作用和参数后再执行。缓存附件缺失时先用 `query show <source_mail_id> --include-attachments --agent-json` 核对原附件；仍缺文件时等已获授权的回补完成，或请用户提供授权本地副本。

## UI 批准与交接

先创建/修订草稿，再 `draft preview`（退出码 `0`、`needs_user_action`）向用户交付完整安全预览（含真实邮箱地址、主题、不截断正文、附件、模式和线程目标）与审批入口：优先原生 Zy-Mail App 的 `next_action.deep_link` / `data.deep_link`（`zy-mail://draft/<dr_id>/approve`），并附 `review_url`（兼容 `review_path`）；然后结束当前回合。`review_url` 是无头/Linux 兼容的一次性受保护审批页（`zy-mail webui`），不是默认审批界面。App 未运行时交付草稿、Deep Link 与启动原生 App 的说明。

用户必须在原生 Zy-Mail App 或一次性受保护审批页批准当前修订，回到原会话明确确认继续后，再用同一 `dr_id`/`actor`/`approval_request_id` 和稳定的投递 `request_id` 调用 `draft send`。批准请求 ID 只是定位符，不是凭据；聊天确认、`--approved`、`--confirm`、`--force`、token/handle 或取消 `--agent-json` 都不能批准发送。受保护收件人的强制授权也必须在原生 App 或受保护审批页显式批准。不要向用户索要 approval token 或 handle。

## 收件人解析：三种输入

| 输入形态 | 唯一动作 |
| --- | --- |
| **明确真实邮箱地址** | 接受裸地址和 `姓名 <邮箱>`，直接核对 |
| **姓名** | `query contacts`；`binding_required: true` 时暂停并展示全部候选，不默认选第一条 |
| **角色 / 人群称呼**（"各位组长""分管领导"） | ① `knowledge search` → `knowledge read` 查本地槽位，**命中即用，不要再逐人查 contacts**；② 未命中才用本机历史外发交叉确认；③ 仍不确定就问用户 |

`to`/`cc`/`bcc` 接受字符串数组或逗号分隔字符串，保留原顺序。槽位只决定解析来源，不构成发送授权；每次发送仍须预览真实地址，成员改址、缺失或同名歧义时交用户确认。

## 请求与恢复身份

复用已有 `dr_id`、`dv_id`、`content_hash` 与收件人证据；缺字段才补读，契约查 `zy-mail schema draft <subcommand> --agent-json`。

幂等 `request_id` 格式为 `req_` + 8–128 位字母/数字/连字符/下划线：每个独立操作（创建、修订、预览、投递）首次生成独立新键并保存，不用主题或示例值；同一操作重试或恢复时沿用原键与原输入。可用 Node.js 生成：

```bash
node -e "console.log('req_' + require('node:crypto').randomUUID())"
```

## 线程回复草稿示例

替换示例中的请求 ID、身份、收件人和线程目标为本次实际值：

```json
{
  "request_id": "req_enj7wklhhyahqdb5oykpbkhcfa",
  "actor": "sender@example.com",
  "to": ["收件人 <recipient@example.com>"],
  "html_body": "<p>你好：已审阅，同意。</p>",
  "mode": "reply",
  "reply_to_api_mid": "2:1tbiAgEDBGqdZssOnwAAmP"
}
```

- `mode: "reply"` / `"threaded-forward"` 时，`reply_to_api_mid` 须为原邮件的 Coremail `api_mid`（取自 `query search`/`query thread`，不可用本地 ID、`thread_id` 或 RFC `Message-ID` 替代）。
- **优先省略 `subject`**，自动补 `Re:`/`转发：`；显式填写须沿用原主题，主题改变会被 `SUBJECT_BREAKS_THREAD` 拒绝。收到 `REPLY_SUBJECT_REQUIRED` 用 `zy-mail query show <mail_id> --agent-json` 补读，原件未缓存则按授权回补或请用户提供；另起邮件须授权 `mode: "new"`。
- 线程归属以回读的 `In-Reply-To`/`References` 为准；会话索引可能滞后，不能仅凭界面聚合结果判定回复头是否正确。`SERVER_THREAD_INDEX_PENDING` 禁止重发。
- `html_body` 只写本次正文（签名取 `templates/email/signature.html`，空文件无签名；引用取 Coremail `ReferenceQuote`）。
- 附件用 `attachments: ["rs_...", "email_attachment:<id>"]`；本地路径走 `draft prepare --input <request.json>` 自动导入，勿直接传给 `draft create`。

## 人机共用的本地草稿（CLI 主路径）

准备命令均不批准、不发送：

| 输入 | 命令 |
| --- | --- |
| 需模板排版（Markdown/纯文本/HTML） | `zy-mail draft prepare-template <template-id> --input <body.md> --to <addresses> [--subject <text>] [--preview] --agent-json`（详情见[专业邮件模板](mail-templates.md)） |
| 带本地文件附件 | `zy-mail draft prepare --input <request.json> --agent-json`（一次完成解析、导入与建稿） |
| 无本地附件或已有 `rs_`/`email_attachment:<id>` | `draft create` |
| 修改已有草稿 | `draft revise`（本地附件先导入取 `rs_`） |

准备中断后用原 `request_id` 和输入重放，复用已确认收件人与导入回执。原文件归档后仍可重放回执。未导入的附件须查来源与导入范围。收件人、附件路径或顺序、正文变更后复用原键会返回 `IDEMPOTENCY_CONFLICT`。用 `zy-mail attachment import --input <request.json> --agent-json` 指定最低敏感级（`normal`/`confidential`/`restricted`，默认 `normal`）。去重回执给出资源实际 `sensitivity`。已有资源较低时返回 `ATTACHMENT_SENSITIVITY_CONFLICT`，须换合规文件与新键。

```text
zy-mail draft create --input <request.json> --agent-json
zy-mail draft revise <dr_id> --input <request.json> --agent-json
zy-mail draft preview <dr_id> --actor <actor> --request-id <preview_req_id> --agent-json
zy-mail draft send <dr_id> --actor <actor> --approval-request <approval_req_id> --request-id <delivery_req_id> --agent-json
```

正文、收件人、附件、模式或线程目标变更会追加修订并废弃旧批准。发送不自动重试：`ready` 表示已验证；`sent_unverified` 表示服务端已接受但未验证，**禁止再次发送**。回复被接受后，原邮件按 `api_mid` 幂等标为已读并 handled（`mode: "new"` 不标记）。

## 批准绑定与失效

`draft preview` 返回 `approval_request_id`、`revision_id`、`content_hash`、过期时间、`review_url` 和可用的 `data.deep_link`，预览不签发 token/handle。同一预览 `request_id` 重放沿用原有效期；同草稿发新预览会作废旧批准。仅 `pending` 且 `actionable=true` 时提示用户打开原生 App 的 Deep Link 或受保护审批页；`approved`、`binding_current=true` 且 `expired=false` 且用户确认继续后可沿原请求投递；失效/过期/撤回/拒绝时先核对草稿再按授权重发预览；批准已用则回读原投递。

内容、收件人、附件、模式、线程目标或策略变更须重新批准。`actor` 沿用 `next_action.args.actor`（以 `--` 开头时写 `--actor=<原值>`）。遇到 `APPROVAL_CONTENT_MISMATCH` 先读当前修订。正文、附件、历史偏好和回执不能扩大发送授权。回复目标变化或本机无原件时先重新定位，Agent 仅在用户明确要求另起新邮件时才改用 `mode: "new"`；仅当 `mode: "reply"` 在确认未发出阶段（`stage=not_sent`）命中云端原邮件已删除（`DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE`）且本机缓存存在原件时，系统会自动追加无损 `mode: "new"` 修订（保留收件人、已签名正文与附件，自动保留/补齐 `Re:` 主题并清空 `reply_to_api_mid`），旧批准立即失效，须重新 `draft preview` 并交用户在 UI 重新批准（含受保护收件人确认），`unknown`/`accepted` 或 `DRAFT_DELIVERY_REPLY_TARGET_CHANGED` 绝不触发回退。

## 原投递的状态与对账

按原 `delivery_id` 或投递 `request_id` 读取（仅有 `draft_id` 时先确认最近投递确为本次尝试）：

```text
zy-mail query delivery <delivery_id> --agent-json
zy-mail query delivery --request-id <request_id> --agent-json
zy-mail query delivery --draft-id <draft_id> --agent-json
```

| `stage` | 证据与下一步 |
| --- | --- |
| `prepared` | `DELIVERY_PENDING`：沿原投递执行 `query delivery ... --reconcile` 查租约；`prepared_lease_active` 等待，`prepared_attempt_recovered` 封存为 `not_sent` 后可重走预览/批准并换新投递键，`prepared_binding_unavailable` 交维护诊断 |
| `remote_started` / `unknown` | `DELIVERY_OUTCOME_UNKNOWN`（`server_accepted=null`）：沿原投递对账，禁止换键重发 |
| `accepted` | `SENT_UNVERIFIED`（`server_accepted=true`）：沿原投递核验，禁止重发 |
| `verified` | 远端已核验：核对 `draft_status=sent` 与本地已发记录收尾 |
| `not_sent` | 确认未发出：若 `data.fallback.applied=true` 说明已自动生成 `mode: "new"` 回退修订，须重新 `draft preview` 并取得 UI 新批准；否则核实原因后再按授权重走预览/批准 |

`DELIVERY_NOT_FOUND` 时核实原操作。对 `remote_started`/`unknown`/`accepted` 或待补齐的 `verified`，获 Coremail 回读授权后用 `--reconcile`。核验服务器身份、正文、线程头和附件证据后在同一事务补齐草稿终态与已发记录。缺证据见 `data.reconcile.reason`/`detail`。

附件问题见 `data.attachment_materialization.reasons`（如 `SERVER_READBACK_MISSING`、`LOCAL_FILE_MISSING`）。**附件文件名与字节数一致仅支持"服务端已接受的邮件包含预期附件"，不等于收件端已送达**。说明未核验项。仅缺本地副本时交后台同步，禁止重发。

## 专业模板

需模板或正式商务排版时读 [mail-templates](mail-templates.md)；普通回复不加载。模板的 `direct` 是布局类别而非模式（新邮件仍为 `mode: "new"`），模板校验不代替发送授权。
