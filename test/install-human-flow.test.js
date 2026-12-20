import assert from "node:assert/strict";
import test from "node:test";

import {
  humanResumeArgs,
  humanResultLines,
  resumeAfterInteractiveAction,
} from "../src/install/human-flow.js";

const authenticationResult = {
  status: "needs_user_action",
  phase: "authentication",
  completion: { core_ready: false },
  next_actions: [{ code: "COMPLETE_2FA", command: "zy-mail login", description: "完成 Coremail 登录与 2FA" }],
};

const healthyService = {
  ok: true, registered: true, enabled: true, active: true, healthy: true,
  health_url: "http://127.0.0.1:24680/api/health",
};

const policyResult = {
  status: "needs_user_action",
  phase: "policy",
  next_actions: [{
    code: "INSTALL_INTERNAL_PROFILE_POLICY",
    command: "zy-mail policy status",
    description: "从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导",
  }],
};

test("human authentication results resume with zy-mail login and explain WebUI is not ready", () => {
  assert.deepEqual(humanResumeArgs(authenticationResult), ["login"]);

  const lines = humanResultLines(authenticationResult, { version: "1.6.0", platform: "linux" }).join("\n");
  assert.match(lines, /WebUI 服务尚未注册/);
  assert.match(lines, /zy-mail login/);
  assert.match(lines, /https:\/\/github\.com\/hrygo\/Zy-Mail\/releases\/latest/);
  assert.doesNotMatch(lines, /install\.sh|setup\.ps1|上手指南|继续设置晨间日报/);
});

test("human authentication recovery uses the same GitHub Release page on Windows", () => {
  const lines = humanResultLines(authenticationResult, { version: "1.6.0", platform: "win32" }).join("\n");
  assert.match(lines, /https:\/\/github\.com\/hrygo\/Zy-Mail\/releases\/latest/);
  assert.doesNotMatch(lines, /install\.sh|setup\.ps1/);
});

test("human Windows recovery prints a complete command closure", () => {
  const lines = humanResultLines(authenticationResult, { version: "1.6.0", platform: "win32" }).join("\n");

  assert.match(lines, /完成闭环/);
  assert.match(lines, /1\.\s+zy-mail login/);
  assert.match(lines, /2\.\s+https:\/\/github\.com\/hrygo\/Zy-Mail\/releases\/latest/);
  assert.match(lines, /3\.\s+zy-mail doctor --online/);
  // The service was never registered, so nothing is listening on 12345 and the
  // paragraph above already says the address is unreachable. Offering to open
  // it would be a step that ends on a connection error.
  assert.doesNotMatch(lines, /Start-Process/);
  // The same command must not appear both as a bullet and as a numbered step.
  assert.equal(lines.match(/zy-mail login/g).length, 2);
});

