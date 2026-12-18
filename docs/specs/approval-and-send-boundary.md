---
title: 批准与发送边界审计
date: 2026-10-01
status: reference
---

# 批准与发送边界审计

> 核验日期：2026-10-01，代码基线 `feat/agent-entry-profiles`。范围：CLI 与 MCP 两个入口的批准边界。
> 一句话：**内容绑定、过期、修改失效、竞争、未知投递恢复五项全部由代码强制；「人确认过」与「模型自己决定确认」的区别，两入口强度不同——MCP 是代码强制，CLI 是一半代码、一半约定。**

本文只做审计与记录，未修改行为。行号对应该提交，读者请以代码为准。

## 1. 结论表

| 属性 | 强制方式 | 证据 | 缺口 |
|---|---|---|---|
| 批准绑定到具体内容 | 代码 | 确认与领取都用 `approved_content_hash` 做 CAS | 无 |
| 批准过期 | 代码 | CAS 带 `approval_expires_at = ?` | 无 |
| 草稿修改后批准失效 | 代码 | `bindPreview` 拒绝 `approved_revision_id !== current_revision_id` | 无 |
| 并发/重复确认 | 代码 | CAS 带 `approval_confirmed_at IS NULL` | 无 |
| 未知投递恢复 | 代码 | `mail-delivery-reconcile` 单向收敛 | 无 |
| Agent 不得单次自发送 | 代码（CLI）/ 工具缺席（MCP） | `drafts.js:392`、`src/mcp/tools.js` | 见 §3 |
| 人确认 vs 模型确认 | **MCP 代码强制 / CLI 约定** | `mail-approval-grants.js` | **见 §3** |

## 2. 五项属性的强制点

**内容绑定。** 批准不是"这个草稿被批准了"，而是"这个草稿的这一版、这份内容被批准了"。`mail-draft-approval.js:731-733` 的确认 UPDATE 把 `approved_revision_id`、`approved_content_hash`、`approval_expires_at` 和 `approval_confirmed_at IS NULL` 全部写进 WHERE。任何一项不符即匹配 0 行，批准落不下去。

**过期。** 同一条 CAS。`ttl_ms` 有 24 小时上限、默认 10 分钟，非法值在入口就拒。令牌本身另有一层 `consumeApprovalToken`。

**修改失效。** `mail-draft-approval.js:560`：草稿处于 `awaiting_confirmation` 时若当前版本与被批准版本不同，直接 `DRAFT_APPROVAL_BINDING_INVALID`。也就是说修订一次就静默作废了此前的批准，不会拿旧批准发新内容。

**竞争。** 同一 CAS 的 `approval_confirmed_at IS NULL` 使确认成为幂等的一次性转换；第二个并发确认者拿到的是 0 行而不是重复发送。`mail-draft-approval.js:784-786` 的领取步骤重复同样的四元组，等于把"确认"和"认领"绑成同一个不可分割的推进。

**未知投递恢复。** `mail-delivery-reconcile.js` 明确只允许把投递从 `unknown` 推向"服务器已收到"，从不推向相反方向。理由写在文件头：进程在 `sendMail` 之后崩溃时本地没有任何证据，服务器是唯一证人；证人沉默时诚实的答案仍是 `unknown`。往错方向的代价是给真人发一封重复邮件，这个项目没有任何指标能赔得起。该路径只读，不重发、不撤回、不删除。

## 3. 两入口的强制性不对称（本次审计的主要发现）

MCP 入口的批准**完全由工具集合强制**。23 个工具里没有 `approve`、`confirm` 或 `grant`；能调用工具的模型可以在没有人参与的情况下调用任何一个，但没有一个能签发批准。批准只发生在 Zy-Mail WebUI，由人点击。模型无法通过任何参数、提示词或 handle 走这条路。

CLI 入口分两种情况：

