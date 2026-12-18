# dsh-mail 独立邮件入口实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: use `superpowers:executing-plans` (or `superpowers:subagent-driven-development`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 按 Task 顺序执行；每个 Task 先写失败测试、确认失败，再实现、跑门禁并提交。步骤中的路径与签名是跨 Task 接口，不要改名或另造第二套。

**Goal:** 让 `dsh-mail` 在 DSH 左下角提供独立的邮件入口：启用但运行态未准备/未配置时打开安装引导面板、包内静态说明页与 terminal 首配；就绪时打开本机 Zy-Mail WebUI。

**Architecture:** DSH Client（footer + overlay）→ Host 路由/`setup` 状态机 → 固定 argv 调 Zy-Mail CLI → payload-only runtime + native WebUI service。邮件不依赖 IAM，DSH 不接触密码、2FA、Cookie 或 SID。

**Tech Stack:** DSH `0.2.2-rc.1` Cordis slots、Node.js ESM、React（Host 提供）、原生 launchd/systemd、npm。

**Spec:** [2026-11-08-dsh-mail-email-entry.md](2026-11-08-dsh-mail-email-entry.md)

## Global Constraints

- 产品边界：邮件独立于 IAM；IAM 不增加邮件菜单、路由、配置或测试。
- `dsh-mail` 默认 installed、disabled；启用是唯一功能开关，不增加 `emailEnabled`。
- v1 UI 只注册 `sidebar.footer.action` + `shell.overlay`；不同时注册 `sidebar.panellist`、`main`、`settings.launcher`。
- Client 只访问 `/api/dsh-mail/email` 与 `/api/dsh-mail/email/setup`；Host 只调用固定 argv，不经 shell。
- 产品/安装说明是包内 `assets/install-guide.html`，由 `webServer` 的 exact `GET /dsh-mail/install-guide` 只读提供；不依赖外部 URL、不含动态数据或秘密；无 `webServer` 时 `guide_url=null`。
- DSH 永不接收密码、2FA、Cookie、SID；首配/登录在 terminal；错误不返回 stderr、路径、邮箱。
- 打开地址只接受 `http://127.0.0.1:<port>/` 或 `http://[::1]:<port>/`；复用 `validateLoopbackUrl`。
- 不新增运行时依赖、不引入构建步骤；Host 与 Client 同一 `dsh-mail` 包。
- 版本锁步：`dsh-mail` 与 `zymail` 精确同版本；测试读 manifest，不硬编码版本号。
- payload-only 默认只写 runtime + wrapper，不修改 shell profile、不注册服务、不登录、不装 Chromium。
- 验证以当前仓库门禁为准；文档改动跑 `node --test test/docs-structure.test.js test/docs-build.test.js`。

## Review Focus

- DSH slot 契约变化或漏注册：入口应出现在左下角且只出现一次；关闭/重载后不重复注册。
- payload 半安装：npm pack/install/activate/wrapper 任一步失败都应回滚，不留下 staging 或半启动服务。
- 路由认证：无 Connection、跨源、无 mutation header、非 JSON、超大 body 都应 fail closed。
- 首次配置/登录：session 缺失、stale、unknown 都不能当作 ready；unknown 在 payload 之前就 fail closed。
- 包安装与版本：`dsh-mail` 依赖解析失败、版本漂移、`private:true` 残留都应被测试或发布门禁挡住。
- 静态说明页公开面：只允许包内 HTML + 严格 CSP，不读取用户数据；无 `webServer` 时链接必须消失。

## 总览

| # | 任务 | 主要产物 |
|---|---|---|
| 1 | payload-only 安装与回滚 | `src/install/payload.js`、`bin/zy-mail.js`、`src/install/runtime.js` |
| 2 | dsh-mail 依赖解析与包版本 | `packages/dsh-mail/src/launch.mjs`、`package.json` |
| 3 | setup 状态与启动编排 | `packages/dsh-mail/src/setup.mjs` |
| 4 | Host 邮件路由 | `packages/dsh-mail/src/email-routes.mjs`、`src/index.mjs` |
| 5 | Client 入口与设置面板 | `packages/dsh-mail/client.js`、locale |
| 6 | 包清单、套件与发布 | `package.json`、`README`、套件 `install.md`/`suite.json` |
| 7 | 端到端验收 | 干净 profile、三平台、证据 |

执行方式：每个 Task 先写失败测试，确认失败，再实现，最后跑该 Task 的门禁并提交。Task 1–4 可在 Zy-Mail 仓库内完成；Task 6 的套件装配在相邻的独立套件仓完成。

## 入口决策（已定）

调研环境：2026-11-08，DSH `0.2.2-rc.1`，读当前 Slot 目录。

| 候选 | 发现性 | 就绪后打开 | 首配承载 | 冲突/成本 | 结论 |
|---|---|---|---|---|---|
| `sidebar.footer.action` + `shell.overlay` | 中 | 一次点击 | 完整面板 | 低，附加 list | **v1** |
| `sidebar.panellist` + `main` | 高 | 两步 | 完整面板 | 中，需同时注册 main | 未来升级 |
| `settings.launcher` | 低 | 进设置 | 设置页 | 高，single 且已占用 | 不用 |
| `settings.section` | 低 | 进设置 | 只适合配置 | 低，无全局入口 | 未来配置页 |
| overlay 浮动按钮 | 低 | 一次点击 | 可承载 | 低，但遮挡界面 | 不用 |
| `conversation.header.leading` | 低 | 依赖会话 | 不适合 | 作用域错误 | 不用 |

选择理由：邮件页在外部 WebUI，DSH 入口是“状态 + 启动器”；首配低频，用 overlay 足够；左下角符合原需求；不替换 shell 的 `settings.launcher`；不同时注册 `panellist`，避免双入口。若未来要做未读/快速写信/产品首页，再升级到 `panellist` + `main`，Host/setup 不变。

---

## Task 1: payload-only 安装

**Files:**
- Create: `src/install/payload.js`
- Modify: `bin/zy-mail.js`
- Modify: `src/install/runtime.js`
- Modify: `src/cli/command-catalog.js`
- Test: `test/install-payload.test.js`
- Test: `test/command-catalog.test.js`（若已覆盖新增命令）

**Command contract:**

```text
zy-mail install --payload-only [--registry <url>] [--npm-path <path>] [--integrate-path] [--agent-json]
```

- `--payload-only` 必须显式给出；没有它只打印帮助并退出 2，不执行完整安装。
- `--registry` 只接受 `http(s)://`，拒绝 URL 中的 username/password。
- `--npm-path` 可选；缺省依次从 `dirname(nodePath)`、可执行的 `PATH` 项解析；只接受绝对路径。
- `--integrate-path` 可选；缺省**不修改** `.zprofile`/`.zshrc`/`.bashrc`/用户 PATH，只写 wrapper。
- `--agent-json` 输出一个 `command-result-v1` envelope；stdout 只放 JSON，日志走 stderr。
- 不注册/启动服务、不跑 onboard/login、不装 Chromium、不迁移数据库、不写 Skill 副本。

**Interfaces:**
- `parseInstallArgs(argv) -> { payloadOnly, registry, npmPath, integratePath, error? }`
- `resolveNpmCommand({ nodePath, platform, deps }) -> { ok: true, command } | { ok: false, code: "NPM_NOT_FOUND" }`
- `packPackage({ npmPath, packageRoot, tempDir, spawnSync }) -> { ok, tarball, version, files }`
- `isActiveRuntimeUsable({ paths, nodePath, version, spawnSync }) -> boolean`
- `installPayload(options) -> { ok, code, message, version, runtime, wrapper, path, reused }`
- `installRuntime({ ..., registry, npmPath })`；`defaultInstallPackage` 接受两者。

