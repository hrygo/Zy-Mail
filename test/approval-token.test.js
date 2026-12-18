import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ApprovalError,
  canonicalRequest,
  consumeApprovalToken,
  contentDigest,
  createApprovalToken,
  previewSendRequest,
} from "../src/security/approval-token.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const NOW = new Date("2026-08-27T10:00:00.000Z");

function store() {
  return join(mkdtempSync(join(tmpdir(), "zymail-approval-test-")), "approval-tokens.json");
}

function request(overrides = {}) {
  return {
    to: ["recipient@example.test"],
    subject: "Quarterly review",
    html: "<p>Review the attached report.</p>",
    attachments: ["/private/report.pdf"],
    mode: "new",
    ...overrides,
  };
}

test("canonical requests are stable and the store never persists plaintext token or body", () => {
  const first = canonicalRequest(request({ cc: ["copy@example.test"] }));
  const second = canonicalRequest({
    mode: "new",
    attachments: ["/private/report.pdf"],
    html: "<p>Review the attached report.</p>",
    subject: "Quarterly review",
    cc: ["copy@example.test"],
    to: ["recipient@example.test"],
  });
  assert.equal(first, second);
  const file = store();
  const approval = createApprovalToken({ request: request({ html: "<p>private-body</p>" }), now: NOW, storePath: file });
  const stored = readFileSync(file, "utf8");
  assert.equal(approval.content_digest, contentDigest(request({ html: "<p>private-body</p>" })));
  assert.match(approval.approval_token, /^zat_v1_/);
  assert.doesNotMatch(stored, /zat_v1_[A-Za-z0-9_-]{32,}/);
  assert.doesNotMatch(stored, /private-body/);
});

test("consumption is digest-bound and one-time", () => {
  const file = store();
  const approval = createApprovalToken({ request: request(), now: NOW, storePath: file });
  assert.deepEqual(
    consumeApprovalToken({ token: approval.approval_token, request: request(), now: NOW, storePath: file }),
    { ok: true, digest: approval.content_digest },
  );
  assert.throws(
    () => consumeApprovalToken({ token: approval.approval_token, request: request(), now: NOW, storePath: file }),
    (error) => error instanceof ApprovalError && error.code === "APPROVAL_TOKEN_INVALID",
  );

  const changed = createApprovalToken({ request: request(), now: NOW, storePath: file });
  assert.throws(
    () => consumeApprovalToken({
      token: changed.approval_token,
      request: request({ subject: "Changed subject" }),
      now: NOW,
      storePath: file,
    }),
    (error) => error.code === "APPROVAL_CONTENT_MISMATCH",
  );
});

test("expiry and protected-recipient force gates fail closed", () => {
  const file = store();
  const expired = createApprovalToken({ request: request(), now: NOW, ttlMs: 1000, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ token: expired.approval_token, request: request(), now: new Date(NOW.getTime() + 1001), storePath: file }),
    (error) => error.code === "APPROVAL_TOKEN_EXPIRED",
  );

  const protectedRequest = request({ to: ["protected-recipient@example.invalid"] });
  const protectedApproval = createApprovalToken({ request: protectedRequest, forceRequired: true, now: NOW, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ token: protectedApproval.approval_token, request: protectedRequest, now: NOW, storePath: file }),
    (error) => error.code === "APPROVAL_FORCE_REQUIRED",
  );
  assert.deepEqual(
    consumeApprovalToken({ token: protectedApproval.approval_token, request: protectedRequest, force: true, now: NOW, storePath: file }),
    { ok: true, digest: protectedApproval.content_digest },
  );
});

test("send preview is local-only and returns a token without exposing secret text", () => {
  const result = previewSendRequest(request({ html: "<p>password=top-secret cookie=abc123</p>" }), { now: NOW, storePath: store() });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.code, "APPROVAL_REQUIRED");
  assert.equal(result.side_effects.remote_write, false);
  assert.equal(result.data.force_required, false);
  assert.match(result.data.approval_token, /^zat_v1_/);
  assert.equal(result.data.content_digest.length, 64);
  assert.doesNotMatch(JSON.stringify(result), /top-secret|abc123/);
});

test("approval handles consume the same approval exactly once and are never persisted in plaintext", () => {
  const file = store();
  const approval = createApprovalToken({ request: request(), now: NOW, storePath: file });
  assert.match(approval.approval_handle, /^zah_v1_/);
  assert.notEqual(approval.approval_handle, approval.approval_token);

  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes(approval.approval_handle), false);
  assert.equal(raw.includes(approval.approval_token), false);

  assert.deepEqual(
    consumeApprovalToken({ handle: approval.approval_handle, request: request(), now: NOW, storePath: file }),
    { ok: true, digest: approval.content_digest },
  );
  assert.throws(
    () => consumeApprovalToken({ handle: approval.approval_handle, request: request(), now: NOW, storePath: file }),
    (error) => error.code === "APPROVAL_TOKEN_INVALID",
  );
});

test("an approval handle still enforces expiry, content binding and force", () => {
  const file = store();
  const expiring = createApprovalToken({ request: request(), now: NOW, ttlMs: 1000, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ handle: expiring.approval_handle, request: request(), now: new Date(NOW.getTime() + 1001), storePath: file }),
    (error) => error.code === "APPROVAL_TOKEN_EXPIRED",
  );

  const bound = createApprovalToken({ request: request(), now: NOW, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ handle: bound.approval_handle, request: request({ subject: "Different" }), now: NOW, storePath: file }),
    (error) => error.code === "APPROVAL_CONTENT_MISMATCH",
  );

  const protectedRequest = request({ to: ["protected-recipient@example.invalid"] });
  const protectedApproval = createApprovalToken({ request: protectedRequest, forceRequired: true, now: NOW, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ handle: protectedApproval.approval_handle, request: protectedRequest, now: NOW, storePath: file }),
    (error) => error.code === "APPROVAL_FORCE_REQUIRED",
  );
  assert.deepEqual(
    consumeApprovalToken({ handle: protectedApproval.approval_handle, request: protectedRequest, force: true, now: NOW, storePath: file }),
    { ok: true, digest: protectedApproval.content_digest },
  );
});

test("an unknown approval handle is rejected", () => {
  const file = store();
  createApprovalToken({ request: request(), now: NOW, storePath: file });
  assert.throws(
    () => consumeApprovalToken({ handle: `zah_v1_${"a".repeat(43)}`, request: request(), now: NOW, storePath: file }),
    (error) => error.code === "APPROVAL_TOKEN_INVALID",
  );
});
