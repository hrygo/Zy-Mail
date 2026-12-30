# dsh-mail

Host + Client 集成层：把本机 Zy-Mail 的邮件入口、状态面板、固定导航动作与只读状态工具接入 DeepSeek Harness。

它不是第二个邮件客户端、第二个认证系统或第二个服务管理器。它不接收凭据、不代理邮件正文，也不依赖 IAM 登录。密码、验证码、Session、同步、保活、数据库、草稿批准与投递始终由 Zy-Mail 原生 App 与 CLI 独立拥有。

面板保留 1.x 的完整功能界面（状态摘要、身份表单、登录触发、就地搜索、邮件与草稿导航）；所有原来与浏览器联动的工作台、邮件、草稿与视图入口都改为经 `desktop-ipc` 或 `zy-mail://` Deep Link 唤起 **Zy-Mail 原生 App**。插件不启动或保活任何 WebUI 或常驻服务；凭据输入、完整工作台、草稿审阅与批准始终在原生 App 中完成。

## 它做什么

| 职责 | 实现 |
| --- | --- |
| 定位产品及运行时 | Cordis 服务 `zymail`：`resolveProduct()` / `describe()` / `setupState()` / `performAction()` / `nativeApp()` / `forgeProbe()` |
| 悬浮邮件入口 | Client `conversation.input.left`，id `dsh-mail`，order 25 |
| 邮件面板 | Client `shell.overlay`，id `dsh-mail-setup`，order 80 |
| 状态与动作 | Host `GET /api/dsh-mail/email`、`POST /api/dsh-mail/email/action` |
| 安装与使用说明 | 包内 `assets/install-guide.html` → `GET /dsh-mail/install-guide` |
| Forge 只读协同 | `GET /dsh-mail/forge-probe`、`GET /dsh-mail/forge-integration` |
| 给 Agent 的真实状态 | 工具 `zymail_status`（schema_version 3） |
| Agent 使用说明 | 运行时注册产品自带 `skill/`；Agent 在自己的命令环境中调用 CLI |

入口以分体胶囊停靠于输入框内部工具栏。左侧主热区展开邮件面板；右侧 `↗` 仅在 `native_app.installed === true` 时渲染，直达完整工作台；`⌘`/`Ctrl`+点击亦直达工作台。面板提供就地搜索、最近来信、待审阅草稿、通知计数、安装引导与固定动作。

## 固定名称

| 维度 | 固定名称 | 说明 |
| --- | --- | --- |
| npm / 市场包名 | `dsh-coremail` | `package.json` 的 `"name"` |
| 浏览器模块注册 ID | `dsh-coremail` | `client.js` 的 `window.__ModuleLoader__.load({ id })` 必须等于包名 |
| 宿主插件实例 ID 与目录 | `dsh-mail` | `cordis.patch.yml` 的 `- id: dsh-mail`、`src/index.mjs` 的 `name`、`packages/dsh-mail`、Track B 挂载键 |
| UI Slot 与 HTTP 路由前缀 | `dsh-mail` | `dsh-mail` / `dsh-mail-setup`、`/api/dsh-mail/*`、`/dsh-mail/install-guide`、`/dsh-mail/forge-*` |

`cordis.patch.yml` 的 `name` 必须是相对本 patch 的 `./src/index.mjs`：宿主按 `name` 解析插件模块，市场安装目录名是 `dsh-coremail`；裸 `dsh-mail` 会抛 `ERR_MODULE_NOT_FOUND`。默认启用（`disabled: false`）；升级与重装保留用户明确禁用的状态。

## 安装、升级与 profile 归属

原生 Zy-Mail App 是桌面侧 `dsh-mail` 与 Skill 内容的唯一真源。App 启动时先核对 App、产品包和插件版本一致，再自动收敛已初始化的 DSH profile：`node_modules/dsh-mail` 链接、`package.json` 的 `link:` 依赖与 `dsh.profile.bundles`，以及 `cordis.patch.yml` 中的 `zyMailRoot` / `nodePath` 都指向 App 当前 bundle；不会从 versioned `current` 或其他独立安装取得内容。替换 App 后重新打开会更新绑定；运行中的 DSH 需完整重启才会加载新版本。未知或非 Zy-Mail 拥有的文件不会被覆盖，用户明确禁用的插件保持禁用。