- [ ] **Step 1: 失败测试**

```js
import test from "node:test";
import assert from "node:assert/strict";

test("payload-only rejects an unknown flag without writing", () => {});
test("payload-only uses --ignore-scripts and the selected registry", () => {});
test("payload-only resolves npm beside nodePath, not from GUI PATH", () => {});
test("payload-only activates the runtime and writes the wrapper", () => {});
test("payload-only rolls back activation and runtime when the wrapper fails", () => {});
test("payload-only skips npm entirely when the active runtime is reusable", () => {});
test("payload-only rejects a registry with userinfo", () => {});
test("payload-only rejects a missing --payload-only", () => {});
test("payload-only does not modify shell profiles by default", () => {});
test("payload-only integrates PATH only with --integrate-path", () => {});
test("npm resolves beside node first, then from absolute PATH entries", () => {});
test("payload-only fails with NPM_NOT_FOUND when no npm is executable", () => {});
test("payload-only returns one agent JSON envelope and no stdout noise", () => {});
```

断言重点：

- `spawnSync` 的 `npm pack` 参数含 `--ignore-scripts`；`npm install` 参数含 `--registry`（有值时）。
- `npmPath` 解析顺序：显式 `--npm-path` → `dirname(nodePath)` 的 `npm`/`npm.cmd` → PATH 中可执行的 `npm`。只接受绝对路径；找不到报 `NPM_NOT_FOUND`，提示安装 Node.js/npm 或传 `--npm-path`。DSH 桌面版的 bundled `node` 不一定与 npm 同目录，所以 PATH 回退是必要的。
- 所有 npm 子进程的 `env.PATH` 前置 `dirname(nodePath)`，让 npm 的 shebang/子进程能找到同一个 `node`；只影响子进程，不修改用户 PATH。
- 激活失败或 wrapper 失败时调用 `activation.rollback()` 和 `runtime.rollback()`；不留半装。
- active runtime 可复用时不做 pack/install，也不要求 npm。

- [ ] **Step 2: 实现**

`src/cli/command-catalog.js` 增加 `install` 元数据（`script:null`、`group:"install"`、`sideEffectClass:["WRITE_LOCAL"]`、`supportsAgentJson:true`、options `--payload-only`/`--registry`/`--npm-path`/`--integrate-path`）。

`bin/zy-mail.js` 在通用 `getCommand(cmd)` 分支之前显式处理：

```js
if (cmd === "install") {
  const parsed = parseInstallArgs(args);
  if (parsed.error) {
    if (agentJson) writeAgentResult(errorAgentResult({ command: "install", error: parsed.error }), { exitCode: 2 });
    else console.error(parsed.error.message);
    process.exitCode = 2;
  } else if (!parsed.payloadOnly) {
    console.error("install requires --payload-only");
    process.exitCode = 2;
  } else {
    const result = await installPayload({ ...parsed, paths, packageRoot: PKG_ROOT, nodePath: process.execPath });
    if (agentJson) {
      const envelope = result.ok
        ? createAgentResult({ command: "install", status: "ready", code: "PAYLOAD_READY", message: "Zy-Mail runtime payload is ready", data: result, sideEffects: { localRead: true, localWrite: true } })
        : createAgentResult({ command: "install", status: "failed", code: result.code, message: result.message, data: result, sideEffects: { localRead: true, localWrite: true } });
      writeAgentResult(envelope, { exitCode: result.ok ? 0 : 1 });
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  }
}
```

不要走 `getCommand(cmd)` 的脚本分发，也不要让 `--registry` 进入 shell。

`installPayload` 顺序（精确）：

1. 校验 `packageRoot/package.json` 的 `name === "zymail"` 和 semver；读目标 `version`。
2. `await withInstallLock(async () => { ... }, { lockPath: paths.installLockPath, timeoutMs: 30_000, label: "payload install" })`；步骤 3–9 都在锁内；锁冲突映射 `INSTALL_IN_PROGRESS`。
3. `isActiveRuntimeUsable`：`paths.currentLink` 必须解析到 `paths.versionsDir` 内的版本目录（dev-link/源码目录不算），`node_modules/zymail/bin/zy-mail.js` 存在，且 `node <entry> --version` 输出匹配目标版本（不是 `node --version`）；可用则跳过 pack/install，只补 wrapper。
4. 否则 `mkdtemp`；`packPackage` 执行：
   ```text
   <npmPath> pack --ignore-scripts --json --pack-destination <tempDir>
   ```
   解析 `[{ filename, files }]`；tarball 必须是 tempDir 内的普通文件。校验包内容至少含：
   - `webui/dist/index.html`
   - `bin/zy-mail.js`
   - `bin/zy-mail-mcp.js`
   - `skill-mcp/SKILL.md`
5. `installRuntime({ version, packagePath: tarball, paths, nodePath, registry, npmPath })`。内部 `npm install --prefix <stage> --omit=dev --ignore-scripts <tarball>`；registry 有值时加 `--registry`；使用 `safeSpawnSync`，不经 shell。
6. `activateVersion({ paths, versionDir })`；失败调用 `runtime.rollback()` 并返回 `PAYLOAD_ACTIVATION_FAILED`。
7. `writeCliWrapper({ paths, nodePath })`；失败调用 activation.rollback + runtime.rollback，返回 `PAYLOAD_WRAPPER_FAILED`。
8. 只有 `integratePath === true` 才调用 `ensureCliPath`；失败不删除 runtime，但返回 `path.status = "warning"` 和可复制绝对命令。
9. `runtime.commit?.()`（复用返回没有 commit）；清理 temp；返回：
   ```json
   {
     "ok": true,
     "code": "PAYLOAD_READY",
     "message": "Zy-Mail runtime payload is ready",
     "version": "x.y.z",
     "reused": false,
     "runtime": { "version_dir": "...", "entry": "..." },
     "wrapper": "...",
     "path": { "status": "skipped|ready|updated|warning", "changed": false }
   }
   ```
   `path.status` 在未传 `--integrate-path` 时为 `skipped`，不是失败。
10. 任一步前失败都不能留下 staging；`finally` 清理 temp。

`defaultInstallPackage` 新增 `npmPath`/`registry`，`installRuntime` 把它们透传给 `installPackage({ stageDir, packagePath, version, npmPath, registry })`；若 `npmPath` 不存在或不可执行，先报 `NPM_NOT_FOUND`。`registry` 只接受 http(s) 且无 userinfo。

- [ ] **Step 3: 门禁**

