import assert from "node:assert/strict";
import test from "node:test";

import { checkWebuiHealth, runCompletionChecks } from "../src/doctor/completion.js";

const readyLocalReport = { status: "ready", checks: [] };
const disabledEnhancements = {
  watched: { senders: [], keywords: [] },
  obsidian: null,
  feishu: null,
  automation: null,
  webui: { port: 12345 },
};

function readyOptions(overrides = {}) {
  return {
    localReport: readyLocalReport,
    session: { sid: "sid-value", cookieString: "cookie-value" },
    pingImpl: async () => ({ ok: true, reason: "ok" }),
    webuiHealthImpl: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
    desktopAttachImpl: async () => null,
    serviceReadyImpl: () => ({ ok: true, registered: true, enabled: true, active: true }),
    skillReadyImpl: () => true,
    configImpl: disabledEnhancements,
    pathsImpl: {
      home: "/tmp/zymail-doctor-test-home",
      data: "/tmp/zymail-doctor-test-home/data",
      attachments: "/tmp/zymail-doctor-test-home/data/attachments",
    },
    policyStatusImpl: () => ({ status: "ready", available: true, policy_version: "1.0.0", expires_at: null }),
    profileStatusImpl: () => ({ status: "ready", available: true, profile_id: "test" }),
    now: () => new Date("2026-08-26T12:00:00+08:00"),
    ...overrides,
  };
}

test("completion is ready when baseline and mailbox pass and every enhancement is disabled", async () => {
  const report = await runCompletionChecks(readyOptions());

  assert.equal(report.overall, "ready");
  assert.equal(report.core_ready, true);
  assert.equal(report.enhancements_ready, true);
  assert.equal(report.baseline.status, "ready");
  assert.equal(report.mailbox.status, "ready");
  assert.equal(report.mailbox.checked_online, true);
  assert.deepEqual(
    report.enhancements.map((item) => [item.id, item.status]),
    [
      ["classification", "disabled"],
      ["obsidian", "disabled"],
      ["feishu", "disabled"],
      ["automation", "disabled"],
    ],
  );
  assert.deepEqual(report.next_actions, []);
});

test("Coremail authentication rejection has a login recovery action", async () => {
  const report = await runCompletionChecks(readyOptions({
    pingImpl: async () => ({ ok: false, reason: "api-rejected", code: "FA_SESSION_EXPIRED" }),
  }));

  assert.equal(report.overall, "needs_action");
  assert.equal(report.mailbox.status, "needs_action");
  assert.equal(report.mailbox.action, "zy-mail login");
  assert.equal(report.next_actions[0].code, "COMPLETE_2FA");
  assert.equal(report.next_actions[0].secret, true);
});

test("missing private policy is separate from core readiness and never becomes a login prompt", async () => {
  const report = await runCompletionChecks(readyOptions({
    policyStatusImpl: () => ({ status: "unavailable", available: false, policy_version: null, expires_at: null }),
  }));

  assert.equal(report.core_ready, true);
  assert.equal(report.policy_ready, false);
  assert.equal(report.send_ready, false);
  assert.equal(report.overall, "needs_action");
  assert.equal(report.phase, "policy");
  assert.equal(report.next_actions.some((item) => item.code === "INSTALL_INTERNAL_PROFILE_POLICY"), true);
  assert.equal(report.next_actions.some((item) => item.code === "COMPLETE_2FA"), false);
});

test("profile failure is reported as policy setup instead of connecting to a placeholder endpoint", async () => {
  let pinged = false;
  const report = await runCompletionChecks(readyOptions({
    profileStatusImpl: () => ({ status: "unavailable", available: false, profile_id: null }),
    pingImpl: async () => { pinged = true; return { ok: true, reason: "ok" }; },
  }));

  assert.equal(pinged, false);
  assert.equal(report.core_ready, false);
  assert.equal(report.policy_ready, true);
  assert.equal(report.send_ready, false);
  assert.equal(report.phase, "policy");
  assert.equal(report.next_actions[0].code, "INSTALL_INTERNAL_PROFILE_POLICY");
});

test("transient Coremail request failure remains unknown and never becomes an auth failure", async () => {
  const report = await runCompletionChecks(readyOptions({
    pingImpl: async () => ({ ok: false, reason: "request-error", errorMessage: "getaddrinfo ENOTFOUND" }),
  }));

  assert.equal(report.overall, "unknown");
  assert.equal(report.mailbox.status, "unknown");
  assert.equal(report.mailbox.action, "zy-mail doctor --online");
  assert.equal(report.next_actions[0].code, "RETRY_ONLINE_VERIFICATION");
  assert.equal(report.next_actions[0].secret, false);
});

