---
title: Zy-Mail 人类回复/转发与收件人体验设计
date: 2026-09-13
status: reference
---

# Zy-Mail 人类回复/转发与收件人体验设计

**日期：** 2026-09-13
**状态：** 已确认，进入实现
**关联：** ISS-040、ISS-040A、ISS-040B、ISS-040C、ISS-033

## 1. 背景与问题

Zy-Mail 已经在阅读视图、线程时间线和 Today 工作台提供回复/转发入口，但当前 `TodayReplyComposer` 将人类操作送入 `mail_drafts → preview → approval token → send`。这条链路的领域语义是 Agent 提案等待用户审批，不适合“用户本人写作并点击发送”的行为。

ISS-040A/B 已建立独立的人类 Compose Session、新邮件直发、附件 staging、幂等、发送回读和 token 化编辑器。本设计将同一人类出站领域扩展到回复和转发，并修正 ISS-033 的编排路径；`mail_drafts` 继续只承载 Agent 生成内容。

## 2. 产品决策

人类出站只有一个 Compose 编辑器，使用三个明确模式：

| 操作 | Compose 模式 | Coremail 线程目标 | 默认收件人 |
| --- | --- | --- | --- |
| 新邮件 | `new` | 无 | 空 |
| 回复 | `reply` + `reply_scope=sender` | 原邮件 | 原发件人或 Reply-To |
| 回复全部 | `reply` + `reply_scope=all` | 原邮件 | 原发件人 + 原 To/Cc，排除自己 |
| 转发 | `forward` | 原邮件 | 空，可显式带入原参与人 |

以上模式均：

- 写入 `human_compose_sessions`，不写入 `mail_drafts`；
- 自动保存当前编辑版本，不生成 revision 和 approval token；
- 用户点击「发送」即形成明确的人类授权；
- 共享收件人策略、正文清洗、附件 staging、Coremail transport、发送核验和已发送落库；
- 不把 `reply_to_api_mid`、本地文件路径或 Coremail session ID 暴露给前端作为可编辑字段。

## 3. 目标绑定与发送数据流

前端创建回复/转发会话时只提交本地 `source_email_id` 和意图，不提交可伪造的 `api_mid`：

```text
阅读入口
  → POST /api/compose-sessions { mode, reply_scope?, source_email_id }
  → 服务端从 emails 解析并锁定 api_mid + RFC Message-ID + 参与人快照
  → 返回可编辑的人类 Compose Session
  → 自动保存用户收件人、主题、正文和附件
  → 发送前用精确 api_mid readMessage() 再校验 RFC Message-ID
  → ApiSession.sendMail({ ..., replyTo: lockedApiMid })
  → Coremail getInitCompose + 引用/签名合并 + deliver
  → 只读回读核验、落库、原邮件已读/已处理
```

目标绑定只在创建时确定，PATCH 不能修改模式、目标或回复范围。发送前如果目标消失、`api_mid` 无效或 RFC Message-ID 变化，返回明确错误并禁止投递。

`ApiSession.sendMail` 当前对线程发送使用 `getInitCompose(ctype=reply)`。回复与转发的产品差异由 Compose 意图和用户收件人规则表达；服务器仍负责保留 Coremail 的线程引用、签名和原文结构。转发附件是否由 Coremail 初始化状态自动继承，必须在真实 Coremail smoke 中确认；若未继承，发送服务必须从源邮件受控复制附件，不能静默丢失。

## 4. 统一 Compose UX

所有入口打开同一个 focused Compose View；不再挂载 `TodayReplyComposer`，也不在阅读页维护另一套输入状态。

### 顶部上下文

- 标题随模式显示「写邮件」「回复邮件」「转发邮件」；
- 回复/转发显示只读来源卡片：发件人、主题、时间、原参与人数和附件数；
- 目标绑定不可编辑，但提供「打开原邮件」动作；
- 保存状态使用用户语言：「正在保存」「已保存于…」「保存失败」。

### 收件人区域

- To 默认展开；Cc/Bcc 使用「添加抄送」「添加密送」渐进展开；
- 回复全部产生自动 Cc 时自动展开 Cc；
- 每个 chip 可删除，自动带出的 chip 带「原邮件」来源标识；
- 发送前按最终 To/Cc/Bcc 再做一次去重、保护收件人检查和风险提示；
- 不显示 `approval`、`revision`、`draft` 等 Agent 术语。

### 正文与附件

- 会话只保存用户输入的正文；Coremail 引用正文和签名显示为只读的「原邮件引用」摘要，不让用户编辑服务端引用；
- 回复/转发显示原邮件引用与附件数量；用户新增附件仍走本地 opaque staging；
- 转发默认保留线程上下文，但不自动把原收件人暴露给新收件人；
- 发送期间锁定编辑器、收件人、附件和发送按钮；Coremail 已接受但回读失败时只显示「邮件可能已经发送，请重新核验」，不提供重发。

## 5. 收件人搜索与自动带出

### 联系人搜索

三个地址字段共用 `RecipientPicker`：

- `GET /api/contacts?query=<text>&limit=<n>`，只读、LocalSession、same-origin、no-store；
- 搜索现有本地 OAB、`entities`、历史发件人和历史 To/Cc，复用 `searchLocalContactCandidates`；
- 结果按精确邮箱、精确姓名绑定、OAB、历史往来排序并去重；
- 每项展示姓名、邮箱、部门/职务和来源；
- 输入停止约 200ms 后搜索，至少输入 1 个字符，最多返回 20 项；不对外部服务做逐字远程模糊查询；
- 支持鼠标、上下键、Enter、Esc，使用 `aria-combobox`、`aria-expanded` 和 `aria-activedescendant`；
- 输入完整邮箱后按 Enter 或失焦仍可手动添加；
- 姓名匹配多个地址时不自动猜测，用户必须选择具体地址；
- 选中的联系人传输时只使用规范化 bare email，展示姓名仅作为本地 UI 信息。

