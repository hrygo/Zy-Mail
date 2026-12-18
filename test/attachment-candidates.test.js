import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  normalizeAttachmentCandidateLimit,
  normalizeAttachmentCandidateQuery,
  searchInboundAttachmentCandidates,
} from "../src/services/attachment-candidates.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { insertObjectResource } from "./helpers/v2-resource-fixtures.js";

let sandbox;
let db;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "zymail-attachment-candidates-"));
  db = createDatabase(join(sandbox, "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (?, ?, ?, ?, ?, ?)")
    .run(1, "<one@example.invalid>", "Older inbound", "alice@example.invalid", "2026-09-01T09:00:00+08:00", "inbound");
  db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (?, ?, ?, ?, ?, ?)")
    .run(2, "<two@example.invalid>", "Newer inbound", "bob@example.invalid", "2026-09-03T09:00:00+08:00", "inbound");
  db.prepare("INSERT INTO emails (id, message_id, subject, from_addr, date, direction) VALUES (?, ?, ?, ?, ?, ?)")
    .run(3, "<three@example.invalid>", "Outbound mail", "me@example.invalid", "2026-09-04T09:00:00+08:00", "outbound");
  // Epoch 2 renamed the length column and requires an object resource to carry
  // a key, so the row is built by the same fixture the resource consumers use.
  insertObjectResource(db, {
    resource_id: "res_abcdefghijklmnopqrstuvwxyz",
    object_hash: `sha256:${"a".repeat(64)}`,
    media_type: "text/plain",
    size_bytes: 10,
    created_at: "2026-09-01T00:00:00.000Z",
  });
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, resource_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(11, 1, "Report Final.PDF", "application/pdf", 100, null);
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, resource_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(12, 1, "notes.txt", "text/plain", 10, "res_abcdefghijklmnopqrstuvwxyz");
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, resource_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(13, 2, "Invoice.pdf", "application/pdf", 200, null);
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, resource_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(14, 3, "Sent-only.pdf", "application/pdf", 50, null);
});

afterEach(() => {
  db.close();
  rmSync(sandbox, { recursive: true, force: true });
});

test("lists only inbound attachments newest first with registered flags", () => {
  const candidates = searchInboundAttachmentCandidates(db);
  assert.deepEqual(candidates.map((candidate) => candidate.attachment_id), [13, 12, 11]);
  assert.deepEqual(candidates[0], {
    attachment_id: 13,
    filename: "Invoice.pdf",
    media_type: "application/pdf",
    size: 200,
    resource_id: null,
    email_id: 2,
    email_subject: "Newer inbound",
    from_addr: "bob@example.invalid",
    email_date: "2026-09-03T09:00:00+08:00",
    registered: false,
  });
  const registered = candidates.find((candidate) => candidate.attachment_id === 12);
  assert.equal(registered.registered, true);
  assert.equal(registered.resource_id, "res_abcdefghijklmnopqrstuvwxyz");
  assert.equal(Object.hasOwn(candidates[0], "resource_id"), true);
  assert.equal(candidates.every((candidate) => Object.hasOwn(candidate, "resource_id")), true);
  assert.equal(candidates.find((candidate) => candidate.attachment_id === 11).resource_id, null);
  assert.equal(candidates.some((candidate) => candidate.attachment_id === 14), false);
});

test("filters by filename substring case-insensitively and returns empty for no match", () => {
  assert.deepEqual(
    searchInboundAttachmentCandidates(db, { query: "report" }).map((candidate) => candidate.attachment_id),
    [11],
  );
  assert.deepEqual(
    searchInboundAttachmentCandidates(db, { query: "REPORT" }).map((candidate) => candidate.attachment_id),
    [11],
  );
  assert.deepEqual(
    searchInboundAttachmentCandidates(db, { query: "invoice" }).map((candidate) => candidate.attachment_id),
    [13],
  );
  assert.deepEqual(searchInboundAttachmentCandidates(db, { query: "missing" }), []);
});

