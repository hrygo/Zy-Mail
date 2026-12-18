# DSH 邮件入口与 dsh-mail 实施验收

**时间：** 2026-11-08（Asia/Shanghai）
**范围：** `feat/dsh-mail-email-entry` 隔离 worktree；`dsh-mail` 的 Host 半、Client 半、setup 路由、静态说明页与 payload-only 安装适配。
**已执行：** 在独立临时 DSH profile 中安装本地 bundle、启用/停用入口、实际 API 与静态说明页、浏览器实屏、键盘焦点、窄栏、中心面板及确认请求；在临时 HOME 执行真实 payload-only 安装、包装器版本、二次复用和半安装修复。终验使用新的隔离 `DSH_HOME` 与临时 `ZYMAIL_HOME`，分别实测 runtime invalid、ONBOARD、LOGIN 三种真实 Host 状态，并重新跑 dsh-mail/根插件/完整 Node/CI/test:all 门禁；OPEN 与 SETUP 的点击/忙碌关闭由当前 bundle 的网络 mock 实屏验证，未执行真实邮箱登录。补记：已将 `dsh-mail@1.18.11` 实际安装到当前 `desktop` profile；入口先以左下角 footer 实屏确认，后按用户选择迁为 `shell.overlay` 悬浮胶囊并预留待办/未读通知计数。用同一 desktop profile 的克隆（真实 runtime、真实 WebUI）实测 `OPEN`、真实 `http://127.0.0.1:12345/` 弹窗、说明页与 HTTP 边界。
**未执行：** 真实邮箱 onboard/login、真实 SETUP 的安装与启动、三平台原生服务、发布套件仓改动；未执行真实 payload 安装，沿用本机已安装的 Zy-Mail `1.18.11` runtime。

## 环境与版本

| 项 | 值 |
| --- | --- |
| DSH | `0.2.2-rc.1` |
| 当前 DSH Web GUI | `http://127.0.0.1:49963`（活动窗口，未重启） |
| 当前 profile | `desktop`（已安装 `dsh-mail@1.18.11`，配置 `profile: full`） |
| 实屏 profile | 临时 `DSH_HOME=/tmp/dsh-mail-e2e-v2.6hvZzS/dsh`，`verify`（由默认 web profile 复制） |
| desktop 验证克隆 | 临时 `DSH_HOME` 下复制 `desktop` profile 为 `desktop-verify`，仅移除缺失的 `dsh-media-workstation`；复用真实 `ZYMAIL_HOME` 与运行中的 WebUI |
| 隔离 HOME | `/tmp/dsh-mail-e2e-v2.6hvZzS/home`；`ZYMAIL_HOME` 为同目录 `zymail` |
| Zy-Mail | `1.18.11`（根 `package.json` 实测） |
| dsh-mail | `1.18.11`（与根 manifest 锁步） |
| 分支 | `feat/dsh-mail-email-entry` |
| 工作区 | `~/Documents/Zy-Mail-worktrees/dsh-mail-email-entry` |

## 自动化证据

| 门禁 | 结果 |
| --- | --- |
| `node --test packages/dsh-mail/test/*.test.mjs` | 140/140 通过（悬浮入口与通知扩展后） |
| `node --test test/dsh-mail-plugin.test.js` | 144/144 通过（含悬浮入口、通知扩展与既有 401/403 断言） |
| `MISE_TRUSTED_CONFIG_PATHS=~/.config/mise/config.toml npm run test:node` | 323/323 文件通过；证据 `/var/folders/f7/cfvjdwts7w92czcyy1vwf56r0000gn/T/zymail-node-tests-SbatcI` |
| `MISE_TRUSTED_CONFIG_PATHS=~/.config/mise/config.toml npm run ci` | 15/15 通过；证据 `/var/folders/f7/cfvjdwts7w92czcyy1vwf56r0000gn/T/zymail-local-ci-gX1urQ` |
| `MISE_TRUSTED_CONFIG_PATHS=~/.config/mise/config.toml npm run test:all` | 2/2 套件通过（Node + WebUI）；证据 `/var/folders/f7/cfvjdwts7w92czcyy1vwf56r0000gn/T/zymail-all-tests-SLnPRV` |
| `node --test test/install-payload.test.js` | 15/15 通过（含真实 npm JSON 形状、完整 runtime 复用和强制修复回归） |
| `node --test test/install-runtime.test.js` | 15/15 通过（含半安装 runtime 强制修复回归） |
| `node --test test/command-catalog.test.js` | 通过（含 install 元数据） |
| `node --test test/install-service.test.js test/webui-service.test.js` | 22/22 通过 |
| `node --test test/docs-structure.test.js test/docs-build.test.js` | 12/12 通过 |
| `cd packages/dsh-mail && npm pack --dry-run --ignore-scripts` | 20 files；含 `client.js`、`assets/install-guide.html`、`src/email-routes.mjs`、`src/guide-route.mjs`、`src/setup.mjs`、`locale`、`icon.svg` |
| `node --check packages/dsh-mail/client.js` | 通过 |

