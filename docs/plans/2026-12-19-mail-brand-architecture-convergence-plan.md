# 【品牌化 Mail】架构收敛与重建实施方案

> 适用范围：在现有 Zy-Mail 数据平面与桌面实现上，以受保护发行配置注入统一展示品牌，退役独立安装的常驻 WebUI 服务，并形成“原生 App + `dsh-mail` + Agent CLI & Skills”三端交付。
> 现状基线：[技术架构](../ARCHITECTURE.md)、[原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md)、[dsh-mail 宿主边界](../specs/dsh-mail-host-surface.md)、[Agent 发送批准边界 v2](../specs/agent-send-approval-boundary-v2.md)、[安装契约](../INSTALL.md)、[升级契约](../UPGRADE.md)、[文档规范](../README.md)。
> 实施原则：复用已有能力，以新版本完成接管。老用户只通过 MegaCube dev 私服使用旧线；旧线从现在起停止发布更新。新版本通过新的发布渠道交付，由新版本负责校验并继承旧数据、移除旧常驻服务，成功后成为唯一运行态。本文不是从零重写桌面端或全仓 Clean Architecture 的方案。

---

## 0. 结论与范围

本方案保留三个目标：

1. 展示品牌由单一配置注入并保持全端一致；公开仓库不硬编码组织标识，技术标识和用户数据保持兼容。
2. 不再由安装器注册独立常驻 WebUI 服务；后台同步、续期与迁移只允许一个长期引擎持有者，用户发起的短事务仍按 WAL 与共享用例安全执行。
3. 原生 App 承接首选的人工登录、2FA、草稿审阅与批准；`dsh-mail` 和 CLI 保持各自可独立安装、可脚本化、可机器读回。

老用户过渡只保留一条路径：**旧线冻结，新线接管**。旧版本不再获得功能或兼容更新；用户安装新版本后，由新版本完成旧数据校验、旧服务移除和数据继承，不设计新旧版本并存、混合运行或双栈回退。

本方案不把以下事项作为前置条件：

- 不重写 Node.js/SQLite 后端为 Rust，也不以 workspaces 拆分现有单包。
- 不一次性迁移 `src/services/`、`src/webui/` 或 `src/install/` 的全部文件。
- 不在没有平台替代与退场窗口时全局移除无头 CLI 的 Playwright 认证，不取消 Linux/无头/纯 DSH 使用场景。
- 不合并标准 `dsh-mail` 插件与 Forge 受管宿主，不删除 Forge 的授予、租约和 `signal/isActive` 生命周期。
- 不把行数、代码缩减百分比或未定义的 payload 数字作为架构验收条件。

新版本实施前必须满足：

1. 新版本能够识别旧数据根和旧服务，并在接管前完成只读校验。
2. 新版本接管成功后，旧服务已被停止并移除，系统只保留新版本的运行态。
3. 写入、登录与批准边界仍由新版本自身保证，批准能力只装配到受保护 UI。

---

## 1. 现状基线与必须复用的能力

PR 分支基线的现状与本文决策如下：

