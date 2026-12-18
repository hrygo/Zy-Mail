import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { mailQueryInputSchema } from "../src/operations/mail-query-spec.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

test("the published selector publishes the only switch that reaches attachment text", () => {
  // One spec, one surface: the CLI subcommand publishes `include_attachments`,
  // and that flag is what makes the attachment ids — and therefore
  // `attachment text` — reachable at all.
  assert.ok(Object.hasOwn(mailQueryInputSchema("show").properties, "include_attachments"));
  assert.ok(Object.hasOwn(mailQueryInputSchema("thread").properties, "include_attachments"));
});

test("the CLI honours the same flag and the same field name", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-attachment-cli-"));
  t.after(() => spawnSync("trash", [home]));
  const env = { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "1" };

  // process.execPath, not a bare "node": a PATH shim (mise, volta, asdf) can
  // refuse to run in a non-interactive cwd and fail this test for a reason
  // that has nothing to do with the flag under test.
  const setup = spawnSync(process.execPath, ["-e", `
    const { createDatabase } = await import("${ROOT}/src/db/driver.js");
    const { initSchema } = await import("${ROOT}/src/db/index.js");
    const { paths } = await import("${ROOT}/src/paths.js");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(paths.data, { recursive: true });
    const db = createDatabase(paths.db);
    initSchema(db);
    db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction, thread_id) VALUES ('<c1@t>','CLI','a@example.invalid','2026-09-01T00:00:00Z','正文','inbound','t-1')").run();
    db.prepare("INSERT INTO attachments (email_id, filename, mime_type, size) VALUES (1,'cli.txt','text/plain',5)").run();
    db.close();
  `], { env, encoding: "utf8" });
  assert.equal(setup.status, 0, setup.stderr);

  const run = (...args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const without = run("query", "show", "1");
  assert.equal(without.attachments, undefined, "attachments must stay opt-in");
  const withFlag = run("query", "show", "1", "--include-attachments");
  assert.equal(withFlag.attachments[0].attachment_id, 1);
  const thread = run("query", "thread", "1", "--include-attachments");
  assert.equal(thread.emails[0].attachments[0].attachment_id, 1);
});
