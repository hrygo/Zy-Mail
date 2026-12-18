# dsh-mail 独立邮件入口与套件发布方案

> **历史文档（2026-11-08，仅供追溯）**：本文关于「默认 disabled / 需显式启用」的决策（§1 硬边界、§5 验收、§6 清单）已于 2026-11-14 被 DEC-1 推翻：市场安装默认启用（`disabled: false`），对外 npm 包名改为 `dsh-coremail`（宿主插件 id 仍为 `dsh-mail`）。本文保留原文，不再作为实施依据；以 `marketplace-first-install-plan.md`（v3 FINAL）为准。

## 1. 结论与边界

**结论：邮件是独立 DSH 功能，不再挂在 IAM 企业门户下。** 入口、设置面板和状态展示都由 `dsh-mail` 自己提供；`企业身份套件` 的 IAM 插件不增加邮件菜单、路由、配置或测试。

这是一个产品边界变化：此前的“IAM 登录后才显示邮件入口”被取代。IAM 未登录、IAM 未安装、IAM 被禁用，都不影响邮件入口和邮件运行时。

| 层 | 归属 | 负责 | 不负责 |
|---|---|---|---|
| DSH 客户端 | `dsh-mail` 的 `dsh.client` 半 | 左下角邮件入口、状态点、设置面板、打开页面 | 安装包、跑 CLI、收密码 |
| DSH Host | `dsh-mail` Host 半 | `/api/dsh-mail/*`、状态、setup 编排、命令、MCP、Skill | 渲染菜单、实现 Zy-Mail 运行时 |
| Zy-Mail | `zymail` 依赖 | runtime、wrapper、登录、WebUI、服务、数据 | DSH 菜单与状态展示 |
| IAM | `企业身份套件` | 企业身份与其他产品 | 邮件入口、邮件路由、邮件配置 |

硬边界：

- 不制作 DSH 发行版，只做插件；套件安装仍是 `dsh-mail` + 可选企业套件。
- `dsh-mail` 默认随套件安装但保持 disabled；**启用 `dsh-mail` 是唯一功能开关**，不另设 `emailEnabled`。
- dsh-mail 不依赖 IAM；IAM 也不依赖 dsh-mail 的邮件能力。
- DSH 不接收密码、2FA、Cookie、SID；登录在终端和系统密钥环完成。
- 安装边界不变：DSH 插件页负责安装；dsh-mail 不调用 `pluginManager.installBundle`。

### 1.1 现状与差距

调研基线：2026-11-08，工作区 `package.json` 为 `1.18.10`；`packages/dsh-mail` 为 `0.1.0`。目标发布版本按发行 SOP 提升（本文以 `1.19.0` 为示例；测试不硬编码，读 manifest）。

| 现状 | 对方案的影响 | 需要补的层 |
|---|---|---|
| `dsh-mail` 只有 Host，无 `dsh.client`/`client.js` | 没有 DSH 入口 | Client 半、manifest、locale |
| `resolveLaunch` 只查显式 `zyMailRoot` 与包祖先 | 套件独立安装找不到 `zymail` 依赖 | `node_modules/zymail` 依赖解析 |
| 没有 setup 状态机 | UI 无法判断配置/登录/runtime | `src/setup.mjs` |
| Host 没有 HTTP 路由 | Client 无法请求状态/setup | `src/email-routes.mjs` |
| 没有 `install --payload-only` | 不能只装 runtime/wrapper 而不注册服务 | `src/install/payload.js` + CLI 命令 |
| `waitForWebuiHealth` 只检查 `{status:"ok"}` | 同端口其他服务可能被误判 | health 增加 `service=zy-mail-webui` 校验 |
| `status` 只有 TTL 缓存，没有失效入口 | payload/start 后可能读到旧状态 | `status.invalidate()` |
| `dsh-mail` 无版本锁步依赖 | UI 与 runtime 可能漂移 | `dependencies.zymail` 固定版本 |
| 现有安装器会改 shell PATH | GUI 触发隐藏副作用 | payload-only 默认只写 wrapper，不改 profile |
| 没有 `dsh-mail` 独立 tarball/套件条目 | 插件页只能从 Zy-Mail 包内目录安装 | Task 6 打包与套件 |
| 没有包内静态安装/产品说明页 | 原需求要浏览器可读的产品页与安装指引 | 包内 `assets/install-guide.html` + `webServer` 公开只读资源路由 |

## 2. 入口归属与 UI 选型

### 2.1 调研口径

调研时间：2026-11-08。环境：DSH `0.2.2-rc.1`，通过 `cordis_inspect_query` 读取当前客户端 Slot 目录，不把历史截图或旧版本文档当作当前事实。

当前可用的全局位置：