```bash
node --test test/install-payload.test.js
```

Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add src/install/payload.js bin/zy-mail.js src/install/runtime.js test/install-payload.test.js
git commit -m "feat(install): add payload-only runtime install"
```

---

## Task 2: dsh-mail 依赖解析与包版本

**Files:**
- Modify: `packages/dsh-mail/src/launch.mjs`
- Modify: `packages/dsh-mail/package.json`
- Test: `packages/dsh-mail/test/launch.test.mjs`

**Interfaces:**
- `resolveLaunch` 的 `rootSource` 支持 `dependency`。
- `resolveDependencyRoot({ packageDirectory, createRequire, deps }) -> { ok, root, info } | { ok:false, code }`。
- `dsh-mail` 依赖 `zymail` 固定版本；安装后从依赖解析产品根。
- 包版本统一到本轮 Zy-Mail 版本（示例 `1.19.0`；实际读 manifest，测试不硬编码）；`private` 改为 `false`。
- `dsh.client` 与 `./client` 导出在本 Task 先声明，Client 文件在 Task 5 实现。

`cordis.patch.yml` 必须把 **`dsh-mail` 行本身**设为字面量 `disabled: true`，与 `mcp-zymail` 一致：套件安装后 Host/Client 都不加载，用户显式启用 `dsh-mail` 才出现入口。不能在 `dsh-mail` 行上用运行状态表达式；Loader 在 fiber 前求值，会自锁。`mcp-zymail` 仍是独立 disabled 行，启用 `dsh-mail` 不等于启用 MCP。

依赖解析顺序固定为：

1. 显式 `zyMailRoot`（`rootSource:"config"`）。
2. 包祖先目录（开发链接安装，`rootSource:"package"`）。
3. `createRequire(packageDirectory/package.json).resolve("zymail/package.json")`，再 `readProductInfo(dirname(...))`（套件安装，`rootSource:"dependency"`）。

第 3 步必须校验依赖包 `name === "zymail"`、`bin/zy-mail.js`、`bin/zy-mail-mcp.js`、`skill-mcp/` 存在；版本不匹配按 `VERSION_MISMATCH` 失败，不回退到祖先目录。

`publicConfigView.root_source` 增加 `"dependency"`；`status.format` 显示“由 dsh-mail 的 zymail 依赖推出”，不把依赖绝对路径写进模型可见输出。

版本锁步在 `resolveLaunch` 内校验，不靠发布说明：

```js
// index.mjs
const OWN_VERSION = JSON.parse(readFileSync(join(PACKAGE_DIRECTORY, "package.json"), "utf8")).version;
const resolve = () => resolveLaunch({ config, packageDirectory: PACKAGE_DIRECTORY, expectedVersion: OWN_VERSION });
```

`resolveLaunch` 的 `expectedVersion` 对 config/package/dependency 三种来源都生效；不一致返回 `failure("VERSION_MISMATCH", ...)`，不静默使用旧 runtime。`state()` 把 `runtime.code in {VERSION_MISMATCH, SETUP_INVALID}` 映射为 `runtime.state="invalid"`，`next_action=RETRY`，不执行 payload。

- [ ] **Step 1: 失败测试**

```js
test("resolveLaunch finds zymail through the package dependency", () => {
  const require = { resolve: (id) => id === "zymail/package.json" ? "/opt/zymail/package.json" : (() => { throw new Error("not found"); })() };
  const result = resolveLaunch({ packageDirectory: "/opt/dsh-mail", createRequire: () => require, ...deps });
  assert.equal(result.ok, true);
  assert.equal(result.rootSource, "dependency");
  assert.equal(result.product.root, "/opt/zymail");
});
```

另测：依赖缺失 → `PRODUCT_NOT_FOUND`；版本不匹配 → `VERSION_MISMATCH`；`engines.node` 不匹配 → `NODE_VERSION`；`cordis.patch.yml` 的 `dsh-mail` 行是字面量 `disabled: true`。

- [ ] **Step 2: 实现**

- `launch.mjs` 增加 `createRequire(import.meta.url)` 或注入的 `resolveDependency`；从 `zymail/package.json` 解析，校验 `bin/zy-mail.js`、`bin/zy-mail-mcp.js`、`skill-mcp/`。
- 解析顺序：显式 `zyMailRoot` → 包祖先目录 → 依赖。
- 包版本 1.19.0；`dependencies.zymail` 固定 `1.19.0`。
- `dsh.client`：

```json
{
  "platform": "web",
  "immediately": true,
  "inject": []
}
```

- `exports` 增加 `"./client": "./client.js"`；`files` 增加 `client.js`。

- [ ] **Step 3: 门禁**

```bash
node --test packages/dsh-mail/test/launch.test.mjs
cd packages/dsh-mail && npm pack --dry-run --ignore-scripts
```

- [ ] **Step 4: 提交**

```bash
git add packages/dsh-mail/src/launch.mjs packages/dsh-mail/package.json packages/dsh-mail/test/launch.test.mjs
git commit -m "feat(dsh-mail): resolve zymail dependency and declare client half"
```

---

## Task 3: setup 状态与启动编排

**Files:**
- Create: `packages/dsh-mail/src/setup.mjs`
- Modify: `packages/dsh-mail/src/status.mjs`（`invalidate()`）
- Modify: `src/install/health.js`（expected service identity）
- Modify: `src/cli/webui-service.js` / `src/install/service.js`（传递 expected service）
- Test: `packages/dsh-mail/test/setup.test.mjs`
- Test: `packages/dsh-mail/test/status.test.mjs`（invalidate）
- Test: `test/install-primitives.test.js`（health identity）

**Interfaces:**
- `createSetupService({ runner, status, resolveLaunch, wrapperPath, platform, home, env, getRegistry, guideUrl = null, now }) -> { state, ensureWebui, clearCache }`
- `state({ signal, fresh = false }) -> SetupState`
- `ensureWebui({ confirmed, signal }) -> EnsureResult`
- URL 校验复用 `src/url.mjs` 的 `validateLoopbackUrl`（不新增第二套解析）
- `status.invalidate()` 清 runtime/webui TTL 缓存；`status.snapshot()` 保持原契约。
- `waitForWebuiHealth({ ..., expectedService = null })`：设置时要求 `body.service === expectedService`；Zy-Mail 调用统一传 `"zy-mail-webui"`。

- [ ] **Step 1: 失败测试**

```js
function snapshot({ runtime = "ready", session = "ready", webui = "stopped", url = null } = {}) {
  return {
    runtime: { state: runtime, product_version: "1.19.0" },
    remote_session: { state: session },
    webui: { state: webui, url },
  };
}