| 领域 | 已验证现状 | 本文决策 |
| --- | --- | --- |
| 原生壳 | `desktop/src-tauri/` 已有 Tauri 2、`bootstrap.rs`、`auth_webview.rs`、`ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs`、`commands.rs`，并注册了自启、托盘、通知与诊断导出 | 复用并补缺口，不另建第二套 `state_machine`/`auth_window`/`sidecar_supervisor` |
| 本地控制面 | `instance-lock.json` v2 + OS 排他锁 + `/control/attach-info` + `/internal/coremail-auth` 已实现；UDS 路径位于 `/tmp/zm-*`，Windows 使用随机 Named Pipe | 保持协议与动态端点发现；不再定义固定 `~/.zymail/run/desktop.sock` |
| 桌面 Loader | `scripts/stage-desktop-sidecar.mjs` 已从桌面临时载荷剥离 Playwright，并执行 15 MiB JS/静态载荷预算和冷启动检查 | 继续作为桌面零 Playwright 门禁；预算口径与调整必须有基线，不另造 12 MB 指标 |
| 原生登录 | `auth_webview.rs` 与 Node 侧 `desktop-attach.js`、`auth-broker-client.js`、`runtime-handshake.js` 已形成“壳先登录、再把会话导入 Sidecar”的链路 | 保持方案 B 与不可变握手契约；只补 Deep Link、冷启动唤起、失败恢复与可观测性 |
| 会话存储 | 系统钥匙串保存 32 字节 KEK；Cookie/SID 经加密后写入磁盘会话文件，兼容 Windows Credential Manager 的大小限制 | 不得把“系统钥匙串”写成 Cookie 的唯一存储，也不得把完整会话写入钥匙串 |
| 数据根 | Node 侧默认 `ZYMAIL_HOME=~/.zymail`，数据库是 `data/mail.db`；桌面壳与 `dsh-work` 当前使用 `COREMAIL_LOCAL_DIR`/`~/.coremail-local` 协调锁与 profile；`bootstrap.rs` 的旧库检查仍指向 `coremail.db` | 先把数据根、协调根和旧库路径统一为准，再开始迁移；见 §3.3 |
| 标准 DSH 插件 | `packages/dsh-mail/` 是独立 npm 包，只负责运行时解析、面板、`zymail_status`、Skill 与 CLI 调用 | 保持薄宿主；通过 CLI 或 `zymail` 稳定公共出口工作，禁止深导入根仓库 `src/application/**` |
| Forge 受管宿主 | `src/managed/dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js` 承担 grant/lease、owner、`signal/isActive`、准入与资源注销；Forge 与 release closure 有固定路径 | 保留独立边界和受管协议；不得“归位并移除托管耦合” |
| 无头认证 | `browser-session.js` 同时承载桌面 Broker 优先路径、会话刷新和 Playwright 回退；`login.js` 同时承载 Broker 与 `--browser-only` | 先拆能力并保留公共接口，不能按文件名整体删除 |
| 安装升级 | `src/install/` 同时包含常驻服务注册，以及 runtime 激活、完整性、策略、wrapper、离线载荷、升级协调、备份和恢复 | 只退役“独立服务注册”职责；升级与恢复能力先保留或原样迁出，不能整体删除 |
| WebUI | `webui/` 是 React 渲染层，`src/webui/` 同时提供私有 Sidecar、受保护批准和按需页面 | 保留私有渲染与受保护 UI；退役的是 OS 级常驻自启，不是页面能力本身 |

---

## 2. 目标形态

```text
┌──────────────────── 交付与入口 ────────────────────┐
│ 品牌化 Mail 原生 App      dsh-mail 插件        Agent CLI & Skills │
│ Tauri + WebView          标准插件 / Forge       bin/zy-mail.js     │
└──────────┬────────────────────┬────────────────────┬───────────────┘
           │ OS 唤起 / IPC      │ CLI / 稳定出口      │ 直接进程或 CLI
           ▼                    ▼                    ▼
┌──────────── 同一本机数据平面（后台任务单 holder） ──────────────┐
│ 同一应用层用例与领域规则：查询、同步、草稿、审批消费、投递、游标    │
│ 同一 SQLite WAL 事务与 maintenance/write gate；同一会话与策略校验   │
└─────────────────────────────────────────────────────────────────┘
```

- **App** 是首选的人工界面与控制面，负责桌面壳生命周期、原生 WebView 登录、登录唤起和审批页面。
- **`dsh-mail`** 是宿主适配器，不拥有数据库、凭据和后台同步；它调用 CLI 或 `zymail` 发布的稳定接口。
- **CLI & Skills** 保持独立可执行和 `--agent-json` 契约，不要求 App 始终运行。
- **WebUI/Sidecar** 是 App 的私有渲染与按需本地服务，不再由安装器注册为长期自启的独立服务。
- `dsh-work` 仍可作为另一个合法 holder；`coremail-standalone` 与 `dsh-work` 通过现有单实例协议互斥或附着，不按产品身份硬编码唯一写者。

---

## 3. 架构决策

### 3.1 ADR-01：品牌与技术标识解耦

- 展示品牌由 `BrandConfig` 注入，覆盖 App 名称、图标、窗口标题、关于页、托盘与面向用户的文档。公开仓库只保留中性默认值和占位资源，不写入受保护的组织标识。
- 以下技术标识保持不变：npm 包 `zymail`、CLI `zy-mail`、npm/市场模块 `dsh-coremail`、插件/挂载 ID `dsh-mail`、`command-result-v1.product = "zymail"`、现有数据目录、Keychain service、Bundle ID `com.zymail.desktop` 与 SQLite schema。
- 安装包身份使用固定 `com.zymail.desktop`；修改展示名不得改变升级、卸载、Keychain 或数据归属。
- 若后续需要多品牌并存，必须为新发行版分配独立 Bundle ID、数据命名空间、IPC 命名空间和更新签名线，不能只改 `productName`。

