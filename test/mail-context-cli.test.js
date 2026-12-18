import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { COMMAND_CATALOG, getCommand } from "../src/cli/command-catalog.js";
import { commandReferencesMatch, generateCommandReference } from "../scripts/generate-command-reference.js";

import { insertEmail } from "./helpers/pipeline-fixtures.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "bin/zy-mail.js");
const SCRIPT = resolve(ROOT, "scripts/pipeline/mail-context.js");

function createHome(seed) {
  const home = mkdtempSync(join(tmpdir(), "zymail-mail-context-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(join(home, "data", "mail.db"));
  initSchema(db);
  const seeded = seed(db);
  db.close();
  return { home, ...seeded };
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

function runBin(home, args, { agentJson = false } = {}) {
  const env = { ...process.env, ZYMAIL_HOME: home };
  delete env.ZYMAIL_AGENT_JSON;
  const result = spawnSync(process.execPath, [BIN, "mail", "context", ...args, ...(agentJson ? ["--agent-json"] : [])], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(result.error, undefined);
  return result;
}

function runScriptWithAgentEnv(home, args) {
  const result = spawnSync(process.execPath, [SCRIPT, "context", ...args], {
    cwd: ROOT,
    env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_AGENT_JSON: "1" },
    encoding: "utf8",
  });
  assert.equal(result.error, undefined);
  return result;
}

function parseResult(result) {
  assert.equal(result.stdout.trim().split("\n").length > 0, true);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.product, "zy-mail");
  assert.equal(payload.command, "mail");
  assert.equal(typeof payload.side_effects, "object");
  return payload;
}

function assertNoRemoteEffects(payload) {
  assert.equal(payload.side_effects.remote_read, false);
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.external_notification, false);
  assert.equal(payload.side_effects.destructive_remote, false);
}

test("reads one email through the public mail context command and keeps local effects explicit", () => {
  const fixture = createHome((db) => ({
    emailId: insertEmail(db, {
      message_id: "mail-context-cli-single",
      subject: "CLI 上下文",
      from_name: "Alice",
      from_addr: "alice@example.test",
      text_body: "第一行\r\n第二行",
      date: "2026-09-05T09:00:00+08:00",
    }),
  }));
  try {
    const result = runBin(fixture.home, ["--email", String(fixture.emailId)], { agentJson: true });
    assert.equal(result.status, 0);
    const payload = parseResult(result);
    assert.equal(payload.status, "ready");
    assert.equal(payload.code, "MAIL_CONTEXT_READY");
    assert.equal(payload.data.email_id, fixture.emailId);
    assert.equal(payload.data.subject, "CLI 上下文");
    assert.equal(payload.data.text, "第一行\n第二行");
    assert.equal(payload.side_effects.local_read, true);
    // A context read used to report a local write because it opened the
    // database read-write; it now opens it read-only and says so.
    assert.equal(payload.side_effects.local_write, false);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(fixture.home);
  }
});

test("reads a thread chronologically, truncates Unicode by code point, and exposes safe attachment metadata", () => {
  const fixture = createHome((db) => {
    const olderId = insertEmail(db, {
      message_id: "mail-context-cli-thread-a",
      thread_id: undefined,
      subject: "同一线程",
      text_body: "甲😀乙",
      date: "2026-09-05T09:00:00+08:00",
    });
    const newerId = insertEmail(db, {
      message_id: "mail-context-cli-thread-b",
      subject: "同一线程",
      text_body: "后续",
      date: "2026-09-05T10:00:00+08:00",
    });
    db.prepare("UPDATE emails SET thread_id = ? WHERE id IN (?, ?)").run("thread-cli-safe", olderId, newerId);
    db.prepare(`
      INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newerId, "remote-hidden-id", "/private/report.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 42, "/Users/private/report.xlsx", "private summary", "finance");
    return { olderId, newerId };
  });
  try {
    const result = runBin(fixture.home, ["--thread", "thread-cli-safe", "--max-chars", "2", "--include-attachments"]);
    assert.equal(result.status, 0);
    const payload = parseResult(result);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.thread_id, "thread-cli-safe");
    assert.equal(payload.data.count, 2);
    assert.deepEqual(payload.data.emails.map((email) => email.email_id), [fixture.olderId, fixture.newerId]);
    assert.equal(payload.data.emails[0].text, "甲😀");
    assert.equal(payload.data.emails[0].truncated, true);
    assert.deepEqual(payload.data.emails[1].attachments, [{
      attachment_id: 1,
      email_id: fixture.newerId,
      filename: "report.xlsx",
      mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      media_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 42,
      availability: "not_extracted",
      text_state: "missing",
      reason: "attachment_outside_root",
      parsed_path: null,
      local_path: null,
      file_sha256: null,
      category: "finance",
    }]);
    const serialized = JSON.stringify(payload.data);
    assert.equal(serialized.includes("remote-hidden-id"), false);
    assert.equal(serialized.includes("/private/report.xlsx"), false);
    assert.equal(serialized.includes("/Users/private/report.xlsx"), false);
    assert.equal(serialized.includes("object_key"), false);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(fixture.home);
  }
});

test("preserves service selector conflict detection and does not echo selector input", () => {
  const fixture = createHome((db) => {
    const emailId = insertEmail(db, { message_id: "mail-context-cli-conflict" });
    db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run("thread-cli-a", emailId);
    return { emailId };
  });
  try {
    const sameThread = runBin(fixture.home, ["--email", String(fixture.emailId), "--thread", "thread-cli-a"]);
    assert.equal(sameThread.status, 0);
    const sameThreadPayload = parseResult(sameThread);
    assert.equal(sameThreadPayload.status, "ready");
    assert.equal(sameThreadPayload.data.count, 1);

    const result = runBin(fixture.home, ["--email", String(fixture.emailId), "--thread", "thread-cli-b"]);
    assert.equal(result.status, 1);
    const payload = parseResult(result);
    assert.equal(payload.status, "failed");
    assert.equal(payload.code, "AGENT_CONTEXT_SELECTOR_CONFLICT");
    assert.equal(JSON.stringify(payload).includes("thread-cli-b"), false);
    assertNoRemoteEffects(payload);
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, false);
  } finally {
    cleanup(fixture.home);
  }
});

test("rejects invalid, empty, unknown, duplicate, and missing arguments before opening SQLite", () => {
  const cases = [
    ["unknown option", ["--nope"]],
    ["missing selector", []],
    ["empty email", ["--email", ""]],
    ["invalid email", ["--email", "0"]],
    ["unsafe email", ["--email", "1.5"]],
    ["missing email value", ["--email"]],
    ["invalid max chars", ["--email", "1", "--max-chars", "20001"]],
    ["missing max chars value", ["--email", "1", "--max-chars"]],
    ["empty thread", ["--thread", "   "]],
    ["newline thread", ["--thread", "bad\nthread"]],
    ["missing thread value", ["--thread"]],
    ["duplicate selector", ["--email", "1", "--email", "1"]],
    ["duplicate attachment flag", ["--email", "1", "--include-attachments", "--include-attachments"]],
    ["unexpected positional", ["context", "--email", "1"]],
  ];
  for (const [name, args] of cases) {
    const home = mkdtempSync(join(tmpdir(), `zymail-mail-context-cli-parse-${name.replaceAll(/[^a-z0-9]+/gi, "-")}-`));
    try {
      const result = runBin(home, args, { agentJson: true });
      assert.equal(result.status, 1, name);
      const payload = parseResult(result);
      assert.equal(payload.status, "failed", name);
      assert.equal(payload.side_effects.local_read, false, name);
      assert.equal(payload.side_effects.local_write, false, name);
      assertNoRemoteEffects(payload);
      assert.equal(existsSync(join(home, "data")), false, name);
      const safePayload = JSON.stringify({ message: payload.message, data: payload.data, warnings: payload.warnings, next_action: payload.next_action });
      for (const token of args.filter((arg) => arg && !arg.startsWith("--") && arg !== "context" && arg.length > 3)) {
        assert.equal(safePayload.includes(token), false, name);
      }
    } finally {
      cleanup(home);
    }
  }
});

test("supports ZYMAIL_AGENT_JSON when invoked directly and has no remote or shell integration", () => {
  const fixture = createHome((db) => ({ emailId: insertEmail(db, { message_id: "mail-context-cli-env" }) }));
  try {
    const result = runScriptWithAgentEnv(fixture.home, ["--email", String(fixture.emailId)]);
    assert.equal(result.status, 0);
    const payload = parseResult(result);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.email_id, fixture.emailId);
    assertNoRemoteEffects(payload);
    const source = readFileSync(SCRIPT, "utf8");
    assert.doesNotMatch(source, /(?:ApiSession|playwright|child_process|credential|\beval\s*\(|\bfetch\s*\()/i);
  } finally {
    cleanup(fixture.home);
  }
});

test("catalog and generated command reference expose zy-mail mail context", () => {
  const command = getCommand("mail");
  assert.ok(command);
  assert.equal(command.group, "data");
  assert.equal(command.script, "mail-context.js");
  assert.equal(command.supportsAgentJson, true);
  assert.equal(command.inputSchema, "command-input-v1");
  assert.equal(command.resultSchema, "command-result-v1");
  assert.deepEqual(command.subcommands.map(({ name }) => name), [
    "context (--email <positive-id> | --thread <thread-id> | --email <id> --thread <same-thread-id>) [--max-chars <1..20000>] [--include-attachments] [--agent-json]",
    "preflight [--agent-json]",
  ]);
  assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "mail").length, 1);
  const reference = readFileSync(resolve(ROOT, "skill/references/command-reference.md"), "utf8");
  assert.equal(commandReferencesMatch(reference, generateCommandReference(COMMAND_CATALOG)), true);
  assert.match(reference, /## zy-mail mail/);
  assert.match(reference, /context \(--email <positive-id>/);
});

test("attachment metadata states whether the text is readable before a caller spends a read", () => {
  // Given a mail whose attachments are one text artifact and one Word document.
  let emailId = null;
  let textId = null;
  let docxId = null;
  const fixture = createHome((db) => {
    emailId = insertEmail(db, {
      message_id: "mail-context-cli-text-state",
      subject: "附件可读性",
      text_body: "见附件",
      date: "2026-09-06T09:00:00+08:00",
    });
    const insert = db.prepare(`
      INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path)
      VALUES (?, ?, ?, ?, ?)
    `);
    textId = Number(insert.run(emailId, "记录.txt", "text/plain", 12, `email-${emailId}/记录.txt`).lastInsertRowid);
    docxId = Number(insert.run(emailId, "报备.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 24, `email-${emailId}/报备.docx`).lastInsertRowid);
  });
  try {
    const directory = join(fixture.home, "data", "attachments", `email-${emailId}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "记录.txt"), "一段可直接读取的附件正文。", "utf8");
    writeFileSync(join(directory, "报备.docx"), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("word/document.xml")]));

    // When the caller asks for the mail context with attachment metadata.
    const result = runBin(fixture.home, ["--email", String(emailId), "--include-attachments"]);
    assert.equal(result.status, 0);
    const payload = parseResult(result);
    const byId = new Map(payload.data.attachments.map((attachment) => [attachment.attachment_id, attachment]));

    // Then it learns which one is readable without spending a read to find out.
    assert.equal(byId.get(textId).text_state, "parsed");
    assert.equal(byId.get(docxId).text_state, "raw_only");
    // And no attachment body was shipped with the metadata.
    for (const attachment of payload.data.attachments) assert.equal("text" in attachment, false);

    // And mail context, query show, query thread, and attachment text all converge on
    // identical parsed_path, local_path, file_sha256, and text_state.
    const showRes = spawnSync(process.execPath, [BIN, "query", "show", String(emailId), "--include-attachments", "--agent-json"], {
      cwd: ROOT,
      env: { ...process.env, ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });
    assert.equal(showRes.status, 0, showRes.stderr);
    const showAtt = JSON.parse(showRes.stdout).data.attachments.find((item) => item.attachment_id === textId);

    const attTextRes = spawnSync(process.execPath, [BIN, "attachment", "text", "--id", String(textId), "--agent-json"], {
      cwd: ROOT,
      env: { ...process.env, ZYMAIL_HOME: fixture.home },
      encoding: "utf8",
    });
    assert.equal(attTextRes.status, 0, attTextRes.stderr);
    const attTextData = JSON.parse(attTextRes.stdout).data;

    const ctxAtt = byId.get(textId);
    assert.equal(ctxAtt.parsed_path, `email-${emailId}/记录.txt`);
    assert.equal(showAtt.parsed_path, ctxAtt.parsed_path);
    assert.equal(attTextData.parsed_path, ctxAtt.parsed_path);
    assert.equal(showAtt.local_path, ctxAtt.local_path);
    assert.equal(attTextData.local_path, ctxAtt.local_path);
    assert.equal(showAtt.file_sha256, ctxAtt.file_sha256);
    assert.equal(attTextData.file_sha256, ctxAtt.file_sha256);
    assert.match(attTextData.text_hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(Object.hasOwn(attTextData, "content_hash"), false);
  } finally {
    cleanup(fixture.home);
  }
});