| Slot | 类型 | 当前占用/约束 | 适合作什么 |
|---|---|---|---|
| `sidebar.footer.action` | list，root | 已有 `cordis-panel`；owner props 只有 `{wide}` | 左下角动作，适合快速入口 |
| `sidebar.panellist` | list，root | 已有 `plugins`、`dsh-market`、`schedules`、`dsh-context`；每个 id 对应 `main` 面板 | 一等导航，适合完整产品页 |
| `main` | keyed，root | `conversation` 已占用；可按 key 注册 | 完整面板内容 |
| `settings.launcher` | single，root | 只有一个占位，已被 shell 占用；不添加入口 | 账户/设置启动器 |
| `settings.section` | list，root | 已有 10 个 section；属于设置页 | 持久配置页，不是入口 |
| `shell.overlay` | list，root | 覆盖全窗口，适合对话框 | 首配/状态面板 |
| `conversation.header.leading` | 会话级 | 只在会话头部出现 | 会话内动作，不适合全局邮件 |

### 2.2 候选比较

| 候选 | 发现性 | 就绪后打开成本 | 首配承载 | 冲突/实现成本 | 判定 |
|---|---|---|---|---|---|
| `sidebar.footer.action` + `shell.overlay` | 中：左下角，宽栏显示“邮件” | 一次点击直接打开 | 面板承载完整状态/命令 | 低；附加 list，不替换现占位 | **v1 采用** |
| `sidebar.panellist` + `main` | 高：与 Plugins/Market 同级 | 先切面板，再点打开（两步） | 完整面板 | 中；需同时注册 `main`，且要维护面板状态 | 备选，不作为 v1 |
| `settings.launcher` | 低：账户菜单内 | 先进设置 | 设置页 | 高；single 且已占用，必须替换 | 不采用 |
| `settings.section` | 低：设置里 | 先进设置 | 适合配置 | 低；但没有全局入口 | 只用于未来“高级设置” |
| `shell.overlay` 单独浮动按钮 | 低：依赖浮层 | 一次点击 | 可承载 | 低；遮挡主界面，不稳定 | 不采用 |
| `conversation.header.leading` | 低：仅会话内 | 依赖会话 | 不适合 | 低但作用域错误 | 不采用 |

### 2.3 结论：v1 用左下角动作 + overlay

选择 `sidebar.footer.action` + `shell.overlay`，理由不是“最显眼”，而是**产品形态匹配**：

1. **邮件页在外部 WebUI**。DSH 入口的本质是“状态 + 启动器”，不是第二个邮件客户端。就绪后用户要的是一次点击打开，而不是先进一个空面板再点一次。
2. **首配是低频流程**。配置/登录需要终端交接；用 overlay 承载完整状态、命令和错误，不需要占用主面板导航。
3. **左侧底部与原需求一致**。宽栏显示“邮件”，56px rail 显示图标；图标有 `aria-label`，状态点不依赖颜色单独表达。
4. **不替换任何现有占位**。`sidebar.footer.action` 是附加 list；`shell.overlay` 也是附加 list；不会覆盖 shell 的 `settings.launcher`，也不会与 IAM 的账户入口争夺单占位。
5. **不重复入口**。不同时注册 `panellist`，避免两个入口、两套状态和两套首配流程。

`sidebar.panellist` 是唯一值得保留的升级路径：如果后续邮件入口要承担未读、最近邮件、快速写信等“产品首页”职责，再把它升级为 `panellist` + `main` 面板；Host 路由和 `setup` 服务不变，只替换 Client 的展示层。v1 不预留双入口。

### 2.4 依赖方向

```text
DSH UI (dsh-mail client)
   ↓ 同源 /api/dsh-mail/*
dsh-mail Host（setup 服务）
   ↓ 固定 argv
zy-mail CLI / runtime / WebUI
```

IAM 不在这条链上。若把入口放回 IAM 并保留 IAM 登录门禁，会产生 `IAM UI → dsh-mail → zymail` 与 `dsh-mail UI → IAM` 的双向依赖；独立方案避免这一点。

## 3. 入口与状态机

### 3.1 入口

`dsh-mail` 的 Client 半注册：

```js
ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
  name: 'sidebar.footer.action',
  id: 'dsh-mail',
  order: 20,
  label: () => '邮件',
}, MailEntry));

ctx.slots.inject('shell.overlay', () => ctx.slots.register({
  name: 'shell.overlay',
  id: 'dsh-mail-setup',
}, MailOverlay));
```

`MailEntry` 是左下角图标按钮，展开时显示“邮件”和状态点；`MailOverlay` 只在用户打开设置面板时渲染内容。两个组件共享一个模块级小 store，避免各自轮询和状态分叉。

`dsh-mail` 被禁用时 Client 半不加载，入口自然消失；这就是“默认安装、用户配之前不启用”的实现方式。

### 3.2 状态

