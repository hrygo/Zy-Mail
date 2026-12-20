# 【品牌化 Mail】架构收敛与全面优化实施方案

> 适用范围：以受保护发行配置注入统一展示品牌，退役独立安装的常驻 WebUI 服务与 Forge 内置融合运行时，全权收回 `dsh-mail` 插件控制权，按 Clean Architecture / DRY / SOLID 实施全面优化，形成“原生 App + `dsh-mail`（标准插件）+ Agent CLI & Skills”三端交付，并与 Forge 保持轻量推广引导与原生互动。
> 现状基线：[技术架构](../ARCHITECTURE.md)、[原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md)、[dsh-mail 宿主边界](../specs/dsh-mail-host-surface.md)、[Agent 发送批准边界 v2](../specs/agent-send-approval-boundary-v2.md)、[发布与用户旅程](../specs/release-install-user-journeys.md)、[安装契约](../INSTALL.md)、[升级契约](../UPGRADE.md)、[文档规范](../README.md)。
> 实施原则：复用已有 Tauri 2 / WebView AuthBroker / 单实例与 SQLite 数据平面底座，**实施全面架构优化**。旧线在 MegaCube dev 私服立即冻结不再更新；新版本经新发布渠道交付，由新版本完成旧数据校验、旧常驻服务移除与数据继承，成功后成为唯一运行态。

---

## 0. 战略决策与核心范围

本方案确立四项核心边界：

1. **品牌单一真相源**：展示品牌由受保护构建配置统一注入并保持全端一致；公开仓库零组织标识硬编码，技术标识与用户数据保持兼容。
2. **彻底退役两类历史包袱**：
   - 退役**独立常驻 WebUI 服务**（不再注册 `launchd` / `systemd` / Windows 计划任务）。
   - 退役 **Forge 内置 `zy-mail`（`dsh-work` 融合态与 `coremail-managed` 受管宿主协议）**：Forge 侧已彻底回退内置融合态，原生 App（`coremail-standalone`）成为唯一桌面端引擎 holder，本仓库清理无跨仓阻塞。
3. **`dsh-mail` 控制权全权归属本项目**：`packages/dsh-mail/`（npm `dsh-coremail`、插件 ID `dsh-mail`）由本项目端到端控制协议、能力演进与发布，保持薄插件形态，全面对接本项目原生 App 与 CLI。
4. **Forge 轻量协同（推广引导 + 原生互动）**：Forge 不内置邮件运行时、不直接触碰 SQLite 与凭据，仅在合适入口引导用户安装本项目原生 App 及集成 `dsh-mail` 插件，并通过稳定公开的 `zy-mail://` Deep Link 与受控本地 IPC 与原生 App 做原生互动。

老用户过渡只保留一条路径：**旧线冻结，新线接管**。不设计新旧版本并存、混合运行或双栈回退。

本方案的明确非目标：

- 不将 Node.js / SQLite 核心后端重写为 Rust，不引入 workspaces 拆多包（在单仓 `src/` 内通过物理四层目录与静态导入门禁实现 Clean Architecture）。
- 在另立无头/Linux 认证退场 ADR 之前，不在全局范围内静默破坏无头 CLI 的受保护浏览器认证兼容路径（桌面载荷保持零 Playwright）。
- 不以主观代码缩减百分比或未标口径的 payload 数字作为验收门禁。

---

## 1. 现状基线、复用能力与已核验源码漂移

基于 `main` 基线源码核验的现状与处置策略：

