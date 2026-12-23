# 小原 Mail 安装契约

> **读者**：执行安装的 Agent 与自动化执行器。人工路径见 [QUICK_START.md](QUICK_START.md)，升级路径见 [UPGRADE.md](UPGRADE.md)，系统功能与使用见 [USER_GUIDE.md](USER_GUIDE.md)，源码开发者使用 [DEVELOPMENT.md](DEVELOPMENT.md)。
> **核验日期**：2026-12-21。本文描述安装**执行契约**，不写死产品版本号；运行时行为以源码和测试为准。

## 完成目标

Agent 交付的是可验证终态，不是“文件已复制”或“服务已注册”。仅当以下条件同时满足，才向用户声明完成：

```text
status=ready
exit_code=0
completion.overall=ready
```

其中 `baseline=ready`、`mailbox=ready`、`policy_ready=true`、`send_ready=true`，所有已选择增强项为 `ready`/`external_ready`；未选择项为合法的 `disabled` 完成终态。`core_ready` 不等于 `send_ready`：只有组织 profile 与收件人策略都就绪后才允许发信。

## 安装来源

正式安装来源是 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/latest) 的 8 个资产：

| 资产 | 用途 |
|---|---|
| `Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg` | macOS 原生 App，拖入「应用程序」 |
| `Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe` | Windows NSIS `currentUser` 安装包（离线版内含 WebView2） |
| `zymail-<version>.tgz` | CLI 与 Skill 包；Linux 的唯一安装路径 |
| `dsh-coremail-<version>.tgz` | DeepSeek Harness 插件包 |
| `SHA256SUMS` | 覆盖上面六个 payload 的摘要清单 |
| `latest.json` | `zymail-release-latest-v1`，更新发现与摘要索引 |

桌面 App 通过首次启动向导收集 **Webmail URL** 与邮箱地址，写入 `policies/product-profile.json`，随后在原生 WKWebView 窗口完成 Coremail 登录和二次验证。桌面端不依赖 Playwright Chromium，也不注册常驻 WebUI 服务。

CLI 与无头环境使用 CLI 包：`zy-mail install --payload-only` 只安装/修复 versioned runtime 与 `zy-mail` wrapper，不注册服务、不 onboard/login、不迁移数据库。CLI 运行时推荐 **Node.js 24 LTS**，最低版本 `22.16.0`；预检须通过真实的 `node:sqlite` 内存数据库探针。

## 确定性状态机

带 JSON 回执的命令以 `schema_version`、`status`、`phase`、`exit_code` 与 `next_actions` 表达状态。`status=needs_user_action` 是正常接力信号，不是失败。

| `exit_code` | 含义 |
|---|---|
| `0` | `status=ready`，或仅剩 `HANDOFF_AUTOMATION_TO_AGENT` 时的 `exit_code=0` 待接力 |
| `20` | 需要用户完成一步（`needs_user_action`） |
| `21` | 可恢复的迁移交接 |
| `22` | 验证失败，保留现场 |
| `23` | 最终验收失败，不得宣称完成 |

常用阶段：`configuration`、`credentials`、`authentication`、`policy`、`enhancements`、`migration_handoff`。`phase` 与 `next_actions` 一起决定下一步；不要只凭阶段名猜命令。

## 非秘密配置

配置按归属分层。Agent 通过 stdin JSON 写白名单字段；首次创建配置时必须同时提供 `name` 和 `email`。

### 用户确认输入

Agent 只写用户明确给出或确认的值：

| 字段 | 类型与边界 | 含义 |
|---|---|---|
| `name` | 非空字符串，最多 200 字符 | 用户姓名 |
| `email` | 有效邮箱，最多 320 字符 | 工作邮箱 |
| `watched_senders` | 字符串数组 | 关注发件人 |
| `watched_keywords` | 字符串数组 | 关注关键词 |
| `obsidian_vault_path` | 用户路径 | 现有 Vault |
| `obsidian_email_dir` | 安全相对路径 | Vault 内邮件目录 |
| `feishu_open_id` | 字符串 | 飞书用户标识 |
| `feishu_mode` | `user` 或 `bot` | 发送身份 |
| `feishu_chat_id` | 字符串，可空 | bot 群聊目标 |
| `automation_enabled` | 布尔值 | 是否启用晨间日报自动化 |

### Agent 生成回执

Agent 回读并验证宿主的晨间日报计划后写入以下字段。

| 字段 | 类型 | 生成依据 |
|---|---|---|
| `automation_provider` | 字符串 | 实际宿主调度器 |
| `automation_daily_id` | 字符串 | 回读验证的日报计划 ID |
| `automation_verified_at` | 带时区 ISO 时间 | 本次回读验证时间 |

### 固定与自动发现

