# zy-mail 用户手册

> **版本**: v2.4.2 · **更新日期**: 2026-12-31 · 安装方式见 [INSTALL.md](INSTALL.md) · 升级见 [UPGRADE.md](UPGRADE.md)

---

## 目录

> 文档中的姓名、邮箱、Message-ID、数据库 ID 和邮件正文均为合成示例，不对应真实用户或邮件。

- [快速上手](#快速上手)
- [四个接入面](#四个接入面cli--skill--webui--http)
- [安装完成度与增强项](#安装完成度与增强项)
- [本地 WebUI](#本地-webui)
- [读邮件：巡逻与日报](#读邮件巡逻与日报)
- [写邮件：撰写与发送](#写邮件撰写与发送)
- [通讯录同步](#通讯录同步)
- [查邮件：智能查询](#查邮件智能查询)
- [CLI 命令参考](#cli-命令参考)
- [配置文件](#配置文件)
- [邮件分类](#邮件分类)
- [Obsidian 笔记](#obsidian-笔记)
- [飞书卡片](#飞书卡片)
- [Session 管理](#session-管理)
- [数据目录](#数据目录)
- [常见问题](#常见问题)

---

## 快速上手

zy-mail 的主要交互方式是**通过 Agent 对话**。Agent 理解自然语言，自动编排底层 CLI 工具完成操作。

### 告诉 Agent 你想做什么

| 你说的                          | Agent 做的事                                                   |
| ------------------------------- | -------------------------------------------------------------- |
| "检查邮箱" / "有新邮件吗"       | 执行巡逻 CLI：读取本地游标窗口 → Agent 分析并直接报告；已配置飞书时再发送卡片 |
| "读一下今天的邮件" / "生成日报" | 执行日报 CLI：读取本地游标窗口 → 深度分析并直接汇报；可选 Obsidian + 可选飞书 |
| "帮我回一封邮件" / "发给示例用户"   | 写邮件流程：确认意图 → 起草 → 确认 → 发送                      |
| "查一下关于数据安全的邮件"      | 搜索 DB → 定位邮件 → 展示结果                                  |
| "上周谁发的邮件最多"            | 统计分析 → 发件人排行                                          |
| "我有什么待办快到期了"          | 查询行动项 → 按截止日排序 → 提醒                               |
| "这封邮件之前讨论过吗"          | 关联发现 → 同线程 / 同发件人 / 关键词重叠                      |
| "回补上个月的邮件"              | 执行 backfill → 增量入库                                       |

### Agent 决策树

```
用户请求
  ├─ 读邮件（读/收/检查/简报/未读）
  │    → 工作时间内？patrol 流程 : daily 流程
  ├─ 设置、改期、暂停或核对晨间日报
  │    → 晨间日报自动化接力
  ├─ 写邮件（写/发/草稿/回复）
  │    → 写邮件流程（确认意图 → 起草 → ⛔确认 → 发送）
  ├─ 查邮件（查/搜索/找/统计/趋势/汇总/谁发的）
  │    → 编排查询链路：stats → search → show → thread → related → senders
  ├─ 不明确 → 问用户想做什么
```

---

## 四个接入面：CLI / Skill / WebUI / HTTP

zy-mail 不内置 Agent。**它是一个本地邮件数据平面**：外部 Agent 通过 CLI 与 Skill 触达它，你本人通过小原 Mail 原生 App（或一次性受保护审批页）查看、核验与批准，本机页面与受控集成通过 loopback HTTP API 读取同一份数据。四者共享同一套领域服务、同一份操作契约、同一条审批与投递链路：

| 接入面 | 你会怎么用它 | 适合谁 |
|---|---|---|
| **CLI** | `zy-mail <命令>`，人或 Agent 直接调用 | 脚本、终端、精细控制 |
| **Skill** | 把 `skill/` 装进你的 Agent 宿主，它按需加载命令参考与 SOP | Claude Code、Codex 等**已经能执行命令**的宿主 |
| **原生 App / 审批页** | 小原 Mail 原生 App（默认界面）或 `zy-mail webui` 一次性受保护审批页（无头/Linux，默认 `http://127.0.0.1:12345`） | 你本人 |
| **HTTP API** | loopback 上的 `/api/*`，供本机页面与受控集成读取 | 本机页面与受控集成 |

**Agent 只通过 `zy-mail` 命令触达邮件，没有任何工具注册步骤。** 装好 Skill 后，Agent 执行命令、按回执信封判断结果；不存在需要注册的工具清单，也没有要重启宿主才刷新的工具。

四个接入面的能力边界**完全一致**：同一个查询、同一个草稿、同一个审批内核、同一条投递路径。区别只在适配器，不在权限。

一条贯穿四个接入面的硬规则：**没有任何接入面能自己批准自己发的信。**

- CLI 只负责准备内容与发起批准请求，再由你在小原 Mail 原生 App 或一次性受保护审批页批准；后续调用只消费该份持久化批准。聊天确认、`--approved`、token 与预览句柄都不能替代界面批准；未批准时不投递。
- 没有任何命令能授予批准，批准只能由你在原生 App 草稿箱或受保护审批页里点「批准由 Agent 发送」。
- 改稿之后旧批准自动失效，必须重新预览 / 重新请求批准。

不确定参数怎么写时，先问契约，不要猜：

```bash
zy-mail schema                    # 列出可内省的命令
zy-mail schema draft send         # 该操作的完整输入 JSON Schema 与示例
zy-mail help draft --agent-json   # 机器可读帮助（无颜色）
zy-mail draft create --help --with-schema --agent-json # 一次获取子命令用法与完整输入 Schema
```

默认子命令帮助只给出 Schema 查询入口；需要同时取得完整 Schema 时才使用 `--with-schema`。以帮助中的用法为准：Schema 描述请求对象，并不意味着每个字段都是 CLI 选项，或每个命令都接受 `--input`。

未知参数会被**直接拒绝**而不是忽略——一个拼错的 flag 早失败，比"看起来跑通了但什么都没发生"便宜得多。

---

## 本地 WebUI

小原 Mail 原生 App 是默认的登录、草稿审阅与批准界面。无头/Linux 环境需要在浏览器集中查看本地邮件库、发件箱和邮件笔记时，运行 `zy-mail webui` 前台启动**一次性**受保护审批页：

```bash
zy-mail webui
# 或使用 Makefile
make webui
```

审批页只监听本机回环地址，默认打开 `http://127.0.0.1:12345`；无需 Nginx、账号或登录鉴权。端口亦可通过 `~/.zymail/config.toml` 的 `[webui]` 配置段或 `--port` 参数自定义。也可用 `zy-mail webui --no-open --port 12345` 只启动审批页。

侧边栏一级导航固定为「写邮件」加六个主工作视图（今日、收件箱、发件箱、草稿箱、行动项、知识）；「垃圾邮件」默认折叠于下方「更多」披露区（零角标，进入垃圾邮件视图时自动展开），也可经 `⌘7`、`⌘K`、标为垃圾后的 Toast「查看垃圾邮件」或搜索零结果兜底直达。底栏左侧显示同步状态，右侧提供统一的「偏好设置 (`⌘,`)」入口（内含通用与桌面、通知与免打扰、账户与同步、规则与保护、AI 与宿主集成、快捷键与更新六个分区；旧版 `service-status` / `jobs` / `priority-rules` / `protected-recipients` 链接自动静默重定向至对应分区）。侧边栏折叠后，收件箱/发件箱的小圆点只在**确实存在未读**时出现，悬停可确认「未读 N 封」。外部 Agent 通过 zy-mail CLI 与 Skill 完成分析与回写，WebUI 负责查看、核验、修正和追踪。

### 写邮件：在 WebUI 里直接写、回复、转发

「写邮件」是**人类直写通道**：不经过 Agent 草稿审批链路，你本人点击发送即完成授权。收件人、抄送、密送统一支持本地通讯录搜索（防抖、键盘上下选择、回车成 Chip），同字段自动去重，跨字段冲突会明确提示。

| 入口 | 默认行为 |
| ---- | -------- |
| **新邮件** | 空白撰写：收件人/抄送/密送、主题、富文本正文与本地附件 |
| **回复** | 从邮件详情、会话时间轴或今日工作台发起，默认只带出原发件人；需要其他参与人时显式点「回复全部」，自动排除本人与重复项后补入抄送 |
| **转发** | 收件人默认留空，由你明确选择；原邮件参与人不会被静默带入 |

- 撰写内容防抖自动保存，并用版本校验保护并发编辑；发送前要求至少一个收件人、非空主题与非空正文。
- **附件保真与名称契约**：上传与发送严格透传原本的文件名与真实 MIME 类型，杜绝丢失扩展名或被收件端识别为未知类型；成功后优先物化到发件记录专属路径，服务器下载仅作兜底。
- **「最近撰写」浮层**：可找回最近 50 封本地直写草稿、待核验与发送失败邮件（与左侧 Agent「草稿箱」独立区隔）；每条记录清晰标明回复、转发或新写模式徽章，未决异常红点提醒，支持在浮层中直接放弃清理草稿，点击外部或按 `Escape` 键即可快速关闭。离页时不超过 256 KiB 的未保存编辑可从本机副本恢复。
- 无效或尚未确认的收件人会保留在输入框供修正；放弃邮件前会要求确认，附件处理和读取草稿期间会保护当前编辑内容。
- 命中受保护收件人时先给出风险提示，需要你再次确认才会直接发送；这不是 Agent 审批，也不会创建草稿。
- 发送后按服务端回读核验：显示「已发送」表示回读通过；提示「邮件可能已发送，等待确认」表示服务器已接收但尚未完成回读，页面提供「重新核验」只读入口，**绝不自动重发**。
- 回复或线程转发被服务端接受后，原邮件会按服务端标识幂等地在本地标记为已读并置为已处理，只命中被回复/转发的那一封。

### 草稿箱：Agent 草稿的审校与放行

交给 Agent 的邮件先落在「草稿箱」，按「提案审校 → 安全审批放行 → 投递与核验」推进：改写内容后必须重新预览取得新的发送确认，确认过期或内容已变更都会明确提示，不会留下一个点不动的「待确认」。列表直接标注审批已过期的草稿；「删除」是软取消，修订与审计轨迹完整保留，发送中的草稿不可删除。**这里是 Agent 草稿唯一点选批准放行的入口。**

### 三合一全局搜索 (`⌘K`)

顶部常驻搜索框（`⌘K` 唤起）将全局搜索、收件箱搜索、发件箱搜索完全统一，共用同一套筛选与排序逻辑：

- **搜索范围**：跨收发信箱检索主题、发件人、正文、附件名称与附件摘要，支持最近搜索与键盘上下选择。
- **收件箱筛选层级厘清**：移除容易误导的全宽搜索框，改为筛选工具栏紧凑入口；全局搜索快捷键根据当前所在信箱自动确定范围。
- **中文短词相关性精准排序**：「合同」「方案」「评审」「确认」等两字短词不再退化为单纯时间倒序，而是按发件人 > 主题 > 附件 > 正文的多处命中加权与词频饱和度精准排优，结合时间衰减下限，保障历史重要邮件依然稳居前列。
- **搜索状态深度保持**：从搜索结果点进邮件详情查看后返回，筛选条件、当前页码与滚动位置完全保留，无需重新搜索。

### 今日聚焦工作台 (Today Focus Workbench)

首页提供统一的注意力和行动入口，根据业务时间（`Asia/Shanghai` 时区）将全部工作严格划分到三个互斥分区：

1. **今日聚焦 (`today`)**：仅汇聚当天必须处理的工作。包括已逾期或今日截止的 pending 待办、被用户明确安排到今天的待办、到期的稍后提醒，以及今日到期或今日需跟进的事项。
2. **需要看一眼 (`review`)**：未满足今日条件但收到新关联邮件的事项（提供“我已了解”显式确认），以及直接发给我的未处理重要邮件。
3. **持续跟踪 (`tracking`)**：无截止日期的独立待办、未来才跟进的等待事项，以及已设置稍后提醒且尚未到期的工作。工作不会每天盲目填满今日首页，保持心智低负荷。

- **工作与待办分离计数**：统计分别展示工作卡片数（`work_count`）与待办动作数（`action_count`），不简单粗暴相加为“总任务”。一张事项卡片可包含多个关联待办，支持展开后逐一完成。
- **按需显现动作按钮**：「处理并完成待办」仅在邮件确实挂载未完成待办时显现，避免无待办邮件的视觉干扰。
- **卡片即入口与更多菜单**：点击事项卡片主体（标题、状态徽章以外的任意区域）即可在右侧展开工作详情，无需先找到具体按钮；「安排今天」「稍后提醒（明天）」「解除归属」与「关联事项」统一收进带标签的下拉菜单，失焦自动收起。
- **透明来源追溯**：每个待办或事项均标明来源邮件与会话。没有分析文本时仅提供“查看相关邮件”，绝不伪造虚假摘要。
- **结束跟踪安全约束**：当事项下仍存在未完成（pending）的子待办动作时，系统会阻止结束跟踪并明确列出剩余动作，防止误关闭或静默放弃。
- **重新打开仅限本地**：在 WebUI 中重新打开已完成或已跳过的待办事项，仅恢复本地 SQLite 数据库中的状态，绝不向外部（如飞书任务）触发逆向恢复操作。
- **提醒与时间安排不外发**：“稍后提醒”与“安排今天”仅作为本地工作流计算依据，不修改邮件原始截止日期（deadline），且提醒只在本地工作台到期后重新回到今日聚焦，绝不向外部发送打扰通知。“稍后提醒”的到期时间是推导出的次日或下一工作日 **09:00**（Asia/Shanghai），而不是简单加 24 小时。

### 视觉降噪与通用交互规范

- **顶栏降噪收敛**：收发同步状态合并为一组胶囊分段控制器，运行日志与用户指南收缩为小图标，把屏幕视线最大化还给邮件。
- **弹窗通用自动收起**：搜索筛选卡片、优先级改判菜单、顶栏同步面板、写信插入超链接弹窗，全部支持点击外部、焦点离开或按 `Escape` 键自动收起。
- **通透阅读体验**：消除双层外边框，彻底消除正文偶发的横向灰色滚动条，移除冗余方向徽标并对齐主题头，高亮「↩ 回复」为唯一醒目主按钮。

### 知识面

「知识」是单一入口，汇集 Agent 在日报中沉淀、值得长期复用的结论：每条都能回到原邮件核对出处，可直接编辑纠错（保留修订记录），也可按条件检索并按匹配原因解释命中。原先分散的审阅、证据、导出、审计与本地文件入口不再各占一个位置：

- **事项优先，而非技术分区优先**：今日事项、邮件与全局搜索、已保存知识是三个主入口，资料与证据、导出、审计记录按需进入详情。
- **领域统一但契约不混合**：知识写入、资源证据、显式导出与审计事件各有自己的 API 与状态，但共用同一套授权与原子写入。
- **事实与降级分离**：真实 `0`、空列表、能力未启用与数据源降级是四种不同状态，不互相替代。

正确的使用流程是：`邮件同步 → 外部 Agent 查询/分析 → 用户要求跟踪或保存 → zy-mail 写入今日事项/知识条目 → WebUI 回看和追踪`。邮件本身就是事实和知识来源，不需要先进入知识面；知识条目由 Agent 直接写入并立即生效，V2 没有候选审核或影子执行，人的角色是事后审阅与纠错。检索只返回**当前版本**，旧版措辞不会命中当前知识。首次使用优先从今日、写邮件或全局搜索开始，而不是从统计面板开始。

资料与证据、发布导出、审计记录仍保留各自的受控契约与只读边界，但都不再作为一级导航，而是按需进入事项或知识详情。页面只读取本地邮件库、附件缓存与受控的邮件笔记目录，不读取配置、Session 或数据库文件。

WebUI 以**查看与核验**为主、把定稿发送留给你本人：邮件正文、完整线程、统计、知识状态和附件状态都可查看，只有你亲自在「写邮件」里点发送才会发出邮件。邮件附件中的图片、Markdown、文本、JSON 和日志可就地预览，Word（`.docx`）、Excel（`.xlsx`）、PowerPoint（`.pptx`）与 PDF 提供**本地解析文本预览**；正文图片支持沉浸式预览；ZIP、HTML、SVG 和未知文件只提供下载，不在页面执行。WebUI 增量同步在捕获邮件后自动下载附件二进制；历史遗留的元数据行（无本地文件）在点击下载时按需回源 Coremail 自动补齐，无需手动干预。

### 会话工作区

邮件列表首次打开默认使用“会话”模式；“逐封”模式仍可随时切换，选择会保存在当前浏览器的本地设置中。收件箱和发件箱仍是两个独立入口，但打开任一会话后，时间轴会按时间合并该会话的收件与发件邮件。

会话列表一行代表一个会话，而不是一封邮件。行内会显示该会话的最高优先级、参与人、邮件总数以及收件/发件数，并在有数据时提示未读、附件和 pending 待办数量；同时显示最新邮件的收发方向、时间和正文摘要。服务端按完整数据集分页，搜索、优先级筛选和每页数量切换都会重新从对应数据集计算分页。

点击会话行会打开最新邮件，并在按时间排列的通信轨迹中将它作为当前焦点；轨迹按日期分隔，可用“全部展开”“全部收起”和“定位最新”查看、收拢或定位正文；最新邮件会保留“最新”标记并在打开时自动定位，“定位最新”会展开并滚动到最新邮件。打开会话后，其中的收件邮件会在本地标记为已读；展开时间轴中的其他收件邮件时，也会在正文成功加载后标记为已读。轨迹中的每封邮件都可继续进入完整正文、附件或行动项详情，使用“返回会话”回到原会话轨迹；窄屏时可用“返回会话列表”回到列表。需要单封邮件快速查看时，切换到“逐封”模式即可保留原有单封入口，打开收件邮件后同样会在本地标记为已读。

会话列表、时间轴、单封详情和“分析完整会话”不会修改 Coremail；其中已读/未读是本地 WebUI 状态，打开收件邮件或手动切换状态只写入本地 SQLite，不调用 Coremail。手动标为未读后的本地选择不会被后台增量抓取覆盖。“分析完整会话”只在本地复制带邮件定位信息的 Agent 提示词，不会在 WebUI 中执行分析、上传正文或触发邮件写操作。

### 交给 Agent

邮件详情、会话和附件区的「交给 Agent」把目标定位和分析任务复制到剪贴板。把提示词交给本机 Agent 后，Agent 按 `zy-mail` Skill 的 `query` 路由核对目标并分析本地缓存。需要从 Coremail 回补附件时，由你明确授权。

除「写邮件」这一条人类直写通道外，页面的写操作只限本地：已读/未读状态、同步收件、同步发件，以及将行动项从 `pending` 完成为 `done`。行动项不能在 WebUI 新建、编辑、跳过或重开；WebUI 完成行动项只更新本地 SQLite，不会自动调用飞书。需要处理飞书任务时，请显式使用 Agent 或相应的 CLI；`zy-mail sync-tasks` 负责待办创建与状态回读，不作为 WebUI 完成失败的重试入口。

后台同步服务默认每 120 秒增量同步收件、每 300 秒增量同步发件；页面按钮可立即触发同一条增量链路。两者都**不会改变服务器已读状态**，也不会生成日报、写 Obsidian 或发送通知。同步任务一次只运行一个，单封失败进入重试队列；页面通过数据版本自动刷新邮件、详情与统计。

邮件正文中的外部图片默认拦截，不会自动加载；被拦截的图片会明确提示可用 `zy-mail backfill-images` 回补到本地缓存。Coremail 内嵌图片（粘贴截图、插入图片）通过白名单鉴权代理与本地缓存展示，base64 内嵌截图自动解码缓存并按内容去重，重复图片不重复存储。普通外部链接仍需用户主动打开。

### 原生 App 与审批页

小原 Mail 原生 App 是默认的登录、草稿审阅与批准界面；`zy-mail mail preflight --agent-json` 的 `data.webui.deep_links` 给出 `zy-mail://open` 与登录入口。

桌面端不再注册独立后台同步服务：首次启动向导完成组织配置与原生 WKWebView 登录，原生 App 运行期间完成本地缓存与邮件同步。`zy-mail webui start|stop|status|uninstall` 等独立后台服务命令已退役，调用会返回 `WEBUI_SERVICE_RETIRED` 并给出 `zy-mail://open` 引导至原生 App。

无头/Linux 环境仍可用 `zy-mail webui` 前台启动仅限本机访问的一次性受保护审批页，默认端口 `12345`；`--no-open` 不自动打开浏览器。该进程不注册常驻服务，审批页关闭即结束。

## 安装完成度与增强项

统一验收命令为：

```bash
zy-mail doctor --online
zy-mail doctor --online --json
```

完整终态要求在线 doctor 的 `overall=ready`：此时 `baseline=ready`、`mailbox=ready`、`policy_ready=true`、`send_ready=true`，并且每个已选择增强项为 `ready`/`external_ready`。未选择项显示 `disabled`，表示已明确关闭且无需继续处理。内部完整制品已自带 profile 和策略，不需要额外 sidecar。

### 配置归属原则

| 归属 | 内容 | 处理方式 |
|---|---|---|
| **产品固定** | Coremail 地址、API 基址、凭据服务名 | 由 Git 排除的内部 release YAML 在本机构建时提供 |
| **系统发现** | `lark-cli` 可执行文件 | 从系统 `PATH` 和平台标准目录自动发现 |
| **用户选择** | 姓名、邮箱、分类偏好、Obsidian Vault 路径、飞书身份、是否启用晨间日报 | 由向导确认并写入配置 |
| **宿主计划** | 日报的重复方式、时间和时区 | 由用户选择，宿主调度器保管 |
| **Agent 回执** | 宿主 provider、日报计划 ID、回读验证时间 | Agent 核对宿主实际计划后登记 |

### 生产力增强项闭环

人工配置使用 `zy-mail onboard --enhancements`。每项都可以形成启用、验证、关闭的闭环：

| 能力 | 启用 | 验证 | 关闭 |
|---|---|---|---|
| 分类偏好 | 首配时设置 `[watched]` 发件人或关键词 | 在「偏好设置 (`⌘,`) → 规则与保护 → 优先级规则」核对已启用的关注项 | 在工作台停用相应规则并保存 |
| Obsidian | 设置现有 Vault 与 Vault 内邮件目录（默认 `3-Resources/邮件`）；日报摘要笔记需另行确认 `daily_digest` | `obsidian=ready` | 清空 `vault_path` |
| 飞书 | 设置 `open_id` 和身份模式，系统自动发现 `lark-cli`，完成 `lark-cli auth login` | `feishu=ready` | 清空 `feishu_open_id` |
| 晨间日报 | 由本机 Agent 复用或建立一条日报计划，回读后登记 | `automation=external_ready` | 由本机 Agent 停用并复核原计划，再登记 `enabled=false` |

### 设置晨间日报

1. 首次打开工作台，在「上手指南 → 早晨开工」选择「设置定时日报」。如果已选择启用，页面会根据登记状态提示继续设置或核对原计划。也可以选择「稍后设置」直接进入工作台，之后从右上角「指南」或「今日聚焦 → 晨间日报 → 定时设置」回来。
2. 新任务默认每周一至周五 08:00（北京时间），节假日照常。可以改为每天，并选择时间和时区。打开这台电脑上已接入 小原 Mail、支持定时任务的 Agent，在聊天框里用自己的话请它设置，例如「请帮我设置 小原 Mail 晨间日报，每周一至周五早上 8 点（北京时间）运行。」把页面显示的来源工作台和脱敏邮箱一并发给 Agent。也可以点「复制设置消息」后粘贴发送。
3. Agent 会为你创建或沿用已有的定时任务。等它核对并登记后，回到工作台点击「检查设置结果」。「日报计划已核对」显示上次核对的时间和 Agent。实际运行安排、启用状态和下次运行时间在 Agent 的任务页面查询。日报生成后从「今日聚焦 → 晨间日报」阅读。

「在 Agent 中管理」提供改期、暂停和核对原计划的指令。找不到 Skill 时，切换到安装 小原 Mail 的这台电脑上能使用该 Skill 的会话。宿主支持手工创建任务时，按设置页的提示填写节奏和单句任务正文，保存并启用后让 Agent 核对。宿主没有调度能力时，可将同一句任务正文发给 Agent，按需生成本日的日报。 [随包接力流程](../skill/references/automation-handoff.md)

### 内部单一制品

内部发行维护者在 Git 排除的 `config/internal-release.yaml` 中配置 profile 和受保护收件人。桌面发行只读取白名单字段，生成 `policies/product-profile.json` 与 `policies/recipient-policy.json` 并随原生安装包交付；原始 YAML、密码、Session、token 不进入发行物或 Git。用户完成首次启动向导后，App 会自动应用 profile 和策略到 `~/.zymail/policies/`。

更新只接受更高版本；老用户升级时会复用现有本地数据和 Session。`zy-mail policy status` 只显示状态、版本和有效期，不显示名单。

### 版本升级与恢复机制

已安装用户优先在小原 Mail 原生 App 内点击更新提示（或终端执行 `zy-mail update check`）发现新版本；更新只做发现，下载与安装请从 GitHub Releases 获取对应平台的原生安装包。升级会保留本机数据库、Session 和设置；不能直接迁移时走 Agent 辅助迁移交接（无需手动寻找桥接包或逐段安装中间版本），详见 [升级指南](UPGRADE.md)：
```text
校验包 → 写入版本目录并记录 runtime 身份 → 候选 runtime migration 预检/迁移 → 验证 CLI/Chromium → 切换 current
→ 启动 WebUI → health 验收 → 在线与增强项验收
```
- **多版本不可变运行时**：
  - macOS/Linux: `~/.local/share/zy-mail/versions/<version>`、`~/.local/bin/zy-mail`、`~/.zymail`
  - Windows: `%LOCALAPPDATA%\ZyMail\app\versions\<version>`、`%APPDATA%\npm\zy-mail.cmd`、`%USERPROFILE%\.zymail`
- **自动安全回滚**：新版本 WebUI 启动或 health 不通过时，升级事务自动把 `current` 回滚至 `previous`，重启旧服务并报错退出，绝不损坏现有运行环境。

---

### 可选 Hindsight 背景与知识同步

未配置 Hindsight 时，本地日报、待办和知识沉淀完整可用。`[hindsight]` 的 `endpoint` 和邮件专用 `bank_id` 都由用户指定，不扫描宿主配置、不安装服务、不创建 bank。`mode = "off"` 停止包括清理在内的新外部请求。

默认 `allow_write = false`，仅做有界背景召回。每个非空 run 最多一次，含只读就绪检查最长 3000 ms、总返回预算 1500 tokens、最多 3 项；服务失败回到本地方案。确认数据范围后可开启 `allow_write = true`，由既有 WebUI 后台增量同步已提交的正式知识；缺少异步幂等、operation 查询、来源映射或文档删除能力时保持只读。使用 `zy-mail knowledge projection --entry <entry_id> --agent-json` 查看当前修订的本地投影观测；`doctor --agent-json` 的 `knowledge.projection` 显示启用状态与最近成功时间。未运行 WebUI 时同步延期，不影响日报。

配置形状见 `config/user.example.toml`。非 loopback endpoint 必须显式 `allow_remote = true` 且使用 HTTPS，不跟随重定向。可选鉴权只填写系统凭据 `credential_service` / `credential_account` 引用，不填写明文 API key。localhost 的下游也可能调用模型提供方，需按实际处理链确认数据范围。`retain_mode = "evidence"` 尚未启用；默认不会上传整封邮件或附件。

## 读邮件：巡逻与日报

### 巡逻 — "检查邮箱"

邮件巡逻由你按需发起，也可以在宿主 Agent 中自行安排。巡逻执行以下步骤。

1. **读取** — 从本地 SQLite 读取 patrol 上次提交的 index 之后、当前运行开始时确定的 `end_index` 之前的入站邮件
2. **分析** — Agent 以 CLI 输出的 `local-db` JSON 为唯一输入，生成优先级分组摘要（P0/P1/P2）并直接报告
3. **推送** — 配置飞书时，使用 `zy-mail patrol-card` 绑定同一 `run_id` 生成 envelope，再执行
   `zy-mail send-feishu --card <card.json> --agent-json`；`sent_unverified` 只表示已提交、未回读确认
4. **空窗口** — 只报告无新邮件和游标身份，不创建空卡片

巡逻卡片按优先级分色：P0 红色展示摘要，P1 紫色，P2 折叠为单行。卡片总长度 ≤ 日报的 80%。

邮件由 WebUI 同步或显式抓取命令写入本地库；巡逻本身不访问邮件服务端、不标记已读，也不以未读或归档状态决定增量。巡逻与日报各自维护独立游标。

### 晨间日报 — “读一下今天的邮件”

> 使用 小原 Mail Skill 完成今天的邮件日报，并按本机已授权的设置交付。

安装同一份 小原 Mail Skill 后，支持本机终端的 Agent 可以用这句话执行任务。CLI 从上一次游标起接续本地入站邮件，每批最多 40 封，并提供分页邮件、按需正文和本地附件。核验本批报告后，有积压时当轮继续下一批，直到覆盖首批启动时的积压范围。每批保留自己的运行身份和游标，运行期间新入库的邮件留给下一轮。空窗口也会保存本日运行身份。

日报默认只生成本地报告。配置可选交付时，在产品配置的 `[daily-delivery]` 中明确启用各组件。`obsidian` 同时需要已配置的 Vault 及 `[obsidian].daily_digest = true`。`feishu_card` 使用已配置的飞书身份和目标。`feishu_tasks` 还需启用 `local_actions` 和 `[feishu].task_creation_enabled`。`archive_mail` 更新本地归档状态。`knowledge` 只处理已读、可验证、完整去重的个人知识候选，每个 run 最多三个。

中断后用 `daily-workflow` 查找原 run 并按回执续跑。每批交付都以该批回执绑定的组件和目标为准。供应商已接受但未读回时标为 `sent_unverified`，回读使用原回执。结果未知时标为待对账。需要同步邮件时通过已有同步入口单独更新本地缓存。

历史初始化可以使用 `zy-mail init`。已有旧 run 沿用原入口和快照。宿主调度方式见 [自动化任务提示词](specs/codex-automation-prompts.md)。

---

## 写邮件：撰写与发送

### 收件人解析

用户说"发给示例用户"时，Agent 会自动查找邮箱地址：先查本地企业通讯录，找不到再在线搜索 Coremail OAB，最终向用户确认。

> **⚠️ 通讯录不会自动同步。** 系统首次使用或通讯录过期时，Agent 会提示你可手动同步。如需同步，告诉 Agent"同步通讯录"即可。详见[通讯录同步](#通讯录同步)。

如果姓名对应多个企业邮箱，Agent 不会猜测收件人，而会先列出候选并要求你明确选择。确认后可保存本机优先绑定：

```bash
zy-mail contacts bind --name 示例联系人 --email contact1@example.invalid
zy-mail contacts bindings
zy-mail contacts unbind --name 示例联系人
```

绑定后的姓名默认使用已选邮箱；本次明确指定其他邮箱只对当前邮件生效，不会改变默认绑定。

### 主题与线程关系

回复和线程内转发必须绑定原邮件：`reply-to` 用原邮件的 Coremail `api_mid`，本地数据库 ID、`thread_id` 或 RFC `Message-ID` 都不能替代。只加一个 `Re:` 前缀不等于线程回复，真正的线程关系由服务端写入 `In-Reply-To` / `References`。

- **主题可以省略**：`mode` 为 `reply` / `threaded-forward` 时不写主题，系统会取原邮件主题并只补 `Re: ` / `转发：` 前缀；原主题已经带同类前缀（`Re:`/`回复：`/`答复：`，或 `Fw:`/`Fwd:`/`转发：`/`转：`）时原样沿用，不会叠成 `Re: Re:`。省略比手写更短也更不容易出错。
- **改写主题会被拒绝**：Coremail 按主题归并会话，`Re:`/`转发：` 之外的前缀（例如「【探针】转发：…」）会让邮件落到另一个会话。因此回复/转发的主题若与本线程主题不一致，草稿会被直接拒绝（`SUBJECT_BREAKS_THREAD`），并给出正确做法：沿用原主题，或确需另起话题时显式使用 `mode: "new"`。
- **原邮件不在本机时**：无法继承主题会返回 `REPLY_SUBJECT_REQUIRED`，此时先用 `zy-mail query show <mail_id>` 读出原主题再显式传入，而不是自己猜一个。
- **回复后原邮件自动收尾**：回复或线程转发被服务端接受后，原邮件会按 `api_mid` 幂等地在本地标记为已读并置为已处理，只命中被回复/转发的那一封。
- **回复阻断提示与无副作用保证**：当本地原邮件记录与服务端不一致被拦截时，系统明确向用户提示「需人工确认」，并明确承诺「无任何内容被发出去」，绝不留下半发送或误判重复的疑惑。
- **自动化发信预览参数契约**：交给 Agent 或自动化流程时，预览请求若缺少必要参数，系统明确回答「需要补充信息」并断言「未向外发出任何内容」，防止自相矛盾的重试行为。

### HITL 确认流程

邮件发送遵循 **HITL（Human-in-the-Loop）确认流程**——Agent 拟好邮件后**必须**展示给你确认，**不会**未经确认直接发送。

**三步流程：**

1. **告诉 Agent 要发什么** — 收件人（可用姓名，Agent 自动查找邮箱）、主题、核心内容
2. **Agent 撰写并展示草稿** — 完整展示收件人、主题、正文、附件、模式与线程目标，并提供小原 Mail 原生 App 的 Deep Link（`next_action.deep_link` / `data.deep_link`）与 `review_url` 审批入口
3. **你在原生 App 或受保护审批页批准后发送** — 审校无误后在草稿箱批准；下一回合 Agent 消费该批准并通过 API 投递

> ⛔ **安全机制**：Agent 展示预览后结束当前回合；发送前必须由你在小原 Mail 原生 App 或一次性受保护审批页批准。聊天确认不能代替界面批准，修改后需重新预览并批准。

### 两条发送路径

同一封邮件有两条互不干扰的通道，选哪条取决于**由谁来写**：

| 通道 | 谁在写 | 是否进入原生 App 草稿箱 | 授权方式 |
| ---- | ------ | --------------------- | -------- |
| **Agent 草稿（`zy-mail draft`）** | Agent 起草，你在原生 App 或对话里审校 | 是，可在草稿箱编辑、重新预览、放行或取消 | 预览创建批准请求，你在原生 App 或受保护审批页批准后才可投递 |
| **人类直写（原生 App「写邮件」）** | 你本人 | 否，走独立的撰写会话 | 你点击发送即视为授权 |

需要原生 App 可见、人机共同审阅或暂存待确认的邮件，走 Agent 草稿；你自己动手写信、回复、转发，走原生 App 的「写邮件」通道。两者最终都经纯 API 投递，并按同一套回读核验判定结果。

### 场景示例

**回复征求意见邮件：**

```
你：帮我回复架构管理部，关于AI建设指南的意见
Agent：（展示完整邮件草稿：收件人/主题/4条意见）
你：删掉署名
Agent：（展示更新后的完整预览和原生 App 的 Deep Link / review_url）
你：（在原生 App 或受保护审批页批准，并在下一回合要求发送）
Agent：（发送并报告投递结果）
```

原生 App 和 Agent 在模板预览及保存新邮件、回复和转发时，优先使用安装目录下用户定制的 `templates/email/signature.html`。空文件表示无签名。Agent 审批页展示已保存的正文与签名。 [签名配置](specs/office-email-templates.md#邮件签名)

回复或转发用原邮件的 Coremail `api_mid` 初始化线程，投递内容由草稿正文和原文引用（`blockquote.ReferenceQuote`）组成。历史签名随引用保留。初始化正文不可用时停止投递。合法引用包含一个顶层引用，历史往来可以在其中嵌套。

**带附件发送：**

```
你：把这封邮件发给示例用户，附上 /tmp/report.pdf
Agent：（展示邮件草稿，注明附件: report.pdf）
你：发送
Agent：已发送 ✓（附件已关联）
```

### 支持的能力

| 能力     | 说明                                                |
| -------- | --------------------------------------------------- |
| 收件人   | 支持多收件人（逗号分隔）、抄送（CC）、密送（BCC）   |
| HTML 正文 | 富文本格式（加粗、列表、段落），自动排版            |
| 附件     | 本地文件路径，多文件逗号分隔，25 MB 上限；严格保留原本文件名与真实 MIME 类型，杜绝丢失扩展名或收件端识别为未知类型 |
| 线程回复 | 回复已有邮件时使用原邮件 Coremail `api_mid`（不是本地 ID、`thread_id` 或 RFC `Message-ID`），由服务端维护线程头并生成原文引用 |
| 发件人   | 自动绑定当前登录账户，无需手动设置                  |
| Session  | 发送过程中 session 过期会自动刷新重试，无需手动干预 |

### CLI 草稿与 UI 批准

命令行可以准备邮件内容，发送批准统一由你在 小原 Mail UI 完成。命令返回草稿 ID、批准请求 ID
和批准页面路径，草稿会出现在工作台；批准之前不会发送。旧 `--approved`、token/handle、
`--confirm` 和 `--force` 参数不能授权发送。

```bash
# 创建新邮件草稿与 UI 批准请求
zy-mail send --to "a@example.test" --subject "主题" --body "<p>正文</p>" --actor local_user --agent-json
# 回复原线程；主题省略时继承本机原邮件主题
zy-mail send --reply-to "2:original-api-mid" --to "sender@example.test" --body "<p>回复正文</p>" --actor local_user --agent-json
# 转发原线程
zy-mail send --mode threaded-forward --reply-to "2:original-api-mid" --to "sender@example.test" --body "<p>转发说明</p>" --actor local_user --agent-json
# 用户在 UI 批准后，填入回执的 IDs 与稳定投递幂等键
zy-mail draft send <dr_id> --actor local_user --approval-request <approval_req_id> --request-id <delivery_req_id> --agent-json
```

通过 `zy-mail mail preflight --agent-json` 的 `data.webui.review_origin` 获取真实本机地址；优先打开回执的 `next_action.deep_link` / `data.deep_link`（`zy-mail://draft/<dr_id>/approve`）在原生 App 审批，也可拼接 `review_path` 到一次性受保护审批页打开。
批准绑定你看到的修订、收件人、正文、附件、模式、线程目标与当前策略；任一改变或批准过期，
都须重新预览并批准。本地附件路径须位于配置的导入目录，导入后的不可变资源纳入批准。
只起草时交付草稿即可，不要求批准。

回复和线程式转发须用原邮件 Coremail `api_mid`，不能用本地 ID、thread_id 或主题前缀代替。
缺少本地原主题时显式提供核实的主题；原线程不可读时不自动改为新邮件。
`ready` 表示投递与回读验证完成；`SENT_UNVERIFIED`、结果未知或 `server_accepted: null`
时只读查询 `zy-mail query delivery --request-id <delivery_req_id> --agent-json`，禁止换键重发。

### ⛔ 受保护收件人

系统内置保护机制：命中**受保护收件人策略**的地址默认不允许发送，除非你明确坚持并要求强制发送。

- **策略来源**：名单由原生安装包自带的收件人策略或 `zy-mail policy update <zip>` 提供（`~/.zymail/policies/`），带版本与有效期；策略缺失、过期、损坏或校验失败时**失败关闭**——发送被拒绝，而不是按“没有名单”放行。`zy-mail policy status` 只显示状态、版本与有效期，不显示名单内容。
- **自动拦截**：发送前检查所有收件人（to/cc/bcc），命中策略名单时拒绝发送（exit code 2）。
- **强制发送**：仅在你**明确坚持**后，在 UI 批准页面显式确认受保护收件人后才能继续。CLI `--force` 不授予发送权限。
- **原生 App 直写**：命中受保护收件人时先给出风险提示，需要你在页面上再次确认才会发送。
- **原生 App 维护名单**：侧边栏「收件人保护」页面默认显示当前装好的那份名单（本机安装的策略包里有几人就显示几人），可以搜索、增删、保存，也能一键恢复历史版本。保存即发布一个新的策略包版本，下一次发送立刻生效；这一页只做二次确认，不是把收件人拉黑。页头同时显示策略有效期（已过期会标红，因为过期等于全部拦下）；把名单清空需要再确认一次，因为空名单等于所有人都直接发出。
- **谁改都留痕**：保存按版本号做并发校验，别人刚改过会提示重新加载而不是覆盖；策略过期或未安装时页面转为只读，并说明该找管理员换新策略包。
- **升级不动你的名单**：升级 小原 Mail 时 `~/.zymail/policies/recipient-policy.json` 保持原样，即使安装包里带了版本更高的名单。需要更新名单时，用分发方单独下发的策略 ZIP 执行 `zy-mail policy update <zip>`。
- **缺组织 profile 时**：从 GitHub Releases 重新安装 小原 Mail 原生安装包并完成首次启动向导，或使用 `zy-mail policy update <zip>` 补齐 profile；已有名单原样不动。
- **名单读不出来时报的是真问题**：如果本机名单文件损坏或已过期，提示会直说「文件无法解析 / 已过有效期、发送已全部拦下」，并给出修复命令；这时 `zy-mail policy update <zip>` 会把坏文件替换成新策略（本来也读不出来，不会丢掉可用的名单）。

```bash
# 被拦截的示例
zy-mail send --to "leader-example@example.invalid" --subject "test" --body "test"
# → {"status":"BLOCKED","reason":"protected_recipient",...}

# 强制发送（仅限用户明确要求时）
zy-mail send --to "leader-example@example.invalid" --subject "..." --body "..." --actor local_user --agent-json
# 在 UI 批准页面明确批准受保护收件人，再使用 draft send
```

> 通过 Agent 对话发送时，Agent 会在撰写阶段就警告收件人受保护，并在 HITL 确认时高亮提示。

### 撤回已发送邮件

撤回前先预览本地已发送邮件。可以使用本地邮件 ID、唯一匹配本地发件的 Coremail MID，或通过 `--input` 提供预览选择器。

```bash
zy-mail recall --preview --id 6887 --agent-json
zy-mail recall --preview --mid "1:ABC123" --agent-json
```

选择一种预览方式。打开回执的 `review_url`，核对主题、收件人、发送时间和邮件 ID，在 小原 Mail UI 批准。使用 Agent 时，批准后回原会话确认继续。通过终端操作时，使用预览回执中的 `approval_request_id`、`preview_hash` 和原 actor。

```bash
zy-mail recall --status <approval_request_id> --agent-json
zy-mail recall --approval-request <approval_request_id> --preview-hash <preview_hash> --agent-json
```

预览时若指定 `--actor`，执行时沿用它。撤回结果提供 Coremail 的逐收件人状态，可能出现部分撤回。结果未知时在 Coremail 已发送邮件夹核对原操作。

---

## 通讯录同步

### 为什么需要同步

本地企业通讯录（`oab_contacts` 表）让 `query contacts` 秒级返回全行员工邮箱。常驻后台同步服务会**自动同步**它：每 6 小时一次，服务启动后 30 分钟先跑第一次，因此新入职、部门调动等变更会在一个周期内反映到本地。手动同步仍然可用（例如刚收到新人邮件想立刻查到）。

同步节奏可以在 `~/.zymail/config.toml` 的 `[webui]` 段调整：`contact_sync_hours`（默认 6，设 `0` 关闭自动同步）与 `contact_sync_initial_minutes`（默认 30）。

### 同步方式

| 命令 | 说明 |
| ---- | ---- |
| `zy-mail sync-contacts` | 全量同步企业通讯录到本地（~45 秒，19500+ 人） |
| `zy-mail sync-contacts --dry-run` | 预览同步结果，不写入 |
| `zy-mail sync-contacts --stats` | 查看本地通讯录人数和最后同步时间 |

### HITL 规则

- **常驻服务自动同步**——后台每 6 小时跑一次全量同步（~40 次 API 调用，约 45 秒），会话不可用时跳过并等下一轮，不会弹出登录窗口
- **Agent 会主动提示**——在以下场景中发现本地通讯录可能过期时，提醒你可手动同步：
  - 发邮件时收件人本地未命中（自动 fallback 在线搜索后提示）
  - 主动查询通讯录时（返回结果后附带同步状态提示）
- **用户明确指令才执行**——说"同步通讯录"、"更新联系人"时，Agent 执行同步并报告结果

### 场景示例

```
你：发给示例用户
Agent：未在本地通讯录中找到"示例用户"，已通过在线搜索找到：
       示例用户 <user@example.invalid>
       （本地通讯录上次同步于 2026-06-10，自动同步每 6 小时一次；如需立刻更新可执行同步，请告知。）
       邮件草稿如下……确认发送吗？
```

```
你：同步通讯录
Agent：开始同步……已完成，共 19579 人，用时 32 秒。建议下次同步时间：一周后。
```

### 建议频率

每周执行一次 `sync-contacts` 即可保持通讯录基本最新。

---

## 查邮件：智能查询

查询不是单次命令，而是 Agent 自主编排的分析链路：

```
定位 → stats/search（缩小范围）
深入 → show/thread（展开细节）
关联 → related（发现上下文）
汇总 → senders/actions（全局视角）
```

例如你说 **"数据安全相关邮件的进展"**，Agent 可能执行：

1. `search --keyword 数据安全` — 定位相关邮件
2. `show <id>` — 深入关键邮件
3. `thread <id>` — 展开讨论链
4. `related <id>` — 发现关联邮件
5. 综合归纳回答

> 所有查询基于本地 SQLite（`~/.zymail/data/mail.db`），无需访问邮件服务器。

### 搜索索引与历史数据

通用关键词搜索只覆盖以下字段，并严格按此优先级排序：**发件人（`from_name` / `from_addr`）→ 主题 → 正文 → 附件名称 → 已解析附件的 `content_summary`**。需要按收件人筛选时，使用 `zy-mail query search --to <text>`；WebUI 通用关键词不把收件人元数据作为匹配来源。

逐封结果先按每封邮件的最佳命中字段等级排序，同级再按相关性分数和邮件时间；同一邮件即使多处命中也只出现一次。会话中只要任一封邮件命中，该会话就会入选并按线程最佳命中排序，返回内容仍包含完整线程、邮件总数、收件/发件计数和参与人。

在中文办公场景下，「合同」「方案」「评审」「确认」等高频两字短词不再退化为单纯的时间倒序。新排序模型将短词深度纳入字段加权（发件人 3.0 > 主题 2.5 > 附件名 1.5 > 正文 1.0 > 附件摘要 0.5）× 词频饱和 × 逆文档频率的相关性评分体系，并结合半衰期 45 天、时间下限 0.35 的时间衰减系数，确保最相关的邮件排在前面，且历史老邮件依然能够被精确召回。

附件搜索只使用附件名称和数据库中已有的 `content_summary`；每份 `content_summary` 最多 500 字。系统不会为搜索把附件解析全文新增到数据库或 FTS，尚无摘要的附件仍可通过文件名命中。

邮件搜索索引 v2 是可重建的 SQLite FTS5 派生索引，邮件和附件事实数据仍保存在原表中。正常安装或升级启动后台同步服务后，系统会在同步任务空闲时自动检查并建立或重建索引；构建期间查询自动使用参数化 `LIKE`，安装流程无需等待索引完成，也不要求手工回填。可用以下命令进行只读核验：

```bash
zy-mail search-index status --verify --json
```

只有后台同步服务未运行，或服务正常但自动重试持续失败且状态诊断要求重建时，才手工执行 `zy-mail search-index rebuild`。主动执行过 `zy-mail search-index disable` 的环境会继续使用 `LIKE`，不会被后台任务自动重新启用。

FTS ready 与参数化 `LIKE` 降级使用相同的字段范围、优先级和去重语义。索引正在构建、未就绪、损坏、被禁用或当前 SQLite 不支持 FTS5 时都会自动降级；1–2 字短词也始终使用 `LIKE`：

```bash
zy-mail search-index disable
```

受控工作区搜索另有独立的 `knowledge_fts` 与 `evidence_fts`。结果会说明命中原因、敏感策略、
降级类型和 high-water；`LIKE`、缺口或完整性未知的结果不能驱动自动应用。`doctor` 只显示索引状态、预算与计数，不显示原始 query、正文或物理路径。

---

## CLI 命令参考

CLI 是底层原子工具，Agent 按需编排调用。高级用户也可直接使用。

### 管道命令

| 命令                 | 说明                             |
| -------------------- | -------------------------------- |
| `zy-mail patrol`     | 本地巡逻：按 patrol 游标读取新入库邮件，不标记已读 |
| `zy-mail patrol-card` | 绑定同一 patrol run 的 Agent 分析并生成 Feishu 卡片 envelope |
| `zy-mail daily-workflow --input - --agent-json` | 跨宿主日报，CLI 管理分页、证据、恢复与授权交付 |
| `zy-mail daily`      | 旧日报入口，适用于既有集成及原 run 兼容 |
| `zy-mail pipeline analysis-read --input <request.json>` | 只读、有界地续读本 run 的日报输入和所需证据引用 |
| `zy-mail init`       | INIT 模式：显式多日回补；需要同步时追加 `--fetch` |
| `zy-mail mechanical` | 本地 Phase 1（产出 briefing）；需要同步时追加 `--fetch` |
| `zy-mail deploy`     | Phase 3 only（Obsidian + 飞书）  |
| `zy-mail fetch`      | 仅抓取未读邮件                   |
| `zy-mail extract [opts]` | 仅提取附件（支持 `--id`/`--mid`/`--subject`/`--output-dir`） |
| `zy-mail webui`      | 前台启动一次性受保护审批页（无头/Linux 兼容；默认 `http://127.0.0.1:12345`） |
| `zy-mail search-index <status\|rebuild\|disable>` | 检查、回填或禁用本地全文索引 |

> 说明：日报、INIT 和 mechanical 默认不访问邮件服务端；`--fetch` 是显式的同步准备步骤。`--no-fetch` 作为兼容写法保留。`zy-mail mechanical --init`、`zy-mail deploy --init` 为 INIT 模式（多日回补）的对应变体。

### 附件提取与规范化存储

注册与导入得到的是**同一种东西**：内容寻址的受控资源（`rs_`）。因此草稿、修订、预览与投递复用的是同一套附件处理代码，来信附件和本地文件不再走两条路径。相同内容配不同文件名会被显式拒绝（`ATTACHMENT_NAME_CONFLICT`），而不是静默合并或新建第二条资源。

`zy-mail extract` 提供了多维定向抓取附件的 CLI 接口：

* `--id <id>`：根据本地数据库 ID 查找邮件并下载附件。
* `--mid <message_id>`：根据邮件头中唯一的 `Message-ID` 查找邮件并下载附件。
* `--subject <keyword>`：根据主题中的关键字搜索匹配最近一封邮件并下载附件。
* `--output-dir <path>`：自定义附件输出的目录（默认使用 小原 Mail 数据目录下的 `downloads` 文件夹）。

**📌 规范化存储设计**：
为了同时保持数据库的 CWD 独立性和跨账户/跨机器可移植性，系统会将提取出的附件先统一存放在规范的 Canonical 路径下（即 `$ZYMAIL_HOME/data/attachments/parsed/<message_id_hash>/<filename>`），数据库只保存相对于 `paths.attachments` 的路径（如 `parsed/<message_id_hash>/<filename>`）。读取时程序根据当前 `ZYMAIL_HOME` 安全拼接并校验真实路径。旧版绝对路径会在数据库初始化时按真实文件归一化为相对路径。接着系统会拷贝一份到用户指定的 `--output-dir` 方便使用。

未解析的附件（下载了文件但没有文本）不会伪装成正文：`mail context --include-attachments` 的每个附件带 `text_state`（`parsed` 有正文；`raw_only` 盘上是原始文件；`missing` 本地没有可取文件；`failed` 文件在但读不了或超过 32MB；`unknown` 检查本身失败），调用方据此决定是否再花一次读取；确实需要正文时用 `attachment text --id <id> --local-parse`，它只解析磁盘上已有的文件，失败时返回 `reason` 而不是一段看起来像内容的错误句子。


### 发送命令

| 命令                              | 说明                                            |
| --------------------------------- | ----------------------------------------------- |
| `zy-mail send --to --subject --body` | 创建草稿与 UI 批准请求，批准后用 draft send 投递（支持附件、抄送、密送、模式和 JSON 内容） |
| `zy-mail draft create\|prepare\|prepare-template\|revise\|preview\|send\|cancel` | Agent 草稿状态机：起草或一次完成模板渲染 → 预览与 WebUI 人工批准 → 投递；也可软取消，列表与修订可在 WebUI 草稿箱审校 |
| `zy-mail recall --preview --id <email_id>` 或 `--mid <mid>` | 预览已发送邮件，返回本机 UI 批准入口 |
| `zy-mail recall --status <approval_request_id>` | 只读查询原批准 |
| `zy-mail recall --approval-request <approval_request_id> --preview-hash <preview_hash>` | 按当前有效 UI 批准执行一次撤回 |

### 查询命令

```bash
zy-mail query <command> [options]
```

| 命令                              | 用途                                  |
| --------------------------------- | ------------------------------------- |
| `stats`                           | DB 概览（总量/按月/级别/来源/行动项） |
| `search [filters] [--paginate] [--total]` | 搜索邮件列表。默认 30 条（`--limit` 1-100）；回执恒带 `has_more`（为真表示还有更多，`count` 只是本页条数），续页加 `--paginate` 取 `next_cursor`，要精确数量加 `--total` |
| `show <id>`                       | 单封完整详情（正文+附件+行动项+线程） |
| `thread <id>`                     | 展开单个邮件线程                      |
| `threads [filters]`               | 按线程聚合议题：消息数/未读/附件/待办/最高级别/`awaiting_reply`；不支持续页，`has_more` 表示 `--limit` 截断 |
| `actions [--status pending\|done\|all] [--priority high\|normal] [--replied-only] [--cursor <token>]` | 行动项清单（全量口径）。回执含 `total`（符合筛选的总条数）、`count`（本页条数）、`has_more`、`sort` 与 `next_cursor`；默认每页 30 条、`--limit` 上限 100，`--cursor` 续页可完整取完。`--replied-only` 仅已回复但仍有待办未关闭的来源 |
| `senders [filters]`               | 发件人分析（频次/级别分布）；`has_more` 表示 `--limit` 截断 |
| `related <id>`                    | 关联发现（同线程/同发件人/关键词）    |
| `contacts <name> [--remote] [--limit <N>] [--all]` | 联系人查找（姓名→邮箱，默认只回前 20 条候选，`--limit` 放开上限、`--all` 取全量，`--remote` 在线查 Coremail OAB） |
| `sync-contacts [--dry-run] [--stats]` | 同步企业通讯录到本地（19500+ 人），详见[通讯录同步](#通讯录同步) |

过滤器：`--keyword` `--from` `--to` `--since` `--until` `--level` `--has-action` `--read-status <all|unread|read>` `--has-attachment` `--triage-state <all|open|handled|snoozed|spam|none>` `--reply-status <all|replied|unreplied>` `--include-body` `--direction <inbound|outbound>` `--limit <N>` `--full`；`search` 与 `threads` 另支持 `--fields <字段,...>` 投影。

`--read-status`、`--has-attachment`、`--triage-state`、`--reply-status` 直接落在 SQL 谓词上，可组合成「未读且含附件的待回复来信」这样的一次查询。`--triage-state` 取的是**有效处理状态**：snooze 到期自动回到 `open`，近期未处理的 P0 来信按 `open` 计，垃圾邮件按分类结论计；CLI 的 `all` 不排除垃圾邮件，网页面板默认排除。`--reply-status` 看同线程是否有更晚的外发邮件，因此「已回复/未回复」与面板一致。`--read-status` 缺省为 `all`（不筛），其取值取自本地快照，与 `sync-read-state` 的服务器校准状态一致，但不会实时回查服务器。`query stats` 的 `byReadState` 给出按方向的已读/未读计数，可用来先判断是否存在未读，再决定是否展开搜索。

`query threads` 是议题视角：每行是一条线程，筛选作用于「线程内任一封邮件」，而 `message_count`、`unread_count`、`attachment_count`、`pending_action_count` 覆盖整条线程；`awaiting_reply` 表示末封仍是来信。与 `senders` 一样它聚合整个筛选集，因此不支持续页。

`query thread <id>` 的每封邮件带 `direction`，回执顶层 `has_outbound` 表示该线程是否已有我方外发，判断「回没回」不需要自己扫方向。

待办清单的排序是 `deadline:asc,nulls-last;priority:high-first;action_id:asc`：有截止日期的在前并按日期升序，同一天按优先级，没有截止日期的排在最后；`query actions` 与 `todo list`/`todo unclosed` 用同一条规则，并在回执 `sort` 字段里声明，不需要从行序反推。

查询默认返回**分析所需字段**（结果里标为 `fields_mode: "compact"`）：`query show`/`thread` 只给有界正文摘要（`body`/`body_chars`/`body_truncated`）与收件人字符串 `to_addr`/`cc_addr`，不再重复返回与它们逐字相同的 `to_list`/`cc_list` 及导入、线程记账字段。需要数据库原始行与完整正文时加 `--full`。Agent 面向机器读取时用 `--agent-json`：它输出单行紧凑 JSON（人类用的 `--json` 保持缩进），同样的结果体积可小 25%–35%。

### 辅助命令

| 命令                             | 说明                             |
| -------------------------------- | -------------------------------- |
| `zy-mail setup`                  | 初始化 `~/.zymail` 目录结构与配置模板 |
| `zy-mail login`                  | 浏览器登录（手动交互，处理 2FA） |
| `zy-mail keepalive`              | 手动触发 session ping            |
| `zy-mail doctor [--online] [--json]` | 本地/在线就绪与增强项验收；结论以 `completion.overall` 为准 |
| `zy-mail onboard [--if-needed\|--enhancements]` | 交互式完成必需项或重访增强项 |
| `zy-mail configure --stdin-json` | 由安装 Agent 原子写入用户确认的非秘密配置 |
| `zy-mail policy status`          | 查看收件人策略状态、版本与有效期（不显示名单） |
| `zy-mail identity`               | 只读返回本地配置的发件姓名、邮箱和邮箱用户名 |
| `zy-mail mail context ...`       | 面向 Agent 的邮件上下文读取（有界输出） |
| `zy-mail mail preflight`         | 一次只读汇总身份、源码/安装运行时、模板、共享签名、策略和原生 App 审批状态 |
| `zy-mail context ...`            | 生成显式本地上下文包（只读）     |
| `zy-mail topic ...`              | 本地项目/主题上下文管理（关联事项与知识） |
| `zy-mail situation ...`          | 工作事项状态管理（今日工作台事项的后端契约） |
| `zy-mail knowledge search\|read\|write\|write-confirmed\|operation\|projection` | 召回、读取、写入知识，核对回执和投影状态；聊天明确授权的独立单条维护使用 `write-confirmed` |
| `zy-mail template list\|show\|validate\|init` | 邮件模板发现、查看、校验与本地初始化 |
| `zy-mail attachment register --id <id> \| --email <id> \| --all` | 把来信附件注册为受控资源（`rs_`），供草稿引用 |
| `zy-mail attachment import --input <json\|->` | 把一个明确指定的本地文件导入为同类资源；草稿附件随后直接引用返回的 `rs_` |
| `zy-mail attachment repair --id <id>` | 按原 Coremail `remote_id` 强制重新下载并原子替换指定附件的错误本地缓存；同步失效旧摘要并刷新已登记资源 |
| `zy-mail attachment text --id <id> [--offset N] [--max-chars N]` | 只读分页读取附件正文；返回 `text_state` 说明是否真有文本（`parsed` 才有内容） |
| `zy-mail attachment text --id <id> --local-parse` | 对已下载但未解析的文档做只读本地解析：不下载、不写库、不返回占位文本；解析失败以 `reason` 说明 |
| `zy-mail migrate --dry-run\|--repair` | 本地 schema 迁移的只读预检与执行（WAL 安全备份） |
| `zy-mail pipeline ...`           | 读取或记录流水线阶段观测         |
| `zy-mail webui-sync`             | WebUI 增量同步（不标记已读、不分析、不通知） |
| `zy-mail help [command]`         | 查看命令帮助（子命令也可 `zy-mail <command> --help`） |
| `zy-mail schema [<command> [<subcommand>]]` | 输出机器可读输入 JSON Schema 与可复制示例，让 Agent 无需读文档即可构造请求 |
| `zy-mail backfill --days N`      | 回补最近 N 天已读邮件            |
| `zy-mail backfill --auto`        | 自动检测缺口，增量回填           |
| `zy-mail backfill --backfill-to` | 补全旧记录的 to_list/html_body   |
| `zy-mail backfill-images`        | 批量回补正文图片（CID/内嵌/Webmail）与附件图片到本地缓存（`--since`/`--id`/`--limit`） |
| `zy-mail backfill-attachments`   | 回填历史附件元数据（remote_id/filename/mime/size），支持 `--days`/`--dry-run` |
| `zy-mail sync-read-state`        | 修正 DB 陈旧 is_read 到服务器真实状态（`--days N`/`--dry-run`） |
| `zy-mail normalize-dates`        | 归一化 date 列历史 `.000Z` → `+08:00`（幂等） |
| `zy-mail digest --week\|--month` | 生成周/月邮件周期摘要（只读统计） |
| `zy-mail sync-threads`           | 展开服务器线程并同步规范 thread_id，正式写入前自动创建 WAL 安全备份 |
| `zy-mail sync-threads --local`   | 用共享 RFC 解析器本地重算 thread_id（无需网络） |
| `zy-mail sync-threads --dry-run` | 只生成含变更理由/证据的审计 JSON，不写 DB |
| `zy-mail sync-threads --rollback <audit.json>` | 按审计文件受保护地反向恢复线程字段 |
| `zy-mail backfill-threads`       | 兼容别名：使用共享 RFC 解析器本地重算，禁止按主题合并 |
| `zy-mail build-contacts`         | 重建联系人映射                   |
| `zy-mail sync-tasks`             | 回收已关联任务状态；新建飞书待办需显式开启配置 |
| `zy-mail todo list`              | 列出 pending 待办（排序见上：截止日期升序、无期限在后、同日按优先级） |
| `zy-mail todo done <id>`         | 标记完成（同步关闭飞书任务）     |
| `zy-mail todo skip <id>`         | 标记跳过                         |
| `zy-mail todo unclosed [--replied-only]` | 列出已处理但仍有待办未关闭的来源（`--replied-only` 仅已回复）。行字段与 `query actions` 同名同值，含 `from_addr`/`from_name`/`level`/`status` |
| `zy-mail todo close-replied <emailId> --done\|--skip` | 显式关闭一封已回复邮件的全部遗留待办（仅本地；飞书用 `todo done <id>` 逐条同步或手动关闭） |
| `zy-mail todo clear`             | 自动清理已过期超过 7 天的待办    |
| `zy-mail send-feishu --card`     | 发送飞书卡片                     |
| `zy-mail fetch-sent`             | 拉取已发送邮件（`--days N` 默认 7 天，`--all` 全量，`--dry-run` 预览） |
| `make keepalive-install`         | 注册 legacy 独立保活（仅降级使用） |
| `make keepalive-uninstall`       | 移除自动保活                     |

独立 WebUI 服务管理目标（`make webui-install` / `webui-uninstall` / `services-install` / `services-uninstall`）与 `zy-mail webui start|stop|status|uninstall` 已退役，会失败或返回 `WEBUI_SERVICE_RETIRED` 并引导至原生 App。

线程存量修复前先运行 `zy-mail sync-threads --local --dry-run` 或默认服务器模式的 dry-run 查看审计计划。正式同步会创建 WAL 安全备份并持有 `$ZYMAIL_HOME/data/thread-maintenance.lock`；WebUI 与邮件捕获遇到维护锁会拒绝写入。`backfill-threads` 仅为兼容别名，不再按主题或 `Re:` 合并邮件。

---

## 配置文件

配置位于 `~/.zymail/config.toml`。人工用户优先通过 `zy-mail onboard --if-needed` 完成必需项，通过 `zy-mail onboard --enhancements` 管理增强项；安装 Agent 使用 `zy-mail configure --stdin-json` 原子写入用户确认值，并在外部验证后写自动化回执。

Coremail 地址、API 基址和凭据服务名由产品提供，`lark-cli` 由系统自动发现。姓名、邮箱、分类、Obsidian 目录、飞书身份和自动化选择由用户决定。日报的节奏保存在宿主调度器，计划 ID 与验证时间由 Agent 根据实际回读登记。

### `[user]` — 必填

```toml
[user]
name = "示例用户"
email = "user@example.invalid"
feishu_open_id = ""  # 可选；留空即 disabled
```

### `[credentials]` — 密码存储

```toml
[credentials]
method = "auto"  # auto（系统密钥环）/ env / file
# account = "legacy-account"      # 仅高级兼容覆盖；默认使用 user.email
# env 模式: 设置 EMAIL_PASSWORD 环境变量
```

### Coremail 服务 — 产品固定

Webmail 和 API 基址由私有产品 profile 提供。现有配置中的旧 `[webmail].url` 文本会保留以便兼容审计，但不会改变运行时地址。

### `[browser]` — 浏览器参数

```toml
[browser]
headless = false    # 登录时是否无头
slow_mo = 50        # 操作延迟（毫秒）
```

### `[watched]` — 分类偏好（可选）

```toml
[watched]
senders = ["示例负责人", "owner@example.invalid"]
keywords = ["预算", "架构"]
```

首次建立个人规则时，这两个数组提供 P1 关注项。已有规则可在工作台「偏好设置 (`⌘,`) → 规则与保护 → 优先级规则」中增删、停用或调整，保存后用于新来信。

### `[obsidian]` — Obsidian 集成（可选）

```toml
[obsidian]
vault_path = "~/Library/Mobile Documents/iCloud~md~obsidian/Documents/vault"
email_dir = "3-Resources/邮件"
# 可选：是否让日报产出邮件摘要笔记；缺省或 false = 不产出（默认）
daily_digest = false
# 可选：Daily Note 所在 Vault 内目录；留空则不写 Daily Notes
daily_notes_dir = ""
```

启用：选择已经存在且当前用户可读写的 Vault，邮件目录和 `daily_notes_dir`（如配置）必须位于 Vault 内。验证：验收单显示 `obsidian=ready`。关闭：删除本 section 或把 `vault_path` 设为空字符串。安装验收不会创建 Vault，也不会部署笔记。

日报是否写入 Vault 由 `daily_digest` 单独控制，默认 `false`：日报照常分析、发送飞书卡片并同步待办，但不生成 `data/obsidian-output/*.md`，也不写 Vault、邮件索引与 Daily Note。配好的 Vault 只作为知识沉淀的落点，直到显式设置 `daily_digest = true`。

### `[feishu]` — 飞书通知（可选）

```toml
[feishu]
as = "bot"                   # user | bot
chat_id = "oc_xxxxxxx"       # bot 模式发群聊，不填则私信用户
task_creation_enabled = false # 默认关闭；设为 true 才创建新的飞书待办
```

同时在 `[user]` 中填写 `feishu_open_id`，系统会从安全旧配置、`PATH` 与平台标准目录自动发现 `lark-cli`，随后执行 `lark-cli auth login`。验收调用有界只读的 auth status。验收单显示 `feishu=ready` 即完成；把 `feishu_open_id` 设为空字符串后显示 `disabled`。

`task_creation_enabled` 默认是 `false`：配置飞书不会自动创建新待办。需要创建时，将其设为 `true`。关闭时仍会回收已关联飞书任务的完成状态，日报卡片和飞书消息发送也不受影响；`zy-mail sync-tasks --force` 同样不能绕过此配置。

### `[automation]` — 晨间日报自动化回执（可选）

```toml
[automation]
enabled = true
provider = "codex"
daily_schedule_id = "daily-plan-id"
verified_at = "2026-08-26T12:00:00+08:00"
```

`enabled` 记录用户选择。Agent 回读宿主中已启用的日报计划，核对时区、节奏和提示词，再填写其余三项。30 天内的完整回执显示 `automation=external_ready`。回执到期后，Agent 重新回读并更新 `verified_at`。关闭时，Agent 停用并复核日报计划，写入 `enabled=false` 并清空日报回执。历史回执中的 `patrol_schedule_id` 可以留存。

### `[search]` — 搜索排序权重（可选）

```toml
[search]
rank_field_sender = 3.0
rank_field_subject = 2.5
rank_field_body = 1.0
rank_field_attachment_names = 1.5
rank_field_attachment_summaries = 0.5
rank_tf_saturation = 1.2
rank_recency_half_life_days = 45
rank_recency_floor = 0.35
```

每一项都可省略，省略即用上面注释标出的缺省值，**不写这一段也能正常工作**。越界的值会被夹到合法区间（例如 `rank_recency_floor = 35` 会被夹为 1），非数字的值直接回落到缺省值，因此写错只会让设置不生效，不会让搜索出错。修改后下一次查询即生效，无需重启服务。

| 键 | 作用 | 缺省 |
| --- | --- | ---: |
| `rank_field_*` | 命中各字段的权重，顺序为发件人 > 主题 > 附件名 > 正文 > 附件摘要 | 见上 |
| `rank_tf_saturation` | 越大表示同一个词重复出现越多越不被看重（1.2 是 BM25 的取值） | 1.2 |
| `rank_recency_half_life_days` | 时间权重下降到下限所需的天数 | 45 |
| `rank_recency_floor` | `0`~`1`，一封很旧的邮件还值多少。调高更偏新，调到 `1.0` 表示完全忽略时间 | 0.35 |

排序按「字段权重 × 词频饱和 × 逆文档频率 × 时间权重」计算。调权重前可以先跑 `npm run benchmark:ranking` 看基线。

---

## 邮件分类

打开「偏好设置 (`⌘,`) → 规则与保护 → 优先级规则」，按完整发件人地址或主题、正文中的关键词设定优先级。

| 选择 | 何时使用 | 收到邮件时的结果 |
| --- | --- | --- |
| 固定为 P2 | 某通知地址直接发给你，通常只需留存 | 即使你在 To 中也归 P2，仍可在收件箱查到 |
| 关注（至少 P1） | 希望看到某位同事或某个议题的来信 | 普通抄送从 P2 升为 P1，原本重要的直发保留 P0 |
| 固定为 P1 或 P0 | 希望匹配邮件有明确的处理级别 | 固定 P1 可用于直发或抄送。自动 P0 要求本人在 To，只有抄送时继续匹配后续规则 |

自动分类先处理垃圾邮件，再按列表顺序采用第一条符合条件的固定规则。没有固定规则命中时，普通直发为 P0，例行周报、公告和其他来信默认为 P2。主题明确要求本人提交、审批或反馈的直发仍为 P0。关注规则只将 P2 提升至 P1。已有 P1 规则默认解释为关注，已有 P0/P2 规则默认解释为固定。

保存规则对新同步的来信生效。在「偏好设置 (`⌘,`) → 规则与保护 → 优先级规则 → 历史邮件重算」输入完整发件人地址，或选择全部入站邮件，点击「预览历史重算」。工作台列出预计更新、仅更新依据、保留手动判级的数量和变更样例。打开样例会保留邮件的未读状态。核对后点击「应用到历史邮件」。有变更时，工作台先备份本地数据库，再一次性应用，保留最近三次历史重算备份。应用途中连接中断时，可在原页面重试以取回结果。预览过期、规则或范围内的判级发生变化时，请重新预览。邮件详情可查看已记录的判级依据。

---

## Obsidian 笔记

日报邮件摘要笔记默认不产出：需要时在 `[obsidian]` 下设置 `daily_digest = true`，摘要才会写入 `3-Resources/邮件/`；只有再配置 `[obsidian].daily_notes_dir`，日报才会在该 Vault 内按日期维护 Daily Note。脚本只负责安全部署 Agent 已生成的内容，不负责替 Agent 生成摘要。

知识写入**默认不投影**，也不会顺手改 Vault：需要落盘时走显式导出，导出前后都按内容哈希核对，
目标文件与上次导出记录一致才覆盖。用户在 Obsidian 里改过、删过或移动过就先报冲突并停下，
不覆盖用户文件。导出默认只处理 `normal` 内容，敏感条目要显式策略才输出；路径越界或资源哈希不符一律拒绝。

- 文件命名：`YYYYMMDD-语义标题.md`（Agent 语义理解后提炼，限 50 字）
- 邮件笔记带 `pipeline`、`run_id`、`index_start`、`index_end` 和 `email_ids`，可追溯到本地游标运行
- `MOC-邮件索引.md` 按 `run_id` 幂等更新，保留用户在标记区外的内容
- 可选实体摘要写入受控的 `people/` 或 `systems/` 子目录；路径越界或缺少 run_id 时拒绝
- 模板：`templates/email-digest.md`（占位符）/ `templates/email-digest-example.md`（样例）
- 部署后自动清理已成功部署的暂存文件

---

## 飞书卡片

自适应模式（MICRO → LIGHT → STANDARD → HEAVY），根据邮件数量和内容动态选择卡片大小。

- 巡逻卡片：紧凑版（≤日报 80%），P0 标红，P1 标紫，P2 折叠
- 日报卡片：完整版，含截止日提醒
- 未配置 `feishu` 时自动跳过

---

## Session 管理

Session 保活由小原 Mail 原生 App 运行期间的同步逻辑自动处理，每 60 秒纯 HTTP ping。

- 浏览器仅在认证时打开（登录 + 2FA），使用独立 profile 不干扰用户浏览器
- Session 过期时 pipeline 自动刷新，用户无感知
- 密码通过系统密钥环安全存储（macOS Keychain / Linux Secret Service / Windows Credential Manager）

---

## 数据目录

```
~/.zymail/
  config.toml            # 用户配置
  browser-data/          # 独立浏览器 profile（仅认证时使用，不干扰主浏览器）
  policies/              # 首次启动向导与策略更新写入的 profile/策略（运行时数据）
    product-profile.json
    recipient-policy.json
    current.json         # 当前版本指针与完整性校验
    versions/            # 可回滚的历史策略与 profile 内容
  data/
    mail.db              # SQLite 邮件数据库（WAL 模式）
    api-session.json     # Webmail session（自动管理）
    agent-briefing.json  # Agent 分析用的简报
    action-items.json    # Agent 提取的待办事项
    patrol-briefing.json # 巡逻简报
    priority-rules.json  # 优先级规则（手动覆盖与规则反哺建议）
    approval-tokens.json # 人工 WebUI 直写/遗留撤回令牌存储（只保存哈希）；CLI发送使用SQLite批准请求
    automation-reminder.json # 自动化接力提示的计数（最多提示 10 次）
    search-index.lock    # 全文索引维护的跨进程锁
    migration-backups/   # schema 迁移前的 WAL 安全备份
    mail-templates/      # 用户邮件模板覆盖（按文件逐项回退到内置模板）
    entity-updates.json  # Agent 可选的实体摘要回流（与 run_id 绑定）
    pipeline_cursors     # mail.db 中 patrol/daily 的精确 committed_index
    pipeline_runs        # mail.db 中每次 briefing 的窗口和状态
    contacts.json        # 联系人映射
    obsidian-output/     # Agent 产出的 .md（部署后自动清理）
    obsidian-archive/    # 已部署 .md 归档（防止旧文件污染后续卡片扫描）
    attachments/         # 解析后的邮件附件
      parsed/            # 规范化存储（<message_id_hash>/<filename>）
      inline/            # 正文内嵌图片缓存（按内容自动去重）
```

---

## 常见问题

**Q: Agent 说 "Outside patrol window"**

正常。巡逻仅在工作日 09:00–21:00 执行，非工作时段自动跳过。

**Q: 日报邮件数为 0**

当天没有未读邮件且巡逻也没有新邮件。Agent 会告知无新邮件。

**Q: 发送邮件没有正文**

已修复。正文字段使用 `content`（不是 `lettercontent`）。如遇到此问题请确认使用的是 v0.9.1+ 版本。

**Q: Session 过期报错**

运行 `zy-mail login` 重新建立 session。正常情况下 pipeline 会自动刷新。

如果 login 后仍反复过期（自动刷新连续失败），说明密码可能已变更：

```bash
zy-mail login --update-password    # 重新输入新密码并覆盖密钥环
```

**Q: Obsidian 笔记没有生成**

检查 `~/.zymail/config.toml` 的 `[obsidian]` section 是否配置了正确的 vault 路径，并确认 `daily_digest = true`（日报摘要笔记默认不产出）。未配置或未开启时自动跳过。

**Q: 飞书通知没收到**

检查 `user.feishu_open_id` 是否配置，以及 `lark-cli` 是否安装。未配置时自动跳过。如使用 bot 模式，确认 `feishu.as = "bot"` 且 bot 身份已授权。

**Q: 查询结果为空**

先用 `zy-mail query stats` 查看 DB 数据覆盖范围，超出范围再用 `zy-mail backfill --days N` 扩展。索引构建中、未就绪、损坏、禁用或当前 SQLite 不支持 FTS5 时都会自动使用 `LIKE`，本身不会导致查询为空；可用 `zy-mail search-index status` 只读查看状态，需要完整性检查时使用 `--verify`，该选项需要本地写连接。只有 WebUI 服务正常而自动重试持续失败时，才根据诊断执行 `zy-mail search-index rebuild`。单字或双字关键词也会自动走 `LIKE`，不需要手工改查询。

**Q: 旧数据没有分类标记**

旧流程的邮件可能缺少 classify 结果。用 `zy-mail backfill --backfill-to` 补全 API 数据。

**Q: 邮件正文图片不显示**

API 抓取的 Coremail 内嵌图片（粘贴截图、插入图片）会自动解码缓存到本地并完整显示。历史邮件或图片缺失时，运行 `zy-mail backfill-images` 批量回补本地缓存即可。

**Q: 附件没有下载按钮**

后台增量同步在捕获新邮件后自动下载附件二进制，正常情况都会出现下载按钮。历史遗留的元数据行（早期版本只记元数据不下载）点击下载时会自动按需回源 Coremail 补齐本地文件；仅当 Coremail 会话过期或附件标识缺失时才需要 `zy-mail extract --id <邮件ID>` 手动提取。

**Q: 回复时提示主题被拒绝（`SUBJECT_BREAKS_THREAD`）**

Coremail 按主题归并会话，改写过主题的回复/转发会落到另一个会话，因此系统直接拒绝，而不是事后提醒。正确做法有两种：沿用原主题（回复/转发可以直接省略 `subject`，系统自动补 `Re: ` 或 `转发：`），或确实要另起话题时显式使用 `mode: "new"`。若提示 `REPLY_SUBJECT_REQUIRED`，说明原邮件还没同步到本机，先 `zy-mail query show <mail_id>` 读出原主题再传入。

**Q: 草稿显示「审批已过期」**

原生 App 或受保护审批页的批准有有效期。过期或内容被改写后，需要**重新预览并在原生 App 或受保护审批页重新批准**；草稿本身不会因此失效。

**Q: 发送后显示「邮件可能已发送」或「未完成验证」**

表示服务器已接收，但本机尚未回读证明正文、引用与落库。此时不要重发：WebUI 提供「重新核验」只读入口，CLI 会给出成员命中与歧义候选供复核。若提示 `SERVER_THREAD_INDEX_PENDING`，只是服务端会话索引尚未收录这一封（索引可能滞后数十分钟），投递本身仍按已发送处理。

**Q: 知识面里的结论从哪来，可以改吗**

来自授权部署的日报（每天最多 3 条），每条都关联支撑邮件，可回到原邮件核对。不准确可以直接在「知识」面编辑纠错，修订记录会保留。

**Q: Agent 能不能自己批准发送**

不能，而且这不是靠提示词约束的——**CLI 里没有任何能授予批准的命令**。Agent 执行 `zy-mail draft preview` 只拿到"等待人工批准"的批准请求 ID 并停下；你需要在小原 Mail 原生 App 或一次性受保护审批页里点「批准由 Agent 发送」；之后它才能用 `zy-mail draft send` 消费这份批准。聊天里的确认、`--approved`、token 或 handle 都不能替代界面批准，这条不会因为换了宿主或改了提示词而改变。

**Q: 只读命令被拒是什么样**

只读命令（如 `zy-mail query`、`zy-mail search-index status`）以只读方式打开本地库，不建库、不迁移、不写远端。`search-index status --verify` 使用可写 FTS 连接执行完整性检查。库还没初始化或 schema 待迁移时，只读入口会以 `DB_NOT_INITIALIZED` / `DB_SCHEMA_NOT_READY` 失败并给出下一步；这不是让 Agent 顺手把库修好。

**Q: 为什么一条命令用不了**

先跑 `zy-mail help` 看命令目录：拼错或已不存在的命令会被直接拒绝并列出可用命令，而不是被猜成近似命令执行。确定命令后，用 `zy-mail schema <command> <subcommand>` 取它的参数契约与示例。

**Q: 发送后一直显示"结果未知"，要不要重发**

**不要重发。** 投递记录会经历 `prepared → remote_started → accepted → verified`，任何一步没走完都会如实显示。`unknown` 表示"可能已投递也可能没有"，此时正确的动作是只读查询或对账，不是再发一次——重发就是重复投递。原生 App 与 CLI 提供的「重新核验」都是只读的。

**Q: 为什么搜中文两个字短词也能排得很准**

系统重做了短词搜索模型：过去两字中文短词（如「合同」「方案」「评审」）常退化为单纯的时间倒序。现在无论是短词还是长句，都深度经过多字段加权（发件人 > 主题 > 附件 > 正文）× 词频饱和 × 逆文档频率的相关性计算，并辅以合理的时间衰减下限，保障最相关的邮件排在前面，且历史老邮件依然能够被精确召回。

**Q: 发送附件时收件人能看到原本的文件名吗**

能。系统在上传与发送过程中严格透传原本的文件名与正确 MIME 类型，不再使用内部编号替代文件名，收件端邮件客户端能够准确识别扩展名并支持就地预览或正确程序打开。

**Q: 换了 Agent 之后它开始猜参数**

让它先跑 `zy-mail schema <command> <subcommand>`。参数契约是机器可读的，猜错的参数会被直接拒绝并说明原因。