> 本机 Node/npm 由 mise 管理；隔离 HOME 会隐藏用户 mise 配置。测试运行器保留显式 `MISE_TRUSTED_CONFIG_PATHS`，否则 `npm run webui:build` 无法启动。该环境变量只影响本机门禁命令，不进入产品代码。

## 代码级验收

| 合同 | 证据 |
| --- | --- |
| 入口只在左下角 footer，不注册 `panellist`/`main`/`settings.launcher` | `client-shape`：恰好两个 `ctx.slots.inject`，注册 `sidebar.footer.action` 与 `shell.overlay` |
| 入口点击不直接安装 | `client-shape` 与源码审查；`SETUP` 只打开面板，POST 仅由面板主按钮发起 |
| 面板可访问性 | `role="dialog"`、`aria-modal`、`aria-labelledby`、`aria-busy`、Escape、遮罩关闭、焦点回归、Tab 循环；`aria-label` 含状态文案，不只靠颜色 |
| 说明页链接 | `guide_url` 非空时渲染并只 `window.open` 一次；为空时不渲染；弹窗被拦截保留可点击地址 |
| 面板请求 | 只使用 `/api/dsh-mail/email` 与 `/api/dsh-mail/email/setup`；POST 带 `x-dsh-mail-request` 与 `confirm:true` |
| URL 边界 | 客户端与 Host 都只接受 `http://127.0.0.1:<port>/` 或 `[::1]`；拒绝 userinfo、query、fragment、非根路径、非 loopback |
| API 认证顺序 | Connection → method/path → mutation header → JSON body → setup；无 connection `503`；跨源/无 header `403` |
| 无配置/登录不 payload | `setup.test`：`ONBOARD`/`LOGIN` 时不执行 install/start；`unknown` fail closed |
| payload 与启动顺序 | `setup.test`：仅 preflight 通过后 `install --payload-only`，再 `webui start --no-open`；成功/失败/非法 URL/busy 分支覆盖 |
| 单飞 | 并发 `ensureWebui` 共享同一个 Promise；接口只执行一次 |
| 健康身份 | `waitForWebuiHealth` 要求 `body.service === "zy-mail-webui"`；服务调用已传入 |
| 静态页 | 200 `text/html`；CSP、`nosniff`、`no-store`、`frame-ancestors 'none'`；无 `<script>`、表单、外部资源、邮箱、绝对路径；非 GET/HEAD 405 |
| 包清单 | `dsh-mail` 与根 manifest 同版本；`dependencies.zymail` 精确；`dsh.client.platform=web`、`immediately=true`；patch 两行均字面量 `disabled:true` |

## 复审修复（2026-11-08）

在本轮原有实现上按“正确性、安全性、可恢复性、可访问性”复审后，确认并修复以下问题；每项都有对应回归测试。

