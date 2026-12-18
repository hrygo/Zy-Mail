---
title: Agentic 专业邮件模板与写作设计
date: 2026-09-02
status: reference
---

# Agentic 专业邮件模板与写作设计

**日期：** 2026-09-02  
**状态：** 待用户审阅  
**范围：** CLI / Agent；不包含 WebUI 编辑器

## 目标

为 `zy-mail` 增加一套克制、正式、可定制的邮件写作能力：模板定义字体、字号、字重、字色、布局和规范话术，Agent 结合用户意图、邮件上下文和线程关系生成完整草稿，现有 CLI 负责预览、确认、安全投递和发送后验证。

第一期不把模板设计成机械的变量替换器，不要求用户使用 `--template <id> --vars <json>` 组织内容，也不改变现有 `zy-mail send --preview --input` 的安全发送契约。

## 现状与兼容边界

- `scripts/pipeline/send-mail.js` 已支持 HTML 正文、附件、普通新邮件、线程回复和线程式转发。
- `src/security/approval-token.js` 会对收件人、主题、最终 HTML、附件、模式和 `replyTo` 生成一次性 approval token；该安全门必须继续覆盖 Agent 生成后的最终内容。
- `src/auth/api-session.js` 的线程回复会从 Coremail 初始化上下文中保留服务端签名和 `ReferenceQuote`，并由服务端维护回复头；模板能力不能绕过这条链路。
- 现有不带模板字段的 JSON 发送请求必须保持可用；模板缺失、不可解析或不兼容时，Agent 可回退到现有普通 HTML 写作流程，CLI 不应因模板功能安装状态改变而拒绝既有请求。
- 不引入 Playwright 到发送链路，不把密码、Cookie、SID、token 或邮件正文写入模板元数据和日志。

## 设计概览

### 1. Skill 是写作编排层

`../skill/SKILL.md` 和 `../skill/references/send-and-reply.md` 负责告诉 Agent：

1. 识别新邮件、线程回复、线程式转发三种意图。
2. 唯一定位回复/转发目标，并取得原邮件 Coremail `api_mid`。
3. 读取适用的模板规范，而不是把模板当作句子占位符集合。
4. 先形成语义提纲，再生成主题、抬头、正文、行动项、结尾和签名。
5. 生成最终 HTML 草稿后，执行模板校验和发送预览。
6. 预览后等待用户明确确认；用户修改内容、目标、附件或线程目标时重新预览。

Agent 最终仍生成现有 `send-request-v1` 所需的 `to`、`cc`、`bcc`、`subject`、`html`、`attachments`、`mode` 和 `replyTo` 字段。模板选择属于写作阶段的上下文，不成为发送命令的强制参数。

### 2. 模板是“设计与话术契约”

内置模板采用目录包形式，建议结构如下：

```text
templates/email/professional-formal/
├── manifest.json
├── style.yaml
├── voice.md
├── layout.html
├── signature.html
└── assets/
```

- `manifest.json`：模板 ID、显示名、版本、适用场景、兼容能力和必需区块。
- `style.yaml`：字体族、基础字号、标题层级、字重、字色、背景色、行距、最大宽度、区块间距、链接/表格/按钮样式等设计 token。
- `../voice.md`：正式程度、称谓、开场、转折、请求、截止时间、结尾和禁用表达等写作规范。
- `layout.html`：抬头区、正文容器、签名区和页脚的稳定结构；正文由 Agent 生成后嵌入，不规定每句话。
- `signature.html`：默认签名区，可被用户本地副本覆盖。
- `assets/`：Logo、签名图片等随模板管理的资源；不得从邮件正文中的外部 URL 自动下载。

模板可提供少量稳定的结构片段，但不提供面向用户的自由变量 API。动态事实、收件人关系、上下文和语义内容由 Agent 负责生成。

### 3. 用户定制采用覆盖，不改安装包

内置模板随项目发布；用户定制放在 `~/.zymail/data/mail-templates/`，按模板 ID 覆盖对应文件。覆盖规则采用逐文件优先级：用户文件存在时覆盖内置文件，缺失文件继续使用内置版本。

第一期重点支持签名、品牌色、Logo、字体偏好、称谓和固定话术的定制。用户文件使用原子写入或安全复制；损坏的用户覆盖文件只影响该模板，不能破坏既有发送能力。

### 4. CLI 只负责发现、校验和安全发送

新增只读/本地写入的模板管理入口，具体命令以当前 CLI 路由约定为准：

```text
zy-mail template list
zy-mail template show <id>
zy-mail template validate [<id>]
zy-mail template init <id>       # 可选：复制用户可编辑覆盖包
```

第一期不新增 `send --template` 或 `--vars`。Agent 读取模板规范并生成最终请求后，继续调用：

```text
zy-mail send --preview --input <request.json>
```

`template validate` 检查模板包的结构、字段、样式 token、必需区块、路径边界和 HTML 安全约束；它不发送邮件，也不读取远端邮件。

## 写作与发送数据流