| 领域 | 已验证现状（源码事实） | 全面优化决策 |
| --- | --- | --- |
| 原生壳 | `desktop/src-tauri/` 已有 Tauri 2、`bootstrap.rs`、`auth_webview.rs`、`ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs`、`commands.rs`；`lib.rs` 硬编码 `"Zy-Mail"`；`Cargo.toml` 缺 `tauri-plugin-deep-link` 与 `tauri-plugin-single-instance` | 复用核心底座，按 SRP 拆分 `bootstrap.rs`/`commands.rs`，补 Deep Link 与单实例唤起，收敛安全面并接入品牌注入 |
| 本地控制面 | `instance-lock.json` v2 + OS 排他锁 + `/control/attach-info` + `/internal/coremail-auth` 已实现；`src/auth/desktop-attach.js` 当前读取 `~/.coremail-local` 且 `VALID_HOLDERS` 含 `dsh-work` | 复用动态 UDS/Named Pipe 与锁协议；**随 `dsh-work` 退役，桌面 holder 收敛为唯一 `coremail-standalone`**，协调根统一迁至 `ZYMAIL_HOME/run/`（一次性探测旧 `~/.coremail-local`） |
| 桌面 Loader | `scripts/stage-desktop-sidecar.mjs` 剥离 Playwright 并执行冷启动冒烟；`MAX_JS_PAYLOAD_BYTES = 15 MiB` 仅统计源码与静态资源（不含 `node_modules` 与 Node 二进制） | 保留为零 Playwright 门禁，验收报告分四项（JS/静态载荷、`node_modules`、Node 24 二进制、安装包）独立记账 |
| 原生登录与会话 | `auth_webview.rs` + `desktop-attach.js` + `auth-broker-client.js` + `runtime-handshake.js` + `auth-session-import.js` 已跑通；`session-store.js` 按 `shellId` 分文件，受管模式 AES-256-GCM 加密、`sessionKey: null` 降级为纯内存 `memoryOnly: true` | 保持方案 B 与不可变握手契约；按 SRP 拆分 `src/auth/api-session.js` 并抽象 `AuthBrokerPort`；明确旧明文 `api-session.json` 接管策略（§3.4 / §11 Q4） |
| 数据根与安装锚点 | `src/paths.js` 经 `store-location.js` 读取 `coremail-installation-v1.json`，未绑定时默认 `ZYMAIL_HOME=~/.zymail`；`src/managed/shared-webui.js` 在锚点与运行目录不符时抛 `MANAGED_INSTALLATION_CONFLICT`；`sidecar.rs` 当前未透传 `ZYMAIL_HOME` | 统一持久化根与协调根至 `ZYMAIL_HOME`；`sidecar.rs` 透传 `ZYMAIL_HOME`；接管期显式归档清理旧 CLI 锚点并最终退役 `shared-webui.js` |
| Forge 受管层 | `src/managed/`（23 文件）承担 `dsh-work` 融合态、`coremail-managed-v1/v2`、`shared-*` 与 `lease.js`；`src/webui/routes/runtime-surface.js` 含 `embed-dsh` 分支 | **全面退役清理（Phase 2）**：Forge 侧已彻底回退，本仓库直接移除 `dsh-work` 融合画布与全部 Forge 受管协议代码，改由公开 Deep Link + 轻量 IPC 与 Forge 原生互动 |
| 标准 `dsh-mail` 插件 | `packages/dsh-mail/` 为独立 npm 包（包名 `dsh-coremail`，插件 ID `dsh-mail`，`cordis.patch.yml` 相对加载 `./src/index.mjs`） | **全权由本项目控制**：保持 0 斜杠命令、胶囊、面板、`zymail_status` 与 `servedBy: "bundle"` Skill；全面切为对接原生 App（Deep Link + IPC）与 CLI |
| 业务与 CLI 上帝文件 | `bin/zy-mail.js`（68.5 KB）、`src/auth/api-session.js`（75 KB）、`src/webui/server.js`（40.7 KB）、`src/services/`（105 扁平文件）、`desktop/src-tauri/src/bootstrap.rs`（43 KB）/`commands.rs`（38 KB） | **Phase 3 全面 Clean Architecture 拆分**：建立 `src/{domain,application,infrastructure,adapters}/` 四层结构与跨层依赖静态门禁 |

### 1.1 已核验的源码漂移与安全缺口（Phase 1 优先清零）

1. **`body.auth` 契约漂移**：[原生桌面端设计](../specs/design/2026-12-18-native-desktop-first-install-design.md) §2.3 写作 `string | null`，实际 `src/webui/routes/auth-session-import.js` 校验必须为对象或 `null`。
2. **Keychain 降级语义漂移**：实际 `src/auth/session-store.js` 在 `sessionKey === null` 时进入 `memoryOnly: true`（重启失效），不落盘明文。
3. **Sidecar 优雅退出未实现**：`desktop/src-tauri/src/sidecar.rs` 的 `shutdown()` 直接调用 `start_kill()`，未落地优雅关闭与 Windows Job Object 绑定验证；且未透传 `ZYMAIL_HOME`。
4. **`bootstrap.rs` 细节缺陷**：`resolve_uid_hint()` 返回 PID 而非真实 UID；须核验 `run_legacy_takeover()` 传入的 `db_path` 确为 `data/mail.db`。
5. **桌面壳安全面过宽**：`capabilities/default.json` 中 `remote.urls` 允许任意 `http://127.0.0.1:*/*` 与 `http://localhost:*/*`；`tauri.conf.json` CSP 允许任意 `http:`/`ws:`；`Cargo.toml` 无条件启用了 `devtools` feature。
6. **旧服务停用与 SQLite 校验不完整**：`cli_migration.rs` 使用弃用的 `launchctl unload -w` 留存 plist、Windows 仅 `/DISABLE` 未删除任务；`inspect_sqlite_schema_readonly()` 缺 `schema_migrations` 增量头、V1 存量表与 `user_version > 2` 未来 epoch 检查。

---

## 2. 目标架构：Clean Architecture 四层模型与三端闭环

严格执行**依赖倒置原则（DIP）**、**单一职责（SRP）**、**接口隔离（ISP）**与 **DRY 单一真相源**：

