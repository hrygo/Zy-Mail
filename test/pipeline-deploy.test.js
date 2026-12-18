import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

const projectRoot = resolve(import.meta.dirname, "..");

function createDeployFixture() {
  const home = mkdtempSync(join(tmpdir(), "zymail-deploy-test-"));
  const data = join(home, "data");
  const output = join(data, "obsidian-output");
  mkdirSync(output, { recursive: true });
  return { home, data, output };
}

function runDeploy(home) {
  return spawnSync(process.execPath, ["scripts/pipeline/run-all.js", "--deploy", "2026-08-12"], {
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: "test", ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00", ZYMAIL_HOME: home },
    encoding: "utf8",
  });
}

function runDeployAgentJson(home) {
  return spawnSync(process.execPath, ["scripts/pipeline/run-all.js", "--deploy", "2026-08-12"], {
    cwd: projectRoot,
    env: {
      ...process.env, ZYMAIL_TEST_NOW: "2026-08-12T09:00:00+08:00",
      NODE_ENV: "test",
      ZYMAIL_HOME: home,
      ZYMAIL_AGENT_JSON: "1",
      ZYMAIL_COMMAND: "deploy",
    },
    encoding: "utf8",
  });
}

function runMechanical(home) {
  return spawnSync(process.execPath, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-12"], {
    cwd: projectRoot,
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
}

test("mechanical refreshes an unstaged snapshot but preserves a snapshot bound to Markdown", () => {
  // Given a stale sidecar with no staged Markdown.
  const fixture = createDeployFixture();
  const snapshot = join(fixture.output, ".briefing-snapshot.json");
  writeFileSync(snapshot, JSON.stringify({ emails: [{ message_id: "stale" }] }));
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("fresh", "Fresh", "2026-08-12T08:00:00+08:00", "webui");
  db.close();

  // When mechanical runs before and after Markdown is staged.
  const first = runMechanical(fixture.home);
  assert.equal(first.status, 0, first.stderr);
  const refreshed = readFileSync(snapshot, "utf8");
  writeFileSync(join(fixture.output, "20260812-digest.md"), "digest");
  const second = runMechanical(fixture.home);

  // Then the unstaged snapshot refreshes once and the staged snapshot remains immutable.
  assert.equal(second.status, 0, second.stderr);
  assert.notEqual(refreshed, JSON.stringify({ emails: [{ message_id: "stale" }] }));
  assert.equal(readFileSync(snapshot, "utf8"), refreshed);
  rmSync(fixture.home, { recursive: true, force: true });
});

test("does not treat another same-day run as already deployed", () => {
  const fixture = createDeployFixture();
  writeFileSync(join(fixture.data, "deploy-state.json"), JSON.stringify({
    "2026-08-12": { status: "done", run_id: "old-daily-run" },
  }));

  const result = runDeployAgentJson(fixture.home);

  try {
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "DEPLOY_NO_OUTPUT");
    assert.notEqual(envelope.code, "DEPLOY_ALREADY_DONE");
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("failed Obsidian deployment preserves staged output and pending mail", () => {
  // Given a staged digest and a vault path whose parent is a regular file.
  const fixture = createDeployFixture();
  const blockedVault = join(fixture.home, "blocked-vault");
  writeFileSync(blockedVault, "not a directory");
  writeFileSync(join(fixture.home, "config.toml"), `[obsidian]\nvault_path = "${blockedVault}"\ndaily_digest = true\n`);
  writeFileSync(join(fixture.output, "20260812-digest.md"), "digest");
  writeFileSync(join(fixture.output, ".briefing-snapshot.json"), JSON.stringify({ emails: [{ message_id: "pending-1" }] }));
  writeFileSync(join(fixture.data, "agent-briefing.json"), JSON.stringify({ emails: [{ message_id: "pending-1" }] }));
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("pending-1", "Pending", "2026-08-12T08:00:00+08:00", "webui");
  db.close();

  // When deployment cannot create its target directory.
  const result = runDeploy(fixture.home);

  // Then deployment fails without consuming either durable artifact.
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(fixture.output, "20260812-digest.md"), "utf8"), "digest");
  assert.equal(existsSync(join(fixture.output, ".briefing-snapshot.json")), true);
  const verifyDb = createDatabase(join(fixture.data, "mail.db"));
  assert.equal(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='pending-1'").get().archived_at, null);
  verifyDb.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

test("staged Markdown without a briefing snapshot fails before deployment", () => {
  // Given staged Markdown, a deployable vault, and only the mutable global briefing.
  const fixture = createDeployFixture();
  const vault = join(fixture.home, "vault");
  writeFileSync(join(fixture.home, "config.toml"), `[obsidian]\nvault_path = "${vault}"\ndaily_digest = true\n`);
  writeFileSync(join(fixture.output, "20260812-digest.md"), "digest");
  writeFileSync(join(fixture.data, "agent-briefing.json"), JSON.stringify({ emails: [{ message_id: "pending-snapshot" }] }));
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("pending-snapshot", "Pending", "2026-08-12T08:00:00+08:00", "webui");
  db.close();

  // When deployment has no immutable briefing snapshot.
  const result = runDeploy(fixture.home);

  // Then it fails before consuming staged output or pending mail state.
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(fixture.output, "20260812-digest.md"), "utf8"), "digest");
  assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
  const verifyDb = createDatabase(join(fixture.data, "mail.db"));
  assert.equal(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='pending-snapshot'").get().archived_at, null);
  verifyDb.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

test("deployment archives the immutable briefing snapshot rather than the latest global briefing", () => {
  // Given output bound to briefing A while the mutable global briefing contains B.
  const fixture = createDeployFixture();
  const vault = join(fixture.home, "vault");
  writeFileSync(join(fixture.home, "config.toml"), `[obsidian]\nvault_path = "${vault}"\ndaily_digest = true\n`);
  writeFileSync(join(fixture.output, "20260812-digest.md"), "digest");
  writeFileSync(join(fixture.output, ".briefing-snapshot.json"), JSON.stringify({ emails: [{ message_id: "mail-a" }] }));
  writeFileSync(join(fixture.data, "agent-briefing.json"), JSON.stringify({ emails: [{ message_id: "mail-b" }] }));
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  const insert = db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')");
  insert.run("mail-a", "A", "2026-08-12T08:00:00+08:00", "webui");
  insert.run("mail-b", "B", "2026-08-12T09:00:00+08:00", "webui");
  db.close();

  // When the staged output is deployed.
  const result = runDeploy(fixture.home);

  // Then only the snapshot that produced the output is archived.
  assert.equal(result.status, 0, result.stderr);
  const verifyDb = createDatabase(join(fixture.data, "mail.db"));
  assert.notEqual(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='mail-a'").get().archived_at, null);
  assert.equal(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='mail-b'").get().archived_at, null);
  verifyDb.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

test("malformed briefing snapshot preserves staged output and pending mail", () => {
  // Given valid staged Markdown bound to a structurally malformed snapshot.
  const fixture = createDeployFixture();
  const vault = join(fixture.home, "vault");
  writeFileSync(join(fixture.home, "config.toml"), `[obsidian]\nvault_path = "${vault}"\ndaily_digest = true\n`);
  writeFileSync(join(fixture.output, "20260812-digest.md"), "digest");
  writeFileSync(join(fixture.output, ".briefing-snapshot.json"), JSON.stringify({ emails: "not-an-array" }));
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("pending-invalid", "Pending", "2026-08-12T08:00:00+08:00", "webui");
  db.close();

  // When deployment cannot identify the immutable email snapshot.
  const result = runDeploy(fixture.home);

  // Then it fails closed without consuming staged output or durable mail state.
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(fixture.output, "20260812-digest.md"), "utf8"), "digest");
  const verifyDb = createDatabase(join(fixture.data, "mail.db"));
  assert.equal(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='pending-invalid'").get().archived_at, null);
  verifyDb.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

test("partial Markdown archive failure preserves the snapshot and pending mail", () => {
  // Given two staged digests and an archive destination that rejects one filename.
  const fixture = createDeployFixture();
  const vault = join(fixture.home, "vault");
  const archiveDir = join(fixture.data, "obsidian-archive");
  writeFileSync(join(fixture.home, "config.toml"), `[obsidian]\nvault_path = "${vault}"\ndaily_digest = true\n`);
  writeFileSync(join(fixture.output, "20260812-blocked.md"), "blocked");
  writeFileSync(join(fixture.output, "20260812-movable.md"), "movable");
  writeFileSync(join(fixture.output, ".briefing-snapshot.json"), JSON.stringify({ emails: [{ message_id: "pending-archive" }] }));
  mkdirSync(join(archiveDir, "20260812-blocked.md"), { recursive: true });
  const db = createDatabase(join(fixture.data, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,subject,date,source,direction) VALUES(?,?,?,?,'inbound')")
    .run("pending-archive", "Pending", "2026-08-12T08:00:00+08:00", "webui");
  db.close();

  // When the archive move partially fails.
  const result = runDeploy(fixture.home);

  // Then the failed staged file, snapshot, and pending mail remain retryable.
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(fixture.output, "20260812-blocked.md"), "utf8"), "blocked");
  assert.equal(existsSync(join(fixture.output, ".briefing-snapshot.json")), true);
  assert.equal(existsSync(join(fixture.data, "deploy-state.json")), false);
  const verifyDb = createDatabase(join(fixture.data, "mail.db"));
  assert.equal(verifyDb.prepare("SELECT archived_at FROM emails WHERE message_id='pending-archive'").get().archived_at, null);
  verifyDb.close();
  rmSync(fixture.home, { recursive: true, force: true });
});