test("baseline requires both the installed Skill and localhost WebUI health", async () => {
  const report = await runCompletionChecks(readyOptions({
    webuiHealthImpl: async () => ({ ok: false, error: "connection refused" }),
    skillReadyImpl: () => false,
  }));

  assert.equal(report.overall, "needs_action");
  assert.equal(report.core_ready, false);
  assert.equal(report.baseline.status, "needs_action");
  assert.deepEqual(
    report.baseline.checks.map((item) => [item.id, item.status]),
    [["skill.registration", "needs_action"], ["webui.service", "ready"], ["webui.health", "needs_action"]],
  );
});

test("a live App-managed WebUI satisfies the service check and health uses its authenticated port", async () => {
  let attachArgs;
  let healthArgs;
  const report = await runCompletionChecks(readyOptions({
    serviceReadyImpl: undefined,
    desktopAttachImpl: async (args) => {
      attachArgs = args;
      return { port: 43210, localApiToken: "local-test-token" };
    },
    webuiHealthImpl: async (args) => {
      healthArgs = args;
      return { ok: true, url: "http://127.0.0.1:43210/api/health" };
    },
  }));

  assert.equal(report.baseline.status, "ready");
  assert.equal(report.core_ready, true);
  assert.equal(report.baseline.checks.find(({ id }) => id === "webui.service").status, "ready");
  assert.match(report.baseline.checks.find(({ id }) => id === "webui.service").message, /App 内嵌服务/);
  assert.deepEqual(attachArgs, { dataDir: "/tmp/zymail-doctor-test-home/run" });
  assert.deepEqual(healthArgs, { port: 43210, localApiToken: "local-test-token" });
  assert.equal(JSON.stringify(report).includes("local-test-token"), false);
});

test("WebUI health check sends the desktop local token only as a request header", async () => {
  let request;
  const result = await checkWebuiHealth({
    port: 43210,
    localApiToken: "local-test-token",
    fetchImpl: async (url, init) => {
      request = { url, init };
      return { ok: true, json: async () => ({ status: "ok" }) };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(request.url, "http://127.0.0.1:43210/api/health");
  assert.equal(request.init.headers["x-coremail-local-token"], "local-test-token");
  assert.equal(request.url.includes("local-test-token"), false);
});

test("an incompatible local migration blocks completion and points to read-only diagnostics", async () => {
  const report = await runCompletionChecks(readyOptions({
    migrationState: {
      status: "checksum_mismatch",
      applied_ids: ["001-core-schema"],
      pending_ids: [],
      checksum_mismatch_ids: ["001-core-schema"],
      legacy_checksum_ids: [],
    },
  }));

  assert.equal(report.overall, "needs_action");
  assert.equal(report.core_ready, false);
  assert.deepEqual(report.baseline.checks.find((item) => item.id === "database.migrations"), {
    id: "database.migrations",
    status: "needs_action",
    message: "本地 SQLite migration checksum 需要复核",
    action: "zy-mail migrate --dry-run",
  });
  assert.equal(report.next_actions.some((item) => item.code === "INSPECT_MIGRATION_STATE"), true);
});

test("Windows baseline recovery points at the GitHub Release native installers", async () => {
  const report = await runCompletionChecks(readyOptions({
    platform: "win32",
    skillReadyImpl: () => false,
    serviceReadyImpl: () => ({ ok: false, registered: false, enabled: false, active: false }),
    webuiHealthImpl: async () => ({ ok: false, error: "connection refused" }),
  }));
  const releasePage = "https://github.com/hrygo/Zy-Mail/releases/latest";

  for (const id of ["skill.registration", "webui.service", "webui.health"]) {
    const action = report.baseline.checks.find((item) => item.id === id).action;
    assert.equal(action, releasePage);
    assert.doesNotMatch(action, /install\.sh|setup\.ps1/);
  }
  assert.equal(report.next_actions[0].command, releasePage);
});

test("baseline rejects a healthy port when the persistent service is not active", async () => {
  const report = await runCompletionChecks(readyOptions({
    serviceReadyImpl: () => ({ ok: false, manager: "systemd", registered: true, enabled: true, active: false }),
  }));
  assert.equal(report.core_ready, false);
  const service = report.baseline.checks.find((item) => item.id === "webui.service");
  assert.equal(service.status, "needs_action");
  assert.match(service.message, /已注册=true.*开机自启=true.*运行中=false/);
});

test("a fresh daily receipt without a patrol ID completes the selected enhancements", async () => {
  const commands = [];
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      watched: { senders: ["Alice"], keywords: ["预算"] },
      obsidian: { vaultPath: "/vault", emailDir: "/vault/3-Resources/邮件" },
      feishu: { cli: "/safe/lark-cli", userId: "ou_example", as: "user", chatId: "" },
      automation: {
        provider: "codex",
        dailyScheduleId: "daily-1",
        verifiedAt: "2026-08-20T09:00:00+08:00",
      },
      webui: { port: 12345 },
    },
    statImpl: () => ({ isDirectory: () => true }),
    accessImpl: () => {},
    resolveCliImpl: (value) => value,
    runCommandImpl: (command, args, options) => {
      commands.push({ command, args, options });
      return { status: 0, stdout: '{"authenticated":true}', stderr: "" };
    },
  }));

  assert.equal(report.overall, "ready");
  assert.deepEqual(
    report.enhancements.map((item) => [item.id, item.status]),
    [
      ["classification", "ready"],
      ["obsidian", "ready"],
      ["feishu", "ready"],
      ["automation", "external_ready"],
    ],
  );
  assert.deepEqual(commands[0].args, ["auth", "status", "--verify", "--json"]);
  assert.equal(commands[0].options.shell, undefined);
  assert.equal(commands[0].options.timeout, 10_000);
});

