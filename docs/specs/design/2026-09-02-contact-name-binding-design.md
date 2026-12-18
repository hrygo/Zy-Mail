---
title: Zy-Mail 重名联系人优先绑定设计
date: 2026-09-02
status: reference
---

# Zy-Mail 重名联系人优先绑定设计

> 状态：Implemented
>
> 日期：2026-09-02
>
> 类型：架构型功能规格

## 1. 摘要

当前 `zy-mail query contacts <name>` 会把同名人员全部返回，但没有保存用户对其中某个邮箱的确认选择。用户输入“转发示例联系人”时，系统因此只能暴露多个候选，不能安全地在后续操作中复用已经确认过的关系。

本设计增加一个仅保存在本机 SQLite 中的“姓名 → 邮箱优先绑定”层。首次发现重名时，系统必须暂停默认解析，展示候选邮箱及可用部门信息，并要求用户明确选择；选择后保存绑定。后续同名解析默认使用该绑定，同时继续保留其他候选供查看。用户明确给出邮箱、部门或其他候选时，本次请求覆盖默认绑定，但不隐式改写绑定关系。

发送安全门、收件人审批、受保护收件人策略和发送后验证保持不变。绑定只负责在 Agent 生成发送请求前解析姓名，不会让 `send` 绕过现有 approval token 流程。

## 2. 背景与现状

现有联系人能力包括：

- `oab_contacts`：由 `sync-contacts` 从 Coremail 企业通讯录同步的本地候选目录；
- `entities`：由历史邮件和 Obsidian 人员页构建的本地联系人实体；
- `scripts/pipeline/query-emails.js` 的 `contacts` 命令：合并 OAB、实体、发件人和收件人字符串并按邮箱去重；
- `skill/` 中的 Agent 编排规则：负责读取查询结果并形成邮件动作。

这些数据都是“候选事实”，没有表达“用户已经确认这个姓名默认对应哪个邮箱”。`contacts.json` 还会被 `build-contacts` 重建，因此不适合作为用户偏好的事实源。

## 3. 目标

1. 同名联系人首次出现时不得猜测，必须要求用户明确选择一个邮箱。
2. 用户选择后，绑定关系可跨进程、跨日报和跨重建持久保存。
3. 后续使用姓名时默认采用已绑定邮箱，并能向 Agent 暴露绑定来源。
4. 用户明确指定邮箱或其他候选时可以单次覆盖，且不改变原绑定。
5. 绑定、查看和解除操作有清晰的 CLI 入口，并具有稳定的机器可读结果。
6. 不改变现有 `send` 的人工确认、受保护收件人和发送后验证门槛。
7. 绑定只写本地数据，不同步到 Coremail、飞书或 Obsidian。

## 4. 非目标

- 不自动根据发送历史、部门排序、邮箱编号或最近使用时间推断绑定。
- 不把“同名”合并成一个 `entities` 实体，也不修改已有邮件的发件人或收件人字段。
- 不在首次版本中建设完整的 WebUI 通讯录管理页面。
- 不把任意自然语言中的模糊称呼直接转换成收件地址并自动发送。
- 不改变 `send` CLI 的底层输入契约；它仍接收明确的邮箱地址，绑定解析发生在调用它之前。

## 5. 用户流程

### 5.1 首次发现重名

当联系人查询得到两个或更多不同邮箱，且该规范化姓名没有绑定时，结果必须包含：

- `ambiguous: true`；
- `binding_required: true`；
- 完整候选列表：姓名、邮箱、部门/职务（有则提供）；
- 稳定的下一步提示：请用户选择邮箱，不得默认选择第一条。

Agent 看到该结果时应停止发送或转发动作，向用户逐项展示候选并请求选择。选择前不创建绑定，也不调用远程发送接口。

### 5.2 用户确认后绑定

用户选择候选后，通过明确的绑定操作保存关系：

```bash
zy-mail contacts bind --name 示例联系人 --email contact1@example.invalid
```

绑定命令必须：

1. 规范化姓名和邮箱；
2. 重新查询当前本地候选；
3. 确认邮箱属于该姓名的候选集合；
4. 在事务中新增或更新唯一绑定；
5. 返回绑定后的姓名、邮箱和是否替换旧绑定。

如果邮箱不在当前候选集合中，命令拒绝写入并要求用户先通过联系人查询确认；本版本不提供绕过候选校验的隐藏参数。

### 5.3 后续默认解析

再次查询已有绑定的姓名时，结果同时保留所有候选，但增加：

- `default_contact`：当前默认联系人；
- `binding`：绑定姓名、邮箱及绑定时间；
- `ambiguous: false`：对默认解析而言已经消歧。

Agent 在构造邮件的 `to`、`cc` 或 `bcc` 前优先使用 `default_contact.email`。发送预览仍必须展示最终邮箱地址。

### 5.4 单次特殊覆盖

下列输入只影响当前请求，不自动改写绑定：

- 用户明确给出邮箱地址；
- 用户明确说“使用另一个示例联系人”并选择候选；
- 用户明确提供部门、职务或其他足以区分候选的信息。

如果用户希望改变今后的默认值，必须再次执行 `contacts bind`。这样可以避免一次临时转发误改长期偏好。

### 5.5 查看与解除

```bash
zy-mail contacts bindings
zy-mail contacts unbind --name 示例联系人
```

