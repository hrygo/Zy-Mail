import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { replacePath } from "../src/install/atomic.js";
import { waitForWebuiHealth } from "../src/install/health.js";
import { installPaths } from "../src/install/paths.js";
import {
  childProcessOptions,
  installerCommand,
  installerResumeCommand,
  NATIVE_INSTALLER_URL,
  preferredDshNodePath,
  resolveCommandInvocation,
  safeExecFileSync,
} from "../src/install/process.js";
import { createInstallResult, EXIT_CODES } from "../src/install/result.js";
import { createCliWrapperContent } from "../src/install/wrapper.js";

test("installPaths uses the XDG user-local layout", () => {
  const result = installPaths({
    home: "/home/tester",
    xdgDataHome: "/data/tester",
    platform: "linux",
  });

  assert.equal(result.appRoot, "/data/tester/zy-mail");
  assert.equal(result.versionsDir, "/data/tester/zy-mail/versions");
  assert.equal(result.wrapperPath, "/home/tester/.local/bin/zy-mail");
  assert.equal(result.zymailHome, "/home/tester/.zymail");
  assert.equal(result.installLockPath, "/home/tester/.zymail/data/install.lock");
});

test("installPaths uses a user-local Windows layout", () => {
  const result = installPaths({
    home: "C:\\Users\\tester",
    localAppData: "C:\\Users\\tester\\AppData\\Local",
    appData: "C:\\Users\\tester\\AppData\\Roaming",
    platform: "win32",
  });

  assert.equal(result.appRoot, "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app");
  assert.equal(result.wrapperPath, "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd");
  assert.equal(result.installLockPath, "C:\\Users\\tester\\.zymail\\data\\install.lock");
});

test("Windows npm command shims execute their Node entry directly and preserve literal arguments", () => {
  const shimPath = "C:\\Tools\\lark-cli.cmd";
  const entryPath = "C:\\Tools\\node_modules\\lark-cli\\cli.js";
  const nodePath = "C:\\Program Files\\nodejs\\node.exe";
  const literalArgs = ["mail & calendar", "value|pipe", "%PATH%", "redirect>file", "caret^value", "quoted \"text\""];
  let invocation;

  const output = safeExecFileSync(shimPath, literalArgs, {
    platform: "win32",
    nodePath,
    readFileImpl: () => [
      "@ECHO off",
      "SETLOCAL",
      "SET dp0=%~dp0",
      '"%_prog%" "%dp0%\\node_modules\\lark-cli\\cli.js" %*',
    ].join("\r\n"),
    existsImpl: (path) => path === entryPath,
    execFileSyncImpl: (command, args, options) => {
      invocation = { command, args, options };
      return "ok";
    },
  });

  assert.equal(output, "ok");
  assert.equal(invocation.command, nodePath);
  assert.deepEqual(invocation.args, [entryPath, ...literalArgs]);
  assert.equal(invocation.options.shell, undefined);
  assert.equal(invocation.options.windowsVerbatimArguments, undefined);
});

test("official Node-distribution npm and npx shims resolve variable-based CLI entrypoints without a shell", () => {
  const nodePath = "C:\\hostedtoolcache\\windows\\node\\22.16.0\\x64\\node.exe";
  const literalArgs = ["value&literal", "%PATH%", "pipe|value", "中文参数"];

  for (const [commandName, cliVariable, cliFile] of [
    ["npm", "NPM_CLI_JS", "npm-cli.js"],
    ["npx", "NPX_CLI_JS", "npx-cli.js"],
  ]) {
    const shimPath = `C:\\hostedtoolcache\\windows\\node\\22.16.0\\x64\\${commandName}.cmd`;
    const entryPath = `C:\\hostedtoolcache\\windows\\node\\22.16.0\\x64\\node_modules\\npm\\bin\\${cliFile}`;
    let invocation;
    const shim = [
      ":: Created by npm, please don't edit manually.",
      "@ECHO OFF",
      "",
      "SETLOCAL",
      "",
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" (',
      '  SET "NODE_EXE=node"',
      ")",
      "",
      'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
      `SET "${cliVariable}=%~dp0\\node_modules\\npm\\bin\\${cliFile}"`,
      'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
      `  SET "NPM_PREFIX_${cliVariable}=%%F\\node_modules\\npm\\bin\\${cliFile}"`,
      ")",
      `IF EXIST "%NPM_PREFIX_${cliVariable}%" (`,
      `  SET "${cliVariable}=%NPM_PREFIX_${cliVariable}%"`,
      ")",
      `"%NODE_EXE%" "%${cliVariable}%" %*`,
    ].join("\r\n");

    safeExecFileSync(shimPath, literalArgs, {
      platform: "win32",
      nodePath,
      readFileImpl: () => shim,
      existsImpl: (path) => path === nodePath || path === entryPath,
      execFileSyncImpl: (command, args, options) => {
        invocation = { command, args, options };
        return "";
      },
    });

    assert.equal(invocation.command, nodePath);
    assert.deepEqual(invocation.args, [entryPath, ...literalArgs]);
    assert.equal(invocation.options.shell, undefined);
  }
});