| 发现 | 影响 | 修复 |
| --- | --- | --- |
| `Connection.requestRejection()` 的正式契约返回 `401`/`403` 数字，旧代码只识别 `{status,code}` 对象 | 401 被降级成 403，认证结果失真 | 同时接受数字与旧对象形状；数字保留原状态，测试覆盖 401/403 |
| Client 收到 `setup` 的 ready 响应后直接 `window.open(result.url)` | 绕过 Client 的 loopback 白名单；异常/伪造响应用于打开任意地址 | ready 分支要求 2xx 且 URL 通过 `isLoopbackUrl`；否则保留面板并显示错误 |
| `setup` 失败后先设 `lastError` 再刷新状态 | 刷新成功把错误清空，用户看不到失败原因 | 先刷新状态，再写回失败码；后台轮询不再清除错误，只有显式刷新清除；新增“错误保持”测试 |
| `ONBOARD`/`LOGIN` 通知直接显示 Host 英文 `message` | 中文界面出现英文文案 | 只保留稳定 code，Client 映射为本地化 `nextOnboard`/`nextLogin` |
| 安装进行中按 Escape 仍可关闭面板，顶部关闭按钮也未禁用 | 与“忙碌时不可关闭”的其它路径不一致，异步完成后可能在没有面板时弹窗 | 统一 `closePanel()` 守卫 `busy`，顶部按钮同步 `disabled`；新增测试 |
| `guide_url` 未在 Client 侧校验 | 异常 Host 可把说明页链接指向任意地址 | 只接受 `http://127.0.0.1` 或 `http://[::1]` 的固定说明路径；新增测试 |
| `ensureWebui` 在 WebUI 状态 `unknown` 时仍会继续 payload | 直接 POST 可在状态未知时产生安装副作用 | `unknown` 在 payload 前 fail closed 为 `EMAIL_STATE_UNKNOWN`；新增测试 |
| `isActiveRuntimeUsable` 只检查 CLI `--version` | 缺 WebUI 资源或 `skill-mcp` 的半安装会被当作可复用，之后启动失败且无法自愈 | 复用前检查 `webui/dist/index.html`、两个 `bin/` 入口与 `skill-mcp/SKILL.md`；新增回归 |
| 真实 payload 安装 | 复审改动可能影响首次安装/复用 | 临时 HOME 重新执行真实 `npm pack` + `npm install`：首次 `PAYLOAD_READY`/`reused=false`，二次 `reused=true`，wrapper 输出 `zy-mail v1.18.11` |

`window.open(..., "noopener,noreferrer")` 的成功返回值仍为 `null`，与弹窗拦截不可区分；本轮保留“先打开、立即置空 opener”的已验收取舍，并在安全边界中记录该残余风险。

## 终验：真实 Host 状态与端到端矩阵（2026-11-08）

终验在 `/tmp/dsh-mail-e2e-v2.6hvZzS` 的独立 `verify` profile 中完成，使用独立 `HOME`/`ZYMAIL_HOME`/npm cache，未写入当前 `desktop` profile。Host 监听随机 loopback 端口；下表不记录临时 token 或 cookie。

### 真实 Host 状态

| 场景 | `GET /api/dsh-mail/email` 实测 | 入口与行为 |
| --- | --- | --- |
| 空隔离 HOME（runtime 缺失） | `runtime=invalid/RUNTIME_UNRESPONSIVE`；configuration/session/WebUI 均 `unknown`；`next_action=RETRY` | 入口 `aria-label` 为“当前状态需要重新检查；不会自动执行安装”；面板显示四行未知状态与“重新检查”；点击触发 `?fresh=1` GET，未发 POST |
| 配置了 `zyMailRoot`，但无配置/登录 | runtime `ready/1.18.11`；configuration `required`；session `login_required`；`next_action=ONBOARD` | 入口提示先完成配置；面板显示绝对命令与“复制配置命令”；复制成功；未发 POST；直接 POST setup 返回 `409 EMAIL_ONBOARD_REQUIRED`，临时 `ZYMAIL_HOME` 前后均为 0 项 |
| 写入合成 `config.toml`（`e2e@example.invalid`） | runtime `ready/1.18.11`；configuration `ready`；session `login_required`；`next_action=LOGIN` | 入口提示终端登录；面板显示 `login` 绝对命令；未发 POST；直接 POST setup 返回 `409 EMAIL_LOGIN_REQUIRED` |
| 已启用插件、普通 GET | `200`，Content-Type `application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff` | 状态与 guide URL 均由 Host 生成；guide URL 只指向当前 Host 的固定路径 |