### 回复默认收件人

- 收件邮件的「回复」：To = `Reply-To`（如果本地数据可用），否则 From；Cc 为空；
- 收件邮件的「回复全部」：To = Reply-To/From；Cc = 原 To + 原 Cc，排除当前账号、To 中的地址和跨字段重复；
- 发件箱邮件继续回复时：To = 原 To，Cc = 原 Cc，排除当前账号和重复地址；
- 原邮件缺少可用收件人时允许打开编辑器，但发送前以 `COMPOSE_RECIPIENTS_REQUIRED` 阻断；
- 默认规则由服务端计算，前端不根据不完整的列表字段自行猜测。

### 转发的参与人选择

转发 To/Cc/Bcc 初始为空。编辑器提供「从原邮件参与人添加」：

- 分组展示原发件人、原收件人、原抄送人和会话参与人；
- 支持多选，并为每项选择「添加到收件人」或「添加到抄送」；
- 一键添加是显式动作，选择结果可逐项撤销；
- 不默认复制原 To/Cc，避免把原邮件的收件关系泄露给新收件人。

## 6. API 与持久化边界

### Compose Session 创建

在现有接口上以可选字段向后兼容扩展：

```json
{
  "request_id": "req_…",
  "mode": "reply",
  "reply_scope": "all",
  "source_email_id": 123
}
```

`mode=new` 不允许 `source_email_id`；`reply`/`forward` 必须提供有效源邮件。PATCH 只接受 To/Cc/Bcc、主题、正文和 `expected_version`。

Session DTO 增加只读 `intent`：

```json
{
  "mode": "reply",
  "reply_scope": "all",
  "source": {
    "subject": "…",
    "from": { "name": "…", "email": "…" },
    "to": [],
    "cc": [],
    "date": "…",
    "attachment_count": 1
  }
}
```

`intent` 不返回 `api_mid`、本地路径、Coremail session ID 或正文内容。

### 数据库新增字段

在现有 `human_compose_sessions` 上追加：

- `compose_mode`：`new | reply | forward`；
- `reply_scope`：`sender | all`；
- `source_email_id`：本地源邮件外键；
- `reply_to_api_mid`：服务端内部线程目标；
- `reply_target_rfc_message_id`：创建时的目标身份快照；
- `target_snapshot_json`：只读来源参与人和显示摘要。

发送 `content_hash` 必须包含模式、回复范围和目标身份，防止同一发送请求在目标或意图变化后被错误重放。

## 7. 安全、错误与状态

- 人类回复/转发不接受 `approval_token`，不调用草稿服务，不启动发送 CLI；
- 所有状态变更继续使用 LocalSession、实际本地 host、same-origin、`x-zymail-ui` 和 no-store；
- 服务端对联系人查询做长度、控制字符和 limit 校验；
- 保护收件人检查覆盖 To/Cc/Bcc，自动带出的地址也必须经过同一策略；
- 目标不可用：`COMPOSE_REPLY_TARGET_UNAVAILABLE`；
- 目标身份变化：`COMPOSE_REPLY_TARGET_CHANGED`；
- 模式/目标字段被 PATCH：`COMPOSE_INPUT_INVALID`；
- Coremail 已接受后任何异常统一为 `sent_unverified`，禁止自动重发；
- 回复/转发只有在 Coremail 接受后才调用现有原邮件 settled/handled 逻辑，且只匹配精确目标邮件。

## 8. Token 与视觉约束

复用现有 `tokens.css` 的 `--space-*`、`--font-*`、`--radius-*`、`--border-*`、`--text-*`、状态色、`--focus-ring` 和 `.btn` 体系。只增加真正的产品级 compose primitive，例如联系人弹层最大高度、上下文面板语义色和来源 chip 语义色；不在组件中写新的 hex、rgba、圆角或阴影常量。

联系人弹层使用现有 focus ring，自动带出使用 info 状态 token，冲突使用 warning token，失败使用 danger token。移动窄屏将候选列表扩展为可滚动全宽面板，保留键盘焦点和 reduced-motion 约束。

## 9. 验收标准

- 新邮件、回复、回复全部、转发均只调用 human Compose API，不出现 `mail_drafts` 或 approval token；
- 阅读视图、线程时间线、Today 工作台的回复/转发入口均进入统一 Compose View；
- To/Cc/Bcc 均支持联系人搜索、键盘选择、手动邮箱、去重和保护策略；
- 回复默认收件人、回复全部自动 Cc、发件箱继续回复和转发参与人选择符合本设计；
- 目标身份变化或源邮件失效时发送被阻断；
- Coremail 线程引用只出现一次，签名和原文由服务端处理；
- 发送幂等、`sent_unverified`、刷新恢复、版本冲突和原邮件处理状态不回归；
- Compose 新增 CSS 全部引用产品 token；
- Node、WebUI、typecheck、build 和 diff hygiene 全部通过；
- 真实 Coremail smoke 在具备测试邮箱时单独执行，验证转发引用附件是否由 Coremail 自动继承。

## 10. Issue 记录策略

新增 ISS-040C 记录本次扩展，保持 040A/B 已完成新邮件能力的历史准确性。ISS-033 继续保留入口修复事实，但在实现记录中注明其草稿式编排由 040C 替换；不删除历史测试或 Agent 草稿能力。