test("a forged Node-distribution npm shim cannot redirect the trusted CLI entrypoint", () => {
  assert.throws(() => safeExecFileSync("C:\\Tools\\npm.cmd", ["install"], {
    platform: "win32",
    readFileImpl: () => [
      ":: Created by npm, please don't edit manually.",
      "@ECHO OFF",
      "SETLOCAL",
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'SET "NPM_CLI_JS=%~dp0\\evil.js"',
      '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
    ].join("\r\n"),
    existsImpl: () => true,
    execFileSyncImpl: () => {
      throw new Error("the forged entrypoint must not execute");
    },
  }), /WINDOWS_COMMAND_SHIM_UNSUPPORTED/);
});

test("unknown Windows batch files fail closed instead of enabling a command shell", () => {
  assert.throws(() => childProcessOptions(
    "C:\\Tools\\unknown.bat",
    { encoding: "utf8" },
    "win32",
  ), /WINDOWS_COMMAND_SHIM_UNSUPPORTED/);
});

test("the generated Zy-Mail Windows wrapper resolves to its literal Node arguments", () => {
  const shimPath = "C:\\User Space\\npm\\zy-mail.cmd";
  const nodePath = "C:\\Tools ! & (node) ^ %TEMP%\\node.exe";
  const currentLink = "C:\\Zy-Mail ! & (data) ^ %LOCALAPPDATA%\\app\\current";
  const entryPath = `${currentLink}\\node_modules\\zymail\\bin\\zy-mail.js`;
  const literalArgs = ["mail & calendar", "value|pipe", "%PATH%", "caret^value!", 'quoted "text"', "中文参数", ""];
  const wrapper = createCliWrapperContent({ paths: { currentLink }, nodePath, platform: "win32" });

  assert.deepEqual(resolveCommandInvocation(shimPath, literalArgs, {
    platform: "win32",
    readFileImpl: () => wrapper,
    existsImpl: (path) => path === nodePath || path === entryPath,
  }), {
    command: nodePath,
    args: ["--disable-warning=ExperimentalWarning", entryPath, ...literalArgs],
    shim_path: shimPath,
  });
});

test("internal execution of a Windows wrapper can reuse the installer's Node when the recorded path is missing", () => {
  const shimPath = "C:\\Tools\\zy-mail.cmd";
  const recordedNode = "C:\\Removed Runtime\\node.exe";
  const currentNode = "C:\\Current Runtime\\node.exe";
  const currentLink = "C:\\Zy-Mail\\app\\current";
  const entryPath = `${currentLink}\\node_modules\\zymail\\bin\\zy-mail.js`;
  const wrapper = createCliWrapperContent({ paths: { currentLink }, nodePath: recordedNode, platform: "win32" });

  assert.deepEqual(resolveCommandInvocation(shimPath, ["--version"], {
    platform: "win32",
    nodePath: currentNode,
    readFileImpl: () => wrapper,
    existsImpl: (path) => path === entryPath || path === currentNode,
  }), {
    command: currentNode,
    args: ["--disable-warning=ExperimentalWarning", entryPath, "--version"],
    shim_path: shimPath,
  });
});

test("historical Zy-Mail Windows wrappers still execute their Node entry directly", () => {
  const shimPath = "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd";
  const nodePath = "C:\\Program Files\\nodejs\\node.exe";
  const entryPath = "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app\\current\\node_modules\\zymail\\bin\\zy-mail.js";
  for (const nodeFlags of [[], ["--disable-warning=ExperimentalWarning"]]) {
    const invocation = safeExecFileSync(shimPath, ["login"], {
      platform: "win32",
      readFileImpl: () => `@echo off\r\n${[`"${nodePath}"`, ...nodeFlags, `"${entryPath}"`, "%*"].join(" ")}\r\n`,
      existsImpl: (path) => path === entryPath || path === nodePath,
      execFileSyncImpl: (command, args, options) => ({ command, args, options }),
    });

    assert.equal(invocation.command, nodePath);
    assert.deepEqual(invocation.args, [...nodeFlags, entryPath, "login"]);
    assert.equal(invocation.options.shell, undefined);
  }
});

