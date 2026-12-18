import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

function seedHome(importDir) {
  const home = mkdtempSync(join(tmpdir(), "zymail-import-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  // Attachment import is scoped to configured roots and the gate is on unless
  // the config explicitly turns it off, so a home with no config.toml refuses
  // every path. That refusal is the product behaving as designed rather than a
  // fixture that went stale, so the fixture declares the root it imports from.
  writeFileSync(
    join(home, "config.toml"),
    `[attachments]\nimport_roots = [${JSON.stringify(importDir)}]\n`,
  );
  const db = createDatabase(join(home, "data", "mail.db"));
  initSchema(db);
  db.close();
  return home;
}

function runCli(home, args, { input } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  });
  let envelope = null;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    envelope = null;
  }
  return { result, envelope };
}

function withFixtures(fn) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-import-file-"));
  const home = seedHome(dir);
  try {
    return fn({ home, dir });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

function importRequest(dir, overrides = {}) {
  const path = join(dir, "季度 报告.pdf");
  writeFileSync(path, "%PDF-1.7 quarterly");
  return JSON.stringify({
    request_id: newPublicId("req"),
    actor: "agent:compose",
    path,
    ...overrides,
  });
}

test("attachment import reads a request from stdin and returns a draft-referenceable resource", () => {
  withFixtures(({ home, dir }) => {
    const { result, envelope } = runCli(home, ["attachment", "import", "--input", "-"], { input: importRequest(dir) });
    assert.equal(result.status, 0);
    assert.equal(envelope.code, "ATTACHMENT_IMPORT_READY");
    assert.equal(envelope.data.filename, "季度 报告.pdf");
    assert.match(envelope.data.resource_id, /^rs_[a-z2-7]{26}$/);
    assert.equal(envelope.data.media_type, "application/pdf");
  });
});

test("attachment import reads a request from a file", () => {
  withFixtures(({ home, dir }) => {
    const requestPath = join(dir, "request.json");
    writeFileSync(requestPath, importRequest(dir, { filename: "给对方的版本.pdf" }));
    const { result, envelope } = runCli(home, ["attachment", "import", "--input", requestPath]);
    assert.equal(result.status, 0);
    assert.equal(envelope.data.filename, "给对方的版本.pdf");
  });
});

test("the same request id replays the same resource instead of importing twice", () => {
  withFixtures(({ home, dir }) => {
    const requestId = newPublicId("req");
    const body = importRequest(dir, { request_id: requestId });
    const first = runCli(home, ["attachment", "import", "--input", "-"], { input: body });
    const second = runCli(home, ["attachment", "import", "--input", "-"], { input: body });
    assert.equal(first.envelope.data.resource_id, second.envelope.data.resource_id);
  });
});

test("attachment import refuses a stricter sensitivity for an already registered file across CLI calls", () => {
  withFixtures(({ home, dir }) => {
    const args = ["attachment", "import", "--input", "-"];
    const imported = runCli(home, args, { input: importRequest(dir, { sensitivity: "confidential" }) });
    assert.equal(imported.result.status, 0);
    assert.equal(imported.envelope.data.sensitivity, "confidential");

    const reused = runCli(home, args, { input: importRequest(dir) });
    assert.equal(reused.result.status, 0);
    assert.equal(reused.envelope.data.resource_id, imported.envelope.data.resource_id);
    assert.equal(reused.envelope.data.sensitivity, "confidential");

    const requestId = newPublicId("req");
    const input = importRequest(dir, { request_id: requestId, sensitivity: "restricted" });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { result, envelope } = runCli(home, args, { input });
      assert.equal(result.status, 1);
      assert.equal(envelope.status, "failed");
      assert.equal(envelope.code, "ATTACHMENT_SENSITIVITY_CONFLICT");
      assert.equal(envelope.retryable, false);
    }
    const db = createDatabase(join(home, "data", "mail.db"), { readonly: true });
    try {
      const row = db.prepare("SELECT sensitivity, version FROM workspace_resources WHERE resource_id = ?")
        .get(imported.envelope.data.resource_id);
      assert.deepEqual({ ...row }, { sensitivity: "sensitive", version: 1 });
      const operation = db.prepare("SELECT status, error_code FROM workspace_operations WHERE request_key = ?").get(requestId);
      assert.deepEqual({ ...operation }, { status: "failed", error_code: "ATTACHMENT_SENSITIVITY_CONFLICT" });
    } finally {
      db.close();
    }
  });
});