| 状态 | 判定 | 点击行为 | 入口文案 |
|---|---|---|---|
| `runtime_unavailable` | `runtime.state` 为 `setup_required`/`invalid`/`unknown`（CLI 不可达） | 打开面板；`next_action=RETRY`，不自动 payload | 需修复 |
| `configuration_required` | `configuration.file`/`identity` 需要处理 | 打开设置面板 | 待配置 |
| `login_required` | 配置就绪，`session.file` 缺失/stale | 打开设置面板 | 待登录 |
| `service_stopped` | runtime CLI 可用，WebUI 未安装/停止/degraded | 打开面板；主按钮 `ensureWebui`；`guide_url` 存在时提供静态说明页链接 | 待启动 |
| `ready` | `/api/health` 返回 `service=zy-mail-webui` | 直接打开 WebUI | 邮件 |
| `error` | 状态读取失败、服务身份不符、setup 异常 | 打开设置面板 | 异常 |

没有 `not_installed` 和 `installed_disabled` 状态：`dsh-mail` 已加载才存在 Client 入口；未安装或被禁用时不存在入口。

这是“邮件独立插件”的必然边界：入口由 `dsh-mail` 的加载/启用决定，不由 IAM 或 shell 兜底。用户所说的“email 未安装”在本方案中区分为两层：

1. `dsh-mail` 未安装/未启用：没有邮件入口；这是套件安装与启用流程的事，不在 IAM 里伪造入口。
2. `dsh-mail` 已启用、CLI 可达但 versioned runtime/WebUI 未准备：入口存在，打开安装引导面板；这是 `webui.state=not_installed/stopped` + `runtime.state=ready`。

“`dsh-mail` 已安装但 Zy-Mail runtime 未准备”不是 `dsh-mail` 未安装；此时 CLI 可达、WebUI 未安装/停止，入口打开面板，展示产品说明、当前缺项和“准备并启动”按钮；面板就是安装操作页。若 `runtime.state=setup_required`，说明 CLI 本身不可达，面板显示“需修复”，不提供无法执行的 payload。

产品页不依赖外部 URL：`dsh-mail` 包内预置 `assets/install-guide.html`，Host 在 `webServer` 存在时注册公开只读资源路由 `GET /dsh-mail/install-guide`，面板提供“在浏览器打开产品与安装说明”链接。页面只含静态产品介绍、系统要求、三步安装/首配说明和通用命令，不含动态状态、绝对路径、邮箱、Cookie 或命令输出；它不依赖 DSH Connection，因为顶层浏览器导航没有 RPC 凭据。Electron/headless 没有 `webServer` 时 `guide_url=null`，面板隐藏该链接，不伪造页面地址。

状态规则：

- **先看 runtime 是否可达，再看配置/登录，最后看服务**；`next_action` 顺序为 `RETRY → ONBOARD → LOGIN → SETUP → OPEN → RETRY → NONE`；`RETRY` 只表示刷新/修复，不自动执行。
- 配置缺失时只给 `zy-mail onboard`，不装 runtime、不启动服务。
- 登录缺失时只给 `zy-mail login`，不装 runtime、不启动服务。
- 配置和登录都通过后才允许 payload-only 和 `webui start`。
- `preflight.session` 为 `unknown` 时直接 fail closed，返回登录命令，不 payload、不启动服务。
- WebUI 运行中优先直接打开；`service` 身份不符时进入 `error`，不误开同端口其他服务。

### 3.3 设置面板

```text
邮件
├─ 标题：邮件
├─ 状态：待准备 / 待配置 / 待登录 / 待启动 / 已就绪 / 异常
├─ 主按钮：准备并启动 / 复制配置命令 / 复制登录命令 / 打开邮件 / 重试
├─ 次按钮：刷新、产品与安装说明（guide_url 非空时）、关闭
├─ 命令区：显示 `zy-mail onboard` 或 `zy-mail login`，支持复制
└─ 错误区：固定文案 + 可重试
```

行为：

- 面板打开时拉一次 `/api/dsh-mail/email`，之后每 2 秒刷新；关闭即停。
- 入口按钮每 10 秒刷新一次状态；面板打开时以面板轮询为准，避免双请求。
- POST 期间设置 `busy`，暂停轮询，避免旧响应覆盖新状态。
- `ONBOARD`/`LOGIN` 只复制 `absolute_command`，不显示密码输入框；复制失败时展示完整命令。
- `SETUP` 调 `POST /api/dsh-mail/email/setup`；成功且 `state=ready` 时打开 `url`。
- `SETUP` 返回 `EMAIL_ONBOARD_REQUIRED` / `EMAIL_LOGIN_REQUIRED` / `EMAIL_PAYLOAD_FAILED` 时，面板展示对应下一步，不显示原始 stderr。
- 打开页面用 `window.open(url, '_blank', 'noopener,noreferrer')`；被拦截时展示可点击 URL。
- `guide_url` 非空时显示“产品与安装说明”，只做普通新标签打开；页面不发起 setup，不替代“准备并启动”。

