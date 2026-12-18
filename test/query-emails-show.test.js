import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

let dir;
let db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-query-show-"));
  mkdirSync(join(dir, "data", "attachments", "email-7"), { recursive: true });
  db = createDatabase(join(dir, "data", "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, thread_id, subject) VALUES (?, ?, ?, ?)")
    .run(7, "<mail-7@example.com>", "thread-7", "Attachment locator");
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type) VALUES (?, ?, ?, ?)")
    .run(7, "coremail-part-7", "evidence.pdf", "application/pdf");
  const sampleBytes = Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF\n", "latin1");
  writeFileSync(join(dir, "data", "attachments", "email-7", "cached.pdf"), sampleBytes);
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path) VALUES (?, ?, ?, ?, ?, ?)")
    .run(7, "coremail-part-8", "cached.pdf", "application/pdf", sampleBytes.length, "email-7/cached.pdf");
  db.close();
  db = null;
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("query show attachment identity", () => {
  it("returns the unified attachment receipt projection and remote identifier", () => {
    const stdout = execFileSync(process.execPath, [
      resolve("scripts/pipeline/query-emails.js"),
      "show",
      "7",
      // Attachment metadata is gated behind this flag; without it the command
      // correctly omits the key entirely.
      "--include-attachments",
    ], {
      cwd: resolve("."),
      env: { ...process.env, ZYMAIL_HOME: dir },
      encoding: "utf8",
    });
    const result = JSON.parse(stdout);

    assert.equal(result.attachments[0].attachment_id, 1);
    assert.equal(result.attachments[0].email_id, 7);
    assert.equal(result.attachments[0].remote_id, "coremail-part-7");
    assert.equal(result.attachments[0].filename, "evidence.pdf");
    assert.equal(result.attachments[0].mime_type, "application/pdf");
    assert.equal(result.attachments[0].media_type, "application/pdf");
    assert.equal(result.attachments[0].text_state, "missing");
    assert.equal(result.attachments[0].parsed_path, null);
    assert.equal(result.attachments[0].local_path, null);
    assert.equal(result.attachments[0].file_sha256, null);

    const expectedSha = createHash("sha256").update(Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF\n", "latin1")).digest("hex");
    assert.equal(result.attachments[1].attachment_id, 2);
    assert.equal(result.attachments[1].parsed_path, "email-7/cached.pdf");
    assert.equal(result.attachments[1].local_path, realpathSync(join(dir, "data", "attachments", "email-7", "cached.pdf")));
    assert.equal(result.attachments[1].file_sha256, expectedSha);
    assert.equal(result.attachments[1].text_state, "raw_only");
    assert.equal(result.attachments[1].payload_kind, "pdf");

    const threadStdout = execFileSync(process.execPath, [
      resolve("scripts/pipeline/query-emails.js"),
      "thread",
      "7",
      "--include-attachments",
    ], {
      cwd: resolve("."),
      env: { ...process.env, ZYMAIL_HOME: dir },
      encoding: "utf8",
    });
    const threadResult = JSON.parse(threadStdout);
    assert.deepEqual(threadResult.emails[0].attachments, result.attachments);
  });
});
