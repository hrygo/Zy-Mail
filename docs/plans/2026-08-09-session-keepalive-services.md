# Session Keepalive 与 WebUI 服务编排优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Completed steps use checkbox (`- [x]`) syntax.

**Goal:** 在不合并 WebUI 与 keepalive 运行生命周期的前提下，复用 session 健康检查、降低 keepalive 日志噪声，并提供统一的后台服务安装入口。

**Architecture:** 新增纯 HTTP 的 `src/auth/session-health.js` 作为 Coremail ping 的唯一实现；`ApiSession` 和一次性 keepalive 脚本共享该模块，但继续各自管理刷新和进程生命周期。Makefile 增加组合安装/卸载目标，现有单服务目标保持兼容。

**Tech Stack:** Node.js >=22.13 ESM、Node native test runner、Coremail HTTP API、Makefile、macOS launchd/Linux systemd or crontab。

## Global Constraints

- 所有 Shell 命令使用 `rtk` 前缀。
- 不覆盖当前工作树中已有的邮件图片相关修改。
- 不把 keepalive 定时器、Playwright 刷新或 session 对象并入 WebUI 常驻进程。
- 不改变现有登录/2FA、浏览器锁、`ApiSession` 按需刷新和 keepalive 退出码语义。
- 不输出密码、Cookie 或完整 SID；测试使用虚构 session。
- 使用 TDD：每个生产行为先写失败测试，再实现最小修改并重新运行测试。

---

### Task 1: 抽取共享 Coremail session 健康检查

**Files:**
- Create: `src/auth/session-health.js`
- Create: `test/session-health.test.js`

**Interfaces:**
- Produces `pingSession(session, options)` returning a Promise of `{ ok, reason, code, status, errorMessage }`.
- `options` accepts `{ base, fetchImpl, timeoutMs }`; defaults use `config.webmail.base`, `globalThis.fetch`, and `10000` ms.

- [x] **Step 1: Write the failing tests.**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { pingSession } from "../src/auth/session-health.js";

const session = { sid: "sid-test", cookieString: "coremail_sid=sid-test" };