## 4. 架构

### 4.1 组件关系

```text
┌──────────────────────────────────────────────────────────────┐
│ DSH Web UI                                                   │
│  ┌────────────────────────────┐   ┌────────────────────────┐ │
│  │ sidebar.footer.action      │   │ shell.overlay          │ │
│  │ MailEntry（邮件/状态点）    │──▶│ MailOverlay/SetupPanel │ │
│  └─────────────┬──────────────┘   └───────────┬────────────┘ │
│                └────────── 共享 store ────────┘              │
└───────────────────────────────┬──────────────────────────────┘
                                │ GET/POST /api/dsh-mail/email
┌───────────────────────────────▼──────────────────────────────┐
│ dsh-mail Host                                                │
│  route guard → setupState/ensureWebui → status/runner         │
│  commands / tools / MCP / Skill                               │
└───────────────────────────────┬──────────────────────────────┘
                                │ 固定 argv / 版本化 runtime
┌───────────────────────────────▼──────────────────────────────┐
│ zymail dependency                                            │
│  runtime / wrapper / onboard / login / WebUI / data          │
└──────────────────────────────────────────────────────────────┘

IAM（企业身份套件）不在邮件链路上。
```

### 4.2 Host 路由

`dsh-mail` 在 `ctx.get('webServer')` 存在时注册前缀路由 `/api/dsh-mail`；不存在时保持 headless，不影响命令、MCP、Skill。

| 路由 | 用途 | 约束 |
|---|---|---|
| `GET /api/dsh-mail/email` | 读取 setup 状态；`?fresh=1` 绕过 doctor 10s 缓存 | 同源；Connection 校验；超时 5s |
| `POST /api/dsh-mail/email/setup` | payload + 启动服务 | `confirm:true`；同源 + mutation header；无任意参数 |
| `GET /dsh-mail/install-guide` | 包内静态产品/安装说明页 | 公开只读；`exact`；仅 GET/HEAD；CSP；无动态数据 |

安全：

- `/api/dsh-mail/*` 先过 DSH Connection 的 `requestRejection`；没有 `ctx.connection` 时 fail closed `503`。`GET /dsh-mail/install-guide` 是唯一的公开例外：它只返回包内静态 HTML，不含动态状态或秘密，并在响应头用严格 CSP、`nosniff`、`no-store`、`frame-ancestors 'none'` 限制。
- POST 必须带 `x-dsh-mail-request: 1`、`content-type: application/json`，`sec-fetch-site` 只允许 `same-origin`/`none`。
- 只接受 `POST /api/dsh-mail/email/setup` 的 `{ confirm: true }`；不接收 URL、包名、命令、路径等参数。
- API 路由只返回状态、URL、命令和错误码；静态页不含 stderr、邮箱、Cookie、SID、token 或本机路径。
- 不提供 **dsh-mail 自身**的安装入口；它由 DSH 插件页/套件安装。面板里的“准备并启动”只装 Zy-Mail runtime payload，不调用 `installBundle`。

### 4.3 `setupState()`

```json
{
  "schema_version": 1,
  "runtime": { "state": "ready|setup_required|invalid|unknown", "version": "1.19.0|null", "code": null },
  "configuration": { "state": "ready|required|unknown" },
  "session": { "state": "ready|login_required|stale|unknown" },
  "webui": { "state": "running|degraded|stopped|not_installed|unknown|invalid", "url": "http://127.0.0.1:12345/|null" },
  "guide_url": "http://127.0.0.1:65275/dsh-mail/install-guide|null",
  "next_action": {
    "code": "ONBOARD|LOGIN|SETUP|OPEN|RETRY|NONE",
    "command": "zy-mail onboard|zy-mail login|null",
    "absolute_command": "/path/node /path/zymail/bin/zy-mail.js onboard|...|null"
  }
}
```

`next_action` 顺序：

1. `runtime.state in {"setup_required","invalid","unknown"}` → `RETRY`（CLI 不可达，后续命令都无法执行）。
2. `configuration.state in {"required","unknown"}` → `ONBOARD`（未知也 fail closed 到配置引导，不 payload）。
3. `session.state in {"login_required","stale","unknown"}` → `LOGIN`（未知也 fail closed 到登录，不 payload）。
4. `webui.state in {"stopped","degraded","not_installed"}` → `SETUP`。
5. `webui.state === "running"` → `OPEN`。
6. `webui.state === "unknown"` / `"invalid"` → `RETRY`。
7. 其他 → `NONE`。

### 4.4 `ensureWebui()`

