import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { config } from "../src/config.js";
import { waitForWebuiHealth } from "../src/install/health.js";
import {
  buildServiceDefinition,
  buildWindowsServiceRunner,
  inspectWebuiService,
  installWebuiService,
  removeWebuiService,
  stopWebuiService,
  windowsComInspectScript,
} from "../src/platform/services/webui-service.js";
import { probeServiceManager as probeWindowsServiceManager } from "../src/platform/services/task-scheduler.js";

let previousProfileTestMode;
test.before(() => {
  previousProfileTestMode = process.env.ZYMAIL_PROFILE_TEST;
  process.env.ZYMAIL_PROFILE_TEST = "1";
});
test.after(() => {
  if (previousProfileTestMode === undefined) delete process.env.ZYMAIL_PROFILE_TEST;
  else process.env.ZYMAIL_PROFILE_TEST = previousProfileTestMode;
});

test("Windows service-manager probing checks the ScheduledTasks command without requiring an installed task", () => {
  const calls = [];
  const result = probeWindowsServiceManager({
    runCommand: (command, args) => {
      calls.push([command, ...args]);
      return { ok: true, status: 0 };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].at(-1), /Get-Command Get-ScheduledTask/);
  assert.doesNotMatch(calls[0].at(-1), /ZyMail-WebUI/);
});

test("service definitions invoke only the stable wrapper", () => {
  const paths = {
    wrapperPath: "/home/tester/.local/bin/zy-mail",
    zymailHome: "/home/tester/.zymail",
  };

  const launchd = buildServiceDefinition({ platform: "darwin", home: "/home/tester", paths });
  const systemd = buildServiceDefinition({ platform: "linux", home: "/home/tester", paths });

  assert.match(launchd, /\/home\/tester\/\.local\/bin\/zy-mail/);
  assert.match(launchd, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(systemd, /KillMode=process/);
  assert.match(systemd, /ExecStart="\/home\/tester\/\.local\/bin\/zy-mail" webui --no-open/);
  // systemd does not strip quotes from `WorkingDirectory=`; a quoted value is
  // read as a relative path and rejects the whole unit with "bad unit file
  // setting", so WebUI could never start on Linux.
  assert.match(systemd, /^WorkingDirectory=\/home\/tester$/m);
  assert.doesNotMatch(systemd, /WorkingDirectory="/);
  assert.doesNotMatch(`${launchd}\n${systemd}`, /\/usr\/local\/bin\/zy-mail/);
});

test("POSIX service definitions expose the verified Node and stable wrapper directories", () => {
  const paths = {
    wrapperPath: "/home/tester/.local/bin/zy-mail",
    zymailHome: "/home/tester/.zymail",
  };
  const nodePath = "/opt/homebrew/Cellar/node/26.9.0/bin/node";
  const launchd = buildServiceDefinition({ platform: "darwin", home: "/home/tester", paths, nodePath });
  const systemd = buildServiceDefinition({ platform: "linux", home: "/home/tester", paths, nodePath });

  assert.match(launchd, /<key>PATH<\/key><string>\/opt\/homebrew\/Cellar\/node\/26\.9\.0\/bin:\/home\/tester\/\.local\/bin:/);
  assert.match(systemd, /Environment=PATH="\/opt\/homebrew\/Cellar\/node\/26\.9\.0\/bin:\/home\/tester\/\.local\/bin:/);
});

test("POSIX service definitions use target path rules on every host", () => {
  const paths = {
    wrapperPath: String.raw`/home/tester/bin/zy\mail`,
    zymailHome: "/home/tester/.zymail",
  };
  const nodePath = String.raw`/opt/node/bin/no\de`;
  const launchd = buildServiceDefinition({ platform: "darwin", home: "/home/tester", paths, nodePath });
  const systemd = buildServiceDefinition({ platform: "linux", home: "/home/tester", paths, nodePath });

  assert.match(launchd, /<key>PATH<\/key><string>\/opt\/node\/bin:\/home\/tester\/bin:/);
  assert.match(systemd, /Environment=PATH="\/opt\/node\/bin:\/home\/tester\/bin:/);
  assert.match(launchd, /<key>StandardOutPath<\/key><string>\/home\/tester\/\.zymail\/data\/webui\.log<\/string>/);
  assert.match(launchd, /<key>StandardErrorPath<\/key><string>\/home\/tester\/\.zymail\/data\/webui\.log<\/string>/);
  assert.match(systemd, /StandardOutput=append:\/home\/tester\/\.zymail\/data\/webui\.log/);
  assert.match(systemd, /StandardError=append:\/home\/tester\/\.zymail\/data\/webui\.log/);
});

test("service definitions reject control characters in environment-derived paths", () => {
  assert.throws(() => buildServiceDefinition({
    platform: "linux",
    home: "/home/tester",
    paths: { wrapperPath: "/home/tester/.local/bin/zy-mail", zymailHome: "/tmp/mail\nExecStart=/bin/evil" },
  }), /control characters/i);
});

test("a registered service must pass health checks on the configured workbench port", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const rawConfig = config._raw;
  const previousWebui = rawConfig.webui;
  rawConfig.webui = { ...previousWebui, port: 43217 };
  t.after(() => {
    rawConfig.webui = previousWebui;
    rmSync(home, { recursive: true, force: true });
  });
  const commands = [];
  let printAttempts = 0;
  let healthPort;
  const paths = {
    wrapperPath: join(home, ".local", "bin", "zy-mail"),
    zymailHome: join(home, ".zymail"),
  };

  const result = await installWebuiService({
    platform: "darwin",
    home,
    paths,
    runCommand: (command, args) => {
      commands.push([command, ...args]);
      if (command === "launchctl" && args[0] === "print") {
        printAttempts += 1;
        return { ok: printAttempts !== 2 };
      }
      return { ok: true };
    },
    sleep: async () => {},
    healthCheck: async ({ port }) => {
      healthPort = port;
      return { ok: false, code: "SERVICE_HEALTH_FAILED", error: "connection refused" };
    },
  });

  assert.equal(healthPort, 43217);
  assert.equal(result.ok, false);
  assert.equal(result.code, "SERVICE_HEALTH_FAILED");
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, true);
  assert.equal(result.healthy, false);
  assert.match(result.log_path, /webui\.log$/);
  assert(commands.some(([command]) => command === "launchctl"));
  assert.equal(printAttempts, 3);
  const definition = readFileSync(join(home, "Library", "LaunchAgents", "com.zymail.webui.plist"), "utf8");
  assert.equal(definition.includes(paths.wrapperPath), true);
});

test("launchd bootstrap is blocked while the old service remains loaded", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const commands = [];
  const result = await installWebuiService({
    platform: "darwin",
    home,
    paths: { wrapperPath: join(home, ".local/bin/zy-mail"), zymailHome: join(home, ".zymail") },
    runCommand: (command, args) => {
      commands.push([command, ...args]);
      return { ok: true };
    },
    unloadAttempts: 2,
    sleep: async () => {},
  });
  assert.equal(result.code, "SERVICE_REGISTRATION_FAILED");
  assert.equal(commands.some(([, action]) => action === "bootstrap"), false);
});

test("a healthy Linux service returns an accepted result", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const paths = {
    wrapperPath: join(home, ".local", "bin", "zy-mail"),
    zymailHome: join(home, ".zymail"),
  };

  const result = await installWebuiService({
    platform: "linux",
    home,
    paths,
    commandExists: () => true,
    runCommand: () => ({ ok: true }),
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.manager, "systemd");
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, true);
  assert.equal(result.healthy, true);
  assert.equal(result.health_url, "http://127.0.0.1:12345/api/health");
});

test("macOS migrates a uniquely matching legacy service when no identity receipt exists", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-legacy-macos-"));
  const paths = {
    wrapperPath: join(home, ".local", "bin", "zy-mail"),
    zymailHome: join(home, ".zymail"),
  };
  const legacyName = "legacy.example.webui";
  const definitionDir = join(home, "Library", "LaunchAgents");
  const legacyPath = join(definitionDir, `${legacyName}.plist`);
  mkdirSync(definitionDir, { recursive: true });
  writeFileSync(legacyPath, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${legacyName}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${paths.wrapperPath}</string>
        <string>webui</string>
        <string>--no-open</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${home}</string>
    <key>StandardOutPath</key>
    <string>${join(paths.zymailHome, "data", "webui.log")}</string>
    <key>StandardErrorPath</key>
    <string>${join(paths.zymailHome, "data", "webui.log")}</string>
</dict>
</plist>
`);
  const commands = [];
  let bootstrapped = false;

  try {
    const result = await installWebuiService({
      platform: "darwin",
      home,
      paths,
      runCommand: (command, args) => {
        commands.push([command, ...args]);
        if (args[0] === "bootstrap") bootstrapped = true;
        if (args[0] === "print") return { ok: bootstrapped };
        return { ok: true };
      },
      sleep: async () => {},
      healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
    });

    assert.equal(result.ok, true);
    assert.equal(existsSync(legacyPath), false);
    assert(commands.some(([command, action, target]) => command === "launchctl" && action === "bootout" && target.endsWith(`/${legacyName}`)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Linux migrates a uniquely matching legacy service when no identity receipt exists", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-legacy-linux-"));
  const paths = {
    wrapperPath: join(home, ".local", "bin", "zy-mail"),
    zymailHome: join(home, ".zymail"),
  };
  const legacyName = "legacy.example.webui";
  const definitionDir = join(home, ".config", "systemd", "user");
  const legacyPath = join(definitionDir, `${legacyName}.service`);
  const unrelatedPath = join(definitionDir, "unrelated.service");
  mkdirSync(definitionDir, { recursive: true });
  writeFileSync(legacyPath, buildServiceDefinition({ platform: "linux", home, paths, serviceName: legacyName }));
  writeFileSync(unrelatedPath, "[Service]\nExecStart=/usr/bin/true\n");
  const commands = [];

  try {
    const result = await installWebuiService({
      platform: "linux",
      home,
      paths,
      commandExists: () => true,
      runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
      healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
    });

    assert.equal(result.ok, true);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(existsSync(unrelatedPath), true);
    assert(commands.some(([command, scope, action, name]) => command === "systemctl" && scope === "--user" && action === "stop" && name === legacyName));
    assert(commands.some(([command, scope, action, name]) => command === "systemctl" && scope === "--user" && action === "disable" && name === legacyName));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("receipt-less legacy service discovery fails closed when multiple definitions match", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-legacy-ambiguous-"));
  const paths = {
    wrapperPath: join(home, ".local", "bin", "zy-mail"),
    zymailHome: join(home, ".zymail"),
  };
  const definitionDir = join(home, ".config", "systemd", "user");
  mkdirSync(definitionDir, { recursive: true });
  for (const name of ["legacy-one.example.webui", "legacy-two.example.webui"]) {
    writeFileSync(join(definitionDir, `${name}.service`), buildServiceDefinition({ platform: "linux", home, paths, serviceName: name }));
  }
  const commands = [];

  try {
    const result = await installWebuiService({
      platform: "linux",
      home,
      paths,
      commandExists: () => true,
      runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "SERVICE_MIGRATION_AMBIGUOUS");
    assert.equal(commands.length, 0);
    assert.equal(existsSync(join(definitionDir, "legacy-one.example.webui.service")), true);
    assert.equal(existsSync(join(definitionDir, "legacy-two.example.webui.service")), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Linux requires a persistent user systemd manager instead of detached fallback", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  let backgroundStarts = 0;
  const result = await installWebuiService({
    platform: "linux",
    home,
    paths: { wrapperPath: join(home, ".local/bin/zy-mail"), zymailHome: join(home, ".zymail") },
    commandExists: () => true,
    runCommand: (_command, args) => ({ ok: args[1] !== "show-environment" }),
    startBackground: () => { backgroundStarts += 1; return { ok: true }; },
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.manager, "systemd");
  assert.equal(result.code, "SERVICE_MANAGER_REQUIRED");
  assert.equal(result.registered, false);
  assert.equal(backgroundStarts, 0);
});

test("systemd enabled and active state are both required before health", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  let healthChecks = 0;
  const result = await installWebuiService({
    platform: "linux",
    home,
    paths: { wrapperPath: join(home, ".local/bin/zy-mail"), zymailHome: join(home, ".zymail") },
    commandExists: () => true,
    runCommand: (_command, args) => ({ ok: args[1] !== "is-active" }),
    healthCheck: async () => { healthChecks += 1; return { ok: true }; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "SERVICE_REGISTRATION_FAILED");
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, false);
  assert.equal(healthChecks, 0);
});

test("Windows Task Scheduler is read back as registered, enabled, active and healthy", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const commands = [];
  const result = await installWebuiService({
    platform: "win32",
    home,
    paths: {
      wrapperPath: join(home, "bin", "zy-mail.cmd"),
      zymailHome: join(home, ".zymail"),
      appRoot: join(home, "ZyMail", "app"),
    },
    runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.manager, "task-scheduler");
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, true);
  assert.equal(result.healthy, true);
  assert.equal(commands.filter((command) => command.includes("-Command")).length, 3);
});

test("Windows Task Scheduler waits for the started task to become Running", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  let activeChecks = 0;
  const result = await installWebuiService({
    platform: "win32",
    home,
    paths: {
      wrapperPath: join(home, "bin", "zy-mail.cmd"),
      zymailHome: join(home, ".zymail"),
      appRoot: join(home, "ZyMail", "app"),
    },
    runCommand: (_command, args) => {
      const script = args.at(-1) || "";
      if (script.includes("State -eq 'Running'")) {
        activeChecks += 1;
        return { ok: activeChecks >= 2 };
      }
      return { ok: true };
    },
    sleep: async () => {},
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });
  assert.equal(result.ok, true);
  assert.equal(activeChecks, 2);
});

test("Windows AllSigned keeps approved script bytes and the existing task runner path", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-signed-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = {
    wrapperPath: join(home, "bin", "zy-mail.cmd"),
    zymailHome: join(home, ".zymail"),
    appRoot: join(home, "ZyMail", "app"),
  };
  const powerShell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const registration = Buffer.from("# registration fixture\r\n# SIG # signature\r\n");
  const runner = Buffer.from("\uFEFF# runner fixture\r\n# SIG # signature\r\n");
  const calls = [];
  const result = await installWebuiService({
    platform: "win32", home, paths, readWindowsSignedService: () => ({ powerShell, registration, runner }),
    runCommand: (command, args) => {
      calls.push([command, args]);
      if (args.includes("-File")) {
        assert.equal(command, powerShell);
        assert.equal(args[args.indexOf("-ExecutionPolicy") + 1], "AllSigned");
        assert.equal(args.at(-1), join(paths.appRoot, "webui-service.ps1"));
        assert.deepEqual(readFileSync(join(paths.appRoot, "webui-service.ps1")), registration);
        assert.deepEqual(readFileSync(join(paths.appRoot, "webui-runner.ps1")), runner);
        assert.equal(JSON.parse(readFileSync(join(paths.appRoot, "webui-service.json"))).node_path, process.execPath);
      }
      return { ok: true };
    },
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.runner_path, join(paths.appRoot, "webui-runner.ps1"));
  assert.match(calls[0][1].at(-1), /Stop-ZyMailTask \$taskName/u);
  assert.match(calls[0][1].at(-1), /webui-runner\.ps1/u);
  assert.equal(calls.some(([, args]) => args.includes("Bypass")), false);
});

test("Windows AllSigned refuses absent approved inputs or a runner it cannot stop", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-signed-service-reject-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const appRoot = join(home, "ZyMail", "app");
  const options = {
    platform: "win32", home, paths: { appRoot, wrapperPath: join(home, "bin", "zy-mail.cmd"), zymailHome: join(home, ".zymail") },
    healthCheck: assert.fail,
  };
  const missing = await installWebuiService({
    ...options, readWindowsSignedService: () => { throw new Error("Unavailable"); }, runCommand: assert.fail,
  });
  assert.equal(missing.code, "SERVICE_REGISTRATION_FAILED");
  assert.equal(existsSync(join(appRoot, "webui-service.ps1")), false);

  const stopped = await installWebuiService({
    ...options, readWindowsSignedService: () => ({ powerShell: "powershell.exe", runner: Buffer.from("fixture"), registration: Buffer.from("fixture") }),
    runCommand: (_command, args) => {
      assert.ok(args.includes("-Command"));
      assert.ok(!args.includes("-File"));
      return { ok: false, error: "Could not stop" };
    },
  });
  assert.equal(stopped.error, "Could not stop");
  assert.equal(existsSync(join(appRoot, "webui-runner.ps1")), false);
});

test("Windows service stop stops the task but keeps its registration", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const calls = [];
  let running = true;
  const result = await stopWebuiService({
    platform: "win32",
    home,
    paths: {
      wrapperPath: join(home, "bin", "zy-mail.cmd"),
      zymailHome: join(home, ".zymail"),
      appRoot: join(home, "ZyMail", "app"),
    },
    runCommand: (_command, args) => {
      const script = args.at(-1) || "";
      calls.push(script);
      if (script.includes("Stop-ScheduledTask")) {
        running = false;
        return { ok: true };
      }
      if (script.includes("State -in @('Running', 'Queued')")) return { ok: running };
      if (script.includes("$task")) return { ok: true };
      return { ok: true };
    },
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.active, false);
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert(calls.some((script) => script.includes("Stop-ScheduledTask")));
  assert(calls.some((script) => script.includes("State -in @('Running', 'Queued')")));
  assert.equal(calls.some((script) => script.includes("Unregister-ScheduledTask")), false);
});

test("Windows Task Scheduler allows the documented slow-start window", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  let activeChecks = 0;
  const result = await installWebuiService({
    platform: "win32",
    home,
    paths: {
      wrapperPath: join(home, "bin", "zy-mail.cmd"),
      zymailHome: join(home, ".zymail"),
      appRoot: join(home, "ZyMail", "app"),
    },
    runCommand: (_command, args) => {
      const script = args.at(-1) || "";
      if (script.includes("State -eq 'Running'")) {
        activeChecks += 1;
        return { ok: activeChecks >= 25 };
      }
      return { ok: true };
    },
    sleep: async () => {},
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });

  assert.equal(result.ok, true);
  assert.equal(activeChecks, 25);
});

test("Windows COM inspection returns a running task without the cmdlet fallback", () => {
  const commands = [];
  const result = inspectWebuiService({
    platform: "win32",
    paths: { appRoot: join(tmpdir(), "zymail-service-app") },
    runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
    windowsComInspectCommand: () => ({
      ok: true,
      stdout: '{"registered":true,"enabled":true,"active":true}',
    }),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    { registered: result.registered, enabled: result.enabled, active: result.active },
    { registered: true, enabled: true, active: true },
  );
  assert.equal(commands.length, 0);
});

test("Windows COM inspection reports a missing task without the cmdlet fallback", () => {
  const commands = [];
  const result = inspectWebuiService({
    platform: "win32",
    paths: { appRoot: join(tmpdir(), "zymail-service-app") },
    runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
    windowsComInspectCommand: () => ({
      ok: true,
      stdout: '{"registered":false,"enabled":false,"active":false}',
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.registered, false);
  assert.equal(result.enabled, false);
  assert.equal(result.active, false);
  assert.equal(commands.length, 0);
});

test("corrupt Windows COM JSON falls back to the ScheduledTasks cmdlets", () => {
  let fallbackCommands = 0;
  const result = inspectWebuiService({
    platform: "win32",
    paths: { appRoot: join(tmpdir(), "zymail-service-app") },
    runCommand: () => { fallbackCommands += 1; return { ok: true }; },
    windowsComInspectCommand: () => ({ ok: true, stdout: '{"registered":true' }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.registered, true);
  assert.equal(fallbackCommands, 3);
});

test("a timed-out Windows COM probe falls back to the ScheduledTasks cmdlets", () => {
  let fallbackCommands = 0;
  const result = inspectWebuiService({
    platform: "win32",
    paths: { appRoot: join(tmpdir(), "zymail-service-app") },
    runCommand: () => { fallbackCommands += 1; return { ok: true }; },
    windowsComInspectCommand: () => ({ ok: false, status: null, error: "spawnSync powershell.exe ETIMEDOUT" }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.registered, true);
  assert.equal(fallbackCommands, 3);
});

test("Windows COM inspection must only hide a task-not-found error", () => {
  const script = windowsComInspectScript();
  assert.match(script, /HResult -eq -2147024894/);
  assert.match(script, /0x80070002/);
  assert.match(script, /if \(-not \$missing\) \{ throw \}/);
});

test("Windows installation reads COM state instead of issuing fallback commands", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const commands = [];
  const result = await installWebuiService({
    platform: "win32",
    home,
    paths: {
      wrapperPath: join(home, "bin", "zy-mail.cmd"),
      zymailHome: join(home, ".zymail"),
      appRoot: join(home, "ZyMail", "app"),
    },
    runCommand: (command, args) => { commands.push([command, ...args]); return { ok: true }; },
    windowsComInspectCommand: () => ({
      ok: true,
      stdout: '{"registered":true,"enabled":true,"active":true}',
    }),
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });

  assert.equal(result.ok, true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].includes("-File"), true);
});

test("Windows service uses a literal runner file, carries its environment, and replaces an old task", () => {
  const paths = {
    appRoot: "C:\\Users\\O'Neil\\AppData\\Local\\ZyMail\\app",
    currentLink: "C:\\Users\\O'Neil\\AppData\\Local\\ZyMail\\app\\current",
    wrapperPath: "C:\\Users\\O'Neil\\AppData\\Roaming\\npm\\zy-mail.cmd",
    zymailHome: "C:\\Users\\O'Neil\\Zy Mail\\.zymail",
  };
  const definition = buildServiceDefinition({
    platform: "win32",
    home: "C:\\Users\\O'Neil",
    paths,
  });
  const runner = buildWindowsServiceRunner({
    home: "C:\\Users\\O'Neil",
    paths,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    playwrightBrowsersPath: "C:\\Users\\O'Neil\\Browsers & Cache",
  });

  assert.match(runner, /\$env:HOME/);
  assert.match(runner, /\$env:USERPROFILE/);
  assert.match(runner, /\$env:LOCALAPPDATA/);
  assert.match(runner, /\$env:APPDATA/);
  assert.match(runner, /\$env:PLAYWRIGHT_BROWSERS_PATH/);
  assert.match(runner, /Asia\/Shanghai/);
  assert.match(runner, /O''Neil/);
  assert.match(runner, /webui\.log/);
  assert.match(runner, /node\.exe'/);
  assert.match(runner, /current\\node_modules\\zymail\\bin\\zy-mail\.js'/);
  assert.match(runner, /webui --no-open/);
  assert.match(runner, /Add-Content/);
  assert.doesNotMatch(runner, /&[^\n]+zy-mail\.cmd/);
  const nativeContinue = runner.indexOf("$ErrorActionPreference = 'Continue'");
  const nodeInvocation = runner.indexOf("& 'C:\\Program Files\\nodejs\\node.exe'");
  const preferenceRestore = runner.indexOf("$ErrorActionPreference = $previousErrorActionPreference");
  assert(nativeContinue >= 0, "native stderr must not terminate the Windows service runner");
  assert(nodeInvocation > nativeContinue, "the relaxed error preference must precede the Node process");
  assert(preferenceRestore > nodeInvocation, "the strict error preference must be restored after Node exits");
  assert.match(definition, /Stop-ScheduledTask/);
  assert.match(definition, /Start-Sleep -Milliseconds/);
  assert.match(definition, /\$native\.SafeHandle[\s\S]+\$current\.CreationDate[\s\S]+\$native\.Kill\(\)[\s\S]+\$native\.WaitForExit\(10000\)[\s\S]+\$native\.Dispose\(\)/);
  assert.doesNotMatch(definition, /Wait-Process/);
  assert.match(definition, /MultipleInstances IgnoreNew/);
  assert.match(definition, /ZyMail-WebUI-\$sid/);
  assert.match(definition, /New-ScheduledTaskAction -Execute 'powershell\.exe'/);
  assert.match(definition, /-ExecutionPolicy Bypass -File/);
  assert.match(definition, /webui-runner\.ps1/);
  assert.match(definition, /New-ScheduledTaskTrigger -AtLogOn -User \$currentUser/);
  assert.match(definition, /New-ScheduledTaskPrincipal -UserId \$currentUser -LogonType Interactive -RunLevel Limited/);
  assert.match(definition, /Register-ScheduledTask[^\n]+-Principal \$principal/);
  assert.doesNotMatch(definition, /MultipleInstances StopExisting/);
  assert.doesNotMatch(definition, /-Command/);
});

test("Windows shutdown waits for the verified WebUI child while update commands remain active", {
  skip: process.platform !== "win32", timeout: 40_000,
}, async (t) => {
  const paths = {
    appRoot: "C:\\ZyMail Test\\app",
    wrapperPath: "C:\\ZyMail Test\\bin\\zy-mail.cmd",
    zymailHome: "C:\\ZyMail Test\\.zymail",
  };
  const definition = buildServiceDefinition({ platform: "win32", paths });
  const stopFunction = definition.slice(definition.indexOf("function Get-ZyMailProcessOwnerSid"), definition.indexOf("\n$existing = "));
  for (const differentCreationTime of [false, true]) {
    await t.test(differentCreationTime ? "another process identity still blocks shutdown" : "the exited record is ignored", async (childTest) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      const childExited = once(child, "exit");
      childTest.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      });
      assert.ok(child.pid);
      const script = `
${stopFunction}
$sid = 'test-owner'
$taskName = 'test-task'
$script:state = 'Running'
$script:runner = [pscustomobject]@{ ProcessId = 123; CommandLine = 'powershell.exe C:\\ZyMail Test\\app\\webui-runner.ps1' }
$script:child = [pscustomobject]@{
  ProcessId = ${child.pid}; ParentProcessId = $script:runner.ProcessId; Name = 'node.exe';
  CreationDate = [datetime]'2026-01-01'; CommandLine = '"C:\\Program Files\\nodejs\\node.exe" "C:\\ZyMail Test\\app\\current\\node_modules\\zymail\\bin\\zy-mail.js" webui --no-open'
}
$script:updater = [pscustomobject]@{
  ProcessId = 456; ParentProcessId = 321; Name = 'node.exe';
  CreationDate = [datetime]'2026-01-02'; CommandLine = '"C:\\Program Files\\nodejs\\node.exe" --disable-warning=ExperimentalWarning "C:\\ZyMail Test\\app\\current\\node_modules\\zymail\\bin\\zy-mail.js" update install'
}
function Get-ScheduledTask {
  [pscustomobject]@{ State = $script:state; Actions = @([pscustomobject]@{ Arguments = $script:runner.CommandLine }) }
}
function Stop-ScheduledTask { $script:state = 'Ready' }
function Invoke-CimMethod { [pscustomobject]@{ ReturnValue = 0; Sid = $sid } }
function Get-CimInstance {
  param($ClassName, $Filter)
  if ($Filter -eq "Name = 'powershell.exe'") { return $script:runner }
  if ($Filter -eq "Name = 'node.exe'") {
    $script:updater
    $other = $script:child.PSObject.Copy()
    if ($${differentCreationTime}) { $other.CreationDate = $script:child.CreationDate.AddSeconds(1) }
    return $other
  }
  return $script:child
}
Stop-ZyMailTask $taskName
`;
      const result = spawnSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
      ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
      assert.ifError(result.error);
      if (differentCreationTime) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /A matching WebUI process remains/);
      } else {
        assert.equal(result.status, 0, result.stderr);
      }
      await childExited;
    });
  }
});

test("Windows service definition is UTF-8 encoded for non-ASCII user paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const home = join(root, "用户");
  const paths = {
    wrapperPath: join(home, "bin", "zy-mail.cmd"),
    zymailHome: join(home, "Zy Mail", ".zymail"),
    appRoot: join(home, "ZyMail", "app"),
  };
  await installWebuiService({
    platform: "win32",
    home,
    paths,
    runCommand: () => ({ ok: true }),
    healthCheck: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
  });

  const bytes = readFileSync(join(paths.appRoot, "webui-service.ps1"));
  assert.equal(bytes.subarray(0, 3).toString("hex"), "efbbbf");
  const runnerBytes = readFileSync(join(paths.appRoot, "webui-runner.ps1"));
  assert.equal(runnerBytes.subarray(0, 3).toString("hex"), "efbbbf");
});

test("Windows service removal stops, unregisters, and verifies the scheduled task is gone", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const calls = [];
  let taskPresent = true;
  const paths = {
    appRoot: join(home, "ZyMail", "app"),
    zymailHome: join(home, ".zymail"),
  };
  mkdirSync(paths.appRoot, { recursive: true });
  writeFileSync(join(paths.appRoot, "webui-service.ps1"), "old");
  writeFileSync(join(paths.appRoot, "webui-runner.ps1"), "old");

  try {
    const result = await removeWebuiService({
      platform: "win32",
      paths,
      runCommand: (_command, args) => {
        const script = args.at(-1) || "";
        calls.push(script);
        if (script.includes("Unregister-ScheduledTask")) {
          taskPresent = false;
          return { ok: true };
        }
        if (script.includes("exit 1") && script.includes("exit 0")) return { ok: !taskPresent };
        if (script.includes("Get-ScheduledTask")) return { ok: taskPresent };
        return { ok: true };
      },
      sleep: async () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.code, "OK");
    assert.equal(taskPresent, false);
    assert(calls.some((script) => script.includes("Stop-ScheduledTask")));
    assert(calls.some((script) => script.includes("Unregister-ScheduledTask")));
    assert.equal(existsSync(join(paths.appRoot, "webui-service.ps1")), false);
    assert.equal(existsSync(join(paths.appRoot, "webui-runner.ps1")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Windows service removal reports a Task Scheduler failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-service-"));
  try {
    const result = await removeWebuiService({
      platform: "win32",
      paths: { appRoot: root },
      runCommand: () => ({ ok: false, error: "access denied" }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "SERVICE_UNINSTALL_FAILED");
    assert.match(result.error, /access denied/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows service removal keeps its registration when stopping the service fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const calls = [];
  try {
    const result = await removeWebuiService({
      platform: "win32",
      paths: { appRoot: root },
      runCommand: (_command, args) => {
        const script = args.at(-1) || "";
        calls.push(script);
        return script.includes("Stop-ScheduledTask")
          ? { ok: false, error: "service process did not stop" }
          : { ok: true };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "SERVICE_UNINSTALL_FAILED");
    assert.match(result.error, /service process did not stop/);
    assert.equal(calls.some((script) => script.includes("Unregister-ScheduledTask")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("read-only systemd inspection reports persistent manager state", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-"));
  const definitionPath = join(home, ".config", "systemd", "user", "com.zymail.webui.service");
  const paths = { wrapperPath: join(home, ".local/bin/zy-mail"), zymailHome: join(home, ".zymail") };
  const installed = buildServiceDefinition({ platform: "linux", home, paths });
  mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(definitionPath, installed);
  const result = inspectWebuiService({
    platform: "linux",
    home,
    paths,
    commandExists: () => true,
    runCommand: (_command, args) => ({ ok: args[1] !== "is-active" }),
  });
  assert.equal(result.registered, true);
  assert.equal(result.enabled, true);
  assert.equal(result.active, false);
  assert.equal(result.ok, false);
});

test("service recovery uses the local identity receipt when the private profile is unavailable", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-service-recovery-"));
  const paths = { zymailHome: join(home, ".zymail") };
  const receiptDir = join(paths.zymailHome, "data");
  mkdirSync(receiptDir, { recursive: true });
  writeFileSync(join(receiptDir, "webui-service-identity.json"), JSON.stringify({
    schema_version: 1,
    service_name: "com.zymail.webui",
  }) + "\n");
  const definitionDir = join(home, ".config", "systemd", "user");
  mkdirSync(definitionDir, { recursive: true });
  writeFileSync(join(definitionDir, "com.zymail.webui.service"), "[Unit]\nDescription=Zy-Mail\n");
  const previous = process.env.ZYMAIL_PROFILE_TEST;
  process.env.ZYMAIL_PROFILE_TEST = "0";
  try {
    const inspected = inspectWebuiService({
      platform: "linux",
      home,
      paths,
      commandExists: () => true,
      runCommand: () => ({ ok: true }),
    });
    assert.equal(inspected.ok, true);
    const removed = await removeWebuiService({ platform: "linux", home, paths, runCommand: () => ({ ok: true }) });
    assert.equal(removed.ok, true);
    assert.equal(existsSync(join(receiptDir, "webui-service-identity.json")), false);
  } finally {
    if (previous === undefined) delete process.env.ZYMAIL_PROFILE_TEST;
    else process.env.ZYMAIL_PROFILE_TEST = previous;
  }
});

test("installWebuiService selects the Windows cold-start health timeout by default and honors overrides", async (t) => {
  const seen = [];
  for (const [label, options, expectedTimeout] of [
    ["win32 default", { platform: "win32" }, 90_000],
    ["linux default", { platform: "linux" }, 20_000],
    ["darwin default", { platform: "darwin" }, 20_000],
    ["explicit override", { platform: "win32", healthTimeoutMs: 45_000 }, 45_000],
  ]) {
    await t.test(label, async (childTest) => {
      const home = mkdtempSync(join(tmpdir(), "zymail-service-timeout-"));
      childTest.after(() => rmSync(home, { recursive: true, force: true }));
      const paths = {
        appRoot: join(home, "ZyMail", "app"),
        wrapperPath: join(home, "bin", "zy-mail"),
        zymailHome: join(home, ".zymail"),
      };
      let booted = false;
      const result = await installWebuiService({
        ...options,
        home,
        paths,
        commandExists: () => true,
        runCommand: (_command, args) => {
          if (args?.[0] === "bootstrap") booted = true;
          if (args?.[0] === "print") return { ok: booted };
          return { ok: true };
        },
        windowsComInspectCommand: () => ({
          ok: true,
          stdout: '{"registered":true,"enabled":true,"active":true}',
        }),
        sleep: async () => {},
        healthCheck: async ({ timeoutMs, expectedService }) => {
          seen.push({ label, timeoutMs, expectedService });
          return { ok: true, url: "http://127.0.0.1:12345/api/health" };
        },
      });
      assert.equal(result.ok, true);
    });
    assert.deepEqual(seen.at(-1), {
      label,
      timeoutMs: expectedTimeout,
      expectedService: "zy-mail-webui",
    });
  }
});

test("Windows service installation returns immediately at 51s readiness and times out at 90s when never ready", async (t) => {
  for (const [label, platform, readyAtMs, expectedOk, expectedElapsedMs] of [
    ["win32 51s cold start", "win32", 51_000, true, 51_000],
    ["linux 51s cold start exceeds 20s", "linux", 51_000, false, 20_000],
    ["win32 unready times out at 90s", "win32", Infinity, false, 90_000],
  ]) {
    await t.test(label, async (childTest) => {
      const home = mkdtempSync(join(tmpdir(), "zymail-service-cold-"));
      childTest.after(() => rmSync(home, { recursive: true, force: true }));
      const paths = {
        appRoot: join(home, "ZyMail", "app"),
        wrapperPath: join(home, "bin", "zy-mail"),
        zymailHome: join(home, ".zymail"),
      };
      let now = 0;
      const result = await installWebuiService({
        platform,
        home,
        paths,
        commandExists: () => true,
        runCommand: () => ({ ok: true }),
        windowsComInspectCommand: () => ({
          ok: true,
          stdout: '{"registered":true,"enabled":true,"active":true}',
        }),
        sleep: async () => {},
        healthCheck: ({ port, expectedService, timeoutMs }) => waitForWebuiHealth({
          port,
          expectedService,
          timeoutMs,
          intervalMs: 500,
          now: () => now,
          sleep: async (ms) => { now += ms; },
          fetchImpl: async () => {
            if (now < readyAtMs) throw new Error("fetch failed");
            return {
              ok: true,
              status: 200,
              json: async () => ({ status: "ok", service: expectedService }),
            };
          },
        }),
      });
      assert.equal(now, expectedElapsedMs);
      assert.equal(result.ok, expectedOk);
      if (expectedOk) {
        assert.equal(result.healthy, true);
        assert.equal(existsSync(join(paths.zymailHome, "data", "webui-service-identity.json")), true);
      } else {
        assert.equal(result.code, "SERVICE_HEALTH_FAILED");
        assert.equal(result.healthy, false);
        assert.equal(existsSync(join(paths.zymailHome, "data", "webui-service-identity.json")), false);
      }
    });
  }
});