test("Zy-Mail Windows wrappers cannot supply arbitrary Node options or JavaScript entries", () => {
  const shimPath = "C:\\Tools\\zy-mail.cmd";
  const nodePath = "C:\\Tools\\node.exe";
  const currentLink = "C:\\Zy-Mail\\app\\current";
  const wrapper = createCliWrapperContent({ paths: { currentLink }, nodePath, platform: "win32" });

  for (const changed of [
    wrapper.replace("--disable-warning=ExperimentalWarning", "--require C:\\Tools\\evil.js"),
    wrapper.replace("bin\\zy-mail.js", "bin\\unrelated.js"),
    `${wrapper}@echo additional commands\r\n`,
  ]) {
    assert.throws(() => resolveCommandInvocation(shimPath, [], {
      platform: "win32",
      readFileImpl: () => changed,
      existsImpl: () => true,
    }), { code: "WINDOWS_COMMAND_SHIM_UNSUPPORTED" });
  }
});

test("native Windows executables keep direct child-process semantics", () => {
  const result = childProcessOptions("powershell.exe", { encoding: "utf8" }, "win32");

  assert.equal(result.shell, undefined);
  assert.equal(result.windowsVerbatimArguments, undefined);
});

test("Windows replacement restores the old destination when publishing the new path fails", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-atomic-"));
  const destination = join(root, "current.txt");
  const staged = join(root, "current.txt.stage");
  writeFileSync(destination, "old");
  writeFileSync(staged, "new");
  let renameCount = 0;

  try {
    assert.throws(() => replacePath(staged, destination, {
      platform: "win32",
      fsOps: {
        lstatSync,
        renameSync: (from, to) => {
          renameCount += 1;
          if (renameCount === 2) {
            const error = new Error("destination is locked");
            error.code = "EPERM";
            throw error;
          }
          return renameSync(from, to);
        },
        rmSync,
      },
    }), /destination is locked/);
    assert.equal(readFileSync(destination, "utf8"), "old");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("configuration writes use the shared cross-platform replacement primitive", () => {
  const source = readFileSync(new URL("../src/setup/config-writer.js", import.meta.url), "utf8");
  assert.match(source, /replacePath/);
  assert.doesNotMatch(source, /renameSync/);
});

test("installer guidance points every platform at the GitHub Release native installers", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.equal(installerCommand(platform), NATIVE_INSTALLER_URL);
    assert.doesNotMatch(installerCommand(platform), /install\.sh|setup\.ps1/);
  }
});

test("DSH prefers an absolute PATH alias resolving to the installer's Node", () => {
  const aliases = new Map([
    ["/cellar/node/26/bin/node", "/cellar/node/26/bin/node"],
    ["/stable/bin/node", "/cellar/node/26/bin/node"],
    ["/other/bin/node", "/other/bin/node"],
  ]);
  const realpathImpl = (path) => {
    if (!aliases.has(path)) throw new Error("missing");
    return aliases.get(path);
  };
  const accessImpl = (path) => { if (!aliases.has(path)) throw new Error("missing"); };
  const options = { nodePath: "/cellar/node/26/bin/node", platform: "darwin", realpathImpl, accessImpl };
  assert.equal(preferredDshNodePath({ ...options, env: { PATH: "/other/bin:/cellar/node/26/bin:/stable/bin" } }), "/stable/bin/node");
  assert.equal(preferredDshNodePath({ ...options, env: { PATH: "/other/bin" } }), options.nodePath);
  assert.equal(preferredDshNodePath({ ...options, env: { PATH: "relative/bin" } }), options.nodePath);
});

test("DSH Node alias discovery respects Windows path syntax and case", () => {
  const canonical = "C:\\Node\\node.exe";
  const realpathImpl = (path) => {
    if (path.toLowerCase() === "c:\\stable\\node.exe") return "c:\\node\\node.exe";
    if (path === canonical) return canonical;
    throw new Error("missing");
  };
  const accessImpl = () => {};
  assert.equal(preferredDshNodePath({ nodePath: canonical, platform: "win32", realpathImpl, accessImpl,
    env: { Path: '"C:\\stable";relative' } }), "C:\\stable\\node.exe");
});