```text
+---------------------------------------------------------------------------------+
| 4. Delivery & Frameworks（最外层：协议转换、生命周期与宿主集成）                  |
| ┌─────────────────────┐  ┌─────────────────────┐  ┌──────────────────────────┐  |
| │ 原生 App（唯一 UI）  │  │ dsh-mail（本项目全控）│  │ Agent CLI & Skills       │  |
| │ desktop/ + webui/   │  │ packages/dsh-mail/  │  │ bin/zy-mail.js + skill/  │  |
| │ - 唯一桌面 holder   │  │ - 胶囊/面板/status  │  │ - --agent-json result-v1 │  |
| │ - AuthBroker/审批   │  │ - 唤起 zy-mail://   │  │ - 无头查询/草稿/管道      │  |
| └──────────┬──────────┘  └──────────┬──────────┘  └────────────┬─────────────┘  |
|            │                        │                          │                |
|            │  ▲ Forge 轻量协同（零内置运行时）：推广安装引导 + zy-mail:// & IPC   |
+------------┼────────────────────────┼──────────────────────────┼────────────────+
             │ (UDS / Named Pipe)     │ (CLI / 稳定出口 / IPC)   │ (Direct / IPC)
             ▼                        ▼                          ▼
+---------------------------------------------------------------------------------+
| 3. Interface Adapters（src/adapters/：输入校验、DTO 映射、权限与安全边界）        |
| - src/adapters/sidecar/  原生 App 私有本地 HTTP（无独立服务、无 embed-dsh）       |
| - src/adapters/cli/      command-catalog 单一真相源 + presenter + 按域 commands/ |
| - src/adapters/dsh/      DSH 受控摘要投影与状态适配（供 packages/dsh-mail 调用）  |
+---------------------------------------┬-----------------------------------------+
                                        ▼
+---------------------------------------------------------------------------------+
| 2. Application Use Cases（src/application/：单一业务编排真相源，DRY 核心）        |
| - mail / draft / action / knowledge / pipeline / auth                           |
| - 显式装配容器位于 src/composition/（组合根分离：批准用例仅向受保护 UI 装配）      |
+---------------------------------------┬-----------------------------------------+
                                        ▼
+---------------------------------------------------------------------------------+
| 1. Domain & Ports（src/domain/：零外部框架依赖，纯业务规则 + 端口契约）           |
| - Entities & Rules: Mail/Thread、classifyEmail(P0-P3)、Draft 审批状态机、CST 窗口|
| - Ports: MailStorePort, DraftStorePort, CoremailGatewayPort, KeychainPort,      |
|          AuthBrokerPort, ApprovalAuthorityPort, PipelineCursorPort              |
+---------------------------------------▲-----------------------------------------+
                                        │ (实现端口)
+---------------------------------------+-----------------------------------------+
| 3a. Infrastructure（src/infrastructure/：Driven Adapters）                      |
| - sqlite/ (WAL/事务/migrations) | coremail/ (纯 HTTP/EML) | keychain/            |
| - desktop-ipc/ (UDS/Pipe 客户端) | parsers/ | skill/ | platform/                |
+---------------------------------------------------------------------------------+
```

### 2.1 跨层依赖铁律（由 `scripts/check-imports.js` 静态强制）

| 源码层 | 允许 import | 严格禁止 import |
| --- | --- | --- |
| `src/domain/**` | `src/domain/**`、纯 Node 标准库（`node:crypto`、`node:url`） | `fastify`、`node:sqlite`、`undici`、`src/infrastructure/**`、`src/adapters/**`、`src/composition/**` |
| `src/application/**` | `src/domain/**`、`src/application/**` | `fastify`、`process.argv`、HTTP Request/Response、`src/adapters/**`、`src/infrastructure/**` |
| `src/infrastructure/**` | `src/domain/**`、对应驱动库（`node:sqlite`、`undici` 等） | `src/application/**`、`src/adapters/**`、`src/composition/**` |
| `src/adapters/**` | `src/application/**`、`src/domain/**`、`src/composition/**` | 跨适配器互调（如 `adapters/cli` 禁止 import `adapters/sidecar`） |
| `src/composition/**` | `src/domain/**`、`src/application/**`、`src/infrastructure/**` | `fastify` 请求对象、`process.argv`；CLI/DSH 组合根严禁装配 `ApproveDraft` 授予用例 |
| `packages/dsh-mail/**` | `zymail` 版本化 CLI 或稳定公共出口 | 直接打开 SQLite、深导入 `src/application/**` 或 `src/adapters/sidecar/**` |

---

## 3. 架构决策（ADR）

### 3.1 ADR-01：品牌与技术标识解耦

- 展示品牌由 `BrandConfig` 注入，覆盖 App 名称、图标、窗口标题、macOS 菜单（替换 `lib.rs` 硬编码 `"Zy-Mail"`）、关于页、托盘、NSIS 安装器与文档。公开仓库只保留中性默认值和占位资源。
- 固定不变的技术标识与历史探测标识：npm 包 `zymail`、CLI `zy-mail`、插件市场包 `dsh-coremail`、插件挂载 ID `dsh-mail`、`command-result-v1.product = "zymail"`、Keychain service `com.zymail.desktop.kek`、Bundle ID `com.zymail.desktop`、URL Scheme `zy-mail://`，以及旧服务探测常量 `com.zymail.webui.plist`、`com.zymail.webui`、`"Zy-Mail WebUI"`（严禁被品牌替换）。

### 3.2 ADR-02：品牌配置、敏感扫描与新客 Profile 来源

- `config/brand.public.json` 仅存公开中性默认值，`config/brand.schema.json` 校验覆盖字段；所有受保护展示覆盖、内部图标、Tauri overlay、Rust `include!`、Vite define 均生成到仓库外临时目录或被忽略的构建目录，不入 Git，确保 `npm run scan:sensitive`（含 `rejectUnreviewedBinaries: true`）与 `scan:published` 零告警。
- **新客首装 `product-profile.json` 来源**：
  1. **公开默认构建**：不内置组织 URL/域名；首装引导收集用户输入的 Webmail URL 与邮箱并校验落盘 `policies/product-profile.json`，不再触发未捕获的 `PROFILE_UNAVAILABLE`。
  2. **受保护内部构建**：按 §11 Q2 选定载体在构建期注入内部 `product-profile.json` 与品牌覆盖，发行回执记录配置摘要与签名。

