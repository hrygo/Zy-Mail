import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CLI = join(process.cwd(), "bin", "zy-mail.js");
const TEXT = "关于开展同业案例征集的通知\n第二行正文。\n";

const SEED = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";

const home = process.env.ZYMAIL_HOME;
const db = createDatabase(join(home, "data", "mail.db"));
initSchema(db);
db.prepare(\`INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction, thread_id)
            VALUES ('<t1@test>', '案例征集材料', 'sender@example.test', '2026-11-09T00:00:00Z', '正文', 'inbound', 't-cli')\`).run();
const emailId = Number(db.prepare("SELECT id FROM emails WHERE message_id = '<t1@test>'").get().id);
const directory = join(home, "data", "attachments", "email-" + emailId);
mkdirSync(directory, { recursive: true });
const files = { "case.txt": ["utf8", "关于开展同业案例征集的通知\\n第二行正文。\\n"], "notice.pdf": ["latin1", "%PDF-1.3\\n1 0 obj\\n%%EOF\\n"], "broken.docx": ["latin1", "PK\\x03\\x04not-a-real-zip"] };
const ids = {};
for (const [name, [encoding, contents]] of Object.entries(files)) {
  const buffer = Buffer.from(contents, encoding);
  writeFileSync(join(directory, name), buffer);
  db.prepare(\`INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path)
              VALUES (?, ?, 'application/octet-stream', ?, ?)\`).run(emailId, name, buffer.length, "email-" + emailId + "/" + name);
  ids[name] = Number(db.prepare("SELECT id FROM attachments WHERE email_id = ? ORDER BY id DESC LIMIT 1").get(emailId).id);
}
db.close();
process.stdout.write(JSON.stringify(ids));
`;

// The maintenance lock lives under ZYMAIL_HOME, so the fixture must build its
// database in a child process that already has the temporary home in its env.
function seed() {
  const home = mkdtempSync(join(tmpdir(), "zymail-attachment-text-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", SEED], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { home, ids: JSON.parse(result.stdout), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function run(home, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...extraEnv },
    encoding: "utf8",
  });
  let envelope = null;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    envelope = null;
  }
  return { status: result.status, envelope, stderr: result.stderr };
}

test("attachment text pages a real text artifact and reports parsed", () => {
  const fixture = seed();
  try {
    const args = ["attachment", "text", "--id", String(fixture.ids["case.txt"])];
    const full = TEXT;
    let offset = 0;
    let collected = "";
    for (let page = 0; page < 20; page += 1) {
      const { envelope } = run(fixture.home, [...args, "--offset", String(offset), "--max-chars", "5"]);
      assert.equal(envelope.status, "ready");
      assert.equal(envelope.code, "ATTACHMENT_TEXT_READY");
      assert.equal(envelope.data.text_state, "parsed");
      assert.equal(envelope.data.signed, false);
      assert.equal(envelope.data.parsed_path, "email-1/case.txt");
      assert.equal(typeof envelope.data.local_path, "string");
      assert.match(envelope.data.file_sha256, /^[0-9a-f]{64}$/);
      assert.match(envelope.data.text_hash, /^sha256:[0-9a-f]{64}$/);
      assert.equal(Object.hasOwn(envelope.data, "content_hash"), false);
      collected += envelope.data.text;
      if (envelope.data.next_offset === null) break;
      offset = envelope.data.next_offset;
    }
    assert.equal(collected, full);
  } finally {
    fixture.cleanup();
  }
});

test("attachment text refuses to hand a PDF over as text", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, ["attachment", "text", "--id", String(fixture.ids["notice.pdf"])]);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "ATTACHMENT_TEXT_UNAVAILABLE");
    assert.equal(envelope.data.text_state, "raw_only");
    assert.equal(envelope.data.text, "");
    assert.equal(envelope.data.next_offset, null);
    assert.equal(envelope.data.parsed_path, "email-1/notice.pdf");
    assert.equal(typeof envelope.data.local_path, "string");
    assert.match(envelope.data.file_sha256, /^[0-9a-f]{64}$/);
    assert.equal(envelope.data.text_hash, null);
    assert.equal(Object.hasOwn(envelope.data, "content_hash"), false);
    assert.equal(envelope.retryable, false);
  } finally {
    fixture.cleanup();
  }
});