### HTTP 边界实测

| 请求 | 结果 |
| --- | --- |
| 无 cookie / 错误 cookie 的 GET | `401 MAIL_REQUEST_REJECTED` |
| 正确 cookie 的 GET | `200` |
| 正确 cookie，但 `Origin: http://127.0.0.1:1` 或 `Origin: null` | `403 MAIL_REQUEST_REJECTED` |
| 正确 cookie、JSON、`x-dsh-mail-request: 1`、`Sec-Fetch-Site: cross-site` | `403 MAIL_REQUEST_REJECTED` |
| 正确 cookie、JSON，但缺 `x-dsh-mail-request` | `403 MAIL_REQUEST_REJECTED` |
| 正确 cookie，但 `Content-Type: text/plain` | `403 MAIL_REQUEST_REJECTED`；不进入 body 解析，属于 fail-closed 的 mutation 头检查，不是 `415` |
| `{}` / `{"confirm":false}` | `400 EMAIL_CONFIRM_REQUIRED` |
| 畸形 JSON、数组、`null`、布尔或字符串 body | `400 MAIL_BODY_INVALID` |
| 尾斜杠或 `%2e%2e` API 路径 | `404 MAIL_NOT_FOUND` |
| `HEAD`/`OPTIONS`/`PUT`/`DELETE` | `405 MAIL_METHOD_NOT_ALLOWED` |
| 超过 8 KiB 的 `Content-Length` body | `413 MAIL_BODY_TOO_LARGE`，响应头 `connection: close` |
| 超过 8 KiB 的 chunked body | 同为 `413 MAIL_BODY_TOO_LARGE` |
| 说明页 GET / HEAD | `200` / `200`；严格 CSP、`nosniff`、`no-store`、`frame-ancestors 'none'`；无脚本、表单、外链、邮箱或绝对路径 |
| 说明页 POST 或尾斜杠路径 | `405` 或 `404` |
| 说明页 GET（不带 cookie） | `200`；页面是公开的静态安装说明，不含状态或凭据 |

超限 body 的首轮实测是 `curl` 退出码 `000` / `Empty reply from server`：`readJsonBody()` 在写响应前调用了 `req.destroy()`，连接先被关闭。修复为先写结构化 413、在 `finish` 后再销毁请求，并补了 `connection: close`；上表两种 body 传输方式均重新实测通过。

### 浏览器实屏（当前 bundle）

- 入口位于左下角 footer；宽栏显示“邮件”，侧栏收起后为 36×36 图标，`aria-label` 仍包含状态短句，点击可打开面板。
- 面板 `role=dialog`、`aria-modal=true`、`aria-labelledby=dsh-mail-title`；打开后焦点落在主操作；Tab 在面板内循环，Escape 关闭并把焦点返回入口。
- 说明页链接在面板内打开新标签，面板保持打开；实际 Host URL 为当前临时 Host 的 `/dsh-mail/install-guide`。
- 当前 bundle 的网络 mock 复验：`OPEN` 状态点击只打开 `http://127.0.0.1:57424/`，面板保持关闭；`SETUP` 状态主按钮发出 POST 后保持忙碌，按 Escape 面板仍存在，响应 ready 后只打开一次 loopback URL 并关闭面板。
- 网络 mock 的 `SETUP` 只用于验证 Client 行为；没有把它当成真实安装/启动证据。

### 真实 payload 安装、复用与半安装修复

在 `/tmp/dsh-mail-e2e-v2.6hvZzS/payload-home` 使用真实 `npm pack` + `npm install`，不写当前 runtime、不修改 shell profile。

