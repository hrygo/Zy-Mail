---
title: "安装、首次配置与 Agent 交付体验"
date: 2026-08-26
status: superseded
roadmap: P0
---
> **已归档（2026-12-21）**：本文描述的独立安装脚本、在线启动器与 MegaCube 渠道已随 PR #61 / #62 退役。当前生效口径见 [INSTALL.md](../INSTALL.md)、[QUICK_START.md](../QUICK_START.md) 与 [UPGRADE.md](../UPGRADE.md)：唯一下载来源是 GitHub Release 的原生安装包，更新只做 `latest.json` 发现。本文保留为历史设计记录，不再作为执行契约。

# 安装、首次配置与 Agent 交付体验

> 本文的运行时、发行、回滚和状态机设计继续有效；涉及 `webmail_url`、`feishu_cli` 或其他安装字段归属的旧示例已由配置归属设计取代（`2026-08-26-installation-config-ownership-design.md`，本机留存于 `docs/specs/`，不入库）。

## 1. 决策摘要

Zy-Mail 将安装拆成三种面向不同使用者的产品入口，并由同一个 Node 安装引擎提供事实判断和状态收敛：

| 使用者 | 默认入口 | 目标 |
|--------|----------|------|
| 普通用户 | macOS/Linux `./install.sh`；Windows `.\setup.ps1` | 一条命令完成安装、配置、认证、服务启动和健康验收 |
| Agent | `./install.sh --agent --json --no-open` | 非交互完成机械步骤，以稳定 JSON 表达状态，在秘密与 2FA 边界暂停 |
| 开发者 | `make dev-setup` / `make check` / `make dist` | 安装开发依赖、运行测试、构建与发布制品 |

最终用户不再从源码执行 `npm ci`、构建 WebUI 或运行开发测试。现有 `make setup` 保留一个发布周期作为兼容别名，转发到人工安装入口并打印迁移提示；它不再拥有独立安装逻辑。

`zy-mail onboard` 保留，定位为“首次配置与认证状态机”，不负责安装程序、CLI、Skill 或系统服务。人工安装器自动调用它；Agent 通过结构化状态接口驱动它。

### 1.1 候选方案与取舍

| 方案 | 结论 | 原因 |
|------|------|------|
| 继续加固现有 `make setup` | 拒绝作为最终用户入口 | 仍要求 Make/源码构建，平台逻辑分散，难以向人工和 Agent 提供一致状态契约 |
| 共享 Node 安装引擎 + 人工/Agent 薄入口 | 采用 | 可以复用状态判断、错误模型、服务验收和测试，同时保持平台交互差异 |
| 立即建设签名 `.pkg` / `.msi` | 延后 | 人工体验最佳，但签名、公证和发布维护成本高；未来可复用共享安装引擎作为底层 |
| 把完整测试工具链塞进最终用户包 | 拒绝 | 测试是发布方门禁；用户只需验证制品完整性和运行健康，源码包继续包含完整测试 |

该决策优先解决真实事故暴露的可诊断性和假成功问题，并为后续原生安装器保留演进路径，而不在第一阶段引入签名基础设施或离线 Node 运行时。

## 2. 本次事故基线（v1.5.4，2026-08-26）

### 2.1 用户可见结果

用户从分发包解压后，在目录中执行 `make setup`。命令未能交付一个完整可用的系统：

- `zy-mail --version` 一度返回 `command not found`；
- WebUI 一度无法访问；
- `make check` 报缺少 `scripts/verify.js`；
- 首次登录遇到 Coremail 跳转异常；
- 两次在 2FA 等待阶段中断，没有生成 `api-session.json`；
- 第三次登录时设备已被 Coremail 信任，才完成 Session 保存；
- 经手工再次安装 CLI 和服务后，最终运行态恢复。

### 2.2 已确认的安装失败链

