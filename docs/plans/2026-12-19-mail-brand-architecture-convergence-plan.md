# 【品牌化 Mail】架构收敛与重建实施方案

> 适用范围：在现有 Zy-Mail 数据平面与桌面实现上，以受保护发行配置注入统一展示品牌，退役独立安装的常驻 WebUI 服务，并形成“原生 App + `dsh-mail` + Agent CLI & Skills”三端交付。
> 现状基线：[技术架构](../ARCHITECTURE.md)、[原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md)、[dsh-mail 宿主边界](../specs/dsh-mail-host-surface.md)、[Agent 发送批准边界 v2](../specs/agent-send-approval-boundary-v2.md)、[发布与用户旅程](../specs/release-install-user-journeys.md)、[安装契约](../INSTALL.md)、[升级契约](../UPGRADE.md)、[文档规范](../README.md)。
> 实施原则：复用已有能力，以新版本完成接管。老用户只通过 MegaCube dev 私服使用旧线；旧线从现在起停止发布更新。新版本通过新的发布渠道交付，由新版本负责校验并继承旧数据、移除旧常驻服务，成功后成为唯一运行态。本文不是从零重写桌面端或全仓 Clean Architecture 的方案。

---

## 0. 结论与范围

本方案保留三个目标：

1. 展示品牌由单一配置注入并保持全端一致；公开仓库不硬编码组织标识，技术标识和用户数据保持兼容。
2. 不再由安装器注册独立常驻 WebUI 服务；后台同步、续期与迁移只允许一个长期引擎持有者，用户发起的短事务仍按 WAL 与共享用例安全执行。
3. 原生 App 承接首选的人工登录、2FA、草稿审阅与批准；`dsh-mail` 和 CLI 保持各自可独立安装、可脚本化、可机器读回。

老用户过渡只保留一条路径：**旧线冻结，新线接管**。旧版本不再获得功能或兼容更新；用户安装新版本后，由新版本在**用户显式确认**后完成旧数据校验、旧服务停用/移除和数据继承，不设计新旧版本并存、混合运行或双栈回退。

本方案不把以下事项作为前置条件：

- 不重写 Node.js/SQLite 后端为 Rust，也不以 workspaces 拆分现有单包。
- 不一次性迁移 `src/services/`、`src/webui/` 或 `src/install/` 的全部文件。
- 不在没有平台替代与退场窗口时全局移除无头 CLI 的 Playwright 认证，不取消 Linux/无头/纯 DSH 使用场景。
- 不合并标准 `dsh-mail` 插件与 Forge 受管宿主，不删除 Forge 的授予、租约和 `signal/isActive` 生命周期。
- 不把行数、代码缩减百分比或未标口径的 payload 数字作为架构验收条件。

新版本实施前必须满足：

1. 新版本能够识别旧数据根、旧安装锚点（`coremail-installation-v1.json`）和旧服务，并在接管前完成只读校验。
2. 新版本经用户确认接管成功后，旧服务已被停止并移除，系统只保留新版本的运行态。
3. 写入、登录与批准边界仍由新版本自身保证，批准能力只装配到受保护 UI。
4. §12 列出的待拍板决策（新版本/新渠道契约、新客 `product-profile.json` 来源、`dsh-work` 协调根切换窗口）已在对应 Phase 开工前正式签字关闭。

---

## 1. 现状基线、必须复用的能力与已知漂移

基于 `main` 基线源码核验的现状与本文决策如下：

