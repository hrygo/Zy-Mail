import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildWebuiServer } from "../src/webui/server.js";
import { DEFAULT_FILE_ROOTS, sendFileError } from "../src/webui/routes/files.js";

let sandbox;
let app;

beforeEach(async () => {
  sandbox = mkdtempSync(join(tmpdir(), "zymail-webui-file-routes-"));
  mkdirSync(join(sandbox, "notes"));
  writeFileSync(join(sandbox, "notes", "mail.md"), "# Mail note");
  writeFileSync(join(sandbox, "notes", "mail.pdf"), "%PDF-1.7\npdf bytes");
  writeFileSync(join(sandbox, "notes", "fake.png"), "%PDF-1.7\nnot an image");
  app = await buildWebuiServer({ fileRoots: [{ id: "notes", label: "邮件笔记", path: join(sandbox, "notes") }] });
});

afterEach(async () => {
  await app.close();
  rmSync(sandbox, { recursive: true, force: true });
});

test("default local file roots are ordered by common user workflow", () => {
  assert.deepEqual(
    DEFAULT_FILE_ROOTS.map(({ id, label, description }) => ({ id, label, description })),
    [
      {
        id: "attachment-parsed",
        label: "邮件附件",
        description: "已提取的附件，可预览图片和文本，其他格式可下载。",
      },
      {
        id: "obsidian-output",
        label: "最新邮件笔记",
        description: "尚未部署的最新邮件分析和摘要。",
      },
      {
        id: "obsidian-archive",
        label: "历史邮件笔记",
        description: "已经部署或归档的历史邮件摘要。",
      },
    ],
  );
});

test("file APIs expose configured roots and never expose a filesystem path", async () => {
  const roots = await app.inject({ method: "GET", url: "/api/files/roots" });
  assert.equal(roots.statusCode, 200);
  assert.deepEqual(roots.json(), { roots: [{ id: "notes", label: "邮件笔记", available: true }] });

  const file = await app.inject({ method: "GET", url: "/api/files?root=notes&path=mail.md" });
  assert.equal(file.statusCode, 200);
  assert.equal(file.json().content, "# Mail note");
  assert.equal(JSON.stringify(file.json()).includes(sandbox), false);
});

test("file APIs return a safe client error for invalid roots and paths", async () => {
  const root = await app.inject({ method: "GET", url: "/api/files?root=missing" });
  assert.equal(root.statusCode, 404);
  assert.equal(root.json().code, "UNKNOWN_ROOT");

  const traversal = await app.inject({ method: "GET", url: "/api/files?root=notes&path=../../etc/passwd" });
  assert.equal(traversal.statusCode, 403);
  assert.equal(traversal.json().code, "OUTSIDE_ROOT");
});

test("file API exposes binary metadata and reads it through the content route", async () => {
  const directory = await app.inject({ method: "GET", url: "/api/files?root=notes" });
  assert.equal(directory.statusCode, 200);
  const pdf = directory.json().entries.find((entry) => entry.name === "mail.pdf");
  assert.equal(pdf.previewKind, "none");
  assert.equal(pdf.downloadable, true);

  const content = await app.inject({ method: "GET", url: "/api/files/content?root=notes&path=mail.pdf" });
  assert.equal(content.statusCode, 400);
  assert.equal(content.json().code, "UNSUPPORTED_FILE");

  const pdfDownload = await app.inject({ method: "GET", url: "/api/files/content?root=notes&path=mail.pdf&download=1" });
  assert.equal(pdfDownload.statusCode, 200);
  assert.match(pdfDownload.headers["content-type"], /^application\/octet-stream/);
  assert.match(pdfDownload.headers["content-disposition"], /attachment/);

  const masquerading = await app.inject({ method: "GET", url: "/api/files/content?root=notes&path=fake.png" });
  assert.equal(masquerading.statusCode, 400);
  assert.equal(masquerading.json().code, "UNSUPPORTED_FILE");
  const download = await app.inject({ method: "GET", url: "/api/files/content?root=notes&path=fake.png&download=1" });
  assert.equal(download.statusCode, 200);
  assert.match(download.headers["content-type"], /^application\/octet-stream/);
  assert.match(download.headers["content-disposition"], /attachment/);
  assert.equal(download.headers["x-content-type-options"], "nosniff");
});

test("file API maps unexpected path-bearing filesystem errors to a fixed safe message", () => {
  const reply = {
    status: null,
    payload: null,
    code(value) { this.status = value; return this; },
    send(value) { this.payload = value; return value; },
  };
  sendFileError(reply, Object.assign(new Error("EACCES: permission denied, open '/Library/Application Support/zymail/mail.db'"), { code: "EACCES" }));
  assert.equal(reply.status, 400);
  assert.equal(reply.payload.code, "EACCES");
  assert.equal(reply.payload.message, "暂时无法读取本地文件。");
  assert.doesNotMatch(JSON.stringify(reply.payload), /\/Library\/Application|mail\.db/);
});