1. Makefile 在解析阶段、CLI 安装之前计算 `ZYMAIL_BIN`。首次安装找不到 `zy-mail` 时回退到 `/usr/local/bin/zy-mail`。
2. 当前机器的 npm 全局 prefix 实际为 `/opt/homebrew`；CLI 的真实目标是 `/opt/homebrew/bin/zy-mail`。
3. `npm install -g ... 2>&1 | tail -1` 返回的是 `tail` 的退出码，npm 失败可以被误判为成功。
4. 后续 `command -v zy-mail` 只打印结果，不验证非空，也不执行 `zy-mail --version`。
5. WebUI 安装继续创建 `~/.local/bin/zy-mail`，其目标可能仍是安装前缓存的 `/usr/local/bin/zy-mail`。
6. `launchctl bootstrap` 只证明服务定义被接受，不证明进程持续运行或端口已经监听。
7. `make setup` 最后无条件打印 WebUI ready，形成假成功。

### 2.3 已确认的发行契约问题

源仓库中的 `package.json` 定义了 `npm run verify`，但 v1.5.4 最终用户 tarball 未包含它依赖的完整脚本和测试资源。问题不只是缺少一个 `scripts/verify.js`；继续补单个文件仍会在 `check-imports`、测试 runner、测试目录或文档构建阶段失败。

因此，“让最终用户运行开发者验证门禁”本身就是错误产品契约。发布方必须在生成制品之前完成测试；用户安装器只验证制品完整性、运行时导入、CLI 和本地服务健康。

### 2.4 登录问题的事实边界

- Coremail 登录提交后的关键 `waitForURL` 没有恢复分支；`ERR_ABORTED` 或 frame detached 不必然意味着凭据提交失败。
- `api-session.json` 仅在用户完成 2FA 并回到终端确认后保存；外部中断发生在此前时，不保存是当前顺序的直接结果。
- `browser.lock` 已按持有 PID 的存活状态自动回收。普通进程中断不应要求手工删锁；只有 PID 复用、权限异常等极端情况才需人工处理。
- 设备信任 cookie 写入持久浏览器 profile，与 `api-session.json` 写入是两条独立路径。因此前两次中断、第三次免 2FA 是合理现象，不等于 profile 路径不一致。
- `config.js` 当前在模块加载时一次性读取配置。`onboard` 在同一进程写入配置后未重新加载，后续凭据、登录和 doctor 可能继续使用旧的空身份；这是首次 onboarding 必须修复的正确性问题。

### 2.5 尚无法从事故材料唯一确认的事项

事故报告缺少首次 `make setup` 的完整 stdout、npm 真实退出码和当时 shell 的 `PATH`。同一 v1.5.4 tarball 在隔离 npm prefix 下可以成功安装 CLI，因此不能把首次 CLI 缺失归因于“tarball 天生不可安装”。安装器必须通过保留真实退出码、环境快照和结构化错误消除这类不可诊断状态。

## 3. 目标与非目标

### 3.1 目标

- 普通用户只需记住一个可重复执行的安装命令。
- 不要求 sudo，不依赖 Homebrew、nvm 或系统 npm 全局目录的具体位置。
- 安装、升级、中断恢复和修复使用同一入口。
- 任何“ready”结论都必须由 CLI 验证、配置/Session 状态和 WebUI health 共同支持。
- 人工模式使用清晰交互；Agent 模式使用稳定 JSON，不解析彩色终端文本。
- 密码只进入系统密钥环安全输入；2FA 只在用户可见浏览器中完成。
- 保留 `~/.zymail` 中的配置、Session、数据库和附件；程序升级与用户数据分离。
- macOS、Linux 和 Windows 共享状态模型、错误代码和验收标准。

### 3.2 非目标

- 本阶段不交付签名、公证的 macOS `.pkg` 或 Windows `.msi`；共享安装引擎应允许未来在外层增加原生安装器。
- 本阶段不捆绑 Node 运行时，也不静默安装或升级系统 Node。
- 本阶段不提供完全离线的依赖包；安装尊重用户已有 npm registry/proxy 配置，不静默改 registry。
- 安装过程不抓取邮件、不标记已读、不运行日报/巡逻、不发送飞书或邮件。
- 最终用户安装器不运行开发测试套件或重新构建 WebUI。

## 4. 统一安装架构

```text
预构建最终用户发行包
    │
    ├── install.sh ───────────────┐
    ├── setup.ps1 ────────────────┤
    └── --agent --json ───────────┤
                                  ▼
                         Node 安装与状态引擎
                     ┌────────────┼─────────────┐
                     ▼            ▼             ▼
                 程序/CLI      onboard       系统服务
                     │        配置/凭据/2FA       │
                     └────────────┼─────────────┘
                                  ▼
                           doctor + /api/health
```