| 领域 | 已验证现状（源码事实） | 本文决策 |
| --- | --- | --- |
| 原生壳 | `desktop/src-tauri/` 已有 Tauri 2、`bootstrap.rs`、`auth_webview.rs`、`ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs`、`commands.rs` 与 `capabilities/default.json`；`lib.rs` 中菜单/托盘/窗口标题硬编码 `"Zy-Mail"`；`Cargo.toml` 暂未引入 `tauri-plugin-deep-link` 与 `tauri-plugin-single-instance` | 复用并补缺口，不另建第二套 `state_machine`/`auth_window`/`sidecar_supervisor`；将硬编码展示名纳入构建期注入 |
| 本地控制面 | `instance-lock.json` v2 + OS 排他锁 + `/control/attach-info` + `/internal/coremail-auth` 已实现；`src/auth/desktop-attach.js` 的 `resolveDesktopLocalDir()` 当前读取 `COREMAIL_LOCAL_DIR` 或默认 `~/.coremail-local`，`VALID_HOLDERS = {"coremail-standalone", "dsh-work"}`；UDS 位于 `/tmp/zm-*`，Windows 使用随机 Named Pipe | 保持协议与动态端点发现；不再定义固定 `~/.zymail/run/desktop.sock`；协调根迁移须同步 `dsh-work` 切换协议（见 §3.3 / §4.2） |
| 桌面 Loader | `scripts/stage-desktop-sidecar.mjs` 已从桌面临时载荷剥离 Playwright，并执行冷启动冒烟与 `MAX_JS_PAYLOAD_BYTES = 15 * 1024 * 1024`（15 MiB）校验；**该校验在 `stageProductionNodeModules()` 与复制 Node 二进制之前执行，仅统计源码/静态资源（不含 `node_modules` 与 Node 二进制）** | 继续作为桌面零 Playwright 门禁；记录基线时须分别列出“JS/静态载荷”“`node_modules`”“Node 二进制”“安装包”四项体积 |
| 原生登录 | `auth_webview.rs` 与 Node 侧 `desktop-attach.js`、`auth-broker-client.js`、`runtime-handshake.js`、`src/webui/routes/auth-session-import.js` 已形成“壳先登录、再导入 Sidecar 并调用 `recordVerifiedSessionState(db)`”链路 | 保持方案 B 与不可变握手契约；补 Deep Link、冷启动唤起、失败恢复与可观测性 |
| 会话存储 | 系统钥匙串仅保存 32 字节 KEK；`src/auth/session-store.js` 按 `shellId` 分离文件路径（`api-session.json` vs `api-session.coremail-standalone.json` vs `api-session.dsh-work.json`）。受管模式写入 AES-256-GCM 密文信封；**`sessionKey: null` 时降级为纯内存 `memoryOnly: true`（重启失效）**；非受管 CLI 模式在无 KEK 时写入明文 `api-session.json` | 不得将 Cookie 写入钥匙串，不得宣称 `sessionKey: null` 落盘为“受保护文件”；接管时须显式处理明文/密文会话迁移或重登（见 §3.4） |
| 数据根与安装锚点 | Node 侧 `src/paths.js` 通过 `src/install/store-location.js`（`resolveProcessStoreHome`）读取 `coremail-installation-v1.json` 锚点，未绑定时默认 `ZYMAIL_HOME=~/.zymail`（数据库 `data/mail.db`）。`src/managed/shared-webui.js` 的 `readRunningSharedInstallation()` 在锚点存在且运行中 `packageRoot` 与已安装 CLI release 不一致时直接抛出 `MANAGED_INSTALLATION_CONFLICT`。桌面 `sidecar.rs` 当前仅透传 `COREMAIL_LOCAL_DIR`，未透传 `ZYMAIL_HOME` | 接管流程必须显式检查并处理 `coremail-installation-v1.json`，明确 `coremail-standalone` 与 `readRunningSharedInstallation()` 的边界；`sidecar.rs` 须对齐环境变量注入（见 §3.3） |
| 产品 Profile | `src/product-profile.js` 默认指向 `https://mail.example.invalid/`；缺少 `policies/product-profile.json` 且 `required=true`（如 `src/auth/login.js` 调用 `assertProductProfileAvailable()`）时抛 `PROFILE_UNAVAILABLE` | 必须明确新客首装 `product-profile.json` 来源（见 §3.2 与 §12），不得静默落入不可用的占位域名 |
| 标准 DSH 插件 | `packages/dsh-mail/` 是独立 npm 包（对外包名 `dsh-coremail`，挂载 ID `dsh-mail`，`cordis.patch.yml` 用 `./src/index.mjs` 相对加载），负责运行时解析、面板、`zymail_status`、Skill 与 CLI 调用 | 保持薄宿主；通过版本化 CLI 或 `zymail` 稳定公共出口工作，禁止深导入根仓库 `src/application/**` |
| Forge 受管宿主 | `src/managed/dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js` 承担 grant/lease、owner、`signal/isActive`、准入与资源注销；Forge 与 release closure 有固定路径 | 保留独立边界和受管协议；不得“归位并移除托管耦合” |
| 无头认证 | `browser-session.js` 同时承载桌面 Broker 优先路径、会话刷新和 Playwright 回退；`login.js` 同时承载 Broker 与 `--browser-only` | 先拆能力并保留公共接口，不能按文件名整体删除 |
| 安装升级 | `src/install/` 同时包含常驻服务注册，以及 runtime 激活、完整性、策略、wrapper、离线载荷、升级协调、备份和恢复 | 只退役“独立服务注册”职责；升级与恢复能力先保留或原样迁出，不能整体删除 |
| WebUI | `webui/` 是 React 渲染层，`src/webui/` 同时提供私有 Sidecar、受保护批准和按需页面 | 保留私有渲染与受保护 UI；退役的是 OS 级常驻自启，不是页面能力本身 |

### 1.1 参考基线与源码的已知漂移（须在对应 PR 中同步修正）

实施前以源码为准，不得直接照抄下列已过期或未对齐的文档/注释断言：

1. **`body.auth` 契约不一致**：[原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md) §2.3 写作 `"auth": string | null`，而 `src/webui/routes/auth-session-import.js` 校验 `body.auth` 必须为对象或 `null`（传字符串直接返回 `400 INVALID_PAYLOAD`）。
2. **Keychain 降级语义不一致**：上述设计文档 §2.1 写作“降级为设备本地权限保护文件”，实际 `src/auth/session-store.js` 在 `sessionKey === null` 时进入 `memoryOnly: true`（仅内存保存，重启丢失）。
3. **Sidecar 退出实现与注释不一致**：`desktop/src-tauri/src/sidecar.rs` 注释提及 Windows Job Object 与优雅关闭，实际 `shutdown()` 直接调用 `self.child.start_kill()`；需补齐真正的优雅退出与 Windows Job Object 绑定验证。
4. **`bootstrap.rs` 辅助函数与旧库检查待复核**：`desktop/src-tauri/src/bootstrap.rs` 中 `resolve_uid_hint()` 当前返回 `std::process::id()`（PID 而非 UID）；此外实施前须在本地核对 `bootstrap.rs` 调用 `run_legacy_takeover()` 时传入的 `db_path` 字面量是否确为 `data/mail.db`（`cli_migration.rs` 本身接受外部传入的 `db_path: &Path`）。
5. **桌面壳安全面偏宽**：`desktop/src-tauri/capabilities/default.json` 的 `remote.urls` 当前为 `http://127.0.0.1:*/*` 与 `http://localhost:*/*`（任意本机端口均可调用全部 11 个特权命令）；`tauri.conf.json` 的 CSP 允许任意 `http:`/`ws:`；`Cargo.toml` 无条件启用了 Tauri `devtools` feature。三者须在 Phase 1 收敛。
6. **旧服务停用与 SQLite 校验不完整**：`desktop/src-tauri/src/cli_migration.rs` 仅含 macOS/Windows（无 Linux），使用已弃用的 `launchctl unload -w` 并在磁盘保留 plist、Windows 仅 `/DISABLE` 未删除任务；`inspect_sqlite_schema_readonly()` 仅读 `PRAGMA quick_check(1)` 与 `PRAGMA user_version`（虽然 `src/db/schema-v2.js` 的 epoch 确存于 `user_version`，但缺少 `schema_migrations` 增量版本、V1 存量表与 `user_version > 2` 未来 epoch 检查）。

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
- `dsh-work` 仍可作为另一个合法 holder；`coremail-standalone` 与 `dsh-work` 通过单一协调根上的现有单实例协议互斥或附着，不按产品身份硬编码唯一写者。

---

## 3. 架构决策

### 3.1 ADR-01：品牌与技术标识解耦