### 3.3 ADR-03：唯一数据根、单一桌面 Holder 与新版接管

- **持久化数据根与协调根统一**：持久化数据根为 `ZYMAIL_HOME`（默认 `~/.zymail`，数据库 `data/mail.db`）；**由于 Forge 彻底放弃并回退内置 `zy-mail`（`dsh-work` 退役），桌面端 holder 唯一收敛为 `coremail-standalone`**，协调根直接统一至 `ZYMAIL_HOME/run/`（保存 `instance.lock`、`instance-lock.json` v2、控制端点发现信息与 `desktop-profile.json`）。`sidecar.rs` 启动 Sidecar 时同步透传 `ZYMAIL_HOME`。
- **老版本目录与安装锚点接管**：仅在首次接管时只读探测 `~/.coremail-local` / `COREMAIL_LOCAL_DIR` 与 `coremail-installation-v1.json` 锚点：
  - 若旧 CLI 锚点存在，接管前校验 `store_id`、所有权与 Windows ACL，接管时归档并解除旧 CLI runtime 绑定、保留 `data_home` 原地不动；不再保留 `shared-webui.js` 的 `packageRoot` 冲突拦截。
- **接管执行者按平台划分**：
  - **macOS / Windows**：由原生 App（`desktop/src-tauri/src/cli_migration.rs`）承担。
  - **Linux（无原生 App）**：由 `zy-mail` CLI / 安装升级命令承担 `systemd --user` 的探测、确认与移除，不在 `cli_migration.rs` 中写死代码。
- **固定 6 步接管状态机**：
  1. 只读探测（核实 `data/mail.db`、旧进程、旧锁、安装锚点与旧服务注册）。
  2. 只读校验（`PRAGMA quick_check(1)`、`PRAGMA user_version`、`schema_migrations` 增量头、WAL 可读性；存在双库、V1 未迁移、未来 epoch `> 2` 或损坏时 fail-closed）。
  3. **显式用户确认**（展示旧服务、数据根与会话处理方式，取消则原样退出）。
  4. 彻底停止并移除旧服务（macOS `launchctl bootout` + `disable` + 归档移出 plist；Windows `schtasks /End` + `schtasks /Delete /F` 并归档 XML）。
  5. 继承数据（原地零拷贝复用 `~/.zymail`；若旧数据位于 `~/.coremail-local` 则执行一次性迁移并记录来源，不留双活动根）并按 §3.4 处理会话。
  6. 激活新版本并写入接管完成标记。
- **失败语义**：预检或确认前失败不触碰旧服务与数据；停服后失败不宣称成功、不自动复活旧服务，保留完整旧数据与归档服务定义，界面提供“重试接管”与“导出脱敏诊断日志”出口。

### 3.4 ADR-04：写所有权、锁、会话安全与批准边界

| 操作类别 | 合法入口 | 并发与持久化规则 |
| --- | --- | --- |
| 只读查询 | CLI、`dsh-mail`、App | 只读 SQLite；不建库不迁移 |
| 用户发起草稿、修订、本地维护 | CLI、App 经共享应用用例 | 短事务、WAL、`BEGIN IMMEDIATE`、有界重试与幂等键 |
| 批准授予 | **仅受保护 UI 组合根** | CLI / `dsh-mail` / Forge 均无批准能力；绑定 `draft_id/revision/content_hash/policy_fingerprint` |
| 批准消费与投递 | CLI / App 经共享投递用例 | 数据库状态机至多消费一次；未知回执只对账原 attempt |
| 后台同步、续期、搜索回填、迁移 | 唯一 leader（首选原生 App） | OS 排他锁单飞；维护/升级持排他写门禁 |
| 管道游标与报告提交 | CLI / 流水线 / App 经同一用例 | 幂等事务提交 |

- **会话存储**：钥匙串仅存 32B KEK；受管桌面模式 AES-256-GCM 密文写入 `api-session.coremail-standalone.json`；Keychain 拒绝访问时严格保持纯内存 `memoryOnly: true`（不落盘明文）并明确提示重启需重登；旧 CLI 明文 `api-session.json` 接管策略见 §11 Q4。

### 3.5 ADR-05：Forge 退出内置与 `dsh-mail` 单主控权

- **彻底放弃 Forge 内置运行时**：不再维护 `dsh-work` 融合态、`?embed=dsh` 内嵌画布以及 `src/managed/` 中的全部 Forge 受管协议（`dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js`、`shared-*`、`lease.js`）。
- **`dsh-mail` 100% 归本项目掌控**：
  - 保留稳定的插件标识（npm `dsh-coremail`、插件 ID `dsh-mail`、`cordis.patch.yml` 相对路径 `./src/index.mjs`）、零斜杠命令、输入区胶囊、邮件面板、`zymail_status` 只读工具与 `servedBy: "bundle"` Skill。
  - 面板内点击“打开工作台 / 去登录 / 审批发送”统一经由 `zy-mail://` Deep Link + 本地控制 IPC 唤起原生 App；未安装原生 App 时展示下载安装引导。