平台脚本只负责 bootstrap 与平台服务命令；安装顺序、状态判断、输出模型和错误分类由 Node 引擎统一实现。禁止在 Makefile、PowerShell 和 Node 中分别维护三套“是否安装成功”逻辑。

## 5. 发行制品

每个版本生成三类制品：

| 制品 | 用途 | 内容 |
|------|------|------|
| `zymail-<version>-macos-linux.tar.gz` | Unix 最终用户 | `install.sh`、预构建 npm `.tgz`、checksum/signature、精简 INSTALL |
| `zymail-<version>-windows.zip` | Windows 最终用户 | `setup.ps1`、同一预构建 npm `.tgz`、checksum/signature、精简 INSTALL |
| `zymail-<version>-source.tar.gz` | 开发者/审计 | 完整源码、测试、构建与发布脚本、项目文档 |

最终用户包内的 npm `.tgz` 必须由 `npm pack` 生成，包含 `webui/dist`。Unix 与 Windows 不再分别使用“自定义源码 tarball”和“标准 npm pack”两种不同的 CLI 安装制品。

checksum 用于检测损坏；真实性由受信任分发渠道或发布签名保证。文档不得把未经签名的同目录 SHA256 文件描述为来源认证。

## 6. 用户级、版本化安装布局

### 6.1 macOS/Linux

```text
$XDG_DATA_HOME/zy-mail/                  # 未设置时 ~/.local/share/zy-mail
├── versions/<version>/                  # 每版本独立安装
├── current -> versions/<version>/       # 验证后原子切换
└── previous -> versions/<old-version>/  # 最近一个可回滚版本

~/.local/bin/zy-mail                     # 稳定 wrapper
~/.zymail/                               # 用户配置、Session、DB、附件（保持不变）
```

### 6.2 Windows

```text
%LOCALAPPDATA%\ZyMail\app\versions\<version>
%LOCALAPPDATA%\ZyMail\app\current
%APPDATA%\npm\zy-mail.cmd               # 或等价用户级稳定 shim
%USERPROFILE%\.zymail                    # 用户数据保持不变
```

安装器不得依赖 `/usr/local/bin`、`/opt/homebrew/bin` 或某个 nvm 版本目录作为程序归属。wrapper 和服务环境记录当前已验证的 Node bin，并保留标准路径回退；Node 被版本管理器移除后，wrapper 应提示重新运行安装器修复，而不是静默失败。

程序安装流程为：写入新版本目录 → 安装运行时依赖 → 验证 CLI → 原子切换 `current` → 重启服务 → 验证 health。切换前失败不影响当前版本；切换后服务失败则回滚到 `previous` 并再次验收。

## 7. 人工安装流程

### 7.1 唯一入口

macOS/Linux：

```bash
./install.sh
```

Windows：

```powershell
.\setup.ps1
```

快速开始不再要求 `make`、`npm ci`、`npm pack` 或手工 `launchctl`。

### 7.2 状态流

```text
预检 → 安装程序 → 配置身份 → 密钥环 → 浏览器 2FA
  → 注册/重启 WebUI → 等待 health → doctor → 打开 WebUI
```

人工模式只询问尚未满足的步骤：

- Node `>=22.16.0` 且 `node:sqlite` 运行探针通过：继续；面向用户推荐最新 Node.js 24 LTS，低于下限时根据已检测版本管理器给出一条切换命令并停止。
- 缺少配置：询问姓名和工作邮箱；Coremail URL 使用产品固定值，不作为输入。
- 缺少凭据：在终端使用隐藏输入写入系统密钥环。
- 缺少或失效 Session：打开可见浏览器完成登录和 2FA。
- 已全部就绪：跳过交互，直接验证并修复服务。

用户在任意阶段中断后，只需重新执行同一个安装命令。安装器从真实文件、Keychain、Session 和服务状态恢复，不维护容易漂移的“已执行到第几步”状态文件。

### 7.3 PATH 集成

Unix 安装器检测当前 shell，在对应 profile 中维护一个可识别、幂等、可删除的 `~/.local/bin` PATH 块；写入前创建备份，输出修改位置。当前安装进程始终使用 wrapper 绝对路径，因此不要求用户为了继续安装而重开终端。

