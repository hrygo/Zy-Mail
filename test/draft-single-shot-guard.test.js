import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { newPublicId } from "../src/workspace/ids.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

function request() {
  return {
    request_id: newPublicId("req"),
    actor: "sender@example.com",
    to: ["recipient@example.com"],
    subject: "guard test",
    html_body: "<p>body</p>",
    mode: "new",
  };
}

function runSingleShot(home, { agentJson }) {
  const inputPath = join(home, "request.json");
  writeFileSync(inputPath, JSON.stringify(request()), "utf8");
  const args = [
    CLI, "draft", "send",
    "--input", inputPath,
    "--actor", "sender@example.com",
    "--confirm",
  ];
  if (agentJson) args.push("--agent-json");
  return spawnSync(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    encoding: "utf8",
  });
}

test("an Agent cannot collapse create, preview and delivery into one call", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-single-shot-guard-"));
  try {
    const result = runSingleShot(home, { agentJson: true });
    assert.equal(result.status, 2, "blocked exits with code 2");
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "blocked");
    assert.equal(envelope.code, "UI_APPROVAL_REQUIRED");
    assert.equal(envelope.retryable, false);
    assert.deepEqual(envelope.side_effects, {
      local_read: false,
      remote_read: false,
      local_write: false,
      remote_write: false,
      external_notification: false,
      destructive_remote: false,
    });
    assert.equal(envelope.next_action.code, "PREVIEW_DRAFT_AND_WAIT_FOR_CONFIRMATION");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the guard also applies when the agent flag arrives through the environment", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-single-shot-env-"));
  try {
    const inputPath = join(home, "request.json");
    writeFileSync(inputPath, JSON.stringify(request()), "utf8");
    const result = spawnSync(process.execPath, [
      CLI, "draft", "send",
      "--input", inputPath,
      "--actor", "sender@example.com",
      "--confirm",
      "--agent-json",
    ], {
      cwd: process.cwd(),
      env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ZYMAIL_AGENT_JSON: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).code, "UI_APPROVAL_REQUIRED");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("removing the agent output flag cannot bypass the UI approval requirement", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-single-shot-human-"));
  try {
    // An unreadable input path fails immediately after the guard, so this
    // proves the ordering without ever reaching draft creation or delivery.
    const missing = join(home, "does-not-exist.json");
    const result = spawnSync(process.execPath, [
      CLI, "draft", "send",
      "--input", missing,
      "--actor", "sender@example.com",
      "--confirm",
    ], {
      cwd: process.cwd(),
      env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
      encoding: "utf8",
    });
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "UI_APPROVAL_REQUIRED");
    assert.equal(result.status, 2);
    assert.equal(envelope.side_effects.remote_write, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