- **Forge 轻量协同契约（推广引导 + 原生互动）**：
  - **推广与引导**：Forge 在合适入口展示原生 App 安装入口与 `dsh-mail` 插件一键启用/集成引导（通过公开安装探测接口或只读健康状态判断是否已安装/就绪）。
  - **原生互动**：Forge 可通过稳定公开的 `zy-mail://` Deep Link 唤起原生 App（打开主界面、定位邮件、审阅草稿、唤起登录），或通过受控本地控制面（仅只读状态/未读概览与焦点唤起，无凭据、无写库、无自动发送）实现原生级联动。

### 3.6 ADR-06：平台与无头认证边界

- 桌面载荷保持零 Playwright（`stage-desktop-sidecar.mjs` 强制剥离并冒烟）。
- 无头 CLI 与 Linux 场景优先附着原生 App Broker；无 Broker 时保留现有一次性受保护浏览器认证与批准页面作为兼容路径，不注册常驻服务。全局移除 `playwright-core` 另立退场 ADR。

---

## 4. 跨端协议与安全收敛

### 4.1 本地协议与桌面壳安全收敛

| 契约 | 决策 |
| --- | --- |
| `RuntimeStdinHandshake` | 保持 `Object.freeze` 与非空 `canonicalAccountEmail` 不变量；`shellId` 桌面端唯一值为 `coremail-standalone` |
| `instance-lock.json` v2 + `/control/attach-info` | 保持字节兼容、OS 排他锁与动态 UDS/Named Pipe 端点发现；目录统一至 `ZYMAIL_HOME/run/` |
| `/internal/coremail-auth` & `/api/auth/session-import` | 统一 `body.auth` 为对象或 `null`；保持 `recordVerifiedSessionState(db)` 清理旧失败态 |
| 桌面壳 ACL / CSP / DevTools | 收敛 `capabilities/default.json` 的 `remote.urls`（禁止通配任意端口）；收敛 `tauri.conf.json` CSP（禁止通配任意 `http:`/`ws:`）；`Cargo.toml` 将 `devtools` 拆为可选调试 feature，release 默认关闭 |

### 4.2 版本化新增契约（落盘 `contracts/`）

1. **`contracts/desktop-ipc.schema.json`**：定义本地控制面版本、能力协商、动作枚举（状态查询、只读概览、请求同步、请求登录、打开草稿审阅、聚焦窗口、取消）、权限主体、幂等键、超时与稳定错误码；供 CLI、`dsh-mail` 与 Forge 原生互动共用。
2. **`contracts/deep-link-v1.schema.json`**：固定 scheme `zy-mail://`，仅允许白名单只读导航路由：
   - `zy-mail://open`
   - `zy-mail://mail/<message_id>`
   - `zy-mail://draft/<draft_id>/approve`（只打开受保护审阅页，不自动批准/发送）
   - `zy-mail://auth/login`
   - 禁止 URL 携带凭据、正文或授权参数；配合 `tauri-plugin-deep-link` + `tauri-plugin-single-instance`（及 macOS `CFBundleURLTypes` / Windows `HKCU` 非提权注册）统一处理冷/热启动、聚焦与畸形路由拦截。
3. **`contracts/forge-integration-v1.schema.json`**：定义 Forge 侧安装探测、插件集成引导与原生互动（Deep Link + 只读状态查询）的稳定公开边界，明确零内置运行时、零凭据接触、零审批授权。

---

## 5. 平台与入口支持矩阵

| 场景 | 原生 App | `dsh-mail` | CLI / Skills | Forge 协同 | 后台写入与旧服务接管 |
| --- | --- | --- | --- | --- | --- |
| macOS | 正式，零 Playwright | 正式（本项目全控） | 正式 | 引导安装/插件 + `zy-mail://` & 轻量 IPC 互动 | 唯一桌面 holder；App `cli_migration.rs` 接管旧 `LaunchAgent` |
| Windows | 正式，零 Playwright | 正式（本项目全控） | 正式 | 同上 | 同上；App `cli_migration.rs` 接管旧计划任务 |
| Linux | 本方案不新发原生 App | 正式 | 正式 | 引导插件/CLI | 无独立常驻服务；由 CLI/安装升级命令接管旧 `systemd --user` |
| 无图形环境 | 不适用 | 按需 | 查询/草稿/管道可用；交互动作返回 `needs_user_action` | 不适用 | 一次性命令执行；不降级为 Agent 自签批准 |

---

## 6. 全面优化文件级蓝图（删 / 拆 / 合）

每个实施 PR 均须附带精确的 `Create / Modify / Keep / Delete` 清单并同步更新测试与发布闭包。

### 6.1 彻底删除（Phase 2 & Phase 4）

- **Forge 受管层与融合态（全面清零）**：
  - `src/managed/` 全部 23 个文件（`dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js`、`shared-webui.js`、`shared-service.js`、`shared-controller.js`、`shared-authorization.js`、`shared-channel.js`、`shared-release.js`、`shared-mailbox.js`、`shared-legacy.js`、`shared-worker.js`、`lease.js`、`controller.js`、`release.js`、`install.js`、`worker.js`、`product-worker.js`、`probe.js`、`trust.js`、`local-store.js`）
  - `src/webui/routes/runtime-surface.js` 中的 `embed-dsh` 分支与相关反代/嵌入逻辑
  - `scripts/coremail-forge-release.js`、`scripts/coremail-managed*.js`