- 展示品牌由 `BrandConfig` 注入，覆盖 App 名称、图标、窗口标题、macOS 应用菜单（替换 `lib.rs` 中硬编码 `"Zy-Mail"`）、关于页、托盘、NSIS 安装器展示信息与面向用户的文档。公开仓库只保留中性默认值和占位资源，不写入受保护的组织标识。
- 以下技术标识与历史探测标识保持不变：npm 包 `zymail`、CLI `zy-mail`、npm/市场模块 `dsh-coremail`、插件/挂载 ID `dsh-mail`、`command-result-v1.product = "zymail"`、Keychain service（`com.zymail.desktop.kek`）、Bundle ID `com.zymail.desktop`、SQLite schema、**以及用于探测旧服务的 `MACOS_LEGACY_PLIST_NAME = "com.zymail.webui.plist"`、`MACOS_LEGACY_LAUNCH_AGENT_LABEL = "com.zymail.webui"` 与 `WINDOWS_LEGACY_TASK_NAME = "Zy-Mail WebUI"`**（严禁被 `BrandConfig` 替换，否则旧服务探测失效）。
- 展示名变化通过固定 `com.zymail.desktop` 的升级完成，不创建第二个 App 身份；若后续需要多品牌并存，必须分配独立 Bundle ID、数据命名空间、Keychain service、IPC 命名空间和更新签名线。

### 3.2 ADR-02：品牌配置、敏感扫描与新客 Profile 来源

`BrandConfig` 只包含名称、图标、简短描述、发布者展示信息等非安全展示字段。`src/release/sensitive-scan.js` 会在仓库模式下拦截受限组织标识和未入白名单的二进制资源（`rejectUnreviewedBinaries: true`）：

- 所有受保护展示配置、内部品牌图标（`.icns`/`.ico`/`.png`）、Tauri `--config` overlay、Rust `include!` 文件、Vite define 与插件暂存文件必须生成到仓库外临时目录、`OUT_DIR` 或被忽略的打包暂存目录（如 `desktop/src-tauri/target/` / `staged-sidecar/`），不得进入 Git、不得进入 `scan:published` 公开制品。
- `config/brand.public.json` 仅存中性默认值；`config/brand.schema.json` 严格校验覆盖字段、类型与空值语义，非法字段直接失败。
- **新客首装 `product-profile.json` 来源**：独立 App 首装时本机可能尚无 `~/.zymail/policies/product-profile.json`（缺失会导致 `assertProductProfileAvailable()` 抛 `PROFILE_UNAVAILABLE`）。方案明确区分两类发行构建：
  1. **公开默认构建**：不内置任何组织 URL/域名；首装引导收集用户提供的 Webmail URL 与账号并校验后写入本地 `policies/product-profile.json`。
  2. **受保护内部构建**：由受保护发行流程（具体托管位置见 §12 Q2）在构建期注入内部 `product-profile.json` 与品牌展示覆盖，发行回执记录配置摘要与签名来源；不得把内部域名写入公开仓库源码。
- Deep Link scheme 固定为中性 ASCII `zy-mail://`，不由 `BrandConfig` 或环境变量派生；App、CLI 与插件共用同一个协议常量。

### 3.3 ADR-03：唯一数据根、安装锚点与新版接管

**持久化数据根**为 `ZYMAIL_HOME`，默认 `~/.zymail`：

- `data/mail.db`、附件、`api-session*.json`、配置、策略、Skill 状态与升级作业均在此根下。
- 数据库路径不因 App、DSH 或 CLI 改变；禁止按壳各建一份数据库。
- `desktop/src-tauri/src/sidecar.rs` 启动 Node Sidecar 时须同时正确解析并传入 `ZYMAIL_HOME` 与（过渡期内）协调目录环境变量，避免壳与 Sidecar 各认一个根目录。

**运行协调根切换与防脑裂**：

- 目标态协调根为 `ZYMAIL_HOME/run/`（存放 `instance.lock`、`instance-lock.json` v2、控制端点发现信息与非秘密 desktop profile）。
- **硬前提**：在 `dsh-work` 同步支持读取 `ZYMAIL_HOME/run/instance-lock.json` 之前，不得单方面将 `coremail-standalone` 的锁路径从 `~/.coremail-local` 切走；否则两个宿主将各自写入不同锁文件、同时拉起两个 Sidecar 竞争写入同一 `mail.db`。切换协议须在 §4.2 与 §12 Q3 锁定（同步升版或双路径只读探测 + 单一权威写入）。

**老版本安装锚点（`coremail-installation-v1.json`）处理**：

- `src/install/store-location.js` 在锚点文件存在时会强制校验 `ZYMAIL_HOME === location.data_home`；`src/managed/shared-webui.js` 的 `readRunningSharedInstallation()` 还会校验运行目录等于旧 CLI release 路径，否则抛 `MANAGED_INSTALLATION_CONFLICT`。
- 接管流程必须显式检查 `coremail-installation-v1.json`：
  - 若其 `data_home` 指向被接管的唯一数据根且仅由旧独立 CLI 创建：接管前校验 `store_id`、所有权与磁盘 ACL（Windows），接管时归档/解除旧 CLI runtime 绑定并保留 `data_home` 不动；App 内置 Sidecar 在 `shellId === "coremail-standalone"` 下跳过旧 CLI 共享安装目录路径冲突校验。
  - 若该锚点同时被活动的 Forge 受管宿主持有：拒绝粗暴解除绑定，交由 Forge 受管协议协调或提示用户先退出冲突宿主。

**接管执行者按平台划分（消除 Linux 逻辑矛盾）**：

- **macOS / Windows**：由原生 App（`desktop/src-tauri/src/cli_migration.rs`）执行探测、用户确认、只读校验与停服移除。
- **Linux（无原生 App）**：不在 `cli_migration.rs` 中编写不可达的 `systemd` 移除代码；若需在 Linux 上退役旧独立常驻 WebUI 服务，由 `zy-mail` CLI / 安装升级命令承担 `systemd --user` 的探测、确认与移除。

**接管状态机（固定 6 步，保留显式用户确认）**：

