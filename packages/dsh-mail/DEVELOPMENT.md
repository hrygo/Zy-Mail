# dsh-mail

Host + Client 集成层：把本机 Zy-Mail 的邮件入口、设置面板、状态与受控工具接入 DeepSeek Harness。

它不是第二个邮件客户端、第二个认证系统或第二个服务管理器。它不接收凭据、不代理邮件正文、不内嵌 Zy-Mail WebUI，也不依赖 IAM 登录。密码、浏览器认证、Session、同步、保活、数据库、草稿批准与投递始终由 Zy-Mail 独立拥有。

## 它做什么

| 职责 | 实现 |
| --- | --- |
| 定位产品及运行时 | Cordis 服务 `zymail`，方法 `resolveProduct()` |
| 悬浮邮件入口 | Client `conversation.input.left`，id `dsh-mail`，order 25；位于输入框内部工具栏（权限控制右侧，进入或新建会话后渲染） |
| 设置面板 | Client `shell.overlay`，id `dsh-mail-setup` |
| 状态与准备动作 | Host `GET /api/dsh-mail/email`、`POST /api/dsh-mail/email/setup` |
| 产品与安装说明 | 包内 `assets/install-guide.html`，Host 只读提供 `GET /dsh-mail/install-guide` |
| 给 Agent 的真实状态 | 工具 `zymail_status` |
| Agent 使用说明 | 运行时注册产品自带的 `skill/`；Agent 在自己的命令环境中调用 CLI |

入口以分体胶囊停靠于输入框内部工具栏（权限控制右侧）。左侧主热区展开 Agent 邮件气泡面板，右侧外链热区打开 WebUI 或安装说明。安装动作由用户在面板确认「准备并启动」。首装时由面板先引导填写公开身份并登录。

## 安装与启用

本目录随 Zy-Mail 发行包一起安装，固定在：

```
<Zy-Mail 安装目录>/node_modules/zymail/packages/dsh-mail
```

macOS/Linux 的普通安装即 `~/.local/share/zy-mail/current/node_modules/zymail/packages/dsh-mail`。

运行 Zy-Mail 安装器（`./install.sh`、`.\setup.ps1`）或 `node scripts/install-skill.js` 时，若检测到 `$DSH_HOME`（默认 `~/.dsh`）下存在已初始化的 profile（如 `desktop`、`web`、`headless`、`tui`），安装器会自动完成链接挂载、更新 `package.json` 的 `dependencies` 与 `dsh.profile.bundles`，并在 `<profile>/cordis.patch.yml` 中写入 `zyMailRoot`、`nodePath` 且设为 `disabled: false`，重启 DSH 即可生效。

包内 `cordis.patch.yml` 模板默认声明 `disabled: false`（从插件市场安装即默认启用，不需要额外的启用动作）。用户后来在「设置 → 插件」里显式禁用时，该行由宿主写回 `disabled: true`，升级或重装不得覆盖。

**双名解耦定论**：

| 维度 | 固定名称 | 说明 |
| --- | --- | --- |
| npm / 市场包名 | `dsh-coremail` | `package.json` 的 `"name"`；构建与发布门禁强制锁定为 `dsh-coremail` |
| 浏览器模块注册 ID | `dsh-coremail` | `client.js` 顶层 `window.__ModuleLoader__.load({ id })` 必须与 `package.json` 的 `"name"` 一致，以匹配 DSH `ClientModuleRegistry` 生成的 `window.__DSH_BOOT__` 条目 |
| 宿主插件实例 ID 与目录 | `dsh-mail` | `cordis.patch.yml` 的 `- id: dsh-mail`、`src/index.mjs` 的 `export const name = "dsh-mail"`、bundle 目录 `packages/dsh-mail` 与 Track B `dependencies["dsh-mail"]` / `bundles` 键 |
| UI Slot 与 HTTP 路由前缀 | `dsh-mail` | `ENTRY_ID = "dsh-mail"`、`OVERLAY_ID = "dsh-mail-setup"`、`/api/dsh-mail/*`、`/dsh-mail/install-guide` |