```text
用户意图/原邮件/线程
        ↓
Skill 识别意图与目标
        ↓
加载专业模板包（视觉规范 + 话术规范 + 布局）
        ↓
Agent 形成语义提纲并生成正文/主题/签名
        ↓
模板校验最终 HTML（结构、样式、安全、必需区块）
        ↓
生成现有 send-request-v1
        ↓
zy-mail send --preview --input
        ↓ 用户明确确认
        ↓
同一输入 + 一次性 approval token
        ↓
Coremail 发送与发送后正文/线程/附件/本地落库验证
```

### 新邮件

Agent 使用 `layout.html` 组织完整 HTML，插入经过语境改写的抬头、正文、行动项和签名。收件人、抄送、密送仍由当前请求明确给出，不从模板隐式恢复。

### 线程回复

Agent 只生成新的回复内容和自定义签名区；发送时必须传递原邮件的 Coremail `api_mid`。Coremail 返回的服务端签名和 `blockquote.ReferenceQuote` 必须继续由 `composeReplyContent` 合并进入最终正文。若模板自定义签名与服务端签名重复，应在草稿校验阶段提示并按明确的签名策略去重，不能删除或伪造服务端引用。

### 线程式转发

Agent 生成转发说明和必要的上下文摘要，显式使用 `mode: "threaded-forward"` 及原邮件 `api_mid`。不能因为主题包含“转发”就推断线程目标，也不能手工拼接引用替代 Coremail 初始化。

## 富媒体兼容策略

第一期把富媒体分为两个兼容等级：

- **稳定等级：** HTML 字体、字号、颜色、分隔线、表格、链接、抬头/签名布局和普通附件。这些能力使用现有 `html` 与 `attachments` 字段。
- **能力探测等级：** Logo、签名图片和正文内嵌图片。只有在当前 Coremail `compose` 接口的附件/内嵌资源契约被真实探测并有测试覆盖时，才使用 CID 或内嵌附件；否则不自动下载外部图片、不注入未验证字段，并在校验结果中明确提示。

任何资源路径必须位于模板包目录或用户允许的 Zy-Mail 数据目录内。模板校验拒绝目录穿越、外部 URL 自动抓取、脚本、事件属性、危险协议和未经允许的 HTML 标签/属性。

## 错误处理

- 模板 ID 不存在：返回可操作的本地错误，提示 `template list`；不触碰远端。
- 模板文件缺失或解析失败：`template validate` 失败；Agent 可回退到无模板写作，但必须在草稿说明中标注使用了回退规范。
- 最终 HTML 不符合模板安全/结构约束：停止预览或要求修正，不发送。
- 回复目标无法唯一定位、`api_mid` 缺失或 Coremail 初始化内容不完整：停止发送，不能改成普通新邮件。
- approval token 摘要不匹配、过期或已使用：保持现有 `needs_user_action` 语义，不自动重发。
- 发送后验证不完整：继续返回 `sent_unverified`，禁止因为模板流程而自动补发。

## 验证策略

### 单元测试

- 模板包发现、内置/用户逐文件覆盖和路径边界。
- `manifest.json`、`style.yaml`、必需 HTML 区块和写作规范的校验。
- 最终 HTML 的危险标签、外部资源、重复签名和必需结构检测。
- 新邮件、回复、线程式转发三种 Agent 请求的规范化结果。
- 旧版无模板发送请求保持原有规范化结果。

### 集成测试

- 模板生成的最终 HTML 进入 approval token 的摘要，预览后任何改动都会失效。
- 回复仍调用 Coremail 初始化，并保留服务端签名、`ReferenceQuote` 和线程目标。
- 模板错误不会触发远端调用。
- CLI `template` 命令的 JSON/退出码符合现有 `command-result-v1` 约定。

### 验收命令

实现后至少运行项目已有的 Node/WebUI 测试、导入检查、模板/Skill 校验、命令目录一致性检查和完整 `verify` 门禁；若增加内嵌媒体能力，还必须增加针对真实请求形状的 API 模拟测试。

## 非目标

- 第一阶段不做 WebUI 富文本编辑器。
- 不做 AI 自动发送，不降低人工确认、受保护收件人和发送后验证门槛。
- 不建立收件人通讯录模板或隐式收件人列表。
- 不将模板变成通用脚本执行环境，不支持模板内嵌 JavaScript。
- 不在未验证 Coremail 接口前承诺跨客户端一致的正文内嵌图片效果。

## 预计影响文件

后续实施计划将按独立可验证切片处理，预计涉及：

- `templates/email/professional-formal/*`：内置专业模板包。
- `src/services/email-template-profile.js`：模板发现、覆盖和校验边界。
- `scripts/pipeline/email-templates.js`：模板 CLI 入口。
- `src/cli/command-catalog.js`、CLI 路由：新增本地模板命令。
- `../skill/SKILL.md`、`../skill/references/send-and-reply.md`：Agent 写作编排与模板使用规范。
- `test/*`：模板、CLI、发送安全和线程兼容测试。
- `../docs/USER_GUIDE.md`、`../docs/DEVELOPMENT.md`、`../CHANGELOG.md`：用户与开发文档。

现有 `send-mail.js`、`approval-token.js` 和 `api-session.js` 只有在验证确实需要时才修改；默认目标是让模板能力作为上游写作/校验层接入，不重写稳定的投递链路。
