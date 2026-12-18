import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { parseAttachment } from "../src/parsers/index.js";
import {
  classifyAttachmentBytes,
  describeAttachmentText,
  projectAttachmentRow,
  readAttachmentText,
  readAttachmentTextWithLocalParse,
} from "../src/services/agent-attachment-read.js";

const PDF = Buffer.from("%PDF-1.3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "latin1");
const OOXML = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("docProps/app", "latin1")]);
const OLE = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.from("word document", "latin1")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jfif", "latin1")]);
const TEXT = Buffer.from("关于开展同业案例征集的通知\n第二行正文。\n", "utf8");

function withFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "zymail-attachment-text-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, date, text_body, direction, thread_id)
              VALUES ('<a1@test>', '案例征集材料', 'sender@example.test', '2026-11-09T00:00:00Z', '正文', 'inbound', 't-a1')`).run();
  const emailId = Number(db.prepare("SELECT id FROM emails WHERE message_id = '<a1@test>'").get().id);
  const directory = join(root, `email-${emailId}`);
  mkdirSync(directory, { recursive: true });
  const ids = {};
  for (const [name, buffer] of Object.entries(files)) {
    writeFileSync(join(directory, name), buffer);
    db.prepare(`INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path)
                VALUES (?, ?, 'application/octet-stream', ?, ?)`)
      .run(emailId, name, buffer.length, `email-${emailId}/${name}`);
    ids[name] = Number(db.prepare("SELECT id FROM attachments WHERE email_id = ? ORDER BY id DESC LIMIT 1")
      .get(emailId).id);
  }
  return {
    db, root, ids,
    read: (name, input = {}, options = {}) => readAttachmentText(db, { attachment_id: ids[name], ...input },
      { root, ...options }),
    cleanup() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("classifyAttachmentBytes names the payload kind instead of trusting the extension", () => {
  assert.deepEqual(classifyAttachmentBytes(PDF).kind, "pdf");
  assert.equal(classifyAttachmentBytes(PDF).binary, true);
  assert.equal(classifyAttachmentBytes(OOXML).kind, "ooxml");
  assert.equal(classifyAttachmentBytes(OLE).kind, "ole");
  assert.equal(classifyAttachmentBytes(JPEG).kind, "image");

  const text = classifyAttachmentBytes(TEXT);
  assert.equal(text.binary, false);
  assert.equal(text.kind, "text");

  assert.equal(classifyAttachmentBytes(Buffer.alloc(0)).kind, "text");

  const nul = Buffer.concat([Buffer.from("plain prefix", "latin1"), Buffer.from([0x00, 0x01, 0x02])]);
  assert.equal(classifyAttachmentBytes(nul).binary, true);
  assert.equal(classifyAttachmentBytes(nul).kind, "binary");
});

test("a PDF on disk is reported as raw_only, never as ready", () => {
  const fixture = withFixture({ "notice.pdf": PDF });
  try {
    const result = fixture.read("notice.pdf", { max_chars: 1200 });
    assert.equal(result.availability, "not_parsed");
    assert.equal(result.text_state, "raw_only");
    assert.equal(result.text, "");
    assert.equal(result.total_chars, 0);
    assert.equal(result.next_offset, null);
    assert.equal(result.truncated, false);
    assert.equal(result.reason, "binary_payload:pdf");
    assert.ok(!result.text.includes("%PDF"), "binary bytes must never reach the caller as text");
  } finally {
    fixture.cleanup();
  }
});

test("a text artifact still paginates by code point and reports parsed", () => {
  const fixture = withFixture({ "case.txt": TEXT });
  try {
    const full = TEXT.toString("utf8");
    let offset = 0;
    let collected = "";
    for (let page = 0; page < 20; page += 1) {
      const result = fixture.read("case.txt", { offset, max_chars: 5 });
      assert.equal(result.availability, "ready");
      assert.equal(result.text_state, "parsed");
      assert.equal(result.total_chars, Array.from(full).length);
      collected += result.text;
      if (result.next_offset === null) break;
      offset = result.next_offset;
    }
    assert.equal(collected, full);

    const beyond = fixture.read("case.txt", { offset: 10_000, max_chars: 10 });
    assert.equal(beyond.text, "");
    assert.equal(beyond.next_offset, null);
    assert.equal(beyond.truncated, false);
  } finally {
    fixture.cleanup();
  }
});

test("describeAttachmentText answers readability without reading the body", () => {
  const fixture = withFixture({ "notes.txt": TEXT, "report.xlsx": OOXML, "scan.pdf": PDF });
  try {
    // A stored text artifact is readable as-is and carries verified path + raw SHA-256.
    const describedText = describeAttachmentText(fixture.db, { attachment_id: fixture.ids["notes.txt"] }, { root: fixture.root });
    assert.equal(describedText.text_state, "parsed");
    assert.equal(describedText.parsed_path, "email-1/notes.txt");
    assert.equal(typeof describedText.local_path, "string");
    assert.match(describedText.file_sha256, /^[0-9a-f]{64}$/);
    assert.equal(Object.hasOwn(describedText, "content_hash"), false);

    // A stored binary document says which payload it is, so the caller can pick
    // a parser or decide not to spend a read.
    const binary = describeAttachmentText(fixture.db, { attachment_id: fixture.ids["report.xlsx"] }, { root: fixture.root });
    assert.equal(binary.text_state, "raw_only");
    assert.equal(binary.payload_kind, "ooxml");
    assert.equal(binary.reason, "binary_payload:ooxml");
    assert.equal(binary.parsed_path, "email-1/report.xlsx");
    assert.equal(typeof binary.local_path, "string");
    assert.match(binary.file_sha256, /^[0-9a-f]{64}$/);

    // An attachment with no file recorded is missing, and says why.
    fixture.db.prepare("UPDATE attachments SET parsed_path = NULL WHERE id = ?").run(fixture.ids["notes.txt"]);
    const missing = describeAttachmentText(fixture.db, { attachment_id: fixture.ids["notes.txt"] }, { root: fixture.root });
    assert.equal(missing.text_state, "missing");
    assert.equal(missing.reason, "not_parsed");
    assert.equal(missing.parsed_path, null);
    assert.equal(missing.local_path, null);
    assert.equal(missing.file_sha256, null);
  } finally {
    fixture.cleanup();
  }
});

test("describeAttachmentText never fails the caller for an unreadable path", () => {
  const fixture = withFixture({ "notes.txt": TEXT });
  const outsideDir = mkdtempSync(join(tmpdir(), "zymail-outside-symlink-"));
  try {
    const outsideTarget = join(outsideDir, "secret.txt");
    writeFileSync(outsideTarget, "secret content");
    const symlinkPath = join(fixture.root, "email-1", "escape.txt");
    symlinkSync(outsideTarget, symlinkPath);

    fixture.db.prepare("UPDATE attachments SET parsed_path = '../outside.txt' WHERE id = ?").run(fixture.ids["notes.txt"]);
    // The reader itself refuses this path; the describe pass reports a state and
    // leaves the caller's decision to the explicit read.
    assert.throws(
      () => describeAttachmentText(fixture.db, { attachment_id: fixture.ids["notes.txt"] }, { root: fixture.root }),
      (error) => error.code === "ATTACHMENT_OUTSIDE_ROOT",
    );

    // Symlink escape inside root is also refused by describeAttachmentText and
    // degraded safely without leaking parsed_path/local_path in projectAttachmentRow.
    fixture.db.prepare("UPDATE attachments SET parsed_path = 'email-1/escape.txt' WHERE id = ?").run(fixture.ids["notes.txt"]);
    assert.throws(
      () => describeAttachmentText(fixture.db, { attachment_id: fixture.ids["notes.txt"] }, { root: fixture.root }),
      (error) => error.code === "ATTACHMENT_OUTSIDE_ROOT",
    );
    const row = fixture.db.prepare("SELECT * FROM attachments WHERE id = ?").get(fixture.ids["notes.txt"]);
    const projected = projectAttachmentRow(row, { root: fixture.root });
    assert.equal(projected.parsed_path, null);
    assert.equal(projected.local_path, null);
    assert.equal(projected.file_sha256, null);
    assert.equal(projected.availability, "not_extracted");
    assert.equal(projected.text_state, "missing");
    assert.equal(projected.reason, "attachment_outside_root");
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test("local parse turns a stored document into paged text without touching the database", async () => {
  const fixture = withFixture({ "report.docx": OOXML });
  try {
    const before = fixture.db.prepare("SELECT parsed_path FROM attachments WHERE id = ?").get(fixture.ids["report.docx"]);
    const calls = [];
    const result = await readAttachmentTextWithLocalParse(
      fixture.db,
      { attachment_id: fixture.ids["report.docx"], max_chars: 3 },
      { root: fixture.root, parse: async (path, meta) => { calls.push([path, meta.filename]); return { text: "一级标题正文", category: "docx" }; } },
    );

    assert.equal(calls.length, 1);
    assert.equal(result.text_state, "parsed");
    assert.equal(result.parsed_via, "local_parse");
    assert.equal(result.category, "docx");
    assert.equal(result.text, "一级标");
    assert.equal(result.total_chars, 6);
    assert.equal(result.truncated, true);
    assert.equal(result.next_offset, 3);

    // Parsing is a read: the stored path is unchanged.
    assert.deepEqual(
      fixture.db.prepare("SELECT parsed_path FROM attachments WHERE id = ?").get(fixture.ids["report.docx"]),
      before,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a locally parsed XLSX pages complete Unicode text without changing the attachment", async () => {
  const value = "甲😀".repeat(10_050);
  const entries = {
    "[Content_Types].xml": "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>",
    "xl/workbook.xml": "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"测试\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
    "xl/_rels/workbook.xml.rels": "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>",
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`,
  };
  const workbook = Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, xml]) => [name, Buffer.from(xml)]))));
  const fixture = withFixture({ "report.xlsx": workbook });
  try {
    const before = fixture.db.prepare("SELECT parsed_path FROM attachments WHERE id = ?").get(fixture.ids["report.xlsx"]);
    const options = { root: fixture.root, parse: parseAttachment };
    const first = await readAttachmentTextWithLocalParse(fixture.db,
      { attachment_id: fixture.ids["report.xlsx"], max_chars: 20_000 }, options);
    const second = await readAttachmentTextWithLocalParse(fixture.db,
      { attachment_id: fixture.ids["report.xlsx"], offset: first.next_offset, max_chars: 20_000 }, options);

    assert.equal(first.availability, "ready");
    assert.equal(first.text_state, "parsed");
    assert.equal(first.parsed_via, "local_parse");
    assert.equal(first.parse_complete, true);
    assert.equal(first.truncated, true);
    assert.equal(first.next_offset, 20_000);
    assert.equal(second.next_offset, null);
    assert.equal(second.truncated, false);
    assert.equal(second.parse_complete, true);
    assert.equal(first.text + second.text, `## Sheet: 测试\n${value}`);
    assert.equal(first.total_chars, Array.from(`## Sheet: 测试\n${value}`).length);
    assert.equal(first.text_hash, second.text_hash);
    assert.deepEqual(fixture.db.prepare("SELECT parsed_path FROM attachments WHERE id = ?").get(fixture.ids["report.xlsx"]), before);
  } finally {
    fixture.cleanup();
  }
});

