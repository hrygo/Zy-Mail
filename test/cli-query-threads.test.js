import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

/**
 * `query threads` is the CLI surface an Agent uses to answer "which topics are
 * still open". The service is covered separately; what this asserts is the
 * wiring: that the subcommand accepts the predicates it advertises, that
 * `--fields` projects, and that a field no thread row carries is refused
 * instead of silently returning rows without it.
 */
const seed = `import { join } from 'node:path';
import { createDatabase } from './src/db/driver.js';
import { initSchema } from './src/db/index.js';
const db = createDatabase(join(process.env.ZYMAIL_HOME, 'data', 'mail.db'));
initSchema(db);
const mail = db.prepare("INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction, is_read, has_attachment, thread_id) VALUES (?,?,?,?,?,?,?,?,?)");
mail.run("a@example.invalid", "Answered question", "a@example.invalid", "2026-11-10T09:00:00+08:00", "q", "inbound", 1, 0, "T1");
mail.run("b@example.invalid", "Re: Answered question", "me@example.invalid", "2026-11-10T10:00:00+08:00", "a", "outbound", 1, 0, "T1");
mail.run("c@example.invalid", "Waiting question", "c@example.invalid", "2026-11-09T09:00:00+08:00", "w", "inbound", 0, 1, "T2");
db.close();`;

test("query threads aggregates conversations and validates --fields", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-query-threads-"));
  mkdirSync(join(home, "data"));
  const env = { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" };
  const run = (...args) => {
    const result = spawnSync(process.execPath, ["bin/zy-mail.js", "query", "threads", ...args, "--agent-json"], { env, encoding: "utf8" });
    return JSON.parse(result.stdout);
  };
  try {
    const init = spawnSync(process.execPath, ["--input-type=module", "-e", seed], { env, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);

    const all = run();
    assert.equal(all.code, "QUERY_READY");
    assert.equal(all.data.count, 2);
    const waiting = all.data.results.find((row) => row.thread_id === "T2");
    assert.equal(waiting.awaiting_reply, 1);
    assert.equal(waiting.attachment_count, 1);
    assert.equal(waiting.unread_count, 1);

    const filtered = run("--reply-status", "unreplied", "--fields", "thread_id,awaiting_reply");
    assert.deepEqual(filtered.data.results.map((row) => row.thread_id), ["T2"]);
    assert.deepEqual(Object.keys(filtered.data.results[0]).sort(), ["awaiting_reply", "thread_id"]);

    // A field no thread row carries must fail at the boundary, not come back
    // as a row that quietly lacks it.
    const unknown = run("--fields", "subject_and_nonsense");
    assert.equal(unknown.code, "INVALID_ARGUMENT");
    assert.match(unknown.message, /unknown field/);

    // Rendering knobs are not part of the thread contract.
    assert.equal(run("--full").code, "INVALID_ARGUMENT");
    assert.equal(run("--max-chars", "100").code, "INVALID_ARGUMENT");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