不要把宿主实例 ID、目录或路由跟着包名改成 `dsh-coremail`（否则存量 profile 的 `link:` 挂载与 `bundles` 记录会失效），也不要把 `client.js` 的模块注册 ID 改回 `dsh-mail`（否则浏览器端模块加载器会跳过挂载，导致面板与胶囊不显示）。

包内模板的 `name` 另有一条硬约束：必须写成相对本 patch 文件的模块路径 `./src/index.mjs`，不能写裸包名。宿主按 `name` 解析插件模块，市场安装后的目录名是 `dsh-coremail`，裸 `dsh-mail` 会在启动时抛 `ERR_MODULE_NOT_FOUND` 且插件不激活（隔离 `web` profile 在 DSH 0.2.2-rc.3 上实测）。宿主 `parsePatchList` 会把 `./` 开头的 name 锚定为 file URL，因此同一模板在 `dsh-mail`（Track B link 目录）与 `dsh-coremail`（市场轨目录）下都能加载；该锚定能力要求宿主 ≥ 0.2.2-rc.3。I15 静态门禁锁定此约束。存量用户若在 user patch 里手工写过裸 `name`，会按 id 覆盖该行——Track B 目录名可解析故不受影响，市场轨新装不应产生这种覆盖。

升级 Zy-Mail 时，已经运行的 DSH 可能仍持有旧版 Host、Client 和 Skill。邮件面板遇到 `VERSION_MISMATCH` 会显示「运行中插件版本 · 磁盘 Zy-Mail 版本」，并说明「刷新 / 重新检查」只重新探测、不会重载宿主进程里已加载的插件。恢复顺序：先在 DSH「插件」页把 `dsh-mail` 关闭再启用（不需要退出 DSH，已实测可重新加载）；仍不一致时完全退出并重新打开 DSH；最后才按标准升级流程对齐版本。`zy-mail doctor --agent-json` 的 `dsh_plugin.ready` 检查磁盘绑定，`host_activation: "unverified"` 表示 CLI 尚未观察运行中宿主的加载状态；`skill_hash_matches: null` 表示包含无法直接比对运行时副本的宿主。

升级过程中如提示 DSH 配置冲突或恢复待处理，安装器会保留原配置备份及冲突现场；请先检查这些资料，再处理恢复，避免反复安装覆盖后续修改。

若需在 DSH 内通过 `plugin_manager` 手动安装并启用：

```
plugin_manager action=install_bundle target=<dsh-mail 的绝对路径>
plugin_manager action=set_plugin target=include:dsh-mail enabled=true
```

从本仓库链接安装时，产品根由包祖先目录推出。装到别处时，插件优先从 `dsh-mail` 的 `zymail` 依赖解析产品根，并在未显式配置时自动回退探测标准 Zy-Mail 安装目录与 CLI wrapper，校验包名、CLI 入口与 `skill/`；版本不一致按 `VERSION_MISMATCH` 失败，不回退到旧安装。插件可定位产品不等于 Agent 的命令环境已经配置好 `zy-mail`：仍需在该环境中验证命令及其指向的运行时。

插件加载后输入框内部工具栏（权限控制右侧）出现“邮件”胶囊。若启用前 IAM 未安装或未登录，入口仍然存在；邮件入口不依赖 IAM。

## 配置

产品根和插件使用的 Node 可由安装位置、依赖或 PATH 推出；需要显式指定时只配置下列两个键。

| 情况 | 需要的配置 |
| --- | --- |
| 包内安装（`<安装目录>/node_modules/zymail/packages/dsh-mail`） | 无 |
| 从检出目录链接安装（`<Zy-Mail>/packages/dsh-mail`） | 无 |
| 通过 `zymail` 依赖安装 | 无（依赖解析） |
| 市场轨（从插件市场安装，宿主未注入 `nodePath`） | 无（插件自发现宿主 managed runtime，见下文） |
| 拷到别处、解 tarball 安装 | `zyMailRoot`（+ 必要时 `nodePath`） |
| PATH 上没有 `node`（如从图形界面启动 DSH） | `nodePath` |

