# Hindsight 本机启用验收

核验时间：2026-11-05 13:16（Asia/Shanghai）。范围为本机安装与启用，未执行正式对外发布。

Hindsight 增强已在独立安装运行时 Zy-Mail `1.18.7` 生效：只读能力核对通过，召回请求完成，既有 WebUI 的同步 worker 正在运行。独立邮件 bank `zymail-mail` 为空，本次邮件知识写入为 0；后续仅同步启用后的新增或实质修订知识。

[机读证据](evidence/2026-11-05-hindsight-activation/summary.json) 汇总当前安装、能力、预算和验证结果。原始私有回执、配置备份和安装包位于本机 `~/.local/state/zymail-hindsight-activation/20261105T130940+0800/`，不含于分发物。

## 当前 bank 名称

2026-11-05 13:26（Asia/Shanghai）完成名称调整，当前 bank ID 为 `zymail-knowledge`，显示名为「Zy-Mail 邮件知识库」。配置和真实 WebUI 状态均指向新 ID；只读能力就绪、worker 运行、服务健康，原有预算与知识边界保持原值。

当前 API 不提供 bank ID 重命名。切换前确认 `zymail-mail` 的文档、事实、待处理操作及待整合数量均为 0，随后创建新 bank 并复制原有精简抽取配置；旧空 bank 在 13:26 时保留停用，随后按用户要求于 13:33 核实仍为空后删除。新目标 checkpoint 为 `enable_seq=20`、`after_seq=20`，没有内容迁移、历史回填或额外模型召回。

[命名调整证据](evidence/2026-11-05-hindsight-activation/bank-naming.json) 记录本次核验；下文原始启用记录及 `summary.json` 保留 13:16 时点的身份，不能用作当前 bank 配置。

2026-11-05 13:33 删除验收：`zymail-mail` 的文档、事实、关系、观察及待处理操作等计数均为 0；官方 DELETE 成功且 `deleted_count=0`，随后读取旧 bank 配置返回 404。当前 `zymail-knowledge` 配置仍返回 200，后台 worker 继续运行，Zy-Mail 配置未改动。[删除验收证据](evidence/2026-11-05-hindsight-activation/bank-deletion.json) 保留回执与核验结果。

## 配置与使用边界

| 项目 | 实测配置与结果 |
| --- | --- |
| 服务与 bank | `http://127.0.0.1:18888`；Hindsight API `1.2.0`；独立 bank `zymail-mail` |
| 开启方式 | `[hindsight] mode="auto"`、`allow_write=true`、`scopes=["personal"]`、`retain_mode="knowledge"` |
| 凭据 | 复用现有系统 Keychain 引用；配置、命令与报告均不保存 API key |
| 权威与来源 | 正式知识仍以本地 Knowledge V2 为准；召回结果须匹配当前本地版本、权限、来源与有效期 |
| 日报预算 | 每个非空 run 最多一次召回、3 条背景、1500 token；包括就绪检查在内总截止 3000 ms |
| 同步预算 | 既有 WebUI 每 60 秒处理有界增量；每天最多 10 份知识，每份最多 8000 字符 |
| 首次起点 | `enable_seq=20`、`after_seq=20`；未回填已有知识 |
| 原始证据 | H4 关闭；不上传整封邮件、附件或未沉淀观察，不调用 Reflect 或自动创建知识页 |
| 费用口径 | 未调整 Hindsight 下游模型或服务配置；usage 为 `unknown`，不据此宣称实际费用下降 |

Hindsight 不可用时继续使用本地背景；它不替代本地查重、知识资格、每日三条配额或当前待办事实。新增知识异步被接受后仍需原 operation 回读，结果未知不换键重写。

## 安装与活体验收

源码位于 `codex/mail-value-finops`，本次运行时固定源码提交为 `b231e943e3915dd17cc283e0508efe7c6b191949`，构建身份为 `sha256:e8095e3bf54a00beb99abba2b492ce6d`。其他已提交宿主集成改动已合并保留，主工作区未提交的计划文件保持原状。

