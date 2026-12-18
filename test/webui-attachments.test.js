import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { getAttachmentMeta, readAttachment } from "../src/webui/services/attachment-reader.js";
import { resolveStoredAttachmentPath } from "../src/services/attachment-path.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { sendAttachmentError } from "../src/webui/routes/attachments.js";

let sandbox;
let parsedRoot;
let attachmentRoot;
let outsideRoot;
let db;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "zymail-webui-attachments-"));
  parsedRoot = join(sandbox, "parsed");
  attachmentRoot = join(sandbox, "attachments");
  outsideRoot = join(sandbox, "outside");
  mkdirSync(parsedRoot, { recursive: true });
  mkdirSync(join(attachmentRoot, "email-10"), { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  writeFileSync(join(parsedRoot, "report.pdf"), Buffer.from("%PDF-1.7\nmail"));
  writeFileSync(join(parsedRoot, "first.txt"), Buffer.from("first attachment"));
  writeFileSync(join(parsedRoot, "second.txt"), Buffer.from("second attachment"));
  writeFileSync(join(parsedRoot, "fake.png"), Buffer.from("%PDF-1.7\nnot an image"));
  writeFileSync(join(outsideRoot, "secret.txt"), "secret");
  writeFileSync(join(attachmentRoot, "email-10", "relative.txt"), "portable attachment");

  db = createDatabase(join(sandbox, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (?, ?, ?)")
    .run(7, "<att@example.invalid>", "Attachment fixture");
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path, content_summary, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(42, 7, "report.pdf", "application/pdf", 12, join(parsedRoot, "report.pdf"), "PDF summary [path ref] /Library/Application Support/report.pdf", "document");
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type) VALUES (?, ?, ?, ?)")
    .run(43, 7, "pending.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  db.prepare("INSERT INTO attachments (id, email_id, filename, parsed_path) VALUES (?, ?, ?, ?)")
    .run(44, 7, "secret.txt", join(outsideRoot, "secret.txt"));
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(45, 7, "fake.png", "image/png", join(parsedRoot, "fake.png"));
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (?, ?, ?)")
    .run(8, "<archive@example.invalid>", "Archive / fixture");
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(47, 8, "duplicate.txt", "text/plain", join(parsedRoot, "first.txt"));
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(48, 8, "duplicate.txt", "text/plain", join(parsedRoot, "second.txt"));
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (?, ?, ?)")
    .run(9, "<emoji@example.invalid>", `${"a".repeat(79)}😀`);
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(49, 9, "first.txt", "text/plain", join(parsedRoot, "first.txt"));
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(50, 9, "second.txt", "text/plain", join(parsedRoot, "second.txt"));
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (?, ?, ?)")
    .run(10, "<relative@example.invalid>", "Relative fixture");
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(51, 10, "relative.txt", "text/plain", "email-10/relative.txt");
});

afterEach(() => db.close());

const rootsFor = () => [parsedRoot, join(sandbox, "attachments")];

test("attachment metadata makes PDFs download-only without exposing parsed paths", () => {
  const meta = getAttachmentMeta(db, 42, { roots: rootsFor() });
  assert.equal(meta.availability, "download");
  assert.equal(meta.preview_kind, "none");
  assert.equal(meta.downloadable, true);
  assert.equal(meta.content_url, undefined);
  assert.equal("parsed_path" in meta, false);
  assert.equal(meta.content_summary.includes("/Library/"), false);
  assert.equal(meta.content_summary.includes("path ref"), false);

  const pending = getAttachmentMeta(db, 43, { roots: rootsFor() });
  assert.equal(pending.availability, "not_extracted");

  db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("2:pending-api-mid");
  db.prepare("UPDATE attachments SET remote_id = ? WHERE id = 43").run("pending-part");
  const onDemand = getAttachmentMeta(db, 43, { roots: rootsFor() });
  assert.equal(onDemand.downloadable, true);
  assert.equal(onDemand.download_url, "/api/attachments/43/download");

  const masquerading = getAttachmentMeta(db, 45, { roots: rootsFor() });
  assert.equal(masquerading.availability, "download");
  assert.equal(masquerading.preview_kind, "none");
});

test("attachment reader rejects files outside approved roots", () => {
  assert.throws(
    () => readAttachment(db, 44, { download: false, roots: rootsFor() }),
    { code: "OUTSIDE_ROOT" },
  );
});

test("attachment reader previews an extensionless PNG with generic MIME metadata", () => {
  const inlinePath = join(parsedRoot, "inline-2");
  writeFileSync(inlinePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 3]));
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(46, 7, "inline-2", "application/octet-stream", inlinePath);

  const result = readAttachment(db, 46, { download: false, roots: rootsFor() });

  assert.equal(result.previewKind, "image");
  assert.equal(result.contentType, "image/png");
});

test("attachment routes reject PDF preview and preserve PDF download", async () => {
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const content = await app.inject({ method: "GET", url: "/api/attachments/42/content" });
    assert.equal(content.statusCode, 415);
    assert.equal(content.json().code, "UNSUPPORTED_PREVIEW");

    const download = await app.inject({ method: "GET", url: "/api/attachments/42/download" });
    assert.equal(download.statusCode, 200);
    assert.match(download.headers["content-disposition"], /attachment/);
    assert.match(download.headers["content-disposition"], /report\.pdf/);

    const missing = await app.inject({ method: "GET", url: "/api/attachments/43/content" });
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.json().code, "ATTACHMENT_NOT_EXTRACTED");
    assert.equal(JSON.stringify(missing.json()).includes(sandbox), false);
  } finally {
    await app.close();
  }
});