### 7.4 人工结果文案

结果必须区分：

- `系统已就绪`：安装、配置、Session、服务和 health 全部通过；
- `程序已安装，仍需用户操作`：例如用户跳过 2FA；
- `安装失败`：机械步骤失败，展示可执行修复动作和详细日志位置。

禁止把“launchd 已注册”“CLI 文件已复制”单独表述为系统 ready。

## 8. Agent 安装流程

### 8.1 默认入口与权限边界

```bash
./install.sh --agent --json --no-open
```

Agent 模式可以完成发行校验、用户级程序安装、CLI/Skill 注册、只读配置检查、服务安装与本地 health。它不得：

- 猜姓名、邮箱或 Webmail URL；
- 要求用户把密码粘贴到聊天；
- 在命令参数、日志或 JSON 中传递密码；
- 代替用户输入 2FA；
- 未经明确进入认证阶段就打开浏览器；
- 触发任何邮件收发、已读状态、飞书或 Obsidian 部署操作。

### 8.2 JSON 契约

stdout 只输出一个 JSON 对象；人类日志写 stderr。稳定的顶层结构为：

```json
{
  "schema_version": 1,
  "status": "needs_user_action",
  "phase": "authentication",
  "installation": { "status": "installed", "version": "1.5.4" },
  "configuration": { "status": "ready" },
  "credentials": { "status": "ready" },
  "session": { "status": "missing" },
  "service": { "status": "deferred" },
  "checks": [],
  "next_actions": [
    {
      "code": "COMPLETE_2FA",
      "interactive": true,
      "secret": true,
      "command": "zy-mail login",
      "message": "请用户在本机终端和浏览器中完成登录验证"
    }
  ],
  "retryable": true
}
```

允许的顶层 `status`：`ready`、`needs_user_action`、`failed`。

允许的 `phase`：`preflight`、`install`、`configuration`、`credentials`、`authentication`、`service`、`verification`。

退出码：

| 退出码 | 含义 |
|-------:|------|
| 0 | 完全 ready |
| 10 | 机械安装成功，需要用户交互 |
| 20 | 环境预检失败 |
| 21 | 程序安装失败 |
| 22 | 服务启动或 health 失败 |
| 23 | 最终验证失败 |

JSON 中不得输出密码、cookie、SID、完整环境变量、Keychain 内容或私有邮件数据。路径只在诊断必要时输出，并优先使用 `$ZYMAIL_HOME`、`$XDG_DATA_HOME` 等逻辑名称。

### 8.3 Agent 配置接口

新增 `zy-mail configure --stdin-json`，只接受允许的非秘密字段：

```json
{
  "name": "用户姓名",
  "email": "user@example.com",
  "obsidian_email_dir": "3-Resources/邮件"
}
```

该接口必须校验邮箱、HTTPS URL 和字段白名单，保留用户其他配置，并以原子写入更新配置。它拒绝 `password`、token、cookie、SID 等字段。Agent 获取上述非秘密信息后通过 stdin 提交，避免进入 shell history。

凭据和 2FA 只能由用户在 `zy-mail onboard` / `zy-mail login` 的本机安全交互中完成。用户完成后，Agent 重跑同一个 `--agent --json` 命令，由真实状态驱动剩余服务注册和验收。

## 9. `zy-mail onboard` 的最终定位

### 9.1 职责

`onboard` 负责：

- 初始化缺失的配置模板；
- 收集并校验姓名、邮箱、Webmail URL；
- 在安全终端中收集密码并写入系统密钥环；
- 启动可见浏览器完成登录和 2FA；
- 在每个阶段后重新检查状态；
- 支持重复运行并跳过已完成步骤。

`onboard` 不负责：

- 安装 npm 包、CLI 或 Skill；
- 构建 WebUI；
- 注册 launchd/systemd/Task Scheduler；
- 执行邮件同步、日报、巡逻或通知。

### 9.2 命令接口

| 命令 | 行为 |
|------|------|
| `zy-mail onboard` | 人工交互完成所有缺失配置与认证 |
| `zy-mail onboard --if-needed` | 已 ready 时直接退出，缺项时进入人工流程 |
| `zy-mail onboard --status --json` | 只读返回配置/凭据/Session 状态，不提示、不写入 |
| `zy-mail setup` | 只初始化目录和缺失配置模板，不再仅打印手工复制提示 |