1. **只读探测**：识别旧数据库（核实 `data/mail.db`）、旧进程、旧锁、`coremail-installation-v1.json` 及旧服务注册（LaunchAgent / Windows 计划任务）。
2. **只读校验**：检查 SQLite `PRAGMA quick_check(1)`、`PRAGMA user_version`（识别 `empty`/`v1`/`v2`/`future`）、`schema_migrations` 增量头（如 `v2-005-priority-rule-history`）与 WAL 可读性；若同时存在两个真实数据库、`future` epoch、未知迁移或锚点冲突，立即 fail-closed 退出，不触碰旧服务与旧数据。
3. **显式用户确认**：展示将停止/移除的旧服务名称、接管的数据根与会话处理方式（迁移或重登），用户点击“确认停用并接管”才继续；取消则原样退出、旧服务保持不变。
4. **停止并移除旧服务**：取得接管锁后停止并移除旧服务注册，确认旧进程退出，防止双写：
   - macOS 使用 `launchctl bootout gui/<uid> <plist>` + `launchctl disable gui/<uid>/com.zymail.webui`，并将旧 plist 归档移出 `~/Library/LaunchAgents/`（避免误留可复活项；替代弃用的 `unload -w`）。
   - Windows 使用 `schtasks /End` 后执行 `schtasks /Delete /TN "Zy-Mail WebUI" /F`（归档导出 XML 记录至备份目录）。
5. **继承数据与会话**：原地复用 `ZYMAIL_HOME`（零拷贝）；若旧数据确实位于 `~/.coremail-local` 或 `COREMAIL_LOCAL_DIR`，执行一次性迁移并记录来源，不保留两个活动数据根；旧明文 `api-session.json` 按 §3.4 处理。
6. **激活并落标**：启动新版本，写入接管完成标记与来源摘要。

失败语义只有两种：

- **预检或确认前失败**：不触碰旧服务、锚点与旧数据，修复后可直接重试。
- **停服后失败**：不得宣称成功，不得让新旧运行态同时活动，**不自动复活旧服务**；保留完整旧数据与归档的服务定义供诊断，界面与文档必须提供可执行的“重试接管”与“离线恢复诊断日志导出”入口（不得让用户陷入无客户端且无修复路径的死胡同）。

这是对 [原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md) 中 D2“全部状态统一放 `~/.coremail-local`”与 D5“留存禁用态服务”的显式修订。

### 3.4 ADR-04：写所有权、锁、会话迁移与批准能力

| 操作类别 | 合法入口 | 并发与持久化规则 |
| --- | --- | --- |
| 只读查询 | CLI、DSH、App | 只读 SQLite；不创建数据库或迁移 |
| 用户发起的草稿、修订、本地维护 | CLI、App 及共享应用用例 | 同一领域用例；短事务、WAL、`BEGIN IMMEDIATE`、有界重试与幂等键 |
| 批准授予 | **仅受保护 UI** | 不向 CLI/DSH 组合根导出批准用例；绑定 `draft_id/revision/content_hash/policy_fingerprint` |
| 批准消费与投递 | CLI/App 经共享投递用例 | 数据库状态机保证至多消费一次；未知回执只对账原 attempt |
| 后台增量同步、会话续期、搜索回填、迁移 | 任一合格进程的单一 leader | 通过 OS 锁/lease 单飞；维护与升级持有排他写门禁 |
| 管道游标与报告提交 | CLI/流水线或 App 经同一用例 | 幂等事务提交；不由界面层直接拼 SQL |

**会话安全与跨端兼容规则**：

- 系统钥匙串仅保存 32 字节 KEK；受管桌面模式 Cookie/SID 经 AES-256-GCM 加密写入 `api-session.<shellId>.json`。
- Keychain 拒绝访问时，`session-store.js` 保持纯内存 `memoryOnly: true`（严禁静默落盘明文），UI 显式告警“本次会话重启后需重新登录”并引导授权钥匙串。
- KEK 损坏轮换或密文损坏必须返回可诊断状态并引导重登。
- **接管期会话策略**：不得无说明地宣称“接管后自动保留旧 CLI 会话”。由于旧 CLI 写入明文 `api-session.json` 且无 `shellId`，而桌面端读取加密 `api-session.coremail-standalone.json`，二选一明确落地：（a）接管确认页明示“历史邮件与配置无损继承，首次启动需通过原生登录窗重新认证一次”，并安全清理旧明文会话文件；（b）在接管事务中通过新 KEK 导入验证后加密写入新文件并删除旧明文文件。此外，无头 CLI 在 App 未运行时无 KEK 无法解密桌面会话文件，需走 Broker 或 CLI 自身认证通道。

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

### 4.1 复用既有本地协议与壳安全收敛

| 契约 | 决策 |
| --- | --- |
| `RuntimeStdinHandshake` | 保持 `Object.freeze` 与非空 `canonicalAccountEmail` 不变量；只允许版本化扩展 |
| `instance-lock.json` v2 + `/control/attach-info` | 保持字节兼容和 OS 排他锁；终结点从锁文件动态发现 |
| `/internal/coremail-auth` | 保持 token、Origin 校验、单飞、超时与错误码；`body.auth` 统一为对象或 `null`（修正参考文档漂移）；CLI/DSH 不直接读取或写入浏览器 Cookie |
| `/api/auth/session-import` | 保持 `recordVerifiedSessionState(db)` 清理旧 `webui_sync_state` 失败状态的行为，避免登录后卡片滞留过期报错 |
| 私有 Sidecar HTTP | 仅绑定 loopback，随机端口、token、host-only `HttpOnly; SameSite=Strict` Cookie 与 Host 校验；不注册系统常驻服务；收敛 `capabilities/default.json` 的 `remote.urls` 与 `tauri.conf.json` 的 CSP，禁止通配任意 `http:`/`ws:`；release 构建关闭 `devtools` feature |

### 4.2 新增协议必须版本化

新增 Deep Link、控制请求和 `needs_user_action` 扩展前，在 `contracts/` 固化：

- `desktop-ipc` 的版本、能力协商、动作枚举、请求/响应 Schema、权限主体、幂等键、超时、并发和稳定错误码；至少覆盖状态查询、请求同步、请求登录、打开草稿审阅与取消。
- **协调根切换协议**：定义 `coremail-standalone` 与 `dsh-work` 从 `~/.coremail-local` 切向 `ZYMAIL_HOME/run/` 的最小兼容版本、双路径只读探测顺序、单一写入点与防双活测试。
- App 未运行时 CLI/DSH 的唤起和回执：由系统打开 Deep Link 后，调用方不得声称登录或批准已完成，必须轮询或提示用户回到原命令，并保留原 request ID。
- 多实例启动竞态、陈旧锁、socket/named-pipe 清理与 holder 退出后的接管结果。
- 新版本只与同一新版本线的 App、CLI 与 DSH 互认；检测到旧版组件时不承诺并行运行，应返回可诊断结果并引导安装新版本，由新版本完成接管。