| 步骤 | 实测 |
| --- | --- |
| 首次 `installPayload` | `PAYLOAD_READY`、`reused=false`、`version=1.18.11`；`path.status=skipped` |
| 包装器 | `zy-mail --version` 输出 `zy-mail v1.18.11`，退出码 0 |
| 二次调用 | `PAYLOAD_READY`、`reused=true` |
| 删除 `webui/dist/index.html` 后调用（修复前） | 仍返回 `reused=true`，文件未恢复；`isActiveRuntimeUsable()` 已识别不完整，但 `installRuntime()` 的 same-version identity 快捷路径绕过了重新安装 |
| 修复后同一场景 | `reused=false`；`webui/dist/index.html`、两个 CLI 入口与 `skill-mcp/SKILL.md` 全部恢复；包装器仍为 `1.18.11` |

根因与修复：`installPayload()` 现在把活动 runtime 是否可用作为是否强制重装的条件；`installRuntime()` 新增 `requiredFiles` 检查，仅在明确要求且现有目录缺少必需文件时允许同版本强制替换；完整目录的 same-version package 冲突仍然拒绝。新增 `install-runtime` 与 `install-payload` 回归。

### 本轮发现与处理

| 发现 | 处理 |
| --- | --- |
| 超限 body 先 `destroy` 再写响应，客户端得到空回包 | 先写 413，`finish` 后销毁；真实 Content-Length/chunked 均验证 |
| 半安装 runtime 被 `installRuntime` 的 identity 快捷路径复用 | `requiredFiles` + `force` 修复；真实删除资源后重装并验证四个必需文件 |
| 错误 Content-Type 返回 403 而非 415 | 路由在 body 解析前由 mutation header 拒绝，属于预期 fail-closed；未放宽为 415 |
| 说明页查询串可被 Host 接受 | Host 静态资源路由接受查询；Client 仍只接受 canonical 无 query URL，故不会生成带 query 的链接 |

## 当前 desktop profile 安装与实屏（2026-11-08 补记）

本轮在用户明确授权下修改当前 `desktop` profile。验证阶段先链接 worktree 包，确认入口后将该分支合并到 `main`，再把 profile 依赖切到主工作区包 `link:~/Documents/Zy-Mail/packages/dsh-mail`。

两次安装均使用 `dsh plugin --profile desktop add <link> --ignore-scripts`。pnpm 阶段实际完成 `dsh-mail@1.18.11` 的链接更新；命令最终退出非零，原因是同一 profile 的 `dsh-media-workstation` 链接目标缺少根 `package.json`，plugin-manager 在 pnpm 完成后的 reconcile 阶段报 `cannot resolve profile bundle`。该错误与本 bundle 无关，未修改该外部目录。

`desktop` profile 的最终状态：

| 项目 | 实测结果 |
| --- | --- |
| profile 依赖 | `dsh-mail: link:~/Documents/Zy-Mail/packages/dsh-mail`（主工作区，合并后） |
| 已安装版本 | `node_modules/dsh-mail/package.json` 为 `1.18.11` |
| `cordis.patch.yml` | `dsh-mail` 保持 `disabled: false`；配置为 `profile: full`、`zyMailRoot: ~/.local/share/zy-mail/current/node_modules/zymail`、`nodePath: /opt/homebrew/bin/node` |
| runtime 根校验 | 该目录 `package.json` 的 `name` 为 `zymail`、版本 `1.18.11`，两个 `bin/` 入口和 `skill-mcp/SKILL.md` 均存在 |
| 活动 GUI 入口 | macOS 实屏左下角出现「邮件」入口和绿色状态点；Client Slot 查询 `sidebar.footer.action` 的 occupant 为 `dsh-mail`（active） |
| `mcp-zymail` | 修正 `zyMailRoot` 后由 `failed` 恢复为 active；此前诊断是误把安装目录当作产品根导致的 `package name mismatch` |
| 合并后复验 | `main` fast-forward 到 `376c827a`；desktop 依赖已切到主工作区；活动窗口入口仍 active，`mcp-zymail` 仍 active。后续 RETRY 直达完善提交为 `847b21b3` |
| 未重启限制 | 未重启当前 DSH 进程；活动窗口的 Client 入口已生效，完整冷启动和当前窗口内点击未用同一进程自动化复验 |

