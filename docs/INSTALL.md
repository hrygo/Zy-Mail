# Zy-Mail 安装契约

> **读者**：执行安装的 Agent 与自动化执行器。人工路径见 [QUICK_START.md](QUICK_START.md)，升级路径见 [UPGRADE.md](UPGRADE.md)，系统功能与使用见 [USER_GUIDE.md](USER_GUIDE.md)，安装完成后接 Agent 宿主见本文 [交付面与 Agent 接入](#交付面与-agent-接入)，源码开发者使用 [DEVELOPMENT.md](DEVELOPMENT.md)。
> **核验日期**：2026-11-24。本文描述安装**执行契约**，不写死产品版本号；运行时行为以源码和测试为准。

## 完成目标

Agent 交付的是可验证终态，不是“文件已复制”或“服务已注册”。仅当最新一次安装结果同时满足以下条件，才向用户声明完成：

```text
status=ready
exit_code=0
installation.status=installed
completion.overall=ready
```

其中 `baseline=ready`、`mailbox=ready`、`policy_ready=true`、`send_ready=true`，所有已选择增强项为 `ready`/`external_ready`；未选择项为合法的 `disabled` 完成终态。`core_ready` 不等于 `send_ready`：只有完整内部制品应用 profile/策略后才允许发信。

运行时推荐 **Node.js 24 LTS**，最低版本为 `22.16.0`。预检须通过真实的 `node:sqlite` 内存数据库探针。解压发行包的安装器通过用户环境的 npm registry/proxy 安装 `packages/zymail-<version>.tgz` 的生产依赖。npm 不可用或安装失败时，安装器使用 `packages/zymail-<version>-offline.tgz` 内的同版本完整依赖。浏览器自动化仅使用随包 `playwright-core` 绑定的 Chromium，安装器优先验证匹配的本机缓存。 [浏览器获取顺序](#chromium-可选离线包)

> **独立原生桌面端说明**：面向终端用户的独立桌面安装器（macOS 签名公证 `.dmg`、Windows NSIS `currentUser` 常规 `Zy-Mail-x64-setup.exe` / 离线 `Zy-Mail-x64-offline-setup.exe`，首期 Windows 未签名需按 SmartScreen「更多信息 → 仍要运行」放行）内嵌无 Playwright 裁剪载荷（`ZYMAIL_DISABLE_PLAYWRIGHT=1`）并通过原生 WebView 完成 Coremail 登录，完整架构与验证契约见 [specs/design/2026-12-18-native-desktop-first-install-design.md](specs/design/2026-12-18-native-desktop-first-install-design.md)。以下章节继续作为无头 CLI、Agent 自动化安装与运维受管交付的执行契约。

## 受管在线安装

运行发行包里的 `install.sh` 或 `setup.ps1` 时，首次安装和升级都会随活动版本启用包内的更新渠道。安装任务在运行 Zy-Mail 的用户账户下执行，Windows 使用本机磁盘。发行渠道匿名取包，用户无需私服账号、密钥环条目、证书配置、环境变量或 `.npmrc`。

### 独立在线引导与设备策略

从分发方的已验收安装说明领取对应平台命令。公网个人入口、应用包和 DSH 市场首装的默认更新标签为 MegaCube `latest`。开发自验使用显式选择 `dev` 的启动器。企业设备使用 IT 指定的 Folib 入口或软件中心。首次安装与日常更新可执行同一条命令。启动器在一次性目录下载并核对脚本摘要，优先使用已验证的 Node/npm 和 Chromium，按需从获准镜像准备运行时。 [发布与安装旅程](specs/release-install-user-journeys.md)


空白账户的安装器会注册一个通用 Agent Skill。已有支持的 Agent 宿主时，安装器按宿主规则注册。

已有管理员 `updates.json` 时，其渠道、工具链和停用策略优先。受保护策略可为同一渠道、标签、profile 和签名键指定 HTTPS 镜像。受管 HTTP 使用启动器声明的精确源。识别后仍需设备策略的旧版按受管升级入口接入。管理员在下列固定位置部署策略，目录和文件由管理员写入，运行账户只读。

| 平台 | 固定配置位置 |
| --- | --- |
| macOS | `/Library/Application Support/Zy-Mail/updates.json` |
| Linux | `/etc/zy-mail/updates.json` |
| Windows | `%ProgramData%\Zy-Mail\updates.json` |

配置指定 `enabled`、`channel`、`index_tag`、`registry_url` 及制品验签 `trusted_keys`（公钥 ID 到 Ed25519 PEM 的映射）。IT 可成对指定 `node_path` 和 `npm_path` 的绝对路径。两项省略时，启动器准备用户态工具链。公网个人渠道为 `development/latest`，自验为 `development/dev`，企业试点与正式渠道分别为 `production/pilot` 和 `production/stable`。需要企业 CA 或代理时，管理员提供受保护的 `ca_file` 和 `proxy`。私服需要身份时，`credential` 只记录 `service: zy-mail-update` 和 `account`，实际只读凭据由同一运行账户的系统密钥环提供。

受管设备访问受限源时，系统密钥环中的值支持私服签发的 Bearer token。支持 Basic 鉴权的私服可使用 `账号:密码`，账号与 `credential.account` 一致。凭据只发往已核验的 HTTPS 私服及其配置路径，由对应设备管理方下发和轮换。

独立首装安装生产依赖时，先从可匿名读取的公网 npm 镜像中选实测最快的源（npmmirror、npm 官方），都不可达时改用渠道的匿名 HTTPS `dependency_registry_url`；私服缺省或安装失败时使用已验签的离线依赖载荷。需要固定依赖源时，可在运行安装脚本前设置 `ZYMAIL_DEPENDENCY_REGISTRY` 指定 registry。安装器优先复用同一私服的 npm 缓存。独立首装缺少匹配的 Chromium 时，从 `chromium_mirror_url` 或 Playwright 官方下载源获取。受管设备从企业批准的源获取 Chromium。

用户安装包默认包含 `policies/product-profile.json` 和 `policies/recipient-policy.json`。在线开发版在签名制品的离线载荷内携带这两份文件，`protected_recipients` 为空。首装自动应用组织配置与策略，再进入邮箱首配。已有本机收件人策略逐字节保留。

旧制品或本机策略异常时，在线安装会显示「等待组织配置」及适用的补装路径。补齐后在原目录重跑同一脚本，安装器复用已校验的制品。单独发放的策略 ZIP 由解压后发行包内的安装器或已安装的 `zy-mail policy` 命令接收。

本机工具链不可用时，启动器先检查固定版本的受管缓存；需要下载时，对内嵌的公网镜像（npmmirror、阿里云、清华、中科大与 Node.js 官网）并发探测首字节延迟，按最快且可达的顺序下载，全部不可达时回退渠道私服的 `NODE_MIRROR_URL`。归档按固定 SHA-256 校验，镜像只能影响可达性与速度，不能替换制品。缓存路径为 macOS/Linux 的 `~/.local/share/zy-mail/toolchain/` 或 Windows 的 `%LOCALAPPDATA%\ZyMail\toolchain`。管理员下发的 `updates.json` 决定设备受管安装所用的工具链。

macOS / Linux：

```bash
sh ./Zy-Mail-install.sh
```

Windows 请在 PowerShell 中执行《Zy-Mail 安装步骤》中的领取命令。命令按发布回执核对脚本 SHA-256。仅在设备未配置持久执行策略且当前有效策略为 `Restricted` 时，领取命令为执行已校验脚本的子进程指定 `RemoteSigned`。已获设备批准的本地脚本可从所在目录直接启动。

```powershell
powershell.exe -NoProfile -File .\Zy-Mail-install.ps1
```

首次执行与恢复使用同一条命令，也支持 `--help`（Windows 为 `-Help`）查看中文用法说明，原 `--online` 或 `-Online` 参数仍可使用。要求 `AllSigned` 的 Windows 设备由 IT 交付签名的在线启动器、包内两层安装脚本和服务模板，并下发发布者信任。交互模式显示工具链复用、下载进度、验签、依赖准备、浏览器检查和离线回退。安装器通过 `ZYMAIL_INSTALLER_DRIVEN=1` 衔接缺失的账号配置，由本人完成邮箱登录和 2FA。核心安装就绪后，可用 `zy-mail onboard --enhancements` 设置可选功能。 [Windows 脚本交付](../config/windows-allsigned/README.md)

### 一条命令领取

《Zy-Mail 安装步骤》包含 Windows PowerShell 和 macOS / Linux `sh` 命令。命令绑定不可变脚本修订、领取 URL 和 SHA-256。出现脚本摘要或签名错误时，将回执中的错误码交给相应分发方。受企业执行策略管理的设备领取 IT 批准的入口。

发布维护者可由 `node scripts/print-install-command.js --env-file <环境文件> --launcher-receipt <交付回执>` 生成命令。回执来自目标网络的独立读回。为自动化保留单条 JSON 回执时，可对已获准的脚本原件使用 `--json`（Windows 为 `-Json`）。


自动化可加 `--json` 或 `-Json` 获得单条回执。续跑使用原签名索引、目标制品和作业身份，终端显示「继续更新」或「继续安装」。目标运行时能安全读取旧库时直接迁移；不能直接转换时，安装器只发布独立目标运行时并生成停机快照与 Agent 迁移交接，旧版本继续可用。收到 `phase=migration_handoff` 时按回执进入迁移流程；收到 `recovery_required` 时保留回执和任务现场。 [旧数据迁移交接](UPGRADE.md#四agent-辅助迁移)

进程退出码、`status` 和安装完成状态全部为就绪后，引导核对正在运行的 CLI、Skill、原生服务以及实际工作台响应和资源摘要，再返回 `UPDATE_INSTALL_READY`（交互模式下自动在浏览器打开本地工作台）。接入后，工作台在后台检查更新。点击左上角版本号可查看并确认安装，也可通过 `zy-mail update check` 在终端检查。 [受管设备日常升级](UPGRADE.md#受管设备的在线升级)

### 企业 HTTP、软件中心与 DSH

采用 Folib HTTP 的在线设备由 IT 在受保护的 `updates.json` 中设置 `registry_transport=managed-http-readonly`，并下发 `profile_id`、`channel_trusted_keys`、`trust_epoch`、`min_sequence`、`min_app_version` 和 `trust_not_after`。终端匿名读取同一仓库的签名渠道清单与精确制品。制品公钥和清单公钥独立。仅能认证写入、无法安全开放匿名读或缺少冷机依赖的设备走软件中心。软件中心先读回受保护策略 `{"enabled":false}`，按企业可信公钥验签 `release-offline.json`，准备其绑定的同版安装包、Node/npm、Chromium 和离线插件包。

采用 Folib HTTP 读取的设备使用 IT 提供的独立安装命令和工作台更新入口。标准 DSH 插件市场使用分发方已开放的受信 HTTPS 源。市场安装 `dsh-coremail` 时锁定同版 `zymail`，插件复用宿主管理的 Node。按邮件面板提示填写公开身份、使用浏览器登录，并确认「准备并启动」。缺少组织 profile 时，面板从同源签名平台包准备后继续登录。中断后可在同版插件面板继续原作业。

企业软件中心可从同版离线清单交付 `dsh-coremail-<版本>-offline.tgz`。IT 部署停用在线更新的设备策略和受保护的 `offline-install.json`，用户导入插件、重载并确认「准备并启动」，按同版离线投放执行首装或升级。 [DSH 插件说明](../packages/dsh-mail/DEVELOPMENT.md) · [软件中心验签](DEVELOPMENT.md#公网与企业发布作业)

程序部署后，邮箱登录可从工作台接续页、回执中的终端命令或 Windows 开始菜单入口恢复。浏览器认证模式以公开身份、有效会话和本机健康为就绪条件。

## Chromium 可选离线包

内网、离线或代理受限的机器可以额外领取与平台、架构和 Playwright 浏览器修订版匹配的**可选离线包**。该组件单独分发。

| 项 | 说明 |
| --- | --- |
| 文件名 | `zymail-<version>-chromium-<platform>-<arch>.tgz`，例如 macOS arm64 对应后缀 `darwin-arm64`；Windows 也接受 `windows-amd64`，Linux aarch64 也接受 `aarch64` |
| 构建 | 在已装好对应浏览器的机器上执行 `npm run chromium:bundle`（或 `make dist-chromium`），产物在 `chromium-bundles/`，附 `.sha256` 校验文件 |
| 分发 | **不进入主发行包**。单独把该 `.tgz` 复制到安装器旁的 `packages/` 目录即可 |
| 发现 | 安装器自动查找 `packages/`、安装器同目录、`chromium-bundles/`；也支持 `--chromium-package <path>` 或环境变量 `ZYMAIL_CHROMIUM_OFFLINE` 指定任意位置 |
| 校验 | 包内 `chromium-manifest.json` 记录 platform/arch/版本/revision 与逐文件 sha256。先解到暂存目录完整校验，再移入 Playwright 浏览器缓存；平台不符、校验失败或路径越界都不会污染缓存 |

来源选择（`--chromium=<value>` 或环境变量 `ZYMAIL_CHROMIUM_SOURCE`；Windows 为 `.\setup.ps1 -Chromium <value>`）：

| 参数 | 行为 |
| --- | --- |
| `auto`（默认） | 优先复用通过启动检查且匹配当前 Playwright 版本的 Chromium。需要准备 Chromium 时优先联网下载，失败后尝试匹配的离线包。 |
| `download` | 优先复用通过启动检查的 Playwright 缓存，其余情况走在线下载。 |
| `offline` | 优先复用通过启动检查的 Playwright 缓存，其余情况从可选离线包安装。离线包缺失时回执给出放置指引。 |

Windows 另支持 `-ChromiumPackage <path>`。成功回执中的 `browser.source` 标明 `cache`、`offline_bundle` 或 `download`。随包的 `playwright-core` 负责定位和下载对应版本的完整 Chromium。安装和 `doctor` 使用一次性资料目录验证启动。登录和会话刷新使用 `ZYMAIL_HOME/browser-data/` 专用资料目录，由跨进程锁协调。`browser.offline_available` 表示是否发现可用离线包。

## 文档附件工具

新装和升级用户都可在首次确需解析相应附件时补齐工具。DOCX、XLSX 和 PPTX 使用发行包提供的
`mammoth`、`read-excel-file` 及 ZIP/XML 提取。PDF 文本提取使用 Poppler 的 `pdftotext`。
支持安全读取本地原件的平台可将这四种格式的可读内容用作日报证据。Windows 的日报签名入口读取已有提取文本，
普通本地附件查询可解析已缓存的原件。

读取已缓存的 PDF 原件返回 `pdf_tool_missing` 时，先在 Zy-Mail 的运行环境检查现有工具和 `PATH`。
确需安装时，在已有授权内通过受管软件源或系统包管理器补齐 Poppler。运行 `pdftotext -v` 验证后，重试原附件读取。补齐失败时按实际原因记录证据缺口。
扫描 PDF 或图片需要独立查阅时，可用宿主 PDF/OCR Skill 按需准备渲染、OCR 工具与所需语言数据。

## 确定性状态机

在用户发行包根目录执行唯一 Agent 入口：

```bash
./install.sh --agent --json --no-open
```

Windows：

```powershell
.\setup.ps1 -Agent -Json -NoOpen
```

stdout 始终只有一个 JSON 对象，诊断写 stderr。CLI 命令面向 Agent 时追加 `--agent-json`，
安装/命令结果使用 `command-result-v1` 的稳定字段；兼容的 `--json` 文本契约仍保留。
按返回状态推进：

1. `status=needs_user_action`：读取 `phase` 与 `next_actions`，只完成当前动作；人工安装器会安全地接续一次交互，并在子命令退出后重新读取当前状态；
2. 非秘密选择：经 `zy-mail configure --stdin-json` 写入；
3. 密码、第三方认证或 Coremail 2FA：把控制权交还用户；
4. 用户完成后重跑同一安装入口；若人工安装器已自动启动 `zy-mail login`，它会在该命令结束后自动重跑一次当前安装检查；
5. 本地服务健康后执行 `zy-mail doctor --online --json`；
6. 安装回执只有晨间日报待接力时，交付已核验的工作台地址。已有计划线索时核对原计划，保留运行安排。确认没有原计划后，在当前对话给出「现在设置／稍后」及新计划建议。用户已明确授权且节奏确定时，按[随包接力流程](../skill/references/automation-handoff.md)设置、回读并登记；
7. 以新鲜安装 JSON 的 `completion.overall=ready` 结束。

当核心与邮箱均已就绪，且唯一待处理项是 `HANDOFF_AUTOMATION_TO_AGENT`，包内安装器以 `exit_code=0` 返回 `status=needs_user_action`、`completion.overall=needs_action` 和 `automation=needs_action`。人工提示显示「邮箱和工作台已就绪，日报待设置或核对」及本次工作台地址。单文件在线安装入口沿用自身的待接力退出码 `10`。完整验收以计划登记后的实际在线回执为准。

人工安装器在 `~/.zymail/data/automation-reminder.json` 中记录提示次数，累计 10 次后收起重复的接力步骤，工作台和上手指南入口仍可用。人工安装器检查到自动化状态为 `external_ready` 或 `disabled` 时重置计数。机器安装保留原始待办和单条 JSON。`zy-mail doctor --online` 只读检查当前状态，并返回未完成的接力动作。

就绪后的人工提示使用本次安装的工作台地址。打开工作台后进入「上手指南 → 早晨开工」。页面会按登记状态引导设置新任务或核对原任务。把页面提供的消息发到常用 Agent 的聊天框，也可以用自己的话并带上页面显示的来源工作台和脱敏邮箱。等 Agent 确认后，回到工作台点「检查设置结果」。选择「稍后设置」即可进入工作台，也可从「今日聚焦 → 晨间日报 → 定时设置」回来。使用 `--no-open`（Windows 为 `-NoOpen`）时，可以手动访问回执中的工作台地址。

发行包包含 `release-manifest.json` 与每文件 SHA-256。安装器会在激活运行时和 Skill
副本前校验清单，并为 versioned runtime 记录 package/CLI entry 身份；升级失败时按 receipt
回滚，保留配置、数据库、附件、线程、游标和外部自动化回执。

核心与增强项分别读取：`completion.core_ready` 只代表 CLI、Skill、Playwright、在线 Session 和持久后台同步服务；`completion.enhancements_ready` 代表用户选择的增强项。核心就绪但增强项待处理时，继续完成已选增强项，不得把核心重新描述为失败。

稳定退出码：

| 退出码 | 状态 | Agent 下一步 |
|---:|---|---|
| `0` | `ready`；或仅剩自动化接力的非阻塞安装结果 | 完整 `ready` 结果可结束；自动化接力仍需转交宿主 Agent |
| `10` | `needs_user_action`（必需项或其他增强项） | 执行或转交 `next_actions`，再从唯一入口恢复 |
| `20` | 预检失败 | 修复 Node/npm 先决条件后重试 |
| `21` | 程序安装失败 | 报告 `error.code`，停止认证流程 |
| `22` | WebUI/service health 失败 | 报告日志；安装器已执行适用的回滚 |
| `23` | 最终验证失败 | 保留现场，报告检查项，不宣称完成 |

## 非秘密配置

配置按归属分层。Agent 通过 stdin JSON 写白名单字段；首次创建配置时必须同时提供 `name` 和 `email`。

### 用户确认输入

Agent 只写用户明确给出或确认的值：

| 字段 | 类型与边界 | 含义 |
|---|---|---|
| `name` | 非空字符串，最多 200 字符 | 用户姓名（一般是中文） |
| `email` | 有效邮箱，最多 320 字符 | 工作邮箱 |
| `watched_senders` | 字符串数组，最多 100 项/项 200 字符 | 关注发件人 |
| `watched_keywords` | 同上 | 关注关键词 |
| `obsidian_vault_path` | 无控制字符的用户路径 | 现有 Vault |
| `obsidian_email_dir` | 用户选择的安全相对路径，不含 `..` | Vault 内邮件目录 |
| `feishu_open_id` | 字符串 | 飞书用户标识 |
| `feishu_mode` | `user` 或 `bot` | 发送身份 |
| `feishu_chat_id` | 字符串，可空 | bot 群聊目标 |
| `automation_enabled` | 布尔值 | 用户是否启用晨间日报自动化 |

### Agent 生成回执

Agent 回读并验证宿主的晨间日报计划后写入以下字段。

| 字段 | 类型与边界 | 生成依据 |
|---|---|---|
| `automation_provider` | 字符串 | 实际宿主调度器 |
| `automation_daily_id` | 字符串 | 回读验证的日报计划 ID |
| `automation_verified_at` | 带时区 ISO 时间 | 本次回读验证时间 |

### 固定与自动发现

- Coremail Webmail、API 基址、凭据 service 和服务名由内部制品构建时从 Git 排除的 `config/internal-release.yaml` 读取，并作为生成的 profile 嵌入用户安装包；原始 YAML 不进入制品。
- account 默认由用户邮箱派生；现有高级兼容 account 可继续使用，真实 profile 不进入 Git 仓库。
- `lark-cli` 从安全旧配置、`PATH`、macOS 标准目录自动发现；Agent 不采集可执行路径。
- 晨间日报沿用宿主已有计划的时间与时区。安装向导为新计划建议时间，计划 ID 与验证时间由 Agent 回读登记。

用户输入示例只包含非秘密值：

```bash
printf '%s\n' '{"name":"示例用户","email":"user@example.invalid","watched_senders":["示例负责人"],"watched_keywords":["架构"],"obsidian_vault_path":"/path/to/vault","obsidian_email_dir":"3-Resources/邮件"}' \
  | zy-mail configure --stdin-json
```

空的可选字段会关闭对应增强项，不删除其他配置。未知字段、秘密形态字段、超限值和不安全路径会被拒绝；写入是原子的并保留备份。

## 内部单一制品的 profile 与收件人策略

内部维护者在 Git 排除的 `config/internal-release.yaml` 中填写组织 profile。`protected_recipients` 缺省为空。执行 `make dist` 时，构建器只读取白名单字段，生成并嵌入 `policies/product-profile.json` 与 `policies/recipient-policy.json`：

```text
发行包/
├── install.sh 或 setup.ps1
├── packages/zymail-<version>.tgz
└── policies/
    ├── product-profile.json
    └── recipient-policy.json
```

用户直接运行：

```bash
./install.sh --agent --json --no-open
zy-mail policy status
```

安装器会自动应用完整制品中的 profile/策略到 `~/.zymail/policies/`，保留版本历史并支持原子升级/回滚；不再需要另行生成、携带或指定私有 sidecar。原始 YAML、密码、Session、token 不进入 npm 包、源码包或 Git。GitHub Actions 若用于公共源码验证，不会读取本机 YAML；内部发行应从已配置 YAML 的受控工作目录执行 `make dist`。

## 升级

升级与首次安装使用同一个入口，不需要卸载旧版本，也不需要清理旧目录。面向人的简化版本见
[UPGRADE.md](UPGRADE.md)。

### 源版本与升级路径

升级前，目标安装器读取真实数据库并选择路线。`src/db/migrations/supported-upgrade-sources.json` 仍提供签名发行策略、目标 schema 和已审阅来源清单；版本号距离不单独决定是否需要桥接。

| 数据库实测结果 | 路径 |
|---|---|
| 目标运行时可直接读取并演进 | 单步安装最新用户包，完成迁移与健康检查后切换 |
| 可读旧结构，但目标不能直接转换 | 安装目标运行时并生成 Agent 辅助迁移交接；旧版本继续运行 |
| 数据库更新、损坏或不可读 | 写入前拒绝，保留旧安装和数据 |

跨多个 minor 不要求补装中间版本。辅助迁移交接包含只读数据库快照、资源清单、目标运行时、目标 CLI 和迁移指南。Agent 使用交接中的 `target_cli` 执行 `migration inspect`、`prepare`、`refresh`、`apply`，完成隔离演练和受控切换；此时活动 `zy-mail` 仍指向旧版。`apply` 在开放写入前失败时恢复旧数据库、旧运行时和旧服务，开放写入后保留迁移数据并报告服务恢复状态。

### 升级步骤

1. 解压新版本用户包到本机磁盘目录；Windows 不得位于 UNC、网络驱动器或 Parallels 共享路径。
2. 确认 Node.js `>= 22.16.0`（`node -v`）且 npm registry/proxy 可达；否则安装会在程序安装阶段失败并保留现场。
3. 在解压目录运行唯一 Agent 入口 `./install.sh --agent --json --no-open`（Windows 为 `.\setup.ps1 -Agent -Json -NoOpen`）。
4. 按返回的 `phase` 与 `next_actions` 接力。若为 `migration_handoff`，读取 `migration.migration_handoff` 并按[辅助迁移](UPGRADE.md#四agent-辅助迁移)继续，目标运行时处于 `staged`。配置或登录完成后重跑同一安装入口。
5. 核对活动 CLI 已切换到目标版本，再运行 `zy-mail doctor --online --json`，要求退出码 0 且 `overall=ready`。

### 升级边界

- 新运行时写入独立版本目录，由候选 runtime 执行只读迁移预检；预检与正式迁移都通过后才切换 wrapper、`current` 与后台服务，失败保留旧 runtime、旧服务与旧版本。
- 保留 `~/.zymail/` 中的配置、Session、系统凭据、邮件数据库、附件、游标与自动化回执。
- 不移动、不改写、不删除既有邮件、附件、Obsidian 笔记与 legacy 路径。
- **随包策略只用于首装。** 安装器逐字节保留本机 `~/.zymail/policies/recipient-policy.json`。更高版本的随包 ZIP、手动指定包内 ZIP 和 `--replace-policy` 均遵守此规则。已有旧版名单优先迁移。
- 当前收件人策略保留时，安装器可从随包 ZIP 补齐组织邮箱配置。回执中 `profile_installed_from_package: true` 表示 profile 已补齐。
- 空文件、损坏文件、过期策略及其现有记录也会保留。回执用 `POLICY_INVALID` 或 `POLICY_EXPIRED` 和 `policy_ready: false` 说明需修复，发送保持阻断。

### 升级失败与回滚

恢复边界以 `write_intent` 为界（先停服 → 持锁 → 写持久升级门禁 → 备份 → 候选库验收 → 数据库/运行时切换 → 只读服务验收 → 接受 → 打开写入）：

- `write_intent` 之前失败：配套恢复原数据库、runtime、Skill、升级门禁与服务，不丢数据；重跑同一入口继续。
- `write_intent` 及之后失败：不自动回滚旧数据库（写入开关与日志无法原子提交），保持活动数据并进入 `recovery_required`，按诊断提示处理；绝不恢复旧投递记录后自动重发。
- 迁移预检或正式迁移失败：保留旧版本并返回 `error.code`。先运行 `zy-mail migrate --dry-run` 复核，确认后执行 `zy-mail migrate --repair`；未知 migration 或 checksum 不匹配必须 fail closed，取得匹配发行物后从官方入口重试，不得手工改表、改 checksum 或改 `current` 链接。
- 服务注册或 health 失败：安装器把 `current` 回滚到 `previous` 并重启旧服务，返回退出码 `22`。
- 任意阶段中断：重跑同一入口，安装器按真实文件、凭据、Session 与服务状态恢复，不依赖进度文件。
- 旧手工 Runbook 只作维护工具，不再是用户升级必经步骤；用户侧统一走一键入口。

### 私有策略包

- 完整内部制品的用户包已自带策略 sidecar，正常升级无需额外操作。
- 单独分发策略包时，将其放入发行包根目录或 `packages/` 目录，或显式指定 `./install.sh --policy-package /path/to/zymail-private-policy-<version>.zip`；安装后也可用 `zy-mail policy install|update <zip>` 与 `zy-mail policy rollback <version>` 管理。
- 更新或修复已有策略时，使用分发方单独下发的 ZIP。安装器要求 ZIP 位于解压目录之外，并同时显式指定 `--policy-package` 与 `--replace-policy`。Windows 使用 `-PolicyPackage` 与 `-ReplacePolicy`。
- 文件名必须是 `zymail-private-policy-<semver>.zip`；显式路径不存在时返回 `POLICY_PACKAGE_UNAVAILABLE`，不会静默回落到内嵌副本。
- 策略版本号必须在名单变化时递增；`zy-mail policy status` 只显示状态、版本与有效期，不回显名单。

## 卸载

- 独立 WebUI 后台服务命令（`zy-mail webui start|stop|status|uninstall`）与 Windows 的 `-InstallWebui` / `-UninstallWebui` 已退役，调用返回 `WEBUI_SERVICE_RETIRED` 并引导至原生 Zy-Mail App。原生 App 是默认审批界面；`zy-mail webui` 仅保留无头/Linux 环境用的一次性受保护审批页。
- 程序本体位于版本目录（macOS/Linux `~/.local/share/zy-mail/versions/`，Windows `%LOCALAPPDATA%\ZyMail\app\versions\`），稳定入口为 `~/.local/bin/zy-mail`；旧版本目录可按需清理，`current` 与 `previous` 链接由安装器维护。
- `~/.zymail/` 保存配置、Session、邮件数据库与附件。删除它等于删除全部本地数据，必须先备份并由用户明确确认，安装器与 Agent 都不得代为执行。

## 交互接力与恢复

Agent 根据 `phase` 执行最小接力：

- `configuration`：向用户确认姓名与邮箱，经 stdin JSON 写入；固定 Coremail 地址无需接力；
- `browser` 返回 `PLAYWRIGHT_BROWSER_INSTALL_REQUIRED` 时可重跑发行包安装器。返回 `PLAYWRIGHT_SYSTEM_DEPS_REQUIRED` 时，用户审核并执行回执 `next_actions[].command` 中的随包 Playwright 命令。需要提权的步骤由用户执行。
- `credentials`：请用户在本机交互终端运行 `zy-mail onboard --if-needed`；该命令会在隐藏输入中保存 Keychain 邮箱密码，并在 Coremail Session 缺失时继续完成浏览器登录和 2FA；
- `authentication`：仅当安装结果的 `phase` 明确为 `authentication`，或此前的 `onboard --if-needed` 在登录/2FA 阶段中断时，才请用户运行 `zy-mail login`；浏览器完成登录后必须等终端显示“Session 已验证保存”和 Coremail API 验证通过，再关闭浏览器；若 `onboard --if-needed` 已完成登录，则无需重复运行；
- `service`：只有原生服务管理器回读 `registered/enabled/active` 且 health 通过才继续；`SERVICE_MANAGER_REQUIRED` 交给用户修复 systemd 用户会话后重跑，不创建 detached/crontab 替代品；Windows 卸载若无法停止、注销或确认任务消失，返回 `SERVICE_UNINSTALL_FAILED`，不报告成功；
- `enhancements`：收集用户选择，写非秘密配置；`INSTALL_LARK_CLI` 引导用户从组织批准的软件源安装并验证 `lark-cli --version`，`AUTHENTICATE_LARK_CLI` 引导 `lark-cli auth login`；
- `enhancements` 中出现 `HANDOFF_AUTOMATION_TO_AGENT` 时，沿用本次安装回执与已确认身份，先核对同一安装和邮箱的现有计划。没有原计划时，Agent 可建议每周一至周五 08:00（`Asia/Shanghai`），并询问「现在设置／稍后」。已获设置授权且节奏确定时直接接续。 [晨间日报自动化接力](../skill/references/automation-handoff.md)
- `verification` 且网络状态 `unknown`：保持现场，稍后重试 `zy-mail doctor --online --json`，不自动打开浏览器。

每次接力后只重跑同一 Agent 安装入口。人工模式中，`zy-mail login` 成功只代表邮箱 Session 已完成，不代表后台同步服务已经注册；必须让安装器继续完成服务与 `/api/health` 验证。不要循环猜测，不要把 `needs_user_action` 误报为安装失败。

本地数据库首次启动会执行版本化、checksum 保护的迁移。升级安装器先把发行包放入隔离的
versioned runtime，记录 package/CLI entry 身份，并让待安装的候选 runtime 自己执行只读
兼容预检；完成必需的认证/配置后，只有候选 runtime 能识别数据库中所有已应用 migration
且 checksum 兼容时，才会在切换 wrapper、`current` 和服务前执行正式迁移。若认证/配置尚未
完成，安装器只做预检并停在 `needs_user_action`，恢复后再执行正式迁移。迁移失败时保留旧
runtime，不把服务切到未完成版本；同版本但内容不同的 runtime 也不会复用。需要本机手工检查时运行
`zy-mail migrate --dry-run`，确认后执行 `zy-mail migrate --repair`。`--repair` 只接受当前
runtime 和已登记的历史 checksum，未知 migration/checksum 仍 fail closed，不提供手工改表或
改 checksum 的入口。正式写入前通过 SQLite 一致性快照生成 WAL-safe backup，不直接复制活动
WAL 主文件。旧 `agent-briefing.json`、`patrol-briefing.json` 和 snapshot 文件只做 legacy/v2
分类，`patrol-state.json` 永久保留供审计，不转换为远端或本地游标。

migration registry 属于 release line 的兼容边界；即使两个发行物的 semver 相同，只要 package
内容或已登记 migration 集合不同，也不得互相覆盖或复用。候选 runtime 遇到未知 migration 时
必须 fail closed 并保留当前版本；应取得包含该 migration 定义的匹配发行物后，从官方安装入口
重试，不能用普通新包绕过检查。

受控工作区升级还会登记 capability gate 与直接升级矩阵，但不会因此自动启用新副作用。v1.9.0 增加工作区导出登记元数据，并以事务方式保留式重建审计事件约束以记录受控 mutation；不会移动、改写或删除已有邮件、附件、Obsidian 文件、游标或 legacy 路径，已有审计事件会原样复制。旧库内的 `sensitive` 会在新版工作区 API 中兼容显示为 `confidential`，无需数据重写：
`delivery_coordinator`/`workspace_search` 只做 Shadow 观察，正式 auto-apply、Obsidian Projection、
历史全量 fingerprint 和旧路径 Contract 保持关闭。metadata-first 只登记来源身份；完整
fingerprint 由有预算的后台 job 在独立门禁后执行。遇到容量、兼容观察或校验失败时，保持上一稳定
读取路径并通过 `zy-mail doctor --online --json` 报告状态，不修改邮件业务行、游标或用户文件。

## 增强能力闭环

- 分类：至少一个真实关注发件人或关键词即启用；空数组为 `disabled`。
- Obsidian：使用用户确认的现有 Vault；验收其目录存在、可读写且输出路径位于 Vault 内。
- 飞书：配置用户确认的 `open_id` 与身份模式，自动发现 `lark-cli`；未发现时只提供组织批准来源的安装引导，不猜路径或软件源；用户完成 `lark-cli auth login`，安装期间执行有界只读 auth status。
- 晨间日报由宿主 Agent 调度器运行。后台同步服务负责 Session 心跳与本地缓存同步。

用户选择晨间日报自动化后，Agent 按[随包接力流程](../skill/references/automation-handoff.md)复用或创建计划，回读实际计划并通过 `zy-mail configure --stdin-json --agent-json` 登记，然后复验。计划尚未启用或无法回读时，保持待接力状态。用户关闭自动化时，按同一流程停用原计划并清空日报登记。

邮件巡逻由用户按需触发或自行安排调度，独立于安装和验收。

## 交付面与 Agent 接入

安装完成后，Agent 通过 Skill 调用同一产品 CLI。DeepSeek Harness 还提供邮件面板和只读状态工具。

```bash
node scripts/install-skill.js    # 或 make install-skill
```

安装器把安装目录的 `skill/` 分发到已识别的宿主（Claude Code、Codex 等），任何一步校验失败都整体回滚。宿主 Agent 之后通过执行 `zy-mail` 命令读邮件、汇总日报与起草回复；**发送一律由你在原生 Zy-Mail App 或一次性受保护审批页里点击批准**，命令行没有任何自我批准路径。

入口 profile 归属宿主，且只有一种：`src/platform/skills/hosts.js` 为每个宿主声明 `cli`，`--profile` 只接受 `cli`，其他值直接失败——不存在第二套能力面。DSH 同样声明为 `cli`，但由 bundle 提供（`servedBy: "bundle"`）：它的 Skill 由 `dsh-mail` 插件在运行时从安装目录的 `skill/` 注册，安装器不向 DSH 写副本。

### DeepSeek Harness：安装 dsh-mail 插件

DSH 的状态工具、工作台入口胶囊、设置面板与 Skill 由发行包自带的 `dsh-mail` 插件提供（其 npm / 插件市场包名及前端模块 ID 为 `dsh-coremail`，宿主插件实例 ID、目录与 profile 挂载键保持 `dsh-mail`）。插件随安装落在：

```
<Zy-Mail 安装目录>/node_modules/zymail/packages/dsh-mail
```

macOS/Linux 的普通安装即 `~/.local/share/zy-mail/current/node_modules/zymail/packages/dsh-mail`。

**1. 自动识别与安装（默认）及手动维护（profile 级）**

运行 `./install.sh`、`.\setup.ps1` 或 `node scripts/install-skill.js` 时，安装器探测 `$DSH_HOME`（默认 `~/.dsh`）下已初始化的 profiles，将 `<profile>/node_modules/dsh-mail` 链接至稳定运行态目录，同步 `package.json` 的 `dependencies` 与 `dsh.profile.bundles`，并在 `cordis.patch.yml` 中写入 `zyMailRoot` 和 `nodePath`。安装器只迁离能验证发行归属的旧 Skill 副本。手工维护的同名目录和外部链接由用户管理。

若需在 DSH 会话内通过 `plugin_manager` 手动安装或重新启用，也可执行：

```
plugin_manager action=install_bundle target=<上面的绝对路径>
plugin_manager action=set_plugin target=include:dsh-mail enabled=true
```

插件默认启用，升级保留用户的显式禁用设置。启用后，输入框工具栏显示「邮件」分体胶囊，可打开面板和工作台。Agent 通过 `zymail_status` 读取状态，通过产品 CLI 执行邮件任务。

**2. 配好仅有的两个例外**

安装器会自动把稳定运行态路径与当前 Node 写入 profile 的 `cordis.patch.yml`，且插件在未显式配置时也会自动回退探测标准安装目录、已安装 CLI wrapper 以及常见 Node 路径（如 `/opt/homebrew/bin/node`、`/usr/local/bin/node`、mise/volta 等）。仅在自定义非标准位置且未走安装器时需要手动配置：

| 键 | 何时需要 | 校验 |
| --- | --- | --- |
| `zyMailRoot` | 插件不在安装目录内（拷到别处、解 tarball） | 必须含 `package.json`（`name: zymail`）、`bin/` CLI 入口与 `skill/` 目录 |
| `nodePath` | `PATH` 上没有 `node`（例如 DSH 从图形界面启动） | 必须可执行，且满足产品声明的 `engines.node`（`>=22.16.0`） |

配置值不通过校验时插件报错，不会用空 command 或猜出的路径把错误推到下游进程。其他配置键不受支持，也不会限制 CLI 写入；状态中的 `CONFIG_UNSUPPORTED_FIELDS` 提醒检查旧配置。

**3. 验收**

1. 完整重启 DSH 后，检查目标 profile 的磁盘绑定，打开「邮件」面板，再调用 `zymail_status`。通过 `runtime.state=ready` 和 `root_source`、`node_source` 核对产品根与 Node。
2. 在当前 Agent 会话核对 `skill.effective=true`、`skill.entry_profile=cli` 和 `skill.in_sync=true`。同步检查覆盖获胜 Skill 的入口、参考和资产。`false` 表示有缺失或差异，`null` 表示宿主无法观测实际资源。按状态核查实际来源和遮蔽情况。
3. 在 Agent 的命令环境运行 `zy-mail capabilities --agent-json`（或使用 Skill 指定的 `DSH_ZYMAIL_NODE` 和 `DSH_ZYMAIL_CLI`），核对实际 CLI 与目标安装。`agent_cli.state=unverified` 时保留待验，`agent_cli.host_path` 描述的是插件宿主环境。

从邮件面板升级后收到迁移交接时，把面板提供的原作业 `handoff.json` 交给 Agent。按[迁移交接流程](../skill/references/install-and-recovery.md)核验目标 CLI、准备回执和用户确认。旧回执无法定位入口时，从发起升级的标准入口恢复原作业。

**4. 排障**

| 现象 | 含义与处理 |
| --- | --- |
| `SETUP_REQUIRED` + `next_actions` 含 `RUN_ZYMAIL_SETUP` | 找不到 Zy-Mail：按上面的位置安装插件，或设 `zyMailRoot` |
| `SETUP_REQUIRED` + `SET_ZYMAIL_NODE` | `PATH` 上没有 `node`：设 `nodePath` 为终端里 `which node` 的结果 |
| `NODE_VERSION_UNSUPPORTED` | `node` 版本低于产品要求：换 Node 或设 `nodePath`，不要改产品 |
| `NODE_SQLITE_MISSING` / `NODE_SQLITE_UNAVAILABLE` | 该 Node 不能加载 `node:sqlite`：换官方 Node 22 LTS 及以上 |
| `agent_cli.host_path=missing` / `different_runtime` | 在 Agent 的命令环境检查 PATH，使 `zy-mail` 指向所选运行时 |
| `CONFIG_UNSUPPORTED_FIELDS` | 检查并手动移除不再支持的宿主配置键；这些键不限制 CLI 写入 |
| `skill.effective=false` | 按 `CHECK_SKILL_CONFLICT` 核查当前会话选中的 Skill 及同名来源 |
| `skill.in_sync=false` 或 `null` | 核对实际资源根、参考与资产。已知来源的私有副本由其维护者决定如何更新 |

**5. 卸载**

```
plugin_manager action=remove_bundle target=dsh-mail
```

它只改 DSH 的 profile，不动 Zy-Mail 安装与其数据。

### 从源码检出安装插件

在 Zy-Mail 检出里把 `packages/dsh-mail` 目录作为目标即可，零配置，改动即时生效：

```
plugin_manager action=install_bundle target=<检出>/packages/dsh-mail
```

这种安装是目录链接（profile 的 `node_modules/dsh-mail` 指向该目录），**目录一旦移动或删除，插件立即失效**，要重新安装。

## 最终验收单

安装器的成功 JSON 包含稳定字段与增量 `completion`：

```json
{
  "schema_version": 1,
  "status": "ready",
  "phase": "verification",
  "exit_code": 0,
  "completion": {
    "overall": "ready",
    "core_ready": true,
    "enhancements_ready": true,
    "baseline": { "status": "ready" },
    "mailbox": { "status": "ready", "checked_online": true },
    "enhancements": [
      { "id": "classification", "status": "disabled" },
      { "id": "obsidian", "status": "ready" },
      { "id": "feishu", "status": "disabled" },
      { "id": "automation", "status": "external_ready" }
    ]
  }
}
```

最终只读复核：

```bash
zy-mail --version
zy-mail doctor --online --json
```

### Windows 安装闭环与故障恢复

Windows `setup.ps1` 会在检查 `node`/`npm` 前合并当前进程、用户和系统 PATH。刚通过 `winget` 安装 Node.js 后若当前窗口仍找不到命令，请关闭 PowerShell、重新打开，再运行 `.\setup.ps1 -NoOpen`（命令前的空格请删除）。安装目录必须位于本机磁盘；UNC、网络驱动器和 Parallels 共享路径会在 npm 执行前以 `WINDOWS_UNC_PATH_UNSUPPORTED` 拒绝，并提示复制到例如 `C:\Zy-Mail` 的本地目录。

人工安装在认证或其他非秘密步骤中断时，会打印按阶段生成的“完成闭环”命令。典型认证恢复序列为：

```powershell
zy-mail login
.\setup.ps1 -NoOpen
zy-mail doctor --online
```

安装完整就绪时，安装器会引导打开原生 Zy-Mail App，可用 `zy-mail mail preflight --agent-json` 查看 `data.webui.deep_links`。无头/Linux 环境可运行 `zy-mail webui` 前台启动一次性受保护审批页（`--no-open` 可关闭自动打开浏览器）。`zy-mail webui start|stop|status|uninstall` 等独立后台服务命令已退役；`zy-mail webui uninstall` 不再移除服务。若 npm 原始输出为 `tarball corrupted`，Windows 安装器会同时给出路径检查和 `SHA256SUMS` 校验建议。

在线 doctor 必须返回 `overall=ready` 且进程退出码为 `0`。CLI 文件、服务定义或 Session 文件存在都只是中间证据；只有在线验收单与最新安装结果一致时才结束。

系统服务证据必须同时包含 `registered=true`、`enabled=true`、`active=true`、`healthy=true`。launchd 使用 `launchctl print` 回读，systemd 使用 `is-enabled` 与 `is-active`，Windows Task Scheduler 回读任务存在、Enabled 与 Running 状态；只有端口健康而没有持久管理器状态不算完成。

## 安全与副作用边界

不得要求用户把密码、验证码、token、cookie、SID 或 Session 粘贴到聊天、命令参数、stdin JSON、日志或工单；`next_actions[].secret=true` 必须交还本机用户。Agent 只采集用户拥有的选择，固定值直接采用产品契约，回执只依据外部回读证据生成。

安装模式只允许发行校验、用户级运行时/PATH/Skill 安装、非秘密配置、Chromium 准备、服务管理、localhost health、只读 Session ping 和只读第三方 auth status。它不得收发或读取邮件、改变已读状态、运行 patrol/daily/backfill、发送飞书、部署 Obsidian、删除 `~/.zymail/`、使用 `sudo`、全局 npm 安装或清理任意路径。

Agent 始终使用发行包的唯一 Agent 入口；源码构建命令只属于 [DEVELOPMENT.md](DEVELOPMENT.md)。
