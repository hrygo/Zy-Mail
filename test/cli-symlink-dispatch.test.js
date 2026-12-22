import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createSymlinkedInstall(root) {
  const version = join(root, "versions", "2.0.4");
  mkdirSync(join(version, "node_modules"), { recursive: true });
  symlinkSync(repo, join(version, "node_modules", "zymail"), "junction");
  symlinkSync(version, join(root, "current"), "junction");
  return join(root, "current", "node_modules", "zymail", "bin", "zy-mail.js");
}

function testEnv(root) {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { ...process.env, HOME: root, ZYMAIL_HOME: home, NO_COLOR: "1" };
}

test("a symlinked install still runs a delegated daily-workflow operation", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-symlink-daily-"));
  try {
    const entry = createSymlinkedInstall(root);
    const result = spawnSync(process.execPath, [entry, "daily-workflow", "--agent-json", "--input", "-"], {
      cwd: root,
      env: testEnv(root),
      input: JSON.stringify({ action: "coordinate", operation: "start", correlation_id: "dc_symlink_guard_001" }),
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "DAILY_WORKFLOW_READY");
    assert.equal(envelope.data.state, "empty");
    assert.match(envelope.data.run_id ?? "", /^daily-wf-/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked install still runs an in-process guarded command", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-symlink-context-"));
  try {
    const entry = createSymlinkedInstall(root);
    const result = spawnSync(process.execPath, [entry, "context", "--agent-json"], {
      cwd: root,
      env: testEnv(root),
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "CONTEXT_PACK_SUBCOMMAND_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exit-0 agent-json child without an envelope is not reported as success", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-silent-child-"));
  try {
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "scripts", "pipeline"), { recursive: true });
    copyFileSync(join(repo, "bin", "zy-mail.js"), join(root, "bin", "zy-mail.js"));
    copyFileSync(join(repo, "package.json"), join(root, "package.json"));
    for (const dir of ["src", "contracts", "node_modules"]) {
      symlinkSync(join(repo, dir), join(root, dir), "junction");
    }
    for (const file of ["check-node.js", "validate-skill.js"]) {
      symlinkSync(join(repo, "scripts", file), join(root, "scripts", file), "file");
    }
    writeFileSync(join(root, "scripts", "pipeline", "sync-threads.js"), "process.exit(0);\n");

    const result = spawnSync(process.execPath, [join(root, "bin", "zy-mail.js"), "sync-threads", "--agent-json"], {
      cwd: root,
      env: { ...process.env, HOME: root, ZYMAIL_HOME: join(root, "home"), NO_COLOR: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "COMMAND_OUTCOME_UNKNOWN");
    assert.equal(envelope.retryable, false);
    assert.equal(envelope.next_action.code, "CHECK_OPERATION_STATUS");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