test("a running service puts the WebUI address back at the end of the closure", () => {
  const lines = humanResultLines({
    ...authenticationResult,
    service: healthyService,
  }, { version: "1.6.0", platform: "win32" }).join("\n");

  assert.match(lines, /4\.\s+Start-Process ['"]?http:\/\/127\.0\.0\.1:24680/);
  assert.doesNotMatch(lines, /上手指南|继续设置晨间日报/);
});

test("an interrupted first run does not list the same step as a bullet and a command", () => {
  // Reproduces the macOS acceptance run: onboarding was skipped, so the result
  // carried `zy-mail onboard` as an action while the closure spelled out
  // `zy-mail onboard --if-needed`. Both were printed, so the operator saw two
  // jobs where there was one, and an intro line whose list was now empty.
  const lines = humanResultLines({
    status: "needs_user_action",
    phase: "configuration",
    completion: { core_ready: false },
    next_actions: [{ code: "COMPLETE_ONBOARDING", command: "zy-mail onboard", description: "zy-mail onboard" }],
  }, { version: "1.6.0", platform: "linux" }).join("\n");

  assert.equal(lines.match(/zy-mail onboard/g).length, 1);
  assert.match(lines, /1\.\s+zy-mail onboard --if-needed/);
  assert.doesNotMatch(lines, /继续完成以下步骤/);
});

test("human authentication results preserve the service state when WebUI is already healthy", () => {
  const lines = humanResultLines({
    ...authenticationResult,
    service: { ok: true, registered: true, enabled: true, active: true, healthy: true },
  }, { version: "1.6.0" }).join("\n");

  assert.match(lines, /WebUI 服务已注册并运行/);
  assert.doesNotMatch(lines, /WebUI 服务尚未注册/);
});

test("human policy phase explains a deliberately preserved recipient list", () => {
  const lines = humanResultLines({
    ...policyResult,
    policy: {
      status: "reused",
      policy_ready: true,
      policy_version: "0.9.0",
      policy_package_available: { version: "1.0.0", source: "side-by-side" },
      policy_update_available: true,
    },
  }, { version: "1.15.21", platform: "darwin" }).join("\n");

  assert.match(lines, /已保留本机的收件人策略（现有版本 0\.9\.0）/);
  assert.match(lines, /补齐组织邮箱配置/);
  assert.doesNotMatch(lines, /放入发行包的 packages/);
  assert.doesNotMatch(lines, /--replace-policy|zy-mail policy update/);
});

test("human policy phase keeps the original guidance when no package was preserved", () => {
  const lines = humanResultLines(policyResult, { version: "1.15.21", platform: "darwin" }).join("\n");

  assert.match(lines, /内部 profile\/收件人策略尚未应用/);
  assert.match(lines, /从 GitHub Releases 重新安装 Zy-Mail 原生安装包/);
  assert.doesNotMatch(lines, /--replace-policy|install\.sh|setup\.ps1/);
});

// A preserved list can still be unreadable. The old wording only said the list "was kept",
// which hid the real problem: the sending gate fails closed, so nothing would ever send.
test("human policy phase names an unreadable installed policy and a route that repairs it", () => {
  const lines = humanResultLines({
    ...policyResult,
    policy: {
      status: "reused",
      policy_ready: false,
      policy_version: null,
      policy_error: "POLICY_INVALID",
      profile_ready: false,
      policy_package_available: { version: "1.1.0", source: "side-by-side" },
    },
  }, { version: "1.16.0", platform: "darwin" }).join("\n");

  assert.match(lines, /无法解析/);
  assert.match(lines, /所有发送都会被拦下/);
  assert.match(lines, /单独下发的策略 ZIP/);
  assert.match(lines, /zy-mail policy update <zip>/);
  assert.doesNotMatch(lines, /install\.sh|setup\.ps1|--replace-policy/);
  assert.doesNotMatch(lines, /保留了本机的收件人策略/);
  assert.match(lines, /组织邮箱配置也需要补齐/);
});

test("human policy phase reports an expired policy with its expiry date", () => {
  const lines = humanResultLines({
    ...policyResult,
    policy: {
      status: "reused",
      policy_ready: false,
      policy_version: "1.0.0",
      policy_error: "POLICY_EXPIRED",
      policy_expires_at: "2026-06-01T00:00:00.000Z",
      policy_package_available: { version: "1.1.0", source: "side-by-side" },
    },
  }, { version: "1.16.0", platform: "win32" }).join("\n");

  assert.match(lines, /已过有效期（有效期到 2026-06-01）/);
  assert.match(lines, /zy-mail policy update <zip>/);
  assert.match(lines, /单独下发的策略 ZIP/);
});

test("human policy phase tells the operator to obtain a package when none is bundled", () => {
  const lines = humanResultLines({
    ...policyResult,
    policy: { status: "reused", policy_ready: false, policy_error: "POLICY_INVALID" },
  }, { version: "1.16.0", platform: "darwin" }).join("\n");

  assert.match(lines, /无法解析/);
  assert.match(lines, /单独下发的策略 ZIP/);
  assert.match(lines, /zy-mail policy update <zip>/);
});

test("policy recovery only asks for the missing profile when the policy is usable", () => {
  const lines = humanResultLines({
    ...policyResult,
    policy: {
      policy_ready: true,
      policy_version: "0.9.0",
      policy_package_available: { version: "1.0.0", source: "side-by-side" },
    },
  }, { version: "1.15.21", platform: "win32" }).join("\n");

  assert.match(lines, /https:\/\/github\.com\/hrygo\/Zy-Mail\/releases\/latest/);
  assert.doesNotMatch(lines, /-ReplacePolicy|--replace-policy|install\.sh|setup\.ps1/);
});

test("missing internal policy prints a complete-artifact recovery without launching auth", () => {
  assert.equal(humanResumeArgs(policyResult), null);
  const lines = humanResultLines(policyResult, { version: "1.8.4", platform: "linux" }).join("\n");
  assert.match(lines, /内部 profile\/收件人策略尚未应用/);
  assert.match(lines, /GitHub Releases 重新安装 Zy-Mail 原生安装包/);
  assert.match(lines, /不会重复要求密码或 2FA/);
  assert.match(lines, /releases\/latest/);
  assert.doesNotMatch(lines, /zy-mail login/);
});

test("suppressed automation reminder prints the neutral line without the closure block", () => {
  const lines = humanResultLines({
    status: "needs_user_action",
    phase: "enhancements",
    exit_code: 0,
    completion: { core_ready: true },
    next_actions: [],
    automation_reminder: { surfaced: 11, limit: 10, suppressed: true },
    service: healthyService,
  }, { version: "1.9.9", platform: "linux" }).join("\n");

  assert.match(lines, /邮箱和工作台已就绪，日报待设置/);
  assert.match(lines, /http:\/\/127\.0\.0\.1:24680/);
  assert.match(lines, /上手指南.*早晨开工/);
  assert.match(lines, /zy-mail doctor --online/);
  assert.doesNotMatch(lines, /仍需完成|完成闭环|继续设置晨间日报/);
});

test("the only pending daily schedule directs the user to the guide at the verified port", () => {
  const result = {
    status: "needs_user_action", phase: "enhancements", exit_code: 0,
    completion: { core_ready: true, overall: "needs_action" },
    next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true }],
    service: healthyService,
  };
  const lines = humanResultLines(result, { version: "1.9.9" }).join("\n");
  assert.match(lines, /邮箱和工作台已就绪，日报待设置/);
  assert.match(lines, /打开工作台\s+http:\/\/127\.0\.0\.1:24680/);
  assert.match(lines, /上手指南.*早晨开工/);
  assert.match(lines, /常用 Agent 的聊天框，请它设置日报或核对原有任务/);
  assert.doesNotMatch(lines, /12345|完成闭环/);
  assert.equal(humanResumeArgs(result), null);
});

