import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

const ROOT = join(process.cwd());
const CLI = join(ROOT, "bin", "zy-mail.js");

function runCli(home, ...args) {
  const result = spawnSync(process.execPath, [CLI, "search-index", ...args], {
    cwd: ROOT,
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  // Supported Node 22/24 releases warn when the CLI loads node:sqlite; reject every other stderr line.
  const unexpectedStderr = withoutSqliteExperimentalWarning(result.stderr);
  assert.equal(unexpectedStderr, "", result.stderr);
  return { ...result, json: result.stdout.trim() ? JSON.parse(result.stdout) : null };
}

test("search-index CLI rebuilds historical rows, verifies them, and disables safely", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-search-cli-"));
  const dbPath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(dbPath);
    initSchema(db);
    db.prepare(`
      INSERT INTO emails(subject, from_addr, date, text_body, direction)
      VALUES ('历史索引通知', 'archive@example.com', '2026-08-27T09:00:00+08:00', '历史正文', 'inbound')
    `).run();
    db.close();

    const before = runCli(home, "status", "--json");
    assert.equal(before.status, 0);
    assert.equal(before.json.status, "missing");
    assert.equal(before.json.ready, false);

    const lockPath = join(home, "data", "search-index.lock");
    writeFileSync(lockPath, `${process.pid}\n${new Date().toISOString()}\n`, { mode: 0o600 });
    const contended = runCli(home, "rebuild", "--json");
    assert.equal(contended.status, 1);
    assert.equal(contended.json.status, "failed");
    rmSync(lockPath, { force: true });

    const rebuilt = runCli(home, "rebuild", "--json");
    assert.equal(rebuilt.status, 0);
    assert.equal(rebuilt.json.status, "ready");
    assert.equal(rebuilt.json.ready, true);

    const verified = runCli(home, "status", "--verify", "--json");
    assert.equal(verified.status, 0);
    assert.equal(verified.json.ready, true);
    assert.equal(verified.json.integrity.ok, true);
    assert.equal(verified.json.support.supported, true);

    const repeated = runCli(home, "rebuild", "--json");
    assert.equal(repeated.status, 0);
    assert.equal(repeated.json.ready, true);

    const disabled = runCli(home, "disable", "--json");
    assert.equal(disabled.status, 0);
    assert.equal(disabled.json.status, "disabled");

    const reenabled = runCli(home, "rebuild", "--json");
    assert.equal(reenabled.status, 0);
    assert.equal(reenabled.json.ready, true);

    const source = createDatabase(dbPath);
    assert.equal(source.prepare("SELECT COUNT(*) AS count FROM emails").get().count, 1);
    source.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the retired workspace index subcommand is refused and the mail index still answers", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-workspace-search-cli-"));
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    initSchema(db);
    db.close();

    // Epoch 2 has no workspace FTS indexes: recall reads `knowledge_terms`,
    // and the knowledge/evidence FTS pair went away with the index state
    // machine that owned it. The subcommand has to refuse rather than answer
    // from metadata that no longer exists -- and refusing must not touch the
    // mail index, which is a different index with different defaults.
    const retired = runCli(home, "workspace", "--json");
    assert.equal(retired.status, 1);
    assert.equal(retired.json.status, "failed");
    assert.equal(retired.json.ready, false);
    assert.match(retired.json.error, /Unknown search-index command: workspace/);

    const status = runCli(home, "status", "--json");
    assert.equal(status.status, 0);
    assert.equal(typeof status.json.status, "string");
    assert.equal(status.json.storedStatus, "missing", "the mail index was never built and is not claimed to be");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
