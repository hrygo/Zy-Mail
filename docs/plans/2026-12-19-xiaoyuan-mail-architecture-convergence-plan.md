# 【小原 Mail】架构收敛与整洁重构实施方案

> 适用范围：`Zy-Mail` 仓库向 **小原 Mail** 原生桌面 App + `dsh-mail`（DSH 标准插件）+ Agent CLI & Skills 三端形态收敛的架构设计、代码重构蓝图、静态门禁与分阶段实施计划。  
> 参考基线：[技术架构](../ARCHITECTURE.md)、[dsh-mail 宿主界面边界](../specs/dsh-mail-host-surface.md)、[Agent 发送批准边界 v2](../specs/agent-send-approval-boundary-v2.md)、[文档目录规范](../README.md)。

---

## 1. 架构决策记录（ADR）

| 决策项 | 最终决策 | 核心理由与取舍 |
| --- | --- | --- |
| **ADR-01 品牌与标识解耦** | 展示品牌统一为 **小原 Mail**；技术标识保持稳定 ASCII（npm 包 `zymail`、CLI `zy-mail`、插件 ID `dsh-mail`、数据目录 `~/.zymail`、Bundle ID `com.zymail.desktop`、URL Scheme `xiaoyuan-mail://`） | 保持 `~/.zymail` 与 `dsh-mail` 挂载键稳定，确保存量用户数据与 DSH 宿主契约零破坏；展示层文案、图标、默认地址与邮箱域名后缀由单一 `BrandConfig` 编译期注入 |
| **ADR-02 产品形态收敛** | 彻底退役**独立常驻 WebUI Server**（含 `launchd` / `systemd` / Windows 计划任务、外部浏览器引导页、离线 Chromium 发行链）；收敛为 **原生 App（小原 Mail）+ `dsh-mail`（DSH 标准插件）+ Agent CLI & Skills** 三端架构 | 消除多版本 runtime 冲突（如 `MANAGED_INSTALLATION_CONFLICT`）与双轨守护进程运维成本；`webui/` 保留为原生 App 私有渲染引擎，随 App 生命周期启停 |
| **ADR-03 认证与审批收口** | 彻底移除生产依赖中的 `playwright-core` 及离线 Chromium；所有交互式登录、2FA 与草稿人工批准唯一收口到 **小原 Mail 原生 App（WebView Auth Broker + 审批界面）** | `playwright-core` 与 `browser-lock.js` 是最重的依赖和故障源（锁泄漏、Chromium 体积、跨平台版本漂移）；CLI / `dsh-mail` 通过本地 IPC 与 `xiaoyuan-mail://` Deep Link 唤起原生 App 完成人工闭环（无桌面纯服务器环境不在支持范围内） |
| **ADR-04 仓库组织策略** | 保持单仓单根 `package.json`（保留 `packages/dsh-mail` 独立子包），在 `src/` 内建立严格四层物理目录并通过 `scripts/check-imports.js` 静态强制依赖方向，不引入 workspaces 拆多包 | 现有 `scripts/stage-desktop-sidecar.mjs`、`scripts/validate-release-closure.js` 与 `dsh-mail` 离线载荷校验均依赖扁平 ESM 闭包；先以目录分层与静态依赖图门禁兑现 Clean Architecture 收益，迁移摩擦与回滚成本最低 |
| **ADR-05 数据平面单一所有权** | SQLite（`~/.zymail/data/mail.db`）与系统钥匙串为本地唯一数据源；**原生 App 负责后台写操作（增量同步、会话续期、审批落库）**；CLI 与 `dsh-mail` 默认只读查询，写操作（草稿创建、流水线游标、本地维护）经由统一应用层锁或原生 App IPC 协调 | 消除多进程并发抢写 SQLite 与浏览器锁死锁 |

---

## 2. 目标架构：整洁架构（Clean Architecture）四层模型

严格执行**依赖倒置原则（DIP）**：外层适配器依赖内层用例与端口，内层零感知 Tauri、Fastify、DSH 或终端。