- Coremail Webmail、API 基址、凭据 service 和服务名由发行时生成的 profile 嵌入安装包；原始 YAML 不进入制品。
- `lark-cli` 由安全旧配置、`PATH`、macOS 标准目录自动发现；Agent 不采集可执行路径；未发现时只提供组织批准来源的安装引导（`INSTALL_LARK_CLI`）。
- 晨间日报沿用宿主已有计划的时间与时区；计划 ID 与验证时间由 Agent 回读登记。
- 浏览器组件不匹配等平台依赖问题以 `PLAYWRIGHT_SYSTEM_DEPS_REQUIRED` 交还本机用户处理；`SERVICE_MANAGER_REQUIRED` 表示宿主没有可用的服务管理器。
- 依赖在线安装优先使用 npm registry / 代理准备生产依赖；失败时回退到同版本离线载荷。`node_modules` 由 runtime 携带。

非秘密示例：

```bash
printf '%s\n' '{"name":"示例用户","email":"user@example.invalid","watched_senders":["示例负责人"],"watched_keywords":["架构"],"obsidian_vault_path":"/path/to/vault","obsidian_email_dir":"3-Resources/邮件"}' \
  | zy-mail configure --stdin-json
```

空的可选字段会关闭对应增强项，不删除其他配置。未知字段、秘密形态字段、超限值和不安全路径会被拒绝；写入是原子的并保留备份。

## 交互接力与恢复

- `credentials`：运行 `zy-mail onboard --if-needed`。按提示输入登录密码（存入 macOS Keychain 等系统密钥环）并完成首次 2FA；密码不进入聊天或命令参数。Session 在认证成功后才保存。
- `authentication`：运行 `zy-mail login`，保持认证窗口打开直到终端提示 **Session 已验证保存** 且 Coremail API 验证通过。仅当浏览器被提前关闭或 Session 丢失时才需要重新登录；重新登录无需重复填写已保存的配置。
- `configuration`：运行 `zy-mail onboard --if-needed` 补齐姓名与工作邮箱。
- `policy`：领取单独下发的策略 ZIP 后运行 `zy-mail policy update <zip>`；缺组织 profile 时从 GitHub Releases 重新安装原生安装包并完成首次启动向导。
- `enhancements`：运行 `zy-mail onboard --enhancements` 或把增强项交给 Agent。
- `migration_handoff`：读取交接中的 `target_cli`，按 [UPGRADE.md](UPGRADE.md) 的辅助迁移流程继续。

完成需要本人操作的一步后，重新打开 小原 Mail 原生 App 或运行 `zy-mail doctor --online --json` 复查；已完成的配置会被复用。

## 增强能力闭环

- Obsidian、飞书通知、关键词偏好等可选增强由 `zy-mail onboard --enhancements` 开启。
- 用户确认飞书 `open_id` 与身份模式后，自动发现 `lark-cli`；用户完成 `lark-cli auth login`，安装期间只做有界只读 auth status。
- 晨间日报由宿主 Agent 调度器运行。用户选择自动化后，Agent 按[随包接力流程](../skill/references/automation-handoff.md)复用或创建计划，回读实际计划并通过 `zy-mail configure --stdin-json --agent-json` 登记，然后复验。
- 仅剩 `HANDOFF_AUTOMATION_TO_AGENT` 时允许 `exit_code=0`，整体仍为待接力。
- `HANDOFF_AUTOMATION_TO_AGENT` 未完成时不得标记完成；晨间日报的实际执行由外部 Agent 宿主负责。

## 最终验收单

安装/安装修复的成功 JSON 包含 `schema_version`、`status`、`phase`、`exit_code` 与增量 `completion`：

```json
{
  "schema_version": 1,
  "status": "ready",
  "phase": "verification",
  "exit_code": 0,
  "completion": {
    "overall": "ready",
    "core_ready": true,
    "mailbox": { "status": "ready", "checked_online": true }
  }
}
```

最终只读复核：

```bash
zy-mail --version
zy-mail doctor --online --json
```

在线 doctor 必须返回 `overall=ready` 且进程退出码为 `0`。CLI 文件、Session 文件存在都只是中间证据；只有在线验收单与最新安装结果一致时才结束。

更新发现只读：`zy-mail update check` 或 App 的更新提示读取 GitHub Release 的 `latest.json`，并对照同版 `SHA256SUMS`；不自动下载或安装。下载安装请从 GitHub Releases 获取对应平台的原生安装包。

## 升级

升级与首次安装共用 GitHub Release 资产，不需要卸载旧版本。面向人的简化版本见 [UPGRADE.md](UPGRADE.md)。

### 源版本与升级路径

升级前，候选运行时读取真实数据库并选择路线。`src/db/migrations/supported-upgrade-sources.json` 提供可执行升级策略、目标 schema 和已审阅来源清单；版本号距离不单独决定是否需要桥接。

| 数据库实测结果 | 路径 |
|---|---|
| 目标运行时可直接读取并演进 | 单步升级，完成迁移与健康检查后切换 |
| 可读旧结构，但目标不能直接转换 | 生成 Agent 辅助迁移交接（`migration_handoff`）；旧版本继续运行 |
| 数据库更新、损坏或不可读 | 写入前拒绝，保留旧安装和数据 |

### 升级边界

