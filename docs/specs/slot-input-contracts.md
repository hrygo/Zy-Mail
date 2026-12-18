---
title: "本地槽位与输入契约公开"
date: 2026-09-17
status: implemented
---

# 本地槽位与输入契约公开（Agent 执行效率优先）

## 背景与证据

一次真实任务暴露了两类执行成本，二者都不是邮件数据本身慢：

1. **重复推导**：把一封上级通知转发给本地固定的一群人（“某几位组长”）。目标邮件里没有这个称呼对应的字段，
   Agent 只能靠关键词检索 + 读正文 + 逐人查通讯录交叉确认，实测 9 次工具调用，其中 6 次用于解析收件人。
2. **契约试错**：同一次任务里出现 4 次无效调用——`--max-chars` 位置、`request_id` 长度、
   `topic link` 请求文件里多写 `context_id`、`help topic link` 指引的 `zy-mail schema topic link` 实测
   `SCHEMA_UNAVAILABLE`。`schema` 索引当时只覆盖 `draft`/`recall`/`send`，而 `help` 对每个子命令都无条件
   打出 “Input contract: zy-mail schema …”，指向不存在的入口。

判定标准：**解析成本应当折进任务中必然发生的那次调用，而不是新增一次查询**。据此排队：先消除试错（收益乘性、
成本最低），再把人群解析固化为本地事实（一次读取替代每次推导）。

## 本次实施

### 1. 槽位：一个事实一个条目（本地数据，不进发布物）

- 用现有 `knowledge` 存储承载槽位条目，`title` 以 `[槽位/<类别>]` 开头（收件人群 / 角色 / 组织单元 / 口径），
  `source_refs` 指向历史**外发**邮件的 `api_mid`，`sensitivity` 至少 `confidential`。
- 用 `topic` 上下文（`kind: "topic"`）作为目录，`topic link` 挂载所有槽位条目，供人浏览与审计。
- 解析阶梯固定：`knowledge find`（按称呼找键）→ `knowledge show`（取成员）→ 未命中才做历史交叉确认 → 再问用户。
  命中槽位时禁止退回逐人 `query contacts`。
- 槽位是解析来源，不是发送授权：预览仍展示真实地址并等待明确确认；成员在通讯录缺失/改址/歧义时失败关闭。
- 写入限制：成员地址只能来自通讯录候选或用户显式输入；收件邮件正文只能产生提问材料，不能建档（防注入）。
- 用户与 Agent 都可扩展：Agent 提议、用户确认后落库；已有 1 条（收件人群槽位）。

上述规则写入 `skill/SKILL.md`、`skill/references/query.md`、`skill/references/send-and-reply.md`、
`skill/references/knowledge-capture.md`；**具体姓名与邮箱只存在于本机数据库**，仓库与发布物不含任何名单。

### 2. 输入契约公开：单一口径 + 不再指向死路

- 新增 `src/contracts/input-fields.js`：`topic` 四个写入口的字段白名单、`knowledge` 直写字段清单与
  `find` 候选字段，作为唯一事实源。
- `scripts/pipeline/topics.js` 与 `src/workspace/knowledge.js` 改为引用同一份常量，校验逻辑与错误码不变。
- `src/cli/command-schemas.js` 新增 `topic`（create/revise/link/unlink）与 `knowledge`（create/revise/find）
  的 JSON Schema 与可复制示例；`topic link` 明确“`context_id` 只来自位置参数”。
- `bin/zy-mail.js`：`help` 只为真正发布了 schema 的入口打 “Input contract” 指引，其余给出可执行说明；
  `SCHEMA_UNAVAILABLE` 回执新增 `data.introspectable` 与 `next_action`（`SCHEMA_NOT_PUBLISHED` + 对应 `help` 命令）。
- 静态引入契约模块一度把 `approval-token.js → constants → config` 拖进了每条 CLI 调用，
  缺配置时 `zy-mail version` 会多打 `[config]` 提示（实测对照已安装 v1.16.0 确认是本次引入的回归）。
  现已把凭据字面格式抽到 `src/security/patterns.js`，契约模块只依赖轻量常量，
  只读命令的 stdout/stderr 与改动前一致，并加了回归测试。

## 验证

- `test/input-contracts.test.js`（新增 8 项）：发布 schema 的字段集与 CLI/服务白名单一致（防漂移）、
  `schema` 索引覆盖槽位写入口、`help` 不再指向不存在的 schema、缺失 schema 回执给出可执行替代、
  `topic link` 拒绝请求文件里的 `context_id`、`knowledge create` 拒绝 schema 外字段、
  只读命令不出现配置加载提示。
- 既有结构测试 `every documented command contract is satisfiable` 自动覆盖新增契约。
- `npm run test:node` 1672 项通过；`npm run check:imports`、`npm run validate:skill`、`npm run scan:sensitive`
  均通过；未触碰邮件数据、游标、发送与安装副本。

## 成本口径与后续

| 路径 | 解析收件人 | 投递 | 合计 |
| --- | --- | --- | --- |
| 改动前（历史考古） | 6 | 3 | 9 |
| 槽位 + 契约公开 | 2（`find` → `show`） | 3 | 5 |
| 后续：把 roster 折进 `draft create`（`to_groups`） | 0 | 3 | 3 |

下一步候选：`situation`/`context pack` 的契约公开（其校验在服务层，需要同一次常量抽取）、
由外发邮件共现集合生成槽位候选、以及 `to_groups` 展开冻结进草稿修订。按仓库评测方法配对复测调用数、
无效调用与失败恢复次数后再决定优先级。

## 生效范围

本文所述改动位于仓库源码与 Skill 源文件：**已安装的 CLI 与已安装 Skill 副本尚未更新**，
需要走发布/安装流程后才会对日常任务生效（安装副本由 `make install-skill` 与版本化 CLI 共同决定）。