```text
+-----------------------------------------------------------------------+
|  4. Delivery & Frameworks (最外层：协议转换与生命周期托管)               |
|  ┌───────────────────┐  ┌───────────────────┐  ┌───────────────────┐  |
|  │ desktop/ + webui/ │  │ packages/dsh-mail │  │ bin/ + skill/     │  |
|  │ 小原 Mail (Tauri)  │  │ DSH Host/Client   │  │ Agent CLI & Skills│  |
|  │ - 原生 WebView UI  │  │ - 胶囊/面板/工具   │  │ - --agent-json    │  |
|  │ - Auth Broker     │  │ - 唤起原生 App     │  │ - SKILL.md 契约    │  |
|  │ - 托盘/快捷键/更新  │  │ - ShellEnv 注入    │  │ - 自动化管道入口   │  |
|  └─────────┬─────────┘  └─────────┬─────────┘  └─────────┬─────────┘  |
+------------┼──────────────────────┼──────────────────────┼────────────+
             | (UDS / IPC / Local)  | (Core SDK / CLI)     | (Direct)
             v                      v                      v
+-----------------------------------------------------------------------+
|  3. Interface Adapters (适配层：输入校验、DTO 映射、权限与安全边界)      |
|  - src/adapters/sidecar/ (私有本地 HTTP，仅服务原生 App 内部 WebView)    |
|  - src/adapters/cli/     (stdout 纯数据 / stderr 脱敏 / result-v1)     |
|  - src/adapters/dsh/     (受控摘要投影 + 写操作审批跳转)                 |
+-----------------------------------┬-----------------------------------+
                                    v
+-----------------------------------------------------------------------+
|  2. Application Use Cases (用例层：单一业务编排真相源，DRY 核心)         |
|  - src/application/{mail,draft,action,knowledge,pipeline,auth}/       |
|  - 所有输入校验、幂等键、批准状态机、游标推进全在此层收口                 |
+-----------------------------------┬-----------------------------------+
                                    v
+-----------------------------------------------------------------------+
|  1. Domain & Ports (领域核心：零外部框架依赖，纯业务规则 + 接口契约)     |
|  - src/domain/{mail,draft,action,pipeline,auth}/ + src/domain/ports/  |
|  - Entities & Rules: classifyEmail(P0-P3), RFC 线程, CST 窗口, 审批规则 |
|  - Ports: MailStorePort, CoremailGatewayPort, KeychainPort,           |
|           AuthBrokerPort, RealtimeBusPort, LockPort                   |
+-----------------------------------------------------------------------+
```

### 目标目录结构