profile 发现只接受 `<dshHome>/profiles/<name>/package.json` 已初始化的目录；名称形如 `*.bak`、`*.bak-*`、`*.backup`、`*.backup-*`、`*.backup.*` 的历史备份目录会被忽略，不能作为活动 profile 参与安装或验收。源码与纯 CLI 场景使用 `node scripts/install-skill.js --zy-mail-root <bundle> --node-path <node>` 复用同一收敛逻辑。

## 状态机

`createSetupService({ runner, status, resolveProduct, guideUrl, platform, home, env, now, nativeApp, discoverStandalone, readChannel, ipcClientFor, openDeepLink })` 返回 `{ state, clearCache, performAction, applyIdentity, startLogin }`（另保留 1.x 的面板入口名）。`state()` 生成 `schema_version: 1`（1.x 面板契约）：

```
{ schema_version, observed_at, runtime, configuration, session, webui, native_app, download_url, agent,
  notifications, recent_mails, guide_url, next_action, pending_install? }
```

唯一主动作 `next_action` 的顺序：

| 条件 | code | action |
| --- | --- | --- |
| attach 的 sidecar 正在运行 | `OPEN` | `open` |
| runtime 不可用（`NODE_UNAVAILABLE`） | `NODE_UNAVAILABLE` | `upgrade_host` |
| runtime 不可用（其它） | `RETRY` | `retry` |
| webui 由原生 App 投影为 `not_installed` | `INSTALL_APP` | `install_guide`（带 `download_url` / `install_guide_url`） |
| configuration / session 未知 | `RETRY` | `retry` |
| configuration `required` | `ONBOARD` | `identity_form`（带 `fields: ["name","email"]`） |
| session 非 `ready` | `LOGIN` | `native_login` |
| 待处理的安装候选或 webui `stopped` / `degraded` | `SETUP` | `prepare` |
| 其余 | `OPEN` | `open` |

数据来源：

- `runtime`、`native_app`、`remote_session`、`skill`、`agent_cli` 来自 `status.snapshot()`（schema_version 3）。
- `configuration` / `session` 来自 `zy-mail doctor --setup-status --agent-json`：需要 `configuration.file`、`configuration.identity`、`session.file` 三项；缺项保持 `unknown`。`remote_session.state ∈ {ready, login_required, stale}` 时以其为准。
- `webui` 是 `native_app` 与 `discoverStandaloneAttach()` 的投影：attached 且运行 → `running`（带 attach origin 与 `attached_standalone: true`）；仅 installed → `stopped`；missing → `not_installed`。
- `notifications`、`recent_mails` 来自 attach 的 loopback HTTP API（`/api/dashboard`、`/api/today/work-summary`、`/api/emails`），请求带 `x-coremail-local-token`。完全无数据时 `notifications: null`，不伪造 0。`recent_mails` ≤ 8 条。
- doctor 与查询结果各有 TTL 缓存（doctor 10s、query 8s，路径按 query 字符串分桶）；`state({fresh:true})` 与 `clearCache()` 丢弃缓存并 `status.invalidate()`。
- 运行时不 ready 时**不**调用 doctor / 查询。

### 脱敏

`sanitizeCandidateMail` 只保留 `id / level / subject / sender / unread`（可选 `api_mid / has_attachment / date / pending_actions`）。`subject` 截断 72 字符、`sender` 28 字符（只取 `from_name` 或 `from_addr` 的本地部分），不返回完整地址、正文或附件路径。`reviewDraftView` 只保留 `draft_id / subject / to（80 字符）/ status / updated_at`。

## 面板动作

`performAction(action, options)` 只接受固定白名单动作；`POST /api/dsh-mail/email/action` 的 body 同样白名单：

