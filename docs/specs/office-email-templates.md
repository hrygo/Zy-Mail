---
title: 办公邮件模板与 Markdown 转 HTML
date: 2026-11-21
status: implemented
---

# 办公邮件模板与 Markdown 转 HTML

## 目标

让 WebUI 写邮件和 CLI/Agent 共用同一组办公邮件版式，把用户已有正文、Markdown 或纯文本转换成可直接编辑、校验和发送的静态 HTML 邮件正文。

模板只改变视觉结构和正文语义样式，不改变原邮件发送、线程回复、附件、批准和发送后核验链路。

## 内置模板

| ID | 名称 | 适用场景 |
| --- | --- | --- |
| `bank-office` | 日常正式办公 | 日常沟通、事项确认、资料提交、一般性工作汇报 |
| `bank-notice` | 通知与提醒 | 通知发布、事项提醒、截止时间确认、集中注意事项 |
| `bank-minutes` | 会议纪要与项目进展 | 会议纪要、项目周报、阶段进展、决议与行动项 |
| `professional-formal` | 正式商务邮件 | 保留既有的中立商务模板，不表达特定机构视觉语言 |

三个 `bank-*` 模板沿用在 `zhongyuan-bank-ppt` 技能中定义的固定视觉 token：主色 `#003584`、辅助蓝 `#195E99`、浅蓝承托 `#EEF4FB`、浅边框 `#D5E1EF`、正文深色 `#172B4D`、次要文字 `#5B6573`、强调红 `#C00000`。主色只用于标题和表头文字、引用左边线与纪要表格顶线，不做大面积底色；红色只用于含“重要”“紧急”的引用块。

三个模板共用同一套正文骨架，差异只体现在二级标题和表格的强调程度：

| ID | 二级标题（`sectionStyle`） | 表格（`tableStyle`） |
| --- | --- | --- |
| `bank-office` | `plain`：主色文字 | `bordered`：浅边框，浅蓝表头与斑马纹隔行底色 |
| `bank-notice` | `band`：浅蓝承托加主色左边线 | `bordered` |
| `bank-minutes` | `rule`：主色文字加浅色下划线 | `minimal`：三线表（主色顶线、表头主色底线、行间浅细线、零竖框与末行无双底线） |

版式约束：

- 版心最大 720px，左对齐，不设外层底色、卡片边框或内边距，直接融入收件客户端的阅读区、暗色模式与回复引用链；布局壳表与签名表格固定 `role="presentation"` 与内联 `border:0`，正文数据表不加 `role="presentation"` 并显式保留 Markdown/HTML 列对齐（`left`/`center`/`right`），对短表头与短编号/标签列自动附加防折碎约束（`word-break:keep-all` / `white-space:nowrap`）。
- 不渲染面向收件人的品牌页眉、模板名称或面向作者的发送前提示；模板只承载称呼（`greeting` 底距 `16px`）、正文（`body` 首尾块归零外边距）、结束语（`closing` 顶距 `20px`）和签名（`signature` 顶距 `24px`、上内边距 `16px`）。
- 正文使用系统字体栈与 1.75 行高；字阶按正文字号动态派生：`h1`–`h4` 分别为 `+7px`、`+2px`、`+1px`、`+0px`（`bank-*` 15px 正文对应 22/17/16/15px，`professional-formal` 16px 对应 23/18/17/16px），表格为正文字号 `-1px`（下限 13px），代码与辅助文字 `-2px`（下限 12px），签名 `13px`。未显式声明可选色的模板使用中立灰色默认 token，不混入机构蓝色。
- 多段落引用块、列表项和单元格内相邻段落保持 `8px` 间距且末段归零；嵌套列表收紧缩进并清零末项 `<li>` 底距；代码块剔除末尾多余空行且内部 `code` 不重复底色与边框；支持删除线（`<s>` / `<del>`）、GFM 任务列表（`☑` / `☐`）与中文标点结尾的 Markdown 粗体（如 `**首次进入：**先识别`），清理正文首尾空行，保留可编辑 `<div>` 文本行段落间距并屏蔽 `<head>`/`<title>`。
- 标题、段落、列表、引用、代码块、分隔线、删除线、链接和表格由模板渲染器添加内联样式，避免依赖邮件客户端对 `<style>` 块的保留程度；签名为 `<table>`/`<td>`/`<th>` 补齐防边框内联声明，并为未显式设置 `style` 的 `<p>`/`<div>`、`<a>`、`<strong>`/`<b>` 补充轻量紧凑样式，保留用户原有自定义内联样式；签名中的 `http(s)`、`mailto:` 和 `tel:` 链接作为静态链接保留。