```text
Zy-Mail/
├── assets/
│   └── brand/                        # 单一品牌视觉资产（v6 icns/ico/png/svg）
├── config/
│   ├── brand.schema.json             # 品牌与构建期配置 Schema
│   ├── brand.public.json             # 公开默认配置（零内部域名）
│   └── user.example.toml
├── contracts/                        # 跨端共享 JSON Schema（command-result-v1、IPC、Deep Link）
├── desktop/src-tauri/src/            # 【Delivery 1】小原 Mail 原生外壳（Rust / Tauri v2）
│   ├── main.rs / lib.rs
│   ├── brand.rs                      # 编译期注入的 Brand 与 Coremail URL/Domain 常量
│   ├── state_machine.rs              # 原生壳生命周期状态机（Boot -> NeedsLogin -> Ready -> Error）
│   ├── auth_window.rs                # 原生 WebView 登录窗、Cookie/SID 捕获、单飞锁与超时回收
│   ├── sidecar_supervisor.rs         # 内嵌 Node Sidecar 托管、握手、健康探针、脱敏日志落盘
│   ├── ipc_server.rs                 # 本地 UDS / Named Pipe 控制服务
│   ├── deep_link.rs                  # xiaoyuan-mail:// 协议路由
│   ├── keychain.rs                   # 系统钥匙串适配
│   ├── cli_migration.rs              # 一次性旧 CLI 独立服务停服与数据接管器
│   ├── cli_installer.rs              # App 内置「安装 zy-mail CLI 到 PATH」桥接器
│   └── commands.rs                   # 薄 Tauri IPC 转发层（<300 行）
├── webui/                            # 【Delivery 1 UI】小原 Mail 私有 React 渲染层
├── packages/dsh-mail/                # 【Delivery 2】DSH 标准插件（Host/Client/胶囊/面板/zymail_status）
│   └── src/
│       ├── host/                     # 从原 src/managed/dsh-* 归位（移除 shared-webui/service）
│       ├── client/
│       └── deep-link-bridge.mjs      # 唤起小原 Mail 原生 App 或引导安装
├── bin/
│   └── zy-mail.js                    # 【Delivery 3】薄 CLI 入口（<150 行，装配容器与分发命令）
├── skill/                            # 【Delivery 3】唯一 Agent Skill 维护源与分发物
└── src/
    ├── domain/                       # 【Layer 1】零框架依赖，纯业务规则 + 端口契约
    │   ├── mail/
    │   ├── draft/
    │   ├── action/
    │   ├── pipeline/
    │   ├── auth/
    │   └── ports/
    ├── application/                  # 【Layer 2】用例编排层 + 显式依赖注入容器
    │   ├── mail/
    │   ├── draft/
    │   ├── action/
    │   ├── knowledge/
    │   ├── pipeline/
    │   ├── auth/
    │   └── container.js
    ├── infrastructure/               # 【Layer 3a: Driven Adapters】端口具体技术实现
    │   ├── sqlite/                   # SQLite 存储、migrations、WAL 备份与维护锁
    │   ├── coremail/                 # 纯 Coremail HTTP/EML 传输客户端
    │   ├── keychain/                 # 系统钥匙串后端
    │   ├── desktop-ipc/              # CLI / dsh-mail 访问原生 App UDS/Pipe 的客户端
    │   ├── parsers/                  # 邮件/附件解析与 HTML 清洗
    │   ├── skill/                    # Skill 分发与回滚器
    │   └── platform/                 # 跨平台路径、脱敏日志、原子写
    └── adapters/                     # 【Layer 3b: Driving Adapters】外部协议到用例层的薄转换
        ├── sidecar/                  # 原生 App 私有本地 HTTP Sidecar（server.js <350 行）
        ├── cli/                      # command-catalog / schemas / presenter / commands/*.js
        └── dsh/                      # DSH 受控摘要投影与状态适配器
```

---

## 3. Clean Architecture 依赖规则与核心 Port（SOLID）

### 3.1 依赖方向铁律（静态强制）

| 源码层 | 允许 import | 严格禁止 import |
| --- | --- | --- |
| `src/domain/**` | 仅 `src/domain/**`、Node 纯标准库（`node:crypto`、`node:url`） | `fastify`、`node:sqlite`、`undici`、`src/infrastructure/**`、`src/adapters/**`、`packages/dsh-mail/**` |
| `src/application/**` | `src/domain/**`、`src/application/**` | `fastify`、`process.argv`、HTTP Request/Response、`src/adapters/**`、`src/infrastructure/**`（具体实现仅由 `container.js` 注入） |
| `src/infrastructure/**` | `src/domain/**`、对应驱动库（`node:sqlite`、`undici` 等） | `src/application/**`、`src/adapters/**` |
| `src/adapters/**` | `src/application/**`、`src/domain/**`、`src/infrastructure/**`（仅装配） | 跨适配器互调（如 `adapters/cli` 禁止 import `adapters/sidecar`） |
| `packages/dsh-mail/**` | `src/adapters/dsh/**`、`src/application/container.js` | 直接打开 SQLite、直接调用 `src/adapters/sidecar/**` |

### 3.2 核心 Port 契约（ISP 接口隔离 + LSP 多态替换）

- **`CoremailGatewayPort`**（由 `src/infrastructure/coremail/` 实现）：`fetchFolders()`、`listMessages()`、`fetchRawEml()`、`downloadAttachment()`、`createOrSendDraft()`、`recallMessage()`、`probeSession()`。
- **`AuthBrokerPort`**：
  - 原生 App 内：`NativeWebviewAuthBroker`（通过 UDS 回调 Tauri 打开原生登录窗）。
  - CLI / `dsh-mail`：`DesktopIpcAuthBroker`（优先探活原生 App UDS 拉起登录窗；App 未运行时返回结构化 `needs_user_action` + `xiaoyuan-mail://auth/login`）。