`zyMailRoot` 必须含 `package.json`（`name: zymail`）与 CLI 入口；`nodePath` 必须是可执行文件，Node 版本须满足产品声明的 `engines.node`（≥22.16）。市场轨（DEC-3）的契约：**显式 `nodePath` 优先；未注入时插件自发现 DSH 宿主自带的 managed runtime**（`src/host-node.mjs`）。候选按 `$DSH_HOME` → `~/.dsh/dsh-runtimes/dsh-primary-runtime` → `$DSH_PRIMARY_RUNTIME` → Electron `process.resourcesPath` → `execPath` 推导，且每一份都必须有宿主写入的 `runtime.json`（`desktopVersion` / `payloadDigest` / `node`）与可执行的独立 `node` 二进制；`DSH_NODE_EXECUTABLE` 在 Desktop 下是 Electron 可执行文件，**不是候选**。命中时 `node_source` 报 `host-runtime`，状态层照常用 `node:sqlite` 探针与 `engines.node` 校验；宿主确无可用 Node 才报 `NODE_UNAVAILABLE` 并提示升级 DSH。不捆绑 Node、不静默回退 PATH 上的系统 Node、不要求用户自行安装；Track B（用户包）与开发态完全不走自发现。`zymail_status` 会报告插件使用的产品和 Node 来源，以及 Agent 命令环境的核验状态。

安装器会优先保存当前 `PATH` 中与安装进程使用的 Node 指向同一可执行文件的绝对别名，减少包管理器更换版本目录造成的失效；没有这样的别名时使用安装进程的路径。磁盘诊断会检查显式 `nodePath` 是否仍可执行，实际 Node 版本与 `node:sqlite` 可用性由宿主运行时探测确认。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `zyMailRoot` | 未配置 | 含 Zy-Mail `package.json` 和 CLI 入口的绝对路径 |
| `nodePath` | 未配置 | 显式指定时优先；未配置且为市场轨时插件自发现宿主 managed runtime（`node_source: host-runtime`）；不能是 DSH 的 Electron 可执行文件 |

这些设置控制插件与 DSH ShellEnv 选用的运行时。其他配置字段产生 `CONFIG_UNSUPPORTED_FIELDS`。邮件写入受 Zy-Mail 操作契约和当前授权约束。发送须先在 Zy-Mail WebUI 批准对应草稿。

## 悬浮入口与设置面板

悬浮入口每 4 秒读取一次状态，页面隐藏时跳过；面板打开时每 2 秒读取一次，安装期间暂停轮询。面板只调用三个 Host 路由：

- `GET /api/dsh-mail/email`，可带 `?fresh=1` 绕过 5 秒 doctor 缓存。
- `POST /api/dsh-mail/email/setup`，必须带 `x-dsh-mail-request: 1` 与 `confirm: true`。
- `POST /api/dsh-mail/email/action`，同样带 mutation header；只接受固定动作 `identity`（仅 `name`/`email`）或 `login`（无参数）。越权字段、未知动作、命令/路径/URL 一律 400。

`next_action.action` 是面板执行的动作，`command` 和 `absolute_command` 在「诊断兜底」折叠区展示。

状态机按以下顺序给出唯一主动作：

1. runtime 不可用时显示 `RETRY`。宿主缺少可用 Node 时显示 `NODE_UNAVAILABLE` / `upgrade_host`。`doctor --setup-status` 独立检查本地身份。WebUI 有明确会话状态时，用该状态判定登录，否则使用本地会话证据。
2. 身份缺失时显示 `ONBOARD` / `identity_form`。面板经 `configure --stdin-json` 写入姓名和邮箱。身份已配置或无法确认时，首配端点拒绝写入。
3. 缺少有效会话时显示 `LOGIN` / `browser_login`。市场包的 `zymail` 依赖缺少组织配置时，面板按有效设备或应用渠道从同源签名平台包准备锁定版本的 profile，再继续 `zy-mail login --browser-only`。组织离线包由同版本 bootstrap 初始化缺失的组织配置。Playwright 管理独立 Chromium。没有可用 Chromium 时，CLI 先准备认证组件，失败在面板显示诊断并保留重试。下载与浏览器内登录分别计时。用户在独立认证浏览器输入密码和 2FA。CLI 按配置的 Coremail 范围提取 Session，经 API 验证后原子发布，面板回读就绪后才推进。面板关闭后认证继续运行。
4. WebUI 已运行且 URL 是合法 loopback → `OPEN`。
5. WebUI 未安装/停止/degraded → `SETUP`，面板主按钮执行 `ensureWebui`。