### 3.2 ADR-02：品牌配置只表达展示层

`BrandConfig` 只包含名称、图标、简短描述、发布者展示信息等非安全展示字段。公开默认值入库；企业 Coremail URL、邮箱域、政策与策略继续由现有 `product-profile`/受管包流程生成，不复制进品牌配置，也不作为 GitHub Actions Secrets 的新入口。

生成物写入构建目录、`OUT_DIR` 或打包暂存目录，不写入 `desktop/src-tauri/src/`、`webui/src/`、`packages/dsh-mail/src/` 等源码树。发行回执记录输入摘要；公开默认制品必须能由公开输入复现。

Deep Link scheme 固定为 `zy-mail://`，不由 `BrandConfig` 或环境变量派生。App、CLI 与插件共用同一个协议常量，避免三端各自编译出不同 scheme；技术 scheme 使用中性 ASCII，降低品牌变更与公开仓库敏感扫描风险。

### 3.3 ADR-03：唯一数据根与新版接管

**持久化数据根**为 `ZYMAIL_HOME`，默认 `~/.zymail`：

- `data/mail.db`、附件、`api-session*.json`、配置、策略、Skill 状态与升级作业都在此根下。
- 数据库路径不因 App、DSH 或 CLI 改变；禁止按壳各建一份数据库。

**运行协调根**默认位于同一根下的 `run/`，保存 `instance.lock`、`instance-lock.json`、控制 socket 发现信息与非秘密 desktop profile。新版本内部继续使用 `instance-lock.json` v2 和动态端点发现。

老版本可能把协调文件放在 `~/.coremail-local` 或 `COREMAIL_LOCAL_DIR`，也可能存在旧的 `data/mail.db`。这些目录只用于新版本接管探测，不作为新旧版本并行运行的兼容层。接管流程固定为：

1. **探测**：新版本只读识别旧数据库、旧进程、旧锁和旧服务注册，区分 LaunchAgent、Windows 计划任务与 systemd。
2. **校验**：只读检查真实 `data/mail.db`、WAL 与 schema；旧桌面迁移器当前检查 `coremail.db` 的逻辑必须修正。两个目录同时存在真实数据库或校验失败时立即停止，不触碰旧服务，不写入新数据。
3. **停止旧服务**：取得接管锁后，停止并移除旧服务注册，确认旧进程退出，防止双写。
4. **继承数据**：在原位置接管 `~/.zymail` 数据；如旧数据确实位于 `~/.coremail-local` 或 `COREMAIL_LOCAL_DIR`，由新版本执行一次性迁移并记录来源，不保留两个活动数据根。
5. **激活新版本**：启动新版本并写入接管完成标记。成功后旧版本不再受支持，也不提供降级回旧版本。

失败语义只有两种：**预检失败**不触碰旧服务与旧数据，用户修复后可重试；**接管开始后失败**（旧服务已取得接管锁并停止）不得宣称成功，也不得让新旧两个运行态同时活动，保留旧数据完整性由新版本重试接管；不自动恢复旧服务，不设计双栈回退。

这是对 [原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md) 中 D2“全部状态统一放 `~/.coremail-local`”的显式修订：新版本统一使用已有的 `ZYMAIL_HOME` 根，并把旧目录作为一次性接管来源。

### 3.4 ADR-04：写所有权、锁与批准能力

不采用“原生 App 是所有写入的唯一进程”。采用以下模型：

| 操作类别 | 合法入口 | 并发与持久化规则 |
| --- | --- | --- |
| 只读查询 | CLI、DSH、App | 只读 SQLite；不创建数据库或迁移 |
| 用户发起的草稿、修订、本地维护 | CLI、App 及共享应用用例 | 同一领域用例；短事务、WAL、`BEGIN IMMEDIATE`、有界重试与幂等键 |
| 批准授予 | **仅受保护 UI** | 不向 CLI/DSH 组合根导出批准用例；绑定 `draft_id/revision/content_hash/policy_fingerprint` |
| 批准消费与投递 | CLI/App 经共享投递用例 | 数据库状态机保证至多消费一次；未知回执只对账原 attempt |
| 后台增量同步、会话续期、搜索回填、迁移 | 任一合格进程的单一 leader | 通过 OS 锁/lease 单飞；维护与升级持有排他写门禁 |
| 管道游标与报告提交 | CLI/流水线或 App 经同一用例 | 幂等事务提交；不由界面层直接拼 SQL |

