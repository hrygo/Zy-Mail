import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFileBrowser } from "../src/webui/services/file-browser.js";

let sandbox;
let notesRoot;
let outsideRoot;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "zymail-webui-files-"));
  notesRoot = join(sandbox, "notes");
  outsideRoot = join(sandbox, "outside");
  mkdirSync(join(notesRoot, "nested"), { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  writeFileSync(join(notesRoot, "nested", "brief.md"), "# Brief\n\nLocal mail note.");
  writeFileSync(join(notesRoot, "ignore.pdf"), "%PDF-1.7\nnot decoded in JSON");
  writeFileSync(join(notesRoot, "fake.png"), "%PDF-1.7\nnot an image");
  writeFileSync(join(notesRoot, "report.docx"), "office bytes");
  writeFileSync(join(outsideRoot, "secret.md"), "do not expose");
  symlinkSync(join(outsideRoot, "secret.md"), join(notesRoot, "leak.md"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("WebUI local file browser", () => {
  it("lists only configured roots and reads an allowed text file", () => {
    const browser = createFileBrowser({ roots: [{ id: "notes", label: "邮件笔记", description: "用于查看邮件产物。", path: notesRoot }] });

    assert.deepEqual(browser.listRoots(), [{ id: "notes", label: "邮件笔记", description: "用于查看邮件产物。", available: true }]);
    const directory = browser.browse({ root: "notes", path: "nested" });
    assert.deepEqual(directory.entries.map((entry) => entry.name), ["brief.md"]);
    const file = browser.browse({ root: "notes", path: "nested/brief.md" });
    assert.equal(file.type, "file");
    assert.equal(file.content, "# Brief\n\nLocal mail note.");
  });

  it("rejects path traversal and symlinks that leave the configured root", () => {
    const browser = createFileBrowser({ roots: [{ id: "notes", label: "邮件笔记", path: notesRoot }] });

    assert.throws(() => browser.browse({ root: "notes", path: "../outside/secret.md" }), { code: "OUTSIDE_ROOT" });
    assert.throws(() => browser.browse({ root: "notes", path: "leak.md" }), { code: "OUTSIDE_ROOT" });
  });

  it("lists binary files with preview metadata without decoding them into JSON", () => {
    const browser = createFileBrowser({ roots: [{ id: "notes", label: "邮件笔记", path: notesRoot }] });

    const directory = browser.browse({ root: "notes", path: "" });
    assert.deepEqual(directory.entries.map((entry) => entry.name), ["nested", "fake.png", "ignore.pdf", "report.docx"]);
    const pdf = directory.entries.find((entry) => entry.name === "ignore.pdf");
    assert.equal(pdf.previewKind, "none");
    assert.equal(pdf.downloadable, true);
    const office = directory.entries.find((entry) => entry.name === "report.docx");
    assert.equal(office.previewKind, "none");
    assert.equal(office.downloadable, true);
    const binary = browser.browse({ root: "notes", path: "ignore.pdf" });
    assert.equal(binary.type, "file");
    assert.equal(binary.previewKind, "none");
    assert.equal("content" in binary, false);
    assert.throws(() => browser.readContent({ root: "notes", path: "ignore.pdf" }), { code: "UNSUPPORTED_FILE" });
    assert.equal(browser.readContent({ root: "notes", path: "ignore.pdf", download: true }).contentType, "application/octet-stream");
    const masquerading = browser.browse({ root: "notes", path: "fake.png" });
    assert.equal(masquerading.previewKind, "none");
    assert.equal(browser.readContent({ root: "notes", path: "fake.png", download: true }).contentType, "application/octet-stream");
  });

  it("returns downloadable metadata for text files that exceed its configured preview limit", () => {
    const browser = createFileBrowser({ roots: [{ id: "notes", label: "邮件笔记", path: notesRoot }], maxBytes: 10 });

    const file = browser.browse({ root: "notes", path: "nested/brief.md" });
    assert.equal(file.type, "file");
    assert.equal(file.previewKind, "text");
    assert.equal(file.previewAvailable, false);
    assert.equal(file.content, undefined);
    assert.equal(file.downloadable, true);
    assert.equal(file.contentUrl, undefined);
    assert.match(file.downloadUrl, /download=1/);
    assert.throws(() => browser.readContent({ root: "notes", path: "nested/brief.md" }), { code: "FILE_TOO_LARGE" });
    assert.equal(browser.readContent({ root: "notes", path: "nested/brief.md", download: true }).contentType, "text/plain; charset=utf-8");
  });
});