test("an unknown option fails before any database or filesystem work", () => {
  withFixtures(({ home, dir }) => {
    const { result, envelope } = runCli(home, ["attachment", "import", "--input", "-", "--recursive"], { input: importRequest(dir) });
    assert.equal(result.status, 1);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.data.code, "INVALID_ARGUMENT");
  });
});

test("a missing, malformed, or non-object input is refused with its own code", () => {
  withFixtures(({ home, dir }) => {
    const missing = runCli(home, ["attachment", "import"]);
    assert.equal(missing.envelope.data.code, "ATTACHMENT_IMPORT_INPUT_INVALID");

    const malformed = runCli(home, ["attachment", "import", "--input", "-"], { input: "{not json" });
    assert.equal(malformed.envelope.data.code, "ATTACHMENT_IMPORT_INPUT_INVALID");

    const array = runCli(home, ["attachment", "import", "--input", "-"], { input: "[]" });
    assert.equal(array.envelope.data.code, "ATTACHMENT_IMPORT_INPUT_INVALID");
  });
});

test("a request without a valid request id never reaches the file", () => {
  withFixtures(({ home, dir }) => {
    const body = JSON.stringify({ request_id: "req_short", actor: "agent:compose", path: join(dir, "季度 报告.pdf") });
    writeFileSync(join(dir, "季度 报告.pdf"), "%PDF-1.7 quarterly");
    const { result, envelope } = runCli(home, ["attachment", "import", "--input", "-"], { input: body });
    assert.equal(result.status, 1);
    assert.equal(envelope.data.code, "ATTACHMENT_IMPORT_INPUT_INVALID");
  });
});

test("invalid import fields are rejected before an absent database is created", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-import-invalid-"));
  try {
    const valid = { request_id: "req_12345678", actor: "agent:compose", path: join(home, "file.pdf") };
    const requests = [
      {},
      { ...valid, request_id: "req_short" },
      { ...valid, actor: "  " },
      { ...valid, path: "relative/file.pdf" },
      { ...valid, sensitivity: "secret" },
      { ...valid, extra: true },
    ];
    for (const request of requests) {
      const { result, envelope } = runCli(home, ["attachment", "import", "--input", "-"], { input: JSON.stringify(request) });
      assert.equal(result.status, 1);
      assert.equal(envelope.code, "ATTACHMENT_IMPORT_INPUT_INVALID");
      assert.equal(envelope.side_effects.local_write, false);
      assert.equal(existsSync(join(home, "data", "mail.db")), false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("import failures report possible local writes after opening the database", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-import-failure-effects-"));
  try {
    const input = JSON.stringify({ request_id: "req_12345678", actor: "agent:compose", path: join(home, "missing.pdf") });
    const { result, envelope } = runCli(home, ["attachment", "import", "--input", "-"], { input });
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(home, "data", "mail.db")), true);
    assert.equal(envelope.side_effects.local_write, true);
    assert.equal(envelope.retryable, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an unknown subcommand reports once instead of falling through into a backfill", () => {
  withFixtures(({ home }) => {
    const { result, envelope } = runCli(home, ["attachment", "backfill-everything"]);
    assert.equal(result.status, 1);
    assert.equal(envelope.code, "ATTACHMENT_REGISTER_INVALID");
    assert.equal(envelope.message, "Unknown subcommand: backfill-everything");
  });
});

test("the documented `attachment --all` shorthand still backfills", () => {
  withFixtures(({ home }) => {
    const { result, envelope } = runCli(home, ["attachment", "--all"]);
    assert.equal(result.status, 0);
    assert.equal(envelope.code, "ATTACHMENT_REGISTER_READY");
  });
});

test("the register subcommand keeps its existing behaviour", () => {
  withFixtures(({ home }) => {
    const { result, envelope } = runCli(home, ["attachment", "register", "--all"]);
    assert.equal(result.status, 0);
    assert.equal(envelope.code, "ATTACHMENT_REGISTER_READY");
    assert.deepEqual(envelope.data.registered, []);
  });
});