系统钥匙串只保存 KEK；Cookie、SID 与会话详情保存在受权限保护的加密会话文件中。Keychain 拒绝访问、KEK 轮换、旧 `api-session*.json` 迁移与会话文件损坏都必须返回可诊断状态，不得静默退回明文。

### 3.5 ADR-05：保留现有模块，按接缝渐进提取

- 保持单根 `package.json` 与现有 `packages/dsh-mail/` 独立子包，不引入 workspaces。
- 组合根属于最外层交付入口或独立 `src/composition/`，只允许组合根同时依赖 application 与 infrastructure；`src/application/` 不引用具体 SQLite、HTTP、Keychain 或 Tauri 实现。
- argv、HTTP、IPC、Deep Link 的协议解析和 Schema 校验在驱动适配器、任何数据库/网络副作用之前完成；application 只校验跨字段业务前提与领域不变量。
- `packages/dsh-mail` 只依赖 `zymail` 的版本化 CLI、公开 JSON 契约或 package export；不得导入根仓库 `src/adapters/**`、`src/application/**` 或直接打开 SQLite。
- `src/managed/dsh-*` 继续作为 Forge 受管边界保留，不回迁到 `packages/dsh-mail`。
- 只在本次真正要改的认证、单实例、IPC、审批和发布接缝建立端口；其余 `src/services/` 保持纵向结构，触达某个模块时再按行为边界提取，不执行 105 文件大搬迁。

### 3.6 ADR-06：平台与认证不静默收缩

桌面端继续遵守 D7：桌面载荷禁用并剥离 Playwright，使用原生 WebView `AuthBroker`。

无头 CLI、Linux 与纯 DSH 场景在本方案中不失去认证和受保护批准入口：

- 优先附着正在运行的原生 App 或 `dsh-work` Broker。
- 无 Broker 时，保留现有受保护的 Playwright/浏览器登录与一次性批准页面作为兼容路径；该路径不注册常驻服务，进程完成当前交互后退出。
- 全局移除 `playwright-core`、Chromium 离线包或浏览器认证必须另立产品退场 ADR，写明受影响平台、替代入口、EOL 版本和迁移验证；不能由本重构顺带删除。

---

## 4. 跨端协议与安全边界

### 4.1 复用既有本地协议

| 契约 | 决策 |
| --- | --- |
| `RuntimeStdinHandshake` | 保持 `Object.freeze` 与非空 `canonicalAccountEmail` 不变量；只允许版本化扩展 |
| `instance-lock.json` v2 + `/control/attach-info` | 保持字节兼容和 OS 排他锁；终结点从锁文件动态发现 |
| `/internal/coremail-auth` | 保持 token、Origin 校验、单飞、超时与错误码；CLI/DSH 不直接读取或写入浏览器 Cookie |
| 私有 Sidecar HTTP | 仅绑定 loopback，随机端口、token、host-only `HttpOnly` Cookie 与 Host 校验；不注册系统常驻服务 |

### 4.2 新增协议必须版本化

新增 Deep Link、控制请求和 `needs_user_action` 扩展前，在 `contracts/` 固化：

- `desktop-ipc` 的版本、能力协商、动作枚举、请求/响应 Schema、权限主体、幂等键、超时、并发和稳定错误码；至少覆盖状态查询、请求同步、请求登录、打开草稿审阅与取消。
- App 未运行时 CLI/DSH 的唤起和回执：由系统打开 Deep Link 后，调用方不得声称登录或批准已完成，必须轮询或提示用户回到原命令，并保留原 request ID。
- 多实例启动竞态、陈旧锁、socket/named-pipe 清理与 holder 退出后的接管结果。
- 新版本只与同一新版本线的 App、CLI 与 DSH 互认；检测到旧版组件时不承诺并行运行，应返回可诊断结果并引导安装新版本，由新版本完成接管。

### 4.3 Deep Link 只导航，不授权

- scheme 固定为 `zy-mail://`；仅接受白名单路由：打开应用、定位邮件、打开指定草稿的只读/审阅页、打开登录页。
- URL 不携带密码、验证码、Cookie、SID、正文或审批授权；ID 只作定位，不能替代数据库状态检查。
- `draft/<id>/approve` 只打开受保护审阅页，不自动批准或发送。App 每次重新读取草稿当前 revision、内容哈希、收件人、附件、线程目标和策略指纹；变化、过期或 actor 不符必须要求重新审阅。
- 冷启动与运行中唤起统一进入单实例路由队列；畸形、未知、重复和跨站来源的唤起不得扩大权限。