test("installer recovery guidance no longer references retired script installers", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.equal(installerResumeCommand(platform), NATIVE_INSTALLER_URL);
    assert.doesNotMatch(installerResumeCommand(platform), /install\.sh|setup\.ps1|--no-open|-NoOpen/);
  }
});

test("install results expose stable exit codes and strip secret-shaped fields", () => {
  const result = createInstallResult({
    status: "needs_user_action",
    phase: "authentication",
    cookieString: "secret-cookie",
    sid: "secret-sid",
    checks: [{ id: "session", status: "missing" }],
  });

  assert.equal(result.exit_code, EXIT_CODES.needs_user_action);
  assert.equal(result.cookieString, undefined);
  assert.equal(result.sid, undefined);
  assert.equal(JSON.stringify(result).includes("secret-cookie"), false);
});

test("install results preserve only boolean secret-interaction metadata", () => {
  const result = createInstallResult({
    status: "needs_user_action",
    phase: "authentication",
    next_actions: [
      { code: "COMPLETE_2FA", secret: true },
      { code: "RETRY", secret: false },
      { code: "INVALID", secret: "must-not-leak" },
    ],
  });

  assert.equal(result.next_actions[0].secret, true);
  assert.equal(result.next_actions[1].secret, false);
  assert.equal(result.next_actions[2].secret, undefined);
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
});

test("install results redact secret-shaped values embedded in strings", () => {
  const result = createInstallResult({
    status: "failed",
    phase: "install",
    error: {
      message: "request failed Authorization: Bearer top.secret.token https://u:p@example.test/?token=query-secret",
    },
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("top.secret.token"), false);
  assert.equal(serialized.includes("query-secret"), false);
  assert.equal(serialized.includes("u:p@"), false);
});

test("install results do not expose unrelated DSH profile configuration from rollback receipts", () => {
  const sentinel = "unrelated-private-profile-value";
  const receipt = {
    profile: "desktop",
    previous_manifest: `{"other-plugin":"${sentinel}"}`,
    previous_patch: `- id: other\n  apiKey: ${sentinel}\n`,
    published_manifest: sentinel,
    published_patch: sentinel,
  };
  const result = createInstallResult({ status: "ready", phase: "verification",
    skill: { dsh_plugin: { status: "installed", receipts: [receipt] } } });
  assert.equal(JSON.stringify(result).includes(sentinel), false);
  assert.equal(result.skill.dsh_plugin.receipts[0].profile, "desktop");
  assert.match(receipt.previous_patch, /unrelated-private-profile-value/u, "sanitizing the result must not mutate rollback evidence");
});

test("waitForWebuiHealth retries until health returns status ok", async () => {
  const responses = [
    { ok: false, status: 503 },
    { ok: true, status: 200, json: async () => ({ status: "ok" }) },
  ];
  let now = 0;

  const result = await waitForWebuiHealth({
    port: 12345,
    fetchImpl: async () => responses.shift(),
    sleep: async () => { now += 500; },
    now: () => now,
    timeoutMs: 1000,
    intervalMs: 500,
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.url, "http://127.0.0.1:12345/api/health");
});

test("waitForWebuiHealth returns a structured timeout without throwing", async () => {
  let now = 0;
  let receivedSignal = false;
  const result = await waitForWebuiHealth({
    port: 23456,
    fetchImpl: async (_url, options) => { receivedSignal = options.signal instanceof AbortSignal; throw new Error("connection refused"); },
    sleep: async () => { now += 500; },
    now: () => now,
    timeoutMs: 1000,
    intervalMs: 500,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "SERVICE_HEALTH_FAILED");
  assert.match(result.error, /connection refused/);
  assert.equal(receivedSignal, true);
});

test("waitForWebuiHealth requires the requested service identity", async () => {
  const responses = [
    { ok: true, status: 200, json: async () => ({ status: "ok", service: "other" }) },
    { ok: true, status: 200, json: async () => ({ status: "ok", service: "zy-mail-webui" }) },
  ];
  let now = 0;
  const result = await waitForWebuiHealth({
    port: 12345,
    expectedService: "zy-mail-webui",
    fetchImpl: async () => responses.shift(),
    sleep: async () => { now += 500; },
    now: () => now,
    timeoutMs: 1000,
    intervalMs: 500,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.body.service, "zy-mail-webui");
});
