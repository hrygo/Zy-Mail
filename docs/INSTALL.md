# 小原 Mail 安装契约

> **读者**：执行安装的 Agent 与自动化执行器。人工路径见 [QUICK_START.md](QUICK_START.md)，升级路径见 [UPGRADE.md](UPGRADE.md)，系统功能与使用见 [USER_GUIDE.md](USER_GUIDE.md)，源码开发者使用 [DEVELOPMENT.md](DEVELOPMENT.md)。
> **核验日期**：2026-12-22。本文描述安装**执行契约**，不写死产品版本号；运行时行为以源码和测试为准。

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
| `Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg` | 小原 Mail 原生 App（macOS），拖入「应用程序」 |
| `Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe` | 小原 Mail 原生 App（Windows NSIS `currentUser`，离线版内含 WebView2） |
| `zymail-<version>.tgz` | `zy-mail` CLI 与 Skill 包；Linux 的唯一安装路径 |
| `dsh-coremail-<version>.tgz` | DeepSeek Harness 插件包 |
| `SHA256SUMS` | 覆盖上面六个 payload 的摘要清单 |
| `latest.json` | `zymail-release-latest-v1`，更新发现与摘要索引 |

桌面 App 通过首次启动向导收集 **Webmail URL** 与邮箱地址，写入 `policies/product-profile.json`，随后在原生 WKWebView 窗口完成 Coremail 登录和二次验证。桌面端不依赖 Playwright Chromium，也不注册常驻 WebUI 服务。

CLI 与无头环境使用 CLI 包：`zy-mail install --payload-only` 只安装/修复 versioned runtime 与 `zy-mail` wrapper，不注册服务、不 onboard/login、不迁移数据库。

## 失败与恢复边界

- `write_intent` 及之后失败：不自动回滚旧数据库，保持活动数据并进入 `recovery_required`。
- 迁移预检或正式迁移失败：保留旧版本并返回 `error.code`。先运行 `zy-mail migrate --dry-run` 复核，确认后执行 `zy-mail migrate --repair`；未知 migration 或 checksum 不匹配必须 fail closed。
- 任意阶段中断：重新打开小原 Mail App 或运行 `zy-mail doctor --online --json` 查看真实状态后恢复，不依赖进度文件。

升级窗口与当前支持来源以 [UPGRADE.md](UPGRADE.md) 和 `supported-upgrade-sources.json` 为准。

## 交付面与 Agent 接入

安装完成后，Agent 通过 Skill 调用同一个产品 CLI。DeepSeek Harness 还提供邮件面板和只读状态工具。

macOS 与 Windows 的小原 Mail 原生 App 是产品内容与接入版本的唯一真源。每次启动先校验 App、sidecar 产品包和 `dsh-mail` 版本一致，再静默收敛本机接入：安装或续期指向 App 自带 Node/CLI 的 `zy-mail` wrapper，把已识别宿主的 `zy-mail` Skill 同步到当前 App bundle，并更新已初始化 DSH profile 的 `dsh-mail` 链接与 `cordis.patch.yml`。这些落盘项只是 App bundle 的投影，不会反向采用 `~/.local/share/zy-mail/current` 或其他独立安装。首装和升级都不需要另跑 Skill 命令；替换 App 后重新打开即可。未知的 `zy-mail` 可执行文件不会被覆盖，DSH 插件原有的用户禁用状态会保留。遇到未知 CLI、版本不一致或 DSH profile 正被占用时，邮箱工作台仍可正常打开；App 内状态卡会给出处理方式并支持「重新检查」。App 内嵌 CLI 会拒绝 `install --payload-only` 与 `update apply`，更新只通过替换 App 完成；`zy-mail update check` 保持只读可用。

源码工作区、纯 CLI 环境或排障时可显式运行维护入口：

```bash
node scripts/install-skill.js --zy-mail-root "$PWD" --node-path "$(command -v node)"
```

该入口把 `zy-mail` Skill 同步到已识别的宿主副本，并把 DSH 各 profile 的 `dsh-mail` 链接与 cordis 配置收敛到指定 bundle；DSH 的 Skill 由 `dsh-mail` bundle 提供，不写独立副本。桌面 App 日常路径使用 `--if-needed`，已一致的副本不会重写。宿主需要完整重启后才会加载新版本；磁盘绑定与运行中宿主加载分别验收。

宿主 Agent 之后通过执行 `zy-mail` 命令读邮件、汇总日报与起草回复；**发送一律由你在小原 Mail 原生 App 或一次性受保护审批页里点击批准**，命令行没有任何自我批准路径。

DSH 的插件包名为 `dsh-coremail`，宿主插件实例 ID 为 `dsh-mail`。它从产品运行时提供的 `skill/` 注册 Skill（`servedBy: "bundle"`），安装器不向 DSH 写副本。DSH 插件市场可直接安装 `dsh-coremail`；未检测到小原 Mail 原生 App 时按面板提示从 GitHub Releases 下载安装。

## 安全与副作用边界

不得要求用户把密码、验证码、token、cookie、SID 或 Session 粘贴到聊天、命令参数、stdin JSON、日志或工单；`next_actions[].secret=true` 必须交还本机用户。Agent 只采集用户拥有的选择，固定值直接采用产品契约，回执只依据外部回读证据生成。

安装模式只允许发行校验、用户级运行时/PATH/Skill 安装、非秘密配置、localhost health 与只读第三方 auth status。它不得收发或读取邮件、改变已读状态、运行 patrol/daily/backfill、发送飞书、删除 `~/.zymail/`、使用 `sudo`、全局 npm 安装或清理任意路径。

Agent 始终使用产品发布的唯一入口；源码构建命令只属于 [DEVELOPMENT.md](DEVELOPMENT.md)。
