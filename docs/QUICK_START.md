# 📬 小原 Mail 安装与快速上手

> **关于小原 Mail**：面向 Coremail XT5 企业邮箱的本地邮件数据平面（命令行与内部技术名 `zy-mail`）。内置小原 Mail 原生 App（默认界面）与无头审批页、邮件智能巡逻、晨间日报，以及 CLI 与 Skill 两个 Agent 接口。
> 完整安装以安装回执的 `completion.overall=ready` 和 `zy-mail doctor --online --json` 的 `overall=ready` 为准。

---

## 🚀 最省事的用法

到 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/latest) 下载对应平台的原生安装包：

| 平台 | 下载 | 说明 |
|---|---|---|
| macOS（Apple Silicon） | `Zy-Mail-aarch64.dmg` | 拖入「应用程序」后双击启动，桌面展示名为「小原 Mail」 |
| macOS（Intel） | `Zy-Mail-x64.dmg` | 同上 |
| Windows | `Zy-Mail-x64-setup.exe` | NSIS `currentUser`，零管理员权限，落到 `%LOCALAPPDATA%\小原 Mail` |
| Windows（离线） | `Zy-Mail-x64-offline-setup.exe` | 内含 WebView2，适合纯无外网终端 |
| Linux | `zymail-<version>.tgz` | 没有原生 App，使用 CLI 包（见 §4 命令行） |

- **Windows 首期安装包暂未签名**：若触发 Windows SmartScreen，请点击 **「更多信息」→「仍要运行」**。
- **完整性核对**：`SHA256SUMS` 覆盖四件原生安装包与 `zymail` / `dsh-coremail` 两个 npm 包，`latest.json` 记录同一组摘要。下载完整资产集合后运行 `shasum -a 256 -c SHA256SUMS`。
- **已安装用户**：打开小原 Mail 原生 App 查看更新提示，或终端运行 `zy-mail update check`。更新只做发现，下载安装请回到 GitHub Releases 取对应平台的原生安装包。

### 首次启动向导

1. 打开小原 Mail App，按欢迎页提示填写 **Webmail URL** 与邮箱地址。
2. App 把组织配置写入 `policies/product-profile.json`，然后在原生 WKWebView 窗口里完成 Coremail 登录与二次验证。
3. 登录成功时界面显示 **Session 已验证保存**，Coremail API 验证通过。之后邮件、待办与知识工作区即可使用。

已有 CLI 安装的用户首次启动桌面端时，确认停用旧后台服务后会原地接管本地邮件库（零拷贝，有效 Session 免重登）。

---

## 1. ⚙️ 环境说明

- **桌面 App**：macOS 13+ WKWebView；Windows 使用系统 WebView2（离线安装包已内置）。桌面端不依赖 Playwright，也不需要 Node.js。
- **CLI / Agent**：需要 **Node.js**（推荐 **v24 LTS**，最低 `>= 22.16.0`），并具备可用的 `node:sqlite`。
- Linux 或自行构建 CLI 时，依赖在线安装优先、离线自动回退：联网环境通过 npm 与网络准备生产依赖（`zy-mail install --payload-only`）；网络受限时使用与 CLI 包同版本的离线载荷。

```bash
node -v      # 需要 v22.16.0 或更高
```

---

## 2. 安装 `zy-mail` 命令行

### 从原生 App 安装（推荐）

打开小原 Mail App 后，启动任务会自动把 wrapper 写到用户 `PATH`（macOS 为 `~/.local/bin/zy-mail`，Windows 为 `%APPDATA%\npm\zy-mail.cmd`，常见 zsh / bash / fish 会写入各自配置），并同步已识别宿主的 Skill 与 DSH 插件绑定。新开终端即可使用 `zy-mail`；菜单中的「重新检查本机 AI 接入…」保留为显式重试入口。

### 从 CLI 包安装（Linux / 无头环境）

下载 `zymail-<version>.tgz`，在解压目录执行：

```bash
zy-mail install --payload-only
```

该命令只安装/修复 versioned runtime 与 `zy-mail` wrapper：不注册常驻服务，不 onboard/login，不安装 Chromium，不迁移数据库。

### 配置非秘密项