## 称呼、结束语与重复套用

- 来源正文第一段为称呼（如“张总：”“各位领导：”“您好：”，不超过 40 字）时，渲染器把它移入 `greeting` 区块并替换模板默认称呼。
- 来源正文最后一段为结束语（如“谢谢。”“此致 敬礼”“顺颂商祺”，不超过 60 字，且正文另有内容）时，移入 `closing` 区块并替换模板默认结束语。
- 未识别到时保留模板默认称呼和结束语，正文不变。
- HTML 来源已含渲染过的模板（带 `data-mail-block="body"`）时，只取最外层正文内容重新排版，保留其中非空的称呼和结束语，丢弃旧版式外壳；所选模板带签名时同时移除旧签名，结果始终只有一套版式和至多一个签名。

## 使用入口

WebUI 写邮件工具栏提供“模板”入口：

- “套用当前正文”会保留富文本结构，按所选模板重排视觉样式；对已套用模板的正文再次套用时替换原版式，不叠加嵌套。
- “导入 Markdown / 文本”支持 `.md`、`.markdown`、`.mdown`、`.txt`、`.text`，单文件上限 512 KiB。
- 导入或套用只修改编辑器正文，不发送邮件，也不改写收件人、主题、附件或发送方式。

CLI 入口：

```text
zy-mail template list --agent-json
zy-mail template render bank-office --input body.md --format markdown --output body.html --agent-json
zy-mail draft prepare-template bank-office --input body.md --to "收件人 <recipient@example.com>" --subject "事项确认" --preview --agent-json
```

`--format` 省略时按 `.md`、`.markdown`、`.txt`、`.html` 等扩展名识别；从 stdin 读取时必须显式提供格式，读取过程按 512 KiB 上限分块终止，且在内存中不会先接收无界输入。UTF-8 BOM 会被移除。未指定 `--output` 时，Agent JSON 在 `data.html` 返回结果；人类模式直接输出 HTML。`--output` 只创建新文件，不覆盖已有文件或跟随符号链接。

`draft prepare-template` 是 Markdown/文本/HTML 正文的单封邮件快路径：一次完成模板渲染、草稿准备，并在传入 `--preview` 时生成 UI 批准请求。它从 `zy-mail identity` 取得缺省 actor，从内容派生稳定请求键；未显式提供 `--request-id` 时，相同输入可安全重放，不同内容不会复用旧批准。源文件使用与 `template render` 相同的普通文件、UTF-8 和 512 KiB 边界。返回的 `review_url` 已包含本机 WebUI 地址、草稿 ID 和批准请求 ID；`status: "needs_user_action"` 配退出码 `0` 表示正常等待人工批准，不表示失败。

`zy-mail mail preflight --agent-json` 将模板能力与普通邮件能力分开报告：模板或共享签名无效时，`readiness.templates` 和 `readiness.templated_compose` 为 `false`，但 `readiness.compose` 不被模板故障拉低；`readiness.send` 仍只要求发件身份、兼容运行时、收件人策略和批准 UI 就绪。因此模板不可用不影响不使用模板的普通 HTML 草稿、预览和发送。

## 邮件签名

安装根目录的共享签名文件固定为 `templates/email/signature.html`。个人签名属于每台设备的本地数据，不进入源码、npm 包或版本化运行时目录；升级只切换 `versions/<version>` 和 `current`，不会覆盖该文件。典型位置：

- macOS / Linux：`${XDG_DATA_HOME:-~/.local/share}/zy-mail/templates/email/signature.html`。
- Windows：`%LOCALAPPDATA%\ZyMail\app\templates\email\signature.html`。

签名来源按以下顺序选择：