`desktop` profile 克隆验证（不改动当前窗口）使用同一 `dsh-mail@1.18.11`、同一 `cordis.patch.yml` 配置和真实本机 Zy-Mail runtime；仅因 `dsh-media-workstation` 目标损坏，从克隆中移除了该 bundle，因此不是当前 profile 的冷启动证明。

| 项目 | 实测结果 |
| --- | --- |
| `GET /api/dsh-mail/email` | `200`；runtime/configuration/session 均 `ready`，WebUI `running`，`next_action=OPEN`，`guide_url` 指向克隆 Host |
| 入口实屏 | `aria-label` 为“邮件：邮件服务已就绪，可以在浏览器打开。”；左侧状态点为绿色 |
| 已就绪点击 | Playwright 捕获真实 popup `http://127.0.0.1:12345/`；不打开中心面板 |
| 静态说明页 | `200 text/html; charset=utf-8`；POST 为 `405` |
| 认证边界 | 无认证 `GET /api/dsh-mail/email` 返回 `401` |
| 超限 body | `413 {"error":{"code":"MAIL_BODY_TOO_LARGE","message":"request body is too large"}}` |
| 真实邮箱操作 | 未登录、未安装、未启动、未发送；仅读取现有 runtime/配置/session 与已运行的 WebUI 状态 |

## 补记：runtime 不可用时的产品/安装页直达

`RETRY` 表示 runtime 无法执行，面板中没有可执行的安装动作。此前入口仍先打开面板，用户还要再找说明页链接；现在入口直接打开 Host 的 `guide_url`。没有可用 guide（headless/无 `webServer`、非 loopback 或非法 URL）时回退面板；弹窗被拦截时也回退面板并保留可点击地址。

| 项目 | 实测结果 |
| --- | --- |
| 单元测试 | `dsh-mail` 137/137 通过（新增 RETRY 直达、无 guide 回退、弹窗拦截三条） |
| 临时 Host 状态 | `runtime.state=invalid`、`configuration.state=unknown`、`session.state=unknown`、`webui.state=unknown`、`next_action=RETRY` |
| 入口实屏 | `aria-label` 为“邮件：当前状态需要重新检查；不会自动执行安装。” |
| 点击 | Playwright 捕获 popup `http://127.0.0.1:61587/dsh-mail/install-guide`；面板未打开 |
| 说明页 | 标题“Zy-Mail · 产品与安装说明” |
| 副作用 | 只读状态与静态页；没有登录、安装、启动、发送或读取邮箱正文 |

## 补记：悬浮入口与通知扩展（2026-11-08）

邮件入口从 `sidebar.footer.action` 迁到 `shell.overlay`，以固定在本机视口右下角的悬浮胶囊呈现，和当前 `opencode-go` 的浮窗使用同一官方席位。面板仍由同一个 `shell.overlay` inject 注册；新增/保留的 id 为 `dsh-mail`（order 20）与 `dsh-mail-setup`（order 80）。不再注册 `sidebar.footer.action`。

胶囊显示邮件图标、文字、健康状态点和可选的通知徽标；位置使用 `right: 24px`、`bottom: calc(24px + env(safe-area-inset-bottom, 0px))`，不遮挡当前位于左侧的 `opencode-go` 浮窗。点击语义不变：`OPEN` 打开已校验 WebUI，`RETRY` 打开内置产品/安装说明，其余状态打开面板。

通知扩展点已经落到 Client：Host 状态可带可选的 `notifications: { mail: <正整数>, action: <正整数> }`，胶囊显示未读邮件/待办图标与计数，面板显示同一组计数。未知键、零、负数、小数忽略；缺省或 `null` 表示尚未观测，不伪造 0。当前 Host 实际不返回该字段，因此本轮只用网络注入验证了显示与语义，没有伪造真实邮箱或待办数字。

