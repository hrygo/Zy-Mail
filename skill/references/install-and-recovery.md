# 安装、升级与恢复

安装器负责程序、运行时探针、浏览器依赖、Skill 主机和原生用户服务；向导负责用户确认的身份、分类、
可选增强和邮箱认证。不要把两类职责混在一起，也不要用临时后台进程冒充用户服务管理器。

## 验收顺序

1. 运行 `zy-mail doctor --agent-json`，确认当前 CLI 和配置状态。查看诊断用法可运行 `zy-mail doctor --help --agent-json`。
2. 已授权在线验收时运行 `zy-mail doctor --online --agent-json`。用 `data.phase`、`data.baseline.checks` 和 `data.components` 核对失败阶段、本地环境、邮箱和服务。
3. 若返回 `DOCTOR_NEEDS_ACTION`，按 `data.next_actions` 核对待办及其副作用，只执行当前已授权的非秘密动作。将必须交互的步骤交给用户，密码、验证码、Cookie、SID 和 token 只在本机安全输入。动作包含占位符时先核实实际参数。没有后续动作时，依据失败组件说明仍欠缺的条件。
4. 待办完成后重新在线验收。诊断成功要求退出码 0、`code=DOCTOR_READY` 且 `data.overall=ready`。安装器回执先检查 `phase`，再核对退出码 0、`status=ready`、`installation.status=installed` 和 `completion.overall=ready`。升级还须核对活动 CLI 已切换到目标版本。

仅剩 `HANDOFF_AUTOMATION_TO_AGENT` 时，安装器可退出 0，按[晨间日报自动化接力](automation-handoff.md)完成登记和在线验收。在线诊断通过 `data.components.enhancements` 和 `data.next_actions` 返回状态和待办。较旧的 CLI 若不提供 `data.next_actions`，可用 `zy-mail doctor --online --json` 查看 `next_actions` 和 `overall`。

安装或升级失败时保留当前激活版本；先读取 manifest、文件摘要和回滚提示，再决定是否重试。任何
文件校验、Skill 校验、服务注册或在线验收失败都必须停在可恢复状态。

本地 SQLite migration 由待安装的候选 runtime 读取真实数据库后决定路线。目标运行时能安全演进当前
schema 时，安装器在停写快照上完成迁移、校验、切换和健康检查。当前结构不能直接转换时，安装器只
暂存独立目标运行时。安装器返回退出码 10、`status=needs_user_action`、`phase=migration_handoff`、
`completion.overall=needs_action` 和 `installation.status=staged`。旧 `current`、数据库和服务继续
运行，`installation.active_version` 是活动版本，`installation.version` 是候选版本。旧安装器也可能
返回退出码 0 和 `ready`，只要处于 `migration_handoff` 或安装状态为 `staged`，就按迁移交接处理。
安装器会校验 versioned runtime 的 package/CLI entry 身份，不复用同版本的不同内容。

辅助迁移交接位于安装器回执的 `migration.migration_handoff`，在线更新回执中位于 `data.migration_handoff`。读取交接中经核验的 `guide_path`、`target_cli` 和 `handoff_path`。所有迁移命令均由 Node 执行该目标 CLI。

1. 依次执行 `migration inspect --handoff <handoff_path>`、`migration prepare --handoff <handoff_path>`、`migration status --handoff <handoff_path>`。核对原版本、目标版本、对账计数、quarantine、阻断项和切换影响。
2. 演练通过且源仍与快照一致时，向用户展示上一步结果，等待用户明确确认本次切换。`acceptance_hash` 绑定准备回执，用户确认单独取得。旧版若继续写入，按本次授权执行 `migration refresh --handoff <handoff_path>`，用新交接重新准备并确认。
3. 用户确认后，使用同一准备回执的 `state_path` 和 `acceptance_hash` 执行 `migration apply --handoff <handoff_path> --state <state_path> --confirm <acceptance_hash>`。失败时保留旧库、旧运行时和证据，依原回执处理。未知 migration/checksum 按发行兼容规则恢复，库表和 metadata 交由迁移工具处理。

不同 release line 即使 semver 相同也不代表 migration registry 兼容；遇到未知 migration 时应
取得包含该定义的匹配发行物后从官方安装渠道重试，不能用普通新包或手工 metadata 修改绕过检查。