```json
{
  "schema_version": 1,
  "state": "ready|onboard_required|login_required|error",
  "code": "EMAIL_READY|EMAIL_ONBOARD_REQUIRED|EMAIL_LOGIN_REQUIRED|EMAIL_RUNTIME_INVALID|EMAIL_PAYLOAD_FAILED|EMAIL_SERVICE_FAILED|EMAIL_INVALID_URL|EMAIL_SETUP_BUSY",
  "message": "面向用户的短句",
  "url": "http://127.0.0.1:12345/|null",
  "command": "zy-mail onboard|zy-mail login|null",
  "absolute_command": "/path/node /path/zymail/bin/zy-mail.js ...|null"
}
```

执行顺序：

1. `confirmed:true`，否则 `EMAIL_CONFIRM_REQUIRED`。
2. `runtime.state in {"setup_required","invalid","unknown"}` → `EMAIL_RUNTIME_INVALID`（CLI 不可达，不能 payload）。
3. preflight 读 `configuration.file/identity` 与 `session.file`：
   - 配置 required/unknown → `EMAIL_ONBOARD_REQUIRED`。
   - 登录 required/stale/unknown → `EMAIL_LOGIN_REQUIRED`。
   - 都 fail closed，不 payload。
4. WebUI 已运行 → `EMAIL_READY`。
5. 其余情况总是 payload-only；`installPayload` 自己复用 active runtime，重复调用不应重装；`npm` 优先从选定 `nodePath` 同目录解析，找不到再查绝对路径的 PATH 项；registry 只接受 http(s) 且无 userinfo。
6. payload 后 runtime 必须 ready；preflight 的 session/config unknown 已在第 2 步 fail closed，不存在“payload 后重查”的旁路。
7. `zy-mail webui start --no-open`；返回 `status:ready` 且 `data.state:"running"` 才算成功。
8. 返回 URL；任何失败只给稳定错误码。

`status.runtime.state === "ready"` 只证明依赖里的 CLI 可执行，不证明 `~/.local/share/zy-mail/current` 已激活；跳过 payload 的唯一依据是 `installPayload` 的 active runtime 复用，不是 status。

### 4.5 客户端状态与请求

Client 半只通过同源 `/api/dsh-mail/*` 访问 Host；不直接读本机文件、不跑 CLI、不访问 Coremail。

- 入口 store：`{ state, nextAction, url, open, busy, notice }`。
- 轮询：入口 10s，面板 2s；`document.visibilityState` 为 hidden 时暂停。
- 所有 timer、listener、fetch 通过 `ctx.effect`/组件 cleanup 释放；面板“刷新”用 `?fresh=1`，避免终端登录后仍读到 10s 缓存。
- 文案走 Client locale；注册 `dsh-mail` 命名空间，zh/en 两套。
- 图标用包内 `icon.svg` 或内联 SVG；不读取其他插件 DOM、样式或组件。

### 4.6 setup 并发、取消与 URL 校验

`ensureWebui` 是唯一会改动运行态的操作，必须防止 UI 连点、命令与面板并发：

- **单飞（single-flight）**：模块级 `pendingSetup` 保存同一个 Promise；并发 POST、`/zymail service setup` 和客户端重试共享一次执行，返回同一结果。
- **跨进程锁**：payload 仍走 `withInstallLock`；拿不到锁返回 `EMAIL_SETUP_BUSY`，不并行写 runtime。
- **取消边界**：`AbortSignal` 只用于状态读取和未开始的 setup；已开始的 payload/activate 不因浏览器断开而中断，避免留下半装。UI 断线后通过轮询恢复状态。
- **v1 同步 POST**：一次请求等待到 ready/错误；不引入后台 job 表。若实测 setup 经常超过 60 秒，再增加 `POST` 返回 job + `GET` 进度；这是 v1.1，不提前复杂化。
- **状态失效**：setup 成功/失败后清空 `state` 缓存；下一次轮询读到新状态。

URL 校验复用现有 `packages/dsh-mail/src/url.mjs` 的 `validateLoopbackUrl`，不在 setup 里维护第二套规则：

1. 协议只允许 `http:`；拒绝 `https:`、`file:`、`javascript:`、`data:`。
2. host 只允许数字 loopback `127.0.0.1` 与 `[::1]`；不允许 `0.0.0.0`、`localhost`、局域网地址、域名。
3. 必须有显式数字端口；拒绝 `username`/`password`、query、hash、非根 path。
4. 返回规范化根 URL；不合法则 `EMAIL_INVALID_URL`，不打开窗口。

setup 只做“调用 `validateLoopbackUrl` + 服务身份校验”，不复制 URL 解析；Client 也不自行拼接地址，只打开 Host 返回的已校验 URL。

### 4.7 Client 架构

Client 是薄展示层，不复制 Host 判定：