- **`ApprovalAuthorityPort`**：统一草稿/撤回批准校验，强制批准仅由受保护的小原 Mail 原生 UI 授予；收件人、内容、附件、线程目标或策略变更时自动令原批准失效。
- **`MailStorePort` / `DraftStorePort` / `PipelineCursorPort`**：按聚合根拆分仓储接口，禁止业务层直接拼接 SQL。

---

## 4. 三端闭环协作协议（App ↔ `dsh-mail` ↔ CLI）

### 4.1 本地协作通道

| 通道 | 地址 / 路径 | 用途 | 安全边界 |
| --- | --- | --- | --- |
| **本地控制 IPC** | macOS/Linux: `~/.zymail/run/desktop.sock`<br>Windows: `\\.\pipe\xiaoyuan-mail-desktop-<sid>` | 查询原生 App 运行态、触发增量同步、请求打开登录窗或草稿审批页 | 仅当前 OS 用户可读写（`0600` / DACL 绑定当前 SID）；单次启动 nonce 校验 |
| **Deep Link** | `xiaoyuan-mail://open`<br>`xiaoyuan-mail://mail/<message_id>`<br>`xiaoyuan-mail://draft/<draft_id>/approve`<br>`xiaoyuan-mail://auth/login` | 从 `dsh-mail` 面板或 CLI 一键唤起并聚焦原生 App 到目标视图 | 仅作页面路由导航，**禁止在 URL 参数中携带凭据、正文或自动触发发送** |
| **私有 Sidecar HTTP** | `http://127.0.0.1:<ephemeral_port>` | 仅服务原生 App 内部 WKWebView / WebView2 渲染 | 启动 stdin 握手注入随机 `localApiToken`；绑定 host-only `HttpOnly; SameSite=Strict` 会话 Cookie；不固定端口、不注册系统常驻服务、不面向外部浏览器 |

### 4.2 关键用户旅程闭环

1. **新客首次启动（小原 Mail）**：打开 App → 若编译期固化了 `defaultCoremailUrl` / `defaultEmailDomain` 则隐藏地址输入框并展示固定 `@domain` 后缀徽标 → 拉起原生 WebView 登录 → 捕获 `sid` / `Coremail.sid` 后立即关闭登录窗 → 启动私有 Sidecar → 写入钥匙串与初始同步 → 主窗口自动进入工作台。
2. **存量 CLI 用户无损接管**：首次启动小原 Mail 时，`cli_migration.rs` 检测并引导停用旧 `launchd` / `systemd` / Windows 计划任务 → 直接复用既有 `~/.zymail/data/mail.db` 与系统钥匙串会话 → 零数据丢失进入工作台。
3. **`dsh-mail` 插件用户**：保留既有固定标识（包名 `dsh-coremail`、插件 ID `dsh-mail`、零斜杠命令、输入区胶囊、邮件面板、`zymail_status` 只读工具、`servedBy: "bundle"` Skill）。面板内搜索与状态检查复用 `src/application/`；点击「打开工作台 / 去登录 / 审批发送」改为唤起 `xiaoyuan-mail://...`；未安装原生 App 时在面板内提供安装引导。
4. **Agent CLI 用户**：
   - 只读查询（`query` / `todo` / `briefing`）与草稿准备（`draft create`）无头执行，严格输出 `command-result-v1` JSON。
   - 会话过期或草稿待审批时，优先经由 `desktop.sock` 唤起小原 Mail；未运行时返回结构化 `needs_user_action` 与 `deep_link`。
   - 小原 Mail 菜单栏提供「安装 `zy-mail` 命令行工具」，直接软链 App 内置 Node + CLI 至系统 PATH，终端与 Agent 零额外运行时依赖。

---

## 5. 品牌与配置单一真相源（DRY）

新增 `config/brand.schema.json`、`config/brand.public.json` 与构建期生成脚本 `scripts/apply-brand.mjs`，统一驱动三端品牌与企业构建期注入：

