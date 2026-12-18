import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initLegacySchema, initSchema } from "../src/db/index.js";
import { createResourceService } from "../src/knowledge/resources.js";
import { paths } from "../src/paths.js";
import { resolveStoredAttachmentPath } from "../src/services/attachment-path.js";
import {
  collectAttachmentDownloadRecords,
  downloadAttachmentsForRecords,
  downloadPendingAttachments,
  ensureAttachmentDownloaded,
} from "../src/services/attachment-download.js";
import {
  cleanupAttachmentSourceStage,
  finalizeSentAttachments,
  stageAttachmentSources,
} from "../src/services/send-attachments.js";
import { getAttachmentMeta } from "../src/webui/services/attachment-reader.js";
import { createObjectStore } from "../src/workspace/object-store.js";
import { registerEmailAttachmentResource } from "../src/services/email-attachment-resource.js";
import {
  collectAttachmentMetadataRows,
  normalizeAttachmentMetadata,
  upsertAttachmentMetadata,
  upsertAttachmentMetadataInTransaction,
} from "../src/services/attachment-store.js";

let db;

beforeEach(() => {
  db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (7, ?, ?)")
    .run("<attachment-test@example.invalid>", "Attachment test");
});

afterEach(() => db.close());

describe("attachment metadata store", () => {
  it("normalizes stale absolute attachment paths when the data directory moved", () => {
    // The repair lives in migration `003-local-pipeline-state`, and a fresh
    // epoch-2 database never runs it: `initSchema` on a V2 database answers
    // from the epoch marker and applies nothing, so a stale row inserted after
    // creation would stay stale. A V1 shape is therefore built on purpose, the
    // same way the offline migration's source side does it.
    db.close();
    db = createDatabase(":memory:");
    initLegacySchema(db);
    db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (7, ?, ?)")
      .run("<attachment-test@example.invalid>", "Attachment test");
    mkdirSync(paths.attachments, { recursive: true });
    const migratedDir = mkdtempSync(join(paths.attachments, "migration-test-"));
    const currentPath = join(migratedDir, "report.pdf");
    writeFileSync(currentPath, "%PDF-1.7\nportable");
    const suffix = currentPath.slice(paths.attachments.length + 1);
    const portableSuffix = suffix.replaceAll("\\", "/");
    const stalePath = `/Users/previous-user/.zymail/data/attachments/${suffix}`;

    try {
      db.prepare("INSERT INTO attachments (email_id, filename, parsed_path) VALUES (?, ?, ?)")
        .run(7, "report.pdf", stalePath);

      initLegacySchema(db);

      const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 7 AND filename = ?")
        .get("report.pdf");
      assert.equal(row.parsed_path, portableSuffix);
      assert.equal(resolveStoredAttachmentPath(row.parsed_path), currentPath);
      assert.equal(resolveStoredAttachmentPath("../outside.txt"), null);

      // The migration is idempotent once the canonical path is in place.
      initLegacySchema(db);
      assert.equal(
        db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 7 AND filename = ?").get("report.pdf").parsed_path,
        portableSuffix,
      );
    } finally {
      rmSync(migratedDir, { recursive: true, force: true });
    }
  });

  it("does not rewrite stale paths when no matching local file exists", () => {
    const stalePath = "/Users/previous-user/.zymail/data/attachments/missing/report.pdf";
    db.prepare("INSERT INTO attachments (email_id, filename, parsed_path) VALUES (?, ?, ?)")
      .run(7, "missing.pdf", stalePath);

    initSchema(db);

    assert.equal(
      db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 7 AND filename = ?").get("missing.pdf").parsed_path,
      stalePath,
    );
  });

  it("upserts by remote id and filename without erasing captured metadata", () => {
    const canonicalPath = join(paths.attachments, "report.pdf");
    const first = upsertAttachmentMetadata(db, 7, [{
      id: "part-3",
      filename: "report.pdf",
      contentType: "application/pdf",
      contentLength: 42,
    }]);
    assert.equal(first.inserted, 1);

    upsertAttachmentMetadata(db, 7, [{
      id: "part-3-new",
      filename: "report.pdf",
      parsedPath: canonicalPath,
    }]);
    const rows = db.prepare("SELECT * FROM attachments WHERE email_id=7").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].remote_id, "part-3-new");
    assert.equal(rows[0].mime_type, "application/pdf");
    assert.equal(rows[0].size, 42);

    upsertAttachmentMetadata(db, 7, [{ filename: "report.pdf" }]);
    assert.equal(
      db.prepare("SELECT parsed_path FROM attachments WHERE email_id=7").get().parsed_path,
      "report.pdf",
    );
  });

  it("keeps same-name attachments with distinct remote ids separate within one capture", () => {
    const result = upsertAttachmentMetadata(db, 7, [
      { remoteId: "same-name-part-1", filename: "report.pdf", size: 3 },
      { remoteId: "same-name-part-2", filename: "report.pdf", size: 4 },
    ]);

    assert.equal(result.inserted, 2);
    assert.deepEqual(
      db.prepare("SELECT remote_id FROM attachments WHERE email_id = 7 ORDER BY id").all().map(row => row.remote_id),
      ["same-name-part-1", "same-name-part-2"],
    );
  });

  it("enriches a metadata-only attachment with its remote id in the same capture", () => {
    const result = upsertAttachmentMetadata(db, 7, [
      { filename: "metadata-only.pdf", mimeType: "application/pdf" },
      { remoteId: "metadata-only-part", filename: "metadata-only.pdf", size: 8 },
    ]);

    assert.equal(result.inserted, 1);
    assert.equal(result.updated, 1);
    const rows = db.prepare("SELECT remote_id, size FROM attachments WHERE email_id = 7 AND filename = ?").all("metadata-only.pdf");
    assert.deepEqual(rows.map(row => ({ ...row })), [{ remote_id: "metadata-only-part", size: 8 }]);
  });

  it("matches a new filename through the stable remote id", () => {
    upsertAttachmentMetadata(db, 7, [{ remoteId: "part-4", filename: "old.txt", mimeType: "text/plain" }]);
    const result = upsertAttachmentMetadata(db, 7, [{ remoteId: "part-4", filename: "new.txt" }]);
    assert.equal(result.updated, 1);
    assert.equal(db.prepare("SELECT filename FROM attachments WHERE email_id=7").get().filename, "new.txt");
  });

  it("treats unknown or zero sizes as null and preserves a valid captured size", () => {
    assert.equal(normalizeAttachmentMetadata({ contentLength: 0 }).size, null);
    assert.equal(normalizeAttachmentMetadata({ size: 0, contentLength: 9 }).size, 9);
    upsertAttachmentMetadata(db, 7, [{ remoteId: "part-size", filename: "size.bin", size: 42 }]);
    upsertAttachmentMetadata(db, 7, [{ remoteId: "part-size", size: 0 }]);
    assert.equal(db.prepare("SELECT size FROM attachments WHERE remote_id = 'part-size'").get().size, 42);
  });

  it("can participate in an outer transaction that rolls back email and attachment metadata together", () => {
    assert.throws(() => db.transaction(() => {
      db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (8, ?, ?)")
        .run("<rollback@example.invalid>", "Rollback");
      upsertAttachmentMetadataInTransaction(db, 8, [{ remoteId: "part-rollback", filename: "rollback.txt" }]);
      throw new Error("abort outer transaction");
    })(), /abort outer transaction/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM emails WHERE id = 8").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM attachments WHERE email_id = 8").get().count, 0);
  });

  it("collects every readMessage attachment before optional binary enrichments", () => {
    const rows = collectAttachmentMetadataRows([
      {
        message_id: "<patrol@example.invalid>",
        attachment_ids: ["fallback-part"],
        attachment_names: ["fallback.bin"],
        attachment_metas: [
          { id: "inline-part", filename: "inline.png", contentType: "image/png", contentLength: 0 },
          { id: "document-part", filename: "document.pdf", contentType: "application/pdf", contentLength: 512 },
        ],
      },
    ], [{
      messageId: "<patrol@example.invalid>",
      remoteId: "document-part",
      parsedPath: "/tmp/document.pdf",
      size: 512,
    }]);
    assert.deepEqual(rows.slice(0, 2).map((row) => row.remoteId), ["inline-part", "document-part"]);
    assert.equal(rows[0].size, null);
    assert.equal(rows[2].remoteId, "document-part");
  });

  it("downloads Coremail binaries and makes the attachment downloadable in WebUI", async () => {
    upsertAttachmentMetadata(db, 7, [{
      remoteId: "part-download",
      filename: "annual-goals.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 4,
    }]);
    const root = mkdtempSync(join(tmpdir(), "zymail-attachment-download-"));
    try {
      const result = await downloadAttachmentsForRecords({
        db,
        root,
        session: {
          downloadAttachment: async (mid, remoteId) => {
            assert.equal(mid, "2:coremail-mid");
            assert.equal(remoteId, "part-download");
            return { buffer: Buffer.from("xlsx"), contentType: "application/octet-stream" };
          },
        },
        records: [{
          emailId: 7,
          messageId: "<attachment-test@example.invalid>",
          apiMid: "2:coremail-mid",
          attachments: [{
            id: "part-download",
            filename: "annual-goals.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            contentLength: 4,
          }],
        }],
      });

      assert.deepEqual({ downloaded: result.downloaded, failed: result.failed }, { downloaded: 1, failed: 0 });
      const row = db.prepare("SELECT id, parsed_path FROM attachments WHERE email_id = 7 AND remote_id = 'part-download'").get();
      const localPath = resolveStoredAttachmentPath(row.parsed_path, { root });
      assert.equal(existsSync(localPath), true);
      assert.equal(readFileSync(localPath, "utf8"), "xlsx");
      const meta = getAttachmentMeta(db, row.id, { roots: [root], root });
      assert.equal(meta.availability, "download");
      assert.equal(meta.downloadable, true);
      assert.equal(meta.download_url, `/api/attachments/${row.id}/download`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters pending attachment downloads by the CST calendar date", () => {
    const insertEmail = db.prepare(
      "INSERT INTO emails (id, message_id, api_mid, subject, direction, date) VALUES (?, ?, ?, ?, 'outbound', ?)",
    );
    const insertAttachment = db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename) VALUES (?, ?, ?)",
    );

    insertEmail.run(8, "<utc-boundary@example.invalid>", "2:utc-boundary", "UTC boundary", "2026-08-03T16:30:00.000Z");
    insertAttachment.run(8, "utc-part", "utc.pdf");
    insertEmail.run(9, "<cst-boundary@example.invalid>", "2:cst-boundary", "CST boundary", "2026-08-04T00:30:00+08:00");
    insertAttachment.run(9, "cst-part", "cst.pdf");
    insertEmail.run(10, "<before-window@example.invalid>", "2:before-window", "Before window", "2026-08-03T15:59:59.000Z");
    insertAttachment.run(10, "before-part", "before.pdf");

    const records = collectAttachmentDownloadRecords(db, {
      direction: "outbound",
      since: "2026-08-04",
    });

    assert.deepEqual(records.map((record) => record.emailId), [8, 9]);
  });

  it("backfills existing outbound attachments and remains idempotent", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (8, ?, ?, ?, ?)")
      .run("<sent-attachment@example.invalid>", "2:sent-mid", "Sent attachment", "outbound");
    db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size) VALUES (?, ?, ?, ?, ?)")
      .run(8, "sent-part-4", "sent-report.pdf", "application/pdf", 4);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-attachment-backfill-"));
    let calls = 0;
    try {
      const session = {
        downloadAttachment: async (mid, remoteId) => {
          calls++;
          assert.equal(mid, "2:sent-mid");
          assert.equal(remoteId, "sent-part-4");
          return { buffer: Buffer.from("sent"), contentType: "application/pdf" };
        },
      };

      const first = await downloadPendingAttachments({ db, session, root, direction: "outbound" });
      assert.deepEqual({ downloaded: first.downloaded, failed: first.failed }, { downloaded: 1, failed: 0 });

      const row = db.prepare("SELECT id, parsed_path FROM attachments WHERE email_id = 8").get();
      assert.equal(existsSync(resolveStoredAttachmentPath(row.parsed_path, { root })), true);
      assert.equal(getAttachmentMeta(db, row.id, { roots: [root], root }).downloadable, true);

      const second = await downloadPendingAttachments({ db, session, root, direction: "outbound" });
      assert.deepEqual({ downloaded: second.downloaded, skipped: second.skipped, failed: second.failed }, { downloaded: 0, skipped: 1, failed: 0 });
      assert.equal(calls, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("materializes sent attachments from the upload snapshot without a second server download", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (11, ?, ?, ?, ?)")
      .run("<sent-source@example.invalid>", "2:sent-source", "Sent source", "outbound");
    upsertAttachmentMetadata(db, 11, [{
      remoteId: "source-part",
      filename: "source-report.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 12,
    }]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-source-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-source-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-source-input-"));
    const source = join(sourceDir, "source-report.xlsx");
    writeFileSync(source, "snapshot-bytes");
    let staged = null;
    try {
      staged = stageAttachmentSources([source], { stagingRoot });
      assert.notEqual(staged.attachments[0], source);
      let remoteCalls = 0;
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            remoteCalls++;
            return { buffer: Buffer.from("must-not-be-used"), contentType: "application/octet-stream" };
          },
        },
        emailId: 11,
        apiMid: "2:sent-source",
        messageId: "<sent-source@example.invalid>",
        attachments: [{ id: "source-part", filename: "source-report.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }],
        sources: staged.manifest,
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 1);
      assert.equal(result.remoteDownloaded, 0);
      assert.equal(remoteCalls, 0);
      const row = db.prepare("SELECT id, parsed_path FROM attachments WHERE email_id = 11").get();
      const localPath = resolveStoredAttachmentPath(row.parsed_path, { root });
      assert.ok(localPath && existsSync(localPath));
      assert.equal(readFileSync(localPath, "utf8"), "snapshot-bytes");
      assert.match(row.parsed_path, /^email-11\//);
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("materializes a sent attachment when the readback part id differs from the upload part id", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (18, ?, ?, ?, ?)")
      .run("<sent-id-drift@example.invalid>", "2:sent-id-drift", "Sent id drift", "outbound");
    upsertAttachmentMetadata(db, 18, [{ remoteId: "part-7", filename: "notice.pdf", size: 12 }]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-id-drift-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-id-drift-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-id-drift-input-"));
    const source = join(sourceDir, "notice.pdf");
    writeFileSync(source, "NOTICE-BYTES");
    let staged = null;
    let remoteCalls = 0;
    try {
      staged = stageAttachmentSources([source], { stagingRoot });
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            remoteCalls++;
            throw new Error("readback bytes must not be needed");
          },
        },
        emailId: 18,
        apiMid: "2:sent-id-drift",
        messageId: "<sent-id-drift@example.invalid>",
        attachments: [{ id: "part-7", filename: "notice.pdf", contentLength: 12 }],
        sources: staged.manifest,
        uploadedAttachments: [{ id: "upload-part-a", filename: "notice.pdf", sourceIndex: 0 }],
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 1);
      assert.equal(result.remoteDownloaded, 0);
      assert.equal(remoteCalls, 0);
      assert.deepEqual(result.reason_codes, []);
      const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 18").get();
      assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8"), "NOTICE-BYTES");
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  // Two different attachments can legitimately share a filename. The filename
  // fallback must then refuse to guess: binding either file to either row would
  // silently attach the wrong bytes, which is worse than reporting an
  // unresolved materialization (the reason code says which step it was).
  it("refuses to guess when two staged attachments share one filename", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (21, ?, ?, ?, ?)")
      .run("<sent-ambiguous@example.invalid>", "2:sent-ambiguous", "Sent ambiguous names", "outbound");
    upsertAttachmentMetadata(db, 21, [
      { remoteId: "part-a", filename: "report.pdf", size: 10 },
      { remoteId: "part-b", filename: "report.pdf", size: 10 },
    ]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-ambiguous-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-ambiguous-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-ambiguous-input-"));
    // The read-back part ids share no namespace with the upload ids, so only the
    // filename can identify a source — and here it identifies two: two different
    // files that happen to carry the same basename.
    const firstDir = join(sourceDir, "first");
    const secondDir = join(sourceDir, "second");
    mkdirSync(firstDir, { recursive: true });
    mkdirSync(secondDir, { recursive: true });
    const first = join(firstDir, "report.pdf");
    const second = join(secondDir, "report.pdf");
    writeFileSync(first, "REPORT-ONE");
    writeFileSync(second, "REPORT-TWO");
    let staged = null;
    try {
      staged = stageAttachmentSources([first, second], { stagingRoot });
      assert.deepEqual(staged.manifest.map((entry) => entry.filename), ["report.pdf", "report.pdf"]);

      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            throw new Error("ambiguous identity must not fall back to remote bytes");
          },
        },
        emailId: 21,
        apiMid: "2:sent-ambiguous",
        messageId: "<sent-ambiguous@example.invalid>",
        attachments: [
          { id: "part-a", filename: "report.pdf", contentLength: 10 },
          { id: "part-b", filename: "report.pdf", contentLength: 10 },
        ],
        sources: staged.manifest,
        uploadedAttachments: [
          { id: "upload-one", filename: "report.pdf", sourceIndex: 0 },
          { id: "upload-two", filename: "report.pdf", sourceIndex: 1 },
        ],
        root,
      });

      assert.equal(result.status, "pending");
      assert.equal(result.materialized, 0);
      assert.equal(result.remoteDownloaded, 0);
      // The local step says why it refused; the remote fallback then fails too because this
      // fixture's session cannot serve bytes — never because the wrong local file was used.
      assert.equal(result.reason_codes.includes("UPLOAD_SNAPSHOT_UNAVAILABLE"), true, result.reason_codes.join(","));
      const rows = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 21").all();
      assert.equal(rows.length, 2);
      assert.equal(rows.every((row) => row.parsed_path === null), true, JSON.stringify(rows));
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("does not let an inline readback part consume a missing uploaded attachment snapshot", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (16, ?, ?, ?, ?)")
      .run("<sent-inline@example.invalid>", "2:sent-inline", "Sent inline", "outbound");
    upsertAttachmentMetadata(db, 16, [{ remoteId: "inline-logo", filename: "logo.png", mimeType: "image/png" }]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-inline-root-"));
    const source = join(root, "report.pdf");
    writeFileSync(source, "REPORT-BYTES");
    try {
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async (mid, remoteId) => {
            assert.equal(mid, "2:sent-inline");
            assert.equal(remoteId, "inline-logo");
            return { buffer: Buffer.from("LOGO-BYTES"), contentType: "image/png" };
          },
        },
        emailId: 16,
        apiMid: "2:sent-inline",
        messageId: "<sent-inline@example.invalid>",
        attachments: [{ id: "inline-logo", filename: "logo.png", contentType: "image/png" }],
        sources: [{ index: 0, path: source, filename: "report.pdf" }],
        uploadedAttachments: [{ id: "uploaded-report", filename: "report.pdf", sourceIndex: 0 }],
        root,
      });

      assert.equal(result.status, "pending");
      assert.equal(result.materialized, 0);
      assert.equal(result.remoteDownloaded, 1);
      assert.equal(result.pending.some(item => item.filename === "report.pdf"), true);
      assert.deepEqual(result.reason_codes, ["SERVER_READBACK_MISSING"]);
      const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 16 AND remote_id = 'inline-logo'").get();
      assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8"), "LOGO-BYTES");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Real incident shape (ISS-048 C5): the sent mail readback numbers its parts
  // differently from the message they were copied from, so the same two
  // attachments come back with swapped part ids and no matching upload ids.
  // Identity must therefore resolve by unambiguous filename, not by part id
  // and not by array position.
  it("materializes a forwarded attachment pair whose readback part ids are swapped", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (20, ?, ?, ?, ?)")
      .run("<sent-swapped@example.invalid>", "2:sent-swapped", "Sent swapped parts", "outbound");
    upsertAttachmentMetadata(db, 20, [
      { remoteId: "3", filename: "notice.pdf", size: 10 },
      { remoteId: "4", filename: "training.zip", size: 9 },
    ]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-swapped-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-swapped-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-swapped-input-"));
    // Staged upload order is the source mail order: zip first, pdf second.
    const zipSource = join(sourceDir, "training.zip");
    const pdfSource = join(sourceDir, "notice.pdf");
    writeFileSync(zipSource, "ZIP-BYTES");
    writeFileSync(pdfSource, "PDF-BYTES");
    let staged = null;
    let remoteCalls = 0;
    try {
      staged = stageAttachmentSources([zipSource, pdfSource], { stagingRoot });
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            remoteCalls++;
            throw new Error("readback bytes must not be needed");
          },
        },
        emailId: 20,
        apiMid: "2:sent-swapped",
        messageId: "<sent-swapped@example.invalid>",
        attachments: [
          { id: "3", filename: "notice.pdf", contentLength: 10 },
          { id: "4", filename: "training.zip", contentLength: 9 },
        ],
        sources: staged.manifest,
        uploadedAttachments: [
          { id: "upload-zip", filename: "training.zip", sourceIndex: 0 },
          { id: "upload-pdf", filename: "notice.pdf", sourceIndex: 1 },
        ],
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 2);
      assert.equal(result.remoteDownloaded, 0);
      assert.equal(remoteCalls, 0);
      assert.deepEqual(result.reason_codes, []);
      const readBack = (remoteId) => {
        const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 20 AND remote_id = ?").get(remoteId);
        return readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8");
      };
      assert.equal(readBack("3"), "PDF-BYTES");
      assert.equal(readBack("4"), "ZIP-BYTES");
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("never binds colliding upload ids to differently named sent parts", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (22, ?, ?, ?, ?)")
      .run("<sent-id-collision@example.invalid>", "2:sent-id-collision", "Sent id collision", "outbound");
    upsertAttachmentMetadata(db, 22, [
      { remoteId: "3", filename: "brief.html", size: 10 },
      { remoteId: "4", filename: "brief.pdf", size: 9 },
      { remoteId: "5", filename: "promotion.zip", size: 8 },
    ]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-id-collision-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-id-collision-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-id-collision-input-"));
    const htmlSource = join(sourceDir, "brief.html");
    const pdfSource = join(sourceDir, "brief.pdf");
    const zipSource = join(sourceDir, "promotion.zip");
    writeFileSync(htmlSource, "<html>brief</html>");
    writeFileSync(pdfSource, "PDF-BYTES");
    writeFileSync(zipSource, "ZIP-BYTES");
    let staged = null;
    let remoteCalls = 0;
    try {
      staged = stageAttachmentSources([htmlSource, pdfSource, zipSource], { stagingRoot });
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            remoteCalls++;
            throw new Error("collision repair must use upload snapshots");
          },
        },
        emailId: 22,
        apiMid: "2:sent-id-collision",
        messageId: "<sent-id-collision@example.invalid>",
        attachments: [
          { id: "3", filename: "brief.html", contentLength: 10 },
          { id: "4", filename: "brief.pdf", contentLength: 9 },
          { id: "5", filename: "promotion.zip", contentLength: 8 },
        ],
        sources: staged.manifest,
        // Numeric upload ids overlap the read-back part ids but name different
        // files. Positional or id-only binding would assign ZIP bytes to HTML.
        uploadedAttachments: [
          { id: "3", filename: "promotion.zip", sourceIndex: 2 },
          { id: "4", filename: "brief.html", sourceIndex: 0 },
          { id: "5", filename: "brief.pdf", sourceIndex: 1 },
        ],
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 3);
      assert.equal(result.remoteDownloaded, 0);
      assert.equal(remoteCalls, 0);
      assert.deepEqual(result.reason_codes, []);
      const readBack = (remoteId) => {
        const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 22 AND remote_id = ?").get(remoteId);
        return readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8");
      };
      assert.equal(readBack("3"), "<html>brief</html>");
      assert.equal(readBack("4"), "PDF-BYTES");
      assert.equal(readBack("5"), "ZIP-BYTES");
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("replaces an existing cached attachment whose bytes belong to another part", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (23, ?, ?, ?, ?)")
      .run("<sent-cache-repair@example.invalid>", "2:sent-cache-repair", "Sent cache repair", "outbound");
    const root = mkdtempSync(join(tmpdir(), "zymail-sent-cache-repair-root-"));
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-sent-cache-repair-stage-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-sent-cache-repair-input-"));
    const source = join(sourceDir, "brief.html");
    const emailDir = join(root, "email-23");
    writeFileSync(source, "<html>approved brief</html>");
    mkdirSync(emailDir, { recursive: true });
    // Same size as the correct HTML, so the repair test exercises a content
    // comparison rather than succeeding only because the lengths differ.
    writeFileSync(join(emailDir, "24-brief.html"), "ZIP-BYTES-FROM-WRONG-PART--");
    db.prepare(`INSERT INTO attachments
      (id, email_id, remote_id, filename, mime_type, size, parsed_path)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      24,
      23,
      "3",
      "brief.html",
      "text/html",
      27,
      "email-23/24-brief.html",
    );
    let staged = null;
    try {
      staged = stageAttachmentSources([source], { stagingRoot });
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            throw new Error("the immutable upload snapshot should repair the cache");
          },
        },
        emailId: 23,
        apiMid: "2:sent-cache-repair",
        messageId: "<sent-cache-repair@example.invalid>",
        attachments: [{ id: "3", filename: "brief.html", contentLength: 27 }],
        sources: staged.manifest,
        uploadedAttachments: [{ id: "3", filename: "brief.html", sourceIndex: 0 }],
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 1);
      assert.equal(result.localSkipped, 0);
      const row = db.prepare("SELECT parsed_path, size FROM attachments WHERE id = 24").get();
      assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8"), "<html>approved brief</html>");
      assert.equal(row.size, Buffer.byteLength("<html>approved brief</html>"));
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(root, { recursive: true, force: true });
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("reports a remote fallback that cannot identify the record it was asked to fetch", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (19, ?, NULL, ?, ?)")
      .run("<sent-unidentifiable@example.invalid>", "Sent without api mid", "outbound");
    upsertAttachmentMetadata(db, 19, [{ remoteId: "part-9", filename: "notice.pdf", size: 12 }]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-unidentifiable-root-"));
    let remoteCalls = 0;
    try {
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async () => {
            remoteCalls++;
            throw new Error("an unidentifiable record must not be downloaded");
          },
        },
        emailId: 19,
        apiMid: null,
        messageId: null,
        attachments: [{ id: "part-9", filename: "notice.pdf", contentLength: 12 }],
        sources: [],
        uploadedAttachments: [],
        root,
      });

      assert.equal(result.status, "pending");
      assert.equal(result.materialized, 0);
      assert.equal(result.remoteDownloaded, 0);
      assert.equal(result.remoteFailed, 1);
      assert.equal(remoteCalls, 0);
      assert.equal(result.reason_codes.includes("REMOTE_RECORD_UNUSABLE"), true);
      assert.equal(result.errors.some(item => item.error === "record identifiers unavailable"), true);
      assert.equal(result.pending.some(item => item.filename === "notice.pdf"), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("materializes two same-name sent attachments by upload part id", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (17, ?, ?, ?, ?)")
      .run("<sent-duplicates@example.invalid>", "2:sent-duplicates", "Sent duplicates", "outbound");
    upsertAttachmentMetadata(db, 17, [
      { remoteId: "duplicate-part-1", filename: "report.pdf" },
      { remoteId: "duplicate-part-2", filename: "report.pdf" },
    ]);

    const root = mkdtempSync(join(tmpdir(), "zymail-sent-duplicates-root-"));
    const firstDir = mkdtempSync(join(tmpdir(), "zymail-sent-duplicate-a-"));
    const secondDir = mkdtempSync(join(tmpdir(), "zymail-sent-duplicate-b-"));
    const first = join(firstDir, "report.pdf");
    const second = join(secondDir, "report.pdf");
    writeFileSync(first, "FIRST");
    writeFileSync(second, "SECOND");
    try {
      const result = await finalizeSentAttachments({
        db,
        session: { downloadAttachment: async () => { throw new Error("snapshot should be used"); } },
        emailId: 17,
        apiMid: "2:sent-duplicates",
        messageId: "<sent-duplicates@example.invalid>",
        attachments: [
          { id: "duplicate-part-1", filename: "report.pdf" },
          { id: "duplicate-part-2", filename: "report.pdf" },
        ],
        sources: [
          { index: 0, path: first, filename: "report.pdf" },
          { index: 1, path: second, filename: "report.pdf" },
        ],
        uploadedAttachments: [
          { id: "duplicate-part-1", filename: "report.pdf", sourceIndex: 0 },
          { id: "duplicate-part-2", filename: "report.pdf", sourceIndex: 1 },
        ],
        root,
      });

      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 2);
      const rows = db.prepare("SELECT remote_id, parsed_path FROM attachments WHERE email_id = 17 ORDER BY id").all();
      assert.equal(rows.length, 2);
      assert.equal(readFileSync(resolveStoredAttachmentPath(rows[0].parsed_path, { root }), "utf8"), "FIRST");
      assert.equal(readFileSync(resolveStoredAttachmentPath(rows[1].parsed_path, { root }), "utf8"), "SECOND");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(firstDir, { recursive: true, force: true });
      rmSync(secondDir, { recursive: true, force: true });
    }
  });

  it("rejects a missing source before any send-side staging is returned", () => {
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-send-stage-reject-"));
    try {
      assert.throws(
        () => stageAttachmentSources([join(stagingRoot, "missing.pdf")], { stagingRoot }),
        /attachment source not found/,
      );
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  });

  it("preserves caller-supplied filename and media type when an opaque compose path is staged", () => {
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-send-stage-opaque-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-send-stage-opaque-input-"));
    const opaquePath = join(sourceDir, "ha_abcdefghijklmnopqrstuvwxyz");
    writeFileSync(opaquePath, "opaque-bytes");
    let staged = null;
    try {
      staged = stageAttachmentSources([{
        path: opaquePath,
        filename: "计划.docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }], { stagingRoot });
      // The transport receives a descriptor, not a bare path, so the upload
      // layer can use the caller's name and MIME instead of re-deriving them
      // from the opaque storage name.
      assert.equal(basename(staged.attachments[0].path), "计划.docx");
      assert.equal(staged.attachments[0].filename, "计划.docx");
      assert.equal(
        staged.attachments[0].mediaType,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      assert.notEqual(staged.attachments[0].path, opaquePath);
      assert.equal(readFileSync(staged.attachments[0].path, "utf8"), "opaque-bytes");
      assert.equal(staged.manifest[0].filename, "计划.docx");
      assert.equal(
        staged.manifest[0].mediaType,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      assert.equal(staged.manifest[0].sourcePath, opaquePath);
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("keeps the legacy plain-path staging behavior for direct local file sends", () => {
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-send-stage-legacy-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "zymail-send-stage-legacy-input-"));
    const source = join(sourceDir, "report.pdf");
    writeFileSync(source, "PDF-BYTES");
    let staged = null;
    try {
      staged = stageAttachmentSources([source], { stagingRoot });
      assert.equal(basename(staged.attachments[0].path), "report.pdf");
      assert.equal(staged.attachments[0].filename, "report.pdf");
      assert.equal(staged.attachments[0].mediaType, null);
      assert.equal(staged.manifest[0].filename, "report.pdf");
      assert.equal(staged.manifest[0].mediaType, null);
      assert.equal(staged.manifest[0].sourcePath, source);
    } finally {
      cleanupAttachmentSourceStage(staged?.stageDir);
      rmSync(stagingRoot, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it("refuses workspace-resource references and points at the draft lane", () => {
    const stagingRoot = mkdtempSync(join(tmpdir(), "zymail-send-stage-ref-"));
    try {
      for (const reference of ["rs_2spuzl5g4cihna2nvozttyty3u", "email_attachment:123"]) {
        assert.throws(
          () => stageAttachmentSources([reference], { stagingRoot }),
          /not supported by the direct send path.*zy-mail draft create/s,
          `expected ${reference} to be refused with an actionable pointer`,
        );
      }
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  });

  it("serializes concurrent missing-attachment downloads and rechecks the local path", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (12, ?, ?, ?, ?)")
      .run("<concurrent@example.invalid>", "2:concurrent", "Concurrent", "outbound");
    upsertAttachmentMetadata(db, 12, [{ remoteId: "same-part", filename: "same.pdf", size: 4 }]);
    const root = mkdtempSync(join(tmpdir(), "zymail-concurrent-attachment-"));
    let calls = 0;
    const session = {
      downloadAttachment: async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 25));
        return { buffer: Buffer.from("same"), contentType: "application/pdf" };
      },
    };
    const record = {
      emailId: 12,
      apiMid: "2:concurrent",
      attachments: [{ id: "same-part", filename: "same.pdf", contentType: "application/pdf" }],
    };
    try {
      const [first, second] = await Promise.all([
        downloadAttachmentsForRecords({ db, session, root, records: [record] }),
        downloadAttachmentsForRecords({ db, session, root, records: [record] }),
      ]);
      assert.equal(calls, 1);
      assert.equal(first.downloaded + second.downloaded, 1);
      assert.equal(first.skipped + second.skipped, 1);
      assert.equal(first.failed + second.failed, 0);
      const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 12").get();
      assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8"), "same");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses Coremail only as a fallback when the send snapshot cannot be mapped", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (13, ?, ?, ?, ?)")
      .run("<fallback@example.invalid>", "2:fallback", "Fallback", "outbound");
    upsertAttachmentMetadata(db, 13, [{ remoteId: "fallback-part", filename: "fallback.pdf", size: 8 }]);
    const root = mkdtempSync(join(tmpdir(), "zymail-fallback-attachment-"));
    let calls = 0;
    try {
      const result = await finalizeSentAttachments({
        db,
        session: {
          downloadAttachment: async (mid, remoteId) => {
            calls++;
            assert.equal(mid, "2:fallback");
            assert.equal(remoteId, "fallback-part");
            return { buffer: Buffer.from("fallback"), contentType: "application/pdf" };
          },
        },
        emailId: 13,
        apiMid: "2:fallback",
        messageId: "<fallback@example.invalid>",
        attachments: [{ id: "fallback-part", filename: "fallback.pdf", contentType: "application/pdf" }],
        sources: [{ index: 0, path: join(root, "missing-source.pdf"), filename: "fallback.pdf" }],
        root,
      });
      assert.equal(result.status, "ready");
      assert.equal(result.materialized, 0);
      assert.equal(result.remoteDownloaded, 1);
      assert.equal(calls, 1);
      const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = 13").get();
      assert.equal(readFileSync(resolveStoredAttachmentPath(row.parsed_path, { root }), "utf8"), "fallback");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps identical filename and remote-part attachments isolated by email", async () => {
    db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (14, ?, ?, ?, ?), (15, ?, ?, ?, ?)")
      .run("<same-a@example.invalid>", "2:same-a", "Same A", "outbound", "<same-b@example.invalid>", "2:same-b", "Same B", "outbound");
    upsertAttachmentMetadata(db, 14, [{ remoteId: "same-remote", filename: "same.xlsx" }]);
    upsertAttachmentMetadata(db, 15, [{ remoteId: "same-remote", filename: "same.xlsx" }]);
    const root = mkdtempSync(join(tmpdir(), "zymail-isolated-attachment-"));
    try {
      const session = {
        downloadAttachment: async (mid) => ({ buffer: Buffer.from(mid.endsWith("a") ? "A" : "B"), contentType: "application/octet-stream" }),
      };
      await downloadPendingAttachments({ db, session, root, direction: "outbound" });
      const rows = db.prepare("SELECT email_id, parsed_path FROM attachments WHERE email_id IN (14, 15) ORDER BY email_id").all();
      const localPaths = rows.map(row => resolveStoredAttachmentPath(row.parsed_path, { root }));
      assert.notEqual(localPaths[0], localPaths[1]);
      assert.match(localPaths[0].replaceAll("\\", "/"), /email-14\//);
      assert.match(localPaths[1].replaceAll("\\", "/"), /email-15\//);
      assert.equal(readFileSync(localPaths[0], "utf8"), "A");
      assert.equal(readFileSync(localPaths[1], "utf8"), "B");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ensureAttachmentDownloaded (on-demand WebUI download)", () => {
  it("returns already-local when the binary is on disk", async () => {
    const dir = mkdtempSync(join(paths.attachments, "ondemand-"));
    try {
      const filePath = join(dir, "present.pdf");
      writeFileSync(filePath, "local-bytes");
      db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
      db.prepare("INSERT INTO attachments (email_id, remote_id, filename, parsed_path) VALUES (7, 'p1', 'present.pdf', ?)").run(filePath);
      const result = await ensureAttachmentDownloaded(db, db.prepare("SELECT id FROM attachments WHERE email_id = 7").get().id, { root: dir });
      assert.equal(result.status, "already-local");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("downloads a metadata-only row with a persisted-session factory", async () => {
    const dir = mkdtempSync(join(paths.attachments, "ondemand-"));
    try {
      db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
      db.prepare("INSERT INTO attachments (email_id, remote_id, filename, size) VALUES (7, 'p2', 'report.xlsx', 123)").run();
      const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
      const fakeSession = {
        loadPersisted: () => true,
        downloadAttachment: async () => ({ buffer: Buffer.from("xlsx-bytes"), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      };
      const result = await ensureAttachmentDownloaded(db, row.id, { root: dir, sessionFactory: () => fakeSession });
      assert.equal(result.status, "downloaded");
      const meta = db.prepare("SELECT parsed_path, size FROM attachments WHERE id = ?").get(row.id);
      assert.ok(meta.parsed_path, "parsed_path must be written");
      assert.equal(meta.size, 10, "size must be corrected to actual bytes");
      assert.ok(existsSync(resolveStoredAttachmentPath(meta.parsed_path, { root: dir })));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("force-redownloads and atomically replaces an existing wrong cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-attachment-repair-"));
    try {
      db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
      db.prepare(`INSERT INTO attachments
        (email_id, remote_id, filename, mime_type, size, parsed_path, content_summary)
        VALUES (7, 'part-3', 'brief.html', 'text/html', ?, ?, ?)`).run(
        18,
        "email-7/1-brief.html",
        "stale summary from the ZIP bytes",
      );
      const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
      const existing = resolveStoredAttachmentPath("email-7/1-brief.html", { root: dir });
      mkdirSync(dirname(existing), { recursive: true });
      writeFileSync(existing, "PK-WRONG-ZIP-BYTES");
      let requested = null;
      const repairedBytes = Buffer.from("<html>correct</html>");
      const fakeSession = {
        loadPersisted: () => true,
        downloadAttachment: async (mid, remoteId) => {
          requested = { mid, remoteId };
          return { buffer: repairedBytes, contentType: "text/html" };
        },
      };

      const result = await ensureAttachmentDownloaded(db, row.id, {
        root: dir,
        sessionFactory: () => fakeSession,
        force: true,
      });

      assert.deepEqual(requested, { mid: "api-mid-7", remoteId: "part-3" });
      assert.equal(result.status, "repaired");
      assert.equal(result.replaced, true);
      assert.equal(result.sha256, "015d353494eb9b694ee193695f804e4016bfbb2653fcc0d282ce4b280c253f02");
      assert.equal(readFileSync(existing, "utf8"), "<html>correct</html>");
      const metadata = db.prepare("SELECT size, mime_type, content_summary FROM attachments WHERE id = ?").get(row.id);
      assert.equal(metadata.size, repairedBytes.length);
      assert.equal(metadata.mime_type, "text/html");
      assert.equal(metadata.content_summary, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes a registered attachment to a new immutable resource after repair", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-attachment-resource-repair-"));
    try {
      db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
      db.prepare(`INSERT INTO attachments
        (email_id, remote_id, filename, mime_type, size, parsed_path)
        VALUES (7, 'part-5', 'brief.html', 'text/html', 18, 'email-7/1-brief.html')`).run();
      const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
      const existing = resolveStoredAttachmentPath("email-7/1-brief.html", { root: dir });
      mkdirSync(dirname(existing), { recursive: true });
      writeFileSync(existing, "PK-WRONG-ZIP-BYTES");

      const objects = createObjectStore();
      const resources = createResourceService({ db, objects, root: null });
      const oldResource = await resources.registerObject({
        kind: "attachment",
        input: Buffer.from("PK-WRONG-ZIP-BYTES"),
        media_type: "text/html",
        sensitivity: "sensitive",
        display_name: "brief.html",
      });
      const lowerClassResource = await resources.registerObject({
        kind: "attachment",
        input: Buffer.from("<html>correct</html>"),
        media_type: "text/html",
        sensitivity: "normal",
        display_name: "brief.html",
      });
      db.prepare("UPDATE attachments SET resource_id = ?, object_hash = ? WHERE id = ?").run(
        oldResource.resource_id,
        oldResource.object_hash,
        row.id,
      );

      const repaired = await ensureAttachmentDownloaded(db, row.id, {
        root: dir,
        force: true,
        sessionFactory: () => ({
          loadPersisted: () => true,
          downloadAttachment: async () => ({
            buffer: Buffer.from("<html>correct</html>"),
            contentType: "text/html",
          }),
        }),
      });
      assert.equal(repaired.status, "repaired");

      const refreshed = await registerEmailAttachmentResource({
        db,
        attachmentId: row.id,
        refreshExisting: true,
        sensitivity: "normal",
        root: dir,
      });
      const pointer = db.prepare("SELECT resource_id, object_hash FROM attachments WHERE id = ?").get(row.id);
      const newResource = resources.get(refreshed.resource_id);
      assert.notEqual(refreshed.resource_id, oldResource.resource_id);
      assert.notEqual(refreshed.resource_id, lowerClassResource.resource_id,
        "repair must not downgrade a sensitive attachment by reusing lower-class bytes");
      assert.notEqual(refreshed.object_hash, oldResource.object_hash);
      assert.equal(pointer.resource_id, refreshed.resource_id);
      assert.equal(pointer.object_hash, refreshed.object_hash);
      assert.equal(newResource.sensitivity, "sensitive");
      assert.ok(resources.get(oldResource.resource_id), "historical citations keep the old immutable resource");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the existing cache when a forced redownload fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-attachment-repair-fail-"));
    try {
      db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
      db.prepare(`INSERT INTO attachments
        (email_id, remote_id, filename, parsed_path)
        VALUES (7, 'part-4', 'brief.html', 'email-7/1-brief.html')`).run();
      const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
      const existing = resolveStoredAttachmentPath("email-7/1-brief.html", { root: dir });
      mkdirSync(dirname(existing), { recursive: true });
      writeFileSync(existing, "OLD-BYTES");

      const result = await ensureAttachmentDownloaded(db, row.id, {
        root: dir,
        force: true,
        sessionFactory: () => ({
          loadPersisted: () => true,
          downloadAttachment: async () => { throw new Error("network failed"); },
        }),
      });

      assert.equal(result.status, "failed");
      assert.equal(readFileSync(existing, "utf8"), "OLD-BYTES");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast without a persisted session", async () => {
    db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("api-mid-7");
    db.prepare("INSERT INTO attachments (email_id, remote_id, filename, size) VALUES (7, 'p3', 'x.pdf', 5)").run();
    const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
    const result = await ensureAttachmentDownloaded(db, row.id, { sessionFactory: () => ({ loadPersisted: () => false }) });
    assert.equal(result.status, "no-session");
  });

  it("refuses rows without a Coremail remote id or api mid", async () => {
    db.prepare("INSERT INTO attachments (email_id, filename) VALUES (7, 'orphan.pdf')").run();
    const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7").get();
    const result = await ensureAttachmentDownloaded(db, row.id);
    assert.equal(result.status, "unavailable");
  });
});