配置写入后，必须调用明确的 `reloadConfig()` 或等价的新配置实例，再进入凭据和登录步骤。首次运行不得继续使用模块加载时缓存的空身份。

2FA 完成应优先通过 SMS 表单消失或收件箱加载自动检测；终端 `done` 仅作为兼容兜底。SIGINT/SIGTERM 应尽力关闭浏览器并释放应用锁。导航出现 `ERR_ABORTED`/frame detached 时，先重新判定页面是否已进入 2FA、收件箱或新的 page/frame，再决定失败；禁止盲目重复提交密码。

## 10. WebUI 服务交付

首次安装只有在身份、凭据和 Session 已就绪后才注册后台服务，避免无凭据服务持续尝试刷新。升级已有 ready 系统时，安装器直接重启并验收服务。

服务配置只能引用稳定 wrapper，不引用安装前缓存的 CLI 路径。PATH 必须包含：

- 安装时验证过的 Node bin；
- `~/.local/bin`；
- macOS/Linux 标准系统路径；
- 必要的平台包管理器路径作为回退。

注册后最多等待 20 秒，每 500 毫秒检查一次：

1. 服务管理器中实例未进入失败/反复退出状态；
2. 配置端口上的 `GET /api/health` 返回 HTTP 200；
3. JSON 的 `status` 为 `ok`。

失败时：

- 返回退出码 22；
- 不打印 ready；
- 展示服务状态、最新一段脱敏日志和一个恢复命令；
- 新版本升级导致失败时回滚 `current` 到 `previous`，重启旧服务并再次验证；
- 服务器已接收注册但 health 未通过，必须报告 `service_failed`，不能视为成功。

## 11. Doctor 与安装状态

`doctor` 继续保持默认只读，并区分以下层次：

| 层次 | 关键检查 |
|------|----------|
| installed | Node、程序版本、CLI wrapper、运行时资源 |
| configured | 配置文件、姓名、邮箱、Webmail URL |
| authenticated | Keychain 凭据、Session 文件结构；可选 live ping |
| service_ready | 服务管理器状态、本地 `/api/health` |
| operational | DB 可访问；可选集成只影响 degraded/disabled，不阻断核心 ready |

默认 `zy-mail doctor` 不访问 Coremail、不打开浏览器；`zy-mail doctor --live` 才进行本地 WebUI health 和有界 Session ping。安装器在已授权的安装流程中调用 live 检查。

## 12. 开发者入口

| 命令 | 用途 |
|------|------|
| `make dev-setup` | `npm ci` + 开发 CLI link，不注册用户生产服务 |
| `make check` | import、Node/WebUI 测试、build、文档验证 |
| `make dist` | 生成标准 npm `.tgz`、最终用户 bundle、source bundle、checksum/signature |
| `make setup` | 兼容别名：转发 `./install.sh` 并打印迁移提示 |

开发者命令不得成为最终用户文档的默认路径。最终用户包不包含完整测试目录；source bundle 和仓库包含。

## 13. 文档信息架构

### `README.md`

首屏只保留：解压 → 执行平台安装器 → 浏览器完成 2FA → 打开 WebUI。开发命令移到“开发贡献”。

### `docs/INSTALL.md`

面向普通用户，按以下顺序：

1. 30 秒安装；
2. 安装器会做什么；
3. 首次登录与 2FA；
4. 成功验收；
5. 中断后继续；
6. 升级；
7. 卸载（默认保留数据）；
8. 按错误代码排查；
9. Agent/开发者文档链接。

### `docs/AGENT_INSTALL.md`

记录 JSON schema、退出码、权限边界、非秘密配置 stdin、用户交互暂停/恢复和 Agent 验收清单。

### `docs/DEVELOPMENT.md`

记录源码依赖、`make dev-setup`、测试、构建和发布流程。

普通用户文档中的命令必须使用原生可移植命令，不包含本机 wrapper、alias、工具缓存路径或终端历史。

## 14. 安全与数据边界

