import assert from "node:assert/strict";
import test from "node:test";

import {
  assertMessageIdentity,
  classifyMessageIdentity,
  isSyntheticMessageId,
} from "../src/services/message-identity.js";

test("classifyMessageIdentity only reports a mismatch for two real ids", () => {
  assert.equal(classifyMessageIdentity("<a@x>", "<a@x>"), "equal");
  assert.equal(classifyMessageIdentity("<a@x>", "<b@x>"), "changed");
  assert.equal(classifyMessageIdentity("synthetic-abc", "<b@x>"), "uncomparable");
  assert.equal(classifyMessageIdentity("<a@x>", ""), "uncomparable");
  assert.equal(classifyMessageIdentity(null, null), "uncomparable");
  assert.equal(classifyMessageIdentity("  <a@x>  ", "<a@x>"), "equal");
});

test("isSyntheticMessageId matches the syntheticId() minting format", () => {
  assert.equal(isSyntheticMessageId("synthetic-1a2b"), true);
  assert.equal(isSyntheticMessageId("  synthetic-1a2b "), true);
  assert.equal(isSyntheticMessageId("<a@x>"), false);
  assert.equal(isSyntheticMessageId("synthetic"), false);
  assert.equal(isSyntheticMessageId(null), false);
});

test("assertMessageIdentity refuses a stale server identity but allows every uncomparable case", () => {
  assert.throws(
    () => assertMessageIdentity({ message_id: "<a@x>" }, { messageId: "<b@x>" }),
    /identity mismatch/,
  );
  assert.doesNotThrow(() => assertMessageIdentity({ message_id: "<a@x>" }, { messageId: "<a@x>" }));
  assert.doesNotThrow(() => assertMessageIdentity({ message_id: "synthetic-abc" }, { messageId: "<b@x>" }));
  assert.doesNotThrow(() => assertMessageIdentity({ message_id: "<a@x>" }, { messageId: null }));
  assert.doesNotThrow(() => assertMessageIdentity({}, {}));
});