test("pingSession accepts Coremail S_OK and sends the shared lightweight request", async () => {
  let request;
  const result = await pingSession(session, {
    base: "https://example.test/",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { status: 200, json: async () => ({ code: "S_OK" }) };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(request.url, "https://example.test/s/json?sid=sid-test&func=mbox%3AlistMessages");
  assert.deepEqual(JSON.parse(request.options.body), { fid: 1, start: 0, limit: 1, mode: "count", order: "receivedDate", desc: true, returnTotal: true, summaryWindowSize: 1, skipLockedFolders: false, mboxa: "", topFirst: true, filter: {}, filterFlags: {} });
});

test("pingSession reports missing session without making a request", async () => {
  let calls = 0;
  const result = await pingSession(null, { fetchImpl: async () => { calls++; } });
  assert.deepEqual(result, { ok: false, reason: "missing-session", code: null, status: null, errorMessage: null });
  assert.equal(calls, 0);
});

test("pingSession reports Coremail rejection and request errors structurally", async () => {
  const rejected = await pingSession(session, {
    fetchImpl: async () => ({ status: 200, json: async () => ({ code: "FA_INVALID_SESSION" }) }),
  });
  assert.deepEqual(rejected, { ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION", status: 200, errorMessage: null });

  const failed = await pingSession(session, { fetchImpl: async () => { throw new Error("network down"); } });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "request-error");
  assert.equal(failed.errorMessage, "network down");
});
```

- [x] **Step 2: Run the focused test and verify the expected failure.**

Run: `rtk node --test test/session-health.test.js`  
Expected: FAIL because `src/auth/session-health.js` does not exist.

- [x] **Step 3: Implement the minimal shared helper.**

Build the same `mbox:listMessages` URL, headers, body, and 10-second abort behavior currently duplicated in keepalive and `ApiSession._validate()`. Normalize the base URL by removing one trailing slash. Return `invalid-response` when `response.json()` fails, and always clear the timeout in `finally`.

- [x] **Step 4: Run the focused test and verify it passes.**

Run: `rtk node --test test/session-health.test.js`  
Expected: all session-health tests pass.

### Task 2: Make ApiSession and keepalive consume the shared helper

**Files:**
- Modify: `src/auth/api-session.js`
- Modify: `scripts/pipeline/session-keepalive.js`
- Create: `src/auth/keepalive-runner.js`
- Modify: `test/session-health.test.js`
- Modify: `test/api-session.test.js`
- Create: `test/keepalive-runner.test.js`

**Interfaces:**
- `ApiSession._validate()` remains a boolean-returning method but delegates its request to `pingSession(this)`.
- `session-keepalive.js` continues to refresh only on failed health checks and retains exit code 0/1 behavior.
- `runKeepalive({ session, ping, refresh, verbose, log, error })` returns `{ exitCode, status }`, making output behavior testable without starting a browser.

- [x] **Step 1: Add the consumer-level regression assertions.**

Add a test that imports the shared helper with a fetch stub and verifies the same health result is used by `ApiSession._validate()`. Add runner tests that verify a healthy session emits no log by default, emits the `OK` line in verbose mode, and calls refresh only after a failed health check; do not contact Coremail or start a browser in tests.

- [x] **Step 2: Run the consumer tests before implementation.**

Run: `rtk node --test test/session-health.test.js test/api-session.test.js`  
Expected: the new consumer assertion fails because the existing consumers still contain their own ping implementation.

- [x] **Step 3: Add the testable keepalive runner.**

Create `runKeepalive()` with injected `ping`, `refresh`, `log`, and `error` functions. It must preserve the existing missing-session initial refresh branch, the expired-session refresh branch, and exit code semantics while making the healthy branch silent unless `verbose` is true.

- [x] **Step 4: Replace duplicate ping implementations.**

Import `pingSession` into `ApiSession`, return `result.ok` from `_validate()`, and preserve a warning using `result.errorMessage` for request errors. Import it into keepalive, remove its local request builder, and use structured failure details when logging refresh validation failures.

- [x] **Step 5: Silence healthy scheduled runs while preserving manual diagnostics.**

In `session-keepalive.js`, do not log the healthy branch by default. When `ZYMAIL_KEEPALIVE_VERBOSE=1`, retain the existing `OK (sid:...)` message. Do not log the full SID or change refresh/error output.

- [x] **Step 6: Run the focused tests.**

Run: `rtk node --test test/session-health.test.js test/api-session.test.js test/browser-lock.test.js`  
Expected: all pass, including the half-authenticated SID and cross-process lock regressions.

### Task 3: Add unified service installation and documentation

**Files:**
- Modify: `Makefile`
- Modify: `docs/INSTALL.md`
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`
- Create: `test/make-services.test.js`

**Interfaces:**
- Adds `make services-install` as `webui-install` followed by `keepalive-install`.
- Adds `make services-uninstall` as `webui-uninstall` followed by `keepalive-uninstall`.
- Existing `make setup`, `make webui-install`, `make keepalive-install`, and `make uninstall` remain usable.

- [x] **Step 1: Add dry-run regression tests before implementation.**

Add `test/make-services.test.js` with macOS-only dry-run assertions that both `webui-install` and `keepalive-install` poll `launchctl print` after `bootout`. The tests must use `make -n` and never start or remove a service.

- [x] **Step 2: Implement the composition targets.**

Add both targets to `.PHONY`, place them beside the existing WebUI/Keepalive targets, and make `uninstall` depend on `services-uninstall` so removal behavior remains identical. After macOS `launchctl bootout`, poll the service label for up to 2 seconds before `bootstrap`; fail explicitly if the old label remains. Keep `setup` unchanged because automatic keepalive installation can start silent browser refresh attempts before the user completes interactive login/2FA.

- [x] **Step 3: Document the service choices.**

Document `make services-install` as the one-command option for both services, retain separate commands for independent control, and explicitly state that WebUI and keepalive remain separate processes with different lifecycles. Keep the existing Windows WebUI setup instructions unchanged because the new Make target is macOS/Linux only.

- [x] **Step 4: Verify Makefile expansion without side effects.**

Run: `rtk node --test test/make-services.test.js`, `rtk make help`, and `rtk make -n services-install services-uninstall`  
Expected: the two dry-run regression tests pass; help lists both targets; dry-run expands to the two existing install/uninstall operations without executing launchd, systemd, crontab, or removing files.

### Task 4: Run full regression and packaging verification

**Files:**
- No additional production files.

- [x] **Step 1: Check the scoped diff.**

Run: `rtk git diff --check` and `rtk git status --short`  
Expected: no whitespace errors; existing image-related modifications remain present and no unrelated files are changed.

- [x] **Step 2: Run the full Node test suite.**

Run: `rtk npm test`  
Expected: zero failures.

- [x] **Step 3: Run WebUI tests and build.**

Run: `rtk npm run webui:test -- --run` and `rtk npm run webui:build`  
Expected: all WebUI tests pass and Vite build exits 0.

- [x] **Step 4: Run the project check.**

Run: `rtk make check`  
Expected: import and packaging checks pass without starting or changing either background service.

- [x] **Step 5: Inspect final behavior.**

Run: `rtk ZYMAIL_KEEPALIVE_VERBOSE=1 node scripts/pipeline/session-keepalive.js` only if a live session is available; otherwise do not make a network call. Confirm the default code path has no healthy-run output by unit coverage, and confirm no service is merged into WebUI.
