# 专业邮件模板

模板只约束本地写作的视觉和话术，不改变既有 `send-request-v1` 或发送参数。需要使用模板时，先执行：

```text
zy-mail template list --agent-json
zy-mail template show <id> --agent-json
```

`list` 发现有效模板，`show` 提供 `manifest`、`style`、`voice`、`layout` 和 `signature`。模板是设计与话术契约，不是自由变量替换器。Agent 先结合用户意图和当前上下文形成语义提纲，再生成最终完整 HTML。

当前内置的办公模板：

| ID | 场景 |
| --- | --- |
| `bank-office` | 日常正式沟通、事项确认、资料提交 |
| `bank-notice` | 通知、提醒、截止时间和集中注意事项 |
| `bank-minutes` | 会议纪要、项目周报、阶段进展与行动项 |
| `professional-formal` | 中立正式商务邮件 |

用户已有正文、Markdown 或纯文本时，可以先用同一套模板做确定性转换：

```text
zy-mail template render bank-office --input body.md --format markdown --output body.html --agent-json
```

需要直接完成“模板渲染 → 草稿 → 可选 UI 批准预览”时，优先使用一次式入口：

```text
zy-mail draft prepare-template bank-office --input body.md --to "收件人 <recipient@example.com>" --subject "事项确认" --preview --agent-json
```

省略 `--actor` 时使用 `identity` 返回的配置邮箱。省略 `--request-id` 时，命令使用源文件、模板和邮件字段派生稳定键，并在
-`--preview` 时一次返回完整 `preview`、`review_url` 与可用的 `data.deep_link`（原生 Zy-Mail App 的 `zy-mail://draft/<dr_id>/approve`）。它仍不会发送；退出码 `0` 表示已正常交接到
原生 App 或一次性受保护审批页的人工批准，`status` 仍为 `needs_user_action`。预览绑定准备时的原修订和内容摘要，同键重放沿用
原批准的有效期。原草稿已修改时返回 `APPROVAL_CONTENT_MISMATCH`，先读取当前修订并核对发送范围。

- `--to`、`--cc`、`--bcc` 接受裸邮箱或 `姓名 <邮箱>`。用逗号分隔多项，也可重复对应选项。
- `--attach` 接受 `rs_...`、`email_attachment:<id>` 以及导入范围内的本地文件路径。相对路径按调用目录解释。
- `--format` 支持 `markdown`、`text`、`html`；省略时按 `.md`、`.markdown`、`.mdown`、`.txt`、`.html` 等扩展名识别。
- 通过 `--input -` 读取 stdin 时必须显式提供 `--format`；读取按 512 KiB 上限分块终止并移除 UTF-8 BOM。
- 未指定 `--output` 时，Agent JSON 在 `data.html` 返回 HTML；人类模式直接输出 HTML。
- `--output` 只创建新文件，不覆盖已有文件或跟随符号链接。
- 渲染不访问 Coremail、不创建批准、不发送邮件；转换后的内容仍需按发送流程预览并取得 UI 批准。

`mail preflight --agent-json` 报告 `data.signature.valid` 和模板的校验结果。缺少共享签名时按所选模板查找签名，
共享签名为空文件时有效且本封无签名。任一模板或共享签名无效时，`readiness.templates` 和
`readiness.templated_compose` 为 `false`。普通 HTML 草稿按 `readiness.compose` 判断，投递另需收件人策略和批准 UI 就绪。
对选中的模板实际执行 `template render`，用渲染回执确认最终正文和签名。

最终 HTML 用 `data-mail-block` 标识写作区块：直接新邮件（`direct`）必须各有一个 `greeting`、`body`、`closing`；回复和线程式转发（`reply`、`threaded-forward`）必须有一个 `body`，可以各有一个 `greeting`/`closing`；`signature` 可省略且最多一个。新正文不手工加入 `ReferenceQuote`。

将最终请求保存为 JSON 后，先校验最终内容。校验入口同时接受传统 `send-request-v1` 的
`html` / `body`，以及 `draft create` 的 `html_body`、`request_id`、`actor`、
`reply_to_api_mid` 和 `reply_target_rfc_message_id`：

```text
zy-mail template validate <id> --input <request.json> --agent-json
```

这里的 `<id>` 是模板 ID，`request.json` 是同一封邮件将要发送的请求。`html` / `body` /
`html_body` 若同时出现必须内容一致，其他未知字段仍会拒绝。该命令只做本地模板和 HTML 检查，
不要求策略包、不访问 Coremail。新邮件必须填写 `subject`。回复或线程式转发提供原邮件的 `api_mid` 后可省略主题。主题继承由建稿步骤从本机原邮件完成。

校验通过后，把已校验内容按 draft 输入契约组装为草稿 JSON（补齐 `request_id`、`actor`、`html_body` 等字段），再按草稿流程创建、预览和发送。保留 request 文件和所有发送字段不变；既有内容集成同样会转为草稿与 UI 批准请求：
草稿流程见 [send-and-reply](send-and-reply.md) 的本地草稿章节。

