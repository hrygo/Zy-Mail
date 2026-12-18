import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { Zip, ZipDeflate, zipSync } from "fflate";
import { parseAttachment } from "../src/parsers/index.js";
import { formatPdfText } from "../src/parsers/pdf.js";

function createZip(path, entries) {
  const binaryEntries = {};
  for (const [name, content] of Object.entries(entries)) {
    binaryEntries[name] = typeof content === "string" ? Buffer.from(content) : new Uint8Array(content);
  }
  writeFileSync(path, Buffer.from(zipSync(binaryEntries)));
  return Promise.resolve();
}

function solidPng(width, height) {
  function pngChunk(type, bytes) {
    const chunk = Buffer.alloc(12 + bytes.length);
    chunk.writeUInt32BE(bytes.length, 0);
    chunk.write(type, 4);
    bytes.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return chunk;
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scanlines = Buffer.alloc(height * (1 + width * 3));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function rewriteCentralDirectorySizes(path, sizes) {
  const archive = readFileSync(path);
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = 0;
  for (const size of sizes) {
    offset = archive.indexOf(signature, offset);
    assert.notEqual(offset, -1, "central-directory entry must exist");
    archive.writeUInt32LE(size, offset + 24);
    offset += signature.length;
  }
  writeFileSync(path, archive);
}

function rewriteCentralDirectoryEntrySize(path, entryName, size) {
  const archive = readFileSync(path);
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = 0;
  while ((offset = archive.indexOf(signature, offset)) !== -1) {
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const name = archive.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (name === entryName) {
      archive.writeUInt32LE(size, offset + 24);
      writeFileSync(path, archive);
      return;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  assert.fail(`central-directory entry not found: ${entryName}`);
}

function rewriteLocalEntrySize(path, entryName, size) {
  const archive = readFileSync(path);
  const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let offset = 0;
  while ((offset = archive.indexOf(signature, offset)) !== -1) {
    const nameLength = archive.readUInt16LE(offset + 26);
    const name = archive.toString("utf8", offset + 30, offset + 30 + nameLength);
    if (name === entryName) {
      archive.writeUInt32LE(size, offset + 22);
      writeFileSync(path, archive);
      return;
    }
    offset += 30 + nameLength;
  }
  assert.fail(`local ZIP entry not found: ${entryName}`);
}

function createStreamingZip(path, entries) {
  const chunks = [];
  const archive = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  for (const [name, content] of Object.entries(entries)) {
    const entry = new ZipDeflate(name);
    archive.add(entry);
    entry.push(Buffer.from(content), true);
  }
  archive.end();
  writeFileSync(path, Buffer.concat(chunks));
}

function singleSheetWorkbook(sheetXml) {
  return {
    "[Content_Types].xml": "<?xml version=\"1.0\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>",
    "xl/workbook.xml": "<?xml version=\"1.0\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"数据\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
    "xl/_rels/workbook.xml.rels": "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>",
    "xl/worksheets/sheet1.xml": sheetXml,
  };
}

function sheetWithPadding(paddingBytes) {
  return `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>开头</t></is></c></row>${" ".repeat(paddingBytes)}<row r="2"><c r="A2" t="inlineStr"><is><t>末尾😀</t></is></c></row></sheetData></worksheet>`;
}

function corruptLocalEntry(path, entryName) {
  const archive = readFileSync(path);
  const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let offset = 0;
  while (true) {
    const signatureOffset = archive.indexOf(signature, offset);
    if (signatureOffset === -1) break;
    const nameLength = archive.readUInt16LE(signatureOffset + 26);
    const extraLength = archive.readUInt16LE(signatureOffset + 28);
    const name = archive.toString("utf8", signatureOffset + 30, signatureOffset + 30 + nameLength);
    if (name === entryName) {
      archive[signatureOffset + 30 + nameLength + extraLength] = 0x07;
      writeFileSync(path, archive);
      return;
    }
    offset = signatureOffset + signature.length;
  }
  assert.fail(`local ZIP entry not found: ${entryName}`);
}

function rewriteCentralDirectoryCompression(path, compression) {
  const archive = readFileSync(path);
  const offset = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.notEqual(offset, -1, "central-directory entry must exist");
  archive.writeUInt16LE(compression, offset + 10);
  writeFileSync(path, archive);
}

test("legacy XLS files are not automatically parsed", async () => {
  // Given an untrusted legacy binary spreadsheet.
  const dir = mkdtempSync(join(tmpdir(), "zymail-xls-test-"));
  const path = join(dir, "legacy.xls");
  writeFileSync(path, "legacy binary payload");

  // When the attachment router receives it.
  const result = await parseAttachment(path, { filename: "legacy.xls" });

  // Then it remains an unparsed binary attachment.
  assert.deepEqual(result, { text: "", category: "binary" });
  rmSync(dir, { recursive: true, force: true });
});

test("XLSX extraction returns text from every worksheet", async () => {
  // Given a minimal workbook with two worksheets.
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-test-"));
  const path = join(dir, "workbook.xlsx");
  await createZip(path, {
    "[Content_Types].xml": "<?xml version=\"1.0\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/><Override PartName=\"/xl/worksheets/sheet2.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/></Types>",
    "_rels/.rels": "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>",
    "xl/workbook.xml": "<?xml version=\"1.0\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Alpha\" sheetId=\"1\" r:id=\"rId1\"/><sheet name=\"Beta\" sheetId=\"2\" r:id=\"rId2\"/></sheets></workbook>",
    "xl/_rels/workbook.xml.rels": "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet2.xml\"/></Relationships>",
    "xl/worksheets/sheet1.xml": "<?xml version=\"1.0\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Alpha value</t></is></c></row></sheetData></worksheet>",
    "xl/worksheets/sheet2.xml": "<?xml version=\"1.0\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>Beta value</t></is></c></row></sheetData></worksheet>",
  });

  // When the spreadsheet parser runs.
  const result = await parseAttachment(path, { filename: "workbook.xlsx" });

  // Then both sheet names and values are present.
  assert.match(result.text, /Alpha/);
  assert.match(result.text, /Alpha value/);
  assert.match(result.text, /Beta/);
  assert.match(result.text, /Beta value/);
  rmSync(dir, { recursive: true, force: true });
});

test("XLSX reads a valid worksheet whose XML exceeds 8 MiB", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-large-xlsx-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "large.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(17_460_950)));

  const result = await parseAttachment(path, { filename: "large.xlsx" });

  assert.equal(result.category, "spreadsheet", result.error);
  assert.equal(result.parse_complete, true);
  assert.match(result.text, /开头/);
  assert.match(result.text, /末尾😀/);
});

test("XLSX parses concurrent >8 MiB padded worksheets without stalling chunk sizing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-large-xlsx-concurrent-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "large.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(17_460_950)));

  const results = await Promise.all([
    parseAttachment(path, { filename: "large.xlsx" }),
    parseAttachment(path, { filename: "large.xlsx" }),
  ]);

  for (const result of results) {
    assert.equal(result.category, "spreadsheet", result.error);
    assert.equal(result.parse_complete, true);
    assert.match(result.text, /开头/);
    assert.match(result.text, /末尾😀/);
  }
});