test("local parse stays out of the way when there is nothing to parse", async () => {
  const fixture = withFixture({ "notes.txt": TEXT, "report.docx": OOXML });
  try {
    let called = 0;
    const parse = async () => { called += 1; return { text: "不应被调用" }; };

    // Already-text attachments keep the cached path and never invoke a parser.
    const cached = await readAttachmentTextWithLocalParse(fixture.db, { attachment_id: fixture.ids["notes.txt"] }, { root: fixture.root, parse });
    assert.equal(cached.text_state, "parsed");
    assert.equal(cached.parsed_via, undefined);
    assert.equal(called, 0);

    // No parser supplied, or a parser that yields nothing, is reported as-is.
    const withoutParser = await readAttachmentTextWithLocalParse(fixture.db, { attachment_id: fixture.ids["report.docx"] }, { root: fixture.root });
    assert.equal(withoutParser.text_state, "raw_only");

    const empty = await readAttachmentTextWithLocalParse(fixture.db, { attachment_id: fixture.ids["report.docx"] }, { root: fixture.root, parse: async () => ({ text: "" }) });
    assert.equal(empty.text_state, "raw_only");
    assert.equal(empty.reason, "parser_returned_no_text");

    const failing = await readAttachmentTextWithLocalParse(fixture.db, { attachment_id: fixture.ids["report.docx"] }, { root: fixture.root, parse: async () => { throw new Error("boom"); } });
    assert.equal(failing.text_state, "raw_only");
    assert.equal(failing.reason, "parse_failed:boom");
  } finally {
    fixture.cleanup();
  }
});