遗留内容通道返回原生 App 可见草稿与 `approval_request_id`，不签发凭据。
预览后收件人、主题、正文、附件、模式或线程目标发生变化时，废弃旧批准请求，
重新组装内容、校验和预览，并请求 UI 批准。模板校验不能代替这次批准。

模板内置文件随程序发布，用户覆盖位于 CLI 运行时根目录下的 `data/mail-templates/<id>/`。签名优先使用安装根目录的 `templates/email/signature.html`，缺失时按用户模板、内置模板顺序查找。选中的文件为空时，本封无签名。

个人签名不进入源码、npm 包或 `versions/<version>`。它保存在安装根目录：macOS / Linux 为 `${XDG_DATA_HOME:-~/.local/share}/zy-mail/templates/email/signature.html`，Windows 为 `%LOCALAPPDATA%\ZyMail\app\templates\email\signature.html`。升级只切换版本化运行时和 `current`，不会改写该文件；其他用户按同一安装根目录规则读取自己的本地签名。

共享签名文件只接受普通 UTF-8 HTML 片段，上限 256 KiB，不允许符号链接。文件缺失是正常状态；文件存在但无法读取、编码错误、超限或不是普通文件时，所选模板失败，不静默回退为空签名；可读取但 HTML 不安全时，渲染或校验失败。`zy-mail template init <id> --agent-json` 是 create-only，只能创建全新的本地覆盖目录，拒绝已有目录（即使为空）和符号链接，不覆盖现有文件。

`template init` 只创建清单、样式、话术和 layout，不自动创建空的 `signature.html`，避免初始化模板后屏蔽共享签名；需要模板级签名时显式创建该文件。

标准邮件客户端对内联 SVG 和本地文件引用支持不一致；需要图形签名时应使用企业批准的 HTTPS 图片托管或受支持的内嵌资源链路，并在预览中核验。

`style.yaml` 只接受 YAML 1.2 的 JSON 对象子集，按 JSON 对象解析。第一版不支持 CID、内嵌或远程图片；不要在最终 HTML 中加入这些媒体，校验会拒绝。模板故障时可放弃模板，标注回退规范，继续既有普通 HTML 写作和相同的校验、预览、批准流程；不要求为 legacy `send` 请求安装或指定模板。

## 交互式创建共享签名

用户明确要求创建个人邮件签名时才进入此流程。

1. 运行 `zy-mail mail preflight --agent-json`，读取 `data.signature.path` 和 `data.signature.exists`。已有文件（包括空文件或符号链接）时告知路径并结束。只有路径已知且 `exists` 为 `false` 才继续。无法核实路径或存在状态时说明原因。
2. 一次问清用户要展示哪些信息，以及喜欢的样式。例如询问是否展示姓名、职务、部门、联系方式，希望用简洁纯文字还是带主色和分隔线。沿用用户已给出的选项，只填入用户选择展示的内容。
3. 生成 UTF-8 静态 HTML 片段，仅使用转义文字、简单内联样式和普通链接，全程在聊天或临时预览中处理。给用户看实际内容、排版、配色、链接目标和保存路径。聊天无法渲染 HTML 时，分行展示内容并注明样式。结束当前回合，等待用户明确确认该版预览。内容或样式修改后重新预览并确认。
4. 用户确认后，用相同的 CLI 运行时运行 `zy-mail template signature-create --input <临时签名.html> --agent-json`，也可用 `--input -` 传入同一份 HTML。运行时变化时重新预检，保存路径变化时重新预览并确认。命令只创建安装目录的 `templates/email/signature.html`，以 `TEMPLATE_SIGNATURE_CREATED` 和 `data.path` 确认结果。保存时发现已有签名则保留并告知用户。回执丢失时先只读核实原路径，不重复写入。

## 动态与交互能力

标准 HTML 正文按静态邮件处理。脚本、事件属性、表单、iframe、嵌入对象和 CSS 加载器会被清洗；可用交互限于 `http(s)` / `mailto:` 链接，以及原生 App 阅读态的图片预览。不要在邮件正文中承诺按钮提交、轮播、实时刷新或邮件内状态保持。

AMP for Email 支持受限的动态内容，但当前发送链路不生成 `text/x-amp-html` MIME 部分，也未配置发送域白名单，因此不作为办公模板能力。需要收集反馈或确认事项时，使用指向受保护网页的普通链接，并保留 HTML 回退内容。

线程硬规则：

- 回复目标必须是原邮件的 Coremail `api_mid`。
- 本地 ID、`thread_id`、RFC `Message-ID`、主题前缀或手工引用都不能代替 `api_mid`。
- 线程回复使用服务端初始化的 `blockquote.ReferenceQuote` 和 `In-Reply-To`/`References`。初始化内容缺失时停止。草稿保存的签名区块决定本次签名。
- 线程式转发同样要显式指定目标和意图；不能仅凭“转发”主题猜测线程。