test("attachment text keeps the run binding optional and rejects a bad id", () => {
  const fixture = seed();
  try {
    const bad = run(fixture.home, ["attachment", "text"]);
    assert.equal(bad.status, 1);
    assert.equal(bad.envelope.status, "failed");

    const withRun = run(fixture.home, ["attachment", "text", "--id", String(fixture.ids["case.txt"]), "--run-id", "run-does-not-exist"]);
    assert.equal(withRun.envelope.status, "failed");
    assert.notEqual(withRun.envelope.code, "ATTACHMENT_TEXT_READY");
  } finally {
    fixture.cleanup();
  }
});

test("attachment text refuses a missing mailbox without creating a database", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-attachment-text-missing-"));
  try {
    const { status, envelope } = run(home, ["attachment", "text", "--id", "1"]);
    assert.equal(status, 1);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "DB_NOT_INITIALIZED");
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("attachment text can parse a local document without downloading or writing", () => {
  const fixture = seed();
  try {
    // A document whose parser rejects it must not come back as text: the honest
    // outcome is "still not readable" with the failure named.
    const { envelope } = run(fixture.home, ["attachment", "text", "--id", String(fixture.ids["broken.docx"]), "--local-parse"]);
    assert.equal(envelope.code, "ATTACHMENT_TEXT_UNAVAILABLE");
    assert.equal(envelope.data.text_state, "raw_only");
    assert.equal(envelope.data.parsed_via, "local_parse");
    assert.match(envelope.data.reason, /^parse_failed:/);
    assert.equal(envelope.data.text, "");
    // Parsing is a local read: nothing is written and no remote side is claimed.
    assert.equal(envelope.side_effects.local_write, false);
    assert.equal(envelope.side_effects.remote_read, false);
    assert.equal(envelope.side_effects.remote_write, false);
  } finally {
    fixture.cleanup();
  }
});

test("attachment text rejects formats with no run-bound document parser", () => {
  const fixture = seed();
  try {
    const { envelope } = run(fixture.home, [
      "attachment", "text", "--id", String(fixture.ids["case.txt"]), "--run-id", "run-any", "--local-parse",
    ]);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "ATTACHMENT_TEXT_LOCAL_PARSE_CONFLICT");
  } finally {
    fixture.cleanup();
  }
});


test("attachment CLI reads selected pages of a long local PDF without writing", {skip:process.platform === "win32"}, () => {
  const fixture=seed();
  try {
    const bin=join(fixture.home,"fixture-bin");mkdirSync(bin);
    const raw=join(fixture.home,"pdf-output.txt");
    writeFileSync(raw,Array.from({length:52},(_,i)=>`page ${i+1} ${"x".repeat(900)}`).join("\f")+"\f");
    writeFileSync(join(bin,"pdftotext"),`#!/bin/sh\ncat "${raw}"\n`,{mode:0o755});
    const args=["attachment","text","--id",String(fixture.ids["notice.pdf"]),"--local-parse","--pages","35-52","--max-chars","8000"];
    let offset=0, collected="";
    do {
      const {status,envelope}=run(fixture.home,[...args,"--offset",String(offset)],{PATH:`${bin}:${process.env.PATH}`});
      assert.equal(status,0,JSON.stringify(envelope));assert.equal(envelope.data.pages_total,52);
      assert.equal(envelope.side_effects.local_write,false);assert.equal(envelope.side_effects.remote_read,false);
      collected+=envelope.data.text;offset=envelope.data.next_offset;
    } while(offset!==null);
    assert.match(collected,/\[p35\]\npage 35/);assert.match(collected,/\[p52\]\npage 52/);
    assert.doesNotMatch(collected,/\[p34\]/);
  } finally {fixture.cleanup();}
});