test("selected enhancements report exact recovery actions when local evidence is invalid", async () => {
  let commandRuns = 0;
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      watched: { senders: [], keywords: ["架构"] },
      obsidian: { vaultPath: "/vault", emailDir: "/outside" },
      feishu: { cli: "/tmp/not-lark", userId: "ou_example", as: "user", chatId: "" },
      automation: {
        provider: "codex",
        patrolScheduleId: "",
        dailyScheduleId: "daily-1",
        verifiedAt: "2026-06-01T09:00:00+08:00",
      },
      webui: { port: 12345 },
    },
    statImpl: () => ({ isDirectory: () => true }),
    accessImpl: () => {},
    resolveCliImpl: () => "/tmp/not-lark",
    runCommandImpl: () => { commandRuns += 1; return { status: 0 }; },
  }));

  const byId = new Map(report.enhancements.map((item) => [item.id, item]));
  assert.equal(report.overall, "needs_action");
  assert.equal(report.core_ready, true);
  assert.equal(report.enhancements_ready, false);
  assert.equal(byId.get("classification").status, "ready");
  assert.equal(byId.get("obsidian").status, "needs_action");
  assert.equal(byId.get("obsidian").action, "zy-mail onboard --enhancements");
  assert.equal(byId.get("feishu").status, "needs_action");
  assert.match(byId.get("feishu").message, /lark-cli/i);
  assert.equal(commandRuns, 0, "an unallowlisted executable must never run");
  assert.equal(byId.get("automation").status, "needs_action");
  assert.equal(report.next_actions.some((item) => item.code === "INSTALL_LARK_CLI"), true);
  assert.equal(report.next_actions.some((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT"), true);
});

test("missing lark-cli and missing lark authentication have distinct actions", async () => {
  const missingCli = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      feishu: { cli: "lark-cli", userId: "ou_example", as: "user", chatId: "" },
    },
    resolveCliImpl: () => null,
  }));
  assert.equal(missingCli.core_ready, true);
  assert.equal(missingCli.next_actions.some((item) => item.code === "INSTALL_LARK_CLI"), true);
  assert.equal(missingCli.next_actions.some((item) => item.code === "AUTHENTICATE_LARK_CLI"), false);

  const missingAuth = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      feishu: { cli: "lark-cli", userId: "ou_example", as: "user", chatId: "" },
    },
    resolveCliImpl: () => "/safe/lark-cli",
    runCommandImpl: () => ({ status: 1, stderr: "not authenticated" }),
  }));
  assert.equal(missingAuth.next_actions.some((item) => item.code === "AUTHENTICATE_LARK_CLI"), true);
});

test("Windows Feishu verification delegates .cmd execution to the safe platform runner", async () => {
  let invocation;
  const report = await runCompletionChecks(readyOptions({
    platform: "win32",
    configImpl: {
      ...disabledEnhancements,
      feishu: { cli: "lark-cli.cmd", userId: "ou_example", as: "user", chatId: "" },
    },
    resolveCliImpl: (value) => value,
    runCommandImpl: (command, args, options) => {
      invocation = { command, args, options };
      return { status: 0, stdout: "{}" };
    },
  }));

  assert.equal(report.enhancements.find((item) => item.id === "feishu").status, "ready");
  assert.equal(invocation.command, "lark-cli.cmd");
  assert.deepEqual(invocation.args, ["auth", "status", "--verify", "--json"]);
  assert.equal(invocation.options.platform, "win32");
  assert.equal(invocation.options.shell, undefined);
});