1. 安装根目录的 `templates/email/signature.html`。有效文件优先于模板文件和正文已有的签名区块。空文件表示无签名。
2. 安装目录的文件缺失时，模板按用户覆盖目录、内置模板目录的顺序寻找专属 `signature.html`。
3. 没有选中的文件时，保留正文中已指定的本地签名。其余草稿无签名。

签名文件必须是普通 UTF-8 HTML 片段，上限 256 KiB，拒绝符号链接。文件不可读、编码错误、超限或 HTML 不符合安全规则时，模板加载或渲染失败。普通写信仍可保存正文。模板把签名插入 layout 的 `data-mail-signature-slot`。

WebUI 人工写信与 Agent 共用同一签名规则，适用于新邮件、回复和线程式转发。模板预览和非空草稿保存都解析安装目录的签名文件。签名写入正文的 `data-mail-block="signature"`，保存时替换已有区块。审批与投递使用已保存的草稿修订。设备文件的后续改动在新建或保存修订时生效。

线程投递把草稿正文与 Coremail 初始化返回的 `blockquote.ReferenceQuote` 组合。草稿决定本次签名是否出现，Coremail 提供线程和原文引用。回读核验检查草稿签名在本次正文中的文本与次数，历史签名随引用保留。

`zy-mail template init <id>` 创建 `manifest.json`、`style.yaml`、`voice.md` 和 `layout.html`，不会自动创建空的 `signature.html`，因此初始化模板不会意外屏蔽共享签名。需要模板级签名时再显式创建该文件。

签名支持标题、段落、表格、链接和普通排版样式，仍受模板 HTML 安全规则限制。标准 HTML 邮件对 SVG、内联图片和远程被动资源的支持不可靠，因此共享签名加载点是邮件安全的 HTML 文件，而不是直接在正文嵌入 SVG。切图或书法 SVG 可用于打印、界面或经批准的图片托管流程，不作为外发 HTML 的直接内嵌资源。

## 渲染边界

渲染器接受 `markdown`、`text`、`html` 三种来源：

- Markdown 使用 GFM 解析，支持标题、段落、列表、引用、代码块、链接和表格。
- 纯文本按空行分段，并保留段内换行；所有 HTML 字符先转义。
- HTML 来源先经过与人类写信相同的服务端清洗，只保留安全排版结构。
- 最终 HTML 必须通过所选模板的 `direct` 模式校验，并包含唯一的 `body` 区块。

模板渲染是本地数据处理。WebUI 路由要求有效 LocalSession、同源请求和 JSON 请求；CLI 不访问 Coremail、不创建批准、不发送邮件。

## 动态 HTML 能力结论

标准 HTML 邮件在本产品当前链路中按静态正文处理：

- WebUI 和发送前的服务端边界移除 `<script>`、事件属性、表单、iframe、嵌入式对象、外部被动资源和 CSS 加载器。
- Coremail 发送链路只生成普通纯文本与 `text/html` 正文，不发送 AMP MIME 部分。
- `http(s)` 与 `mailto:` 链接、WebUI 阅读态的图片预览是可用交互；脚本、表单、轮播和邮件内状态更新不承诺可用。

AMP for Email 可以提供受限的动态能力，但需要额外的 `text/x-amp-html` MIME 部分、发送域注册或白名单，以及支持 AMP 的收件客户端。当前主要支持面仍是 Gmail、Yahoo Mail、Mail.ru、AOL 和 FairEmail 等少数客户端；Outlook、Apple Mail 等继续显示 HTML 回退版本。该能力不属于普通办公邮件模板的稳定基线。

需要收集反馈、确认参会或提交信息时，模板应使用指向受保护网页的普通链接，不把表单或脚本放入邮件正文。

## 事实依据

核验日期：2026-11-21。

- Gmail AMP for Email：<https://developers.google.com/workspace/gmail/ampemail>（页面标注最后更新 2026-09-03）
- AMP for Email 支持客户端：<https://amp.dev/about/email>
- Gmail 动态邮件开关说明：<https://support.google.com/mail/answer/9266768>
- Twilio SendGrid 跨平台 HTML 邮件设计说明：<https://docs.sendgrid.com/ui/sending-email/cross-platform-html-design>