- 保留 `~/.zymail/` 中的配置、Session、系统凭据、邮件数据库、附件、游标与自动化回执。
- **随包策略只用于首装。** 本机 `~/.zymail/policies/recipient-policy.json` 逐字节保留；更高版本的随包 ZIP 与手动指定的策略包同样遵守此规则。
- 当前收件人策略保留时，可由随包 ZIP 补齐组织邮箱配置。
- 空文件、损坏文件、过期策略同样保留。回执以 `POLICY_INVALID` 或 `POLICY_EXPIRED` 与 `policy_ready: false` 说明需修复，发送保持阻断。
- 单独分发策略包时使用 `zy-mail policy install|update <zip>` 与 `zy-mail policy rollback <version>`。

### 升级失败与回滚

恢复边界以 `write_intent` 为界（先停服 → 持锁 → 写持久升级门禁 → 备份 → 候选库验收 → 数据库/运行时切换 → 只读服务验收 → 接受 → 打开写入）：

- `write_intent` 之前失败：恢复原数据库、runtime、Skill、升级门禁与服务，不丢数据。
- `write_intent` 及之后失败：不自动回滚旧数据库，保持活动数据并进入 `recovery_required`。
- 迁移预检或正式迁移失败：保留旧版本并返回 `error.code`。先运行 `zy-mail migrate --dry-run` 复核，确认后执行 `zy-mail migrate --repair`；未知 migration 或 checksum 不匹配必须 fail closed。
- 任意阶段中断：重新打开 App 或运行 `zy-mail doctor --online --json` 查看真实状态后恢复，不依赖进度文件。

升级窗口与当前支持来源以 [UPGRADE.md](UPGRADE.md) 和 `supported-upgrade-sources.json` 为准。

## 交付面与 Agent 接入

安装完成后，Agent 通过 Skill 调用同一个产品 CLI。DeepSeek Harness 还提供邮件面板和只读状态工具。

macOS 与 Windows 的 小原 Mail App 是产品内容与接入版本的唯一真源。每次启动先校验 App、sidecar 产品包和 `dsh-mail` 版本一致，再静默收敛本机接入：安装或续期指向 App 自带 Node/CLI 的 `zy-mail` wrapper，把已识别宿主的 `zy-mail` Skill 同步到当前 App bundle，并更新已初始化 DSH profile 的 `dsh-mail` 链接与 `cordis.patch.yml`。这些落盘项只是 App bundle 的投影，不会反向采用 `~/.local/share/zy-mail/current` 或其他独立安装。首装和升级都不需要另跑 Skill 命令；替换 App 后重新打开即可。未知的 `zy-mail` 可执行文件不会被覆盖，DSH 插件原有的用户禁用状态会保留。遇到未知 CLI、版本不一致或 DSH profile 正被占用时，邮箱工作台仍可正常打开；App 内状态卡会给出处理方式并支持「重新检查」。App 内嵌 CLI 会拒绝 `install --payload-only` 与 `update apply`，更新只通过替换 App 完成；`zy-mail update check` 保持只读可用。

源码工作区、纯 CLI 环境或排障时可显式运行维护入口：

```bash
node scripts/install-skill.js --zy-mail-root "$PWD" --node-path "$(command -v node)"
```

该入口把 `zy-mail` Skill 同步到已识别的宿主副本，并把 DSH 各 profile 的 `dsh-mail` 链接与 cordis 配置收敛到指定 bundle；DSH 的 Skill 由 `dsh-mail` bundle 提供，不写独立副本。桌面 App 日常路径使用 `--if-needed`，已一致的副本不会重写。宿主需要完整重启后才会加载新版本；磁盘绑定与运行中宿主加载分别验收。

宿主 Agent 之后通过执行 `zy-mail` 命令读邮件、汇总日报与起草回复；**发送一律由你在小原 Mail 原生 App 或一次性受保护审批页里点击批准**，命令行没有任何自我批准路径。

DSH 的插件包名为 `dsh-coremail`，宿主插件实例 ID 为 `dsh-mail`。它从产品运行时提供的 `skill/` 注册 Skill（`servedBy: "bundle"`），安装器不向 DSH 写副本。DSH 插件市场可直接安装 `dsh-coremail`；未检测到原生 App 时按面板提示从 GitHub Releases 下载安装。

## 安全与副作用边界

不得要求用户把密码、验证码、token、cookie、SID 或 Session 粘贴到聊天、命令参数、stdin JSON、日志或工单；`next_actions[].secret=true` 必须交还本机用户。Agent 只采集用户拥有的选择，固定值直接采用产品契约，回执只依据外部回读证据生成。

安装模式只允许发行校验、用户级运行时/PATH/Skill 安装、非秘密配置、localhost health 与只读第三方 auth status。它不得收发或读取邮件、改变已读状态、运行 patrol/daily/backfill、发送飞书、删除 `~/.zymail/`、使用 `sudo`、全局 npm 安装或清理任意路径。

Agent 始终使用产品发布的唯一入口；源码构建命令只属于 [DEVELOPMENT.md](DEVELOPMENT.md)。