### 4.3 Deep Link 只导航，不授权

- scheme 固定为 `zy-mail://`；仅接受白名单路由：打开应用、定位邮件、打开指定草稿的只读/审阅页、打开登录页。
- URL 不携带密码、验证码、Cookie、SID、正文或审批授权；ID 只作定位，不能替代数据库状态检查。
- `draft/<id>/approve` 只打开受保护审阅页，不自动批准或发送。App 每次重新读取草稿当前 revision、内容哈希、收件人、附件、线程目标和策略指纹；变化、过期或 actor 不符必须要求重新审阅。
- 冷启动与运行中唤起统一进入单实例路由队列（基于 `tauri-plugin-single-instance` 与 `instance-lock.json` v2 协调，以及 macOS `CFBundleURLTypes` / Windows `HKCU` 非提权注册）；畸形、未知、重复和跨站来源的唤起不得扩大权限。

### 4.4 批准能力只存在于受保护 UI 组合

- CLI、`dsh-mail` 与普通应用容器不暴露 approve/grant 方法，也不能通过 `--agent-json`、环境变量或文件 token 自我批准。
- 草稿预览只创建待审请求；批准请求的身份来自受保护本地会话，不采纳调用方声明的 `approved_by`。
- 保留现有约束：修订、内容、附件、收件人、线程目标或策略变化使批准失效；并发发送至多一次；未知回执只对账原 attempt。

---

## 5. 平台与入口支持矩阵

| 场景 | App | `dsh-mail` | CLI/Skills | 人工登录与批准 | 后台写入与旧服务接管 |
| --- | --- | --- | --- | --- | --- |
| macOS | 正式首期，零 Playwright 桌面载荷 | 正式 | 正式 | App WebView；不可用时按兼容策略启动一次性受保护 UI | App/DSH/CLI 经同一 leader/事务规则；App `cli_migration.rs` 接管旧 `LaunchAgent` |
| Windows | 正式首期，零 Playwright 桌面载荷 | 正式 | 正式 | 同上 | 同上；App `cli_migration.rs` 接管旧计划任务 |
| Linux | 本方案不新发原生 App | 正式/受管 | 正式 | 保有无头浏览器认证与一次性批准 UI，或附着已有 Broker | 无独立常驻服务；由 CLI/安装升级命令负责接管旧 `systemd --user`（不在 Rust `cli_migration.rs` 中实现） |
| 无图形环境 | 不适用 | 可使用受管宿主 | 查询/草稿/流水线可用；交互动作返回 `needs_user_action` | 必须由用户提供可完成认证/批准的受保护界面 | 查询和已授权本地写入可用；后台同步由一次性命令或宿主执行 |

App 关闭不等于 CLI 只读：本地查询、草稿准备、游标提交与维护仍可使用共享用例。需要人工登录或批准而当前没有受保护 UI 时，必须停在 `needs_user_action`，不得降级为 Agent 自签或无人值守批准。

---

## 6. 品牌、构建与安装身份

### 6.1 单一展示源

`config/brand.public.json` 是公开默认展示输入，构建时允许受保护发行工作流提供合法的覆盖文件；覆盖字段、类型、默认值和空值语义写入 `config/brand.schema.json`。优先级固定为“构建覆盖 > 公开默认”，非法字段直接失败。

构建脚本只生成到仓库外临时构建目录或 `OUT_DIR`（含图标资产、Tauri `--config` overlay、Rust `include!` 文件、Vite define 和插件打包暂存文件）。生成文件不进入源码目录、不进入 Git，也不作为后续构建的隐式输入。

### 6.2 稳定身份

- Bundle ID、安装目录识别、Keychain service、IPC namespace、Deep Link scheme、数据库路径、历史服务探测名（`com.zymail.webui` / `"Zy-Mail WebUI"`）与应用升级通道保持稳定。
- 展示名变化通过固定 Bundle ID 的升级完成，不创建第二个 App 身份；卸载程序不得因显示名变化留下另一份数据目录。
- 公共默认制品与内部发行制品分别记录构建来源、展示配置摘要、profile 摘要和签名；相同版本号不得悄悄产出无法区分来源的两种企业制品。

### 6.3 CLI 入口安装

App 菜单栏可以在用户确认后安装 `zy-mail` wrapper，但不能只创建指向 App 内部固定路径的软链：

- 使用原子生成的原生 wrapper 或兼容入口，记录它绑定的 App/CLI 版本与安装位置。
- App 升级、移动或卸载时必须续期或清理 wrapper；Windows 不假设普通用户有创建符号链接的权限。
- 已独立安装的 npm/CLI 不被 App 静默覆盖；多个候选入口必须可诊断并稳定选择。

---

## 7. 文件级改动原则

每个 PR 必须提交 `Create / Modify / Keep / Delete / Temporary shim` 文件操作表，并列出调用方、Schema、测试与发布闭包同步项。

### 7.1 桌面壳

| 现状 | 处理 |
| --- | --- |
| `desktop/src-tauri/src/bootstrap.rs`、`auth_webview.rs`、`ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs`、`commands.rs`、`lib.rs` | 保留现有职责，在测试保护下修复 §1.1 漂移（`resolve_uid_hint`、优雅退出/Job Object、`ZYMAIL_HOME` 透传、硬编码 `"Zy-Mail"` 展示名、按需拆分） |
| `desktop/src-tauri/tauri.conf.json`、`Cargo.toml`、`capabilities/default.json`、`build.rs` | 新增 `tauri-plugin-deep-link` / `tauri-plugin-single-instance`（及 macOS `CFBundleURLTypes` / Windows HKCU 非提权注册）、品牌 overlay、ACL 同步；收敛 `remote.urls` 与 CSP，release 构建关闭 `devtools` |
| 新增 Deep Link 处理 | 采用独立模块或现有生命周期接缝；覆盖 OS 注册、冷/热启动、单实例聚焦、畸形路由与卸载清理 |
| `desktop/src-tauri/src/cli_migration.rs` | 仅覆盖 macOS `LaunchAgent` 与 Windows 计划任务；补齐 `schema_migrations`/未来 epoch 只读校验、`bootout`/删除与归档、及停服后失败重试入口；不添加不可达的 Linux `systemd` 代码 |

### 7.2 DSH 两条边界