## 按需补齐附件工具

各版本的用户都在首次确需解析相应附件时准备工具。优先读取缓存中的已有文本。DOCX、XLSX 和 PPTX
使用 Zy-Mail 随包解析能力。独立查阅优先复用宿主已有的文档 Skill 和工具。需要日报签名证据时，
在当前宿主用 `zy-mail attachment text --help --agent-json` 和读取回执判断格式与 run 绑定能力。

1. 只有实际需要的能力缺失才补齐。读取已缓存的 PDF 原件时，`pdf_tool_missing` 指向 `pdftotext`。
   老版本的错误若未细分，在运行 Zy-Mail 的同一环境用 `pdftotext -v` 确认。已有可用工具直接复用，
   已安装但当前进程找不到时，先把可信的工具目录加入该次 CLI 的 `PATH`。
2. 确认工具确实缺失后，沿用当前用户或自动化已有的安装授权和可信软件源，仅补齐所需工具。
   使用已配置的组织受管源或当前系统已用的包管理器。例如 macOS 用 `brew install poppler`，
   Debian/Ubuntu 用 `apt install poppler-utils`，Fedora 用 `dnf install poppler-utils`。
   Windows 可复用组织提供且与架构匹配的 Poppler，已使用 Scoop 的 x64 环境可用 `scoop install poppler`。
   [Homebrew](https://formulae.brew.sh/formula/poppler) · [Debian](https://packages.debian.org/stable/poppler-utils) ·
   [Fedora](https://packages.fedoraproject.org/pkgs/poppler/poppler-utils/) · [Scoop](https://github.com/ScoopInstaller/Main/blob/master/bucket/poppler.json)
3. 在同一环境用 `pdftotext -v` 验证，再沿用原读取请求重试，保留附件 ID、指定页范围、偏移及适用的 run 和证据会话。
   读取仍失败或宿主缺少安装授权、软件源不可用时，保留实际原因并继续处理可用材料。已封存的 run 按原回执交接。

`ocr_required` 表示当前 PDF 或所选页没有可提取文字，空白页也可能返回该状态。
独立查阅确需识别图像内容时，优先复用宿主 PDF/OCR Skill。选用 Tesseract 时，按实际输入检查渲染工具、
`tesseract --version` 和 `tesseract --list-langs`，只补所缺能力和语言数据。
日报签名证据以原 run 的读取回执为准。`ATTACHMENT_TEXT_LOCAL_PARSE_CONFLICT` 和
`ATTACHMENT_LOCAL_PARSE_UNSUPPORTED` 按当前 CLI 或平台支持范围处理，可用已有提取文本或另行独立查阅。
[Tesseract 安装文档](https://tesseract-ocr.github.io/tessdoc/Installation)

## 受管在线升级

- **工作台一键更新（默认推荐）**：Zy-Mail 会在打开工作台及后台定时自动检查新版本。提醒用户直接点击工作台顶部提醒或「系统状态 → 软件更新」中的 **「一键更新」**（或 **「检查更新」** / **「继续更新」**），系统将自动下载验签、安装并重启本地服务，用户无需操作终端命令行。
- **终端 CLI 入口（自动化与排障）**：`zy-mail update status --agent-json` 读取本机状态；`zy-mail update check --agent-json` 查询更新源。若需通过终端执行更新，向用户交付 `zy-mail update apply --candidate <id>`（收到 `UPDATE_CONFIRM_IN_TERMINAL` 时交接给交互终端确认）；也可指引用户直接在工作台点击「一键更新」。渠道、证书、依赖源和访问凭据由设备管理员下发；未接入渠道时联系管理员。
- 已有可续跑作业时，可在工作台点击「继续更新」或按回执用原候选 ID 恢复。需要维护者处理 `recovery_required` 时保留 `job_id`、目标版本和错误码。收到 `UPDATE_INSTALL_READY` 后核对 CLI 版本、工作台和在线健康。

## 交接边界

- 浏览器登录和二次验证交给用户完成，Agent 不索要秘密。
- 系统服务管理器缺失时交给用户恢复原生能力，不改用 detached 进程或临时计划。
- 晨间日报计划的复用、回读和登记按[自动化接力](automation-handoff.md)执行。
- 旧配置未知字段和用户数据必须保留；升级不主动清理、迁移或覆盖无关内容。