function makeHarness({ snapshots, doctor = null, install = null, start = null, resolveLaunch = null, registry = null }) {
  const calls = [];
  let index = 0;
  const status = {
    async snapshot() { calls.push(["status"]); return snapshots[Math.min(index++, snapshots.length - 1)]; },
    invalidate() { calls.push(["invalidate"]); },
  };
  const runner = {
    async runAgentJson(args, options) {
      calls.push({ args, options });
      if (args[0] === "doctor") return doctor ?? { envelope: { status: "ready", data: { checks: [
        { id: "configuration.file", status: "healthy" },
        { id: "configuration.identity", status: "healthy" },
        { id: "session.file", status: "healthy" },
      ] } } };
      if (args[0] === "install") return install ?? { envelope: { status: "ready", code: "PAYLOAD_READY", data: {} } };
      if (args[0] === "webui") return start ?? { envelope: { status: "ready", data: { state: "running", url: "http://127.0.0.1:12345/" } } };
      throw new Error(`unexpected args: ${args.join(" ")}`);
    },
  };
  const setup = createSetupService({
    runner, status,
    resolveLaunch: resolveLaunch ?? (() => ({ ok: true, executable: "/usr/bin/node", product: { cliPath: "/opt/zy-mail/bin/zy-mail.js", version: "1.19.0" } })),
    getRegistry: async () => registry,
    guideUrl: "http://127.0.0.1:65275/dsh-mail/install-guide",
    wrapperPath: "/home/u/.local/bin/zy-mail",
    platform: "darwin", home: "/home/u", now: () => Date.now(),
  });
  return { setup, status, calls };
}
```

测试：

- 除 runtime 用例外，`state` 测试把 runtime stub 设为 `ready`；doctor fixture 默认 `configuration.file/identity` 与 `session.file` 都 `healthy`，需要缺失时按检查项覆盖。runtime 不可达必须优先返回 `RETRY`。
- `state` 在 session 为 `login_required` 时读 `session.file`，`next_action.code === "LOGIN"`，带短命令与 `absolute_command`。
- `state` 在 `configuration.file`/`identity` 为 `needs_action` 时返回 `configuration_required`，`next_action.code === "ONBOARD"`。
- `ensureWebui` 在配置/登录缺失时**不执行 payload**，返回 `EMAIL_ONBOARD_REQUIRED` 或 `EMAIL_LOGIN_REQUIRED`。
- 配置/登录通过后才 `install --payload-only`；成功后 `webui start --no-open`。
- `preflight.session === "unknown"` 与 `configuration.state === "unknown"` 分别 fail closed 到登录/配置引导，不执行 payload。
- `webui start` 只接受 `envelope.status === "ready"` 且 `data.state === "running"`。
- payload 失败回滚；不启动服务。
- registry 传给 `install`；active runtime 复用时仍可。
- `absolute_command` 优先 `resolveLaunch().executable + product.cliPath`，不依赖 wrapper。
- 两个并发 `ensureWebui` 只执行一次 payload/start，返回同一结果（单飞）。
- `validateLoopbackUrl` 拒绝 `https:`、`file:`、`javascript:`、`data:`、`0.0.0.0`、`localhost`、局域网 host、带 username/password/query/hash/非根 path 的 URL。
- 非法 URL 不打开；`state.webui.url` 只暴露通过校验的 loopback http URL。
- `waitForWebuiHealth` 在 `{status:"ok",service:"other"}` 时超时；在 `service:"zy-mail-webui"` 时通过。
- `status.invalidate()` 让下一次 snapshot 重新探测 runtime/webui，不沿用旧 TTL。
- `state` 先判 runtime：`runtime.state:"invalid"`/`"setup_required"` 返回 `next_action.code:"RETRY"`，不尝试 payload。
- `state` 在 `configuration.state:"unknown"` 返回 `ONBOARD`，在 `session.state:"unknown"` 返回 `LOGIN`；两者都不 payload。
- `state.guide_url` 原样来自 `guideUrl`；为 `null` 时 Client 不渲染说明页链接。
- `status.runtime.state:"ready"` 但 WebUI 未运行时，`ensureWebui` 仍执行 payload；`installPayload` 通过 active runtime 复用避免重装。
- `webui.state:"degraded"` 不误判为 ready；进入 `SETUP`。
- `runtime.state:"setup_required"`（CLI 不可达）时 `ensureWebui` 返回 `EMAIL_RUNTIME_INVALID`，不执行 payload。

- [ ] **Step 2: 实现**

`readDoctorState({ snapshot, fresh })`：

| `snapshot.remote_session.state` | 跑 doctor？ | configuration | session |
|---|---|---|---|
| `ready` | 否 | `ready` | `ready` |
| `login_required` | 否 | `ready` | `login_required` |
| `stale` | 否 | `ready` | `stale` |
| `unknown` | 是 | 由 `configuration.file`/`identity` 映射 | 由 `session.file` 映射 |
| 其他 | 是 | 同上 | 同上 |

doctor 只读 `configuration.file`、`configuration.identity`、`session.file`；不返回 message、SID、路径。缓存 10 秒；`ensureWebui` 用 `fresh:true`。

精确映射：

| check | 输入 status | 输出 |
|---|---|---|
| `configuration.file` / `configuration.identity` | `healthy` | `configuration=ready` |
| 同上 | `needs_action` / `failed` | `configuration=required` |
| 同上 | 缺项 / 未知 | `configuration=unknown` |
| `session.file` | `healthy` | `session=ready` |
| 同上 | `needs_action` | `session=login_required` |
| 同上 | `stale` | `session=stale` |
| 同上 | `failed` | `session=login_required` |
| 同上 | `unknown` / `disabled` / 缺项 | `session=unknown` |

`state()` 映射（`webui` 增加 `degraded`/`invalid`）：

```json
{
  "schema_version": 1,
  "observed_at": "2026-11-08T00:00:00.000Z",
  "runtime": { "state": "ready|setup_required|invalid|unknown", "version": "x.y.z|null", "code": null },
  "configuration": { "state": "ready|required|unknown" },
  "session": { "state": "ready|login_required|stale|unknown" },
  "webui": { "state": "running|degraded|stopped|not_installed|unknown|invalid", "url": null },
  "guide_url": "http://127.0.0.1:65275/dsh-mail/install-guide|null",
  "next_action": { "code": "ONBOARD|LOGIN|SETUP|OPEN|RETRY|NONE", "command": null, "absolute_command": null }
}
```

`next_action` 判定按顺序：

1. `runtime.state in {"setup_required","invalid","unknown"}` → `RETRY`（CLI 不可达，后续命令都无法执行）。
2. `configuration.state in {"required","unknown"}` → `ONBOARD`（未知也 fail closed 到配置引导，不 payload）。
3. `session.state in {"login_required","stale","unknown"}` → `LOGIN`（未知也 fail closed 到登录，不 payload）。
4. `webui.state in {"stopped","degraded","not_installed"}` → `SETUP`。
5. `webui.state === "running"` → `OPEN`。
6. `webui.state === "unknown" || "invalid"` → `RETRY`。
7. 其他 → `NONE`。

`ensureWebui`：

1. `confirmed === true`；否则 `EMAIL_CONFIRM_REQUIRED`。
2. `runtime.state in {"setup_required","invalid","unknown"}` → `EMAIL_RUNTIME_INVALID`（CLI 不可达，不能执行 payload）。
3. preflight fresh；配置 required/unknown → `EMAIL_ONBOARD_REQUIRED`；session login/stale/unknown → `EMAIL_LOGIN_REQUIRED`（都 fail closed，不 payload）。
4. WebUI running → `EMAIL_READY`（URL 必须过 `validateLoopbackUrl`）。
5. 其余情况**总是**执行 payload；`installPayload` 自己复用 active runtime，重复调用不应重装：
   ```js
   runner.runAgentJson(["install", "--payload-only", ...(registry ? ["--registry", registry] : [])], { timeoutMs: 300_000 })
   ```
   envelope `status==="ready"` 且 code `PAYLOAD_READY` 才算成功；否则 `EMAIL_PAYLOAD_FAILED`。payload 的 30s 默认超时必须显式抬高。
6. payload 后 `status.invalidate()` + `clearStateCache()`；重新 `status.snapshot`；runtime 必须 ready，否则 `EMAIL_PAYLOAD_FAILED`。
7. 启动：
   ```js
   runner.runAgentJson(["webui", "start", "--no-open"], { timeoutMs: 180_000 })
   ```
   只接受 `envelope.status==="ready"` 且 `data.state==="running"`；否则 `EMAIL_SERVICE_FAILED`。
8. `data.url` 过 `validateLoopbackUrl`；不合法 → `EMAIL_INVALID_URL`。
9. 返回 `{state:"ready",code:"EMAIL_READY",url}`；`status.invalidate()` 供下一次刷新。

注意：`status.runtime.state === "ready"` 只说明依赖里的 CLI 可执行，**不说明 versioned runtime 已激活**；因此不能用它跳过 payload。`installPayload` 的 active runtime 复用才是跳过重装的唯一依据。

错误码映射（CLI/异常 → `ensureWebui`）：

| CLI/异常 | `EnsureResult.code` | HTTP | 用户可见动作 |
|---|---|---|---|
| `NPM_NOT_FOUND` / `RUNTIME_INSTALL_FAILED` | `EMAIL_PAYLOAD_FAILED` | 502 | 重试/终端安装 npm |
| `INSTALL_IN_PROGRESS` | `EMAIL_SETUP_BUSY` | 409 | 等另一个安装完成 |
| `VERSION_MISMATCH` / `SETUP_INVALID` | `EMAIL_RUNTIME_INVALID` | 502 | 修正版本/路径后重试 |
| `SERVICE_HEALTH_FAILED` / `webui start` 非 ready | `EMAIL_SERVICE_FAILED` | 502 | 重试/查看终端 |
| `validateLoopbackUrl` 失败 | `EMAIL_INVALID_URL` | 502 | 不打开，刷新 |
| `MAIL_CONNECTION_UNAVAILABLE` / `MAIL_STATE_FAILED` | 路由层 | 503 | 刷新/重连 |

`absoluteCommand(action)` 优先依赖 CLI，返回 `string|null`：

```js
function quoteArg(value, platform) {
  if (platform === "win32") return `"${String(value).replaceAll('"', '""')}"`;
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}
const resolved = resolveLaunch?.() ?? {};
if (resolved.ok) {
  return [quoteArg(resolved.executable, platform), quoteArg(resolved.product.cliPath, platform), action].join(" ");
}
// 依赖不可解析时只接受真实存在的 wrapper；否则返回 null，让 UI 只显示短命令。
return existsSync(wrapperPath)
  ? `${quoteArg(wrapperPath, platform)} ${action}`
  : null;
