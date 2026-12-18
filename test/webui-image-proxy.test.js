import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Fastify from "fastify";

import { createDatabase } from "../src/db/driver.js";
import { getWebuiDataVersion, initSchema } from "../src/db/index.js";

const downloadAttachment = mock.fn(async () => ({
  buffer: new Uint8Array([137, 80, 78, 71]),
  contentType: "image/png",
}));
const initSession = mock.fn(async () => {});
// Default: a persisted session is available. Tests flip this flag to simulate
// a missing/stale session file — the proxy must then fail fast, never refresh.
let persistedSessionAvailable = true;
const loadPersistedSession = mock.fn(() => persistedSessionAvailable);
class MockApiSession {
  constructor() {
    this.downloadAttachment = downloadAttachment;
    this.sid = "test-sid";
    this.cookieString = "test-cookie=1";
    this.loadPersisted = loadPersistedSession;
  }

  async init() {
    return initSession();
  }
}
const cacheDir = mkdtempSync(join(tmpdir(), "zymail-image-cache-"));

mock.module("../src/auth/api-session.js", {
  namedExports: { ApiSession: MockApiSession },
});
const { paths: fixturePaths } = await import("../src/paths.js");
mock.module("../src/paths.js", {
  namedExports: { paths: { ...fixturePaths, attachments: cacheDir, attParsed: join(cacheDir, "parsed") } },
});

const {
  getAttachmentImage,
  proxyCoremailImage,
  downloadAttachmentImage,
  downloadCoremailImage,
  downloadImagesForEmail,
  rewriteHtmlImages,
  validateCoremailImageUrl,
} = await import("../src/webui/services/image-proxy.js");
const { getAttachmentMeta } = await import("../src/webui/services/attachment-reader.js");
const { resolveStoredAttachmentPath } = await import("../src/services/attachment-path.js");

const inlineId = (mid, part) => `inline-${createHash("sha256").update(mid).update("\0").update(part).digest("hex")}`;

let db;
let dbPath;
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-image-proxy-"));
  dbPath = join(dir, randomUUID() + ".db");
  db = createDatabase(dbPath);
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, api_mid) VALUES (?, ?, ?, ?)")
    .run(7, "<image@example.com>", "Inline image", "coremail-mid-7");
  db.prepare("INSERT INTO attachments (id, email_id, remote_id, filename, mime_type) VALUES (?, ?, ?, ?, ?)")
    .run(42, 7, "coremail-part-42", "logo.png", "image/png");
  mkdirSync(join(cacheDir, "parsed"), { recursive: true });
  writeFileSync(join(cacheDir, "parsed", "logo.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
  downloadAttachment.mock.resetCalls();
  initSession.mock.resetCalls();
  persistedSessionAvailable = true;
  loadPersistedSession.mock.resetCalls();
});

// ── data URI + _src placeholder handling (Coremail pasted screenshots) ────

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG_URI = `data:image/png;base64,${TINY_PNG_B64}`;

test("rewrites a Coremail _src data URI to a local attachment image path and persists it once", () => {
  const html = `<img _src="${TINY_PNG_URI}" alt="pasted screenshot">`;
  const rewritten = rewriteHtmlImages(html, 7, [], db);
  assert.match(rewritten, /src="\/api\/emails\/7\/attachments\/data-[a-f0-9]+\/image"/);
  assert.match(rewritten, /data-original-src="data-uri"/);
  const rows = db.prepare("SELECT remote_id, parsed_path FROM attachments WHERE email_id = 7 AND remote_id LIKE 'data-%'").all();
  assert.equal(rows.length, 1);
  assert.ok(rows[0].parsed_path && existsSync(resolveStoredAttachmentPath(rows[0].parsed_path, { root: cacheDir })));

  // Idempotent: a second rewrite neither duplicates rows nor rewrites bytes.
  rewriteHtmlImages(html, 7, [], db);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments WHERE email_id = 7 AND remote_id LIKE 'data-%'").get().n, 1);
});

test("rewrites a plain src data URI the same way", () => {
  const html = `<img src="${TINY_PNG_URI}">`;
  const rewritten = rewriteHtmlImages(html, 7, [], db);
  assert.match(rewritten, /src="\/api\/emails\/7\/attachments\/data-[a-f0-9]+\/image"/);
});

test("leaves data URIs untouched when no db is available instead of half-rewriting", () => {
  const html = `<img _src="${TINY_PNG_URI}">`;
  assert.equal(rewriteHtmlImages(html, 7, [], null), html);
});

test("rejects SVG data URIs (script-capable) without persisting anything", () => {
  const svgUri = "data:image/svg+xml;base64,PHN2Zy8+";
  const html = `<img src="${svgUri}">`;
  const rewritten = rewriteHtmlImages(html, 7, [], db);
  assert.equal(rewritten, html);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments WHERE email_id = 7 AND remote_id LIKE 'data-%'").get().n, 0);
});