- `packages/dsh-mail/`：保持独立 npm 包与薄宿主；只经版本化 CLI/公开接口读取状态或请求 App 完成桌面动作。
- `src/managed/dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js`：保留 Forge 受管路径；涉及 `coremail-managed-v1/v2` 的变更必须先有兼容或升版协议，并同步 Forge runtime、离线包、签名与 release closure。

### 7.3 认证与 WebUI

- 从 `browser-session.js` 拆出并保留 Broker attach、会话导入、会话存储和刷新入口；只把 Playwright 作为无 Broker 时的兼容适配器。
- `login.js` 继续承担 `zy-mail login` 的公开命令编排；原生 App 可用时调用 Broker，不可用时按平台矩阵选择受保护浏览器流程。
- `src/webui/` 保留路由、静态资源、本地会话与批准页；只把“独立注册并常驻自启”的生命周期从产品面移除。
- 不删除 `browser-lock.js`、`desktop-browser-guard.js` 或页面路由，直到对应能力已有替代和回归测试。

### 7.4 安装、升级、锚点与离线能力

`src/install/` 的删除必须以能力为单位，而不是按文件体量：

| 能力 | 现状代表 | 处理 |
| --- | --- | --- |
| 独立常驻服务注册 | `service.js`、`scripts/install-service.js`、plist/计划任务模板 | 新版本接管时移除旧注册和旧进程；Linux 旧 `systemd --user` 移除收敛在 CLI/安装升级命令中；新版本不再安装旧独立 WebUI 服务 |
| 安装锚点与冲突检查 | `store-location.js`（`coremail-installation-v1.json`）、`src/managed/shared-webui.js` | 接管流程显式兼容/解除旧 CLI 锚点并保护 Forge 活动宿主；`coremail-standalone` 跳过旧 CLI `packageRoot` 冲突检查 |
| 安装身份、原子写、锁与完整性 | `atomic.js`、`lock.js`、`integrity.js`、`shared-installation.js` 等 | 保留或迁入 infrastructure；不得在无替代时删除 |
| runtime 激活、升级协调、备份与恢复 | `runtime.js`、`upgrade-coordinator.js`、`upgrade-service-recovery.js`、`payload.js` 等 | 吸收进新版本安装/接管器；在新版本自身完成接管与恢复闭环前不从代码删除 |
| 离线载荷与策略/CA | `offline.js`、`chromium-offline.js`、策略与 release 构建脚本 | 按支持矩阵保留；只有对应平台退场后才能删除 |
| wrapper 与 PATH | `wrapper.js`、`path-integration.js` | 保留并扩展 App 内置 CLI 安装、升级、卸载 |
| Skill 分发 | `skill.js` | 保留独立分发与回滚；新路径不能丢失宿主副本哈希校验 |

`scripts/stage-desktop-sidecar.mjs`、`scripts/validate-release-closure.js`、`scripts/build-release.js`、`scripts/desktop-release-assets.mjs`、`scripts/verify-release.js`、`scripts/verify-windows-release.ps1` 与相关 workflow 都是发布契约的一部分。任何路径迁移必须与代码同 PR 更新并在隔离制品上验证。

### 7.5 可选的结构整理

以下拆分只作为触达模块时的重构，不作为独立必达里程碑：

- `src/auth/api-session.js`：按 HTTP transport、会话刷新策略与用例编排拆分。
- `bin/zy-mail.js`：先提取命令分发与结果封装，保持所有现有命令和退出码。
- `src/services/daily-workflow*.js`、`human-compose-service.js`、`mail-draft-*.js`：按已有测试边界提取步骤，不先规定行数或文件数。
- `desktop/src-tauri/src/bootstrap.rs`、`commands.rs`、`ipc_server.rs`：在新增协议或测试覆盖后按状态机、Sidecar、控制服务器、Tauri command 边界拆分。

---

## 8. 实施、渠道切换与老用户接管

### 8.0 新线发布与渠道切换契约（Phase 1 开工前必须定稿）

现有 `.github/workflows/desktop-release.yml` 与 `scripts/desktop-release-assets.mjs` 强绑定于标准 Release 的 12 资产完整性校验，`src/db/migrations/supported-upgrade-sources.json` 当前目标仍为 `1.29.0`。为落实“旧线冻结、新渠道交付”，须先行明确以下 5 项参数（见 §12 Q1）：

1. 新线起始版本号（如主版本/次版本边界）及 `package.json` / `tauri.conf.json` / `Cargo.toml` / `packages/dsh-mail/package.json` 同步规则。
2. 新发行渠道标识、Git Tag 规范、Tauri 更新端点与旧 MegaCube dev 私服的物理隔离方式。
3. `dsh-coremail` 与 `zymail` 在新渠道下的 npm dist-tag 及与旧版的互认拒绝策略。
4. `desktop-release.yml` 与 `desktop-release-assets.mjs` 是否脱离旧 12 资产清单检查，改按新线资产集合签验。
5. `supported-upgrade-sources.json` 中对冻结旧版本接管来源的记录方式（保持 `migration_bundle_hash` 与 `policy_hash` 可校验）。

### Phase 1：新版本准备，旧线立即冻结

- 旧版本线停止更新：不再为旧线发布功能、兼容或迁移补丁。旧用户在 MegaCube dev 私服看到并安装的仍只是已冻结的旧版本，直到他们改从新渠道安装新版本。
- 修复 §1.1 已核验的源码漂移（`sidecar.rs` 优雅退出/`ZYMAIL_HOME`、`cli_migration.rs` 确认/移除/`schema_migrations` 校验、`capabilities/default.json`/CSP/`devtools` 收敛、硬编码展示名注入、`resolve_uid_hint`）。
- 完成 §3.2 新客 `product-profile.json` 首装来源、§3.3 安装锚点冲突处理、§4.2 `desktop-ipc` 与协调根切换契约。
- 接管器在新版本安装或首次启动流程内执行：只读探测与校验旧库/`schema_migrations`/WAL/安装锚点 → **用户显式确认** → 停止并移除旧服务注册 → 继承旧数据（及按 §3.4 处理会话）→ 激活新版本 → 写入接管完成标记。
- 停服后若失败，不自动复活旧服务，保留完整旧数据与服务归档供用户重试接管或导出脱敏诊断日志。