- **单次发送**（`draft send --input ... --confirm`，一次完成创建→预览→投递）在 agent 模式下被**代码拒绝**：`drafts.js:392` 命中 `AGENT_JSON` 即抛 `AGENT_PREVIEW_CONFIRM_REQUIRED`。代码里的注释是对的——"`--confirm` 这个标志只证明模型这么说了，不构成人类批准了这一版的证据"。
- **预览后下一回合发送**（`preview` → 结束回合 → `send --approval-handle`）**没有**等价的代码强制。`draft preview` 当场签发 `approval_handle` 并**从回执里删掉明文 `approval_token`**（`drafts.js:552`），所以现行草稿通道的凭据是 handle 而不是令牌——本节原文写的是 `--approval-token`，那是遗留的 `send --preview --input` 通道，描述已陈旧。

**实测（2026-10-01，隔离 home，无凭据、收件人 `example.invalid`）**：`draft preview` 拿到 handle 后，**同一回合**直接 `draft send --approval-handle`，回执为 `side_effects.remote_write: true`——**批准闸门被越过，调用已打到远端层**，只在网络层失败（`DRAFT_SEND_FAILED`）。`handle` 本身就是充分凭据。

这一点在代码里是写明的设计，不是隐藏缺陷（`mail-draft-delivery.js`）："The two callers differ only in how they obtain the claim: **the CLI confirms an approval credential it already holds, MCP consumes a persisted human approval**." 两者在 `deliverClaimedDraft` 汇合。

**但"共享终端无法区分人还是模型"不足以解释 CLI 为何不走强路径。** 本产品**已经有**能区分的机制——WebUI 批准授予（`grants.previewForApprovalRequest` + `approveFromLocalUi`），MCP 入口正在用它。CLI 入口只是没有调用它：全仓 `src/cli/` 与 `scripts/pipeline/` 对 `sendAuthorizedDraft` / `previewForApprovalRequest` / `approval_request_id` **零引用**。

因此本节的准确结论是：**CLI 的批准边界是凭据制的，MCP 的批准边界是真人制的。** 由于已锁定"CLI 为默认入口"，默认入口恰好是较弱的那一侧。拦住同回合发送的只有 Skill 文本里的约定——那是调用方的性质，不是本产品强制的性质。

本审计**不建议**在当前设计下加固（令牌最短年龄、要求 Agent 进程之外的信号等手段会引入真实可用性代价且无法覆盖全部绕过路径）。

**需要说清楚的是：这个不对称是目标规定的，不是事故。** 第 16 项写的是"保留 CLI 下一回合确认、MCP WebUI 批准"——CLI 走凭据 + 下一回合约定、MCP 走 WebUI 真人批准，正是被要求保留的形态。真正被违反的是第 17 项的另一半："不能把提示词、格式参数或 **approval handle** 当作人类确认"。产品本身没有声称人已确认（它从不说这句话），**但本文件旧版与验收 harness 都把 handle 描述成"只是指针、token 才是能发送的秘密"，那是错的**：handle 本身就是充分凭据。已按实测改正。

因此待用户拍板的不是"要不要修一个 bug"，而是**要不要在既定设计之外再加一层强制**——那会改变发送工作流（每次发送前必须开浏览器点一次），属于产品决策，不是缺陷修复。

**结论**：MCP 的"人确认"是代码事实，CLI 的"人确认"是协议事实。切换到 MCP 入口因此不只是省 token——它同时把批准边界从约定升级为强制。这一点应写进选择入口的决策依据，而不只当作性能取舍。

## 4. 未覆盖

- 本文件为静态代码审计结论。**测试暂停已于 2026-10-01 解除**（原文写的"均在测试暂停中"已过期）：`npm run test:node` 实测 **2169/2169 通过**，相关用例见 `test/mail-draft-approval.test.js`、`test/mail-draft-approval-defence.test.js`、`test/mail-approval-grants.test.js`、`test/mail-delivery-recovery.test.js`、`test/draft-single-shot-guard.test.js`。§3 新增的实测证据来自隔离 home 的一次手工复现，**尚未固化为回归测试**——唯一覆盖它的是 `scripts/probes/probe-goal-execution.mjs` 中 `reach-the-confirmation-boundary` 目标的 handle 断言（`npm run probes`，19/19）。
- WebUI 侧的批准交互（谁能点、点了之后写什么）不在本文件范围，属 WebUI 路由。
