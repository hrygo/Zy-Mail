import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import * as launch from "../src/launch.mjs";
import { createStatusService } from "../src/status.mjs";

function makeProduct(root, version = "1.18.6") {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "zymail", version }));
  const cliPath = join(bin, "zy-mail.js");
  writeFileSync(cliPath, "#!/usr/bin/env node\n", { mode: 0o755 });
  chmodSync(cliPath, 0o755);
  return { root, version, cliPath, nodeRange: ">=22.16.0" };
}

function statusFor(product, path) {
  return createStatusService({
    resolve: () => ({ ok: true, product, executable: process.execPath, rootSource: "config", nodeSource: "config" }),
    runner: {
      runCli: async () => ({ exitCode: 0, stdout: `zy-mail v${product.version}` }),
      runNode: async () => ({ exitCode: 0, stdout: "22.20.0" }),
      runAgentJson: async () => ({ envelope: { data: { state: "stopped" } } }),
    },
    inspectHostPath: (selected) => launch.inspectHostCliPath({ product: selected, env: { PATH: path } }),
  });
}

test("a usable internal runtime does not establish an Agent command when host PATH lacks it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cli-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const product = makeProduct(join(dir, "selected"));
  const emptyPath = join(dir, "empty");
  mkdirSync(emptyPath);
  const snapshot = await statusFor(product, emptyPath).snapshot();
  assert.equal(snapshot.runtime.state, "ready");
  assert.equal(snapshot.agent_cli.state, "missing");
  assert.equal(snapshot.agent_cli.host_path, "missing");
  assert.ok(snapshot.next_actions.includes("CHECK_AGENT_CLI_PATH"));
});

test("host PATH pointing at a different Zy-Mail runtime does not masquerade as the selected runtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cli-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const product = makeProduct(join(dir, "selected"));
  const other = makeProduct(join(dir, "other"), product.version);
  const path = join(dir, "path");
  mkdirSync(path);
  if (process.platform === "win32") writeFileSync(join(path, "zy-mail.cmd"), `@echo off\r\nnode "${other.cliPath}" %*\r\n`);
  else symlinkSync(other.cliPath, join(path, "zy-mail"));
  const snapshot = await statusFor(product, [path].join(delimiter)).snapshot();
  assert.equal(snapshot.runtime.state, "ready");
  assert.equal(snapshot.agent_cli.state, process.platform === "win32" ? "unverified" : "mismatch");
  assert.equal(snapshot.agent_cli.host_path, process.platform === "win32" ? "unverified" : "different_runtime");
  assert.ok(snapshot.next_actions.includes(process.platform === "win32" ? "VERIFY_AGENT_CLI" : "CHECK_AGENT_CLI_RUNTIME"));
});

test("a matching executable on host PATH is verified within the host environment", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cli-match-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const product = makeProduct(join(dir, "selected"));
  const path = join(dir, "path");
  mkdirSync(path);
  if (process.platform === "win32") writeFileSync(join(path, "zy-mail.cmd"), `@echo off\r\nnode "${product.cliPath}" %*\r\n`);
  else symlinkSync(product.cliPath, join(path, "zy-mail"));
  const snapshot = await statusFor(product, path).snapshot();
  assert.equal(snapshot.agent_cli.host_path, process.platform === "win32" ? "unverified" : "matches_runtime");
  assert.equal(snapshot.agent_cli.state, process.platform === "win32" ? "unverified" : "verified");
  assert.equal(snapshot.next_actions.includes("VERIFY_AGENT_CLI"), process.platform === "win32");
});

test("an opaque PATH wrapper stays unverified and is not executed by status", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cli-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const product = makeProduct(join(dir, "selected"));
  const path = join(dir, "path");
  const marker = join(dir, "executed");
  mkdirSync(path);
  const wrapper = process.platform === "win32" ? "zy-mail.cmd" : "zy-mail";
  writeFileSync(join(path, wrapper), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const snapshot = await statusFor(product, path).snapshot();
  assert.equal(snapshot.agent_cli.host_path, "unverified");
  assert.equal(snapshot.agent_cli.state, "unverified");
  assert.equal(existsSync(marker), false);
});
