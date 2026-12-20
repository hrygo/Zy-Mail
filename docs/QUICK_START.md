# 📬 Zy-Mail 安装与快速上手

> **关于 Zy-Mail**：面向 Coremail XT5 企业邮箱的本地邮件数据平面。内置原生 Zy-Mail App（默认界面）与无头审批页、邮件智能巡逻、晨间日报，以及 CLI 与 Skill 两个 Agent 接口。
> 完整安装以安装回执的 `completion.overall=ready` 和 `zy-mail doctor --online --json` 的 `overall=ready` 为准。

---

## 🚀 最省事的用法

- **首次安装（推荐：独立原生桌面端）**：
  - **macOS**：下载签名、公证且离线装订的 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel），拖入「应用程序」双击启动，内置原生 `WKWebView` 登录，无需终端与手工摆放证书。
  - **Windows**：下载 `Zy-Mail-x64-setup.exe`（NSIS `currentUser` 零管理员权限落盘 `%LOCALAPPDATA%\Zy-Mail`；纯无外网终端改用含 WebView2 的 `Zy-Mail-x64-offline-setup.exe`）。首期 Windows 安装包暂未签名，若触发 Windows SmartScreen 提示，请点击 **「更多信息」→「仍要运行」** 放行。
  - **存量 CLI 用户**：首次启动独立桌面端时，确认停用旧后台服务后将原地接管本地邮件库（零拷贝、有效会话免重登）。
  - **完整性核对**：新线 GitHub Release 的 `SHA256SUMS` 覆盖四件原生安装包与 `zymail` / `dsh-coremail` 两个 npm 包，`latest.json` 记录同一组摘要；下载完整资产集合后运行 `shasum -a 256 -c SHA256SUMS`。
- **已安装用户升级**：直接打开 Zy-Mail 工作台点击左上角版本号在线升级（或终端运行 `zy-mail update check`），无需重新下载安装脚本。

<details>
<summary>运维 / 无头 CLI 脚本安装路径（传统终端方式）</summary>

收到交付目录（含《Zy-Mail 安装步骤》与 `Zy-Mail 根证书.pem`）时，把两份文件放在同一文件夹后，按文档第二步执行对应平台的一条命令即可；若直接收到单文件在线安装脚本，在文件所在目录运行：
- macOS/Linux：`sh ./Zy-Mail-install.sh`
- Windows PowerShell：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1`

</details>

脚本会自动优先复用本机兼容的 Node.js 或按网络延迟从最快镜像下载独立运行环境，匿名取包并验签。若需配置账号或登录邮箱，请按提示完成；中断后重跑同一命令即可续装。安装完成后可按需使用 `zy-mail onboard --enhancements` 设置可选功能。

收到平台压缩包时，完整解压到本机磁盘，再运行包内入口。 [平台压缩包安装](#选项-a-从压缩包安装)

---

## 0. 你要走哪条路？

| 你的情况 | 看哪一节 | 大约耗时 |
|---|---|---|
| 我自己装自己用 | [§2 一键安装](#2-🚀-一键安装二选一) | 5–10 分钟（其中大部分是等你输密码和扫 2FA） |
| 我让 AI 帮我装 | [§2 选项 B](#选项-b🤖-让-ai-agent-协助安装交互协同) | 同上，但你可以只看进度 |
| 我要把邮箱接进 Claude Code / Codex 等 Agent 宿主 | 装完之后看 [§5 接入 Agent 宿主](#5-🤖-接入-agent-宿主可选) | 2 分钟 |
| 我要升级已有安装 | [UPGRADE.md](UPGRADE.md) | 5 分钟 |

---

## 1. ⚙️ 遇到问题再看：环境说明

独立在线脚本会自动准备工具链。使用压缩包时，按安装器的提示准备缺少的组件。

- **运行环境**：已安装 **Node.js**（推荐最新 **v24 LTS**，最低要求 `>= 22.16.0`）。
- **网络环境**：安装器默认**在线安装优先、离线自动回退**。联网环境优先通过 npm 与网络下载依赖和 Chromium 组件（约 130 MB）；若本机无 npm、无法访问 npm registry 或代理受限，安装器会自动回退使用发行包 `packages/` 内自带的完整依赖离线载荷。若完全无法下载 Chromium，可额外获取与本机平台匹配的「Chromium 可选离线包」放到 `packages/` 目录（在线失败时自动回退使用，或用 `./install.sh --chromium=offline` 明确只用离线包）。只能走代理时，可在运行安装器前把 `PLAYWRIGHT_DOWNLOAD_HOST` 指向内网镜像。
- **下载解压**：把分发压缩包解压到本机任意目录（macOS/Linux 是 `.tar.gz`，Windows 是 `.zip`）。
- **Windows 路径**：请把 ZIP 解压到本机磁盘（例如 `C:\Zy-Mail`）。UNC、网络驱动器和 Parallels 共享文件夹不适合运行 npm 安装；检测到后安装器会明确提示复制位置。

安装器提示 Node.js 版本问题时，可检查本机的版本。

```bash
node -v      # 需要 v22.16.0 或更高；不满足就按安装器给出的命令升级
```

---

## 2. 🚀 一键安装（二选一）

### 选项 A 从压缩包安装

使用压缩包时，在解压目录打开终端运行平台入口，按提示完成首次邮箱认证。

- macOS/Linux 用 `./install.sh`。
- Windows 用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1`。