```text
MailEntry (footer) ─┐
                    ├─ store（唯一状态源）─ fetch scheduler ─ /api/dsh-mail/email
MailOverlay ────────┘
```

- **store**：`{ data, status, open, busy, notice, lastError }`；`subscribe`/`set`；组件只读 store。
- **fetch scheduler**：同一路径同一时刻只有一个 in-flight 请求；入口和面板共享；`busy` 时暂停轮询；`AbortController` 在卸载时取消。
- **轮询**：入口 10 秒，面板 2 秒；`document.visibilityState === "hidden"` 时跳过；关闭面板停止 2 秒轮询。
- **渲染**：`MailEntry` 接收 `{wide}`；宽栏显示图标+“邮件”+状态点，窄栏只显示图标和 `aria-label`；`MailOverlay` 使用 `role="dialog"`、`aria-modal="true"`、焦点进入面板、Escape 关闭、关闭后焦点回到入口。
- **状态文案**：`ONBOARD`/`LOGIN`/`SETUP`/`OPEN`/`RETRY` 映射为固定 zh/en 文案；服务端错误码映射为用户短句，原始错误只进日志。
- **打开策略**：`nextAction.code === "OPEN"` 直接 `window.open`；`SETUP` 只打开面板，面板主按钮点击后才 `POST setup`；`guide_url` 非空时面板提供静态说明页链接（普通新标签，不 POST）；`busy` 时按钮禁用并显示进度；弹窗被拦截时显示可复制 URL。
- **无凭据**：Client 不读取 `~/.zy-mail`、不访问 Coremail、不接收密码/2FA；命令只用于展示/复制。

### 4.8 包与运行形态

- **单包双半**：`dsh-mail` 同时提供 Host 和 Client；不拆 `dsh-mail-ui`，避免版本矩阵和“装了 Host 没装 UI”的半状态。
- **Client 可选**：`dsh.client` 只在 Web 宿主加载；Host 不硬依赖 `webServer`，CLI/headless 仍可用命令、MCP、Skill。
- **无新增运行时依赖**：Client 复用宿主 React，不把 React 打进包；`client.js` 是纯 JS，无构建步骤。
- **版本锁步**：`dsh-mail` 与 `zymail` 使用同一发布版本；`dsh-mail` 的 `dependencies.zymail` 固定版本，避免 UI/运行时漂移。
- **不接管安装**：DSH 插件页/套件负责安装；dsh-mail 不调用 `installBundle`，避免两个安装器。
- **包内静态页**：`assets/install-guide.html` 是唯一预置页面；Host 通过 `webServer.register({ kind: "exact", path: "/dsh-mail/install-guide", resource })` 只读提供，不引入静态目录服务、不读用户数据。没有 `webServer`（Electron/headless）时 `guide_url=null`。
- **不嵌入 WebUI**：Zy-Mail WebUI 是独立 loopback 应用；dsh-mail 只打开系统浏览器/新标签，不 iframe、不代理、不复制邮件数据。

模块边界：

| 模块 | 只负责 | 不应包含 |
|---|---|---|
| `src/index.mjs` | 装配、注册命令/工具/Skill、挂路由、provide 服务 | 状态机、HTTP 解析、UI 逻辑 |
| `src/setup.mjs` | `state`/`ensureWebui`、doctor 映射、单飞 | HTTP、客户端文案、直接渲染 |
| `src/email-routes.mjs` | 路径/方法/同源/Connection/CSRF、JSON 响应 | payload、doctor、命令拼接 |
| `src/status.mjs` | 组件快照与健康探测 | 启动编排、UI 状态 |
| `src/url.mjs` | loopback URL 校验与系统打开 | 状态判定 |
| `src/launch.mjs`/`runner.mjs` | 产品根/Node 解析、固定 argv 执行 | 业务状态 |
| `client.js` | 入口、面板、store、请求/轮询、文案 | 读文件、跑 CLI、收密码 |

CLI 与 UI 共用 `setup`；`/zymail service setup` 不再单独跑 `webui start`，避免两条启动逻辑。

### 4.9 功能演进

| 阶段 | 范围 | 理由 |
|---|---|---|
| v1 | 左下角入口、overlay、状态、setup、打开 | 解决“找到并打开邮件”的主路径 |
| v1.1 | setup job/进度、取消、快速 summary | 仅当实测 setup 长或轮询压力明显 |
| v1.1 | 未读角标、最近邮件、快速写信 | 需要 Zy-Mail 稳定本地 API；不在 Client 抓数据库/页面 |
| 后续 | `settings.section` 高级设置 | 配置项增多时再拆，不作为入口 |
| 备选 | `panellist` + `main` 产品首页 | 邮件要成为 DSH 内产品中心时再升级 |

明确不做：