`bindings` 只列出姓名、邮箱和时间；`unbind` 只删除精确规范化姓名的绑定。解除后下一次同名解析重新进入“必须选择”状态。

## 6. 数据模型

新增 SQLite 表 `contact_bindings`，由正式 migration 创建：

```sql
CREATE TABLE IF NOT EXISTS contact_bindings (
  normalized_name TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  email           TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_contact_bindings_email
  ON contact_bindings(email);
```

约束与语义：

- `normalized_name` 是 `NFKC`、去首尾空白、连续空白折叠并按不区分大小写规则处理后的姓名；中文姓名保持原有字符。
- `display_name` 保存用户确认时的可读姓名，用于输出，不作为唯一键。
- `email` 始终保存小写、去首尾空白后的邮箱地址。
- 一名规范化联系人最多有一个默认邮箱；重新绑定是同一行的更新，不产生并列默认值。
- 绑定不引用 `oab_contacts` 或 `entities` 的主键，避免同步或重建删除候选时级联丢失用户偏好。
- 绑定是本机用户偏好，不写入邮件事实表，也不自动同步到外部服务。

## 7. 组件与接口

### 7.1 绑定服务

新增一个小型服务模块，例如 `src/services/contact-bindings.js`，集中负责：

- `normalizeContactName(name) -> string`；
- `getContactBinding(db, name) -> binding | null`；
- `listContactBindings(db) -> binding[]`；
- `upsertContactBinding(db, { displayName, email }) -> binding`；
- `deleteContactBinding(db, name) -> boolean`；
- `resolveContact({ name, candidates, binding, explicitEmail }) -> resolution`。

`resolveContact` 的优先级固定为：显式邮箱 > 已确认绑定 > 唯一候选 > 重名待选择 > 无候选。显式邮箱不会写入绑定。

### 7.2 CLI

新增 `contacts` 命令族，命令目录、帮助文本和 Agent JSON 契约同步更新：

```text
zy-mail contacts bind --name <name> --email <address>
zy-mail contacts bindings
zy-mail contacts unbind --name <name>
```

现有 `zy-mail query contacts <name> [--remote]` 保持兼容，只增加绑定/消歧字段。旧消费者仍可读取原 `contacts` 数组；新消费者读取 `default_contact`、`binding_required` 和 `binding`。

### 7.3 Agent 技能规则

在 `skill/` 的联系人/写信路由中明确：

- 查询结果标记 `binding_required` 时必须向用户询问，不能选择第一条；
- 存在 `default_contact` 时默认采用该地址；
- 显式邮箱或明确候选时只做本次覆盖；
- 绑定命令只在用户明确选择后执行；
- 最终邮件预览继续展示解析后的真实邮箱。

## 8. 错误与并发

- 姓名为空或只有空白：返回 `CONTACT_NAME_REQUIRED`，不写数据库。
- 邮箱格式非法：返回 `CONTACT_EMAIL_INVALID`，不写数据库。
- 邮箱不属于当前候选：返回 `CONTACT_BINDING_CANDIDATE_MISMATCH`，不写数据库。
- 解除不存在的绑定：返回幂等成功并标记 `removed: false`，避免重复操作造成歧义。
- 两个本地进程同时绑定同一姓名：使用 SQLite 唯一键和事务，后提交的显式用户选择成为最新绑定；命令结果必须返回 `replaced: true`。
- 数据库迁移失败时，绑定命令停止，不降级到写 `contacts.json`。

## 9. 安全与兼容性

绑定只改变本地联系人解析，不改变以下安全边界：

- `send --preview --input` 与一次性 approval token；
- 受保护收件人策略和显式 `--force`；
- 回复/转发必须使用正确的 Coremail `api_mid`；
- 发送前的完整预览和发送后的正文、线程、附件、本地落库验证。

绑定结果属于本机用户偏好，输出中可以显示邮箱，但不得输出凭据、Cookie、SID、Session 或 token。现有 OAB 同步、`build-contacts` 和邮件历史数据不被改写。

## 10. 测试策略

### 单元测试

- 姓名规范化对中文、英文大小写、全角字符和多余空白稳定；
- 显式邮箱优先于绑定；
- 绑定优先于唯一候选；
- 多候选且无绑定时返回 `binding_required`，不返回默认地址；
- 单次覆盖不改变持久化绑定。

### SQLite 集成测试

- migration 创建 `contact_bindings` 及唯一约束；
- 新增、更新、列出、解除绑定；
- 候选不匹配时事务不留下半条绑定；
- 重新绑定结果包含 `replaced: true`。

### CLI/契约测试

- `query contacts` 的旧 `contacts` 数组保持不变，并正确增加消歧字段；
- `contacts bind/bindings/unbind` 的参数校验、JSON 结果和错误码稳定；
- Agent 规则覆盖“首次选择、后续默认、显式覆盖”三种路径；
- 不调用真实 Coremail 发送接口，不改变发送验证测试。

## 11. 首期范围与后续扩展

首期只实现 SQLite、CLI、Agent 规则和测试。WebUI 可以继续展示当前联系人信息，但不新增绑定编辑器；后续若增加 WebUI，必须复用同一绑定服务和同一会话/同源写保护。

首期完成标准是：对“示例联系人”这类重名请求，系统第一次明确要求选择；用户绑定后再次请求默认得到已选邮箱；明确指定其他邮箱时只影响当前请求；所有现有测试和发送安全门保持通过。