test("promotes a _src remote URL placeholder to src when the image has no src", () => {
  const html = `<img _src="https://tracker.example.com/pixel.png" width="1" height="1">`;
  const rewritten = rewriteHtmlImages(html, 7, [], db);
  assert.match(rewritten, /<img src="https:\/\/tracker\.example\.com\/pixel\.png"/);
  assert.doesNotMatch(rewritten, /_src=/);
});

test("does not promote _src when the image already has a real src", () => {
  const html = `<img src="https://mail.example.invalid/coremail/s?func=mbox:getMessageData&amp;mid=1&amp;part=3" _src="https://other.example.com/x.png">`;
  const rewritten = rewriteHtmlImages(html, 7, [], db);
  assert.match(rewritten, /src="\/api\/proxy\/image\?emailId=7&amp;url=/);
  assert.match(rewritten, /_src="https:\/\/other\.example\.com\/x\.png"/);
});

test("downloadImagesForEmail persists _src data URIs locally without any session or network call", async () => {
  // The fixture attachment (logo.png) is downloaded through the usual path,
  // so capture its expected call count first, then assert the data URI was
  // converted locally without adding a network call of its own.
  const expectedSessionCalls = 1; // logo.png fixture download
  const html = `<img _src="${TINY_PNG_URI}">`;
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(html);
  const count = await downloadImagesForEmail(db, 7, null);
  assert.ok(count >= 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments WHERE email_id = 7 AND remote_id LIKE 'data-%'").get().n, 1);
  assert.equal(downloadAttachment.mock.calls.length, expectedSessionCalls);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("GET image reads the exact approved DB attachment path without remote session or writes", async () => {
  db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = 42")
    .run(join(cacheDir, "parsed", "logo.png"));
  const result = await getAttachmentImage(db, 7, "42");

  assert.equal(initSession.mock.callCount(), 0);
  assert.equal(downloadAttachment.mock.callCount(), 0);
  assert.equal(result.contentType, "image/png");
});

test("proxyCoremailImage serves an existing local attachment and never fetches remotely", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = 42")
    .run(join(cacheDir, "parsed", "logo.png"));

  try {
    const result = await proxyCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=coremail-part-42", db);

    assert.equal(initSession.mock.callCount(), 0);
    assert.equal(downloadAttachment.mock.callCount(), 0);
    assert.equal(loadPersistedSession.mock.callCount(), 0, "a fast-path hit must not even load the session");
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(result.contentType, "image/png");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("proxyCoremailImage preserves a literal plus in the Coremail mid", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = 7").run("coremail+mid-7");
  db.prepare("UPDATE attachments SET remote_id = ?, parsed_path = ? WHERE id = 42")
    .run("coremail-part-plus", join(cacheDir, "parsed", "logo.png"));

  try {
    const result = await proxyCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail+mid-7&part=coremail-part-plus",
      db,
    );

    assert.equal(result.contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(loadPersistedSession.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("accepts only the configured Coremail HTTPS origin", () => {
  assert.throws(
    () => validateCoremailImageUrl("https://untrusted.example.invalid/coremail/image", "https://mail.example.invalid"),
    /origin/i,
  );
  assert.throws(
    () => validateCoremailImageUrl("http://mail.example.invalid/coremail/image", "https://mail.example.invalid"),
    /HTTPS|origin/i,
  );
  assert.equal(
    validateCoremailImageUrl("/coremail/image", "https://mail.example.invalid").origin,
    "https://mail.example.invalid",
  );
});

const SAME_MAIL_MID = "current+mid-7";
const SAME_MAIL_IMAGE_URL = `https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=${SAME_MAIL_MID}&part=3`;

function legacyImageFile(mid, part) {
  const filename = `${inlineId(mid, part).slice(0, -32)}.png`;
  return { filename, path: join(cacheDir, "inline", `7_${filename}`) };
}

function seedSameMailImage() {
  const png = Buffer.from(TINY_PNG_B64, "base64");
  const imagePath = join(cacheDir, "parsed", "scope.png");
  writeFileSync(imagePath, png);
  db.prepare("UPDATE emails SET api_mid = ?, html_body = ? WHERE id = 7")
    .run(SAME_MAIL_MID, `<img src="${SAME_MAIL_IMAGE_URL.replaceAll("&", "&amp;")}">`);
  db.prepare("UPDATE attachments SET remote_id = ?, filename = ?, parsed_path = ? WHERE id = 42")
    .run("3", "scope.png", imagePath);
  return { png, imagePath };
}

test("body image route reuses the exact same-mail part offline", async (t) => {
  const { png, imagePath } = seedSameMailImage();
  // Ordinary user filenames are not reliable cache provenance.
  db.prepare("UPDATE attachments SET filename = ? WHERE id = 42")
    .run("inline-0123456789abcdef0123456789abcdef.png");
  // A local attachment ID may have the same spelling as a different remote part.
  db.prepare("INSERT INTO attachments (id, email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?, ?)")
    .run(3, 7, "other-part", "logo.png", "image/png", join(cacheDir, "parsed", "logo.png"));
  persistedSessionAvailable = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });
  const app = Fastify();
  t.after(() => app.close());
  const { mailRoutes } = await import("../src/webui/routes/mail.js");
  await app.register(mailRoutes, { db });
  const changes = db.prepare("SELECT total_changes() AS count");
  const before = changes.get().count;

  const detail = await app.inject("/api/emails/7");
  assert.equal(detail.statusCode, 200, detail.body);
  const imageUrl = detail.json().email.html_body.match(/src="([^"]+)"/)?.[1].replaceAll("&amp;", "&");
  assert.match(imageUrl, /^\/api\/proxy\/image\?emailId=7&/);
  const response = await app.inject(imageUrl);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/png");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(response.rawPayload, png);
  assert.deepEqual(db.prepare("SELECT parsed_path FROM attachments WHERE id = 42").get().parsed_path, imagePath);
  assert.equal(changes.get().count, before);
  assert.equal(loadPersistedSession.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("image backfill skips an already downloaded same-mail part", async (t) => {
  seedSameMailImage();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    streamingResponse([Buffer.from(TINY_PNG_B64, "base64")], { contentType: "image/png" }));
  const changes = db.prepare("SELECT total_changes() AS count");
  const before = changes.get().count;

  assert.equal(await downloadImagesForEmail(db, 7, new MockApiSession()), 0);
  assert.equal(changes.get().count, before);
  assert.equal(downloadAttachment.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("image backfill publishes new preview metadata across SQLite connections once", async () => {
  db.pragma("journal_mode = WAL");
  db.prepare("INSERT INTO emails (id, message_id, subject, api_mid) VALUES (?, ?, ?, ?)")
    .run(8, "<other-image@example.com>", "Another image", "coremail-mid-8");
  db.prepare("INSERT INTO attachments (id, email_id, remote_id, filename, mime_type) VALUES (?, ?, ?, ?, ?)")
    .run(43, 8, "coremail-part-43", "logo.png", "image/png");
  const reader = createDatabase(dbPath, { readonly: true });
  try {
    const version = getWebuiDataVersion(reader);
    const generation = reader.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'");
    const before = generation.get().generation;
    const png = Buffer.from(TINY_PNG_B64, "base64");
    const session = new MockApiSession();
    session.downloadAttachment = mock.fn(async () => ({ buffer: png, contentType: "image/png" }));
    const attachment = () => getAttachmentMeta(reader, 42);
    assert.equal(attachment().availability, "not_extracted");

    assert.equal(await downloadImagesForEmail(db, 7, session), 1);
    const { parsed_path: storedPath } = reader.prepare("SELECT parsed_path FROM attachments WHERE id = 42").get();
    assert.equal(storedPath, "inline/7_42_logo.png");
    assert.deepEqual((await getAttachmentImage(reader, 7, "42")).buffer, png);
    assert.equal(attachment().availability, "preview");
    assert.equal(attachment().size, png.byteLength);
    assert.equal(attachment().content_url, "/api/attachments/42/content");
    assert.equal(getAttachmentMeta(reader, 43).availability, "not_extracted");
    assert.equal(getWebuiDataVersion(reader), version + 1);
    assert.equal(generation.get().generation, before);

    await downloadAttachmentImage(db, 7, "42", session);
    assert.equal(getWebuiDataVersion(reader), version + 1);
    assert.equal(generation.get().generation, before);
    assert.deepEqual(session.downloadAttachment.mock.calls.map(({ arguments: args }) => args), [
      ["coremail-mid-7", "coremail-part-42"],
      ["coremail-mid-7", "coremail-part-42"],
    ]);
  } finally {
    reader.close();
  }
});

test("attachment backfill rolls back preview metadata if its version write fails", async () => {
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TEMP TRIGGER reject_data_version BEFORE INSERT ON webui_meta
    WHEN NEW.key = 'data_version'
    BEGIN SELECT RAISE(ABORT, 'fixture data version write failed'); END;
  `);
  const reader = createDatabase(dbPath, { readonly: true });
  try {
    const version = getWebuiDataVersion(reader);
    const png = Buffer.from(TINY_PNG_B64, "base64");
    const session = new MockApiSession();
    session.downloadAttachment = mock.fn(async () => ({ buffer: png, contentType: "image/png" }));
    await assert.rejects(() => downloadAttachmentImage(db, 7, "42", session), /fixture data version write failed/);
    assert.equal(getAttachmentMeta(reader, 42).availability, "not_extracted");
    assert.equal(getWebuiDataVersion(reader), version);
  } finally {
    reader.close();
  }
});

test("backfill uses the exact attachment row when a missing part matches a local ID", async (t) => {
  const { png, imagePath } = seedSameMailImage();
  db.prepare("UPDATE attachments SET filename = ? WHERE id = 42")
    .run("inline-0123456789abcdef0123456789abcdef.png");
  rmSync(imagePath);
  db.prepare("INSERT INTO attachments (id, email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?, ?)")
    .run(3, 7, "other-part", "logo.png", "image/png", join(cacheDir, "parsed", "logo.png"));
  const session = new MockApiSession();
  session.downloadAttachment = mock.fn(async () => ({ buffer: png, contentType: "image/png" }));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });

  assert.equal(await downloadImagesForEmail(db, 7, session), 1);
  assert.deepEqual(session.downloadAttachment.mock.calls.map(({ arguments: args }) => args), [[SAME_MAIL_MID, "3"]]);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual((await proxyCoremailImage(SAME_MAIL_IMAGE_URL, db, { emailId: 7 })).buffer, png);
});

test("body image cannot reuse another mid's PNG or a foreign legacy part", async (t) => {
  seedSameMailImage();
  const foreignUrl = SAME_MAIL_IMAGE_URL.replace(SAME_MAIL_MID, "foreign-mid");
  db.prepare("UPDATE emails SET html_body = html_body || ? WHERE id = 7").run(`<img src="${foreignUrl}">`);
  persistedSessionAvailable = false;
  const assertUnavailable = (url) => assert.rejects(
    () => proxyCoremailImage(url, db, { emailId: 7 }),
    { code: "IMAGE_NOT_AVAILABLE" },
  );
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });

  await assertUnavailable(foreignUrl);
  const legacy = legacyImageFile("foreign-mid", "3");
  mkdirSync(join(cacheDir, "inline"), { recursive: true });
  writeFileSync(legacy.path, Buffer.from(TINY_PNG_B64, "base64"));
  db.prepare("UPDATE attachments SET filename = ?, parsed_path = ? WHERE id = 42")
    .run(legacy.filename, legacy.path);
  await assertUnavailable(SAME_MAIL_IMAGE_URL);
  assert.equal((await proxyCoremailImage(foreignUrl, db, { emailId: 7 })).contentType, "image/png");
  assert.equal(fetch.mock.callCount(), 0);
});

test("backfill resolves a missing foreign legacy image from its own mid", async (t) => {
  const ownPng = seedSameMailImage().png;
  const foreignPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9]);
  const foreignMid = "foreign-legacy-missing-mid";
  const foreignUrl = SAME_MAIL_IMAGE_URL.replace(SAME_MAIL_MID, foreignMid);
  const legacy = legacyImageFile(foreignMid, "3");
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(`<img src="${foreignUrl}">`);
  db.prepare("UPDATE attachments SET filename = ?, parsed_path = ? WHERE id = 42")
    .run(legacy.filename, legacy.path);
  const session = new MockApiSession();
  session.downloadAttachment = mock.fn(async () => ({ buffer: ownPng, contentType: "image/png" }));
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).searchParams.get("mid"), foreignMid);
    return streamingResponse([foreignPng], { contentType: "image/png" });
  });

  assert.equal(await downloadImagesForEmail(db, 7, session), 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(session.downloadAttachment.mock.callCount(), 0);
  assert.deepEqual((await proxyCoremailImage(foreignUrl, db, { emailId: 7 })).buffer, foreignPng);
});

test("body image ignores a legacy-named row rewritten by the ordinary downloader", async (t) => {
  const { png } = seedSameMailImage();
  const foreignMid = "foreign-legacy-replaced-mid";
  const foreignUrl = SAME_MAIL_IMAGE_URL.replace(SAME_MAIL_MID, foreignMid);
  const { filename } = legacyImageFile(foreignMid, "3");
  const wrongPath = join(cacheDir, "inline", `7_42_${filename}`);
  mkdirSync(join(cacheDir, "inline"), { recursive: true });
  writeFileSync(wrongPath, png);
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(`<img src="${foreignUrl}">`);
  db.prepare("UPDATE attachments SET filename = ?, parsed_path = ? WHERE id = 42").run(filename, wrongPath);
  persistedSessionAvailable = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });

  await assert.rejects(() => proxyCoremailImage(foreignUrl, db, { emailId: 7 }), { code: "IMAGE_NOT_AVAILABLE" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("body image retains legacy cache identity after ordinary metadata refresh", async () => {
  const { png } = seedSameMailImage();
  const foreignMid = "foreign-legacy-renamed-mid";
  const foreignUrl = SAME_MAIL_IMAGE_URL.replace(SAME_MAIL_MID, foreignMid);
  const legacy = legacyImageFile(foreignMid, "3");
  mkdirSync(join(cacheDir, "inline"), { recursive: true });
  writeFileSync(legacy.path, png);
  db.prepare("UPDATE emails SET html_body = html_body || ? WHERE id = 7").run(`<img src="${foreignUrl}">`);
  // The refresh can update the filename without updating parsed_path.
  db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = 42").run(legacy.path);
  persistedSessionAvailable = false;

  await assert.rejects(() => proxyCoremailImage(SAME_MAIL_IMAGE_URL, db, { emailId: 7 }), { code: "IMAGE_NOT_AVAILABLE" });
  assert.deepEqual((await proxyCoremailImage(foreignUrl, db, { emailId: 7 })).buffer, png);
});

test("body image rejects ambiguous and unavailable same-mail parts", async (t) => {
  const { imagePath } = seedSameMailImage();
  persistedSessionAvailable = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });
  const assertUnavailable = () => assert.rejects(
    () => proxyCoremailImage(SAME_MAIL_IMAGE_URL, db, { emailId: 7 }),
    { code: "IMAGE_NOT_AVAILABLE" },
  );
  db.prepare("INSERT INTO attachments (id, email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?, ?)")
    .run(3, 7, "3", "duplicate.png", "image/png", imagePath);
  await assertUnavailable();

  db.prepare("DELETE FROM attachments WHERE id = 3").run();
  rmSync(imagePath);
  await assertUnavailable();

  writeFileSync(imagePath, "<html>untrusted attachment bytes</html>");
  await assertUnavailable();
  assert.equal(fetch.mock.callCount(), 0);
});

test("body image validates endpoint and unique selectors before a local hit", async (t) => {
  seedSameMailImage();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected remote fetch"); });
  const invalidUrls = [
    SAME_MAIL_IMAGE_URL.replace("/coremail/s?", "/coremail/other?"),
    SAME_MAIL_IMAGE_URL.replace("mbox:getMessageData", "mbox:other"),
    `${SAME_MAIL_IMAGE_URL}&part=4`,
    `${SAME_MAIL_IMAGE_URL}&mid=other-mid`,
  ];
  for (const url of invalidUrls) {
    db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(`<img src="${url}">`);
    await assert.rejects(() => proxyCoremailImage(url, db, { emailId: 7 }), { code: "IMAGE_NOT_AVAILABLE" });
  }
  assert.equal(loadPersistedSession.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("body image with a foreign mid and colliding part preserves the ordinary attachment", async () => {
  const url = "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=foreign-mid&part=3";
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(`<img _src="${url.replaceAll('&', '&amp;')}">`);
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type) VALUES (7, '3', 'report.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')").run();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn(async () => streamingResponse([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9])], { contentType: "image/png" }));
  try {
    const image = await proxyCoremailImage(url, db, { emailId: 7 });
    assert.equal(image.contentType, "image/png");
    assert.equal(db.prepare("SELECT filename FROM attachments WHERE email_id=7 AND remote_id='3'").get().filename, "report.xlsx");
    assert.equal((await proxyCoremailImage(url, db, { emailId: 7 })).contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    await assert.rejects(() => proxyCoremailImage(url.replace('foreign-mid', 'other-mid'), db, { emailId: 7 }));
  } finally { globalThis.fetch = originalFetch; }
});

test("body image reuses a matching legacy cache while offline", async () => {
  const url = "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=foreign-mid&part=legacy-part";
  const legacy = legacyImageFile("foreign-mid", "legacy-part");
  mkdirSync(join(cacheDir, "inline"), { recursive: true });
  writeFileSync(legacy.path, Buffer.from(TINY_PNG_B64, "base64"));
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(`<img src="${url}">`);
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(7, "legacy-part", legacy.filename, "image/png", legacy.path);
  persistedSessionAvailable = false;
  assert.equal((await proxyCoremailImage(url, db, { emailId: 7 })).contentType, "image/png");
  assert.equal(loadPersistedSession.mock.callCount(), 0);
});

test("coalesces concurrent misses for the same URL into one fetch", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png], { contentType: "application/octet-stream" }));
  const missUrl = "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=concurrent-1";
  try {
    const [a, b] = await Promise.all([proxyCoremailImage(missUrl, db), proxyCoremailImage(missUrl, db)]);
    assert.equal(a.contentType, "image/png");
    assert.equal(b.contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 1, "concurrent misses must share one in-flight fetch");
    assert.equal(initSession.mock.callCount(), 0);
    const rows = db.prepare("SELECT COUNT(*) n FROM attachments WHERE email_id = 7 AND remote_id = ?").get(inlineId("coremail-mid-7", "concurrent-1"));
    assert.equal(rows.n, 1, "no duplicate attachment rows under concurrency");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not fetch when the email is unknown to the local DB", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  persistedSessionAvailable = false;
  try {
    await assert.rejects(
      () => proxyCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=missing&part=missing", db),
      (error) => error?.code === "IMAGE_NOT_AVAILABLE",
    );
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(initSession.mock.callCount(), 0);
    assert.equal(downloadAttachment.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetches a cache miss once with the persisted session, then serves from the fast path", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png], { contentType: "application/octet-stream" }));
  const missUrl = "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=proxy-miss-1";
  try {
    const first = await proxyCoremailImage(missUrl, db);
    assert.equal(first.contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    assert.equal(initSession.mock.callCount(), 0, "a GET miss must never call init()/open a browser");
    assert.ok(loadPersistedSession.mock.callCount() >= 1);
    const row = db.prepare("SELECT remote_id, parsed_path, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("coremail-mid-7", "proxy-miss-1"));
    assert.ok(row && row.parsed_path, "missed image must be persisted to disk + DB");
    assert.equal(row.size, png.length);

    // Second request hits the persisted fast path: no second fetch.
    const second = await proxyCoremailImage(missUrl, db);
    assert.equal(second.contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    assert.equal(initSession.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fails fast with IMAGE_NOT_AVAILABLE when no persisted session is available", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  persistedSessionAvailable = false;
  try {
    await assert.rejects(
      () => proxyCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=proxy-miss-2", db),
      (error) => error?.code === "IMAGE_NOT_AVAILABLE",
    );
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(initSession.mock.callCount(), 0, "no persisted session must never trigger a browser refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fails fast with IMAGE_NOT_AVAILABLE when the persisted-session fetch fails", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn(async () => streamingResponse([], { status: 500, contentType: "image/png" }));
  try {
    await assert.rejects(
      () => proxyCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=proxy-miss-3", db),
      (error) => error?.code === "IMAGE_NOT_AVAILABLE",
    );
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    assert.equal(initSession.mock.callCount(), 0, "a stale session must fail fast, never refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("downloadCoremailImage without an explicit session uses the persisted session and never calls init()", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 8]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png]));
  try {
    const result = await downloadCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=no-session-1",
      db,
    );
    assert.equal(result.contentType, "image/png");
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    assert.equal(initSession.mock.callCount(), 0, "the no-session fallback must load from disk, not open a browser");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("downloadCoremailImage without a session fails fast when nothing is persisted", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  persistedSessionAvailable = false;
  try {
    await assert.rejects(
      () => downloadCoremailImage(
        "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=no-session-2",
        db,
      ),
      (error) => error?.code === "IMAGE_NOT_AVAILABLE",
    );
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(initSession.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects path-like attachment selectors before any DB or network fallback", async () => {
  await assert.rejects(
    () => getAttachmentImage(db, 7, "coremail-part-42%2Fsecret.png"),
    (error) => error?.code === "INVALID_ATTACHMENT_SELECTOR",
  );
  assert.equal(initSession.mock.callCount(), 0);
  assert.equal(downloadAttachment.mock.callCount(), 0);
});

test("rejects an exact attachment row whose path leaves approved roots", async () => {
  const outsidePath = join(dir, "outside.png");
  writeFileSync(outsidePath, Buffer.from([137, 80, 78, 71]));
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(7, "outside-part", "outside.png", "image/png", outsidePath);
  await assert.rejects(
    () => getAttachmentImage(db, 7, "outside-part"),
    (error) => error?.code === "OUTSIDE_ROOT",
  );
  assert.equal(initSession.mock.callCount(), 0);
  assert.equal(downloadAttachment.mock.callCount(), 0);
});

test("does not treat a filename containing the part number as the inline image", async () => {
  const wrongPath = join(dir, "report-3.xlsx");
  writeFileSync(wrongPath, Buffer.from("not-an-image"));
  db.prepare("INSERT INTO attachments (email_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?)")
    .run(7, "report-3.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", wrongPath);

  await assert.rejects(
    () => getAttachmentImage(db, 7, "3"),
    (error) => error?.code === "IMAGE_NOT_AVAILABLE" || error?.code === "ATTACHMENT_NOT_FOUND",
  );
  assert.equal(downloadAttachment.mock.callCount(), 0);
});

test("preserves the MIME type of a cached JPEG without a filename extension", async () => {
  const cachedPath = join(cacheDir, "inline_7_99");
  writeFileSync(cachedPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, parsed_path) VALUES (?, ?, ?, ?, ?)")
    .run(7, "coremail-part-99", "inline-image", "image/jpeg", cachedPath);

  const result = await getAttachmentImage(db, 7, "coremail-part-99");

  assert.equal(result.contentType, "image/jpeg");
  assert.deepEqual([...result.buffer.slice(0, 4)], [0xff, 0xd8, 0xff, 0xe0]);
});

test("rewrites CID images to the Coremail attachment ID", () => {
  const html = rewriteHtmlImages('<img src="cid:logo.png">', 7, [{ id: 42, remote_id: "coremail-part-42", filename: "logo.png" }]);

  assert.match(html, /attachments\/coremail-part-42\/image/);
  assert.doesNotMatch(html, /attachments\/42\/image/);
});

function streamingResponse(chunks, { status = 200, contentType = "image/png" } = {}) {
  let cancelled = false;
  const encoded = chunks.map((chunk) => Buffer.from(chunk));
  let index = 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Map([["content-type", contentType]]),
    body: {
      getReader() {
        return {
          async read() {
            if (cancelled || index >= encoded.length) return { done: true, value: undefined };
            return { done: false, value: encoded[index++] };
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
    },
    get cancelled() {
      return cancelled;
    },
  };
}

test("explicit Coremail URL backfill downloads URL-only inline images and persists an approved cache row", async () => {
  const originalFetch = globalThis.fetch;
  const response = streamingResponse([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])]);
  const fetchMock = mock.fn(async () => response);
  globalThis.fetch = fetchMock;
  try {
    db.prepare("DELETE FROM attachments WHERE id = 42").run();
    const result = await downloadCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=inline-url-7",
      db,
      new MockApiSession(),
    );

    assert.equal(result.contentType, "image/png");
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(fetchMock.mock.calls[0].arguments[1].redirect, "manual");
    assert.ok(result.path.startsWith(cacheDir));
    assert.equal(result.buffer[0], 137);
    const row = db.prepare("SELECT remote_id, parsed_path, mime_type, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("coremail-mid-7", "inline-url-7"));
    assert.equal(row.mime_type, "image/png");
    assert.equal(row.size, 8);
    assert.equal(resolveStoredAttachmentPath(row.parsed_path, { root: cacheDir }), result.path);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("accepts Coremail application/octet-stream when the body is a PNG", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png], { contentType: "application/octet-stream" }));
  try {
    db.prepare("DELETE FROM attachments WHERE id = 42").run();
    const result = await downloadCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=octet-png",
      db,
      new MockApiSession(),
    );

    assert.equal(result.contentType, "image/png");
    assert.match(result.path, /\.png$/);
    const row = db.prepare("SELECT filename, mime_type, parsed_path, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("coremail-mid-7", "octet-png"));
    assert.match(row.filename, /\.png$/);
    assert.equal(row.mime_type, "image/png");
    assert.equal(resolveStoredAttachmentPath(row.parsed_path, { root: cacheDir }), result.path);
    assert.equal(row.size, png.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses the body signature when Coremail declares the wrong image MIME type", async () => {
  const originalFetch = globalThis.fetch;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  globalThis.fetch = mock.fn(async () => streamingResponse([jpeg], { contentType: "image/png" }));
  try {
    const result = await downloadCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=mislabeled-jpeg",
      db,
      new MockApiSession(),
    );

    assert.equal(result.contentType, "image/jpeg");
    assert.match(result.path, /\.jpg$/);
    const row = db.prepare("SELECT filename, mime_type, parsed_path, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("coremail-mid-7", "mislabeled-jpeg"));
    assert.match(row.filename, /\.jpg$/);
    assert.equal(row.mime_type, "image/jpeg");
    assert.equal(resolveStoredAttachmentPath(row.parsed_path, { root: cacheDir }), result.path);
    assert.equal(row.size, jpeg.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses the explicit local email id for legacy HTML without api_mid", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 4]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png], { contentType: "application/octet-stream" }));
  db.prepare("UPDATE emails SET api_mid = NULL WHERE id = 7").run();
  try {
    const result = await downloadCoremailImage(
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=legacy-mid-7&part=legacy-body-image",
      db,
      new MockApiSession(),
      { emailId: 7 },
    );

    assert.equal(result.contentType, "image/png");
    const row = db.prepare("SELECT mime_type, parsed_path, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("legacy-mid-7", "legacy-body-image"));
    assert.equal(row.mime_type, "image/png");
    assert.equal(resolveStoredAttachmentPath(row.parsed_path, { root: cacheDir }), result.path);
    assert.equal(row.size, png.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("downloadImagesForEmail caches Coremail images referenced by the email body", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png], { contentType: "application/octet-stream" }));
  db.prepare("UPDATE attachments SET parsed_path = ? WHERE id = 42").run(join(cacheDir, "parsed", "logo.png"));
  db.prepare("UPDATE emails SET html_body = ? WHERE id = 7").run(
    '<p>body</p><img src="https://mail.example.invalid/coremail/s?func=mbox:getMessageData&amp;mid=coremail-mid-7&amp;part=body-image">',
  );
  try {
    assert.equal(await downloadImagesForEmail(db, 7, new MockApiSession()), 1);
    assert.equal(await downloadImagesForEmail(db, 7, new MockApiSession()), 0);
    assert.equal(globalThis.fetch.mock.callCount(), 1);
    const row = db.prepare("SELECT filename, mime_type, parsed_path, size FROM attachments WHERE email_id = 7 AND remote_id = ?")
      .get(inlineId("coremail-mid-7", "body-image"));
    assert.match(row.filename, /\.png$/);
    assert.equal(row.mime_type, "image/png");
    assert.ok(row.parsed_path);
    assert.equal(row.size, png.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail URL backfill rejects redirects and non-image responses", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = mock.fn(async () => streamingResponse([], { status: 302, contentType: "image/png" }));
    await assert.rejects(
      () => downloadCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=redirect", db, new MockApiSession()),
      (error) => error?.code === "IMAGE_REDIRECT_FORBIDDEN",
    );

    globalThis.fetch = mock.fn(async () => streamingResponse([], { status: 200, contentType: "text/html" }));
    await assert.rejects(
      () => downloadCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=html", db, new MockApiSession()),
      (error) => error?.code === "IMAGE_NOT_IMAGE",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail URL backfill cancels a chunked response above the 10 MiB cap", async () => {
  const originalFetch = globalThis.fetch;
  const response = streamingResponse([Buffer.alloc(10 * 1024 * 1024), Buffer.from([1])]);
  globalThis.fetch = mock.fn(async (_url, options) => {
    assert.ok(options.signal);
    return response;
  });
  try {
    await assert.rejects(
      () => downloadCoremailImage("https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=large", db, new MockApiSession()),
      (error) => error?.code === "IMAGE_TOO_LARGE",
    );
    assert.equal(response.cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail downloader rejects non-image actions and unknown mids before session or network side effects", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  initSession.mock.resetCalls();
  try {
    const invalidUrls = [
      "https://mail.example.invalid/coremail/admin?func=mbox:getMessageData&mid=coremail-mid-7&part=admin",
      "https://mail.example.invalid/coremail/s?func=mbox:delete&mid=coremail-mid-7&part=delete",
      "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=unknown-mid&part=unknown",
    ];
    for (const url of invalidUrls) {
      await assert.rejects(
        () => downloadCoremailImage(url, db),
        (error) => error?.code === "INVALID_IMAGE_ENDPOINT" || error?.code === "IMAGE_NOT_AVAILABLE",
      );
    }
    assert.equal(initSession.mock.callCount(), 0);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail downloader rejects a partial image that stalls after the timeout — no truncated cache", async () => {
  const originalFetch = globalThis.fetch;
  // PNG signature + a truncated payload: sniffs as a valid image, so without
  // the timedOut guard this would be persisted as a permanently broken cache.
  const partial = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0xff, 0x00]);
  let abortSeen = false;
  let cancelCalls = 0;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(partial);
    },
    pull() { /* never enqueue again, never close — stalled connection */ },
    cancel() { cancelCalls++; },
  });
  globalThis.fetch = mock.fn(async (_url, options) => {
    options.signal.addEventListener("abort", () => { abortSeen = true; });
    return {
      status: 200,
      ok: true,
      headers: new Map([["content-type", "application/octet-stream"]]),
      body,
    };
  });
  try {
    let guardTimer;
    const guard = new Promise((_, reject) => {
      guardTimer = setTimeout(() => reject(new Error("test timeout guard")), 500);
    });
    await assert.rejects(
      Promise.race([
        downloadCoremailImage(
          "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=partial-stall",
          db,
          new MockApiSession(),
          { timeoutMs: 20 },
        ),
        guard,
      ]),
      (error) => error?.code === "IMAGE_FETCH_TIMEOUT",
    );
    clearTimeout(guardTimer);
    assert.equal(abortSeen, true);
    assert.ok(cancelCalls >= 1);
    // The truncated body must never be persisted as a cached image.
    const row = db.prepare("SELECT id FROM attachments WHERE email_id = 7 AND remote_id = ?").get("partial-stall");
    assert.equal(row, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail downloader times out and cancels a never-ending stream", async () => {
  const originalFetch = globalThis.fetch;
  let abortSeen = false;
  let cancelCalls = 0;
  const reader = {
    read: mock.fn(() => new Promise(() => {})),
    cancel: mock.fn(async () => {
      cancelCalls++;
    }),
  };
  globalThis.fetch = mock.fn(async (_url, options) => {
    options.signal.addEventListener("abort", () => {
      abortSeen = true;
    });
    return {
      status: 200,
      ok: true,
      headers: new Map([["content-type", "image/png"]]),
      body: { getReader: () => reader },
    };
  });
  try {
    let guardTimer;
    const guard = new Promise((_, reject) => {
      guardTimer = setTimeout(() => reject(new Error("test timeout guard")), 200);
    });
    await assert.rejects(
      Promise.race([
        downloadCoremailImage(
          "https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=timeout",
          db,
          new MockApiSession(),
          { timeoutMs: 20 },
        ),
        guard,
      ]),
      (error) => error?.code === "IMAGE_FETCH_TIMEOUT",
    );
    clearTimeout(guardTimer);
    assert.equal(abortSeen, true);
    assert.equal(cancelCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail cache keys hash the raw mid and part without filename collisions", async () => {
  const originalFetch = globalThis.fetch;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  globalThis.fetch = mock.fn(async () => streamingResponse([png]));
  const partA = "inline image";
  const partB = "inline?image";
  try {
    const resultA = await downloadCoremailImage(
      `https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=${encodeURIComponent(partA)}`,
      db,
      new MockApiSession(),
    );
    const resultB = await downloadCoremailImage(
      `https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=${encodeURIComponent(partB)}`,
      db,
      new MockApiSession(),
    );
    assert.notEqual(resultA.path, resultB.path);
    const rows = db.prepare("SELECT remote_id, parsed_path FROM attachments WHERE email_id = 7 AND remote_id IN (?, ?) ORDER BY remote_id")
      .all(inlineId("coremail-mid-7", partA), inlineId("coremail-mid-7", partB));
    assert.deepEqual(rows.map((row) => row.remote_id), [inlineId("coremail-mid-7", partA), inlineId("coremail-mid-7", partB)].sort());
    assert.notEqual(rows[0].parsed_path, rows[1].parsed_path);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit Coremail downloader rejects an overlong part before session or network access", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fn();
  initSession.mock.resetCalls();
  const part = "x".repeat(513);
  try {
    await assert.rejects(
      () => downloadCoremailImage(
        `https://mail.example.invalid/coremail/s?func=mbox:getMessageData&mid=coremail-mid-7&part=${part}`,
        db,
        new MockApiSession(),
      ),
      (error) => error?.code === "IMAGE_NOT_AVAILABLE" || error?.code === "INVALID_ATTACHMENT_SELECTOR",
    );
    assert.equal(initSession.mock.callCount(), 0);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
