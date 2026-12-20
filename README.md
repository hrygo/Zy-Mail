# Zy-Mail

Zy-Mail 是面向 Coremail XT5 企业邮箱的单用户本地工作台，支持 macOS、Linux 和 Windows。你可以跨收件箱和发件箱找邮件、按会话查看往来、跟进有来源的待办，并在同一个工作台写信、回复和转发。接入 Codex、Claude Code 等外部 Agent 后，还可以用自然语言查邮件、整理日报和起草回复。

[安装与启动](#安装与启动) · [日常使用](#日常使用) · [DeepSeek Harness 插件](#deepseek-harness-插件) · [源码开发](#源码开发)

## 安装与启动

首次安装时，按交付目录中的《Zy-Mail 安装步骤》执行对应平台命令，或运行分发方提供的单文件在线安装脚本；已安装用户直接在工作台点击左上角版本号（或运行 `zy-mail update check`）在线升级，无需再下载安装脚本。

| 交付方式 | macOS / Linux | Windows PowerShell |
| --- | --- | --- |
| 交付目录（步骤文档 + 根证书） | 按《Zy-Mail 安装步骤》执行对应平台的一条命令 | 按《Zy-Mail 安装步骤》执行对应平台的一条命令 |
| 单文件在线安装脚本 | `sh ./Zy-Mail-install.sh` | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Zy-Mail-install.ps1` |
| 平台压缩包 | `./install.sh` | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1` |

在线安装脚本会优先复用本机兼容的 Node.js 与 npm，缺失时自动并发探测最快可达的镜像准备独立运行环境，从内置渠道匿名取包并验签（公网不可达时自动回退渠道源与随包离线依赖）。从压缩包安装时，先完整解压到本机磁盘，再在解压目录运行。Chromium 默认优先联网获取，网络受限时可向分发方领取匹配平台的离线包。 [安装与恢复](docs/INSTALL.md)

首次安装时，按提示在本机登录工作邮箱并完成二次验证。保持认证窗口打开，等待终端提示 Session 已验证保存且 Coremail API 检查通过。中途退出可以重跑同一安装命令。

安装器返回 `status=ready`、退出码 `0` 且 `completion.overall=ready` 时，安装验收通过。新开终端后可复核安装状态并查看原生 App 审批入口。

```sh
zy-mail doctor --online --json  # 完成验收时检查 completion.overall=ready
zy-mail mail preflight --agent-json  # 查看原生 App 状态与 data.webui.deep_links
```

原生 Zy-Mail App 是默认的登录、草稿审阅与批准界面；`zy-mail webui` 仍提供无头/Linux 环境用的一次性受保护审批页（默认 [http://127.0.0.1:12345](http://127.0.0.1:12345)）。设备接入受管渠道后，可在 App 查看更新说明并确认更新。已有安装按升级指南选择适用路径。 [快速上手](docs/QUICK_START.md) · [升级指南](docs/UPGRADE.md) · [版本更新说明](docs/RELEASE_NOTES.md)

## 日常使用

- **找邮件和上下文。** 全局搜索覆盖本地已同步的收发邮件，支持按条件筛选。打开会话可以连贯查看往来、正文和附件。
- **跟进今天的事。** 工作台汇总到期任务、需要查看的会话和持续跟踪事项。待办可以追溯到来源邮件，邮件处理状态与待办完成状态各自记录。
- **写信和审阅草稿。** 在「写邮件」里直接写信、回复或转发。Agent 起草的邮件进入「草稿箱」，由你核对收件人、正文和附件，在原生 App 或一次性受保护审批页批准后交给 Agent 投递。
- **留存可复用的结论。** 在「知识」里检索和纠正已保存的结论，并回到原邮件核对出处。

### 使用 Agent

在已接入 Zy-Mail Skill 的宿主中，可以直接说「找上周关于预算评审的往来」「列出本周到期的待办」或「根据这段往来起草回复」。宿主通过 `zy-mail` CLI 查询本地数据、读取附件和准备草稿。 [用户手册与 Agent 示例](docs/USER_GUIDE.md)

巡逻用于查看新入库邮件中的重点，日报用于整理进展、待办和可复用结论。两者各自按上次处理位置读取本地新增邮件，定时执行由外部 Agent 宿主负责。安装完成后，可通过 `zy-mail onboard --enhancements` 按需设置飞书、Obsidian 等可选功能。

## DeepSeek Harness 插件

`dsh-mail` 将本机 Zy-Mail 接入 DeepSeek Harness（DSH），在插件市场和 npm 中的包名为 `dsh-coremail`。启用后，点击聊天输入框旁的「邮件」打开面板，可以在当前对话里搜索邮件、查看连接状态，或通过 Deep Link 打开原生 Zy-Mail App。DSH Agent 通过随运行时提供的 Skill 调用 `zy-mail`，可以整理邮件重点和待办、起草回复。草稿仍由你在原生 App 审核并批准发送。

已配置 DSH 的设备可由 Zy-Mail 安装器自动接入，也可从 DSH 插件市场安装 `dsh-coremail`。首次使用按邮件面板提示完成 Zy-Mail 安装和浏览器登录。 [DSH 插件安装与验收](docs/INSTALL.md#deepseek-harness安装-dsh-mail-插件)

## 源码开发

开发环境需要 Node.js `>=22.16.0`、npm 和 Git。在仓库根目录安装依赖、查看 CLI 入口并运行日常集成验证。

```sh
npm ci
node bin/zy-mail.js --help
npm run ci
```

需要安装开发用 CLI 和 Skill 或准备 Chromium 时，参见 `make dev-setup` 的开发流程。发行构建、安装验收和升级矩阵见开发指南。 [源码开发与发版](docs/DEVELOPMENT.md)

### 架构与代码入口

Zy-Mail 使用本地 SQLite 存储邮件缓存、草稿、待办和知识。CLI、原生 App/WebUI 审批页与本机 HTTP API 共享领域服务和操作契约。Coremail 登录与二次验证在原生 App 或浏览器中完成，认证后的邮件操作走 Coremail HTTP API。邮箱凭据存入系统密钥环，本机 API 仅监听 loopback。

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