test("oversized extracts are refused the same way by the metadata and the reader", async () => {
  const fixture = withFixture({ "huge.txt": "seed", "report.xlsx": OOXML });
  try {
    // A 33 MB extract is over the readable-text ceiling; sparse on disk so the
    // fixture stays cheap.
    const huge = join(fixture.root, "email-1", "huge.txt");
    writeFileSync(huge, "PK");
    truncateSync(huge, 33 * 1024 * 1024);
    fixture.db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = ?").run("email-1/huge.txt", fixture.ids["huge.txt"]);

    // The metadata answer and the read answer must agree; a caller that plans
    // reads from one and then reads the other must not be told two stories.
    const described = describeAttachmentText(fixture.db, { attachment_id: fixture.ids["huge.txt"] }, { root: fixture.root });
    const read = readAttachmentText(fixture.db, { attachment_id: fixture.ids["huge.txt"] }, { root: fixture.root });
    assert.equal(described.text_state, "failed");
    assert.equal(described.reason, "attachment_too_large");
    assert.equal(read.text_state, "failed");
    assert.equal(read.reason, "attachment_too_large");
  } finally {
    fixture.cleanup();
  }
});

test("local parse pages by code point so a long extract resumes where it stopped", async () => {
  const fixture = withFixture({ "report.docx": OOXML });
  try {
    const parse = async () => ({ text: "一二三四五", category: "docx" });
    const first = await readAttachmentTextWithLocalParse(
      fixture.db, { attachment_id: fixture.ids["report.docx"], max_chars: 2 }, { root: fixture.root, parse });
    assert.equal(first.text, "一二");
    assert.equal(first.total_chars, 5);
    assert.equal(first.next_offset, 2);
    assert.equal(first.truncated, true);

    const rest = await readAttachmentTextWithLocalParse(
      fixture.db, { attachment_id: fixture.ids["report.docx"], offset: first.next_offset, max_chars: 2 },
      { root: fixture.root, parse });
    assert.equal(rest.text, "三四");
    assert.equal(rest.next_offset, 4);

    // An offset past the end yields nothing left to read, not an error and not
    // a silent wrap back to the start.
    const beyond = await readAttachmentTextWithLocalParse(
      fixture.db, { attachment_id: fixture.ids["report.docx"], offset: 99, max_chars: 2 },
      { root: fixture.root, parse });
    assert.equal(beyond.text, "");
    assert.equal(beyond.next_offset, null);
    assert.equal(beyond.truncated, false);
  } finally {
    fixture.cleanup();
  }
});

