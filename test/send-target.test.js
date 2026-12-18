import assert from "node:assert/strict";
import test from "node:test";

import {
  SendTargetError,
  buildReplyTargetFailure,
  isReplyTargetError,
  readBoundReplyTarget,
} from "../src/services/send-target.js";

function fakeSession(readMessage) {
  return { readMessage };
}

test("maps an unreadable reply target to REPLY_TARGET_UNAVAILABLE before any send", async () => {
  let sendCalls = 0;
  const session = fakeSession(async () => {
    throw new Error("readMessage failed: S_PARTIAL_OK");
  });
  session.sendMail = async () => { sendCalls += 1; };

  await assert.rejects(
    () => readBoundReplyTarget({ session, replyTo: "2:deleted" }),
    (error) => error.code === "REPLY_TARGET_UNAVAILABLE" && error instanceof SendTargetError,
  );
  assert.equal(sendCalls, 0);
  assert.ok(isReplyTargetError(new SendTargetError("REPLY_TARGET_UNAVAILABLE", "x")));
  assert.ok(isReplyTargetError({ code: "REPLY_TARGET_CHANGED" }));
  assert.ok(!isReplyTargetError(new Error("other")));
});

test("refuses a target without a usable RFC Message-ID", async () => {
  const session = fakeSession(async () => ({ mid: "2:x", messageId: null }));
  await assert.rejects(
    () => readBoundReplyTarget({ session, replyTo: "2:x" }),
    (error) => error.code === "REPLY_TARGET_UNAVAILABLE",
  );
});

test("maps a changed reply target Message-ID to REPLY_TARGET_CHANGED", async () => {
  const session = fakeSession(async () => ({ mid: "2:x", messageId: "<changed@x>" }));
  await assert.rejects(
    () => readBoundReplyTarget({ session, replyTo: "2:x", expectedMessageId: "<expected@x>" }),
    (error) => error.code === "REPLY_TARGET_CHANGED",
  );
});

test("returns a matching reply target unchanged", async () => {
  const target = { mid: "2:x", messageId: "<same@x>", subject: "s" };
  const session = fakeSession(async () => target);
  const result = await readBoundReplyTarget({
    session,
    replyTo: "2:x",
    expectedMessageId: "<same@x>",
  });
  assert.equal(result, target);
});

test("a synthetic local id never counts as a changed reply target", async () => {
  // `syntheticId()` is minted when Coremail returned no RFC Message-ID, so it
  // is a dedup key rather than an identity.  Comparing it with the server's
  // hmid would reject a reply that used to send.
  const target = { mid: "2:x", messageId: "<real@x>" };
  const session = fakeSession(async () => target);
  const result = await readBoundReplyTarget({
    session,
    replyTo: "2:x",
    expectedMessageId: "synthetic-abc123",
  });
  assert.equal(result, target);
});

test("refuses an empty reply target and a session without readMessage", async () => {
  await assert.rejects(
    () => readBoundReplyTarget({ session: fakeSession(async () => ({})), replyTo: "  " }),
    (error) => error.code === "REPLY_TARGET_UNAVAILABLE",
  );
  await assert.rejects(
    () => readBoundReplyTarget({ session: {}, replyTo: "2:x" }),
    (error) => error.code === "REPLY_TARGET_UNAVAILABLE",
  );
});

test("the reply-target failure result is actionable and never claims a remote write", () => {
  for (const code of ["REPLY_TARGET_UNAVAILABLE", "REPLY_TARGET_CHANGED"]) {
    const result = buildReplyTargetFailure({
      error: new SendTargetError(code, `目标异常：${code}`),
      mode: "reply",
      replyTo: "2:deleted",
    });
    assert.equal(result.status, "needs_user_action");
    assert.equal(result.code, code);
    assert.equal(result.data.mode, "reply");
    assert.equal(result.data.reply_to, "2:deleted");
    assert.equal(result.data.suggested_mode, "new");
    assert.deepEqual(result.sideEffects, {
      localRead: true,
      remoteRead: true,
      localWrite: false,
      remoteWrite: false,
    });
    assert.equal(result.nextAction.code, "USE_NEW_MODE_OR_REFRESH_TARGET");
    assert.equal(result.retryable, false);
    assert.match(result.message, /目标异常/);
  }
});

test("the reply-target failure result keeps a retryable read failure retryable", () => {
  const result = buildReplyTargetFailure({
    error: new SendTargetError("REPLY_TARGET_UNAVAILABLE", "暂时不可读", { retryable: true }),
  });
  assert.equal(result.retryable, true);
  assert.equal(result.data.mode, null);
  assert.equal(result.data.reply_to, null);
});