**凭据边界不变**：密码、验证码、Cookie、SID 只在本机浏览器、系统密钥环与 Zy-Mail 目录中处理；面板与 Host 路由只传姓名、邮箱两项非秘密配置。`--browser-only` 是 CLI 新增旁路，默认 `zy-mail login`（读密钥环、自动填密码、终端确认 2FA）保持原样，Track B 用户不受影响。

`ensureWebui` 重新检查 runtime、配置与登录。通常以 `zy-mail install --payload-only` 投放，确认会话有效后执行 `webui start --no-open`。市场安装走在线更新协调器，核对同源签名候选与插件锁定版本，下载中断后可从同版插件面板继续。

软件中心离线插件根据管理员保护的 `offline-install.json` 和停用在线更新的设备策略，核验同版清单及本机归档，然后调用完整安装器。新版离线插件已加载、磁盘活动版仍较旧时，面板显示「准备并启动」。来源不明的运行时或缺少运行时的旧数据库交给标准安装升级。首次填写身份、安装与浏览器登录互斥。Agent 在 DSH 内通过 ShellEnv 调用 CLI。 [离线投放回执](../../docs/DEVELOPMENT.md#公网与企业发布作业)

`guide_url` 只来自 Host 的 `webServer` origin。没有 `webServer` 的 Electron/headless 宿主没有 API 路由与说明页，但胶囊、`zymail_status` 与 Skill 仍可使用。

### 通知扩展点

入口支持可选的 `notifications` 计数：`GET /api/dsh-mail/email` 返回的 `notifications` 对象可以带 `mail`（未读邮件）和 `action`（待办）两个正整数。入口会显示对应的图标与数字徽标，面板会显示同样的计数；未知键、零、负数和小数忽略，`null`/缺省表示“尚未观测”，不等于 0。

计数来自运行中 WebUI 的只读摘要；无法取得时保持未知。

## 路由与安全

 `/api/dsh-mail/*` 先过 DSH Connection 准入：优先 `connection.admit()`（DSH 0.3），回退 `connection.requestRejection()`（旧宿主）；没有 `connection`、两者皆不可用或返回 Promise 时 fail closed `503`。POST 还要求 mutation header、`application/json` 与同源/无 `Sec-Fetch-Site`；跨源请求 `403`。

`GET /dsh-mail/install-guide` 是唯一公开例外：它只返回包内静态 HTML，不含动态状态、Cookie、SID、token、邮箱、绝对路径或命令输出。响应带严格 CSP、`nosniff`、`no-store`、`frame-ancestors 'none'`；GET/HEAD 以外返回 `405`，不触发 setup。

## 核验 Agent 命令入口

支持 ShellEnv 的 DSH 为当前 Agent Shell 调用注入 `DSH_ZYMAIL_NODE` 和 `DSH_ZYMAIL_CLI`。变量随插件当前选定的运行时解析，启动验证可执行 `"$DSH_ZYMAIL_NODE" "$DSH_ZYMAIL_CLI" --version`，PowerShell 使用 `& $env:DSH_ZYMAIL_NODE $env:DSH_ZYMAIL_CLI --version`。

`agent_cli.dsh_shell=available` 表示 ShellEnv 已提供入口并且插件运行时探针通过。`agent_cli.state` 与 `host_path` 报告宿主 PATH 本身。没有 ShellEnv 的宿主可在 Agent 环境使用 `command -v zy-mail` 或 `where.exe zy-mail` 核验 wrapper 的运行时归属。

## 状态

`zymail_status` 分项报告，不合成单一绿灯：

```json
{
  "schema_version": 2,
  "observed_at": "2026-11-08T00:00:00.000Z",
  "runtime": {
    "state": "ready", "product_version": "1.19.0", "node_sqlite": true,
    "root_source": "dependency", "node_source": "host-runtime",
    "node_version": "24.21.0", "node_supported": true
  },
  "agent_cli": { "state": "unverified", "host_path": "unverified", "guidance": "在 Agent 的命令环境中核验 zy-mail" },
  "remote_session": { "state": "login_required", "evidence": "webui_api_status" },
  "webui": { "state": "running", "url": "http://127.0.0.1:12345/" },
  "skill": { "entry_profile": "cli", "registered": true, "effective": true, "in_sync": true, "served_profile": "cli", "provider": "runtime", "shadowed": false },
  "next_actions": ["VERIFY_AGENT_CLI", "LOGIN_IN_DSH_PANEL", "OPEN_WEBUI"]
}
```

- `runtime`：`--version` 与产品版本一致，且配置的 Node 能加载 `node:sqlite`。文件存在不算运行时可用。
  `root_source` / `node_source` 说明产品根与 Node 的来源：`package` / `dependency` / `installed` / `config` / `path` / `wrapper` / `standard_path`，以及市场轨自发现宿主自带 Node 时的 `host-runtime`；
  `node_version` 与 `node_supported` 是拿产品 `engines.node` 对该 Node 的判定，`false` 时 `next_actions` 给 `SET_ZYMAIL_NODE`。
- `VERSION_MISMATCH` / `SETUP_INVALID` / `NODE_VERSION` 映射为 `runtime.state="invalid"`，`next_action=RETRY`，不执行 payload。
  锁版本失败另带 `product_version`（磁盘产品）与 `expected_version`（已加载插件），面板投影为 `runtime.disk_version` / `runtime.running_version`；其余失败不带这两个字段。
- `agent_cli` 的状态和 `host_path` 仅反映插件宿主环境；不同的 Agent 命令环境需独立核验。
- `skill.registered` 只说明本插件注册成功；`effective` 才是「该 Agent 实际会读到哪一份」。两者必须分开。
- `skill.served_profile` 是被服务文件的 profile 标记，`effective` 由它决定而不是由 `provider` 的名字决定。
- `skill.in_sync=false` 且 `effective=true` 表示生效的是同一 profile 的较旧副本，给出 `UPDATE_SKILL_COPY`；不算冲突，但该 Agent 读到的说明落后于产品。
- 输出不含正文、邮件地址、绝对路径或原始日志。

### Skill 被遮蔽时

`skill.effective=false` 表示当前 Agent 读取的同名 Skill 与产品要求的 CLI profile 不一致。插件报告 `CHECK_SKILL_CONFLICT`，不自行改动用户文件。

`skill.in_sync` 比较获胜定义的入口、实际资源根中的合法文件清单与 SHA-256。缺失或差异为 `false`，资源根无法观察时为 `null`。生效的 CLI Skill 出现差异时，状态返回 `UPDATE_SKILL_COPY`。新增发行资源时同步 `src/skill.mjs` 的清单，`test/skill.test.mjs` 以完整随包目录验证清单。安装器通过旧安装回执和文件哈希判断目录归属，并保留用户目录、外部符号链接和明确禁用的配置。

`skill.effective=null` 只表示当前视图读不到 Skill 目录，不等于未生效，也不会产生冲突提示。

## 终端交接

三件事只由人在终端执行，插件不代办：

| 命令 | 为什么不在宿主内执行 |
| --- | --- |
| `zy-mail login` | 脚本会打开浏览器并可能等待 2FA；没有 stdin 的启动会把可恢复的提示变成长时间挂起 |
| `zy-mail doctor --agent-json` | 逐项深查（16 项），用于区分会话、凭据与服务问题 |
| `zy-mail webui stop` | 停止常驻服务与保活；不卸载服务，也不删除数据库或附件 |

## 安全边界

- 插件内部的 CLI 调用使用固定 argv，不经 shell；Agent 自身的命令执行环境由宿主管理。
- 浏览器地址重新校验：`http`、数值 loopback、显式端口、根路径、无凭据/查询/片段。Windows 没有已验证的原生打开方式，返回说明而不是拼接 `cmd /c start`。
- 面板只显示固定错误码与短句，不显示 stderr、路径、邮箱、Cookie、SID 或 registry 凭据。
- `window.open` 被拦截时保留面板并显示可点击地址；不会把被拦截误报为已打开。
- bundle 行的 `disabled` 是字面量。用运行状态写表达式会在冷启动时自锁：Loader 在建立 fiber 之前求值 `disabled`。
- 模型工具只报告状态。面板的“准备并启动”需要显式确认，浏览器登录由用户发起。停服与深度诊断可在终端执行。

## 开发

```bash
node --test packages/dsh-mail/test/*.test.mjs
node --test test/dsh-mail-plugin.test.js
node --check packages/dsh-mail/client.js
cd packages/dsh-mail && npm pack --dry-run --ignore-scripts
```

产品的 `skill/` 是维护源和发行物；插件运行时读取它，不生成或安装第二份副本。

## 本机离线包（无 registry 安装）

本机离线插件包通过 DSH 插件管理器导入，随包携带启动树和版本锁定的运行时。包含组织配置与收件人策略的制品仅供内部交付。缺少内置组织配置时，真实邮箱登录需要另行安装组织提供的配置。

```bash
make dist-offline          # 前置：已安装依赖并执行 npm run webui:build
# 产物（均被 .gitignore 忽略，不进版本库）：
#   dist/offline/zymail-<v>-offline.tgz          完整预构建 node_modules 树
#   dist/offline/dsh-coremail-<v>-offline.tgz    插件 + 内嵌上面的 runtime
#   dist/offline/offline-manifest.json
#   dist/offline/SHA256SUMS
```

构建从当前源码、已构建 WebUI 和 `package-lock.json` 选定的本机生产依赖生成运行时包，校验解包和 CLI 版本。临时打包清单限定 `bootstrap/`、`offline/` 只进入 `private` 离线插件包，常规 npm 清单锁定 `zymail` 版本。构建验证实际离线插件 tarball 能在空缓存、禁用联网和安装脚本时由 npm 安装并运行启动 CLI。

安装链路（插件面板「准备并启动」自动完成）：

1. `src/offline.mjs` 从 `offline/zymail-<v>-offline.tgz` 读取匹配的包。离线插件缺少载荷时提示重新导入完整制品。常规插件使用宿主的 registry 安装路径。
2. `setup.mjs` 组装 `zy-mail install --payload-only --package <绝对路径>`，直接使用随包载荷。
3. `src/install/payload.js` 的离线分支跳过 `resolveNpm` 与 `npm pack`，向 `installRuntime` 注入纯 Node 展开器；versioned runtime、激活、`current` 链接、wrapper 与回滚事务全部复用既有实现，不产生第二套安装判定。
4. `bin/zy-mail.js` 向安装器传 `resolvePlatformPaths()` 的安装布局，安装器用同一布局激活运行时并生成 wrapper。

手工等价命令（诊断用）：

```bash
zy-mail install --payload-only --package /abs/path/zymail-<v>-offline.tgz
```

`--package` 只接受绝对 `.tgz` 路径，与 `--registry` / `--npm-path` 互斥。回执中的 `offline` 字段给出版本、文件数、展开字节数与整包 SHA-256。离线包包含 Zy-Mail 运行时。首次登录需要访问组织的 Coremail，缓存缺少 Chromium 时还需要访问 Playwright CDN，下载可能持续数分钟。

## 未实现（P2 与按需增强）

- 在 DSH 内嵌入完整邮件 WebUI（当前入口打开外部浏览器中的 Zy-Mail WebUI）。
- 自动保活、自动重装服务、CLI 任务回退。
- 真人浏览器和 Coremail 2FA 回归。面板在同一有界 HTTP 请求中等待登录完成。
- 会话保活的人工映射（当前只读 `/api/status` 白名单枚举）。
- 自动消除 Skill 重名遮蔽（属 Zy-Mail 安装器与宿主 Skill 优先级，插件只报告）。

设计依据与未决项见 [方案](../../docs/plans/2026-11-08-dsh-mail-email-entry.md)。