test("automation receipt older than 30 days requires external re-verification", async () => {
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      automation: {
        provider: "codex",
        patrolScheduleId: "patrol-1",
        dailyScheduleId: "daily-1",
        verifiedAt: "2026-07-01T09:00:00+08:00",
      },
    },
  }));

  const automation = report.enhancements.find((item) => item.id === "automation");
  assert.equal(report.overall, "needs_action");
  assert.equal(automation.status, "needs_action");
  assert.match(automation.message, /30/);
  const handoff = report.next_actions.find((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT");
  assert.equal(handoff.command, automation.action);
  assert.match(handoff.command, /核对我原有的晨间日报定时任务/);
  assert.match(handoff.command, /保留现有的重复规则、时间和时区/);
  assert.doesNotMatch(handoff.command, /8 点|创建/);
});

test("a legacy patrol ID does not satisfy the daily automation receipt", async () => {
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      automation: {
        enabled: true,
        provider: "codex",
        patrolScheduleId: "patrol-1",
        dailyScheduleId: "",
        verifiedAt: "2026-08-26T12:00:00+08:00",
      },
    },
  }));

  const automation = report.enhancements.find((item) => item.id === "automation");
  assert.equal(report.overall, "needs_action");
  assert.equal(automation.status, "needs_action");
  const handoff = report.next_actions.find((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT");
  assert.match(handoff.command, /Agent，在聊天框里发一条消息/);
  assert.match(handoff.command, /帮我设置晨间日报定时任务/);
  assert.doesNotMatch(handoff.command, /巡逻|Codex/i);
  assert.equal(handoff.skill_reference, "references/automation-handoff.md");
});

test("an explicit automation opt-out is complete even when legacy receipt text remains", async () => {
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      automation: {
        enabled: false,
        provider: "codex",
        patrolScheduleId: "patrol-1",
        dailyScheduleId: "daily-1",
        verifiedAt: "2026-08-20T09:00:00+08:00",
      },
    },
  }));

  const automation = report.enhancements.find((item) => item.id === "automation");
  assert.equal(report.overall, "ready");
  assert.equal(automation.status, "disabled");
});

test("Feishu auth command errors become actionable without leaking process details", async () => {
  const report = await runCompletionChecks(readyOptions({
    configImpl: {
      ...disabledEnhancements,
      feishu: { cli: "/safe/lark-cli", userId: "ou_example", as: "user", chatId: "" },
    },
    resolveCliImpl: (value) => value,
    runCommandImpl: () => { throw new Error("token=must-not-leak"); },
  }));

  const feishu = report.enhancements.find((item) => item.id === "feishu");
  assert.equal(feishu.status, "needs_action");
  assert.equal(JSON.stringify(report).includes("must-not-leak"), false);
});

test("online browser authentication needs a verified session and a native service with no credential probe", async () => {
  const localReport = { authentication_mode: "browser", status: "degraded", checks: [
    { id: "session.file", required: true, status: "stale" },
    { id: "configuration.identity", required: true, status: "healthy" },
    { id: "credentials.backend", required: false, status: "needs_action" },
  ] };
  const ready = await runCompletionChecks(readyOptions({ localReport }));
  assert.equal(ready.overall, "ready");
  const disabled = await runCompletionChecks(readyOptions({
    localReport, serviceReadyImpl: () => ({ ok: true, registered: true, enabled: false, active: true }),
  }));
  assert.equal(disabled.overall, "needs_action");
  assert.equal(disabled.baseline.checks.find(({ id }) => id === "webui.service").status, "needs_action");
  const expired = await runCompletionChecks(readyOptions({
    localReport, pingImpl: async () => ({ ok: false, reason: "api-rejected" }),
  }));
  assert.equal(expired.phase, "authentication");
  assert.equal(expired.next_actions[0].command, "zy-mail login --browser-only");
  assert.equal(expired.next_actions[0].secret, false);

  const unconfigured = await runCompletionChecks(readyOptions({
    localReport: { ...localReport, checks: [
      { id: "configuration.identity", required: true, status: "needs_action" },
    ] },
    pingImpl: assert.fail,
  }));
  assert.equal(unconfigured.phase, "configuration");
  assert.equal(unconfigured.mailbox.checked_online, false);
  assert.deepEqual(unconfigured.next_actions.map(({ code }) => code), ["CONFIG_REQUIRED"]);
});
