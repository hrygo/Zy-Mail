import assert from "node:assert/strict";
import test from "node:test";

import { discoverInstalledLarkCli, resolveLarkCli } from "../src/integrations/lark-cli.js";

test("lark-cli discovery prefers a safe existing legacy hint", () => {
  const existing = new Set(["/legacy/lark-cli", "/path/lark-cli", "/opt/homebrew/bin/lark-cli"]);
  assert.equal(discoverInstalledLarkCli({
    legacyValue: "/legacy/lark-cli",
    env: { PATH: "/path" },
    platform: "darwin",
    existsImpl: (value) => existing.has(value),
  }), "/legacy/lark-cli");
});

test("lark-cli discovery ignores unsafe legacy executables and searches PATH before macOS locations", () => {
  const existing = new Set(["/path/lark-cli", "/opt/homebrew/bin/lark-cli"]);
  assert.equal(discoverInstalledLarkCli({
    legacyValue: "/tmp/not-lark",
    env: { PATH: "/path" },
    platform: "darwin",
    existsImpl: (value) => existing.has(value),
  }), "/path/lark-cli");
});

test("lark-cli resolver falls back to a safe command name when not installed", () => {
  assert.equal(resolveLarkCli({
    legacyValue: "/tmp/not-lark",
    env: { PATH: "" },
    platform: "linux",
    existsImpl: () => false,
  }), "lark-cli");
  assert.equal(resolveLarkCli({
    env: { PATH: "" },
    platform: "win32",
    existsImpl: () => false,
  }), "lark-cli.exe");
});

test("lark-cli discovery uses Windows PATH delimiters and native path joining", () => {
  const existing = new Set(["C:\\Tools\\lark-cli.exe"]);
  assert.equal(discoverInstalledLarkCli({
    env: { PATH: "C:\\Missing;C:\\Tools" },
    platform: "win32",
    existsImpl: (value) => existing.has(value),
  }), "C:\\Tools\\lark-cli.exe");
});

test("lark-cli discovery accepts the npm command shim on Windows", () => {
  const existing = new Set(["C:\\Tools\\lark-cli.cmd"]);
  assert.equal(discoverInstalledLarkCli({
    env: { PATH: "C:\\Missing;C:\\Tools" },
    platform: "win32",
    existsImpl: (value) => existing.has(value),
  }), "C:\\Tools\\lark-cli.cmd");
});