| 项目 | 实测结果 |
| --- | --- |
| 单元测试 | `dsh-mail` 140/140 通过；新增悬浮槽位、通知显示/非法值、面板通知区断言 |
| 根插件门禁 | `node --test test/dsh-mail-plugin.test.js` 144/144 通过 |
| 临时 Host 实屏 | `shell.overlay` 中只有 `dsh-mail` 悬浮胶囊与 `dsh-mail-setup` 面板；`sidebar.footer.action` 不再是本插件入口 |
| 位置 | Playwright 实测 `position: fixed`、`right: 24px`、`bottom: 24px`、38px 高；1440×900 下不与左侧 `opencode-go` 浮窗重叠 |
| 点击 | 胶囊点击打开 `http://127.0.0.1:12345/`，面板保持关闭；RETRY 行为沿用上一节 |
| 通知注入 | 网络注入 `{mail:3, action:2}` 后，悬浮胶囊显示两个徽标，面板显示“通知 / 未读邮件 3 / 待办 2”；aria-label 同步包含两项 |
| 副作用 | 只读状态；没有登录、安装、启动、发送或读取邮箱正文 |

当前活动的 `desktop` 页面仍由旧的 Client 实例渲染（Slot 查询仍是 `sidebar.footer.action=dsh-mail`），因此还需要刷新一次页面才能看到新悬浮胶囊；没有重启 Host，Host/路由/配置均未变化。

## 临时 profile 实屏验收

安装方式：`dsh plugin --profile e2e add <packages/dsh-mail> --ignore-scripts`，再用 profile patch 将 `dsh-mail` 的 `disabled` 改为 `false`。该临时验证阶段没有写入当前 `desktop` profile；后续 desktop 实装见上一节。

| 项目 | 实测结果 |
| --- | --- |
| 安装后未启用 | 左下角没有 Mail 入口；`aria-label` 查询为 0 |
| 启用后入口 | 出现 `Mail`，`aria-label` 含状态短句；初次加载 API 404 时状态为 `MAIL_STATE_FAILED`，不误报 ready |
| `GET /api/dsh-mail/email` | `200`；runtime/configuration/session 均 ready，WebUI running，`next_action=OPEN`，`guide_url` 指向临时 Host |
| 已就绪点击入口 | Playwright 捕获 popup `http://127.0.0.1:12345/`；面板不打开 |
| 静态说明页 | `200 text/html`；CSP、`nosniff`、`no-store` 生效；无 `<script>`；标题“Zy-Mail · 产品与安装说明” |
| 说明页链接 | 面板中的链接指向 `http://127.0.0.1:<port>/dsh-mail/install-guide`，点击后新标签打开；面板保持打开 |
| SETUP 面板（网络 mock） | `role=dialog`；显示 Runtime/Configuration/Sign-in/WebUI 四行；主按钮 “Prepare and start”；无直接 POST |
| 面板确认 | POST `/api/dsh-mail/email/setup`，带 `x-dsh-mail-request: 1`；mock 返回 ready 后打开 `http://127.0.0.1:12345/` 并关闭面板 |
| 键盘 | 打开面板后焦点在 “Prepare and start”；Escape 关闭并把焦点还给 Mail 入口 |
| 窄栏 | 侧栏收起后仅邮件图标与状态点；`aria-label` 可读，宽栏显示 “Mail” |
| 实屏发现并修复 | `webServer` 在 apply 时尚未声明导致路由永久缺失；`window.open(..., "noopener")` 在打开成功时返回 null，误判为拦截。两者已在 `3e9ea70b` 修复并复验 |
| 复审后入口（当前 worktree bundle） | 左下角入口 `aria-label` 为“邮件：邮件服务已就绪，可以在浏览器打开。”；点击只打开 `http://127.0.0.1:12345/`，面板保持关闭 |
| 复审后说明页 | 面板链接指向当前 Host 的 `/dsh-mail/install-guide`；点击后新标签打开，面板保持打开 |
| 复审后忙碌关闭 | 网络 mock 让 POST 保持 pending 时按 Escape，面板仍存在（`busy` 守卫）；释放响应后面板关闭并只打开一次 loopback URL |
| 复审后非法 setup URL | mock 返回 `https://example.com/` 时无 popup、面板保持、显示 `EMAIL_INVALID_URL`；后台轮询后错误仍在，显式刷新才清除 |

## 临时 HOME 的真实 payload 安装

