import assert from "node:assert/strict";
import test from "node:test";

import { formatNpmInstallFailure, installRuntime } from "../src/install/runtime.js";
import { isWindowsUncPath } from "../src/install/paths.js";
import { openUrl } from "../src/platform/open-url.js";

test("Windows path helper identifies UNC paths but not extended local paths", () => {
  assert.equal(isWindowsUncPath(String.raw`\\server\share\zymail`), true);
  assert.equal(isWindowsUncPath(String.raw`//server/share/zymail`), true);
  assert.equal(isWindowsUncPath(String.raw`\\?\UNC\server\share\zymail`), true);
  assert.equal(isWindowsUncPath(String.raw`\\?\C:\zymail`), false);
  assert.equal(isWindowsUncPath(String.raw`C:\zymail`), false);
});

test("npm failure explains the Windows path remedy when npm says tarball corrupted", () => {
  const message = formatNpmInstallFailure({
    platform: "win32",
    packagePath: String.raw`\\Mac\Home\zymail.tgz`,
    stageDir: String.raw`C:\Users\tester\AppData\Local\ZyMail\app\versions\.staging`,
    result: { status: 1, stderr: "npm ERR! tarball corrupted" },
  });

  assert.match(message, /package=.*zymail\.tgz/);
  assert.match(message, /UNC|网络驱动器|Parallels/);
  assert.match(message, /本机磁盘/);
  assert.match(message, /SHA256SUMS/);
});

test("runtime installation rejects an UNC package before invoking npm", async () => {
  let installCalls = 0;
  await assert.rejects(() => installRuntime({
    version: "1.7.4",
    packagePath: String.raw`\\server\share\zymail.tgz`,
    platform: "win32",
    paths: { versionsDir: "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app\\versions" },
    installPackage: async () => { installCalls += 1; },
  }), /WINDOWS_UNC_PATH_UNSUPPORTED/);
  assert.equal(installCalls, 0);
});

test("automatic browser opening is restricted to the local WebUI URL", () => {
  const calls = [];
  const child = { on: () => child, unref: () => {} };
  const result = openUrl("http://127.0.0.1:12345", {
    platform: "win32",
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    },
  });

  assert.deepEqual(result, { command: "cmd.exe", args: ["/c", "start", "", "http://127.0.0.1:12345/"] });
  assert.equal(calls[0].options.detached, true);
  assert.throws(() => openUrl("https://example.com", { platform: "win32", spawnImpl: () => child }), /OPEN_URL_REJECTED/);
});