退出条件：用真实旧版本数据库（含 V1、V2、带 `v2-005-priority-rule-history` 与模拟 `future` epoch）、`coremail-installation-v1.json` 锚点、附件、配置、明文会话和三类旧服务（macOS `LaunchAgent`、Windows 计划任务由 App 验证；Linux `systemd --user` 由 CLI/安装器验证）夹具证明新版本可无损接管；接管成功后旧服务注册不存在且新版本成为唯一所有者。

### Phase 2：新版本发布与单向接管

- 新版本只通过 §8.0 约定的新发布渠道分发；旧用户无需先获得旧线更新，直接安装新版本即可。
- 新版本一次性完成旧服务移除和数据继承；旧 CLI/DSH 不要求与新版本并行运行，升级后统一使用新版本组件。
- 预检失败或用户取消的机器保持旧运行态不变；接管开始后失败由新版本提供重试接管入口，成功的机器只运行新版本。不维护新旧混合版本降级、双向调用或回退到旧服务的承诺。

退出条件：从冻结的旧版本直接安装新版本可完成接管；原有邮件、附件、策略与游标对账一致，会话按 §3.4 选定策略完成保留或重登；新版本重启、升级后仍持有唯一数据目录，旧服务不会复活；`dsh-work` 共存不出现双协调根脑裂。

### Phase 3：新线内清理旧实现

- 接管能力经过新版本实机验证后，后续新版本可以删除旧线专用的发布流水线、旧常驻服务实现和不再需要的兼容路径。
- 对冻结旧版本的**一次性数据导入/接管能力必须继续留在新版本中**，直到产品正式宣布不再支持从旧版本接管；删除旧文件前保留数据库、会话、锚点和服务移除的迁移测试。
- 本阶段只在新版本线内执行，不改变旧线冻结策略，不以代码行数或未标口径的 payload 数字作为验收条件。

---

## 9. 验收矩阵

### 9.1 现有门禁

每个 PR 继续运行与其范围匹配的现有门禁（注：纯文档 PR 仅触发 CI `quick-check`，被 `skipped` 的代码/平台 job 不视作已通过验证）：

- 源码与契约：`npm run ci`、`npm run check:imports`、`npm run typecheck`、`npm run validate:skill`、`npm run verify:upgrade-window`、`node scripts/validate-schema-boundary.js`、`node scripts/validate-release-closure.js`。
- 文档与安全：`npm run scan:sensitive`、`npm run docs:build`、`npm run behavior:eval`。
- 桌面：`desktop/src-tauri` 的 Rust 单测与 `npm run desktop:stage`/`desktop:build` 对应的隔离构建；桌面 staging 保持零 Playwright，并分别报告“JS/静态载荷（<= 15 MiB，不含 `node_modules` 与 Node 二进制）”“`node_modules`”“Node 24 二进制”“压缩安装包”四项实测值。
- 发行与升级：在授权环境中运行实际制品的安装、升级窗口、回滚和离线矩阵；只跑单元测试不能宣称发行就绪。

所有测试必须隔离 `HOME`、`ZYMAIL_HOME`、`COREMAIL_LOCAL_DIR`、临时 socket/pipe、密钥环与测试端口；不得触碰真实 `~/.zymail` 或用户会话。

### 9.2 必须新增的负向与故障用例

| 风险 | 验收场景 |
| --- | --- |
| 双数据库/双写/锚点冲突 | 旧 `~/.zymail`、旧 `~/.coremail-local`、`COREMAIL_LOCAL_DIR` 与 `coremail-installation-v1.json` 组合（含活动 Forge 宿主冲突场景）；验证不抛未处理的 `MANAGED_INSTALLATION_CONFLICT`；同一时刻 `coremail-standalone`/`dsh-work`/CLI 不产生双协调根或双 holder |
| 进程崩溃 | 新版本接管、Sidecar、同步、迁移、审批消费与投递被 `kill -9`；接管各阶段崩溃后不出现双写、旧服务不自动复活、旧数据可读并可重试接管；Windows 退出后 Job Object 无孤儿 Node 进程 |
| 旧线冻结与新版接管 | 从冻结旧版本直接安装新版本：macOS/Windows 经用户确认后彻底移除 `LaunchAgent`（`bootout` + 归档）或计划任务（`/Delete /F`），Linux 由 CLI/安装器移除 `systemd --user`；旧库行数、附件、配置、游标对账一致，取消确认时旧服务原封不动 |
| 接管失败与未来 schema | 旧库损坏、WAL 不可用、存在两个真实数据库、V1 未迁移、缺失 V2 增量迁移或 `user_version > 2` 时在停服前 fail-closed；停服后模拟失败时验证无双活、旧数据完整且“重试接管/导出诊断”路径可用 |
| 接管后单一运行态 | 接管成功后旧服务注册不存在、旧进程不能自动拉起；新版本重启与升级后仍独占数据目录，不出现旧服务复活或第二份数据库 |
| 人工闭环与会话策略 | WebView SID/Cookie 捕获（`body.auth` 对象/null 契约）、`recordVerifiedSessionState` 清零旧错、KEK 轮换、Keychain 拒绝降级为 `memoryOnly` 并提示重启重登、旧明文 `api-session.json` 迁移/清理、2FA 超时、网络中断、登录窗崩溃与重登 |
| 新客首装 Profile | 公开默认构建无 `policies/product-profile.json` 时引导配置而不报未捕获 `PROFILE_UNAVAILABLE`；内部构建正确注入且无公开仓泄露 |
| 批准边界与壳安全 | CLI/DSH 无法导入或调用批准用例；Deep Link 不自动批准/发送；变化/过期使旧批准失效；并发发送至多一次；非预期本机端口页面无法调用 Tauri 特权命令；CSP 拦截非预期 `http:`/`ws:`；release 构建不含 `devtools` |
| Deep Link/IPC | 畸形、超长、未知、重复、冷启动与并发唤起；错误 token、Origin/Host 不匹配、陈旧 socket、过期 nonce 与重放全部失败且无副作用 |
| 安装发布 | 在线与离线 macOS/Windows 包、签名与公证/验签、新线资产校验与来源摘要、Node/JS 升级中途失败回滚、wrapper 安装/升级/卸载、macOS/Windows 退出后清理 |
| Linux/无头 | 无原生 App 时登录、批准、查询、同步、旧 `systemd --user` 接管与定时入口均可完成或明确返回 `needs_user_action`；不因桌面改造静默失去能力 |