- 程序代码与 `~/.zymail` 用户数据分离；升级、失败和回滚不得删除用户数据。
- 配置写入使用临时文件 + 原子替换，并保留最近备份；已有配置只修改被授权字段。
- 密码不进入 argv、环境变量历史、JSON、日志或聊天；安全提示只在本机终端显示。
- 安装日志对邮箱、用户名、SID、cookie、token 和私有路径做最小化/脱敏。
- 安装器只下载声明的 npm 运行时依赖并尊重现有 registry/proxy；不静默执行来源不明脚本。
- 最终用户 npm 包不依赖安装时运行 `prepare`/`prepack` 构建 WebUI；所有静态资源在发布端生成。
- Skill 注册使用临时目录后原子替换，避免中断留下半份 Skill。
- 修改 shell profile 使用带边界标记的最小块，写前备份，卸载只删除自己的块。
- 卸载默认删除程序、wrapper、Skill 和服务，但保留 `~/.zymail`；只有显式 `--purge-data` 且再次确认才删除用户数据。

## 15. 错误模型与可诊断性

每个错误包含稳定 code、阶段、是否可重试、用户动作和详细日志位置。首批错误代码：

| code | 阶段 | 含义 |
|------|------|------|
| `NODE_MISSING` | preflight | 未找到 Node |
| `NODE_TOO_OLD` | preflight | Node 低于 22.16.0 |
| `PACKAGE_INTEGRITY_FAILED` | install | 内部包 checksum/manifest 不匹配 |
| `RUNTIME_INSTALL_FAILED` | install | 用户级运行时依赖安装失败 |
| `CLI_VERIFY_FAILED` | install | wrapper 或 `zy-mail --version` 失败 |
| `CONFIG_REQUIRED` | configuration | 缺少身份或 Webmail 配置 |
| `CREDENTIALS_REQUIRED` | credentials | 系统密钥环无有效密码 |
| `AUTHENTICATION_REQUIRED` | authentication | Session 缺失或失效 |
| `AUTH_NAVIGATION_UNCERTAIN` | authentication | Coremail 跳转状态无法确定，未重复提交 |
| `SERVICE_REGISTRATION_FAILED` | service | 服务未达到 registered/enabled/active |
| `SERVICE_MANAGER_REQUIRED` | service | 缺少可用的原生用户服务管理器 |
| `SERVICE_HEALTH_FAILED` | service | 20 秒内 health 未通过 |
| `VERIFY_FAILED` | verification | 最终 doctor 未满足核心 ready |

禁止用 `tail -1`、无检查的 `command -v`、仅注册成功或无条件绿色文案隐藏失败。

## 16. 测试与发布门禁

### 16.1 单元测试

- Node 版本分类和版本管理器建议；
- 用户级路径与 wrapper 生成；
- 配置 reload 与原子写入；
- JSON schema、错误代码和脱敏；
- onboarding 各状态跳过/进入逻辑；
- service health 轮询和超时；
- 版本切换与回滚。

### 16.2 隔离集成测试

使用临时 HOME/XDG/npm cache，覆盖：

- 首次无 CLI；
- Homebrew、nvm、fnm/Volta 风格 PATH；
- npm/registry 失败；
- PATH 中存在旧版 CLI；
- wrapper 目标不存在；
- 配置首次创建后同进程立即可见；
- 用户在配置、密码、2FA 阶段分别中断后重跑；
- 端口占用；
- 服务注册成功但进程立即退出；
- health 返回非 200 或错误 JSON；
- 新版本服务失败后回滚旧版本；
- `--agent --json` stdout 只有合法 JSON 且不泄密。

### 16.3 发行制品测试

发布流水线必须：

1. 完成 import、Node、WebUI、文档测试和 production build；
2. 生成标准 npm `.tgz`；
3. 检查 runtime manifest 和 `webui/dist/index.html`；
4. 生成三类发行包；
5. 在干净临时 HOME 中执行人工安装器的非交互机械阶段；
6. 验证 CLI 版本；
7. 在临时端口启动 WebUI 并请求 `/api/health`；
8. 验证 Agent JSON schema 和退出码；
9. 验证 upgrade/rollback；
10. 生成 checksum/signature 后才发布。

## 17. 兼容迁移