- 不在 DSH 内嵌 WebUI 或代理邮件正文。
- 不从 WebUI/数据库抓未读、联系人或正文；需要时由 Zy-Mail 提供显式 API。
- 不恢复 IAM 登录门禁，不增加第二个入口。
- 不为“未来可能的多产品”提前拆包。

### 4.10 架构审查

已处理的耦合/可靠性问题：

1. 入口、面板、路由全部归 dsh-mail；IAM 无邮件代码。
2. 路由只做 transport，状态机在 `setup`，CLI 与 UI 共用。
3. 配置/登录前置，缺一项不 payload、不启动。
4. preflight unknown 直接 fail closed，不进入 payload。
5. 服务启动校验 `service=zy-mail-webui`，不误开同端口其他服务。
6. 并发 setup 单飞 + 安装锁；不重复写 runtime。
7. 打开 URL 只允许 loopback http；拒绝任意跳转。
8. 路由同源 + Connection + mutation header；无 connection fail closed。
9. 错误响应脱敏；不返回 stderr/路径/邮箱。
10. Client 不阻塞 Host；headless 仍可用。

残余风险（不宣称“零风险”）：

- `dsh-mail` 仍是非 scoped 包名；内部 registry 失效/同名覆盖需要发布侧控制。
- DSH Client Slot 契约随版本变化；`sidebar.footer.action`/`shell.overlay` 需要版本门禁和手工 UI 验收。
- 浏览器弹窗策略因浏览器而异；只能提供可复制 URL 兜底。
- 关闭面板不会取消已开始的安装；v1 依赖轮询恢复，v1.1 再评估 job/取消。
- 自定义端口、代理、同端口占用仍需实测。
- 三平台 UI 验收是手工门禁，自动化只能覆盖模块形状和路由。

## 5. 组合与部署

```text
host-suite-<version>.zip
  suite.json                 版本、SHA256、安装顺序
  install.md                 dsh-mail 独立安装/启用/配置/登录/启动
  vendor/
    dsh-mail-1.19.0.tgz       Host + Client
    zymail-1.19.0.tgz         dsh-mail 的依赖（由 registry 解析）
    host-enterprise-shell-<version>.tgz（可选）
```

- 套件安装 `dsh-mail@1.19.0` 后保持 disabled；用户启用后左下角出现“邮件”。
- 宿主企业功能包保持原版本；邮件功能不需要它。套件可以继续附带它给其他企业功能。
- `dsh-mail` 依赖 `zymail`；`zymail` 不依赖 dsh-mail。
- `dsh-mail` 的 `dsh.client` 由 DSH 自动加载；不另起 Web 服务、不改 DSH 发行版。
- 内部 npm registry 是唯一来源；不允许 public fallback 解析 `dsh-mail`/`zymail`。

## 6. 首次配置顺序

```text
1. 安装 dsh-mail（disabled）
2. 启用 dsh-mail
   → 左下角出现“邮件”（待准备）
3. 点击“邮件”
   → GET /api/dsh-mail/email
   → 面板显示“待配置”；可点“产品与安装说明”查看包内静态页
4. 终端运行 zy-mail onboard
   → 写配置、身份、凭据；不注册服务
5. 面板刷新为“待登录”
6. 终端运行 zy-mail login
   → 浏览器完成 2FA；密码只进系统密钥环
7. 面板点“准备并启动”
   → payload-only：runtime、wrapper；默认不改 shell PATH
   → zy-mail webui start --no-open
   → /api/health 校验 service=zy-mail-webui
8. 打开邮件页
```

后续：

- `ready`：点击入口直接打开。
- `service_stopped`：点击打开面板；主按钮 setup/start，成功后打开；失败回面板。
- `dsh-mail` 被禁用：入口消失；已运行的 WebUI 不被强制停止，直接 URL 仍可用。
- 登录过期：面板回到“待登录”，只给终端登录命令，不自动重试密码。

## 7. 跨仓库改动