```bash
zy-mail onboard --if-needed                  # 填写姓名、工作邮箱等
zy-mail onboard --enhancements               # Obsidian 联动、飞书通知、关键词偏好（按需）
zy-mail configure --stdin-json               # 由 Agent 写入用户确认的非秘密值
```

---

## 3. 🔐 邮箱认证与验收

在 App 的登录窗口或终端 `zy-mail login` 中完成 Coremail 认证。登录成功时终端会显示 **Session 已验证保存** 与 Coremail API 验证通过；此时再关闭认证窗口。提前关闭视为认证中断，不会报告完成。

```bash
zy-mail doctor --online --json  # 在线体检，确认 overall=ready、completion.overall=ready
```

- **小原 Mail 原生 App**：默认登录、草稿审阅与批准界面。`zy-mail mail preflight --agent-json` 的 `data.webui.deep_links` 给出 App 唤起入口。
- **无头 / Linux 审批页**：运行 `zy-mail webui` 前台启动仅限本机访问的一次性受保护审批页（默认 **http://127.0.0.1:12345**）；`--no-open` 不自动打开浏览器。`zy-mail webui start|stop|status|uninstall` 等常驻后台服务命令已退役。

### 认证中断了怎么办

```bash
zy-mail login
zy-mail doctor --online --json
```

`zy-mail login` 只负责邮箱认证；重新打开小原 Mail 原生 App 或运行 `zy-mail doctor --online --json` 即可查看剩余待办。

### 组织策略

内部发行包已在 `policies/` 自带组织 profile 与收件人策略，安装后由 App 自动应用；`zy-mail policy status` 可查看状态（不回显名单）。策略无效或过期时发送会安全停止。单独下发的策略 ZIP 使用：

```bash
zy-mail policy update <zip>
```

---

## 4. 🤖 接入 Agent 宿主（可选）

- **DeepSeek Harness**：安装 `dsh-coremail`（市场包）或使用小原 Mail App；App 启动时会自动把已初始化 profile 的 `dsh-mail` 绑定收敛到自带 bundle。之后完整重启 DSH 使插件与 Skill 重新加载。
- **其他宿主**：小原 Mail App 启动时会把 `zy-mail` Skill 同步到已识别的宿主目录。源码开发或纯 CLI 环境可执行 `node scripts/install-skill.js --zy-mail-root "$PWD" --node-path "$(command -v node)"`。

宿主通过 `zy-mail` CLI 读邮件、汇总日报与起草回复。**发送仍要你在小原 Mail 原生 App 或一次性受保护审批页里点击批准**，命令行没有任何命令能替你批准。

```bash
zy-mail help                    # 命令目录
zy-mail schema draft send       # 单个命令的输入契约与示例
```

接入面划分、参数契约与授权边界见 [USER_GUIDE.md](USER_GUIDE.md) 的「四个接入面」与「CLI 命令参考」。

---

## 5. 💡 常见问题

| 现象 | 处理 |
|---|---|
| `command not found: zy-mail` | 重新打开小原 Mail App 触发自动修复；仍失败时使用菜单中的「重新检查本机 AI 接入…」，然后新开一个终端窗口 |
| App 提示本机 AI 接入需要处理 | 按卡片说明处理冲突或关闭正在占用的 DSH，再点「重新检查」；邮箱工作台不受影响 |
| 认证浏览器被提前关闭 | 重跑 `zy-mail login`，看到「Session 已验证保存」后再关闭 |
| 想知道还差什么 | `zy-mail doctor --online --json`，看 `completion` 段 |
| 安装返回 `needs_user_action` | 这是**正常**的接力信号，按终端或 App 提示完成当前步骤后再复查 |
| 为什么日报没有写进 Obsidian | 日报邮件摘要默认不写 Vault；在 `~/.zymail/config.toml` 的 `[obsidian]` 段开启 `daily_digest = true` |
| 搜索历史邮件是否搜得到 | 搜得到。搜索覆盖发件人、主题、正文与附件摘要，中文短词按相关性排优 |
| 想升级 | 见 [UPGRADE.md](UPGRADE.md)，不要删 `~/.zymail` |

更多问题见 [USER_GUIDE.md](USER_GUIDE.md) 的「常见问题」，完整安装状态机见 [INSTALL.md](INSTALL.md)。
