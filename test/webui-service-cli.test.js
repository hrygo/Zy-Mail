import assert from "node:assert/strict";
import test from "node:test";

import {
  formatWebuiServiceResult,
  manageWebuiService,
} from "../src/cli/webui-service.js";

const servicePaths = {
  appRoot: "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app",
  wrapperPath: "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd",
  zymailHome: "C:\\Users\\tester\\.zymail",
  localAppData: "C:\\Users\\tester\\AppData\\Local",
  appData: "C:\\Users\\tester\\AppData\\Roaming",
};

test("WebUI service start returns a healthy URL and uses the configured service paths", async () => {
  let received;
  const result = await manageWebuiService({
    operation: "start",
    platform: "win32",
    home: "C:\\Users\\tester",
    localAppData: servicePaths.localAppData,
    appData: servicePaths.appData,
    zymailHome: servicePaths.zymailHome,
    installImpl: async (definition) => {
      received = definition;
      return {
        ok: true,
        manager: "task-scheduler",
        registered: true,
        enabled: true,
        active: true,
        healthy: true,
        health_url: "http://127.0.0.1:12345/api/health",
      };
    },
  });

  assert.equal(received.paths.appRoot, servicePaths.appRoot);
  assert.equal(received.port, 12345);
  assert.equal(result.service.healthy, true);
  assert.equal(result.url, "http://127.0.0.1:12345");
  // `state` stays the machine token the JSON reports; the human line spells it
  // out, because a kebab-case identifier as the first word of a Chinese
  // sentence reads like a stack trace.
  assert.equal(result.state, "running");
  assert.match(formatWebuiServiceResult(result), /后台服务：运行中/);
  assert.doesNotMatch(formatWebuiServiceResult(result), /manager=|registered=|healthy=/);
  assert.match(formatWebuiServiceResult(result), /127\.0\.0\.1:12345/);
});

test("WebUI service status combines Task Scheduler state with localhost health", async () => {
  const result = await manageWebuiService({
    operation: "status",
    platform: "win32",
    home: "C:\\Users\\tester",
    localAppData: servicePaths.localAppData,
    appData: servicePaths.appData,
    zymailHome: servicePaths.zymailHome,
    statusImpl: () => ({
      ok: true,
      manager: "task-scheduler",
      registered: true,
      enabled: true,
      active: true,
    }),
    healthImpl: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });

  assert.equal(result.service.healthy, true);
  assert.equal(result.health.ok, true);
  assert.equal(result.url, "http://127.0.0.1:12345");
});

test("WebUI service status preserves health failure diagnostics", async () => {
  const result = await manageWebuiService({
    operation: "status",
    platform: "win32",
    home: "C:\\Users\\tester",
    zymailHome: servicePaths.zymailHome,
    statusImpl: () => ({
      ok: true,
      manager: "task-scheduler",
      registered: true,
      enabled: true,
      active: true,
    }),
    healthImpl: async () => ({ ok: false, error: "connection refused" }),
  });

  assert.equal(result.service.ok, false);
  assert.equal(result.service.error, "connection refused");
  assert.match(formatWebuiServiceResult(result), /connection refused/);
});

test("WebUI service stop and uninstall expose the operation result without touching user data", async () => {
  const calls = [];
  const options = {
    operation: "stop",
    platform: "win32",
    home: "C:\\Users\\tester",
    localAppData: servicePaths.localAppData,
    appData: servicePaths.appData,
    zymailHome: servicePaths.zymailHome,
    stopImpl: async (definition) => {
      calls.push(["stop", definition.paths]);
      return { ok: true, manager: "task-scheduler", registered: true, enabled: true, active: false, healthy: false };
    },
  };
  const stopped = await manageWebuiService(options);
  const removed = await manageWebuiService({
    ...options,
    operation: "uninstall",
    uninstallImpl: async (definition) => {
      calls.push(["uninstall", definition.paths]);
      return { ok: true, manager: "task-scheduler" };
    },
  });

  assert.equal(stopped.service.active, false);
  assert.equal(removed.service.manager, "task-scheduler");
  assert.deepEqual(calls.map(([operation]) => operation), ["stop", "uninstall"]);
});

test("a running job owned by another data directory is not reported as this profile's service", async () => {
  // Reproduces the macOS acceptance run: launchd keeps the fixed label
  // com.zymail.webui, so the isolated profile saw active=true while having no
  // definition of its own. It printed "not-installed" beside "active=true" and
  // then advertised an address that served the other profile.
  const result = await manageWebuiService({
    operation: "status",
    platform: "darwin",
    home: "/Users/tester",
    zymailHome: "/tmp/accept/.zymail",
    statusImpl: () => ({ ok: false, manager: "launchd", registered: false, enabled: false, active: true }),
    healthImpl: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });
  const text = formatWebuiServiceResult(result);

  assert.equal(result.state, "other-profile");
  assert.equal(result.service.healthy, false);
  assert.doesNotMatch(text, /访问地址/);
  assert.match(text, /后台服务：被另一个配置目录占用/);
  assert.match(text, /zy-mail webui start/);
});

test("a profile that never registered the service does not show the health probe's excuse", async () => {
  // Reproduces the Kylin run: the first install stopped at onboarding, so no
  // unit was registered. `webui status` still printed
  // "错误：WebUI service is not active", which reads like a broken install.
  const result = await manageWebuiService({
    operation: "status",
    platform: "linux",
    home: "/home/tester",
    zymailHome: "/tmp/accept/zymail",
    statusImpl: () => ({ ok: false, manager: "systemd", registered: false, enabled: false, active: false }),
  });
  const text = formatWebuiServiceResult(result);

  assert.equal(result.state, "not-installed");
  assert.equal(result.service.error, null);
  assert.doesNotMatch(text, /错误/);
});

test("webui status speaks in states, not identifiers", () => {
  // The Linux acceptance run printed "WebUI 后台服务：not-installed" followed by
  // "manager=systemd registered=false ...". Both are machine tokens; a reader
  // who has just installed the program needs to know it is installed and only
  // the background service is missing.
  const text = formatWebuiServiceResult({
    operation: "status",
    state: "not-installed",
    url: "http://127.0.0.1:12345",
    service: { manager: "systemd", registered: false, enabled: false, active: false, healthy: false },
  });

  assert.match(text, /后台服务：当前配置目录未注册/);
  assert.match(text, /重新运行安装器会完成注册/);
  assert.doesNotMatch(text, /not-installed|manager=|registered=|访问地址/);
});

test("a registered service that is not running says how to start it", () => {
  const text = formatWebuiServiceResult({
    operation: "status",
    state: "stopped",
    url: "http://127.0.0.1:12345",
    service: { manager: "launchd", registered: true, enabled: true, active: false, healthy: false },
  });

  assert.match(text, /后台服务：已安装，当前未运行/);
  assert.match(text, /zy-mail webui start/);
  // No address: nothing is listening, and offering one sends the reader to a
  // connection error.
  assert.doesNotMatch(text, /访问地址/);
});