### 选项 B：🤖 让 AI Agent 协助安装（交互协同）

在解压目录下打开 AI 编程助手（Antigravity / Claude Code / Codex 等），直接发送：

> 💬 **“请阅读 `docs/INSTALL.md`，并协助我完成 Zy-Mail 的安装与最终验收。”**

邮箱和工作台就绪后，如果只剩晨间日报待设置，Agent 会展示建议时间并请你选择「现在设置／稍后」。选择稍后也可以打开工作台。

需要机器可读结果时，在支持的命令后追加 `--agent-json`。发送和撤回均由 Agent 生成预览。打开回执中的本机批准链接，核对后在 Zy-Mail UI 批准，再回原会话确认继续。密码、验证码、Cookie、SID 和 token 留在产品控制的入口。

完整安装状态机、退出码与接力规则见 [INSTALL.md](INSTALL.md)。

---

## 3. 🔐 安装过程中的两次本地交互

安装器只在你本人面前做两件事，其余全自动：

1. **保存密码**：在终端向导中输入邮箱密码，存入 macOS Keychain / Linux Secret Service / Windows Credential，**绝不上传明文**。
2. **2FA**：安装器拉起独立浏览器页面，在网页中完成 Coremail 二次验证，Session 自动持久化保活。

> **关闭顺序很重要**：请保持浏览器打开，直到终端依次提示 **Session 已验证保存** 和 Coremail API 验证通过，认证浏览器才会自动关闭。提前关闭会被视为认证中断，安装**不会**报告完成。

内部发行包已把 profile 和收件人策略嵌入安装包，不需要额外安装私有 sidecar。安装器自动写入 `~/.zymail/policies/`；`zy-mail policy status` 可查看状态，名单内容不会显示。策略损坏或过期时发送会安全停止，不会静默放行。

---

## 4. 🌐 完成验收与上手

终端显示「安装完成」或「邮箱和工作台已就绪，日报待设置」后，可打开原生 Zy-Mail App。无头/Linux 环境可运行 `zy-mail webui` 启动一次性受保护审批页。完整在线验收查看以下回执。

```bash
zy-mail doctor --online --json  # 在线体检，查看 overall=ready
```

