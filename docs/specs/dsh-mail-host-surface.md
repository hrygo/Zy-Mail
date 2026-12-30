---
title: dsh-mail 宿主界面边界：原生 App 控制与 Forge 只读协同
date: 2026-12-20
status: implemented
---

# dsh-mail 宿主界面边界

`dsh-mail` 是 DeepSeek Harness 的 Host/Client 适配层。它保留 1.x 的完整功能面板（状态摘要、身份表单、登录触发、就地搜索、邮件与草稿导航）；所有原来与浏览器联动的工作台、邮件、草稿与视图入口都改为经 `desktop-ipc` 或 `zy-mail://` Deep Link 唤起 Zy-Mail 原生 App。插件不启动或保活任何 WebUI 或常驻服务，也不接收或代理凭据。

**验收状态（2026-12-20）**：源码、契约与自动化测试通过；**DSH 宿主完整重启后的实机验收尚未执行**（胶囊、面板搜索、未安装 App 引导、已安装 App 唤起 `zy-mail://`、`zymail_status` 与 Agent Skill 的实机闭环见 [验收缺口](#九验收缺口)）。

## 一、边界：四类入口，零个命令

| 入口 | 注册位置 | 作用 |
| --- | --- | --- |
| 分体胶囊 | `conversation.input.left`（id `dsh-mail`，order 25） | 左侧主热区开面板；右侧 `↗` 外链热区仅在检测到原生 App 时出现，直达完整工作台；`⌘`/`Ctrl`+点击直达工作台 |
| 邮件面板 | `shell.overlay`（id `dsh-mail-setup`，order 80） | 状态摘要、就地搜索、通知计数、待审阅草稿、安装引导与固定动作 |
| 工具 `zymail_status` | `tools` | 分项状态与下一步，只读 |
| 运行时 Skill | 注册产品自带 `skill/`（CLI profile） | Agent 的邮件操作说明 |

宿主**不注册任何斜杠命令**，`inject` 也不再把 `commands` 服务列为依赖。面板的「今日邮件摘要」「梳理待办」「协助起草回复」把受控提示词填入 DSH 输入框，Agent 按 `zy-mail` Skill 通过版本化 CLI 继续处理。

## 二、包名与路由约定

| 用途 | 固定标识 |
| --- | --- |
| npm／市场包名、浏览器模块注册 ID | `dsh-coremail` |
| 宿主插件实例 ID、bundle 目录、挂载键 | `dsh-mail` |
| UI Slot ID | `dsh-mail`、`dsh-mail-setup` |
| Host 路由 | `/api/dsh-mail/email`、`/api/dsh-mail/email/action`、`/dsh-mail/install-guide`、`/dsh-mail/forge-probe`、`/dsh-mail/forge-integration` |

`cordis.patch.yml` 用相对路径 `./src/index.mjs` 加载 Host 模块，兼容市场安装和发行包挂载两种目录名。默认启用（`disabled: false`），升级与重装保留用户明确禁用的状态。Client 注册 ID 必须等于 `package.json` 的 `name`（`dsh-coremail`）。

## 三、面板状态机

`setup.state()` 的投影（Client `GET /api/dsh-mail/email` 直接返回，`schema_version: 1`）：

```json
{
  "schema_version": 1,
  "observed_at": "2026-12-20T00:00:00.000Z",
  "runtime": { "state": "ready", "version": "1.18.6", "code": null, "running_version": "1.18.6", "disk_version": "1.18.6" },
  "configuration": { "state": "ready" },
  "session": { "state": "ready" },
  "native_app": { "state": "running", "installed": true, "running": true, "holder": "coremail-standalone", "platform_supported": true, "deep_links": { "open": "zy-mail://open", "login": "zy-mail://auth/login" }, "download_url": "https://github.com/hrygo/Zy-Mail/releases/latest", "install_guide_url": "http://127.0.0.1:12345/dsh-mail/install-guide" },
  "agent": { "config_issues": [], "skill_effective": true, "skill_shadowed": false, "skill_in_sync": true, "cli": { "state": "unverified", "host_path": "unknown" } },
  "notifications": { "mail": 7, "priority_mail": 3, "draft": 2, "approved_draft": 1, "action": 3 },
  "recent_mails": [],
  "review_drafts": [],
  "guide_url": "http://127.0.0.1:12345/dsh-mail/install-guide",
  "download_url": "https://github.com/hrygo/Zy-Mail/releases/latest",
  "next_action": { "code": "OPEN", "action": "open" }
}
```

`next_action` 是**唯一主动作**，按固定顺序判定：

1. attach 的 sidecar 正在运行 → `OPEN`（`action: "open"`）。
2. `runtime.state !== "ready"` → `NODE_UNAVAILABLE`（宿主缺可用 Node）或 `RETRY`。该分支不调用 doctor / 查询。
3. webui 投影为 `not_installed`（未安装原生 App）→ `INSTALL_APP`（带 `download_url` / `install_guide_url`），面板展示安装引导。
4. `configuration === "unknown"` 或 `session === "unknown"` → `RETRY`。
5. `configuration === "required"` → `ONBOARD`（`action: "identity_form"`，`fields: ["name","email"]`）。
6. `session !== "ready"` → `LOGIN`（`action: "native_login"`）。
7. 待处理的安装候选或 webui `stopped` / `degraded` → `SETUP`（`action: "prepare"`）。
8. 其余 → `OPEN`（`action: "open"`）。

数据来源：

- `runtime` / `native_app` / `remote_session` / `skill` / `agent_cli` 来自 `status.snapshot()`（schema_version 3，见下文）。
- `configuration` / `session` 来自 `zy-mail doctor --setup-status --agent-json` 的 `checks`：`configuration.file`、`configuration.identity`、`session.file`。`remote_session.state` 为 `ready` / `login_required` / `stale` 时，状态层以原生 App 的观测为准。
- `notifications` / `recent_mails` 来自 attach 的 loopback HTTP API（`/api/dashboard`、`/api/today/work-summary`、`/api/emails`），请求带 `x-coremail-local-token`。`notifications` 只有观测到数据时才非 `null`；未知一律 `null`，不伪造 0。`recent_mails` 最多 8 条，字段为 `id / level / subject / sender / unread`（可选 `api_mid / has_attachment / date / pending_actions`），不含正文、完整地址或附件路径。
- `webui` 是 `native_app` 与 `discoverStandaloneAttach()` 的投影：attached 且运行 → `running`（带 attach origin 与 `attached_standalone: true`）；仅 installed → `stopped`；missing → `not_installed`。

## 四、面板动作（固定白名单）

`POST /api/dsh-mail/email/action` 只接受固定白名单动作，任何额外字段、未知动作、无效 id 都拒绝（`400 MAIL_ACTION_INVALID`）：

| action | 请求体 | desktop-ipc | Deep Link 回退 |
| --- | --- | --- | --- |
| `open` | `{"action":"open"}` | `focus_window` | `zy-mail://open` |
| `login` | `{"action":"login"}` | `login_request` | `zy-mail://auth/login` |
| `review_draft` | `{"action":"review_draft","draft_id":"dr_…"}` | `draft_open_review`（`params.draft_id`） | `zy-mail://draft/{draftId}/approve` |
| `open_mail` | `{"action":"open_mail","message_id":"42"}` | —（始终 Deep Link） | `zy-mail://mail/{messageId}` |
| `open_view` | `{"action":"open_view","view":"today"}` | —（始终 Deep Link） | `zy-mail://view/{view}` |
| `identity` | `{"action":"identity","name":"…","email":"…"}` | —（`zy-mail configure --stdin-json`） | — |

`open_view` 的 `view` 只接受 `today` / `mail` / `search` / `compose` / `mail-drafts` / `actions` / `knowledge-workbench`。`login` 使用 `zy-mail login --agent-json` 的 native-app handoff，不传 `--browser-only`。

- `draft_id` 必须匹配 `^dr_[A-Za-z0-9_-]{1,120}$`；`message_id` 必须匹配 `^[1-9][0-9]{0,17}$`（无前导零）。
- 原生 App 未安装 → `state: "app_required"`, `code: "EMAIL_APP_NOT_INSTALLED"`（HTTP 409），附 `download_url` 与 `install_guide_url`。
- `desktop-ipc` 优先：读本机 instance-lock 的 control channel（socket + control token）→ `desktopIpcClientFor` → `negotiate` 检查 capability → 发对应动作。发送前按能力门控；`desktop-ipc` 不可用、拒绝、超时或协议异常时**静默回退**到同一动作的 Deep Link。
- 结果码：`EMAIL_ACTION_READY`（`state: "ready"`，`via: "desktop-ipc" | "deep-link"`，deep link 时附 `deep_link`）、`EMAIL_APP_NOT_INSTALLED`、`EMAIL_SETUP_BUSY`（同一时刻只允许一个动作，409）、`EMAIL_ACTION_INVALID`、`EMAIL_DRAFT_ID_INVALID`、`EMAIL_MESSAGE_ID_INVALID`、`EMAIL_DEEP_LINK_UNAVAILABLE`、`EMAIL_DEEP_LINK_OPEN_FAILED`、`EMAIL_ACTION_FAILED`。
- HTTP：`ready` → 200；`app_required` 与 `EMAIL_SETUP_BUSY` → 409；无效 id / 动作 → 400；其余错误 → 502。

**批准边界**：Deep Link 只做导航。`zy-mail://draft/…/approve` 只打开 Zy-Mail 原生 App 的受保护审阅界面；批准、发送、撤回只在原生 App 内由用户本人完成。DSH 不授予批准、不发送、不改写邮件，也不接收姓名/邮箱/密码/验证码/Cookie/令牌。

### Deep Link 约束

- 只有五条固定形态：`zy-mail://open`、`zy-mail://auth/login`、`zy-mail://mail/<id>`、`zy-mail://draft/<draftId>/approve`、`zy-mail://view/<view>`（七个固定视图名之一）。
- 不接受 query、fragment、端口、userinfo；id 经严格正则校验，不做字符串插值。
- 打开方式由 `deepLinkOpenerArgv` 限定：macOS `/usr/bin/open <url>`、Windows `rundll32.exe url.dll,FileProtocolHandler <url>`、Linux `xdg-open <url>`；其它平台返回 `DEEP_LINK_UNSUPPORTED_PLATFORM`。
- `contracts/deep-link-v1.schema.json` 约束 `deepLinkFor()` 生成的逻辑记录（`schema_version / scheme / action / targetId? / requestId?`）。`deepLinkMail` 的数字入参按字符串处理。

### desktop-ipc-v1 契约

- 协议 `desktop-ipc-v1` / `1.0`；`POST /control/desktop-ipc`；头 `x-coremail-control-token`（与 `/control/attach-info` 同一控制通道与令牌）。
- 请求由 `buildDesktopIpcRequest` 生成并符合 `contracts/desktop-ipc-v1.schema.json`：8 个动作（`negotiate`、`status_query`、`unread_overview`、`sync_request`、`login_request`、`draft_open_review`、`focus_window`、`cancel`），`timeout_ms` 100–30000，`request_id` 与幂等键受约束；`sync_request` / `login_request` / `draft_open_review` / `focus_window` / `cancel` 必带幂等键；`forge` principal 只能做 `negotiate` / `status_query` / `unread_overview` / `focus_window`。
- Host 客户端只调用其中三个导航动作。`negotiate` 返回的 `capabilities` 决定是否允许（缺失 → `UNSUPPORTED_CAPABILITY`）。
- 响应严格校验：`kind: "response"`、`protocol_version`、`request_id` / `action` 必须匹配、`ok` 布尔、成功必须 `error: null` 且 `result` 为对象、失败必须 `result: null` 且 `error` 使用合约错误码。任何不合约的响应 → `DESKTOP_IPC_PROTOCOL_INVALID`。
- **服务端状态**：`desktop/src-tauri`（`ipc_server.rs` 与 `desktop_ipc.rs`）已实现 `POST /control/desktop-ipc` 路由及 7/7 能力；原生 App 未运行或 IPC 不可用时，动作自动回退到 Deep Link。

## 五、Forge 轻量协同边界

`FORGE_INTEGRATION` 与 `contracts/forge-integration-v1.schema.json` 完全一致，并冻结：

```json
{
  "schema_version": 1,
  "mode": "external-native-and-plugin",
  "capabilities": { "installGuide": true, "dshMailPluginGuide": true, "deepLinkNavigation": true, "readonlyStatusProbe": true },
  "restrictions": { "embeddedRuntimeAllowed": false, "directDatabaseAccessAllowed": false, "credentialAccessAllowed": false, "approvalGrantAllowed": false }
}
```

两条 **exact**、公开（不受 DSH Connection 校验）、只读路由：

| 路由 | 返回 |
| --- | --- |
| `GET /dsh-mail/forge-probe` | `{ schema_version: 1, observed_at, readonly: true, integration, plugin: { id: "dsh-mail", package, version, installed: true }, native_app: { state, installed, running, holder, download_url, install_guide_url }, deep_links: { open, login, mail_template, draft_review_template }, guides: { install, plugin_enable, host_surface } }` |
| `GET /dsh-mail/forge-integration` | `{ schema_version: 1, integration, deep_links, guides: { install, plugin_enable }, probe_path: "/dsh-mail/forge-probe" }` |

- 仅 `GET` / `HEAD`（HEAD 无 body）；其余 405 且 `Allow: GET, HEAD`。
- probe 不可用或抛错 → `503 { error: { code: "FORGE_PROBE_UNAVAILABLE" } }`；静态 integration 文档仍 200。
- 响应头：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer`。
- 不返回路径、控制令牌、邮件地址、邮件内容或控制 channel 的 attach origin；`plugin_enable` 是固定提示 `plugin_manager action=set_plugin target=include:dsh-mail enabled=true`。
- 原生 App 探测失败按 `state: "unknown"` 降级，不抛出。

## 六、HTTP 与安全边界

- `/api/dsh-mail/*` 先过 DSH Connection 准入：优先 `connection.admit()`（DSH 0.3，`{ peer }` / `{ rejection }`），回退 `connection.requestRejection()`（旧宿主）。缺少两种契约、返回 Promise 或读取抛错 → `503 MAIL_CONNECTION_UNAVAILABLE`，且**不触达 setup**。
- 只有 `GET /api/dsh-mail/email`（可带 `?q=`（裁到 80 字符）与 `?fresh=1`）和 `POST /api/dsh-mail/email/action`。其它方法 → `405 MAIL_METHOD_NOT_ALLOWED`，未知路径 → `404 MAIL_NOT_FOUND`。
- GET 使用 `AbortSignal.timeout(25_000)`；状态构建失败 → `503 MAIL_STATE_FAILED`（不泄露错误文本）。
- POST 必须同时满足：`x-dsh-mail-request: 1`、`content-type: application/json`、`sec-fetch-site` 为 `same-origin` / `none` 或缺省。否则 `403 MAIL_REQUEST_REJECTED`。JSON body 上限 8192 字节（超出 → `413 MAIL_BODY_TOO_LARGE`），必须是对象；非法 JSON → `400 MAIL_BODY_INVALID`。
- 稳定错误码：`MAIL_CONNECTION_UNAVAILABLE`、`MAIL_REQUEST_REJECTED`、`MAIL_NOT_FOUND`、`MAIL_METHOD_NOT_ALLOWED`、`MAIL_BODY_INVALID`、`MAIL_BODY_TOO_LARGE`、`MAIL_STATE_FAILED`、`MAIL_ACTION_INVALID`、`MAIL_ACTION_FAILED`。错误文案不含 stderr、路径、邮箱或令牌。
- `GET /dsh-mail/install-guide` 是公开静态 HTML：无脚本、无表单、无动态状态、无本地绝对路径；CSP 为 `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`，附 `nosniff` / `no-store` / `X-Frame-Options: DENY` / `no-referrer`；仅 GET/HEAD，其余 405。页内唯一外链是 GitHub Releases 下载地址。
- `guide_url` 只来自 Host 的 `webServer` origin；无 `webServer` 的 headless 宿主没有 API 路由与说明页，但胶囊、`zymail_status` 与 Skill 仍可用。

## 七、状态（`zymail_status`，schema_version 3）

```json
{
  "schema_version": 3,
  "observed_at": "2026-12-20T00:00:00.000Z",
  "runtime": { "state": "ready", "product_version": "1.18.6", "node_sqlite": true, "root_source": "package", "node_source": "path", "node_version": "22.20.0", "node_supported": true },
  "configuration_issues": [],
  "agent_cli": { "state": "unverified", "host_path": "unverified", "guidance": "…" },
  "remote_session": { "state": "login_required", "evidence": "native_app_api_status" },
  "native_app": { "state": "running", "installed": true, "running": true, "holder": "coremail-standalone", "platform_supported": true, "download_url": "…", "install_guide_url": "…" },
  "skill": { "entry_profile": "cli", "registered": true, "effective": true, "in_sync": true, "served_profile": "cli", "provider": "runtime", "shadowed": false },
  "next_actions": ["OPEN_NATIVE_APP", "LOGIN_IN_NATIVE_APP"]
}
```

- `runtime`：`--version` 与产品版本一致、Node 满足 `engines.node` 且能加载 `node:sqlite`；`root_source` / `node_source` 记录来源（含 market 轨自发现宿主 Node 的 `host-runtime`）。`NODE_UNAVAILABLE` / `NODE_VERSION_UNSUPPORTED` / `VERSION_MISMATCH` / `SETUP_INVALID` 映射为 `runtime.state: "invalid"`。
- `native_app`：`running`（attach 通道发现）/ `installed` / `missing` / `unknown`；不包含 attach origin、token 或路径。
- `remote_session`：`ready` / `login_required` / `stale` / `unknown`，证据为 `native_app_api_status`、`native_app_api_unavailable` 或 `native_app_unavailable`；仅当原生 App 运行且有 attach 时读取其 loopback `/api/status`（4s，256 KiB 上限）。
- `next_actions` 词表：`CHECK_HOST_CONFIG`、`UPGRADE_DSH_HOST`、`SET_ZYMAIL_NODE`、`RUN_ZYMAIL_SETUP`、`CHECK_AGENT_CLI_PATH`、`CHECK_AGENT_CLI_RUNTIME`、`VERIFY_AGENT_CLI`、`INSTALL_NATIVE_APP`、`OPEN_NATIVE_APP`、`LOGIN_IN_NATIVE_APP`、`CHECK_SKILL_CONFLICT`、`UPDATE_SKILL_COPY`。
- `skill.effective=false` → `CHECK_SKILL_CONFLICT`；`effective=true && in_sync=false` → `UPDATE_SKILL_COPY`；`effective=null` 表示读不到 Skill 视图，不产生冲突提示。插件不自行改动用户 Skill 文件。
- 输出不含正文、邮件地址、绝对路径或原始日志。

## 八、守卫

| 门禁 | 断言 |
| --- | --- |
| `packages/dsh-mail/test/index.test.mjs` | 4 条路由（API prefix、guide、两条 Forge exact）、4 个 effect、0 个斜杠命令；`zymail` 服务只暴露 `resolveProduct / describe / setupState / performAction / nativeApp / forgeProbe` |
| `packages/dsh-mail/test/email-routes.test.mjs` | 准入优先、固定动作白名单、body 上限、状态码映射、无旧 setup 路由 |
| `packages/dsh-mail/test/setup.test.mjs` | 状态机顺序、CLI 摘要脱敏、desktop-ipc→deep-link 回退、拒绝非法 id、单飞锁 |
| `packages/dsh-mail/test/native-app.test.mjs` | 四条 Deep Link、候选安装路径、probe 状态、withAttach 不进入公开 view |
| `packages/dsh-mail/test/desktop-ipc.test.mjs` | 请求/响应对 `desktop-ipc-v1` 合约校验、超时钳制、能力门控、传输失败值为 `DESKTOP_IPC_UNAVAILABLE` |
| `packages/dsh-mail/test/forge-integration.test.mjs` | 常量与 schema 深度一致、两条 Forge 路由 200/405/503、无泄露 |
| `packages/dsh-mail/test/guide-route.test.mjs` | guide 静态、CSP、仅原生 App 文案；无旧 `zy-mail login/onboard` 终端流程 |
| `packages/dsh-mail/test/client-shape.test.mjs`、`client-responsive-layout.test.mjs` | 胶囊/面板/搜索/引导/固定动作/响应式布局 |
| `packages/dsh-mail/test/marketplace-install-invariants.test.mjs` | I17 固定动作白名单；旧安装器/离线载荷耦合已移除 |

## 九、验收缺口

- **DSH 宿主完整重启实机验收未完成**（issue #17 验收清单第二项）：需在真实宿主核对胶囊、面板搜索、未安装 App 的安装引导、已安装 App 点击唤起 `zy-mail://`、`zymail_status` 与 Agent Skill 全部闭环。本仓库只有源码与自动化测试证据。
- **`desktop-ipc` 实机联调待纳入宿主验收**：`desktop/src-tauri` 已实现 `/control/desktop-ipc`（7/7 能力），Host 客户端在 IPC 不可用时自动经 Deep Link 回退；真实 DSH 宿主重启后的端到端 IPC 联调与 `zy-mail://` 协议注册仍属实机验收范围。
- Linux 当前发行不提供 Zy-Mail 原生 App：`platform_supported: false`、`native_app.state: "missing"`，面板只展示下载引导；依赖 Deep Link 的动作返回 `EMAIL_APP_NOT_INSTALLED`。

## 十、相关

- 宿主实现：`packages/dsh-mail/src/index.mjs`；`setup.mjs`、`status.mjs`、`native-app.mjs`、`desktop-ipc.mjs`、`forge.mjs`、`email-routes.mjs`、`guide-route.mjs`
- 契约：`contracts/deep-link-v1.schema.json`、`contracts/desktop-ipc-v1.schema.json`、`contracts/forge-integration-v1.schema.json`
- 插件开发指南：[../../packages/dsh-mail/DEVELOPMENT.md](../../packages/dsh-mail/DEVELOPMENT.md)
- 收敛方案：[../plans/2026-12-19-mail-brand-architecture-convergence-plan.md](../plans/2026-12-19-mail-brand-architecture-convergence-plan.md)
