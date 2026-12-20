# zy-mail 命令参考

> 本文件由 `COMMAND_CATALOG` 生成。参数细节以 `zy-mail <command> --help` 的当前输出为准。
> 按需查阅，不要通读：在线时可先用 `zy-mail help` 取命令总览、用 `zy-mail <command> --help`
> 或 `zy-mail schema <command> <subcommand>` 取单个入口的参数；本文件只用于离线检索、
> 按能力筛选命令，或 CLI 不可用时核对契约。

- **日报与巡逻** [patrol](#zy-mail-patrol) · [patrol-card](#zy-mail-patrol-card) · [daily-workflow](#zy-mail-daily-workflow) · [daily](#zy-mail-daily) · [init](#zy-mail-init) · [fetch](#zy-mail-fetch) · [mechanical](#zy-mail-mechanical) · [deploy](#zy-mail-deploy) · [pipeline](#zy-mail-pipeline) · [fetch-sent](#zy-mail-fetch-sent)
- **邮箱会话** [login](#zy-mail-login) · [keepalive](#zy-mail-keepalive) · [doctor](#zy-mail-doctor) · [identity](#zy-mail-identity) · [onboard](#zy-mail-onboard) · [configure](#zy-mail-configure) · [policy](#zy-mail-policy) · [webui-sync](#zy-mail-webui-sync) · [setup](#zy-mail-setup)
- **运行状态与配置** [capabilities](#zy-mail-capabilities)
- **读取、起草与维护** [query](#zy-mail-query) · [contacts](#zy-mail-contacts) · [template](#zy-mail-template) · [mail](#zy-mail-mail) · [context](#zy-mail-context) · [topic](#zy-mail-topic) · [situation](#zy-mail-situation) · [knowledge](#zy-mail-knowledge) · [draft](#zy-mail-draft) · [sync-threads](#zy-mail-sync-threads) · [backfill-threads](#zy-mail-backfill-threads) · [backfill](#zy-mail-backfill) · [backfill-images](#zy-mail-backfill-images) · [backfill-attachments](#zy-mail-backfill-attachments) · [sync-read-state](#zy-mail-sync-read-state) · [normalize-dates](#zy-mail-normalize-dates) · [migrate](#zy-mail-migrate) · [migration](#zy-mail-migration) · [build-contacts](#zy-mail-build-contacts) · [send-feishu](#zy-mail-send-feishu) · [sync-tasks](#zy-mail-sync-tasks) · [sync-contacts](#zy-mail-sync-contacts) · [send](#zy-mail-send) · [attachment](#zy-mail-attachment) · [recall](#zy-mail-recall) · [todo](#zy-mail-todo) · [extract](#zy-mail-extract) · [digest](#zy-mail-digest) · [search-index](#zy-mail-search-index) · [webui](#zy-mail-webui)
- **其他** [help](#zy-mail-help) · [schema](#zy-mail-schema) · [version](#zy-mail-version)
- **安装与升级** [update](#zy-mail-update) · [install](#zy-mail-install)

## zy-mail patrol

本地 SQLite 巡逻窗口

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--finish <run_id>` — 完成该巡逻 run
- `--analysis <path>` — 非空窗口的 agent-analysis-v1 文件；查看 schema patrol-card analysis

## zy-mail patrol-card

构建绑定巡逻 run 的飞书卡片

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--briefing <path>` — 本次 patrol briefing JSON 路径
- `--analysis <path>` — 本次 patrol Agent analysis JSON 路径
- `--output <path>` — 卡片 envelope 输出路径

## zy-mail daily-workflow

跨宿主本地邮件日报

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL, WRITE_REMOTE, NOTIFY_EXTERNAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--input <file|->` — 严格 JSON 请求。coordinate 为新日报默认入口，max_bytes 为 1024–65536 的完整回执硬上限；用 correlation_id 找回首次请求，用 packet_id 绑定分析包并沿 next_action 续步，待办分页原样回传 task_page_start。知识分片同时带回 knowledge_snapshot_id 与 knowledge_offset。兼容入口的 submit 填写末页 analysis_template；begin 指定原 run_id 补报，用 after_run_id 沿 next_batch_action 续跑积压；status 用 unfinished_reports_before 向更早日期翻页。

## zy-mail daily

本地 SQLite 晨间日报

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`
- deprecated options: `--no-fetch`

Options

- `--fetch` — 显式同步后再读取本地窗口；成功采集的未读邮件会在服务器标为已读

## zy-mail init

首次初始化（处理历史邮件）

- side effects: READ_LOCAL, WRITE_LOCAL, NOTIFY_EXTERNAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`
- deprecated options: `--no-fetch`

Options

- `--fetch` — 显式同步后再读取本地窗口；成功采集的未读邮件会在服务器标为已读

## zy-mail fetch

仅抓取未读邮件

- side effects: READ_REMOTE, WRITE_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail mechanical

仅 Phase 1（本地游标窗口）

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`
- deprecated options: `--no-fetch`

Options

- `--init` — INIT 模式
- `--fetch` — 显式同步后再读取本地窗口；成功采集的未读邮件会在服务器标为已读

## zy-mail deploy

仅 Phase 3（部署产物）

- side effects: READ_LOCAL, WRITE_LOCAL, NOTIFY_EXTERNAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--init` — INIT 模式

## zy-mail pipeline

流水线观测、分析提交与本 run 证据读取/会话

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--input <json|->` — 读取/提交命令的严格 JSON 请求
- `--run-id <id>` — 指定 pipeline run
- `--event <name>` — 阶段事件名称
- `--occurred-at <timestamp>` — 事件发生时间
- `--duration-ms <N>` — 阶段耗时（非负整数）
- `--input-count <N>` — 输入邮件数量
- `--attachment-count <N>` — 附件数量
- `--warning-count <N>` — 警告数量
- `--require-deploy` — 要求通过部署后的本地核验

Subcommands

- `phase --run-id <id> --event <name> [options]` — 幂等记录一个阶段事件
- `timeline --run-id <id>` — 读取一个 run 的阶段事件
- `verify --run-id <id> [--require-deploy]` — 按原 run 的快照和 manifest 只读核验日报契约、产物和部署状态
- `analysis-read --input <json|->` — 按字节预算续读本 run 分析输入；handoff 可加 projection: compact
- `context-read --input <json|->` — 读取本 run 的固定背景候选续页
- `evidence-read --input <json|->` — 续读本 run 的本地邮件正文
- `evidence-open --input <json|->` — 幂等创建/加载本 run 证据会话并记录 analysis_started
- `analysis-submit --input <json|->` — 校验并原子提交本 run 分析 v2
- `run-session --input <json|->` — 打开/认领/结算本 run 的运行状态并签发 run_session_token；state 只读

## zy-mail login

浏览器登录

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--update-password` — 强制重新输入密码并覆盖密钥环（密码变更时使用）
- `--browser-only` — 面板模式：凭据只在浏览器中输入，无需终端交互

## zy-mail keepalive

Session 保活 ping（legacy 降级）

- side effects: READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail capabilities

只读自述本机能力：库是否存在、限额与命令清单

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--agent-json` — 以统一 Agent 契约输出机器可读结果

## zy-mail doctor

系统就绪与健康检查

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--online` — 执行无副作用的完整在线终态验收
- `--setup-status` — 只读查询本地首配、会话和自动化登记状态
- `--json` — 以 JSON 格式输出机器可读检查结果
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

## zy-mail identity

只读读取本机发件身份

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--agent-json` — 以统一 Agent 契约输出机器可读结果

## zy-mail onboard

交互式初始化向导

- side effects: READ_LOCAL, WRITE_LOCAL, READ_REMOTE, WRITE_REMOTE
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--if-needed` — 仅补齐尚未完成的必需项，然后进入增强选择
- `--enhancements` — 仅配置分类、Obsidian、飞书与外部自动化选择
- `--status --json` — 只读输出 Agent 可解析的 onboarding 状态

## zy-mail configure

从标准输入安全写入非秘密配置

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--stdin-json` — 从标准输入读取 JSON 配置

## zy-mail policy

查看和维护收件人策略（完整内部制品会自动应用）

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--json` — 以 JSON 格式输出

Subcommands

- `pack --input <dir> --output <zip>` — 兼容旧版：从策略源生成策略包
- `install <zip>` — 兼容旧版：安装策略包
- `update <zip>` — 兼容旧版：更新策略包
- `status` — 查看策略版本与有效状态（不显示名单）
- `rollback <version>` — 回滚到已安装版本

## zy-mail query

邮件查询（stats/search/show/...）

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--full` — show 返回原始邮件字段，thread 展开线程正文。search 与 --include-body 同用时取消单封裁剪，列表受字段和字节预算约束
- `--max-chars <N>` — 正文摘要上限（默认 show 8000 / thread + search 2000，封顶 20000）
- `--reconcile` — delivery 子命令：用原本地尝试恢复已过期的 prepared，或用已有会话核对远端投递；取得确证后更新本地记录
- `--remote` — contacts 子命令：使用已有会话只读查询企业通讯录

Subcommands

- `stats` — DB 概览（总量/分布）
- `search` — 搜索邮件列表。默认 30 条（--limit 1-100）；has_more 恒返回，带 --paginate 取 next_cursor，续页沿用原筛选并加 --cursor；精确总数加 --total
- `show <id>` — 单封邮件详情（有界正文摘要）
- `thread <id>` — 展开单个邮件线程（有界正文摘要）
- `threads` — 按线程聚合议题：消息数、未读、附件、待办、最高级别、awaiting_reply（末封为来信）。筛选作用于线程，计数覆盖整条线程；不支持续页，has_more 表示 --limit 截断
- `actions` — 待办。--status all 包含待办、已完成和已跳过，支持 --priority。total 以筛选后的全量计数，--cursor 续页
- `senders` — 发件人统计；has_more 表示 --limit 截断
- `related <id>` — 关联发现
- `delivery <delivery_id> | --request-id <request_id> | --draft-id <draft_id> [--reconcile]` — 按原投递 ID、请求键（req_ 加 8–128 位字母、数字、下划线或连字符）或草稿查投递。server_accepted 为 true/false/null；--reconcile 核对原尝试
- `contacts <name>` — 联系人查找（姓名→邮箱）。默认只回前 20 条候选：--limit <N> 放开上限，--all 不截断已获取候选；--remote 附带企业通讯录查询状态与覆盖范围

Filters: --keyword --keyword-mode --from --to --since --until --level --has-action --read-status --has-attachment --triage-state --reply-status --include-body --direction --limit --max-chars --full

## zy-mail contacts

本地联系人优先绑定

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `bind --name <name> --email <address>` — 绑定姓名与已确认的候选邮箱
- `bindings` — 列出本地联系人绑定
- `unbind --name <name>` — 解除指定姓名的优先绑定

## zy-mail template

本地邮件模板与共享签名

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `list` — 列出可用模板及其有效状态
- `show <id>` — 读取指定模板的设计与话术契约
- `render <id> --input <file> [--format markdown|text|html] [--output <html>]` — 把 Markdown、纯文本或 HTML 渲染为模板邮件正文；未指定 --format 时按文件扩展名识别
- `validate [<id> [--input <request.json>]]` — 校验模板包；校验最终邮件时须同时提供模板 ID 和 --input，并接受 send-request-v1 或 draft create 的 html_body 字段形状
- `init <id>` — 创建本地可编辑的模板覆盖包（不覆盖已有包）
- `signature-create --input <html|->` — 将 UTF-8 HTML 片段写入安装目录的 templates/email/signature.html，仅在文件缺失时创建

## zy-mail mail

面向 Agent 的邮件上下文读取

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--email <positive-id>` — 按本地正整数邮件 ID 读取单封邮件
- `--thread <thread-id>` — 按规范 thread_id 读取线程；可与 --email 一起校验归属
- `--max-chars <1..20000>` — 限制每封邮件正文的 Unicode 字符数（默认 8000）
- `--include-attachments` — 包含安全附件元数据
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

Subcommands

- `context (--email <positive-id> | --thread <thread-id> | --email <id> --thread <same-thread-id>) [--max-chars <1..20000>] [--include-attachments] [--agent-json]` — 读取单封邮件或线程上下文
- `preflight [--agent-json]` — 只读汇总发件身份、源码/安装运行时、模板、签名、策略和 WebUI 状态

## zy-mail context

面向 Agent 的显式本地上下文包

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--email <id>` — 按本地正整数邮件 ID 打包邮件与同线程上下文
- `--thread <tid>` — 按规范 thread_id 打包整条线程上下文
- `--topic <ctx_id|query>` — 按上下文 ID（ctx_）或主题关键词聚合上下文
- `--max-emails <1..30>` — 最多返回的线程邮件封数（默认 10）
- `--max-chars <200..20000>` — 每封正文最大 Unicode 字符数（默认 3000）
- `--max-bytes <2048..65536>` — 返回包 UTF-8 总字节预算（默认 32768）
- `--include-attachments` — 包含附件元数据与读取命令（默认开启）
- `--no-attachments` — 省略附件清单以压缩返回体积
- `--include-knowledge` — 包含关联本地知识条目摘要（默认开启）
- `--no-knowledge` — 省略本地知识检索步骤
- `--input <request.json>` — context pack 显式选择器 JSON 输入文件路径
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

Subcommands

- `bundle (--email <id> | --thread <tid> | --topic <q>) [--max-emails <1..30>] [--max-chars <200..20000>] [--max-bytes <2048..65536>] [--no-attachments] [--no-knowledge] [--agent-json]` — 一步读取邮件/线程/主题关联的增量正文、预处理线索、行动项、附件状态与本地知识
- `pack --input <request.json> [--agent-json]` — 按显式 email、thread、situation 或 knowledge 选择生成上下文包

## zy-mail topic

本地项目与主题上下文管理。遇到未知迁移或校验和不符时，使用 `zy-mail migrate --dry-run` 检查。

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `list [--kind project|topic] [--status active|archived] [--query <text>] [--limit <1..200>] [--after <ctx_id>]` — 列出本地项目与主题上下文
- `show <ctx_id>` — 读取上下文、关联对象和派生邮件线程证据
- `timeline <ctx_id> [--limit <1..200>] [--after <ce_id>]` — 读取上下文不可变时间线
- `create --input <request.json>` — 创建项目或主题上下文
- `revise <ctx_id> --input <request.json>` — 追加上下文修订
- `link <ctx_id> --input <request.json>` — 显式关联 Situation 或 Knowledge 条目
- `unlink <ctx_id> --input <request.json>` — 解除 Situation 或 Knowledge 条目关联

## zy-mail situation

工作事项状态管理

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `list [--status <status>] [--priority <P0|P1|P2>] [--after <sit_id>]` — 列出工作事项
- `show <sit_id>` — 读取事项、关联和状态历史
- `create --input <request.json>` — 创建工作事项
- `update <sit_id> --input <request.json>` — 更新工作事项
- `attach-email <sit_id> --input <request.json>` — 关联一封邮件
- `attach-thread <sit_id> --input <request.json>` — 关联一个线程
- `attach-action --input <request.json>` — 关联一个待办动作
- `detach-action --input <request.json>` — 解除一个待办动作的关联

## zy-mail knowledge

当前 V2 数据库中的本地知识条目。遇到未知迁移或校验和不符时，使用 `zy-mail migrate --dry-run` 检查。

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `search --input <request.json>` — 按范围与查询召回当前版本的知识条目
- `read --input <request.json>` — 按条目或修订 ID 按需展开知识正文与引用
- `write --input <request.json>` — 原子写入知识：新建、修订、归档、核实、合并、恢复
- `write-confirmed --input <request.json>` — 用户在聊天中明确授权具体单条操作后，由本机 Agent 执行；进程内签发限定授权并写入
- `operation --id <operation_id> | --scope <scope_id> --action <action> --request-id <request_id>` — 只读核对原写入回执；可用操作 ID，或用原作用域、动作和请求键组合定位
- `projection --entry <entry_id>` — 只读查询知识当前修订的 Hindsight 投影状态

## zy-mail draft

邮件草稿准备与受控投递

- side effects: READ_LOCAL, WRITE_LOCAL, READ_REMOTE, WRITE_REMOTE
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `list [--status <status>] [--limit <1..200>] [--after <dr_id>]` — 列出草稿摘要
- `show <dr_id>` — 读取完整草稿
- `revision <dv_id>` — 读取指定完整修订
- `events <dr_id> [--limit <1..200>] [--after <de_id>]` — 列出草稿审计事件
- `create --input <request.json>` — 创建本地草稿；reply/threaded-forward 可省略 subject（自动继承原邮件主题），new 必填
- `prepare --input <request.json>` — 一次性完成收件人解析、本地附件导入与草稿创建；同一 request_id 重跑即为幂等重放，可安全中断恢复。重名收件人会带候选停下，不猜、不批准、不发送
- `prepare-template <template-id> --input <body.md|body.txt|body.html> --to <addresses> [--cc <addresses>] [--bcc <addresses>] [--subject <text>] [--actor <actor>] [--format markdown|text|html] [--mode new|reply|threaded-forward] [--reply-to <api_mid>] [--attach <files-or-refs>] [--preview] [--request-id <req_id>]` — 渲染模板并准备草稿，附件可混用文件路径、rs_ 资源 ID 和 email_attachment:<id>。--preview 同时创建可交接的 UI 批准请求。
- `revise <dr_id> --input <request.json>` — 追加草稿修订；subject 省略规则同 create
- `preview <dr_id> --actor <actor> [--request-id <req_id>]` — 生成安全预览与持久化 UI 批准请求，不签发 token/handle；同幂等键重放不延长有效期
- `send <dr_id> --actor <actor> --approval-request <req_id> --request-id <req_id>` — 消费 UI 已批准的请求，通过共享投递链发送并回读验证；结果未知时查询投递记录，禁止换键重发。旧 token/handle/confirm/force 路径均拒绝
- `cancel <dr_id> --actor <actor> [--reason <text>]` — 软取消本地草稿并追加 cancelled 审计事件（发送中的草稿不可取消）

## zy-mail sync-threads

线程同步（API / 本地重算）

- side effects: READ_LOCAL, WRITE_LOCAL, READ_REMOTE
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--local` — 只用本地 RFC 头重算，不访问服务器
- `--dry-run` — 仅规划并生成审计 JSON，不写线程字段
- `--backup <path>` — 指定正式写入前的 SQLite 备份路径
- `--rollback <audit.json>` — 按审计文件反向恢复线程字段

## zy-mail backfill-threads

线程本地重算（sync-threads --local 的兼容入口）

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--dry-run` — 仅规划并生成审计 JSON，不写线程字段
- `--backup <path>` — 指定正式写入前的 SQLite 备份路径

## zy-mail backfill

回补已读邮件

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--days N` — 回补最近 N 天
- `--auto` — 自动检测缺口，增量回填
- `--backfill-to` — 回填 to_list/cc_list/html_body

## zy-mail backfill-images

回补/预抓取正文图片与附件图片到本地

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--limit N` — 限制处理邮件数量
- `--since YYYY-MM-DD` — 仅处理指定日期之后的邮件
- `--id N` — 仅处理单封指定 ID 的邮件

## zy-mail backfill-attachments

回填历史附件元数据（remote_id/filename/mime/size）

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--id <id>` — 仅处理指定邮件数据库 ID
- `--direction inbound|outbound|both` — 限制邮件方向（默认 both）
- `--days N` — 处理最近 N 天（历史范围）
- `--since YYYY-MM-DD` — 处理起始日期（含）
- `--until YYYY-MM-DD` — 处理截止日期（含）
- `--limit N` — 最多处理 N 封
- `--dry-run` — 仅预览，不写附件元数据

## zy-mail sync-read-state

同步 is_read 到服务器真实状态

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--days N` — 仅扫描最近 N 天
- `--dry-run` — 仅报告，不写 DB
- `--force-infer` — 收件箱仍有未读时也把扫不到的视为已读

## zy-mail normalize-dates

归一化 date 列历史 .000Z 格式

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--dry-run` — 仅报告，不写 DB

## zy-mail migrate

本地 SQLite 迁移与完整性校验

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--dry-run` — 只读预检，不创建或修改数据库
- `--repair` — 确认执行本地迁移/兼容修复（自动生成 WAL 安全备份）

## zy-mail migration

跨版本 Agent 辅助迁移

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--handoff <path>` — handoff.json 的绝对路径
- `--state <path>` — prepare 返回的迁移状态文件
- `--confirm <acceptance_hash>` — prepare 返回的验收摘要

Subcommands

- `inspect --handoff <path>` — 只读核验交接、快照和关键数据计数
- `prepare --handoff <path>` — 在隔离快照上完成计划、备份、转换、导入、核验和演练
- `refresh --handoff <path>` — 停写旧服务并以当前数据生成新的快照交接
- `status --handoff <path>` — 读取交接和准备回执状态
- `apply --handoff <path> --state <path> --confirm <acceptance_hash>` — 复核源数据后切换迁移库、运行时和服务

## zy-mail build-contacts

重建联系人映射

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail send-feishu

提交飞书通知或核对原 run 的通知

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--card <path>` — 卡片 JSON 文件路径
- `--file <path>` — 文本文件路径
- `--text <message>` — 文本消息
- `--reconcile <run_id>` — 按原 run 只读核对已提交的巡逻或遗留日报通知

## zy-mail sync-tasks

同步待办到飞书任务

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL, WRITE_REMOTE, NOTIFY_EXTERNAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail sync-contacts

同步企业通讯录到本地

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--dry-run` — 预览不写入
- `--stats` — 查看本地通讯录统计

## zy-mail send

遗留邮件内容入口（创建草稿并请求 UI 批准）

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `send-request-v1`
- result schema: `command-result-v1`
- deprecated options: `--approved`, `--approval-token`, `--force`

Options

- `--to <addrs>` — 收件人（逗号分隔）
- `--cc <addrs>` — 抄送
- `--bcc <addrs>` — 密送
- `--subject <text>` — new 必填；reply/threaded-forward 可继承本地原邮件主题
- `--body <html>` — 邮件正文
- `--attach <paths>` — 本地附件路径，须位于已配置导入目录；与 --input attachments 合并
- `--reply-to <mid>` — 原邮件 Coremail api_mid
- `--mode <new|reply|threaded-forward>` — 明确发送意图
- `--input <path>` — JSON 内容文件
- `--json <json>` — JSON 内容对象
- `--actor <actor>` — 请求身份，默认 cli:send
- `--request-id <req_id>` — 稳定的草稿准备幂等键
- `--preview` — 创建草稿和 UI 批准请求（默认行为）
- `--agent-json` — 机器可读回执

## zy-mail attachment

邮件附件资源注册与缓存修复

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--id <attachmentId>` — 注册指定附件；text 子命令读取正文；repair 子命令重新下载指定缓存
- `--local-parse` — text 子命令：只读本地解析；支持 XLSX、DOCX、PPTX 和 PDF；按 run 绑定时回执仅证明读取时原件
- `--email <emailId>` — 注册该邮件的全部未注册附件
- `--all` — 注册全部未注册附件
- `--input <json|->` — import 子命令：导入请求 JSON 文件路径，- 表示标准输入
- `--run-id <runId>` — text 子命令：绑定日报 run 并返回签名读取回执
- `--evidence-session <ref>` — text 子命令：把签名回执存入证据会话，结果只返回 receipt_ref
- `--offset <n>` — text 子命令：从第 n 个 Unicode 码点开始
- `--pages <first-last>` — text 子命令：只读解析 PDF 指定页范围
- `--max-chars <1..20000>` — text 子命令：单次返回上限（默认 8000）；本地 PDF 全文可通过 offset 续读
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

Subcommands

- `register <id>` — 注册指定附件为 rs_ 资源；也可使用 --id、--email 或 --all，选择器只能指定一个
- `register --email <emailId>` — 注册某邮件全部未注册附件
- `register --all` — 注册全部未注册附件（存量回填）
- `import --input <json|->` — 把调用方明确给出的一个本地文件导入为 rs_ 资源。同内容仅复用达到 sensitivity 要求的资源
- `repair --id <attachmentId>` — 按原 Coremail remote_id 强制下载并原子替换指定附件的错误本地缓存；下载失败时保留旧文件；失效旧摘要并刷新已登记资源
- `text --id <attachmentId> [--run-id <runId>] [--evidence-session <ref>] [--offset <n>] [--pages <first-last>] [--max-chars <n>] [--local-parse]` — 读取附件正文；给 run_id 时返回签名读取回执，给证据会话时只返回 receipt_ref

## zy-mail recall

经本机 UI 批准后撤回已发送邮件

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `recall-request-v1`
- result schema: `command-result-v1`

Options

- `--preview` — 创建撤回预览、批准请求与本机 review_url
- `--mid <mid>` — Coremail 邮件 ID（支持 1: 前缀；必须唯一匹配本地发件记录）
- `--id <email_id>` — 本地已发送邮件 ID
- `--mboxa <value>` — 预览所绑定的邮箱目录上下文（默认空）
- `--input <path>` — 从 JSON 文件读取预览目标，替代 --mid / --id
- `--actor <actor>` — 发起者标识（默认 cli；执行时沿用预览的值）
- `--request-id <request_id>` — 预览的稳定 req_ 请求键，可用于恢复原请求
- `--approval-request <request_id>` — 执行本机 UI 已批准的撤回
- `--preview-hash <sha256>` — 预览回执中的内容指纹，与 --approval-request 一同传入
- `--status <request_id>` — 只读查看原请求的批准阶段
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

## zy-mail todo

本地待办管理（list/unclosed/done/skip/close-replied/clear）

- side effects: READ_LOCAL, WRITE_LOCAL, WRITE_REMOTE
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--outcome <text>` — done / close-replied --done 子命令：记录本次处理结果（--agent-json done 省略时写「完成（未记录结果）」）
- `--status <pending|done|skipped|all>` — list 子命令：按状态筛选（默认 pending）
- `--priority <high|normal|all>` — list 子命令：按待办优先级筛选（默认 all）
- `--replied-only` — unclosed 子命令：仅列出已回复但仍有待办的来源
- `--agent-json` — 以统一 Agent 契约输出机器可读结果

Subcommands

- `list [--status <status>] [--priority <priority>]` — 列出待办项（Agent 默认只返回 pending；返回 items 与 outcome）
- `unclosed [--replied-only]` — 列出已处理但仍有待办未关闭的来源（--replied-only 仅已回复）
- `done <id> [--outcome <text>]` — 将指定 ID 的待办标记为已完成，并记录处理结果
- `skip <id>` — 将指定 ID 的待办标记为跳过
- `close-replied <emailId> --done|--skip [--outcome <text>]` — 显式关闭一封已回复邮件的全部遗留待办；不自动同步飞书
- `clear` — 将已过期超过 7 天的待办标记为跳过；不自动同步飞书

## zy-mail extract

提取邮件附件

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--id <id>` — 根据数据库 ID 提取指定邮件的附件
- `--mid <mid>` — 根据 Message-ID 提取指定邮件的附件
- `--subject <keyword>` — 根据主题关键字匹配最近一封邮件并提取附件
- `--output-dir <path>` — 指定附件保存的目录（默认使用 Zy-Mail 数据目录）

## zy-mail fetch-sent

拉取已发送邮件

- side effects: READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--days N` — 拉取最近 N 天的已发送邮件（默认 7）
- `--all` — 拉取全部已发送邮件
- `--dry-run` — 仅预览，不写入
- `--download-attachments` — 下载并回补附件二进制文件

## zy-mail digest

生成周/月邮件摘要

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--week` — 上个自然周（周一~周日，默认）
- `--month` — 上个自然月（1号~月末）
- `--since <date>` — 起始日期 YYYY-MM-DD
- `--until <date>` — 结束日期 YYYY-MM-DD
- `--md` — 生成 Markdown（默认开启）
- `--json-only` — 仅生成 JSON，不生成 .md

## zy-mail search-index

维护本地邮件全文索引

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--verify` — status 子命令：执行 FTS 完整性检查，需要本地写连接
- `--json` — 以 JSON 输出状态或维护结果
- `--background` — rebuild 子命令：后台模式

Subcommands

- `status` — 只读查看状态；--verify 使用可写 FTS 连接执行完整性检查
- `rebuild` — 迁移并回填全部历史邮件
- `disable` — 删除派生索引并保留 LIKE 搜索

## zy-mail webui-sync

WebUI 增量同步（不标记已读）

- side effects: READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--outbound` — 同步已发送邮件
- `--lookback-hours N` — 扫描最近 N 小时（默认 72）

## zy-mail webui

启动或管理本地邮件 WebUI

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--port N` — 前台模式监听端口（0-65535，默认 12345）
- `--no-open` — 不自动打开浏览器
- `--json` — 后台服务操作输出 JSON

Subcommands

- `start` — 注册/启动后台服务并等待 health
- `stop` — 停止后台服务但保留注册和用户数据
- `status` — 查看服务、health、URL 和日志状态
- `uninstall` — 移除后台服务但保留用户数据
- `takeover` — 接管旧版 Linux systemd --user WebUI 服务（只读探测；加 --confirm 停用并归档旧单元）

## zy-mail setup

初始化配置目录

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail help

显示帮助

- aliases: `--help`, `-h`
- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail schema

显示命令的机器可读输入 JSON Schema 与示例

- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

## zy-mail update

查看、检查和确认应用受管在线更新

- side effects: READ_LOCAL, READ_REMOTE, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Subcommands

- `status` — 只读查看本机更新状态
- `check` — 手动检查受管渠道的可用版本并刷新本机缓存
- `apply --candidate <id>` — 在交互终端确认后应用指定候选。非交互调用返回终端交接。

## zy-mail install

仅安装/修复 Zy-Mail runtime payload

- side effects: READ_LOCAL, WRITE_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`

Options

- `--payload-only` — 必须显式指定：只安装 runtime 与 wrapper
- `--registry <url>` — 覆盖 npm registry（仅 http(s)，不含用户名/密码）
- `--npm-path <path>` — 指定 npm 可执行文件的绝对路径
- `--package <path>` — 使用本机离线包（绝对 .tgz 路径）预构建 runtime，全程不联网；与 --registry/--npm-path 互斥
- `--integrate-path` — 显式把 wrapper 目录加入用户 PATH

## zy-mail version

显示版本

- aliases: `--version`, `-V`
- side effects: READ_LOCAL
- supports --agent-json: yes
- input schema: `command-input-v1`
- result schema: `command-result-v1`