- **独立常驻 WebUI 服务与旧线专用脚本**：
  - `config/com.zymail.webui.plist`、`scripts/install-service.js`、`src/cli/webui-service.js`、`src/cli/webui-url.js`
  - `src/install/` 中专属于独立常驻服务注册与旧版在线常驻引导的模块（`service.js`、`shared-service-handoff.js`、`shared-release-install.js` 等）；保留并迁入 `src/infrastructure/` 的基础能力仅限：原子写/锁/完整性、Skill 分发与回滚、wrapper/PATH 集成、以及升级/离线迁移所需基础工具

### 6.2 全面拆分上帝文件（Phase 1 & Phase 3，SRP）

| 现状文件 | 拆分目标 |
| --- | --- |
| `desktop/src-tauri/src/bootstrap.rs` (43 KB) + `commands.rs` (38 KB) | `state_machine.rs`、`sidecar.rs`（补优雅退出/Job Object/`ZYMAIL_HOME`）、`auth_webview.rs`、`ipc_server.rs`、`deep_link.rs`、`cli_installer.rs`、`brand.rs`、`commands.rs`（薄转发层） |
| `src/auth/api-session.js` (75 KB) + `browser-session.js` + `login.js` | `src/domain/auth/`（策略/规则）+ `src/infrastructure/coremail/`（纯 HTTP/EML）+ `src/application/auth/`（刷新/导入/交互登录编排）+ `AuthBrokerPort`（原生 Broker 优先，兼容适配器隔离） |
| `bin/zy-mail.js` (68.5 KB) | 薄入口 `bin/zy-mail.js` + `src/adapters/cli/commands/{mail,draft,action,pipeline,knowledge,auth,doctor}.js` + `command-catalog.js` 单一真相源 |
| `src/webui/server.js` (40.7 KB) + `routes/mail-drafts.js` / `mail.js` | `src/adapters/sidecar/server.js`（仅私有 loopback + 握手 Token）+ 薄路由（业务逻辑全部下沉 `src/application/`） |
| `src/services/daily-workflow*.js`、`human-compose-service.js`、`mail-draft-*.js` 等核心域 | 按聚合域收口至 `src/domain/{mail,draft,action,pipeline,auth}` 与 `src/application/{mail,draft,action,knowledge,pipeline,auth}`，由 `src/composition/` 显式装配 |

---

## 7. 自动化静态门禁（固化至 `npm run ci`）

1. **Clean Architecture 跨层依赖门禁（升级 `scripts/check-imports.js`）**：从现有 5 模块冒烟升级为全仓 ESM 依赖图校验，违反 §2.1 矩阵直接失败并输出违例链路。
2. **契约与 Skill 一致性门禁**：保持 `generate-command-reference.js --check`、`npm run validate:skill`、`validate-schema-boundary.js`、`validate-release-closure.js` 全绿。
3. **零遗留回归门禁（Phase 2/4 生效）**：断言无 `src/managed/`、无 `embed-dsh`、无 `com.zymail.webui.plist`；`stage-desktop-sidecar.mjs` 断言桌面载荷零 Playwright 并分四项报告体积；`npm run scan:sensitive` 断言零组织标识与未审二进制泄漏。

---

## 8. 分阶段全面优化路线（4 个可独立合入与回滚的 Phase）

### 8.0 新线发布与渠道切换前置定稿（Q1/Q2/Q4 已拍板）

**Q1 · 新线版本、渠道与三件套资产**

- 起点版本 `2.0.0`。`package.json`、`package-lock.json`、`packages/dsh-mail/package.json`（含 `dependencies.zymail`）与产品文档首部版本同一次同步至 `2.0.0`。旧线冻结在 `1.30.0`，不再新增 `1.x` 发布。
- 新线唯一正式来源是 GitHub Release 标签 `v<major>.<minor>.<patch>`（起点 `v2.0.0`）；公开仓继续只含中性标识，受保护展示品牌覆盖仅由仓库外构建输入注入。旧 MegaCube `development/dev` 渠道停写，标签保持 `1.30.0`，不指向新线；新线不向旧私服发布。
- npm 公共源 `https://registry.npmjs.org`：`zymail` 与 `dsh-coremail` 同版发布，`latest` 仅指向新线 `2.x`；`v2` dist-tag 用作首版候选指针，验收通过后再推进 `latest`。新线不再发布 `@zymail-release/*` 索引/安装器制品。新线客户端拒绝把 `1.x` 当作可更新候选；冻结的 `1.x` 客户端从旧渠道拿不到 `2.0.0`，两者不互认、不混跑。
- Tauri 不新增 updater 插件；桌面更新与 CLI 共用 GitHub Release 的 `latest.json` 端点 `https://github.com/hrygo/Zy-Mail/releases/latest/download/latest.json`，由安装引擎验签后安装。
- 新线三件套资产（`desktop-release-assets.mjs` 按此校验，不再要求旧 12 项清单）：
  1. 原生安装包：`Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg`、`Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe`
  2. CLI/Skills：`zymail-2.0.0.tgz`
  3. `dsh-mail` 标准插件：`dsh-coremail-2.0.0.tgz`
  校验与更新元数据：`SHA256SUMS`、`latest.json`。
- `src/db/migrations/supported-upgrade-sources.json` 将冻结旧线 `1.30.0` 登记为新线唯一一次性接管来源（原地校验、停服、数据接管）；`2.x` 之后的新线版本以新线自身为升级来源。

**Q2 · 内部构建 profile 与品牌覆盖注入载体**