test("XLSX snapshots and identifies Buffer input before yielding to the caller", async () => {
  const entries = singleSheetWorkbook(sheetWithPadding(20));
  const input = Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, xml]) => [name, Buffer.from(xml)]))));
  const expectedHash = createHash("sha256").update(input).digest("hex");

  const pending = parseAttachment(input, { filename: "snapshot.xlsx", fullText: true });
  input.fill(0);
  const result = await pending;

  assert.equal(result.category, "spreadsheet", result.error);
  assert.equal(result.parse_complete, true);
  assert.equal(result.source_sha256, expectedHash);
  assert.match(result.text, /末尾😀/);
});

test("XLSX refuses oversized and shared-memory Buffer input", async () => {
  const oversized = await parseAttachment(Buffer.alloc(25 * 1024 * 1024 + 1), { filename: "large.xlsx" });
  assert.equal(oversized.category, "error");
  assert.match(oversized.error, /compressed file size exceeds 25 MiB/);

  const shared = await parseAttachment(Buffer.from(new SharedArrayBuffer(20)), { filename: "shared.xlsx" });
  assert.equal(shared.category, "error");
  assert.match(shared.error, /must not use shared memory/);
});

test("XLSX reads a large worksheet with many actual cells", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-many-cells-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "many-cells.xlsx");
  const rows = Array.from({ length: 70_000 }, (_, index) => {
    const n = index + 1;
    return `<row r="${n}"><c r="A${n}" t="inlineStr"><is><t>row-${n}-${"x".repeat(96)}</t></is></c></row>`;
  }).join("");
  assert.ok(Buffer.byteLength(rows) > 8 * 1024 * 1024);
  await createZip(path, singleSheetWorkbook(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`));

  const result = await parseAttachment(path, { filename: "many-cells.xlsx" });

  assert.equal(result.category, "spreadsheet", result.error);
  assert.match(result.text, /row-1-/);
  assert.match(result.text, /row-70000-/);
});

test("XLSX rejects inconsistent central and local entry sizes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-size-mismatch-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "mismatch.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(128)));
  rewriteCentralDirectoryEntrySize(path, "xl/worksheets/sheet1.xml", 1);

  const result = await parseAttachment(path, { filename: "mismatch.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /size|malformed|unsupported/i);
});

test("XLSX checks the actual inflated size even when both headers understate it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-inflated-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "understated.xlsx");
  const name = "xl/worksheets/sheet1.xml";
  await createZip(path, singleSheetWorkbook(sheetWithPadding(32_000)));
  rewriteCentralDirectoryEntrySize(path, name, 1);
  rewriteLocalEntrySize(path, name, 1);

  const result = await parseAttachment(path, { filename: "understated.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /size/i);
});

test("XLSX rejects a forged giant local size before the spreadsheet reader allocates it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-local-size-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "local-size.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(20)));
  rewriteLocalEntrySize(path, "xl/worksheets/sheet1.xml", 0xffffffff);

  const result = await parseAttachment(path, { filename: "local-size.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /metadata|malformed|unsupported/i);
});

test("XLSX reads streaming ZIP entries with data descriptors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-streaming-zip-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "streaming.xlsx");
  createStreamingZip(path, singleSheetWorkbook(sheetWithPadding(20)));

  const result = await parseAttachment(path, { filename: "streaming.xlsx" });

  assert.equal(result.category, "spreadsheet", result.error);
  assert.match(result.text, /开头/);
  assert.match(result.text, /末尾😀/);
});

test("XLSX rejects an entry above its 32 MiB expanded limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-entry-limit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "oversized-entry.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(20)));
  rewriteCentralDirectoryEntrySize(path, "xl/worksheets/sheet1.xml", 32 * 1024 * 1024 + 1);

  const result = await parseAttachment(path, { filename: "oversized-entry.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /entry expanded size exceeds 32 MiB/);
});

test("XLSX retains the 64 MiB aggregate expansion limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-aggregate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "oversized-aggregate.xlsx");
  await createZip(path, { "a.xml": "x", "b.xml": "x", "c.xml": "x" });
  rewriteCentralDirectorySizes(path, [32 * 1024 * 1024, 32 * 1024 * 1024, 1]);

  const result = await parseAttachment(path, { filename: "oversized-aggregate.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /aggregate expanded size exceeds 64 MiB/);
});

test("XLSX reports an oversized extracted result as an error rather than truncating silently", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-text-limit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "text-limit.xlsx");
  const rows = Array.from({ length: 513 }, (_, index) => {
    const n = index + 1;
    return `<row r="${n}"><c r="A${n}" t="s"><v>0</v></c></row>`;
  }).join("");
  const entries = singleSheetWorkbook(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`);
  entries["xl/sharedStrings.xml"] = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${"x".repeat(64 * 1024)}</t></si></sst>`;
  await createZip(path, entries);

  const result = await parseAttachment(path, { filename: "text-limit.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /extracted text exceeds 32 MiB/);
});

test("XLSX rejects corrupt compressed XML without returning partial text", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-xlsx-corrupt-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "corrupt.xlsx");
  await createZip(path, singleSheetWorkbook(sheetWithPadding(20)));
  corruptLocalEntry(path, "xl/worksheets/sheet1.xml");

  const result = await parseAttachment(path, { filename: "corrupt.xlsx" });

  assert.equal(result.category, "error");
  assert.equal(result.text, "");
});

test("DOCX extracts Chinese text from a relationship-selected document part", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-docx-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "document.docx");
  await createZip(path, {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/parts/main.dat" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="parts/main.dat"/></Relationships>',
    "parts/main.dat": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>验收 &amp; 进度😀</w:t></w:r></w:p></w:body></w:document>',
    "word/media/image.png": "unused image data",
  });
  const bytes = readFileSync(path);
  const { parse } = await import("../src/parsers/docx.js");
  assert.equal(await parse(path), "验收 & 进度😀\n\n");
  assert.equal(await parse(bytes), "验收 & 进度😀\n\n");
  assert.equal(await parse(structuredClone(bytes)), "验收 & 进度😀\n\n");
});

test("DOCX extracts text beside a large embedded PNG", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-docx-image-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "photo.docx");
  const png = solidPng(1_800, 1_800);
  assert.ok(png.length > 8 * 1024 * 1024);

  const ns = "http://schemas.openxmlformats.org";
  await createZip(path, {
    "[Content_Types].xml": `<Types xmlns="${ns}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="png" ContentType="image/png"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`,
    "_rels/.rels": `<Relationships xmlns="${ns}/package/2006/relationships">
      <Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
    "word/_rels/document.xml.rels": `<Relationships xmlns="${ns}/package/2006/relationships">
      <Relationship Id="rId2" Type="${ns}/officeDocument/2006/relationships/image" Target="media/image1.png"/>
    </Relationships>`,
    "word/document.xml": `<w:document xmlns:w="${ns}/wordprocessingml/2006/main"
      xmlns:wp="${ns}/drawingml/2006/wordprocessingDrawing" xmlns:a="${ns}/drawingml/2006/main"
      xmlns:pic="${ns}/drawingml/2006/picture" xmlns:r="${ns}/officeDocument/2006/relationships">
      <w:body><w:p><w:r><w:t>附件正文</w:t></w:r></w:p><w:p><w:r><w:drawing>
        <wp:inline><wp:extent cx="1000000" cy="1000000"/><wp:docPr id="1" name="Photo"/>
          <a:graphic><a:graphicData uri="${ns}/drawingml/2006/picture"><pic:pic>
            <pic:nvPicPr><pic:cNvPr id="1" name="Photo"/><pic:cNvPicPr/></pic:nvPicPr>
            <pic:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
            <pic:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
          </pic:pic></a:graphicData></a:graphic>
        </wp:inline>
      </w:drawing></w:r></w:p></w:body>
    </w:document>`,
    "word/media/image1.png": png,
  });

  const result = await parseAttachment(path);
  assert.equal(result.category, "document", result.error);
  assert.equal(result.text.trim(), "附件正文");
});

test("DOCX and PPTX refuse XML whose actual expanded size exceeds its declaration", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-expanded-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtures = [
    {
      filename: "understated.docx",
      entry: "word/document.xml",
      xml: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>',
    },
    {
      filename: "understated.pptx",
      entry: "ppt/slides/slide1.xml",
      xml: '<p:sld xmlns:a="a" xmlns:p="p"><a:t>正文</a:t></p:sld>',
    },
  ];
  for (const { filename, entry, xml } of fixtures) {
    const path = join(dir, filename);
    await createZip(path, { [entry]: xml });
    rewriteCentralDirectoryEntrySize(path, entry, 1);
    rewriteLocalEntrySize(path, entry, 1);

    const result = await parseAttachment(path, { filename });
    assert.equal(result.category, "error");
    assert.equal(result.text, "");
    assert.match(result.error, /expanded size exceeds its declared size/);
  }
});

test("PPTX reads slide text from paths and bytes in numeric slide order", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-pptx-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "slides.pptx");
  await createZip(path, {
    "ppt/slides/slide10.xml": '<p:sld xmlns:a="a" xmlns:p="p"><a:t>结论😀</a:t></p:sld>',
    "ppt/slides/slide2.xml": '<p:sld xmlns:a="a" xmlns:p="p"><a:t>First &amp; second</a:t></p:sld>',
    "ppt/notesSlides/notesSlide1.xml": '<a:t xmlns:a="a">备注</a:t>',
  });

  const bytes = readFileSync(path);
  const { parse } = await import("../src/parsers/pptx.js");
  const result = await parseAttachment(path, { filename: "slides.pptx" });
  assert.equal(result.category, "presentation");
  assert.equal(result.text, "First & second\n结论😀");
  assert.equal(await parse(bytes), result.text);
  assert.equal(await parse(structuredClone(bytes)), result.text);
});

test("Office parsing rejects compressed files over 25 MiB", async () => {
  // Given a sparse file larger than the compressed Office attachment limit.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-size-test-"));
  const path = join(dir, "oversized.xlsx");
  writeFileSync(path, "PK");
  truncateSync(path, 25 * 1024 * 1024 + 1);

  // When the attachment router receives it.
  const result = await parseAttachment(path, { filename: "oversized.xlsx" });

  // Then it preserves the parser error category and identifies the limit.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /compressed file size exceeds 25 MiB/);
  rmSync(dir, { recursive: true, force: true });
});

test("Office parsing rejects an entry expanded beyond 8 MiB", async () => {
  // Given a tiny archive whose central directory advertises one oversized entry.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-entry-size-test-"));
  const path = join(dir, "entry-bomb.pptx");
  await createZip(path, { "ppt/slides/slide1.xml": "<a:t>ignored</a:t>" });
  rewriteCentralDirectorySizes(path, [8 * 1024 * 1024 + 1]);

  // When the attachment router preflights it.
  const result = await parseAttachment(path, { filename: "entry-bomb.pptx" });

  // Then it rejects before inflation and identifies the per-entry limit.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /entry expanded size exceeds 8 MiB/);
  rmSync(dir, { recursive: true, force: true });
});

test("Office parsing rejects aggregate expanded bytes beyond 64 MiB", async () => {
  // Given nine safe-sized entries whose advertised total exceeds the aggregate limit.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-aggregate-test-"));
  const path = join(dir, "aggregate-bomb.pptx");
  const entries = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`entry-${index}.xml`, "x"]));
  await createZip(path, entries);
  rewriteCentralDirectorySizes(path, [...Array(8).fill(8 * 1024 * 1024), 1]);

  // When the attachment router preflights it.
  const result = await parseAttachment(path, { filename: "aggregate-bomb.pptx" });

  // Then it rejects before inflation and identifies the aggregate limit.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /aggregate expanded size exceeds 64 MiB/);
  rmSync(dir, { recursive: true, force: true });
});

test("Office parsing rejects archives with more than 1000 entries", async () => {
  // Given a compact archive with one more entry than allowed.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-entry-count-test-"));
  const path = join(dir, "too-many-entries.pptx");
  const entries = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`entry-${index}.xml`, ""]));
  await createZip(path, entries);

  // When the attachment router preflights it.
  const result = await parseAttachment(path, { filename: "too-many-entries.pptx" });

  // Then it rejects before inflation and identifies the entry-count limit.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /entry count exceeds 1000/);
  rmSync(dir, { recursive: true, force: true });
});

test("Office parsing rejects unsupported ZIP compression deterministically", async () => {
  // Given an archive whose central directory advertises an unsupported compression method.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-compression-test-"));
  const path = join(dir, "unsupported.pptx");
  await createZip(path, { "ppt/slides/slide1.xml": "<a:t>ignored</a:t>" });
  rewriteCentralDirectoryCompression(path, 14);

  // When the attachment router preflights it.
  const result = await parseAttachment(path, { filename: "unsupported.pptx" });

  // Then it returns a stable parser error rather than attempting inflation.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /unsupported compression method 14/);
  rmSync(dir, { recursive: true, force: true });
});

test("Office parsing rejects malformed ZIP archives deterministically", async () => {
  // Given bytes that are not a ZIP archive.
  const dir = mkdtempSync(join(tmpdir(), "zymail-office-malformed-test-"));
  const path = join(dir, "malformed.pptx");
  writeFileSync(path, "not a zip");

  // When the attachment router preflights it.
  const result = await parseAttachment(path, { filename: "malformed.pptx" });

  // Then its parser-category error has stable malformed-archive text.
  assert.equal(result.category, "error");
  assert.equal(result.text, "");
  assert.match(result.error, /archive is malformed or unsupported/);
  rmSync(dir, { recursive: true, force: true });
});

test("PPTX parsing inflates only slide XML after preflight", async () => {
  // Given a valid slide plus a corrupt non-slide payload with valid metadata.
  const dir = mkdtempSync(join(tmpdir(), "zymail-pptx-selective-test-"));
  const path = join(dir, "selective.pptx");
  await createZip(path, {
    "ppt/slides/slide1.xml": "<p:sld xmlns:a=\"a\"><a:t>Selected slide</a:t></p:sld>",
    "ppt/media/blob.bin": "x".repeat(1024),
  });
  corruptLocalEntry(path, "ppt/media/blob.bin");

  // When the presentation parser runs after metadata-only preflight.
  const result = await parseAttachment(path, { filename: "selective.pptx" });

  // Then the corrupt non-slide entry is never inflated.
  assert.equal(result.category, "presentation");
  assert.equal(result.text, "Selected slide");
  rmSync(dir, { recursive: true, force: true });
});

test("PDF text is page-anchored and says so when it stops", () => {
  // Given a document whose pages are cheap to reason about but expensive to
  // page through blindly: what matters is the labelling and the announced cut.
  const raw = "第一页正文\f第二页正文\f第三页正文\f";

  // When the whole document fits the budget.
  const complete = formatPdfText(raw, { maxChars: 200 });

  // Then every page keeps its own anchor and nothing claims a truncation.
  assert.match(complete, /\[p1\]\n第一页正文/);
  assert.match(complete, /\[p2\]\n第二页正文/);
  assert.match(complete, /\[p3\]\n第三页正文/);
  assert.equal(complete.includes("truncated"), false);

  // When the budget only covers the first page.
  const bounded = formatPdfText(raw, { maxChars: 12 });

  // Then the cut is stated with both counts instead of being silent.
  assert.match(bounded, /\[p1\]\n第一页正文/);
  assert.match(bounded, /…\[truncated: kept p1-p1 of 3, 2 page\(s\) omitted\]/);
});

test("PDF text keeps a single oversized page usable instead of dropping it", () => {
  // Given one page larger than the entire budget.
  const raw = `${"甲".repeat(60)}\f第二页\f`;

  // When it is formatted under a small budget.
  const text = formatPdfText(raw, { maxChars: 30 });

  // Then the caller still gets the head of that page, marked as cut.
  assert.equal(text.startsWith("[p1]\n甲"), true);
  assert.equal(text.endsWith("…[truncated]"), true);
  assert.equal(Array.from(text).length <= 30, true);
});

test("PDF text reports nothing for an empty or unreadable document", () => {
  assert.equal(formatPdfText(""), "");
  assert.equal(formatPdfText("\f\f"), "");
  assert.equal(formatPdfText("  \n\f \n"), "");
});

test("PDF omission counts the pages it actually dropped, not page-number arithmetic", () => {
  // Given a blank first page and a second page that fits while the third does not.
  const raw = `\f第二页\f${"x".repeat(50)}\f`;

  // When the budget stops before the third page.
  const text = formatPdfText(raw, { maxChars: 20 });

  // Then only the page that was dropped is reported as omitted, and the blank
  // page is not silently counted as delivered content.
  assert.match(text, /kept p1-p2 of 3, 1 page\(s\) omitted/);
  assert.equal(text.includes("[p3]"), false);
});

test("PDF output never exceeds the character budget it was given", () => {
  const raw = "abcdefghij".repeat(10);

  for (const maxChars of [1, 5, 12, 20, 40]) {
    const text = formatPdfText(raw, { maxChars });
    assert.equal(Array.from(text).length <= maxChars, true, `budget ${maxChars} produced ${JSON.stringify(text)}`);
    // A cut label ("[p") reads like corruption; a small budget gets a marker.
    assert.equal(text.startsWith("[p") && text.includes("…") && !text.includes("]"), false);
  }
});

test("full PDF formatting keeps every page beyond the summary budget", async () => {
  const { formatPdfTextComplete } = await import("../src/parsers/pdf.js");
  const raw = Array.from({ length: 52 }, (_, index) => `page ${index + 1} ${"x".repeat(900)}`).join("\f") + "\f";
  const result = formatPdfTextComplete(raw);
  assert.equal(result.pages_total, 52);
  assert.equal(result.parse_complete, true);
  assert.match(result.text, /\[p35\]\npage 35/);
  assert.match(result.text, /\[p52\]\npage 52/);
  assert.ok(result.text.length > 20_000);
});