| 仓库/位置 | 改动 |
|---|---|
| `packages/dsh-mail/package.json` | 版本、`private:false`、`exports ./client`、`files`、`dsh.client` |
| `packages/dsh-mail/client.js`（新增） | 入口、overlay、共享 store、locale、轮询 |
| `packages/dsh-mail/src/setup.mjs`（新增） | `setupState`、`ensureWebui`、doctor 映射、绝对命令 |
| `packages/dsh-mail/src/email-routes.mjs`（新增） | `/api/dsh-mail/*`、Connection/CSRF、错误映射 |
| `packages/dsh-mail/src/guide-route.mjs`（新增） | 公开只读静态页路由、CSP、`guide_url` |
| `packages/dsh-mail/assets/install-guide.html`（新增） | 产品介绍、系统要求、安装/首配步骤；无动态数据 |
| `packages/dsh-mail/src/index.mjs` | 接线 setup/routes；保持现有命令、MCP、Skill |
| `packages/dsh-mail/src/commands.mjs` | `service setup` 复用同一个 setup 服务 |
| `packages/dsh-mail/locale/*.json` | 邮件入口/面板文案 |
| `packages/dsh-mail/cordis.patch.yml` | `dsh-mail` 行改成字面量 `disabled: true`；`mcp-zymail` 保持 disabled；Client 只在启用后加载 |
| `src/install/payload.js`（新增） | payload-only：pack、runtime、activate、wrapper、可选 PATH、回滚 |
| `bin/zy-mail.js` | 新增 `install --payload-only` |
| `src/install/runtime.js` | `installRuntime` 接受 `registry`/`npmPath` |
| `企业身份套件` | 不改邮件代码；不新增 email 路由、菜单、配置 |
| 套件 `install.md`/`suite.json` | 改为 dsh-mail 独立入口；企业套件可选 |

## 8. 验收矩阵

| # | 场景 | 预期 |
|---|---|---|
| 1 | 全新 profile 安装套件 | `dsh-mail` installed、disabled；无邮件入口 |
| 2 | 启用 `dsh-mail` | 左下角出现“邮件”；IAM 未登录/未安装也出现 |
| 3 | 点击入口，CLI 可达但 WebUI 未安装 | 面板“待启动”；不自动启动服务 |
| 4 | 未配置 | `configuration_required`；展示 `zy-mail onboard`；不装 runtime |
| 5 | 已配置、未登录 | `login_required`；展示 `zy-mail login`；不装 runtime |
| 6 | 配置/登录就绪 | payload-only 成功；wrapper 存在；默认不改 shell profile |
| 7 | 点“准备并启动” | 服务启动；`/api/health` 返回 `service=zy-mail-webui`；可打开 |
| 8 | 就绪后点击入口 | 直接打开；无中间面板 |
| 9 | 服务停止后点击 | 打开面板；主按钮启动成功后打开；失败回面板 |
| 10 | 禁用 `dsh-mail` | 入口消失；无 IAM 依赖；WebUI 不强制停止 |
| 11 | IAM 未安装/未登录 | 邮件仍可用，不请求 IAM |
| 12 | 自定义 WebUI 端口 | 使用 `setupState().webui.url`，不用固定 12345 |
| 13 | registry 不可达/缺 npm | 安装失败可恢复，不留半装 |
| 14 | 同端口非 Zy-Mail 服务 | 健康探测校验 service，不误开 |
| 15 | 跨源/无 mutation header 的 POST | 403，不执行 setup |
| 16 | 无 `ctx.connection` | 503，不暴露 setup |
| 17 | payload 失败 | 返回稳定错误码，不显示 stderr |
| 18 | 关闭/重开面板 | 轮询清理，无重复请求 |
| 19 | 窄栏/宽栏 | 窄栏图标有 `aria-label`；宽栏显示“邮件”；状态不只靠颜色 |
| 20 | 并发点击/命令与面板同时 setup | 单飞；只执行一次 payload/start |
| 21 | 非法 URL（非 loopback、https、带 userinfo） | 拒绝打开，返回 `EMAIL_INVALID_URL` |
| 22 | 键盘操作 | 面板可 Escape 关闭，焦点回到入口，按钮可 Tab |
| 23 | 服务端错误 | 界面只显示固定短句，不泄露 stderr/路径 |
| 24 | 浏览器打开 `/dsh-mail/install-guide` | 200 `text/html`；CSP/nosniff/no-store；无 Connection 也可读；无动态数据 |
| 25 | Electron/headless（无 `webServer`） | `guide_url=null`；面板隐藏说明页链接；命令/MCP/Skill 正常 |
| 26 | 静态页尝试 POST/带 query | 只读资源路由拒绝；不触发 setup；页面只含通用说明 |

## 9. 发布与回退

- `dsh-mail`：`1.19.0`；`zymail`：`1.19.0`；`企业身份套件`：不改版本。
- 套件：`2026.11.1`；`dsh-mail` 默认 disabled。
- 发布前：`npm pack --ignore-scripts` 检查 `client.js`、`src/setup.mjs`、`src/email-routes.mjs`、`src/guide-route.mjs`、`assets/install-guide.html`、`locale`、`icon.svg`；构建/测试按 Task 门禁。
- 回退：`dsh-mail` 回到上一版本并重启 DSH；入口随 Client 消失。Zy-Mail runtime/配置/数据不删除；WebUI 服务可继续按原方式运行。
- 安全：不向 DSH 传密码/2FA/Cookie/SID；不在日志中输出命令参数中的凭据；registry 不接收 userinfo。
- 明确边界：**邮件不再要求 IAM 登录**；这是本方案与旧 IAM 方案的决定性差异。