| 构建期变量（GitHub Actions Secrets） | 作用 | 公开仓库默认值 |
| --- | --- | --- |
| `ZYMAIL_BRAND_NAME` | 应用展示名（Dock / 开始菜单 / 窗口标题 / UI 顶栏 / 关于页） | `小原 Mail` |
| `ZYMAIL_COREMAIL_URL` | 固化 Coremail 登录入口（非空时隐藏 URL 输入框） | `""` |
| `ZYMAIL_EMAIL_DOMAIN` | 固化邮箱后缀（非空时显示 `@<domain>` 徽标并自动补全） | `""` |

`scripts/apply-brand.mjs` 单次执行输出全部构建期叠加配置（中间产物不污染公开源码）：
1. `desktop/src-tauri/gen/tauri.brand.conf.json`（Tauri `--config` overlay：`productName`、`CFBundleDisplayName`、Deep Link scheme、图标路径指向 `assets/brand/`）。
2. `desktop/src-tauri/src/brand.rs`（通过 `option_env!` 编译进原生二进制）。
3. `webui/src/generated/brand.ts`（Vite 构建期注入）。
4. `packages/dsh-mail/src/generated/brand.mjs`（驱动插件展示名与 Deep Link scheme）。

---

## 6. 文件级重构清单（删 / 拆 / 合）

### 6.1 彻底删除（退役独立 WebUI Server 与 Playwright 体系）

- **常驻服务与独立安装脚本**：
  - `config/com.zymail.webui.plist`、`install.sh`、`setup.ps1`
  - `scripts/install-service.js`、`scripts/install.js`、`scripts/setup.ps1`
  - `scripts/online-launcher.sh`、`scripts/online-launcher.ps1`、`scripts/online-launcher-inputs.js`
  - `scripts/build-online-bootstrap.js`、`scripts/build-online-release.js`、`scripts/bootstrap-online.js`、`scripts/verify-online-release.js`
  - `scripts/build-chromium-offline.mjs`、`scripts/build-offline-bundle.mjs`、`scripts/stage-node-mirror.js`
- **独立安装引擎（`src/install/` 37 文件裁减至 2 个精简能力）**：
  - 删除 `service.js`、`upgrade-coordinator.js`、`engine.js`、`progress.js`、`payload.js`、`offline.js`、`human-flow.js`、`runtime.js`、`chromium-offline.js`、`shared-release-install.js`、`upgrade-service-recovery.js`、`browser.js`、`shared-installation.js`、`shared-service-handoff.js`、`service-identity.js` 等常驻服务与浏览器安装模块。
  - 保留能力归位至 `src/infrastructure/skill/skill-distributor.js`（Skill 分发与回滚）与 `desktop/src-tauri/src/cli_migration.rs`（旧常驻服务一次性停服与数据接管）。
- **共享租约层（`src/managed/` 23 文件裁减 18 个，归位 5 个）**：
  - 删除 `shared-webui.js`、`shared-service.js`、`shared-controller.js`、`shared-authorization.js`、`shared-channel.js`、`shared-release.js`、`shared-mailbox.js`、`shared-legacy.js`、`shared-worker.js`、`lease.js`、`controller.js`、`release.js`、`install.js`、`worker.js`、`product-worker.js`、`probe.js`、`trust.js`、`local-store.js`。
  - 归位 `dsh-host.js`、`dsh-client.js`、`dsh-transport.js`、`dsh-granted-cli.js`、`protocol.js` 至 `packages/dsh-mail/src/host/` 并移除托管服务耦合。
- **Playwright 认证与独立浏览器引导页**：
  - 删除 `src/auth/browser-session.js`、`src/auth/browser-runtime.js`、`src/auth/browser-lock.js`、`src/auth/desktop-browser-guard.js`、`src/auth/secret-prompt.js`、`src/auth/login.js`（Playwright 路径）。
  - 删除 `src/webui/routes/install-setup-page.js`、`src/webui/routes/coremail-connection-page.js`、`src/cli/webui-service.js`、`src/cli/webui-url.js`。
  - `package.json` 生产 `dependencies` 移除 `playwright-core`。

### 6.2 拆分上帝文件（SRP 单一职责）