test("ready human results show the verified WebUI URL and final doctor check", () => {
  const lines = humanResultLines({
    status: "ready",
    service: healthyService,
  }, { version: "1.6.0" }).join("\n");

  assert.match(lines, /http:\/\/127\.0\.0\.1:24680/);
  assert.match(lines, /上手指南.*早晨开工/);
  assert.match(lines, /zy-mail doctor --online/);
});

test("installer rechecks current state even when the interactive child exits non-zero", async () => {
  let reloads = 0;
  let rechecks = 0;
  let childCall;
  const resumed = await resumeAfterInteractiveAction({
    result: authenticationResult,
    wrapperPath: "/tmp/zy-mail",
    childOptions: { stdio: "inherit" },
    spawnImpl: (wrapperPath, args, options) => {
      childCall = { wrapperPath, args, options };
      return { status: 1, error: new Error("interrupted") };
    },
    reloadConfigImpl: () => { reloads += 1; },
    runInstallImpl: async () => {
      rechecks += 1;
      return { status: "ready", service: { health_url: "http://127.0.0.1:12345/api/health" } };
    },
  });

  assert.deepEqual(childCall.args, ["login"]);
  assert.equal(childCall.wrapperPath, "/tmp/zy-mail");
  assert.equal(reloads, 1);
  assert.equal(rechecks, 1);
  assert.equal(resumed.childResult.status, 1);
  assert.equal(resumed.result.status, "ready");
});

