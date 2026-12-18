import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const cli = resolve(process.cwd(), "bin/zy-mail.js");

test("webui help reports the current default port", () => {
  const result = spawnSync(process.execPath, [cli, "webui", "--help"], { encoding: "utf8" });

  assert.equal(result.status, 0);
  assert.match(result.stdout + result.stderr, /默认 12345/);
});

test("webui help exposes service lifecycle commands", () => {
  const result = spawnSync(process.execPath, [cli, "webui", "--help"], { encoding: "utf8" });

  assert.equal(result.status, 0);
  assert.match(result.stdout + result.stderr, /start[\s\S]*stop[\s\S]*status[\s\S]*uninstall/);
});

test("backfill-images is executable through the public CLI dispatcher", () => {
  const result = spawnSync(process.execPath, [cli, "backfill-images", "--help"], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout + result.stderr, /正文内嵌图片/);
});