---

## 10. 替代方案与取舍

| 方案 | 结论 | 原因 |
| --- | --- | --- |
| 旧版本线继续更新并与新版本混合兼容 | 不采用 | 老用户只经 MegaCube dev 私服使用旧线；旧线立即冻结，过渡由新版本一次性接管，不维护双栈 |
| 保留独立常驻 WebUI，仅增加 Tauri 壳 | 不采用为终态 | 仍保留双守护进程、双 runtime 与安装冲突；新版本直接移除旧服务和其数据占用 |
| 立即全面 App 化并删除无头 Playwright/Linux 路径 | 不采用为本方案前置 | 会破坏现有平台与自动安装契约；只有在完成产品退场决定和替代 UI 后才可执行 |
| 把 105 个服务文件一次性迁入四层目录 | 不采用 | 对认证、单写者、发布冲突没有直接收益，扩大回归面；改为按本次接缝渐进提取 |
| App 独占全部 SQLite 写入 | 不采用 | App 关闭时破坏 Headless/CLI 自动化，且与 DSH 共存冲突；WAL + 事务 + 单 leader 更简单 |
| 所有状态迁到 `~/.coremail-local` | 不采用 | 会要求搬动已有 `~/.zymail/data/mail.db` 与存量数据；改为规范根兼容旧协调目录 |
| 在 Rust `cli_migration.rs` 中实现 Linux `systemd` 移除 | 不采用 | 本方案不新发 Linux 原生 App，放进 Tauri 壳会成为不可达死代码；改为由 CLI/安装升级命令承担 |
| 新版本自带接管器，而不是继续维护旧版本发布线 | 采用 | 冻结旧线即可停止继续扩大兼容面；新版本负责数据校验、旧服务移除与数据继承 |

次要负担必须接受：新版本要长期保留对旧数据格式、旧安装锚点和旧服务注册的一次性接管能力；WAL + lease 需要处理 `SQLITE_BUSY`、租约过期和长事务；保留无头认证意味着桌面与无头有不同认证适配器，必须共享同一会话存储和批准边界。

---

## 11. 风险与红线

| 风险 | 缓解措施 |
| --- | --- |
| 双数据根或协调根脑裂 | 接管前只读探测并 fail-closed；`dsh-work` 同步切换前禁止单方迁移 `instance-lock.json` 目录；接管后只保留一个活动数据根 |
| 旧安装锚点阻断启动 | 显式处理 `coremail-installation-v1.json` 与 `readRunningSharedInstallation()`，避免桌面 Sidecar 抛出 `MANAGED_INSTALLATION_CONFLICT` |
| 接管失败或新旧服务双写 | 预检失败或未确认时不触碰旧服务；确认后先彻底移除旧服务再写入，失败不自动复活旧服务并保留重试接管与诊断导出 |
| 两套 IPC/两套 Token | 复用 `instance-lock.json` v2、attach/auth broker 与运行时握手；新增协议统一版本化，不再维护平行实现 |
| 删除升级/离线能力 | 删除前逐能力映射并跑真实包矩阵，由新版本自身承接接管与恢复；不依赖冻结旧线发布替代版本 |
| 品牌配置泄漏到源码或改变升级身份 | 展示资源与 overlay 生成到仓库外/忽略目录；Bundle ID/Keychain/数据路径/旧服务探测名固定；公开与内部制品分别记录来源与签名 |
| 插件越权或 Forge 失效 | `dsh-mail` 只走公开出口；Forge 受管协议独立保留并做双版本验证 |
| 审批边界或特权命令被放宽 | 批准用例仅由受保护 UI 组合装配；CLI/DSH 无批准能力；Deep Link 只导航；收敛 `remote.urls`/CSP/release `devtools` |

不可破坏的红线：

1. 新版本接管不得破坏已有 `mail.db` 中的数据与已发布 migration 的 ID/checksum；需要 schema 演进时只允许追加式迁移，并在接管前验证旧数据可读。
2. `command-result-v1`、`product=zymail`、现有 CLI 命令与 Skill 契约的变更必须同步命令目录、Schema、帮助、生成参考与 Skill。
3. 批准只来自受保护 UI；Agent、CLI、DSH 和 Deep Link 参数不能自我授权或自动发送。
4. 任何发布、停服、权限或用户数据迁移都在明确授权和隔离验证范围内执行，不把“重构”当作越权依据。

---

## 12. 待拍板决策（Open Decisions）

以下 4 项存在跨仓库/跨渠道或与既有口径冲突，须在对应阶段开工前由项目负责人拍板，禁止在实现 PR 中静默假设：

| 编号 | 议题 | 备选方案 | 阻塞阶段 |
| --- | --- | --- | --- |
| **Q1** | **新线版本号、新渠道与发布流水线解耦** | 明确新线起始版本（主版本 vs 次版本）、新渠道/Tag/更新端点、`dsh-coremail` npm dist-tag，以及 `desktop-release-assets.mjs` 是否脱离旧 12 资产清单校验 | Phase 1 / §8.0 |
| **Q2** | **内部构建注入 `webmail_url` 与邮箱 `@` 后缀的载体** | （a）仅在私有维护仓库构建内部发行包并注入 `product-profile.json` + 品牌资源；（b）在公开仓受保护 CI Environment Secrets 中注入构建期 overlay（须确认与仓库 `AGENTS.md` “公开仓库仅使用 sanitized 模式、不读取企业策略 Secret”条款的对齐方式）；公开默认构建统一走首装向导录入 URL | Phase 1 / §3.2 |
| **Q3** | **`dsh-work` 与 `coremail-standalone` 协调根切换窗口** | （a）双仓库同步发版迁至 `ZYMAIL_HOME/run/`；（b）新线过渡期内保持 `~/.coremail-local`（仅作为纯 `run/` 锁目录、数据仍在 `~/.zymail`）直至 `dsh-work` 完成升级；（c）双方先实现双路径探测再切换写入点 | Phase 1 / §3.3 & §4.2 |
| **Q4** | **旧 CLI 明文 `api-session.json` 接管策略** | （a）确认页明示“首次启动重新登录一次”并清理旧明文文件（最小实现面、更安全）；（b）接管时验证并加密导入 `api-session.coremail-standalone.json` 后删除旧明文文件 | Phase 1 / §3.4 |