### 4.4 批准能力只存在于受保护 UI 组合

- CLI、`dsh-mail` 与普通应用容器不暴露 approve/grant 方法，也不能通过 `--agent-json`、环境变量或文件 token 自我批准。
- 草稿预览只创建待审请求；批准请求的身份来自受保护本地会话，不采纳调用方声明的 `approved_by`。
- 保留现有约束：修订、内容、附件、收件人、线程目标或策略变化使批准失效；并发发送至多一次；未知回执只对账原 attempt。

---

## 5. 平台与入口支持矩阵

| 场景 | App | `dsh-mail` | CLI/Skills | 人工登录与批准 | 后台写入 |
| --- | --- | --- | --- | --- | --- |
| macOS | 正式首期，零 Playwright 桌面载荷 | 正式 | 正式 | App WebView；不可用时按兼容策略启动一次性受保护 UI | App、DSH 或 CLI 经同一 leader/事务规则 |
| Windows | 正式首期，零 Playwright 桌面载荷 | 正式 | 正式 | 同上 | 同上 |
| Linux | 本方案不新发原生 App | 正式/受管 | 正式 | 保有无头浏览器认证与一次性批准 UI，或附着已有 Broker | 无独立常驻服务；按需进程或 DSH 持有 leader |
| 无图形环境 | 不适用 | 可使用受管宿主 | 查询/草稿/流水线可用；交互动作返回 `needs_user_action` | 必须由用户提供可完成认证/批准的受保护界面 | 查询和已授权本地写入可用；后台同步由一次性命令或宿主执行 |

App 关闭不等于 CLI 只读：本地查询、草稿准备、游标提交与维护仍可使用共享用例。需要人工登录或批准而当前没有受保护 UI 时，必须停在 `needs_user_action`，不得降级为 Agent 自签或无人值守批准。

---

## 6. 品牌、构建与安装身份

### 6.1 单一展示源

`config/brand.public.json` 是公开默认展示输入，构建时允许受保护发行工作流提供合法的覆盖文件；覆盖字段、类型、默认值和空值语义写入 `config/brand.schema.json`。优先级固定为“构建覆盖 > 公开默认”，非法字段直接失败。

构建脚本只生成到临时构建目录或 `OUT_DIR`，例如 Tauri `--config` overlay、Rust `include!` 文件、Vite define 和插件打包暂存文件。生成文件不进入源码目录、不进入 Git，也不作为后续构建的隐式输入。

### 6.2 稳定身份

- Bundle ID、安装目录识别、Keychain service、IPC namespace、Deep Link scheme、数据库路径与应用升级通道保持稳定。
- 展示名变化通过固定 Bundle ID 的升级完成，不创建第二个 App 身份；卸载程序不得因显示名变化留下另一份数据目录。
- 公共默认制品与内部发行制品分别记录构建来源、展示配置摘要和签名；相同版本号不得悄悄产出无法区分来源的两种企业制品。

### 6.3 CLI 入口安装

App 菜单栏可以在用户确认后安装 `zy-mail` wrapper，但不能只创建指向 App 内部固定路径的软链：

- 使用原子生成的原生 wrapper 或兼容入口，记录它绑定的 App/CLI 版本与安装位置。
- App 升级、移动或卸载时必须续期或清理 wrapper；Windows 不假设普通用户有创建符号链接的权限。
- 已独立安装的 npm/CLI 不被 App 静默覆盖；多个候选入口必须可诊断并稳定选择。

---

## 7. 文件级改动原则

本节替代原方案中的“整批删除”清单。每个 PR 必须提交 `Create / Modify / Keep / Delete / Temporary shim` 文件操作表，并列出调用方、Schema、测试与发布闭包同步项。

### 7.1 桌面壳

| 现状 | 处理 |
| --- | --- |
| `desktop/src-tauri/src/bootstrap.rs`、`auth_webview.rs`、`ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs`、`commands.rs` | 保留现有职责，在测试保护下按行为拆分；不重复创建同功能文件 |
| `desktop/src-tauri/tauri.conf.json`、`Cargo.toml` | 仅增加 Deep Link/所需平台配置、品牌 overlay 与缺失能力；保持 Bundle ID |
| 新增 Deep Link 处理 | 采用独立模块或现有生命周期接缝；覆盖 OS 注册、冷/热启动、单实例聚焦、畸形路由与卸载清理 |
| `cli_migration.rs` | 修正真实数据库路径检查；由新版本接管流程调用，停止并移除旧 LaunchAgent/计划任务，并补齐面向 Linux 旧服务的 systemd 移除能力 |