test("attachment download repairs a missing local file from Coremail", async () => {
  const missingPath = join(attachmentRoot, "email-7", "missing.pdf");
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("2:missing-api-mid");
  db.prepare(`
    INSERT INTO attachments (id, email_id, remote_id, filename, mime_type, size, parsed_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(52, 7, "missing-part", "missing.pdf", "application/pdf", 9, missingPath);

  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    attachmentRoot,
    attachmentSessionFactory: () => ({
      loadPersisted: () => true,
      downloadAttachment: async (mid, remoteId) => {
        assert.equal(mid, "2:missing-api-mid");
        assert.equal(remoteId, "missing-part");
        return { buffer: Buffer.from("RECOVERED"), contentType: "application/pdf" };
      },
    }),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const meta = await app.inject({ method: "GET", url: "/api/attachments/52/meta" });
    assert.equal(meta.statusCode, 200);
    assert.equal(meta.json().availability, "missing");
    assert.equal(meta.json().download_url, "/api/attachments/52/download");

    const download = await app.inject({ method: "GET", url: "/api/attachments/52/download" });
    assert.equal(download.statusCode, 200);
    assert.equal(download.body, "RECOVERED");
    const row = db.prepare("SELECT parsed_path FROM attachments WHERE id = 52").get();
    assert.equal(row.parsed_path, "email-7/52-missing.pdf");
    assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root: attachmentRoot }), "utf8"), "RECOVERED");
  } finally {
    await app.close();
  }
});

test("attachment download replaces an outside-root legacy path without reading it", async () => {
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("2:outside-api-mid");
  db.prepare("UPDATE attachments SET remote_id = ? WHERE id = 44").run("outside-part");
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    attachmentRoot,
    attachmentSessionFactory: () => ({
      loadPersisted: () => true,
      downloadAttachment: async (mid, remoteId) => {
        assert.equal(mid, "2:outside-api-mid");
        assert.equal(remoteId, "outside-part");
        return { buffer: Buffer.from("SAFE-REMOTE"), contentType: "text/plain" };
      },
    }),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const meta = await app.inject({ method: "GET", url: "/api/attachments/44/meta" });
    assert.equal(meta.statusCode, 200);
    assert.equal(meta.json().availability, "missing");
    assert.equal(meta.json().download_url, "/api/attachments/44/download");

    const download = await app.inject({ method: "GET", url: "/api/attachments/44/download" });
    assert.equal(download.statusCode, 200, download.body);
    assert.equal(download.body, "SAFE-REMOTE");
    assert.equal(readFileSync(join(outsideRoot, "secret.txt"), "utf8"), "secret");
    const row = db.prepare("SELECT parsed_path FROM attachments WHERE id = 44").get();
    assert.equal(row.parsed_path, "email-7/44-secret.txt");
  } finally {
    await app.close();
  }
});

test("mail detail and attachment routes resolve root-relative DB paths", async () => {
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    attachmentRoot,
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const detail = await app.inject({ method: "GET", url: "/api/emails/10" });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().attachments[0].availability, "preview");
    assert.equal("parsed_path" in detail.json().attachments[0], false);

    const meta = await app.inject({ method: "GET", url: "/api/attachments/51/meta" });
    assert.equal(meta.statusCode, 200);
    assert.equal(meta.json().availability, "preview");

    const content = await app.inject({ method: "GET", url: "/api/attachments/51/content" });
    assert.equal(content.statusCode, 200);
    assert.equal(content.body, "portable attachment");

    const download = await app.inject({ method: "GET", url: "/api/attachments/51/download" });
    assert.equal(download.statusCode, 200);
    assert.equal(download.body, "portable attachment");
  } finally {
    await app.close();
  }
});

test("attachment archive streams every file and disambiguates duplicate names", async () => {
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const response = await app.inject({ method: "GET", url: "/api/emails/8/attachments/archive" });

    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"], /^application\/zip/);
    assert.match(response.headers["content-disposition"], /attachment/);
    assert.equal(response.rawPayload.subarray(0, 2).toString("ascii"), "PK");
    assert.equal(response.rawPayload.includes(Buffer.from("duplicate.txt")), true);
    assert.equal(response.rawPayload.includes(Buffer.from("duplicate (2).txt")), true);
  } finally {
    await app.close();
  }
});

test("attachment archive accepts subjects containing an emoji at the truncation boundary", async () => {
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const response = await app.inject({ method: "GET", url: "/api/emails/9/attachments/archive" });

    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-disposition"], /attachment/);
    assert.equal(response.rawPayload.subarray(0, 2).toString("ascii"), "PK");
  } finally {
    await app.close();
  }
});

test("attachment archive blocks the whole download when any attachment is unavailable", async () => {
  const app = await buildWebuiServer({
    db,
    attachmentRoots: rootsFor(),
    fileRoots: [{ id: "notes", label: "Notes", path: parsedRoot }],
  });
  try {
    const response = await app.inject({ method: "GET", url: "/api/emails/7/attachments/archive" });

    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "ATTACHMENT_ARCHIVE_INCOMPLETE");
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  } finally {
    await app.close();
  }
});

test("attachment API maps unexpected path-bearing filesystem errors to a fixed safe message", () => {
  const reply = {
    status: null,
    payload: null,
    code(value) { this.status = value; return this; },
    send(value) { this.payload = value; return value; },
  };
  sendAttachmentError(reply, Object.assign(new Error("EACCES: permission denied, open '/Users/example-user/private/mail.db'"), { code: "EACCES" }));
  assert.equal(reply.status, 400);
  assert.equal(reply.payload.code, "EACCES");
  assert.equal(reply.payload.message, "Unable to read attachment");
  assert.doesNotMatch(JSON.stringify(reply.payload), /\/Users\/huang|mail\.db/);
});