| action | 选项 | desktop-ipc（优先） | Deep Link 回退 |
| --- | --- | --- | --- |
| `open` | — | `focus_window` | `zy-mail://open` |
| `open_view` | `view`（七个固定名称之一） | — | `zy-mail://view/{view}` |
| `login` | — | `login_request` | `zy-mail://auth/login` |
| `identity` | `name` / `email` | —（`zy-mail configure --stdin-json`） | — |
| `review_draft` | `draft_id`（`^dr_[A-Za-z0-9_-]{1,120}$`） | `draft_open_review`，`params: { draft_id }` | `zy-mail://draft/{id}/approve` |
| `open_mail` | `message_id`（`^[1-9][0-9]{0,17}$`） | — | `zy-mail://mail/{id}` |

`open_view` 的 `view` 只接受 `today` / `mail` / `search` / `compose` / `mail-drafts` / `actions` / `knowledge-workbench`；`login` 经 `zy-mail login --agent-json` 取得 native-app handoff，不传 `--browser-only`，并用 `openDeepLink` 打开 `zy-mail://auth/login`。

流程：`nativeApp.probe()` → `installed !== true` 返回 `state: "app_required"`, `code: "EMAIL_APP_NOT_INSTALLED"`；否则 `readChannel()` 得到本机 control channel（instance-lock v2），非 `open_mail` 时先走 `desktopIpcClientFor(channel).invoke(...)`；任何拒绝/异常/不合约都回退 Deep Link；`openDeepLink(link)` 的结果决定 success 或 `EMAIL_DEEP_LINK_OPEN_FAILED` / `EMAIL_DEEP_LINK_UNAVAILABLE`。`open_mail` 永不使用 IPC。

- 结果：`{ state: "ready", code: "EMAIL_ACTION_READY", action, via: "desktop-ipc" | "deep-link", deep_link? }`。
- 错误码：`EMAIL_APP_NOT_INSTALLED`、`EMAIL_SETUP_BUSY`（同一时刻仅一个动作；`pendingAction` 单飞锁）、`EMAIL_ACTION_INVALID`、`EMAIL_DRAFT_ID_INVALID`、`EMAIL_MESSAGE_ID_INVALID`、`EMAIL_DEEP_LINK_UNAVAILABLE`、`EMAIL_DEEP_LINK_OPEN_FAILED`、`EMAIL_ACTION_FAILED`。
- 无效 id 在探测 App 之前就被拒绝；`performAction` 永不抛出。

### Deep Link

只有五条固定形态，无 query / fragment / 端口 / userinfo：`zy-mail://open`、`zy-mail://auth/login`、`zy-mail://mail/<id>`、`zy-mail://draft/<dr_…>/approve`、`zy-mail://view/<view>`（七个固定视图名之一）。`runDeepLinkOpenerArgv`（`runner.mjs`）按平台：macOS `/usr/bin/open`、Windows `rundll32.exe url.dll,FileProtocolHandler`、Linux `xdg-open`。

`zy-mail://draft/…/approve` 只打开原生 App 的受保护审阅界面；**批准、发送、撤回只在 App 内完成**。DSH 从不授予批准。

### desktop-ipc-v1 客户端

`src/desktop-ipc.mjs` 实现 `contracts/desktop-ipc-v1.schema.json` 的客户端：`buildDesktopIpcRequest`、`validateDesktopIpcResponse`、`postDesktopIpcRequest`、`createDesktopIpcClient`、`desktopIpcClientFor`。

- 协议 `desktop-ipc-v1` / `1.0`；`POST /control/desktop-ipc`；头 `x-coremail-control-token`；socket/token 来自 instance-lock v2 的 control channel。
- 8 个动作；幂等键必须存在于 `sync_request` / `login_request` / `draft_open_review` / `focus_window` / `cancel`；`forge` principal 只能用 `negotiate` / `status_query` / `unread_overview` / `focus_window`。
- Host 客户端只调用 `focus_window` / `login_request` / `draft_open_review`。首次调用前 `negotiate`，缓存能力；不在 `capabilities` 中 → `UNSUPPORTED_CAPABILITY`。
- 所有传输/协议失败都返回 `{ ok: false, code }` 值，不抛出；`DESKTOP_IPC_UNAVAILABLE`、`DESKTOP_IPC_PROTOCOL_INVALID` 等错误码由 `send` 归一。
- **原生服务端状态**：`desktop/src-tauri`（`ipc_server.rs` 与 `desktop_ipc.rs`）已实现 `POST /control/desktop-ipc`（7/7 能力）；原生 App 未运行或 IPC 不可用时，动作自动回退到 Deep Link。