采用 (a)：仅私有维护构建从仓库外受保护输入注入 `product-profile.json` 与品牌覆盖（`config/brand.schema.json` 校验，生成物仅落在仓库外或 gitignore 的构建目录），不把组织 URL、域名后缀或品牌资源写入公开仓，也不使用公开仓 CI Environment Secrets 的 (b) 路线；`AGENTS.md` 的公开仓 sanitized 规则保持不变。公开默认构建不内置组织 profile：首装向导收集 Webmail URL 与邮箱，校验后原子写入 `policies/product-profile.json`。

**Q4 · 旧 CLI 明文 `api-session.json` 接管策略**

采用 (a)：接管确认页明示「首次启动需重新登录一次」；用户确认接管后清除旧明文 `api-session.json`（不导入、不复制、不落盘），新线会话只经原生 WebView AuthBroker 登录写入钥匙串/受保护会话存储。取消确认则原样退出、旧文件不动。


### Phase 1：底座加固、品牌真相源、Deep Link & Forge 互动契约与接管完备化

- 修复 §1.1 全部源码漂移（`sidecar.rs` 优雅退出/Job Object/`ZYMAIL_HOME`、`resolve_uid_hint`、`body.auth` 契约、硬编码 `"Zy-Mail"`、`cli_migration.rs` 显式确认/`bootout`/删除/`schema_migrations` 与未来 epoch 校验、停服失败重试与诊断导出）。
- 收敛桌面壳安全面（`capabilities/default.json` `remote.urls`、`tauri.conf.json` CSP、`Cargo.toml` release 关闭 `devtools`）。
- 落地 `config/brand.schema.json`、`config/brand.public.json` 与构建期生成脚本（输出到仓库外/构建目录）；补齐公开构建新客首装 `product-profile.json` 引导。
- 固化 `contracts/{desktop-ipc,deep-link-v1,forge-integration-v1}.schema.json`，在 Tauri 中接入 `tauri-plugin-deep-link`、`tauri-plugin-single-instance` 与 `zy-mail://` 路由。
- 实现 App 内置 `zy-mail` CLI wrapper 原子安装/升级/卸载（不假设 Windows 符号链接权限，不静默覆盖已有独立 CLI）。
- 退出条件：三类旧服务（macOS/Windows 由 App、Linux 由 CLI）与旧数据/锚点夹具接管实测通过；`cargo test`、`cargo clippy`、`npm run ci`、`scan:sensitive` 全绿。

### Phase 2：彻底退役 Forge 受管层与独立 WebUI 常驻服务，`dsh-mail` 统一主控

- 移除 `src/managed/` 全部 23 文件、`embed-dsh` 分支、`scripts/coremail-forge-release.js` 与 `coremail-managed*.js`；`desktop-attach.js` 与 `runtime-handshake.js` 的桌面 holder 唯一收敛为 `coremail-standalone`，协调根统一切至 `ZYMAIL_HOME/run/`。
- 改造 `packages/dsh-mail/`：全权由本项目控制，移除旧外部浏览器与受管服务启动逻辑，全面接入 `zy-mail://` Deep Link 与 `desktop-ipc`；未安装原生 App 时展示下载安装引导；保持 0 斜杠命令、胶囊、面板、`zymail_status` 与 `servedBy: "bundle"` Skill。
- 退役独立常驻 WebUI 服务注册入口（`com.zymail.webui.plist`、`install-service.js`、`webui-service.js`）；同步更新 `skill/SKILL.md`、`AGENTS.md` 与 `docs/specs/dsh-mail-host-surface.md`。
- 退出条件：原生 App、`dsh-mail` 插件（DSH 宿主重启实测）、Agent CLI 与 Forge 轻量互动（安装引导 + `zy-mail://` 唤起）四方闭环实测通过。

### Phase 3：Clean Architecture / DRY / SOLID 核心域全面重构

- 建立 `src/{domain,application,infrastructure,adapters,composition}/` 目录并启用 `scripts/check-imports.js` 跨层依赖门禁。
- 按接缝拆分 `src/auth/api-session.js`、`bin/zy-mail.js`、`src/webui/server.js`、`desktop/src-tauri/src/{bootstrap,commands}.rs` 及核心域服务（`draft`、`mail`、`action`、`pipeline`、`knowledge`）。
- 组合根严格隔离：批准授予用例仅注入受保护 UI 组合根，CLI / `dsh-mail` 组合根物理不可达。
- 退出条件：`check-imports.js` 零违例；全量 CLI 兼容测试、审批状态机测试、同步/查询/日报测试与 Rust 单测 100% 通过。

### Phase 4：新线发布流水线收敛与历史债务清零

- 重构 `.github/workflows/desktop-release.yml` 与 `scripts/desktop-release-assets.mjs`，收敛为三件套新线发行：
  1. 原生安装包（macOS `aarch64`/`x64` `.dmg` + Windows `x64` Evergreen/离线 NSIS `.exe`）
  2. `zymail` CLI + Skills 包
  3. `dsh-coremail` DSH 标准插件包
- 清理 `src/install/` 与 `scripts/` 中已无调用方的旧线常驻服务与在线引导脚本；**保留冻结旧版本的一次性数据/服务接管能力与回归测试**，直至正式宣布停止接管旧版本。
- 退出条件：`npm run ci`、`npm run verify`、macOS/Windows 真实安装包（含冻结旧版原地接管与全新首装）全绿。