- 官方构建器生成的 macOS/Linux、Windows、源码包与 manifest 四方身份一致，校验和一致。
- 通过解压包中的共享安装器安装；`current` 指向独立的 `versions/1.18.7`，CLI 实报 `zy-mail v1.18.7`。
- 迁移走 `v2-forward`，任务 `up_19fab9a5-150f-4711-b046-17e99cf070c0` 回执为 ready；其声明的 `verification.json` 为 `phase=verified`、`ok=true`。
- 原生服务 `registered/enabled/active/healthy` 全部为 true。
- 真实 loopback HTML 引用的新 JS/CSS 与安装态文件逐字节一致；受保护状态接口经 LocalSession 返回 `configured=true`、`allow_write=true`、`worker.running=true`、`state=idle`。
- 安装态 provider 的召回、异步写入幂等、原 operation 回读、来源映射和文档清理能力全部通过只读就绪核对；一次召回为 `complete`、0 条、无告警。
- 现有其他配置段与启用前解析结果相同；已安装 Skill 包含新的背景、分析提交和知识捕获契约。

安装器整体回执为 `needs_user_action`、`completion.overall=needs_action`，唯一未完成项为既有 `HANDOFF_AUTOMATION_TO_AGENT`。它不影响本次 Hindsight 就绪；本次没有创建、修改或登记调度计划，不能把本次局部启用写成整体 onboarding ready。

## 必要功能验证

本次修复 Hindsight 1.2 的 `/profile` 已移除导致就绪检查失败的问题，优先通过服务 OpenAPI 声明的 `/config` 核对 bank 身份，保留较早服务的只读入口。新增三项回归先失败、修复后通过；未通过写探针判断能力。

- Hindsight 与版本检查：27 项通过。
- 安装、迁移、宿主与构建身份检查：52 项通过。
- 新增固定 `1.18.6` 来源与独立分母检查：3 项通过；来源登记后相关安装和身份子集再次通过 23 项。
- imports、typecheck、Skill profiles、Skill 校验、命令参考、升级边界与 WebUI 生产构建通过。

未运行严格基准、全量发布门禁、全来源包矩阵或真实知识 retain 测试。后台真实写入及回读的端到端效果留待首条新增合格知识；当前只证明配置、读取能力、后台生命周期与增量起点已生效。本次没有运行 daily/init/deploy，也未发送飞书卡片或待办。

## 关闭与恢复

关闭增强使用 `[hindsight].mode="off"` 并通过已有服务管理入口重启 WebUI；本地知识继续可用。启用前配置备份保存在私有证据目录，恢复时只处理本次字段并保留后续配置修改。

本次包含已登记的数据库增量迁移。保留旧 runtime 不代表它能直接读取新 schema；整机版本恢复须按安装器已记录的升级任务和保护机制处理，不能手工改 `current` 或覆盖用户库。

## 单条知识闭环验收

2026-11-05 13:57（Asia/Shanghai）完成 `zymail-knowledge` 的单条真实知识功能验证。新增本地知识 0 条、实质修订既有规则 1 条，经正常 WebUI 增量 worker 写入 1 份知识投影。未回填历史、重跑 daily/init/deploy、主动抓取 Coremail、投递飞书卡片或改动待办。

候选使用一条既有延期处置规则，完整本地查重后修订，保留原条目身份。修订依据本地已读的正式通知正文，说明适用范围、被后续通知替代的持续条件和对同类处置的复用价值；历史批次期限不沿用为当前待办。旧引用缺少可核验指纹，改用原本地邮件重新捕获不可变来源；未读取或上传附件，也未向 Hindsight 上传完整邮件。