- **🖥️ 原生 Zy-Mail App**：默认登录、草稿审阅与批准界面。`zy-mail mail preflight --agent-json` 的 `data.webui.deep_links` 给出 App 唤起入口；无头/Linux 环境的一次性受保护审批页由 `zy-mail webui` 前台启动（默认 **[http://127.0.0.1:12345](http://127.0.0.1:12345)**）。
  - **今日聚焦 (Today Focus)**：严格分为「今日聚焦」（今日必须决策/到期）、「需要看一眼」（会话新进展与未读 P0）和「持续跟踪」（无截止日待办），彻底告别心智过载。
  - **三合一全局搜索 (`⌘K`)**：跨收发信箱检索，中文短词（如“合同”、“评审”、“方案”）基于发件人/主题/附件/正文加权与词频精准排优，时间下限保障历史老邮件依然搜得到。
  - **写邮件与草稿箱**：「写邮件」用于你本人直接写信、回复、转发，带附件快照与防抖保存；交给 Agent 的代笔信进入「草稿箱」，由你审校后在界面点击放行。
  - **知识面与时间线**：沉淀的复用结论可检索纠错；会话轨迹双向合并收发邮件，正文图片与文档就地安全预览。
- **⌨️ 命令行**：新开终端即可在任意目录使用 `zy-mail`。
- **🤖 Agent**：把 [USER_GUIDE.md](USER_GUIDE.md) 的「快速上手」整段贴给你的 Agent，它就知道该怎么编排巡逻、日报、查询与写邮件。

首次打开工作台，在「上手指南 → 早晨开工」可设置晨间日报。默认每周一至周五 08:00（北京时间），可修改重复方式、时间和时区。在这台电脑上打开已接入 Zy-Mail、支持定时任务的 Agent，像平时聊天一样请它帮你设置，带上页面显示的来源工作台和脱敏邮箱。也可以复制工作台提供的完整消息。Agent 确认任务后，回到工作台点击「检查设置结果」。选择「稍后设置」后，可从「今日聚焦 → 晨间日报 → 定时设置」回来。 [定时日报使用方法](USER_GUIDE.md#设置晨间日报)

随时重访增强项：

```bash
zy-mail onboard --enhancements   # Obsidian 联动、飞书通知、关键词偏好
```

### 认证中断了怎么办

先重新完成认证，再重跑安装入口：

```bash
zy-mail login
./install.sh --no-open          # macOS / Linux
```

```powershell
zy-mail login
.\setup.ps1 -NoOpen             # Windows
```

`zy-mail login` 只负责邮箱认证；后台同步服务注册、启动和 `/api/health` 健康检查仍由安装器继续完成。

### 原生 App 与审批页

原生 Zy-Mail App 是登录、草稿审阅与批准界面；`zy-mail mail preflight --agent-json` 的 `data.webui.deep_links` 给出 `zy-mail://open` 与登录入口。无头/Linux 环境可用 `zy-mail webui` 前台启动仅限本机访问的一次性受保护审批页。

`zy-mail webui start|stop|status|uninstall` 等独立后台服务命令已退役，调用会返回 `WEBUI_SERVICE_RETIRED` 并引导至原生 App；Windows 的 `-InstallWebui` / `-UninstallWebui` 同样返回 `WEBUI_SERVICE_RETIRED`。

---

## 5. 🤖 接入 Agent 宿主（可选）

运行 `./install.sh` 或 `.\setup.ps1` 时，安装器会自动识别本机已安装的 Agent 宿主（Claude Code、Codex、Hermes、OpenClaw 等）并分发 `skill/`；若检测到 DeepSeek Harness（`~/.dsh`），还会自动将 `dsh-mail` 插件挂载并启用到已初始化的 DSH profile 中（重启 DSH 即生效）。

如需在后续新装 Agent 宿主或首次初始化 DSH 后单独补装，执行：

```bash
node scripts/install-skill.js          # 或 make install-skill
```

安装器把 `skill/` 分发到识别到的 Agent 宿主，并同步挂载 `dsh-mail` 插件；任何一步失败都整体回滚，不会留下半份副本。之后 Claude Code、Codex、DeepSeek Harness 等宿主会按 Skill 的指引执行 `zy-mail` 命令读邮件、起草回复；**发送仍要你在原生 Zy-Mail App 或一次性受保护审批页里点击批准**，命令行没有任何命令能替你批准。

命令与参数随时可查，不必让 Agent 去猜：

```bash
zy-mail help                    # 命令目录
zy-mail schema draft send       # 单个命令的输入契约与示例
```

接入面划分、参数契约与授权边界见 [USER_GUIDE.md](USER_GUIDE.md) 的「四个接入面」与「CLI 命令参考」。

---

## 6. 💡 常见问题

| 现象 | 处理 |
|---|---|
| `command not found: zy-mail` | 新开一个终端窗口即可加载 PATH |
| 刚用 `winget` 装完 Node.js 仍找不到 | 关闭当前 PowerShell 重新打开，再运行 `.\setup.ps1` |
| 认证浏览器被提前关闭 | 重跑 `zy-mail login`，看到「Session 已验证保存」后再重跑安装入口 |
| 端口是否健康 | 运行 `zy-mail doctor --online --json`；无头审批页由 `zy-mail webui` 前台启动后，访问该地址的 `/api/health` |
| npm 报 `tarball corrupted` | 多半是路径问题：网络路径、UNC 或 Parallels 共享目录请先复制到本机磁盘；目录已在本机则重新校验发行包的 `SHA256SUMS` |
| 安装返回 `needs_user_action` | 这是**正常**的接力信号，不是失败。按终端打印的“完成闭环”命令做完那一步，重跑同一入口即可 |
| 想知道还差什么 | `zy-mail doctor --online --json`，看 `completion` 段 |
| 为什么日报没有写进 Obsidian | 日报邮件摘要默认不写 Vault（防止笔记堆积）；需要沉淀时在 `~/.zymail/config.toml` 的 `[obsidian]` 段开启 `daily_digest = true` |
| 搜索历史邮件是否搜得到 | 搜得到。搜索覆盖发件人、主题、正文与附件摘要，中文短词按相关性精准排优，时间下限保障历史老邮件可检，索引未就绪时自动降级 |
| 需要卸载 | 卸载 CLI/全局包并移除后台同步服务（`make uninstall` 覆盖开发安装）；要删数据请先备份并自行删除 `~/.zymail` |
| 想升级 | 见 [UPGRADE.md](UPGRADE.md)，不需要卸载旧版本，也不要删 `~/.zymail` |

更多问题见 [USER_GUIDE.md](USER_GUIDE.md) 的「常见问题」。
