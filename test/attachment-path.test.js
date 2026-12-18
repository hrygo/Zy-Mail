import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  normalizeStoredAttachmentPaths,
  resolveStoredAttachmentPath,
  toStoredAttachmentPath,
} from "../src/services/attachment-path.js";
import { upsertAttachmentMetadata } from "../src/services/attachment-store.js";
import { getAttachmentMeta, readAttachment } from "../src/webui/services/attachment-reader.js";

let sandbox;
let root;
let outside;
let db;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "zymail-attachment-path-"));
  root = join(sandbox, "data", "attachments");
  outside = join(sandbox, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject) VALUES (7, ?, ?)")
    .run("<attachment-path@example.invalid>", "Attachment path test");
});

afterEach(() => {
  db.close();
  rmSync(sandbox, { recursive: true, force: true });
});

function insertAttachment(id, filename, parsedPath, size = null) {
  db.prepare("INSERT INTO attachments (id, email_id, filename, parsed_path, size) VALUES (?, 7, ?, ?, ?)")
    .run(id, filename, parsedPath, size);
}

describe("portable attachment path storage", () => {
  it("round-trips Unicode, spaces, and portable separators", () => {
    const localPath = join(root, "parsed", "项目 周报", "附件（终稿）.xlsx");
    mkdirSync(join(root, "parsed", "项目 周报"), { recursive: true });
    writeFileSync(localPath, "xlsx");

    const stored = "parsed/项目 周报/附件（终稿）.xlsx";
    assert.equal(toStoredAttachmentPath(localPath, { root }), stored);
    assert.equal(toStoredAttachmentPath("parsed\\项目 周报\\附件（终稿）.xlsx", { root }), stored);
    assert.equal(resolveStoredAttachmentPath(stored, { root }), localPath);
    assert.equal(existsSync(resolveStoredAttachmentPath(stored, { root })), true);
  });

  it("rejects traversal, NUL, root-only, and new absolute paths outside the attachment root", () => {
    assert.equal(toStoredAttachmentPath("../outside.txt", { root }), null);
    assert.equal(toStoredAttachmentPath("safe/../../outside.txt", { root }), null);
    assert.equal(toStoredAttachmentPath("bad\0name.txt", { root }), null);
    assert.equal(toStoredAttachmentPath(root, { root }), null);
    assert.equal(toStoredAttachmentPath(join(outside, "secret.txt"), { root }), null);
    assert.equal(toStoredAttachmentPath("C:\\Users\\other\\.zymail\\data\\attachments\\secret.txt", { root }), null);
    assert.equal(resolveStoredAttachmentPath("../outside.txt", { root }), null);
    assert.equal(resolveStoredAttachmentPath("", { root }), null);
  });

  it("migrates current, old POSIX, and old Windows absolute paths then remains idempotent", () => {
    const fixtures = [
      [1, "parsed/current.txt", "current"],
      [2, "parsed/旧目录.txt", "legacy-posix"],
      [3, "inline/windows.png", "legacy-windows"],
      [4, "inline/unc.png", "legacy-unc"],
    ];
    for (const [, suffix, body] of fixtures) {
      const localPath = join(root, ...suffix.split("/"));
      mkdirSync(join(localPath, ".."), { recursive: true });
      writeFileSync(localPath, body);
    }

    insertAttachment(1, "current.txt", join(root, "parsed", "current.txt"), Buffer.byteLength("current"));
    insertAttachment(2, "旧目录.txt", "/Users/old/.zymail/data/attachments/parsed/旧目录.txt", Buffer.byteLength("legacy-posix"));
    insertAttachment(3, "windows.png", "C:\\Users\\old\\.zymail\\Data\\Attachments\\inline\\windows.png", Buffer.byteLength("legacy-windows"));
    insertAttachment(4, "unc.png", "\\\\server\\profile\\.zymail\\data\\attachments\\inline\\unc.png", Buffer.byteLength("legacy-unc"));

    assert.deepEqual(normalizeStoredAttachmentPaths(db, { root }), { checked: 4, normalized: 4 });
    assert.deepEqual(
      db.prepare("SELECT id, parsed_path FROM attachments ORDER BY id").all()
        .map((row) => ({ id: row.id, parsed_path: row.parsed_path })),
      fixtures.map(([id, suffix]) => ({ id, parsed_path: suffix })),
    );
    assert.deepEqual(normalizeStoredAttachmentPaths(db, { root }), { checked: 4, normalized: 0 });
  });

  it("skips missing files and directories but tolerates transfer-encoded size metadata", () => {
    const candidate = join(root, "parsed", "wrong-size.txt");
    mkdirSync(join(root, "parsed", "folder-only"), { recursive: true });
    writeFileSync(candidate, "actual");
    insertAttachment(1, "missing.txt", "/Users/old/.zymail/data/attachments/parsed/missing.txt", 7);
    insertAttachment(2, "folder-only", "/Users/old/.zymail/data/attachments/parsed/folder-only", null);
    insertAttachment(3, "wrong-size.txt", "/Users/old/.zymail/data/attachments/parsed/wrong-size.txt", 999);

    assert.deepEqual(normalizeStoredAttachmentPaths(db, { root }), { checked: 3, normalized: 1 });
    assert.deepEqual(
      db.prepare("SELECT parsed_path FROM attachments ORDER BY id").all().map((row) => row.parsed_path),
      [
        "/Users/old/.zymail/data/attachments/parsed/missing.txt",
        "/Users/old/.zymail/data/attachments/parsed/folder-only",
        "parsed/wrong-size.txt",
      ],
    );
    assert.equal(db.prepare("SELECT size FROM attachments WHERE id = 3").get().size, 999);
  });

  it("rejects a symlink that escapes the approved root", () => {
    const secret = join(outside, "secret.txt");
    const link = join(root, "parsed", "linked.txt");
    writeFileSync(secret, "secret");
    mkdirSync(join(root, "parsed"), { recursive: true });
    symlinkSync(secret, link);
    insertAttachment(1, "linked.txt", link, 6);

    assert.deepEqual(normalizeStoredAttachmentPaths(db, { root }), { checked: 1, normalized: 0 });
    assert.throws(
      () => readAttachment(db, 1, { roots: [root], root }),
      { code: "OUTSIDE_ROOT" },
    );
  });

  it("stores only root-relative new paths and preserves legacy values on invalid enrichment", () => {
    const validPath = join(root, "email-7", "report.pdf");
    mkdirSync(join(root, "email-7"), { recursive: true });
    writeFileSync(validPath, "%PDF");

    upsertAttachmentMetadata(db, 7, [{ remoteId: "valid", filename: "report.pdf", parsedPath: validPath }], { root });
    upsertAttachmentMetadata(db, 7, [{ remoteId: "outside", filename: "outside.txt", parsedPath: join(outside, "outside.txt") }], { root });
    const valid = db.prepare("SELECT parsed_path FROM attachments WHERE remote_id = 'valid'").get();
    const rejected = db.prepare("SELECT parsed_path FROM attachments WHERE remote_id = 'outside'").get();
    assert.equal(valid.parsed_path, "email-7/report.pdf");
    assert.equal(rejected.parsed_path, null);

    db.prepare("UPDATE attachments SET parsed_path = ? WHERE remote_id = 'outside'").run("/legacy/outside.txt");
    upsertAttachmentMetadata(db, 7, [{ remoteId: "outside", parsedPath: "../escape.txt", size: 42 }], { root });
    assert.equal(
      db.prepare("SELECT parsed_path FROM attachments WHERE remote_id = 'outside'").get().parsed_path,
      "/legacy/outside.txt",
    );
  });

  it("distinguishes missing relative files from metadata-only attachments", () => {
    insertAttachment(1, "missing.pdf", "parsed/missing.pdf");
    insertAttachment(2, "pending.pdf", null);

    assert.equal(getAttachmentMeta(db, 1, { roots: [root], root }).availability, "missing");
    assert.equal(getAttachmentMeta(db, 2, { roots: [root], root }).availability, "not_extracted");
  });

  it("does nothing when the configured attachment root does not exist", () => {
    const absentRoot = join(sandbox, "absent", "attachments");
    insertAttachment(1, "legacy.txt", "/Users/old/.zymail/data/attachments/legacy.txt");
    assert.deepEqual(normalizeStoredAttachmentPaths(db, { root: absentRoot }), { checked: 0, normalized: 0 });
  });
});