1. 首个版本引入新安装器，同时保留 `make setup` 转发和警告。
2. 检测现有 `/opt/homebrew`、`/usr/local`、nvm npm 全局安装：不直接删除；安装用户级版本并验证后，报告旧安装位置和可选清理命令。
3. 现有 `~/.local/bin/zy-mail` 若由旧安装器管理，验证目标后原子替换为新 wrapper。
4. 现有 launchd/systemd/Task Scheduler 服务先停止，生成新定义并验证；失败时恢复旧定义与 CLI。
5. `~/.zymail`、Keychain、浏览器 profile 和数据库原地复用，不迁移秘密内容。
6. 一个稳定版本后，从用户文档删除 `make setup`；兼容 target 可继续保留，但只做转发。

## 18. 分阶段实施

### Phase 1：消除当前假成功（P0）

- 修复 npm 退出码、安装后 CLI 解析与验证；
- 服务注册后执行真实 health；
- setup 结果区分 ready / needs_user_action / failed；
- 修复 onboard 配置 reload；
- 修订当前 INSTALL 中错误的 `make check` 用户契约。

### Phase 2：共享安装引擎与双模式（P0）

- 引入 Node 安装状态引擎；
- 实现人工入口和 Agent JSON；
- 实现 stdin 配置接口；
- Make/PowerShell 改成薄适配层；
- 完成状态与错误契约测试。

### Phase 3：预构建最终用户制品与用户级版本安装（P1）

- 分离 user/source 制品；
- 用户级版本目录、current/previous、原子升级和回滚；
- 重写 README、INSTALL、AGENT_INSTALL、DEVELOPMENT；
- 发布流水线执行干净 HOME 安装验收。

### Phase 4：原生安装器外壳（P2）

- 在共享安装引擎之上评估签名、公证的 macOS `.pkg` 和 Windows `.msi`；
- 不复制安装业务逻辑。

## 19. 验收标准

- [ ] 新 macOS/Linux 用户从最终用户包执行 `./install.sh`，不需要 Make、sudo 或手工 npm 全局路径操作。
- [ ] Windows 用户执行 `.\setup.ps1`，与 Unix 共享状态、错误代码和核心验收。
- [ ] Homebrew、nvm、fnm/Volta 环境中 CLI 与服务均使用验证后的 Node/CLI 路径。
- [ ] npm 安装失败时安装器非零退出，不继续注册服务，不打印 ready。
- [ ] `zy-mail --version` 是安装成功的必要证据。
- [ ] 首次写入配置后，同一 onboarding 进程立即使用新姓名、邮箱和凭据 account。
- [ ] 用户在 2FA 前中断后重跑安装器，可从认证阶段恢复，无需手工删锁。
- [ ] 服务只有在本地 `/api/health` 通过后才报告 ready。
- [ ] Agent 模式输出符合 schema 的单一 JSON，正确区分用户操作与机械失败，不输出秘密。
- [ ] Agent 可通过 stdin 写入非秘密配置，但无法通过该接口提交密码/token/session。
- [ ] 升级失败不会破坏当前可用版本；服务失败自动回滚并验证旧版本。
- [ ] 安装、升级、回滚均保留 `~/.zymail` 和系统密钥环数据。
- [ ] 最终用户文档不要求 `npm ci`、WebUI build、`make check` 或手工 launchctl。
- [ ] source bundle/仓库的 `make check` 包含完整脚本与测试并通过。
- [ ] 发布流水线在干净临时 HOME 中完成 CLI、WebUI health、Agent JSON 和回滚验收。

## 20. 预计实现边界

主要新增或重构范围：

- `install.sh`：Unix bootstrap；
- `scripts/setup.ps1` / 根 `setup.ps1`：Windows 薄适配；
- `src/install/`：共享安装状态、路径、版本切换、服务验收和 JSON 输出；
- `src/onboard/`、`src/setup/`、`src/config.js`：配置 reload、人工/状态接口、stdin 配置；
- `src/doctor/`：分层状态和可选 live 检查；
- `bin/zy-mail.js`：`configure` 与扩展的 onboard/doctor 入口；
- `Makefile`：开发者命令、兼容转发和统一发行构建；
- `test/`：安装状态、隔离 HOME、服务 health、制品与回滚测试；
- `README.md`、`docs/INSTALL.md`、`docs/AGENT_INSTALL.md`、`docs/DEVELOPMENT.md`：受众分层文档。

不在安装优化中顺手改变邮件抓取、分类、线程、附件、发送、Obsidian 或飞书业务逻辑。