| 现状文件 | 拆分目标（单文件 < 500 行） |
| --- | --- |
| `src/auth/api-session.js` (75 KB) | `infrastructure/coremail/http-client.js`、`infrastructure/coremail/session-refresher.js`、`domain/auth/session-policy.js`、`application/auth/refresh-session.js` |
| `bin/zy-mail.js` (68.5 KB) | `bin/zy-mail.js`（<150 行薄入口）+ `adapters/cli/commands/{mail,draft,action,pipeline,knowledge,auth,doctor}.js` |
| `src/services/daily-workflow.js` (71 KB) + `daily-workflow-coordinator.js` (67 KB) | `application/pipeline/daily/{orchestrator,semantic-step,report-step,delivery-step,verification-step}.js` |
| `src/services/human-compose-service.js` (55 KB) + `mail-draft-*.js` (127 KB) | `domain/draft/`（状态机、策略校验、引用合并）+ `application/draft/`（创建、审批、投递、对账、撤回） |
| `src/services/agent-context-bundle.js` (52 KB) + `contact-directory.js` (47 KB) | `application/knowledge/` + `infrastructure/sqlite/contact-repo.js` |
| `src/webui/server.js` (40.7 KB) + `routes/mail-drafts.js` + `routes/mail.js` | `adapters/sidecar/server.js`（<350 行）+ 薄路由（业务规则全部下沉至 `application/`） |
| `desktop/src-tauri/src/bootstrap.rs` (43 KB) + `commands.rs` (38 KB) | `state_machine.rs`、`auth_window.rs`、`sidecar_supervisor.rs`、`deep_link.rs`、`cli_installer.rs`、`commands.rs`（<300 行） |

### 6.3 合并与发布流水线收敛

- 105 个扁平 `src/services/*.js` 按聚合域归拢进 `src/domain/` 与 `src/application/`，消除 `webui/routes` 与 `bin/zy-mail.js` 之间的重复参数校验与 DTO 拼接。
- `.github/workflows/desktop-release.yml` 成为唯一正式发行主干，收敛为双轨产物：
  1. **小原 Mail 原生安装包**：macOS DMG（arm64/x64）+ Windows MSI/NSIS（x64），编译期注入 Secrets，内嵌独立 Node LTS 与精简 Sidecar。
  2. **生态包**：`zymail`（轻量化 CLI + Skills，零 Playwright/Chromium）+ `dsh-coremail`（DSH 标准插件包）。

---

## 7. 自动化静态门禁（固化至 `npm run ci`）

1. **依赖方向门禁（扩展 `scripts/check-imports.js`）**：解析全仓库 ESM import 图，违反第 3.1 节跨层规则直接失败并输出违例链路。
2. **文件体量防膨胀门禁（新增 `scripts/check-file-budgets.js`）**：`src/domain/**`、`src/application/**`、`src/adapters/**`、`desktop/src-tauri/src/*.rs` 单文件硬上限 **500 行**；存量未拆分文件登记在递减白名单中，随 Phase 推进清零。
3. **契约与 Skill 一致性门禁**：保持 `node scripts/generate-command-reference.js --check`、`npm run validate:skill`、`node scripts/validate-schema-boundary.js`、`node scripts/validate-release-closure.js` 全绿。
4. **独立服务与 Playwright 零回归门禁**：
   - 断言 `package.json` 生产 `dependencies` 不包含 `playwright-core`；
   - 断言仓库不存在 `config/com.zymail.webui.plist` 及 `src/managed/shared-webui.js`；
   - `npm run scan:sensitive` 断言公开仓库零内部域名、零个人路径泄漏。

---

## 8. 分阶段 PR 实施路线与验收矩阵

所有重构在 `.worktrees/<branch>` 隔离推进，每个 PR 独立通过 CI 且可随时回滚。