test("escapes LIKE wildcards so they match literally", () => {
  db.prepare("INSERT INTO attachments (id, email_id, filename, mime_type, size, resource_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(15, 1, "100%_done.pdf", "application/pdf", 1, null);
  assert.deepEqual(
    searchInboundAttachmentCandidates(db, { query: "100%_done" }).map((candidate) => candidate.attachment_id),
    [15],
  );
  assert.deepEqual(
    searchInboundAttachmentCandidates(db, { query: "%" }).map((candidate) => candidate.attachment_id),
    [15],
  );
});

test("clamps the limit into 1..100 and defaults to 20", () => {
  assert.equal(normalizeAttachmentCandidateLimit(undefined), 20);
  assert.equal(normalizeAttachmentCandidateLimit(""), 20);
  assert.equal(normalizeAttachmentCandidateLimit(0), 1);
  assert.equal(normalizeAttachmentCandidateLimit("-9"), 1);
  assert.equal(normalizeAttachmentCandidateLimit(500), 100);
  assert.equal(normalizeAttachmentCandidateLimit("7"), 7);
  assert.equal(normalizeAttachmentCandidateLimit("abc"), null);
  assert.equal(normalizeAttachmentCandidateLimit(2.5), null);

  assert.equal(searchInboundAttachmentCandidates(db, { limit: 0 }).length, 1);
  assert.equal(searchInboundAttachmentCandidates(db, { limit: 2 }).length, 2);
  assert.equal(searchInboundAttachmentCandidates(db, { limit: 500 }).length, 3);
});

test("normalizes and rejects invalid candidate queries", () => {
  assert.equal(normalizeAttachmentCandidateQuery(undefined), "");
  assert.equal(normalizeAttachmentCandidateQuery("  report  "), "report");
  assert.equal(normalizeAttachmentCandidateQuery(42), null);
  assert.equal(normalizeAttachmentCandidateQuery("x".repeat(201)), null);
  assert.equal(normalizeAttachmentCandidateQuery("bad\u0007name"), null);
});

test("serves inbound candidates from the loopback GET route without a local session", async () => {
  const app = await buildWebuiServer({ db });
  try {
    const response = await app.inject({ method: "GET", url: "/api/attachments/candidates" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.schema_version, 1);
    assert.equal(body.query, "");
    assert.equal(body.total, 3);
    assert.match(body.request_id, /^req_/);
    assert.deepEqual(body.candidates.map((candidate) => candidate.attachment_id), [13, 12, 11]);
    assert.equal(JSON.stringify(body).includes("Sent-only.pdf"), false);
  } finally {
    await app.close();
  }
});

test("applies query and clamped limit to the candidates route", async () => {
  const app = await buildWebuiServer({ db });
  try {
    const filtered = await app.inject({ method: "GET", url: "/api/attachments/candidates?query=report" });
    assert.equal(filtered.statusCode, 200);
    assert.equal(filtered.json().query, "report");
    assert.deepEqual(filtered.json().candidates.map((candidate) => candidate.attachment_id), [11]);

    const clampedLow = await app.inject({ method: "GET", url: "/api/attachments/candidates?limit=0" });
    assert.equal(clampedLow.json().candidates.length, 1);

    const clampedHigh = await app.inject({ method: "GET", url: "/api/attachments/candidates?limit=500" });
    assert.equal(clampedHigh.json().candidates.length, 3);

    const empty = await app.inject({ method: "GET", url: "/api/attachments/candidates?query=zzz" });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json().candidates, []);
    assert.equal(empty.json().total, 0);
  } finally {
    await app.close();
  }
});

test("rejects malformed candidate queries with stable error codes", async () => {
  const app = await buildWebuiServer({ db });
  try {
    const badLimit = await app.inject({ method: "GET", url: "/api/attachments/candidates?limit=abc" });
    assert.equal(badLimit.statusCode, 400);
    assert.equal(badLimit.json().code, "ATTACHMENT_CANDIDATE_LIMIT_INVALID");

    const unknownField = await app.inject({ method: "GET", url: "/api/attachments/candidates?foo=1" });
    assert.equal(unknownField.statusCode, 400);
    assert.equal(unknownField.json().code, "ATTACHMENT_CANDIDATE_QUERY_INVALID");

    const duplicate = await app.inject({ method: "GET", url: "/api/attachments/candidates?query=a&query=b" });
    assert.equal(duplicate.statusCode, 400);
    assert.equal(duplicate.json().code, "ATTACHMENT_CANDIDATE_QUERY_INVALID");

    const oversized = await app.inject({ method: "GET", url: `/api/attachments/candidates?query=${"x".repeat(201)}` });
    assert.equal(oversized.statusCode, 400);
    assert.equal(oversized.json().code, "ATTACHMENT_CANDIDATE_QUERY_INVALID");
  } finally {
    await app.close();
  }
});