```

fallback 不伪造可执行路径：payload 前 wrapper 不存在时 `absolute_command` 为 `null`，UI 只展示 `zy-mail onboard/login` 短命令。

单飞与缓存：

```js
let pendingSetup = null;
function ensureWebui(options) {
  if (pendingSetup) return pendingSetup;
  pendingSetup = runEnsureWebui(options).finally(() => {
    pendingSetup = null;
    clearStateCache();
  });
  return pendingSetup;
}
```

URL 校验：

```js
import { validateLoopbackUrl } from "./url.mjs";
const checked = validateLoopbackUrl(status.webui?.url);
if (!checked.ok) return { ...state, webui: { ...state.webui, state: "invalid", url: null } };
```

`state()` 的 `webui.url` 必须先过 `validateLoopbackUrl`；不合法时 `webui.state = "invalid"`，不给客户端可打开地址。

`status.invalidate()`：

```js
// inside createStatusService closure
invalidate() { runtimeCache.at = 0; runtimeCache.value = null; webuiCache.at = 0; webuiCache.value = null; }
```

`waitForWebuiHealth`：

```js
if (body?.status !== "ok") { lastError = ...; continue; }
if (expectedService !== null && body?.service !== expectedService) {
  lastError = `health service mismatch: ${String(body?.service)}`;
  continue;
}
return { ok: true, ... };
```

`src/install/service.js` 的 `healthCheck({ port })` 改为 `healthCheck({ port, expectedService: "zy-mail-webui" })`；`src/cli/webui-service.js` 的 `healthImpl` 同样传。测试里的 fake health 必须带 `service`，否则新增断言会失败。

- [ ] **Step 3: 门禁**

```bash
node --test packages/dsh-mail/test/setup.test.mjs packages/dsh-mail/test/status.test.mjs
node --test test/install-primitives.test.js
```

- [ ] **Step 4: 提交**

```bash
git add packages/dsh-mail/src/setup.mjs packages/dsh-mail/test/setup.test.mjs
git commit -m "feat(dsh-mail): add setup state and ensureWebui"
```

---

## Task 4: Host 邮件路由

**Files:**
- Create: `packages/dsh-mail/src/email-routes.mjs`
- Create: `packages/dsh-mail/src/guide-route.mjs`
- Create: `packages/dsh-mail/assets/install-guide.html`
- Modify: `packages/dsh-mail/src/index.mjs`
- Test: `packages/dsh-mail/test/email-routes.test.mjs`
- Test: `packages/dsh-mail/test/guide-route.test.mjs`

**Interfaces:**
- `createEmailRoutes({ setup, getConnection, maxBodyBytes = 8192 }) -> (req, res) => Promise<void>`
- `guideHtml`：模块加载时读取的包内 HTML 字符串
- `createGuideRoute({ html = guideHtml, path = "/dsh-mail/install-guide" }) -> WebResourceRoute`
- `guideUrlFor(webServer) -> string|null`（`getOrigin()` 失败时返回 null）
- `GET /api/dsh-mail/email`（可选 `?fresh=1` 绕过 10s doctor 缓存）→ `{ ...SetupState }`。
- `POST /api/dsh-mail/email/setup` → `{ setup: EnsureResult }`。
- `GET /dsh-mail/install-guide`（exact）→ 包内静态 HTML；只读；无 Connection。
- API 路由只在 `ctx.get('webServer')` 存在时注册；没有 webServer 时保持 headless；静态页同样只在 webServer 存在时注册。
- API 认证顺序固定：Connection `requestRejection` → method/path → mutation header → JSON body → service；静态页不进入此链路。

**HTTP 合同：**

| 请求 | 成功 | 失败 |
|---|---|---|
| `GET /api/dsh-mail/email` | 200 `SetupState` | 503 `MAIL_STATE_FAILED`；503 `MAIL_CONNECTION_UNAVAILABLE` |
| `GET /dsh-mail/install-guide` | 200 `text/html`（仅静态） | 405 `MAIL_METHOD_NOT_ALLOWED` |
| `POST /api/dsh-mail/email/setup` | 200 `{setup}`（仅 ready） | 400 `EMAIL_CONFIRM_REQUIRED`；403 `MAIL_REQUEST_REJECTED`；409 `EMAIL_ONBOARD_REQUIRED`/`EMAIL_LOGIN_REQUIRED`/`EMAIL_SETUP_BUSY`；502 `EMAIL_*`；503 `MAIL_CONNECTION_UNAVAILABLE` |
| 其他方法 | — | 405 `MAIL_METHOD_NOT_ALLOWED` |

认证/解析错误 body 为 `{ "error": { "code": "...", "message": "..." } }`；`setup.ensureWebui` 的业务结果（含 409/502）body 为 `{ setup: EnsureResult }`，`message` 只来自白名单短句，不拼接异常。

- [ ] **Step 1: 失败测试**

```js
test("GET email returns setup state", async () => {});
test("POST setup requires confirm", async () => {});
test("POST setup requires mutation header", async () => {});
test("POST setup returns onboard required as 409", async () => {});
test("POST setup returns login required as 409", async () => {});
test("two concurrent POSTs share one setup call", async () => {});
test("GET state never returns an invalid open URL", async () => {});
test("no connection fails closed with 503", async () => {});
test("cross-origin request is rejected", async () => {});
test("other methods are 405", async () => {});
test("guide route returns bundled static HTML with CSP and no Connection", async () => {});
test("guide URL is null without webServer", async () => {});
```

请求 mock：`req.method`、`req.url`、`req.headers`、`req.on("data"/"end")`；`res.statusCode`/`setHeader`/`end`。

- [ ] **Step 2: 实现**

`email-routes.mjs`：

- `connectionRejection(req, getConnection)`：同步调用 `connection.requestRejection({ headers: req.headers })`；`401/403` 原样，缺 connection/异常 → `503`；异步结果不当授权。
- `hasMutationHeader`：`x-dsh-mail-request === "1"`、`content-type` 以 `application/json` 开头、`sec-fetch-site` 缺省或 `same-origin`/`none`。
- `sendJson(res, status, body)`：固定 `content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`。
- `readJsonBody(req, maxBytes)`：累计 buffer；超限立即 413 `MAIL_BODY_TOO_LARGE` 并销毁；空 body 视为 `{}`。
- `GET /api/dsh-mail/email`：
  - 只接受 exact pathname；`?fresh=1` 允许，其他 query 忽略；其他 `/api/dsh-mail/*` → 404 `MAIL_NOT_FOUND`。
  - `setup.state({ signal: AbortSignal.timeout(5_000), fresh: searchParams.get("fresh") === "1" })`；超时/异常 → 503 `MAIL_STATE_FAILED`。
- `POST /api/dsh-mail/email/setup`：
  - 无 mutation header → 403 `MAIL_REQUEST_REJECTED`。
  - body 非对象/`confirm !== true` → 400 `EMAIL_CONFIRM_REQUIRED`。
  - `setup.ensureWebui({ confirmed: true })`（**不绑定 req close**；客户端断开不取消已开始安装）。
  - 映射：
    | setup.state | HTTP | body |
    |---|---|---|
    | `ready` | 200 | `{setup}` |
    | `login_required` | 409 | `{setup}` |
    | `onboard_required` | 409 | `{setup}` |
    | `error` + `EMAIL_SETUP_BUSY` | 409 | `{setup}` |
    | `error` 其他 | 502 | `{setup}` |
  - 不返回 stderr、路径、邮箱、命令参数中的凭据。
- 其他方法 405；`OPTIONS` 不启用 CORS。

`guide-route.mjs`：

- 模块加载时用 `readFileSync(new URL("../assets/install-guide.html", import.meta.url), "utf8")` 读一次；文件缺失直接让插件加载失败，避免静默返回空页。
- `createGuideRoute({ html })` 返回：
  ```js
  {
    kind: "exact",
    path: "/dsh-mail/install-guide",
    resource: async () => new Response(html, { headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    } })
  }
  ```
- 不读 `req`、不解析 cookie、不调用 `getConnection`、不返回动态状态；页面不含绝对路径、邮箱、命令输出或 registry 凭据。
- `guideUrlFor(webServer)`：`new URL("/dsh-mail/install-guide", webServer.getOrigin()).href`；`getOrigin()` 抛错时返回 null。
- 静态页 HTML 只含内联样式/内联 SVG，不含 `<script>`、外部字体、图片或表单；产品介绍 + 系统要求 + 三步安装/首配 + 通用 `zy-mail onboard/login` 命令。

`index.mjs`：
// ...
import { homedir } from "node:os";
import { join } from "node:path";
const home = homedir();
const wrapperPath = process.platform === "win32"
  ? join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "npm", "zy-mail.cmd")
  : join(home, ".local", "bin", "zy-mail");
const pluginManager = ctx.get?.("pluginManager");
const webServer = ctx.get?.("webServer");
const guideUrl = webServer ? guideUrlFor(webServer) : null;
const setup = createSetupService({
  runner, status, resolveLaunch: resolve, wrapperPath,
  platform: process.platform, home, guideUrl,
  getRegistry: () => {
    const registries = pluginManager?.registries?.();
    return typeof registries?.registry === "string" && registries.registry !== "" ? registries.registry : null;
  },
});
if (webServer) {
  const route = createEmailRoutes({ setup, getConnection: () => ctx.get?.("connection") });
  ctx.effect(() => webServer.register({ kind: "prefix", path: "/api/dsh-mail", handler: route }));
  ctx.effect(() => webServer.register(createGuideRoute({ html: guideHtml })));
}
ctx.provide("zymail", Object.freeze({
  mcpLaunch,
  resolveLaunch: resolve,
  describe: () => ({ ...publicConfigView(config), issues: config.issues.map((issue) => issue.code) }),
  setupState: (options) => setup.state(options),
  ensureWebui: (options) => setup.ensureWebui(options),
}));
```

`commands.mjs` 的 `service setup confirm` 改为调用 `setup.ensureWebui({confirmed:true})`，不再直接跑 `webui start`；`/zymail service stop` 仍走 `webui stop`，但成功后调用 `status.invalidate()`。

`registerCommands(ctx, { status, runner, openUrl, setup })` 的 `service-setup` 分支：

```js
if (parsed.confirmed !== true) {
  return { kind: "success", text: "即将安装/修复 runtime（只装 payload 与 wrapper）并启动 Zy-Mail WebUI；不会登录、不会删除数据。确认请执行：/zymail service setup confirm" };
}
const result = await setup.ensureWebui({ confirmed: true });
if (result.state === "ready") return { kind: "success", text: `Zy-Mail WebUI 已启动：${result.url}` };
if (result.state === "login_required" || result.state === "onboard_required") {
  return failure(`${result.message}\n请在终端执行：${result.absolute_command ?? result.command}`);
}
return failure(`${result.code}: ${result.message}`);
```

`serviceOutcome` 只保留给 `webui stop`；不要用旧 envelope 解析 `ensureWebui` 的结果。

`index.mjs` 的装配顺序：

1. `normalizeHostConfig`。
2. `resolveLaunch`/`createCliRunner`/`createStatusService`。
3. 先取 `ctx.get("webServer")` 和 `guideUrlFor(webServer)`，再 `createSetupService({ ..., guideUrl })`；`home = homedir()`，不 import Zy-Mail core。
4. 注册 commands/tools/Skill（现有逻辑）。
5. 把现有 `ctx.provide("zymail")` 移到 setup 创建之后，并在同一个 provider 对象里加 `setupState`/`ensureWebui`；不要注册两次同名 service。
6. 仅当 `ctx.get("webServer")` 存在时注册 `/api/dsh-mail` 与 exact `/dsh-mail/install-guide`；`ctx.effect` 返回 disposer。
7. `ctx.get("pluginManager")` 只用于 `getRegistry`，缺失时 registry 为 null；不让 Host 启动失败。
8. `ctx.get("connection")` 缺失时路由仍注册但返回 503，不在启动期崩溃。

- [ ] **Step 3: 门禁**

```bash
node --test packages/dsh-mail/test/email-routes.test.mjs packages/dsh-mail/test/commands.test.mjs
```

- [ ] **Step 4: 提交**

```bash
git add packages/dsh-mail/src/email-routes.mjs packages/dsh-mail/src/guide-route.mjs packages/dsh-mail/assets/install-guide.html packages/dsh-mail/src/index.mjs packages/dsh-mail/src/commands.mjs packages/dsh-mail/test/email-routes.test.mjs packages/dsh-mail/test/guide-route.test.mjs packages/dsh-mail/test/commands.test.mjs
git commit -m "feat(dsh-mail): expose email setup routes and install guide"
```

---

## Task 5: Client 入口与设置面板

**Files:**
- Create: `packages/dsh-mail/client.js`
- Modify: `packages/dsh-mail/locale/zh.json`
- Modify: `packages/dsh-mail/locale/en.json`
- Test: `packages/dsh-mail/test/client-shape.test.mjs`

**Interfaces:**
- Client factory id `dsh-mail`，注册：
  - `sidebar.footer.action`，id `dsh-mail`，order 20，label “邮件”。
  - `shell.overlay`，id `dsh-mail-setup`。
- Client 只请求 `/api/dsh-mail/email` 和 `/api/dsh-mail/email/setup`。

- [ ] **Step 1: 失败测试**

```js
test("client registers the sidebar entry and overlay", () => {
  const registrations = [];
  globalThis.window = { __ModuleLoader__: { load({ id, factory }) { factory((name) => fakeReact); entries.push({ id, registrations }); } } };
  // fake ctx.slots.inject/register
  assert.deepEqual(registrations.map((r) => r.name), ["sidebar.footer.action", "shell.overlay"]);
});
```

另测：`package.json` 的 `dsh.client.platform === "web"`、`immediately === true`、`exports["./client"]` 存在；`client.js` 含 `x-dsh-mail-request`；不出现 `forge-iam`、密码输入框、`child_process` 或 `zy-mail` 凭据读取；只注册 footer + overlay，不注册 `panellist`/`main`/`settings.launcher`。
另测：`state.guide_url` 非空时面板渲染“产品与安装说明”链接并只调用一次 `window.open`；为 null 时不渲染该链接。

- [ ] **Step 2: 实现**

`client.js` 形态：

```js
window.__ModuleLoader__.load({
  id: "dsh-mail",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    // store、MailEntry、MailOverlay
    return {
      name: "dsh-mail",
      inject: ["slots", "locale"],
      apply(ctx) {
        ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
          name: "sidebar.footer.action", id: "dsh-mail", order: 20,
          label: () => "邮件",
        }, MailEntry));
        ctx.slots.inject("shell.overlay", () => ctx.slots.register({
          name: "shell.overlay", id: "dsh-mail-setup",
        }, MailOverlay));
      },
    };
  },
});
```

行为：

- 模块级 `store`：`{ data, status, open, busy, notice, lastError }`；`subscribe`/`set`；同一路径同一时刻只有一个 in-flight 请求。
- `MailEntry({ wide })`：
  - 每 10 秒 `GET state`；`document.hidden` 时跳过；cleanup 清 interval 和 AbortController。
  - 点击：`nextAction.code === "OPEN"` 且 `webui.url` 非空才打开 URL；URL 为空或其他状态（含 `SETUP`）只打开面板，不直接 POST。
  - 结构：`<button type="button" aria-label="邮件" aria-expanded={open}>`；图标 + `wide` 时“邮件” + 状态点；状态点 `aria-hidden`，状态文案由 `aria-label`/可见文本表达，不只靠颜色。
  - `busy` 时禁用入口，防重复 POST。
- `MailOverlay()`：
  - `open` 时渲染固定遮罩/面板，`role="dialog"`、`aria-modal="true"`、`aria-labelledby`、`aria-busy`；Escape 和点击遮罩关闭；Tab 焦点循环限制在面板内；关闭后焦点回到入口；进入面板时焦点落到主按钮/标题；安装中 `aria-live="polite"` 播报状态，不只靠颜色。
  - 每 2 秒 `GET state`；`busy` 时暂停；关闭即停。
  - 状态、主按钮、命令区、复制、错误区；按钮按 `nextAction.code` 分发；`data.guide_url` 非空时额外显示“产品与安装说明”，只 `window.open` 新标签，不 POST、不关面板。
  - `ONBOARD`/`LOGIN` 复制 `absoluteCommand ?? command`；复制失败展示完整命令；刷新按钮用 `fetchState({fresh:true})`。
  - `SETUP` 调 `POST`：
    - `state=ready` → 打开 URL，关闭面板。
    - `onboard_required`/`login_required` → 刷新并展示命令。
    - `error` → 固定错误码 + 重试；不显示 stderr。
  - `window.open(url, "_blank", "noopener,noreferrer")`；被拦截展示可点击 URL。
  - `guide_url` 只用于产品/安装说明页；其打开失败不影响主操作。
  - 面板内按钮顺序固定：主操作、复制、刷新、关闭；不使用只有图标的未知操作。
**请求函数：**

```js
const API = "/api/dsh-mail/email";
async function fetchState({ signal, fresh = false } = {}) {
  const res = await fetch(fresh ? `${API}?fresh=1` : API, { credentials: "same-origin", cache: "no-store", signal, headers: { accept: "application/json" } });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body?.error?.code ?? "MAIL_STATE_FAILED"), { code: body?.error?.code });
  return body;
}
async function postSetup() {
  const res = await fetch(`${API}/setup`, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "content-type": "application/json", "x-dsh-mail-request": "1" },
    body: JSON.stringify({ confirm: true }),
  });
  const body = await res.json();
  return { ok: res.ok, status: res.status, setup: body?.setup, error: body?.error };
}
```

客户端按 `setup.state`/`setup.code` 处理，不按 HTTP 状态单独猜语义；HTTP 状态只用于区分网络/权限错误。

- Locale：`ctx.locale.bind("dsh-mail")` 或内联 zh/en；locale 文件增加 `client` 节点；窄栏/宽栏、状态、按钮、错误都有 zh/en。
- 主题：只用 host CSS 变量——`--dsw-alias-bg-overlay`、`--dsw-alias-bg-layer-1`、`--dsw-alias-border-l1/l2`、`--dsw-alias-label-primary/secondary`、`--dsw-alias-brand-primary`、`--dsw-alias-state-success/warn/error/idle-primary`；不新增全局样式；图标用内联 SVG/包内 icon；不读取其他插件 DOM。

- [ ] **Step 3: 门禁**

```bash
node --test packages/dsh-mail/test/client-shape.test.mjs
node --check packages/dsh-mail/client.js
```

- [ ] **Step 4: 提交**

```bash
git add packages/dsh-mail/client.js packages/dsh-mail/locale/zh.json packages/dsh-mail/locale/en.json packages/dsh-mail/test/client-shape.test.mjs
git commit -m "feat(dsh-mail): add standalone email entry and panel"
```

---

## Task 6: 包清单、套件与发布

**Files:**
- Modify: `packages/dsh-mail/package.json`
- Modify: `packages/dsh-mail/README.md`
- Modify（套件仓）: `suite.json`、`install.md`
- Test: `packages/dsh-mail/test/package.test.mjs`

- [ ] **Step 1: 清单门禁**

`package.json` 必须：

- `name: "dsh-mail"`，`version` 与本轮 Zy-Mail 发布版本一致（示例 `1.19.0`；实现时读根 manifest，不在测试里硬编码），`private: false`。
- `description` 从“不含 WebUI”改为“Host + Client：入口/面板/路由/setup；不接触凭据与邮件正文”。
- `dependencies: { "zymail": "<same-version>" }`；使用精确版本，不用 `^`/`~`。
- `exports["./client"]`、`exports["./locale/*.json"]`、`exports["./icon"]`。
- `files` 含 `client.js`、`src`、`assets/install-guide.html`、`cordis.patch.yml`、`locale`、`icon.svg`、`README.md`。
- `dsh.bundle.patch` 不变；`dsh.client.platform === "web"`、`immediately === true`。
- `cordis.patch.yml` 仍只有 `dsh-mail` 与 `mcp-zymail` 两行；两者都是字面量 `disabled: true`。
- `README` 把职责从“Headless Host”改为 Host + Client：footer/overlay、`/api/dsh-mail/*`、公开静态说明页、setup、headless 兼容；明确不接收凭据、不代理邮件正文、不依赖 IAM。
- `test/dsh-mail-plugin.test.js` 增加新测试文件的 import，确保根 `npm test` 覆盖。
- `npm pack --dry-run --ignore-scripts` 的 `files` 必须含 `assets/install-guide.html`，且 HTML 不含 `<script>`/外部资源。
- 发布顺序：先发布含 `install --payload-only` 的 `zymail`，再发布依赖它的 `dsh-mail`；不要反过来。
- 根 `package.json` 升到同一版本；按 `zymail-release` SOP 更新 `CHANGELOG`、USER_GUIDE/PRODUCT_GUIDE/product_guide.html 首部版本、`版本更新说明.md` 归档；不全局替换历史版本号。
- 本计划改动了 `src/install/runtime.js`、`src/install/health.js`、`bin/zy-mail.js` 等 `src/` 字节，发布前执行 `node scripts/generate-upgrade-policy.js` 重新绑定 `migration_bundle_hash`/`policy_hash`，并跑全来源升级门禁；不要手改这两个散列。

- [ ] **Step 2: 套件**

`install.md` 改为独立路径：

```text
1. 安装 dsh-mail@1.19.0（disabled）
2. 启用 dsh-mail
3. 左下角“邮件”
4. zy-mail onboard
5. zy-mail login
6. 准备并启动
7. 打开
```

`企业身份套件` 可选，不参与邮件入口。`suite.json` 固定 `dsh-mail`、`zymail`、可选企业套件版本与 SHA256。

- [ ] **Step 3: 发布门禁**

```bash
cd packages/dsh-mail && npm pack --dry-run --ignore-scripts
node --test packages/dsh-mail/test/package.test.mjs
node --test test/dsh-mail-plugin.test.js
shasum -a 256 vendor/*.tgz > SHA256SUMS
```

- [ ] **Step 4: 提交**

```bash
git add packages/dsh-mail/package.json packages/dsh-mail/README.md packages/dsh-mail/test/package.test.mjs
git commit -m "chore(dsh-mail): package standalone email UI"
```

套件仓单独提交 `suite.json`/`install.md`。

---

## Task 7: 端到端验收

- [ ] **Step 1: 干净 profile**

1. 安装 `dsh-mail@1.19.0`，确认 `installed:true, enabled:false`。
2. 确认左下角没有邮件入口。
3. 启用 `dsh-mail`。
4. 确认左下角出现“邮件”，且 IAM 未安装/未登录时仍存在。
5. 点击入口，确认面板为“待准备/待配置”。
6. 终端 `zy-mail onboard`；面板转“待登录”。
7. 终端 `zy-mail login`；面板转“待启动”。
8. 点“准备并启动”；确认 payload、wrapper、`/api/health`。
9. 关闭 DSH 后重开：入口/状态恢复；WebUI 不重复启动。
10. 禁用 `dsh-mail`：入口消失；`zy-mail` 服务按原方式仍可访问。
11. 窄栏（56px）只显示图标，`aria-label` 可读；宽栏显示“邮件”。
12. 键盘：Tab 到入口，Enter 打开面板，Escape 关闭，焦点回到入口。
13. 面板并发点击“准备并启动”两次：只执行一次 setup。
14. 非法 loopback URL 不打开；`https:`/带 userinfo 的 URL 被拒绝。
15. headless 宿主（无 `webServer`）：命令、MCP、Skill 仍可用；不报 Client 错误。
16. 已安装 runtime 再次“准备并启动”：跳过 `npm pack`/`npm install`，只补 wrapper/启动。
17. payload-only 不修改 `.zprofile`/`.zshrc`/`.bashrc`；`--integrate-path` 才修改。
18. 同端口其他服务返回 `{status:"ok"}` 但不含 `service:"zy-mail-webui"`：启动判定失败，不误开。
19. `next_action=SETUP` 时点击左下角入口只打开面板，不启动安装；必须再点“准备并启动”。
20. 终端完成 login 后点面板“刷新”（`?fresh=1`），无需等待 10s 缓存即可看到 ready。
21. `VERSION_MISMATCH` 时 `runtime.state=invalid`、`next_action=RETRY`，不执行 payload。
22. npm 不存在时 payload 失败，界面只显示可操作短句，不出现 shell 回显或 registry 凭据。
23. 面板“产品与安装说明”打开 `GET /dsh-mail/install-guide`：200 静态 HTML，浏览器可读，CSP/nosniff/no-store 生效，无 Connection。
24. 无 `webServer` 的 Electron/headless：`guide_url=null`，面板无说明页链接。
25. 静态页不含 `<script>`/外部资源/表单，不包含邮箱、绝对路径、命令输出或 registry 凭据；访问该页不触发 setup。

- [ ] **Step 2: 安全**

- 跨源 POST 被 403。
- 无 `x-dsh-mail-request` 的 POST 被 403。
- 无 `ctx.connection` 时返回 503。
- 错误响应不含 stderr、邮箱、Cookie、SID、registry 凭据；`absolute_command` 只含本地非敏感可执行路径。
- `window.open` 被拦截时仍可复制/点击 URL。
- 面板错误只显示固定短句；原始错误只在 Host 日志。
- 静态页只读；GET/HEAD 以外 405；CSP `frame-ancestors 'none'`；无 CORS；无动态数据。

- [ ] **Step 3: 三平台**

- macOS：launchd 服务、`~/.local/bin`。
- Linux：systemd user service。
- Windows：`%APPDATA%\npm\zy-mail.cmd`、payload-only 路径。

- [ ] **Step 4: 文档与证据**

```bash
node --test test/docs-structure.test.js test/docs-build.test.js
```

在 `docs/reports/` 记录 DSH 版本、dsh-mail 版本、Zy-Mail 版本、profile、每一步状态码与失败码。未通过项不写“已通过”。

---

## 架构优化清单

| 优先级 | 项 | 处理 |
|---|---|---|
| P0 / v1 | setup 单飞 | 并发 POST/命令共享一次执行；防重复 payload |
| P0 / v1 | 安装锁 | `withInstallLock`；跨进程不并行写 runtime |
| P0 / v1 | loopback URL 校验 | 只允许 http loopback，拒绝 userinfo/hash/任意域名 |
| P0 / v1 | headless 兼容 | `webServer` 可选；无 Web 宿主不注册路由 |
| P0 / v1 | 单一入口 | 只注册 footer；不同时注册 panellist |
| P0 / v1 | 状态缓存 | `state` 10s 缓存；setup 后失效；轮询不重复 doctor |
| P1 / v1.1 | setup job/进度 | 仅实测 setup >60s 或需要跨页面恢复时增加 |
| P1 / v1.1 | 未读角标/快速写信 | 先由 Zy-Mail 提供稳定本地 API；不抓数据库/页面 |
| P1 / v1.1 | 运行中旧版 WebUI 的升级探测 | 当前 `status.runtime` 只证明依赖 CLI；无法判断 `current` 的版本。先人工 stop/setup；需要自动升级时增加 payload check/`runtime version` 探针 |
| P1 / v1.1 | 高级设置页 | 配置项增多后加 `settings.section`，不作为入口 |
| P2 / 备选 | panellist + main | 邮件成为 DSH 内产品首页时升级；Host/setup 不变 |

明确不做：内嵌 WebUI、代理邮件正文、IAM 登录门禁、双入口、为多产品提前拆包。

架构审查已处理：入口归属、IAM 解耦、配置/登录前置、unknown 在 payload 前 fail closed、服务身份校验、并发单飞、URL 白名单、同源/Connection/mutation、错误脱敏、headless 兼容。残余风险：非 scoped 包名与 registry、DSH Slot 契约变化、浏览器弹窗、关闭面板不取消已开始安装、自定义端口/代理、三平台手工 UI 验收、运行中旧版 WebUI 不会因 dsh-mail 升级自动切换（v1 需先 stop/setup）。

## Self-Review

- **边界：** 邮件入口/面板/路由归 dsh-mail；IAM 无邮件代码；dsh-mail 不依赖 IAM。
- **生命周期：** 配置 → 登录 → payload → 启动 → 打开；缺配置/登录不 payload、不启动。
- **安全：** 同源 + Connection + mutation header；DSH 不收密码/2FA；错误脱敏。
- **可验证：** setup、routes、client shape、package、docs 门禁；Task 7 人工 UI 验收。
- **与旧方案差异：** 删除 IAM 配置/路由/菜单/登录门禁；新增 Client 半与 `/api/dsh-mail/*`；旧 IAM 方案文件已清理。