在 `/tmp/dsh-mail-payload-review.k3i5dX`（复审复验）及早期 `/tmp/dsh-mail-payload-e2e` 直接调用 `installPayload`（`payloadOnly:true`、`integratePath:false`），使用真实 `npm pack` 与 `npm install`，不写当前 runtime 或 shell profile。

| 项目 | 实测结果 |
| --- | --- |
| 首次安装 | `ok=true`、`code=PAYLOAD_READY`、`version=1.18.11`、`reused=false`；`runtime.version_dir` 指向临时 versions 目录 |
| 包装器 | `/tmp/dsh-mail-payload-e2e/.local/bin/zy-mail --version` 输出 `zy-mail v1.18.11` |
| 二次安装 | `ok=true`、`reused=true`；未重复写入版本目录 |
| 复审后首次安装 | 临时 HOME `/tmp/dsh-mail-payload-review.k3i5dX`：`PAYLOAD_READY`、`reused=false`；`runtime.version_dir` 指向临时 versions |
| 复审后二次安装 | 同目录再次调用：`reused=true`；wrapper `zy-mail v1.18.11`，退出码 0 |
| PATH | `path.status=skipped`、`changed=false`；未修改 shell profile |
| 实装发现并修复 | `npm pack --json` 实际返回按包名键控的对象，原解析只接受数组，导致 `PAYLOAD_PACK_FAILED`。`59b0d28` 同时接受两种形状并加真实形状回归 |

## 未执行项及原因

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 当前 `desktop` profile 安装 | 已执行 | 已安装 `dsh-mail@1.18.11` 并更新配置；`dsh plugin` 最终 reconcile 因无关的 `dsh-media-workstation` 缺少 `package.json` 报错，pnpm 安装本身已完成 |
| 真实 `zy-mail onboard`/`login` | 未执行 | 需要真实身份/邮箱与终端交互，不在本轮自动化范围 |
| 当前 `desktop` profile 的 payload 安装 | 未执行 | 沿用本机已安装的 runtime `1.18.11`；未运行真实 `npm pack`/安装或替换当前 runtime |
| 当前 `desktop` profile 冷启动 | 未执行 | 活动窗口 Client 入口和绿灯已实屏；Host 完整冷启动需重启 DSH，`dsh-media-workstation` 缺失仍会阻断 profile reconcile |
| 真实 SETUP 的安装与启动 | 未执行 | ONBOARD/LOGIN 已在真实 Host 上验证不产生副作用；真实 SETUP 需要可用的认证会话，本轮未伪造 |
| 三平台原生服务 | 未执行 | 本轮只在 macOS 工作区做代码与单测；Linux/Windows 仅沿用既有安装器测试 |
| 套件仓 `suite.json`/`install.md` | 未执行 | 套件仓不在本工作区，未臆造文件；发布顺序已在 README 与计划中记录 |
| 运行中旧版 WebUI 自动切换 | 未执行 | 计划明确为 v1 残余风险；需先 stop/setup |

## 结论

代码级合同已由 140 个 `dsh-mail` 测试、144 个根插件门禁、323/323 Node 文件、15/15 CI 和 2/2 合并套件覆盖；本轮文档测试 23/23。终验在真实 Host 上分别验证了 runtime invalid、ONBOARD、LOGIN 三种状态及其无副作用边界；未认证 401、跨源/跨站 403、畸形/未确认 400、错误方法 405、未知路径 404、超限 413 与静态说明页均有实测。超限 body 的空回包和半安装 runtime 被错误复用两个真实问题已修复并回归；真实 payload 首次安装、复用、删除 `webui/dist/index.html` 后修复均通过。`desktop` profile 已实际安装 `dsh-mail@1.18.11`；入口已按本轮选择改为悬浮胶囊，临时 Host 已实屏，当前活动页需刷新一次 Client 才能替换旧 footer 入口。用同一 desktop 配置的克隆对真实本机 Zy-Mail 验证了 `OPEN`、真实 WebUI 弹窗、说明页、401 与 413。未验证当前窗口内点击、冷启动、真实邮箱登录、真实 SETUP 安装/启动和三平台服务；不能据此声称“已发布”，也不把克隆结果表述为当前窗口的完整冷启动证明。
