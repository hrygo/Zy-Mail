import assert from "node:assert/strict";
import test from "node:test";
import { ApiSession } from "../src/auth/api-session.js";

test("server thread sync expands rootid-empty listThreads entries", async () => {
  const session = Object.create(ApiSession.prototype);
  session.listThreads = async ({ start }) => start === 0
    ? [{ id: "thread-api-1", rootid: "", threadMessageCount: 2 }]
    : [];
  let expanded;
  session.getThreadMessageInfos = async (threadId) => {
    expanded = threadId;
    return [
      { id: "api-root", hmid: "<root@test>", fid: 1 },
      { id: "api-reply", hmid: "<reply@test>", fid: 3 },
    ];
  };

  const result = await session.getThreadMapDetailed({ fids: [1], limit: 50 });
  assert.equal(expanded, "thread-api-1");
  assert.equal(result.map.get("api-root").rootHmid, "<root@test>");
  assert.equal(result.map.get("api-reply").rootHmid, "<root@test>");
  assert.equal(result.details[0].members.length, 2);
  assert.equal(result.diagnostics.expandFailures.length, 0);
});

test("server thread sync reports missing root hmid and continues", async () => {
  const session = Object.create(ApiSession.prototype);
  session.listThreads = async ({ start }) => start === 0
    ? [
      { id: "bad-thread", rootid: "", threadMessageCount: 2 },
      { id: "good-thread", rootid: "", threadMessageCount: 2 },
    ]
    : [];
  session.getThreadMessageInfos = async (threadId) => threadId === "bad-thread"
    ? [{ id: "api-bad", hmid: null }, { id: "api-bad-2", hmid: null }]
    : [{ id: "api-good", hmid: "<good@test>" }, { id: "api-good-2", hmid: "<good-reply@test>" }];

  const result = await session.getThreadMapDetailed({ fids: [1] });
  assert.equal(result.map.has("api-bad"), false);
  assert.equal(result.map.get("api-good").rootHmid, "<good@test>");
  assert.equal(result.diagnostics.missingHmid.length, 1);
});

test("getThreadMapDetailed expands waves concurrently while keeping deterministic order", async () => {
  const session = Object.create(ApiSession.prototype);
  session.listThreads = async ({ start }) => start === 0
    ? [
      { id: "t-1", rootid: "", threadMessageCount: 2 },
      { id: "t-2", rootid: "", threadMessageCount: 2 },
      { id: "t-3", rootid: "", threadMessageCount: 2 },
    ]
    : [];
  let active = 0;
  let maxActive = 0;
  session.getThreadMessageInfos = async (threadId) => {
    active++;
    maxActive = Math.max(maxActive, active);
    // Reverse completion delay so wave commitment must still preserve listThreads order.
    await new Promise((resolve) => setTimeout(resolve, threadId === "t-1" ? 15 : 2));
    active--;
    return [
      { id: `${threadId}-a`, hmid: `<${threadId}-a@test>`, fid: 1 },
      { id: `${threadId}-b`, hmid: `<${threadId}-b@test>`, fid: 3 },
    ];
  };

  const result = await session.getThreadMapDetailed({ fids: [1], concurrency: 2 });
  assert.equal(maxActive, 2);
  assert.deepEqual(result.details.map((item) => item.threadId), ["t-1", "t-2", "t-3"]);
  assert.equal(result.diagnostics.expanded, 3);
});

test("getThreadMapDetailed stops early when targetMidGroups are satisfied", async () => {
  const session = Object.create(ApiSession.prototype);
  const visitedFids = [];
  session.listThreads = async ({ fid, start }) => {
    visitedFids.push(`${fid}:${start}`);
    return [
      { id: `fid-${fid}-hit`, rootid: "", threadMessageCount: 2 },
      { id: `fid-${fid}-later-1`, rootid: "", threadMessageCount: 2 },
      { id: `fid-${fid}-later-2`, rootid: "", threadMessageCount: 2 },
    ];
  };
  const expanded = [];
  session.getThreadMessageInfos = async (threadId) => {
    expanded.push(threadId);
    if (threadId === "fid-3-hit") {
      return [
        { id: "2:target-api", hmid: "<target@test>", fid: 1 },
        { id: "3:sent-api", hmid: "<target@test>", fid: 3 },
      ];
    }
    return [];
  };

  const result = await session.getThreadMapDetailed({
    fids: [3, 1],
    limit: 3,
    concurrency: 1,
    targetMidGroups: [["target-api"], ["sent-api"]],
  });

  assert.deepEqual(visitedFids, ["3:0"]);
  assert.deepEqual(expanded, ["fid-3-hit"]);
  assert.equal(result.map.get("2:target-api").rootHmid, "<target@test>");
  assert.equal(result.map.get("3:sent-api").rootHmid, "<target@test>");
});