| 环节 | 实测结果 |
| --- | --- |
| 本地知识 | `kn_42mq4i6m663r3tflbf6vzhtyte`；当前修订 `kr_o5xbypf34rcsndqi44ljeavfyq`；有效规则，完整回读、无告警 |
| 来源 | `sv_aq2r7vj6bvmtngl34sj7ai7vba`；`verification=captured`，来源原文可回读 |
| 正常增量同步 | 观察到 1 批接受回执；目标 `zymail-knowledge`；投影 448 码点 |
| 原异步 operation | `f717e54d-5c24-48b2-8e79-d72e9232f61c`；官方回读 `completed`，安装态适配器返回 `verified/applied` |
| 文档回读 | 文档存在；`original_text` 与本地投影逐字一致，账户/scope 标签及 entry/revision/payload metadata 全部匹配 |
| 一次召回 | `complete`；返回 7 个事实/观察结果，经文档、当前版本、payload 与来源映射归并为同 1 条本地知识；无过滤或告警 |
| 最终本地核对 | 当前修订仍有效、完整可读，引用仍为固定快照 |

召回通过安装态 provider 执行，预算为 3000 ms、1500 tokens、最多 3 条知识；未调用 Reflect、未运行严格费用/转化率基准、未调整下游模型。服务可把一份投影派生为多个事实/观察，不能把召回的 7 个结果计为 7 条知识。费用与 token 用量回执仍为 `unknown`。

首次保存暴露了本地编辑器按 `api_mid` 选择引用、未提供 `account_key` 导致写入失败的衔接缺陷。共享运行时仅对已认证 LocalSession 人工身份补入安装归属的账户；不覆盖显式账户，不为 Agent 提升授权，也不在缺账户时猜测。相关 42 项隔离检查通过。该文件已按本地联调方式同步至独立 `1.18.7` runtime 并重启服务，真实 UI 捕获及写入成功证明生效；这是一处可回退的本机热修复，没有执行正式发版。原文件备份与前后 hash 见机读证据。

验证范围有两项边界：未执行真实 daily 的背景注入；`knowledge operation` 读取已完成的 projection batch 返回 `COMMAND_FAILED`，本次未扩展该命令的回执范围。原 Hindsight operation、远端文档及召回均已独立核验，不把该 CLI 失败写为成功，也未因此重发知识。

[单条闭环机读证据](evidence/2026-11-05-hindsight-activation/one-knowledge-e2e.json) 记录真实幂等与对象引用、配置边界、热修复 hash 和验证结果。原始私有回执与仅含本条知识的 UI 截图位于其声明的本机目录，不复制邮件正文或凭据进入仓库。

## 同步作业终态回执修复验收

2026-11-05（Asia/Shanghai），单条闭环记录中的 CLI 终态读取限制已解除。原同步批次 `op_ces3z7f2va7pux4gimvrvop3ya` 在安装态 CLI 回读为 `ready`，HTTP 从 500 恢复为 200；两入口的业务回执逐字段相同，均为 `status=succeeded`、`effect_state=applied`、`result.state=verified`，并保留原远端 operation `f717e54d-5c24-48b2-8e79-d72e9232f61c`。

根因是共用 `operation-result` schema 只有知识写入回执类型，成功同步作业的元数据在出口校验时被拒绝。契约增加封闭的同步回执类型，同步前端类型定义；批次、成员、清理与本地跳过结果可读取。未成功或响应过期时仍返回 `result=null` 并保留原状态，额外字段、无效 ID、正文及未知结果不被当作同步终态接受。读取仍只查询本地账本。

修复提交为 `8d1a1c1`。独立 `1.18.7` runtime 的 schema 文件已原子同步，原文件有私有备份，前后 hash 已记录；既有引用账户热修复保留。服务重启后通过真实受保护 loopback 端点和安装态 CLI 核验。这是本机热更新，未正式发版。

必要验证共 87 项通过，包括新增回归、同步状态机、共用契约、操作账本及 CLI/MCP 对齐；新增回归在修复前失败，修复后通过，隔离 fixture 的只读 MCP handler 与 CLI 回执一致。类型检查通过。验证同时校正了旧事件接口断言，使其包含现有 `projectionChanges` 通知查询；生产事件接口未变，该查询不重放事件构造状态。

本次只读取原同步作业，没有新增邮件知识写入、Hindsight retain/recall/Reflect、日报部署、飞书操作或严格基准。未扩展上次真实 daily 背景注入的验证范围。[修复机读证据](evidence/2026-11-05-hindsight-activation/operation-terminal-fix.json) 保留修复前后回执、源提交、热更新身份与必要检查日志引用。