test("PDF page selectors reject incompatible and malformed requests before reading the database", () => {
  const home=mkdtempSync(join(tmpdir(),"zymail-pdf-pages-invalid-"));
  try {
    for(const extra of [["--pages","35-52"],["--local-parse","--pages","52-35"],["--local-parse","--pages","0-1"],["--local-parse","--run-id","run_fixture","--pages","1"]]) {
      const {status,envelope}=run(home,["attachment","text","--id","1",...extra]);
      assert.equal(status,1);assert.equal(envelope.status,"failed");
      assert.equal(existsSync(join(home,"data","mail.db")),false);
    }
  } finally {rmSync(home,{recursive:true,force:true});}
});

test("PDF page ranges preserve the missing local extractor reason", (t) => {
  const fixture = seed();
  t.after(fixture.cleanup);
  const emptyPath = join(fixture.home, "no-tools");
  mkdirSync(emptyPath);
  const args = ["attachment", "text", "--id", String(fixture.ids["notice.pdf"]), "--local-parse"];

  for (const selector of [[], ["--pages", "1"]]) {
    const { status, envelope } = run(fixture.home, [...args, ...selector], { PATH: emptyPath });
    assert.equal(envelope.code, "ATTACHMENT_TEXT_UNAVAILABLE");
    assert.equal(status, 0);
    assert.equal(envelope.data.text_state, "raw_only");
    assert.equal(envelope.data.reason, "pdf_tool_missing");
    assert.equal(envelope.data.page_range, selector[1]);
    assert.equal(envelope.data.pages_total, undefined);
  }
});

test("PDF page ranges preserve OCR status and known bounds for blank pages", { skip: process.platform === "win32" }, (t) => {
  const fixture = seed();
  t.after(fixture.cleanup);
  const bin = join(fixture.home, "fixture-bin");
  mkdirSync(bin);
  const tool = join(bin, "pdftotext");
  const args = ["attachment", "text", "--id", String(fixture.ids["notice.pdf"]), "--local-parse"];

  for (const [output, withoutText, selectors] of [
    ["\\014\\014", 2, [["--pages", "1-2"], []]],
    ["Read first page\\014\\014", 1, [["--pages", "2"]]],
  ]) {
    writeFileSync(tool, `#!/bin/sh\nprintf '${output}'\n`, { mode: 0o755 });
    for (const selector of selectors) {
      const { status, envelope } = run(fixture.home, [...args, ...selector], { PATH: bin });
      assert.equal(envelope.code, "ATTACHMENT_TEXT_UNAVAILABLE");
      assert.equal(status, 0);
      assert.equal(envelope.data.text_state, "raw_only");
      assert.equal(envelope.data.reason, "ocr_required");
      assert.equal(envelope.data.text, "");
      assert.equal(envelope.data.pages_total, 2);
      assert.equal(envelope.data.pages_without_text, withoutText);
      assert.deepEqual(envelope.data.pages_returned, []);
      assert.equal(envelope.data.page_range, selector[1]);
    }
    const outside = run(fixture.home, [...args, "--pages", "3"], { PATH: bin });
    assert.equal(outside.status, 1);
    assert.equal(outside.envelope.code, "ATTACHMENT_PAGE_RANGE_INVALID");
  }

  writeFileSync(tool, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const unreadable = run(fixture.home, [...args, "--pages", "1"], { PATH: bin });
  assert.equal(unreadable.status, 0);
  assert.equal(unreadable.envelope.code, "ATTACHMENT_TEXT_UNAVAILABLE");
  assert.equal(unreadable.envelope.data.reason, "pdf_parse_failed");
});

test("PDF page ranges reject a non-PDF even when a local parser is requested", (t) => {
  const fixture = seed();
  t.after(fixture.cleanup);
  const { status, envelope } = run(fixture.home, [
    "attachment", "text", "--id", String(fixture.ids["broken.docx"]), "--local-parse", "--pages", "1",
  ]);
  assert.equal(status, 1);
  assert.equal(envelope.code, "ATTACHMENT_PAGE_RANGE_INVALID");
});
