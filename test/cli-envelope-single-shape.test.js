import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CLI = join(process.cwd(), "bin", "zy-mail.js");
const LONG_MAIL_TEXT = "甲邮件📬";

const SEED = `
import { join } from "node:path";
import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
const db = createDatabase(join(process.env.ZYMAIL_HOME, "data", "mail.db"));
initSchema(db);
const large = process.argv[1] === "large";
const insert = db.prepare("INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction, thread_id) VALUES (?, ?, 'sender@example.test', ?, ?, 'inbound', ?)");
for (let index = 1; index <= (large ? 6 : 3); index += 1) {
  const body = large ? ${JSON.stringify(LONG_MAIL_TEXT)}.repeat(4501 - index) : "正文";
  insert.run("<s" + index + "@test>", "季度材料 " + index, "2026-11-0" + index + "T00:00:00Z", body, "t-s" + index);
}
db.close();
`;

function seed({ large = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-single-shape-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", SEED, large ? "large" : "short"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function run(home, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    encoding: "utf8",
  });
  return JSON.parse(result.stdout);
}

test("a script-backed command answers under data, with no second shape", () => {
  const fixture = seed();
  try {
    const envelope = run(fixture.home, ["query", "search", "--limit", "2"]);
    assert.equal(envelope.status, "ready");
    assert.ok(Array.isArray(envelope.data.results), "data.results must carry the rows");
    assert.equal(envelope.data.results.length, 2);
    assert.equal(Object.hasOwn(envelope.data, "legacy_result"), false);
  } finally {
    fixture.cleanup();
  }
});

test("a failing script keeps its message on the same level", () => {
  const fixture = seed();
  try {
    const envelope = run(fixture.home, ["query", "show", "999999"]);
    assert.equal(envelope.status, "failed");
    assert.match(String(envelope.data.error), /not found/i);
    assert.equal(Object.hasOwn(envelope.data, "legacy_result"), false);
  } finally {
    fixture.cleanup();
  }
});

test("bounded Chinese and emoji query bodies survive multi-chunk CLI stdout", (t) => {
  const fixture = seed({ large: true });
  t.after(fixture.cleanup);
  const { code, data } = run(fixture.home, [
    "query", "search", "--include-body", "--fields", "id,text_body", "--limit", "6", "--max-chars", "20000",
  ]);
  assert.equal(code, "QUERY_READY");
  assert.ok(data.results.length >= 2);
  assert.ok(Buffer.byteLength(JSON.stringify(data.results)) > 128 * 1024);
  for (const row of data.results) {
    assert.ok(row.text_body === LONG_MAIL_TEXT.repeat(4501 - row.id), `UTF-8 body changed for fixture row ${row.id}`);
  }
});

test("invalid chat-confirmed knowledge input returns one failure envelope without writes", () => {
  const fixture = seed();
  try {
    const input = join(fixture.home, "invalid.json");
    writeFileSync(input, JSON.stringify({commands: []}));
    const envelope = run(fixture.home, ["knowledge", "write-confirmed", "--input", input]);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(envelope.side_effects.remote_write, false);
    assert.equal(Object.hasOwn(envelope.data, "legacy_result"), false);
  } finally {
    fixture.cleanup();
  }
});

test("knowledge projection failure remains a single read-only envelope", () => {
  const fixture=seed();
  try {
    const envelope=run(fixture.home,["knowledge","projection","--entry","invalid/id"]);
    assert.equal(envelope.status,"failed");
    assert.equal(envelope.side_effects.local_write,false);
    assert.equal(envelope.side_effects.remote_read,false);
    assert.equal(Object.hasOwn(envelope.data,"legacy_result"),false);
  } finally { fixture.cleanup(); }
});

test("daily analysis paging failures preserve the single read-only envelope", () => {
  const fixture = seed();
  try {
    const input = join(fixture.home, "invalid-analysis-read.json");
    writeFileSync(input, JSON.stringify({ run_id: "r", report_date: "2026-02-30", section: "handoff" }));
    const envelope = run(fixture.home, ["pipeline", "analysis-read", "--input", input]);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "INVALID_ARGUMENT");
    assert.equal(envelope.side_effects.local_read, false);
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(Object.hasOwn(envelope.data, "legacy_result"), false);
  } finally { fixture.cleanup(); }
});