### 7.2 DSH 两条边界

- `packages/dsh-mail/`：保持独立 npm 包与薄宿主；只经版本化 CLI/公开接口读取状态或请求 App 完成桌面动作。
- `src/managed/dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js`：保留 Forge 受管路径；涉及 `coremail-managed-v1/v2` 的变更必须先有兼容或升版协议，并同步 Forge runtime、离线包、签名与 release closure。

### 7.3 认证与 WebUI

- 从 `browser-session.js` 拆出并保留 Broker attach、会话导入、会话存储和刷新入口；只把 Playwright 作为无 Broker 时的兼容适配器。
- `login.js` 继续承担 `zy-mail login` 的公开命令编排；原生 App 可用时调用 Broker，不可用时按平台矩阵选择受保护浏览器流程。
- `src/webui/` 保留路由、静态资源、本地会话与批准页；只把“独立注册并常驻自启”的生命周期从产品面移除。
- 不删除 `browser-lock.js`、`desktop-browser-guard.js` 或页面路由，直到对应能力已有替代和回归测试。

### 7.4 安装、升级与离线能力

`src/install/` 的删除必须以能力为单位，而不是按文件体量：

| 能力 | 现状代表 | 处理 |
| --- | --- | --- |
| 独立常驻服务注册 | `service.js`、`scripts/install-service.js`、plist/计划任务模板 | 新版本接管时移除旧注册和旧进程；新版本使用自己的运行形态，不再安装旧独立 WebUI 服务 |
| 安装身份、原子写、锁与完整性 | `atomic.js`、`lock.js`、`integrity.js`、`shared-installation.js` 等 | 保留或迁入 infrastructure；不得在无替代时删除 |
| runtime 激活、升级协调、备份与恢复 | `runtime.js`、`upgrade-coordinator.js`、`upgrade-service-recovery.js`、`payload.js` 等 | 吸收进新版本安装/接管器；在新版本自身完成接管与恢复闭环前不从代码删除 |
| 离线载荷与策略/CA | `offline.js`、`chromium-offline.js`、策略与 release 构建脚本 | 按支持矩阵保留；只有对应平台退场后才能删除 |
| wrapper 与 PATH | `wrapper.js`、`path-integration.js` | 保留并扩展 App 内置 CLI 安装、升级、卸载 |
| Skill 分发 | `skill.js` | 保留独立分发与回滚；新路径不能丢失宿主副本哈希校验 |

`scripts/stage-desktop-sidecar.mjs`、`scripts/validate-release-closure.js`、`scripts/build-release.js`、`scripts/verify-release.js`、`scripts/verify-windows-release.ps1` 与相关 workflow 都是发布契约的一部分。任何路径迁移必须与代码同 PR 更新并在隔离制品上验证。

### 7.5 可选的结构整理

以下拆分只作为触达模块时的重构，不作为独立必达里程碑：

- `src/auth/api-session.js`：按 HTTP transport、会话刷新策略与用例编排拆分。
- `bin/zy-mail.js`：先提取命令分发与结果封装，保持所有现有命令和退出码。
- `src/services/daily-workflow*.js`、`human-compose-service.js`、`mail-draft-*.js`：按已有测试边界提取步骤，不先规定行数或文件数。
- `desktop/src-tauri/src/bootstrap.rs`、`commands.rs`、`ipc_server.rs`：在新增协议或测试覆盖后按状态机、Sidecar、控制服务器、Tauri command 边界拆分。

---

## 8. 实施与老用户接管

### Phase 1：新版本准备，旧线立即冻结

- 旧版本线停止更新：不再为旧线发布功能、兼容或迁移补丁。旧用户在 MegaCube dev 私服看到并安装的仍只是已冻结的旧版本，直到他们改从新渠道安装新版本。
- 新版本包含品牌配置、现有 Tauri 桌面能力、CLI/DSH 入口和**内置接管器**。接管器负责识别旧数据、旧锁、旧会话与旧服务，不依赖旧版本再发布升级包。
- 接管器在新版本安装或首次启动流程内执行：只读校验旧库与 WAL → 停止旧进程并移除旧服务注册 → 继承旧数据 → 激活新版本 → 写入接管完成标记。
- 预检失败时不动旧服务与旧数据，修复后重试；接管开始后失败不宣称成功，也不让新旧两个运行态同时活动，保留旧数据由新版本重试接管。接管完成后旧版本不再受支持，不提供回退到旧服务的双栈路径。

