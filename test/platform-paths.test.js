import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";

import { resolvePlatformPaths } from "../src/platform/paths.js";

test("platform paths remain absolute with spaces and CJK", () => {
  const home = "/tmp/用户 profile";
  const zymailHome = "/tmp/数据 目录/.zymail";
  const paths = resolvePlatformPaths({ home, zymailHome, platform: "linux" });
  assert.equal(paths.zymailHome, zymailHome);
  assert.equal(paths.db, posix.resolve(zymailHome, "data", "mail.db"));
  assert.equal(paths.wrapperPath, posix.resolve(home, ".local", "bin", "zy-mail"));
});

test("Windows path resolution uses Windows separators without relying on host OS", () => {
  const paths = resolvePlatformPaths({ home: "C:\\Users\\测试 用户", platform: "win32" });
  assert.equal(paths.appRoot, "C:\\Users\\测试 用户\\AppData\\Local\\ZyMail\\app");
  assert.equal(paths.wrapperPath, "C:\\Users\\测试 用户\\AppData\\Roaming\\npm\\zy-mail.cmd");
  assert.equal(paths.db, "C:\\Users\\测试 用户\\.zymail\\data\\mail.db");
  assert.equal(paths.config, "C:\\Users\\测试 用户\\.zymail\\config.toml");
});

test("unknown platforms fail with an actionable error", () => {
  assert.throws(() => resolvePlatformPaths({ home: "/tmp/user", platform: "plan9" }), /PLATFORM_UNSUPPORTED/);
});