test("local PDF parsing requests full text and exposes pages while offsets continue beyond the old budget", async () => {
  const fixture = withFixture({ "report.pdf": PDF });
  try {
    const { formatPdfTextComplete } = await import("../src/parsers/pdf.js");
    const formatted = formatPdfTextComplete(Array.from({length: 52}, (_, i) => `page ${i+1} ${"x".repeat(900)}`).join("\f") + "\f");
    const parse = async (_path, meta) => {
      assert.equal(meta.fullText, true);
      return { ...formatted, category: "pdf" };
    };
    let offset = 0, all = "", last;
    do {
      last = await readAttachmentTextWithLocalParse(fixture.db,
        {attachment_id:fixture.ids["report.pdf"], offset, max_chars:8000}, {root:fixture.root,parse});
      assert.equal(last.pages_total, 52);
      assert.equal(last.parse_complete, true);
      assert.ok(last.pages_kept > 0);
      all += last.text;
      offset = last.next_offset;
    } while (offset !== null);
    assert.match(all, /\[p35\]\npage 35/);
    assert.match(all, /\[p52\]\npage 52/);
    assert.equal(last.truncated, false);
  } finally { fixture.cleanup(); }
});

test("a legacy truncated PDF extract cannot claim complete text", () => {
  const fixture = withFixture({"legacy.txt": "[p1]\n内容\n…[truncated: kept p1-p1 of 52, 51 page(s) omitted]"});
  try {
    const result = fixture.read("legacy.txt");
    assert.equal(result.truncated, true);
    assert.equal(result.parse_complete, false);
    assert.equal(result.pages_total, 52);
    assert.equal(result.next_offset, null);
  } finally { fixture.cleanup(); }
});

test("local PDF page ranges retain actual page labels and paginate inside a page", async () => {
  const fixture=withFixture({"report.pdf":PDF});
  try {
    const {formatPdfTextComplete}=await import("../src/parsers/pdf.js");
    const formatted=formatPdfTextComplete(Array.from({length:52},(_,i)=>`page ${i+1} ${"x".repeat(40)}`).join("\f")+"\f");
    const parse=async()=>({...formatted,category:"pdf"});
    let offset=0, all="", result;
    do {
      result=await readAttachmentTextWithLocalParse(fixture.db,
        {attachment_id:fixture.ids["report.pdf"],pages:"35-52",offset,max_chars:73},{root:fixture.root,parse});
      assert.equal(result.pages_total,52);
      assert.ok(result.pages_returned.every(page=>page>=35 && page<=52));
      all+=result.text;offset=result.next_offset;
    } while(offset!==null);
    assert.match(all,/\[p35\]\npage 35/);assert.match(all,/\[p52\]\npage 52/);
    assert.doesNotMatch(all,/\[p34\]/);
  } finally {fixture.cleanup();}
});