退出条件：用真实旧版本数据库、附件、配置、会话和三类旧服务（LaunchAgent、Windows 计划任务、systemd）夹具证明新版本可无损接管；接管成功后旧服务不存在且新版本成为唯一所有者。

### Phase 2：新版本发布与单向接管

- 新版本只通过新的发布渠道分发；旧用户无需先获得旧线更新，直接安装新版本即可。
- 新版本一次性完成旧服务移除和数据继承；旧 CLI/DSH 不要求与新版本并行运行，升级后统一使用新版本组件。
- 预检失败的机器保持旧运行态不变；接管开始后失败由新版本重试接管，成功的机器只运行新版本。不维护新旧混合版本降级、双向调用或回退到旧服务的承诺。

退出条件：从冻结的旧版本直接安装新版本可完成接管；原有邮件、附件、策略、游标和有效会话保留；新版本重启、升级后仍持有唯一数据目录，旧服务不会复活。

### Phase 3：新线内清理旧实现

- 接管能力经过新版本实机验证后，后续新版本可以删除旧线专用的发布流水线、旧常驻服务实现和不再需要的兼容路径。
- 对冻结旧版本的**一次性数据导入/接管能力必须继续留在新版本中**，直到产品正式宣布不再支持从旧版本接管；删除旧文件前保留数据库、会话和服务移除的迁移测试。
- 本阶段只在新版本线内执行，不改变旧线冻结策略，不以代码行数或未标口径的 payload 数字作为验收条件。

---

## 9. 验收矩阵

### 9.1 现有门禁

每个 PR 继续运行与其范围匹配的现有门禁，不得用新文档或新脚本替代：

- 源码与契约：`npm run ci`、`npm run check:imports`、`npm run typecheck`、`npm run validate:skill`、`npm run verify:upgrade-window`、`node scripts/validate-schema-boundary.js`、`node scripts/validate-release-closure.js`。
- 文档与安全：`npm run scan:sensitive`、`npm run docs:build`、`npm run behavior:eval`。
- 桌面：`desktop/src-tauri` 的 Rust 单测与 `npm run desktop:stage`/`desktop:build` 对应的隔离构建；桌面 staging 保持零 Playwright 与现有 15 MiB 预算口径，如要调整必须先记录新基线与原因。
- 发行与升级：在授权环境中运行实际制品的安装、升级窗口、回滚和离线矩阵；只跑单元测试不能宣称发行就绪。

所有测试必须隔离 `HOME`、`ZYMAIL_HOME`、`COREMAIL_LOCAL_DIR`、临时 socket/pipe、密钥环与测试端口；不得触碰真实 `~/.zymail` 或用户会话。

### 9.2 必须新增的负向与故障用例

| 风险 | 验收场景 |
| --- | --- |
| 双数据库/双写 | 旧 `~/.zymail`、旧 `~/.coremail-local`、规范根及 `COREMAIL_LOCAL_DIR` 组合；同一时刻 App/DSH/CLI 启动后只有一个长期 holder，并发短事务无重复写入，冲突返回稳定错误 |
| 进程崩溃 | 新版本接管、Sidecar、同步、迁移、审批消费与投递被 `kill -9`；接管各阶段崩溃后不出现双写、旧服务不自动复活、旧数据可读并可重试接管；激活后锁可回收、WAL 可读、未知回执只对账不重发 |
| 旧线冻结与新版接管 | 旧线不再发布更新；从冻结旧版本直接安装新版本，新版本探测并移除 LaunchAgent、Windows 计划任务或 systemd，旧库行数、附件、配置、游标和有效会话对账一致 |
| 接管失败 | 旧库损坏、WAL 不可用、两个数据根同时有数据库或只读校验不通过时，在改动旧服务与旧数据前失败，旧服务保持可用；停止旧服务后失败不宣称成功、不留下两个活动运行态，旧数据保持完整并可重试接管；修复后重试成功 |
| 接管后单一运行态 | 接管成功后旧服务注册不存在、旧进程不能自动拉起；新版本重启与升级后仍独占数据目录，不出现旧服务复活或第二份数据库 |
| 人工闭环 | WebView SID/Cookie 捕获、KEK/会话文件轮换、Keychain 拒绝、2FA 超时、网络中断、登录窗崩溃与重新认证 |
| 批准边界 | CLI/DSH 无法导入或调用批准用例；Deep Link 不自动批准/发送；修订、附件、收件人、线程或策略变化使旧批准失效；并发发送至多一次 |
| Deep Link/IPC | 畸形、超长、未知、重复、冷启动与并发唤起；错误 token、Origin/Host 不匹配、陈旧 socket、过期 nonce 与重放全部失败且无副作用 |
| 安装发布 | 在线与离线 macOS/Windows 包、签名与公证/验签、Node/JS 升级中途失败回滚、wrapper 安装/升级/卸载、macOS/Windows 退出后清理 |
| Linux/无头 | 无原生 App 时登录、批准、查询、同步与定时入口均可完成或明确返回 `needs_user_action`；不因桌面改造静默失去能力 |