| Phase | PR 拆分 | 核心改动 | 阶段验收标准（DoD） |
| --- | --- | --- | --- |
| **Phase 1：品牌收口与原生闭环加固** | **PR 1.1**：品牌单一真相源（`brand.schema.json` + `apply-brand.mjs` + `assets/brand/`）<br>**PR 1.2**：Tauri 拆分（`state_machine.rs` / `auth_window.rs` / `sidecar_supervisor.rs` / `deep_link.rs`）+ 注册 `xiaoyuan-mail://`<br>**PR 1.3**：App 内置「安装 `zy-mail` CLI 到 PATH」+ `cli_migration.rs` 停用旧常驻服务 | 确立【小原 Mail】品牌真相源；补齐 Deep Link 与 IPC 基础能力；拆分 Rust 上帝文件 | macOS/Windows 安装包与界面统一显示 **小原 Mail**；`xiaoyuan-mail://auth/login` 与 `draft/<id>/approve` 可拉起聚焦；旧 CLI 常驻服务可无损接管；`cargo test` 与 `scan:sensitive` 全绿 |
| **Phase 2：Clean Architecture 内核抽离** | **PR 2.1**：建立 `src/domain/`、`src/application/`、`src/infrastructure/`、`src/adapters/` 骨架与 `check-imports.js` 门禁<br>**PR 2.2**：拆分 `api-session.js` 与 `src/auth/`，抽出 `AuthBrokerPort`<br>**PR 2.3**：薄化 `bin/zy-mail.js` 拆入 `adapters/cli/commands/`；薄化 `src/webui/` 为 `adapters/sidecar/`<br>**PR 2.4**：按聚合域归拢 `src/services/`（draft/mail/action/pipeline/knowledge） | 完成四层解耦与上帝文件拆分，业务规则 100% 收口至 `domain` + `application` | `check-imports.js` 0 违例；`cli-compatibility` / `cli-strict-input` / `cli-envelope-single-shape` / 草稿审批状态机 / 同步与查询全量单测 100% 通过 |
| **Phase 3：三端协同切换（App + `dsh-mail` + CLI）** | **PR 3.1**：`packages/dsh-mail/` 归位 `dsh-*` 宿主代码，移除外部浏览器跳转与托管服务启动，切换为 `xiaoyuan-mail://` + `desktop.sock`<br>**PR 3.2**：CLI 切换为 `DesktopIpcAuthBroker`，会话失效与草稿审批返回 `needs_user_action` + `deep_link` 并支持自动拉起原生 App<br>**PR 3.3**：同步更新 `skill/SKILL.md`、`contracts/` 与 `AGENTS.md` | 三端彻底断开对独立 WebUI Server 的依赖，形成 App ↔ `dsh-mail` ↔ CLI 闭环 | DSH 宿主重启实测（胶囊、面板搜索、唤起小原 Mail、`zymail_status`、Skill）；Agent CLI `--agent-json` 全链路冒烟；`npm run validate:skill` 通过 |
| **Phase 4：历史债务清零与发布流水线重构** | **PR 4.1**：删除 `src/install/` 废弃文件、`src/managed/shared-*`、`com.zymail.webui.plist`、`install.sh`、`setup.ps1` 及 Playwright 生产依赖<br>**PR 4.2**：清理 `scripts/` 废弃离线 Chromium / 在线启动器脚本，重构 `.github/workflows/desktop-release.yml` 与 `ci.yml`<br>**PR 4.3**：收紧 `check-file-budgets.js` 白名单归零，补齐升级窗口与发行验证 | 代码量精简 35%–45%，生产依赖零 `playwright-core`，发布流水线收敛为 Desktop + CLI/DSH 双轨 | `npm run ci`、`npm run verify`、macOS/Windows 安装包实测全绿；Sidecar payload < 12 MB；历史 `~/.zymail` 数据升级零报错 |

---

## 9. 风险控制与兼容红线

1. **数据库与用户数据零破坏**：不改变 `~/.zymail/data/mail.db` 路径与既有表结构，不修改已发布 migration 的 ID 与 checksum，确保旧版数据平滑接管。
2. **`dsh-mail` 宿主契约稳定**：保持 `dsh-coremail` 包名、`dsh-mail` 挂载 ID、`cordis.patch.yml` 相对入口与 `servedBy: "bundle"` 契约不变。
3. **测试隔离红线**：所有新增与重构单测必须隔离 `ZYMAIL_HOME` 与模拟 UDS/Pipe 路径，禁止触碰真实 `~/.zymail` 与真实系统钥匙串。
