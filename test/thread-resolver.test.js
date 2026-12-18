import assert from "node:assert/strict";
import test from "node:test";
import {
  THREAD_SOURCES,
  planLocalThreadUpdates,
  planServerThreadUpdates,
  resolveSingleMessageThread,
} from "../src/services/thread-resolver.js";

function row(id, messageId, over = {}) {
  return {
    id,
    message_id: messageId,
    api_mid: `api-${id}`,
    thread_id: null,
    thread_source: null,
    thread_root_api_mid: null,
    in_reply_to: null,
    references_hdr: null,
    ...over,
  };
}

test("A → B → C converges to the stable root instead of direct parents", () => {
  const rows = [
    row(1, "<a@test>"),
    row(2, "<b@test>", { in_reply_to: "<a@test>" }),
    row(3, "<c@test>", { in_reply_to: "<b@test>" }),
  ];
  const plan = planLocalThreadUpdates(rows);
  const byId = new Map(plan.updates.map((item) => [item.id, item]));
  assert.equal(byId.get(1).newThreadId, "<a@test>");
  assert.equal(byId.get(2).newThreadId, "<a@test>");
  assert.equal(byId.get(3).newThreadId, "<a@test>");
  assert.equal(byId.get(3).newSource, THREAD_SOURCES.HEADER);
});

test("a child captured before its parent is provisional, then converges", () => {
  const childOnly = planLocalThreadUpdates([
    row(2, "<b@test>", { in_reply_to: "<a@test>" }),
  ]);
  assert.equal(childOnly.updates.length, 1);
  assert.equal(childOnly.updates[0].newThreadId, "<a@test>");
  assert.equal(childOnly.updates[0].newSource, THREAD_SOURCES.PROVISIONAL);

  const afterParent = planLocalThreadUpdates([
    row(1, "<a@test>"),
    row(2, "<b@test>", { in_reply_to: "<a@test>", thread_id: "<a@test>", thread_source: "provisional" }),
  ]);
  const child = afterParent.updates.find((item) => item.id === 2);
  assert.equal(child.newThreadId, "<a@test>");
  assert.equal(child.newSource, THREAD_SOURCES.HEADER);
});

test("ambiguous References and cycles are diagnosed without guessed merges", () => {
  const ambiguous = planLocalThreadUpdates([
    row(1, "<a@test>"),
    row(2, "<b@test>"),
    row(3, "<c@test>", { references_hdr: "<a@test> <b@test>" }),
  ]);
  assert.equal(ambiguous.diagnostics.ambiguousReferences.length, 1);
  assert.equal(ambiguous.updates.some((item) => item.id === 3), false);

  const cycle = planLocalThreadUpdates([
    row(1, "<a@test>", { in_reply_to: "<b@test>" }),
    row(2, "<b@test>", { in_reply_to: "<a@test>" }),
  ]);
  assert.ok(cycle.diagnostics.cycles.length > 0);
  assert.equal(cycle.updates.length, 0);

  const multipleParents = planLocalThreadUpdates([
    row(1, "<a2@test>"),
    row(2, "<b2@test>"),
    row(3, "<c2@test>", { in_reply_to: "<a2@test> <b2@test>" }),
  ]);
  assert.equal(multipleParents.diagnostics.ambiguousInReplyTo.length, 1);
  assert.equal(multipleParents.updates.some((item) => item.id === 3), false);
});

test("server mapping upgrades provisional/header data and reports missing members", () => {
  const rows = [
    row(1, "<a@test>", { thread_id: "<missing-root@test>", thread_source: "provisional" }),
    row(2, "<b@test>", { thread_id: "<b@test>", thread_source: "header" }),
  ];
  const server = planServerThreadUpdates(rows, new Map([
    ["api-1", { rootHmid: "<a@test>", rootApiMid: "api-1" }],
    ["api-2", { rootHmid: "<a@test>", rootApiMid: "api-1" }],
    ["api-missing", { rootHmid: "<a@test>", rootApiMid: "api-1" }],
  ]));
  assert.equal(server.updates.length, 2);
  assert.ok(server.updates.every((item) => item.newSource === THREAD_SOURCES.SERVER));
  assert.equal(server.diagnostics.missingLocalMembers.length, 1);
});

test("single-message resolver marks an unavailable parent as provisional", () => {
  const result = resolveSingleMessageThread({
    messageId: "<reply@test>",
    mid: "api-reply",
    inReplyTo: "<parent@test>",
  });
  assert.equal(result.threadId, "<parent@test>");
  assert.equal(result.threadSource, THREAD_SOURCES.PROVISIONAL);
});

test("local resolver bounds deep chains and reports ambiguous single-message References", () => {
  const deep = planLocalThreadUpdates([
    row(4, "<d-deep@test>", { in_reply_to: "<c-deep@test>" }),
    row(3, "<c-deep@test>", { in_reply_to: "<b-deep@test>" }),
    row(2, "<b-deep@test>", { in_reply_to: "<a-deep@test>" }),
    row(1, "<a-deep@test>"),
  ], { maxDepth: 2 });
  assert.ok(deep.diagnostics.maxDepthExceeded.length > 0);

  const single = resolveSingleMessageThread({
    messageId: "<reply-ambiguous@test>",
    references: "<old@test> <other@test>",
  });
  assert.equal(single.threadId, "<reply-ambiguous@test>");
  assert.equal(single.diagnostics.ambiguousReferences.length, 1);
});
