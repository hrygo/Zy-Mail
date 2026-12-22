# 小原 Mail

**小原 Mail**（CLI 与内部技术名 `zy-mail`）是面向 Coremail XT5 企业邮箱的单用户本地工作台，支持 macOS、Linux 和 Windows。你可以跨收件箱和发件箱找邮件、按会话查看往来、跟进有来源的待办，并在同一个工作台写信、回复和转发。接入 Codex、Claude Code 等外部 Agent 后，还可以用自然语言查邮件、整理日报和起草回复。

[安装与启动](#安装与启动) · [日常使用](#日常使用) · [DeepSeek Harness 插件](#deepseek-harness-插件) · [源码开发](#源码开发)

## 安装与启动

到 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/latest) 下载对应平台的原生安装包：macOS 用 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel），拖入「应用程序」后双击启动；Windows 用 `Zy-Mail-x64-setup.exe`（离线环境用 `Zy-Mail-x64-offline-setup.exe`，首期未签名，SmartScreen 选「更多信息 → 仍要运行」）；Linux 使用 `zymail-<version>.tgz` CLI 包。

首次启动向导会请你填写 Webmail URL 与邮箱地址，随后在原生 WKWebView 窗口完成 Coremail 登录和二次验证。桌面端不依赖 Playwright，也不注册后台服务。已有 CLI 安装的用户首次启动时原地接管本地邮件库。 [安装与恢复](docs/INSTALL.md)

App 自带 bundle 是唯一真源。App 启动时会先核对版本，再静默安装或续期 `zy-mail` 命令行入口，并把已识别宿主的 Skill 与 DSH `dsh-mail` 绑定收敛到该 bundle。新开终端后运行：

```sh
zy-mail doctor --online --json  # 完成验收时检查 overall=ready
zy-mail mail preflight --agent-json  # 查看原生 App 状态与 data.webui.deep_links
```

已安装用户可在 App 内查看更新提示，或运行 `zy-mail update check` 发现新版本。更新只做发现，下载安装请回到 GitHub Releases 取对应平台的原生安装包。 [快速上手](docs/QUICK_START.md) · [升级指南](docs/UPGRADE.md) · [版本更新说明](docs/RELEASE_NOTES.md)

## 日常使用

- **找邮件和上下文。** 全局搜索覆盖本地已同步的收发邮件，支持按条件筛选。打开会话可以连贯查看往来、正文和附件。
- **跟进今天的事。** 工作台汇总到期任务、需要查看的会话和持续跟踪事项。待办可以追溯到来源邮件，邮件处理状态与待办完成状态各自记录。
- **写信和审阅草稿。** 在「写邮件」里直接写信、回复或转发。Agent 起草的邮件进入「草稿箱」，由你核对收件人、正文和附件，在原生 App 或一次性受保护审批页批准后交给 Agent 投递。
- **留存可复用的结论。** 在「知识」里检索和纠正已保存的结论，并回到原邮件核对出处。

### 使用 Agent

在已接入 `zy-mail` Skill 的宿主中，可以直接说「找上周关于预算评审的往来」「列出本周到期的待办」或「根据这段往来起草回复」。宿主通过 `zy-mail` CLI 查询本地数据、读取附件和准备草稿。 [用户手册与 Agent 示例](docs/USER_GUIDE.md)

巡逻用于查看新入库邮件中的重点，日报用于整理进展、待办和可复用结论。两者各自按上次处理位置读取本地新增邮件，定时执行由外部 Agent 宿主负责。安装完成后，可通过 `zy-mail onboard --enhancements` 按需设置飞书、Obsidian 等可选功能。

## DeepSeek Harness 插件

`dsh-mail` 将本机 **小原 Mail** 接入 DeepSeek Harness（DSH），在插件市场和 npm 中的包名为 `dsh-coremail`。启用后，点击聊天输入框旁的「邮件」打开面板，可以在当前对话里搜索邮件、查看连接状态，或通过 Deep Link 打开小原 Mail 原生 App。DSH Agent 通过随运行时提供的 Skill 调用 `zy-mail`，可以整理邮件重点和待办、起草回复。草稿仍由你在原生 App 审核并批准发送。

在 DSH 插件市场安装 `dsh-coremail` 即可接入。未检测到小原 Mail 原生 App 时，按邮件面板提示从 GitHub Releases 下载对应的平台安装包。 [DSH 插件安装与验收](docs/INSTALL.md#deepseek-harness安装-dsh-mail-插件)

## 源码开发

开发环境需要 Node.js `>=22.16.0`、npm 和 Git。在仓库根目录安装依赖、查看 CLI 入口并运行日常集成验证。

```sh
npm ci
node bin/zy-mail.js --help
npm run ci
```

需要安装开发用 CLI 和 Skill 或准备 Chromium 时，参见 `make dev-setup` 的开发流程。发行构建、安装验收和升级矩阵见开发指南。 [源码开发与发版](docs/DEVELOPMENT.md)

### 架构与代码入口

小原 Mail（`zy-mail`）使用本地 SQLite 存储邮件缓存、草稿、待办和知识。CLI、原生 App/WebUI 审批页与本机 HTTP API 共享领域服务和操作契约。Coremail 登录与二次验证在原生 App 或浏览器中完成，认证后的邮件操作走 Coremail HTTP API。邮箱凭据存入系统密钥环，本机 API 仅监听 loopback。

| 开发任务 | 代码入口 |
| --- | --- |
| CLI 命令、参数与结果 | `bin/zy-mail.js`、`src/cli/`、`src/operations/`、`contracts/` |
| 邮件同步、检索、草稿投递与待办 | `src/services/` |
| WebUI 审批页与本机 API | `webui/`、`src/webui/` |
| 数据库与迁移 | `src/db/` |
| Agent 编排与命令参考 | `skill/` |
| DeepSeek Harness 插件与宿主集成 | `packages/dsh-mail/` |
| 安装、升级与发行 | `src/install/`、`src/update/`、`src/upgrade/`、`src/release/` |

脚本和 Agent 可以通过 `zy-mail schema` 查询操作输入，通过 `--agent-json` 获取 `command-result-v1` 结果。开发验证使用隔离的 `HOME` 和 `ZYMAIL_HOME`。 [技术架构](docs/ARCHITECTURE.md) · [开发维护约定](AGENTS.md)