---

## 9. 验收矩阵

### 9.1 现有与新增门禁

- 源码与契约：`npm run ci`、`npm run check:imports`（升级后含跨层依赖图）、`npm run typecheck`、`npm run validate:skill`、`npm run verify:upgrade-window`、`node scripts/validate-schema-boundary.js`、`node scripts/validate-release-closure.js`。
- 文档与安全：`npm run scan:sensitive`、`npm run docs:build`、`npm run behavior:eval`。
- 桌面：`cargo clippy --all-targets -- -D warnings`、`cargo test`、`stage-desktop-sidecar.mjs --assert-budget`（零 Playwright + 四项体积明细）。
- 测试隔离红线：全部测试隔离 `HOME`、`ZYMAIL_HOME`、`COREMAIL_LOCAL_DIR`、临时 socket/pipe、钥匙串与端口，严禁触碰真实 `~/.zymail`。

### 9.2 必须覆盖的负向与故障用例

| 风险 | 验收场景 |
| --- | --- |
| 锚点冲突与双数据根 | 旧 `~/.zymail`、旧 `~/.coremail-local`、`COREMAIL_LOCAL_DIR` 与 `coremail-installation-v1.json` 组合；验证接管后唯一数据根与协调根 `ZYMAIL_HOME/run/`，无未处理 `MANAGED_INSTALLATION_CONFLICT` |
| 进程崩溃与清理 | 接管、Sidecar、同步、审批消费与投递 `kill -9`；停服后失败无双活、旧服务不复活、旧数据可读且可重试接管；Windows 退出后 Job Object 无孤儿 Node 进程 |
| 旧线接管（三平台） | macOS/Windows 经用户确认彻底移除 `LaunchAgent`（`bootout` + 归档）或计划任务（`/Delete /F`），取消确认时原封不动；Linux 由 CLI 移除 `systemd --user`；旧库、附件、配置、游标对账一致；未来 epoch `> 2` 或损坏库在停服前 fail-closed |
| 会话与首装 Profile | WebView 捕获（`body.auth` 对象/null）、`recordVerifiedSessionState` 清零旧错、KEK 轮换、Keychain 拒绝降级为 `memoryOnly` 并告警、旧明文 `api-session.json` 按 Q4 策略处理；公开默认构建无 `product-profile.json` 时首装引导成功 |
| 批准边界与壳安全 | CLI/`dsh-mail`/Forge 无法调用批准用例；Deep Link 不自动批准/发送；变化/过期使批准失效；非预期本机端口无法调 Tauri 特权命令；CSP 拦截非预期 `http:`/`ws:`；release 无 `devtools` |
| Forge 互动与 `dsh-mail` | 未装原生 App 时展示下载引导；已装时通过 `zy-mail://` 精准唤起定位/审阅/登录；畸形/超长/重复/冷启动唤起安全无副作用；`dsh-mail` 保持 0 斜杠命令与 `servedBy: "bundle"` |

---

## 10. 风险与不可破坏红线

| 风险 | 缓解措施 |
| --- | --- |
| 旧线数据损坏或双写 | 预检只读 fail-closed；经用户确认先彻底移除旧服务再激活新运行态；停服后失败不复活旧服务，提供重试接管与诊断导出 |
| 清理 `src/managed/` 误伤发布闭包 | Phase 2 同步清理 `validate-release-closure.js`、`dsh-mail` 引用与测试，CI 全量校验闭包完整性 |
| 品牌配置泄漏或破坏升级身份 | 覆盖与图标仅生成到仓库外/构建目录；Bundle ID、Keychain service、数据根、历史服务探测名固定不变 |
| 审批边界或壳安全面回归 | 组合根物理隔离批准用例；静态门禁拦截跨层导入；收敛 `remote.urls`/CSP/release `devtools` |

不可破坏的红线：

1. 不破坏已有 `mail.db` 数据与已发布 migration 的 ID/checksum；schema 演进仅允许追加式迁移。
2. `command-result-v1`、`product=zymail`、CLI 命令与 Skill 契约变更必须同步命令目录、Schema、帮助与 `SKILL.md`。
3. 批准只来自受保护 UI；Agent、CLI、`dsh-mail`、Forge 与 Deep Link 参数均不能自我授权或自动发送。
4. 任何发布、停服、权限或数据迁移都在明确授权与隔离验证范围内执行。

---

## 11. 已拍板决策（Q1/Q2/Q4）

原 Q3（`dsh-work` 协调根双宿主切换）已随 **Forge 彻底放弃并回退内置 `zy-mail`** 而关闭。Q1/Q2/Q4 已在 Issue #9 拍板，结论见 §8.0：

| 编号 | 结论 | 落地约束 |
| --- | --- | --- |
| Q1 | 新线起点 2.0.0；GitHub Release `v2.x` + 公共 npm `latest`/`v2`；旧 MegaCube 渠道冻结在 1.30.0；三件套资产 + `SHA256SUMS`/`latest.json` | §8.0、#23 |
| Q2 | (a) 仅仓库外受保护构建输入注入 profile/品牌；公开默认构建走首装向导 | §3.2、#11 |
| Q4 | (a) 接管确认页明示首次启动重登一次，并安全清理旧明文会话文件 | §3.4、#13 |