---

## 10. 替代方案与取舍

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 旧版本线继续更新并与新版本混合兼容 | 不采用 | 老用户只经 MegaCube dev 私服使用旧线；旧线立即冻结，过渡由新版本一次性接管，不维护双栈 |
| 保留独立常驻 WebUI，仅增加 Tauri 壳 | 不采用为终态 | 仍保留双守护进程、双 runtime 与安装冲突；新版本直接移除旧服务和其数据占用 |
| 立即全面 App 化并删除无头 Playwright/Linux 路径 | 不采用为本方案前置 | 会破坏现有平台与自动安装契约；只有在完成产品退场决定和替代 UI 后才可执行 |
| 把 105 个服务文件一次性迁入四层目录 | 不采用 | 对认证、单写者、发布冲突没有直接收益，扩大回归面；改为按本次接缝渐进提取 |
| App 独占全部 SQLite 写入 | 不采用 | App 关闭时破坏 Headless/CLI 自动化，且与 DSH 共存冲突；WAL + 事务 + 单 leader 更简单 |
| 所有状态迁到 `~/.coremail-local` | 不采用 | 会要求搬动已有 `~/.zymail/data/mail.db` 与 12 GB 数据；改为规范根兼容旧协调目录 |
| 新版本自带接管器，而不是继续维护旧版本发布线 | 采用 | 冻结旧线即可停止继续扩大兼容面；新版本负责数据校验、旧服务移除与数据继承 |

次要负担必须接受：新版本要长期保留对旧数据格式和旧服务注册的一次性接管能力；WAL + lease 需要处理 `SQLITE_BUSY`、租约过期和长事务；保留无头认证意味着桌面与无头有不同认证适配器，必须共享同一会话存储和批准边界。

---

## 11. 风险与红线

| 风险 | 缓解措施 |
| --- | --- |
| 双数据根导致选错库 | 新版本接管前只读探测并 fail-closed；接管成功后只保留一个活动数据根 |
| 接管失败或新旧服务双写 | 预检失败不触碰旧服务；接管开始后先停止并移除旧服务再写入，失败不自动恢复旧服务、保留旧数据供重试接管，成功后旧服务不复活 |
| 两套 IPC/两套 Token | 复用 `instance-lock.json` v2、attach/auth broker 与运行时握手；新增协议统一版本化，不再维护平行实现 |
| 删除升级/离线能力 | 删除前逐能力映射并跑真实包矩阵，由新版本自身承接接管与恢复；不依赖冻结旧线发布替代版本 |
| 品牌配置泄漏到源码或改变升级身份 | 生成到构建目录；Bundle ID/Keychain/数据路径固定；公开与内部制品分别记录来源与签名 |
| 插件越权或 Forge 失效 | `dsh-mail` 只走公开出口；Forge 受管协议独立保留并做双版本验证 |
| 审批边界被重构放宽 | 批准用例仅由受保护 UI 组合装配；CLI/DSH 无批准能力；Deep Link 只导航，所有批准重新绑定当前 revision 与策略 |

不可破坏的红线：

1. 新版本接管不得破坏已有 `mail.db` 中的数据与已发布 migration 的 ID/checksum；需要 schema 演进时只允许追加式迁移，并在接管前验证旧数据可读。
2. `command-result-v1`、`product=zymail`、现有 CLI 命令与 Skill 契约的变更必须同步命令目录、Schema、帮助、生成参考与 Skill。
3. 批准只来自受保护 UI；Agent、CLI、DSH 和 Deep Link 参数不能自我授权或自动发送。
4. 任何发布、停服、权限或用户数据迁移都在明确授权和隔离验证范围内执行，不把“重构”当作越权依据。