test("resumeAfterInteractiveAction chains across configuration and authentication phases automatically", async () => {
  const calls = [];
  const states = [
    authenticationResult,
    {
      status: "ready",
      service: { health_url: "http://127.0.0.1:12345/api/health" },
      skill: { dsh_plugin: { status: "installed", profiles: ["desktop"] } },
    },
  ];
  const resumed = await resumeAfterInteractiveAction({
    result: {
      status: "needs_user_action",
      phase: "configuration",
      next_actions: [{ code: "COMPLETE_ONBOARD", command: "zy-mail onboard --if-needed" }],
    },
    wrapperPath: "/tmp/zy-mail",
    childOptions: { stdio: "inherit" },
    spawnImpl: (_wrapperPath, args) => {
      calls.push(args);
      return { status: 0 };
    },
    reloadConfigImpl: () => {},
    runInstallImpl: async () => states.shift(),
  });

  assert.deepEqual(calls, [["onboard", "--if-needed"], ["login"]]);
  assert.equal(resumed.rechecked, true);
  assert.equal(resumed.result.status, "ready");

  const lines = humanResultLines(resumed.result, { version: "1.19.1" }).join("\n");
  assert.match(lines, /DSH 邮件插件已配置完成/);
  assert.match(lines, /请完全退出并重新打开，然后检查邮件入口/);
  assert.match(lines, /完全退出并重新打开，然后检查邮件入口/);
});

test("a stalled browser download says which download stalled and how to resume", () => {
  const text = humanResultLines({
    status: "needs_user_action",
    phase: "browser",
    browser: { status: "needs_user_action", code: "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED", message: "浏览器组件下载停滞超过 3 分钟（网络不可达或过慢），已停止等待" },
    next_actions: [{ code: "INSTALL_PLAYWRIGHT_CHROMIUM", command: "https://github.com/hrygo/Zy-Mail/releases/latest" }],
  }, { version: "1.18.19", platform: "linux" }).join("\n");

  assert.match(text, /浏览器组件还没准备好/);
  assert.match(text, /下载停滞超过 3 分钟/);
  assert.match(text, /请从 GitHub Releases 重新安装 Zy-Mail 原生安装包后重试/);
  assert.equal(text.match(/releases\/latest/g).length, 1);
});

test("a skipped login still says the program is installed", () => {
  // Reproduces the macOS run: every question answered, password left blank, the
  // login prompt declined. The summary fell through to a bare numbered list, so
  // the run never stated that the install itself had succeeded — the reader had
  // to infer it from the absence of an error.
  const text = humanResultLines({
    status: "needs_user_action",
    phase: "credentials",
    browser: { status: "installed", code: "BROWSER_READY" },
    next_actions: [],
  }, { version: "1.6.0", platform: "darwin" }).join("\n");

  assert.match(text, /Zy-Mail 1\.6\.0 的程序已安装，浏览器组件也已就绪/);
  assert.match(text, /还差邮箱密码与首次 2FA 登录/);
  assert.match(text, /完成闭环（按顺序执行）：/);
  // The state sentence is its own block; running the closure straight onto it
  // reads as a numbered list glued to the end of a sentence.
  assert.match(text, /登录，这两样都完成后 WebUI 才会显示邮件。\n\n完成闭环/);
});

test("the state sentence only claims the browser when the probe passed", () => {
  const text = humanResultLines({
    status: "needs_user_action",
    phase: "credentials",
    browser: { status: "needs_user_action", code: "PLAYWRIGHT_BROWSER_INSTALL_REQUIRED" },
    next_actions: [],
  }, { version: "1.6.0", platform: "darwin" }).join("\n");

  assert.match(text, /Zy-Mail 1\.6\.0 的程序已安装；/);
  assert.doesNotMatch(text, /浏览器组件也已就绪/);
});