## Forge 轻量协同

`src/forge.mjs` 导出 `FORGE_INTEGRATION`（与 `contracts/forge-integration-v1.schema.json` 完全一致）、`createForgeProbe`、`createForgeRoutes`、`forgeIntegrationDocument`。

- 两条 exact 公开只读路由：`/dsh-mail/forge-probe` 与 `/dsh-mail/forge-integration`，不经 DSH Connection 校验，不读取请求数据，GET/HEAD only，其余 405 `METHOD_NOT_ALLOWED`。
- probe 返回 install/health 指引：`schema_version`、`observed_at`、`readonly`、`integration`、`plugin`、`native_app`、`deep_links`、`guides`；不含路径、token、邮件地址或正文，也不含 attach origin。
- probe 不可用 → `503 { error: { code: "FORGE_PROBE_UNAVAILABLE" } }`。
- `mode: "external-native-and-plugin"`；`capabilities` 全 true（installGuide / dshMailPluginGuide / deepLinkNavigation / readonlyStatusProbe）；`restrictions` 全 false（embeddedRuntimeAllowed / directDatabaseAccessAllowed / credentialAccessAllowed / approvalGrantAllowed）。

## 路由与安全

- `/api/dsh-mail/*` 先过 DSH Connection 准入：优先 `connection.admit()`（DSH 0.3），回退 `connection.requestRejection()`；缺失、异步或异常 → `503 MAIL_CONNECTION_UNAVAILABLE`（且不触达 setup）。
- 仅 `GET /api/dsh-mail/email`（`?q=` 至多 80 字符、`?fresh=1`；`AbortSignal.timeout(25_000)`）与 `POST /api/dsh-mail/email/action`。
- POST 必须带 `x-dsh-mail-request: 1`、`content-type: application/json`、`sec-fetch-site: same-origin|none`（缺省允许）；否则 403。body ≤ 8192 字节（413），非法 JSON 400；未知字段/动作 400。
- 状态码映射：ready 200；app_required 与 EMAIL_SETUP_BUSY 409；无效 id / 动作 400；其余错误 502。错误响应体固定 `{ error: { code, message } }`，文案不含 stderr、路径、邮箱或令牌。
- `GET /dsh-mail/install-guide` 静态 HTML：无 script、无 form、无动态状态、无绝对路径；唯一外链是 GitHub Releases 下载地址；CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`；`nosniff` / `no-store` / `X-Frame-Options: DENY` / `no-referrer`；非 GET/HEAD → 405。
- `guide_url` 仅来自 Host `webServer.getOrigin()`；headless（无 `webServer`）宿主没有 HTTP 路由与说明页，但胶囊、`zymail_status` 与 Skill 仍可用。

## 配置与运行时

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `zyMailRoot` | 未配置 | 含 Zy-Mail `package.json`（`name: zymail`）与 CLI 入口的绝对路径 |
| `nodePath` | 未配置 | 显式 Node；未配置且为市场轨时自发现 DSH 托管 Node（`node_source: host-runtime`） |

其它配置字段产生 `CONFIG_UNSUPPORTED_FIELDS`。版本须与插件锁定的 `zymail` 一致（`VERSION_MISMATCH`）。支持 ShellEnv 的宿主向 Agent 提供 `DSH_ZYMAIL_NODE` 与 `DSH_ZYMAIL_CLI`；`agent_cli.dsh_shell=available` 仅表示 ShellEnv 可用。完整 DEC-3 / 宿主 Node 发现规则沿用 `src/launch.mjs` 与 `src/host-node.mjs`。

## 状态（`zymail_status`）

`createStatusService({ resolve, runner, skill, skillLookup, configIssues, hasDshShellEntry, nativeApp, requireHostNode, now })` 的 `snapshot({ signal, agent })` 返回 `schema_version: 3`：

```json
{
  "schema_version": 3,
  "observed_at": "2026-12-20T00:00:00.000Z",
  "runtime": { "state": "ready", "product_version": "1.18.6", "node_sqlite": true },
  "configuration_issues": [],
  "agent_cli": { "state": "unverified", "host_path": "unverified", "guidance": "…" },
  "remote_session": { "state": "login_required", "evidence": "native_app_api_status" },
  "native_app": { "state": "running", "installed": true, "running": true, "holder": "coremail-standalone", "platform_supported": true, "download_url": "…", "install_guide_url": "…" },
  "skill": { "entry_profile": "cli", "registered": true, "effective": true, "in_sync": true, "served_profile": "cli", "provider": "runtime", "shadowed": false },
  "next_actions": ["OPEN_NATIVE_APP", "LOGIN_IN_NATIVE_APP"]
}
```

- `native_app` 探测走 instance-lock / attach 发现（`discoverStandaloneAttach`），状态 `running | installed | missing | unknown`；每次 `snapshot` 调 `nativeApp.probe({ signal, withAttach: true })`，公开视图不带 attach origin。
- `remote_session` 仅在 App 运行且有 attach 时读其 loopback `/api/status`（4s、256 KiB 上限）；证据 `native_app_api_status` / `native_app_api_unavailable` / `native_app_unavailable`。
- `next_actions`：`CHECK_HOST_CONFIG`、`UPGRADE_DSH_HOST`、`SET_ZYMAIL_NODE`、`RUN_ZYMAIL_SETUP`、`CHECK_AGENT_CLI_PATH`、`CHECK_AGENT_CLI_RUNTIME`、`VERIFY_AGENT_CLI`、`INSTALL_NATIVE_APP`、`OPEN_NATIVE_APP`、`LOGIN_IN_NATIVE_APP`、`CHECK_SKILL_CONFLICT`、`UPDATE_SKILL_COPY`。
- `skill.effective=false` → `CHECK_SKILL_CONFLICT`；`effective=true && in_sync=false` → `UPDATE_SKILL_COPY`；`effective=null` 不产生冲突提示。不自行改动用户 Skill 文件。
- 输出不含正文、邮件地址、绝对路径或原始日志。

## 诊断

人工排障时可在终端运行 `zy-mail doctor --agent-json` 获取逐项诊断（运行时 / 配置 / 会话 / Skill / 原生 App 绑定），或用 `zy-mail doctor --online --json` 做联网验收。常规操作不需要终端：状态在面板与 `zymail_status` 中，动作由原生 App 承接。

## 开发

```bash
node --test packages/dsh-mail/test/*.test.mjs
node --test test/dsh-mail-plugin.test.js
node --check packages/dsh-mail/client.js
cd packages/dsh-mail && npm pack --dry-run --ignore-scripts
```

测试统一使用一次性 `HOME` / `ZYMAIL_HOME` / `XDG_DATA_HOME` 沙箱。新增的文件均在包内，随 `files` 清单与发布闭包走。

## 验收缺口

- **DSH 宿主完整重启后的实机验收未完成**（issue #17）：胶囊、面板搜索、未安装 App 引导、已安装 App 点击唤起 `zy-mail://`、`zymail_status` 与 Agent Skill 的实机闭环仍需在真实宿主核对。
- **`desktop-ipc` 实机联调待纳入宿主验收**：`desktop/src-tauri` 已实现 `/control/desktop-ipc`（7/7 能力）并保留 Deep Link 回退；真实 DSH 宿主重启后的端到端 IPC 联调仍待实机核验。
- Linux 当前无原生 App：`platform_supported: false`、`native_app.state: "missing"`；依赖 Deep Link 的动作返回 `EMAIL_APP_NOT_INSTALLED`。

入口约束与 Forge 边界见 [宿主规格](../../docs/specs/dsh-mail-host-surface.md)。
