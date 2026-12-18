import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

// Regression coverage for ISS-008: a half-authenticated SID (extracted while
// 2FA was still pending) must trip _safeRefresh's internal _validate gate and
// fail fast — not silently propagate and trigger a second browser refresh
// (which would send another SMS).
//
// Mocks MUST be registered before the dynamic import of ApiSession below.
// Use the Node 22.13-compatible mock.module signature: namedExports.

let validateSucceeds = false;
let fetchBehavior = null;

const refreshSessionMock = mock.fn(async () => ({
  sid: "BAhalfAuthSID0000",
  cookieString: "coremail_sid=BAhalfAuthSID0000",
  auth: null,
}));

// Controllable per-test: loadPersisted() must never validate/refresh/launch a
// browser — it only mirrors whatever loadSession returns from disk.
let persistedSessionFile = null;
const loadSessionMock = mock.fn(() => persistedSessionFile);

mock.module("../src/auth/browser-session.js", {
  namedExports: {
    refreshSession: refreshSessionMock,
    loadSession: loadSessionMock,
    saveSession: () => {},
  },
});

mock.module("../src/config.js", {
  namedExports: { config: { webmail: { base: "https://example.test" } } },
});

mock.module("../src/constants.js", {
  namedExports: {
    htmlToText: (html) => html || "",
    findHeader: (headers, name) => headers.find((entry) => entry.key.toLowerCase() === name.toLowerCase())?.value || null,
    normalizeRecipientAddress: (addr) => {
      const m = String(addr).match(/<([^>]+)>/);
      const email = (m ? m[1] : addr).toLowerCase().trim();
      return /^\S+@\S+\.\S+$/.test(email) ? email : null;
    },
  },
});

// _validate() uses the HTTP status and the Coremail response code.
const fetchMock = mock.method(globalThis, "fetch", async (...args) => {
  if (fetchBehavior) return fetchBehavior(...args);
  return Response.json({ code: validateSucceeds ? "S_OK" : "FA_INVALID_SESSION" }, { status: 200 });
});

const { ApiSession, SessionExpiredError, NEXT_FOLDER, parseContentDispositionFilename } = await import("../src/auth/api-session.js");

describe("ISS-008: _safeRefresh fail-fast on half-authenticated SID", () => {
  beforeEach(() => {
    refreshSessionMock.mock.resetCalls();
    fetchMock.mock.resetCalls();
    validateSucceeds = false;
  });
  afterEach(() => {
    validateSucceeds = false;
    fetchBehavior = null;
  });

  it("rejects validation without a persisted session before making an API request", async () => {
    const session = new ApiSession();
    assert.equal(await session._validate(), false);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("throws SessionExpiredError when refreshed SID fails _validate", async () => {
    const session = new ApiSession();
    await assert.rejects(
      () => session._safeRefresh(),
      (err) => {
        assert.ok(err instanceof SessionExpiredError, "should throw SessionExpiredError, got: " + err.constructor.name);
        assert.equal(err.context, "refresh→_validate");
        assert.equal(err.httpStatus, 202);
        return true;
      }
    );
  });

  it("calls refreshSession exactly once — no retry storm / second SMS", async () => {
    const session = new ApiSession();
    await assert.rejects(() => session._safeRefresh());
    assert.equal(refreshSessionMock.mock.callCount(), 1,
      "refreshSession must run once then fail fast; a second call would mean a retry storm that sends another SMS");
  });

  it("concurrent _safeRefresh calls share one refresh (mutex)", async () => {
    const session = new ApiSession();
    const results = await Promise.allSettled([
      session._safeRefresh(),
      session._safeRefresh(),
    ]);
    assert.equal(results.filter(r => r.status === "rejected").length, 2);
    assert.equal(refreshSessionMock.mock.callCount(), 1,
      "concurrent callers must not each launch their own browser");
  });

  it("returns the session (no throw) when _validate passes — happy path intact", async () => {
    validateSucceeds = true;
    const session = new ApiSession();
    const result = await session._safeRefresh();
    assert.equal(result.sid, "BAhalfAuthSID0000");
    assert.equal(session.sid, "BAhalfAuthSID0000");
    assert.equal(refreshSessionMock.mock.callCount(), 1);
  });
});

describe("OAB session retry", () => {
  it("rebuilds Cookie and Referer headers after a session refresh", async () => {
    // Given an expired request followed by a refreshed session.
    const requests = [];
    fetchBehavior = async (url, options) => {
      requests.push({ url, headers: options.headers });
      if (requests.length === 1) return { status: 401, json: async () => ({}) };
      return { status: 200, json: async () => ({ list: [] }) };
    };
    const session = new ApiSession();
    session.sid = "old-sid";
    session.cookieString = "old-cookie";
    session._safeRefresh = async () => ({ sid: "new-sid", cookieString: "new-cookie", auth: {} });

    // When OAB search retries after authentication failure.
    await session.searchOAB("alice");

    // Then the retry uses only refreshed credentials in URL and headers.
    assert.match(requests[1].url, /sid=new-sid/);
    assert.equal(requests[1].headers.Cookie, "new-cookie");
    assert.match(requests[1].headers.Referer, /sid=new-sid/);
  });

  it("readonly OAB lookup never retries or refreshes a rejected session", async () => {
    const session = new ApiSession();
    session.sid = "synthetic-sid";
    session.cookieString = "synthetic-cookie";
    session._safeRefresh = async () => assert.fail("read-only directory lookup opened auth recovery");
    for (const response of [
      new Response("", { status: 302, headers: { location: "https://example.test/login" } }),
      new Response("", { status: 401 }),
      Response.json({ code: "FA_INVALID_SESSION" }),
      new Response('<form id="login"></form>', { headers: { "content-type": "text/html" } }),
    ]) {
      let calls = 0;
      fetchBehavior = async (_url, options) => {
        calls += 1;
        assert.equal(options.redirect, "manual");
        return response;
      };
      await assert.rejects(session.searchOAB("Alice", { readOnly: true }), SessionExpiredError);
      assert.equal(calls, 1);
    }
    fetchBehavior = null;
  });

  it("extracts leaf dept cleanly even when @location has trailing or padded slashes", async () => {
    fetchBehavior = async (url) => {
      if (String(url).includes("oab%3Asearch")) {
        return {
          status: 200,
          json: async () => ({
            list: [{
              true_name: "示例联系人",
              email: "contact@example.test",
              mobile_number: "13800000000",
              duty: "处长",
              "@location": "/总部/研发中心/平台组/",
              "@id": "u-1",
              "@type": "U",
            }],
          }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          code: "S_OK",
          total: 1,
          var: [{
            true_name: "李雷",
            email: "lilei@example.test",
            mobile_number: "13900000000",
            duty: "工程师",
            "@location": " /总部 / 研发中心 / 平台组 / ",
            "@id": "u-2",
            "@type": "U",
          }],
        }),
      };
    };
    const session = new ApiSession();
    session.sid = "sid-1";
    session.cookieString = "cookie-1";

    const searched = await session.searchOAB("示例联系人");
    assert.equal(searched[0].dept, "平台组");
    assert.equal(searched[0].location, "/总部/研发中心/平台组/");

    const listed = await session.listOABMembers("a");
    assert.equal(listed.members[0].dept, "平台组");
    assert.equal(listed.members[0].location, " /总部 / 研发中心 / 平台组 / ");
  });
});

describe("scanInboxPages (ISS-010 #6 — shared pagination)", () => {
  // scanInboxPages only uses this.listMessages, so bind it to a stub.
  function makeStub(pagesByStart, fullPage) {
    return {
      listMessages: mock.fn(async (opts) => ({
        var: pagesByStart ? (pagesByStart[opts.start] ?? []) : (fullPage ? [{ id: 1 }, { id: 2 }] : []),
      })),
    };
  }

  it("paginates a folder until exhausted (short page terminates), onPage sees every page", async () => {
    const pages = { 0: [{ id: 1 }, { id: 2 }], 2: [{ id: 3 }] }; // last page < pageSize=2 → exhausted
    const stub = makeStub(pages);
    const seen = [];
    await ApiSession.prototype.scanInboxPages.call(stub, { fids: [1], pageSize: 2, maxPages: 5 }, async (msgs) => { seen.push(...msgs); });
    assert.equal(stub.listMessages.mock.callCount(), 2, "stops after a short page (folder exhausted)");
    assert.deepEqual(seen.map(m => m.id), [1, 2, 3]);
  });

  it("halts all remaining folders when onPage returns truthy", async () => {
    const stub = makeStub(null, true); // always-full pages
    let calls = 0;
    await ApiSession.prototype.scanInboxPages.call(stub, { fids: [1, 2, 3], pageSize: 2, maxPages: 5 }, async () => {
      calls++;
      return calls === 1;
    });
    assert.equal(stub.listMessages.mock.callCount(), 1, "halt stops further folders and further pages");
  });

  it("respects the maxPages cap when a folder never exhausts", async () => {
    const stub = makeStub(null, true);
    let pages = 0;
    await ApiSession.prototype.scanInboxPages.call(stub, { fids: [1], pageSize: 2, maxPages: 3 }, async () => { pages++; });
    assert.equal(stub.listMessages.mock.callCount(), 3, "capped at maxPages");
    assert.equal(pages, 3);
  });

  it("iterates multiple fids, resetting start per folder", async () => {
    const pages = { 0: [{ id: 1 }] }; // each folder: one short page (length < pageSize → exhausted)
    const stub = makeStub(pages);
    const fidsSeen = [];
    await ApiSession.prototype.scanInboxPages.call(stub, { fids: [1, 2], pageSize: 2, maxPages: 3 }, async (_msgs, fid) => { fidsSeen.push(fid); });
    assert.deepEqual(fidsSeen, [1, 2]);
    assert.equal(stub.listMessages.mock.callCount(), 2, "one call per folder");
  });

  it("NEXT_FOLDER stops the current folder's pages but continues to peer folders (ISS-010 backfill regression)", async () => {
    // Folder 1 returns a full first page then would keep returning full pages;
    // returning NEXT_FOLDER must abandon folder 1's remaining pages AND still
    // visit folder 2. (A plain truthy return would halt all folders.)
    const stub = {
      listMessages: mock.fn(async (opts) => ({
        // folder 1 (fid=1): always full pages; folder 2 (fid=2): one short page.
        var: opts.fid === 2 ? [{ id: 9 }] : [{ id: 1 }, { id: 2 }],
      })),
    };
    const fidsSeen = [];
    await ApiSession.prototype.scanInboxPages.call(stub, { fids: [1, 2], pageSize: 2, maxPages: 5 }, async (_msgs, fid) => {
      if (!fidsSeen.includes(fid)) fidsSeen.push(fid);
      if (fid === 1) return NEXT_FOLDER; // folder 1 done; peer folders still get scanned
    });
    assert.deepEqual(fidsSeen, [1, 2], "NEXT_FOLDER must not halt peer folders");
    // folder 1: exactly 1 call (NEXT_FOLDER broke before page 2); folder 2: 1 call (short page).
    assert.equal(stub.listMessages.mock.callCount(), 2, "one call per folder — folder 1 not paginated past NEXT_FOLDER");
  });

  it("re-throws an onPage error with fid/page context (no silent partial-scan)", async () => {
    const stub = makeStub(null, true);
    await assert.rejects(
      ApiSession.prototype.scanInboxPages.call(stub, { fids: [7], pageSize: 2, maxPages: 3 }, async () => {
        throw new Error("boom");
      }),
      (err) => /scanInboxPages onPage threw at fid=7 page=0/.test(err.message),
    );
  });
});

describe("readMessage attachment metadata", () => {
  function makeReadMessageResponse(overrides = {}) {
    return {
      code: "S_OK",
      var: {
        mail: {
          from: ["Sender <sender@example.test>"],
          to: ["Receiver <receiver@example.test>"],
          cc: [],
          subject: "attachment test",
          headers: { References: "<root@example.test>" },
          mainPartData: { content: "<p>body</p>" },
          attachments: [],
          inlineAttachments: [],
          ...overrides.mail,
        },
        mailInfo: {
          hmid: "<message@example.test>",
          receivedDate: "2026-08-09 10:00:00",
          sentDate: "2026-08-09 09:59:00",
          flags: { read: true },
          ...overrides.mailInfo,
        },
      },
    };
  }

  it("cancels the JSP and EML work under a send readback deadline", async () => {
    const session = new ApiSession();
    const controller = new AbortController();
    const timeout = new DOMException("readback deadline", "TimeoutError");
    let requests = 0;
    fetchBehavior = async (_url, { signal }) => {
      requests++;
      assert.ok(signal);
      if (requests === 1) return Response.json(makeReadMessageResponse({ mail: { headers: {} } }));
      controller.abort(timeout);
      signal.throwIfAborted();
      assert.fail("EML header request must be aborted");
    };
    try {
      await assert.rejects(session.readMessage("1:sent", { signal: controller.signal }), timeout);
      assert.equal(requests, 2);
    } finally {
      fetchBehavior = null;
    }
  });

  it("returns an auth failure from a bounded JSP read without refreshing the session", async () => {
    const session = new ApiSession();
    let refreshes = 0;
    session._refreshForRetry = async () => { refreshes++; throw new Error("unexpected refresh"); };
    fetchBehavior = async () => Response.json({ code: "FA_INVALID_SESSION" }, { status: 401 });
    try {
      await assert.rejects(session.readMessage("1:sent", { signal: new AbortController().signal }), SessionExpiredError);
      assert.equal(refreshes, 0);
    } finally {
      fetchBehavior = null;
    }
  });

  it("includes inline attachments in the normalized attachment list", async () => {
    const session = new ApiSession();
    session._jspCall = async () => ({ json: async () => makeReadMessageResponse({
      mail: {
        inlineAttachments: [{
          id: "3",
          filename: "inline.png",
          contentType: "image/png",
          contentLength: 1234,
        }],
      },
    }) });

    const result = await session.readMessage("1:mid-inline");

    assert.deepEqual(result.attachments, [{
      filename: "inline.png",
      contentType: "image/png",
      contentLength: 1234,
      id: "3",
    }]);
  });

  it("retains attachment metadata when Coremail omits a part id", async () => {
    const session = new ApiSession();
    session._jspCall = async () => ({ json: async () => makeReadMessageResponse({
      mail: {
        attachments: [{
          filename: "legacy.pdf",
          contentType: "application/pdf",
          contentLength: 42,
        }],
      },
    }) });

    const result = await session.readMessage("1:mid-no-id");

    assert.deepEqual(result.attachments, [{
      filename: "legacy.pdf",
      contentType: "application/pdf",
      contentLength: 42,
      id: undefined,
    }]);
  });

  it("gives unnamed inline images an extension so patrol does not download them as documents", async () => {
    const session = new ApiSession();
    session._jspCall = async () => ({ json: async () => makeReadMessageResponse({
      mail: {
        inlineAttachments: [{ id: "4", contentType: "image/png", contentLength: 9 }],
      },
    }) });

    const result = await session.readMessage("1:mid-inline-name");

    assert.equal(result.attachments[0].filename, "inline-4.png");
  });

  it("preserves Coremail error code and message when readMessage is rejected", async () => {
    const session = new ApiSession();
    session._jspCall = async () => ({ json: async () => ({
      result: "error",
      errorCode: "S_PARTIAL_OK",
      errorMsg: "很抱歉, 操作执行不成功",
    }) });

    await assert.rejects(
      () => session.readMessage("1:mid-failed"),
      /readMessage failed: S_PARTIAL_OK \(很抱歉, 操作执行不成功\)/,
    );
  });
});

it("passes the thread scan deadline to Coremail and stops before the next wave or folder", async () => {
  const session = new ApiSession();
  const controller = new AbortController();
  const timeout = new DOMException("thread lookup deadline", "TimeoutError");
  const functions = [];
  fetchBehavior = async (url, { signal }) => {
    const func = new URL(url).searchParams.get("func");
    functions.push(func);
    assert.equal(signal, controller.signal);
    if (func === "mbox:listThreads") {
      return Response.json({ code: "S_OK", var: [{ id: "a", count: 2 }, { id: "b", count: 2 }] });
    }
    controller.abort(timeout);
    signal.throwIfAborted();
    assert.fail("the in-flight thread expansion must be aborted");
  };
  try {
    await assert.rejects(session.getThreadMapDetailed({ fids: [3, 1], concurrency: 1, signal: controller.signal }), timeout);
    assert.deepEqual(functions, ["mbox:listThreads", "mbox:getThreadMessageInfos"]);
  } finally {
    fetchBehavior = null;
  }
});

describe("recallMessage", () => {
  it("normalizes a folder-prefixed mid, calls Coremail recall API, and returns recipient statuses", async () => {
    const session = new ApiSession();
    let call;
    session._jsonCall = async (...args) => {
      call = args;
      return {
        code: "S_OK",
        var: {
          "alice@example.invalid": 3,
          "bob@example.invalid": 5,
        },
      };
    };

    const result = await session.recallMessage("1:ABC123", "3");

    assert.deepEqual(call.slice(0, 3), [
      "mbox:recallMessage2",
      { mid: "ABC123", mboxa: "3" },
      "recallMessage",
    ]);
    assert.ok(call[3] instanceof AbortSignal);
    assert.deepEqual(call[4], { redirect: "error" });
    assert.deepEqual(result, {
      code: "S_OK",
      recipients: [
        { emailAddress: "alice@example.invalid", status: 3 },
        { emailAddress: "bob@example.invalid", status: 5 },
      ],
    });
  });

  it("raises a descriptive error when Coremail rejects the recall", async () => {
    const session = new ApiSession();
    session._jsonCall = async () => ({ code: "FA_RECALL_NOT_ALLOWED" });

    await assert.rejects(
      () => session.recallMessage("ABC123"),
      /recallMessage failed: FA_RECALL_NOT_ALLOWED/
    );
  });

  it("does not refresh the browser session for a recall business rejection", async () => {
    const session = new ApiSession();
    let refreshes = 0;
    session.sid = "sid";
    session.cookieString = "cookie";
    session._rawFetch = async () => ({
      status: 200,
      json: async () => ({ code: "FA_RECALL_NOT_ALLOWED" }),
    });
    session._safeRefresh = async () => {
      refreshes++;
      return { sid: "refreshed", cookieString: "cookie2", auth: {} };
    };

    await assert.rejects(
      () => session.recallMessage("ABC123"),
      /recallMessage failed: FA_RECALL_NOT_ALLOWED/
    );
    assert.equal(refreshes, 0);
  });
});

describe("loadPersisted — read-only session load for GET handlers", () => {
  beforeEach(() => {
    persistedSessionFile = null;
    loadSessionMock.mock.resetCalls();
    fetchMock.mock.resetCalls();
    refreshSessionMock.mock.resetCalls();
  });

  it("returns false with zero network/browser side effects when no session file exists", () => {
    const session = new ApiSession();
    assert.equal(session.loadPersisted(), false);
    assert.equal(session.sid, null);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(refreshSessionMock.mock.callCount(), 0);
  });

  it("returns false when the session file is incomplete (sid without cookieString)", () => {
    persistedSessionFile = { sid: "SIDONLY" };
    const session = new ApiSession();
    assert.equal(session.loadPersisted(), false);
    assert.equal(session.sid, null, "an incomplete file must not partially populate the session");
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(refreshSessionMock.mock.callCount(), 0);
  });

  it("loads the persisted session without validating or refreshing", () => {
    persistedSessionFile = {
      sid: "PERSISTEDsid1",
      cookieString: "coremail_sid=PERSISTEDsid1",
      auth: { expires: Date.now() + 86400000 },
    };
    const session = new ApiSession();
    assert.equal(session.loadPersisted(), true);
    assert.equal(session.sid, "PERSISTEDsid1");
    assert.equal(session.cookieString, "coremail_sid=PERSISTEDsid1");
    assert.equal(fetchMock.mock.callCount(), 0, "must not ping the server");
    assert.equal(refreshSessionMock.mock.callCount(), 0, "must not open a browser");
  });
});

describe("parseContentDispositionFilename", () => {
  it("recovers GBK filenames the HTTP layer latin1-decoded", () => {
    // Coremail emits GBK bytes; fetch reads headers as latin1 (mojibake signature).
    assert.equal(
      parseContentDispositionFilename('attachment; filename="AI+\u00cd\u00e2\u00ba\u00f4\u00d6\u00dc\u00b1\u00a8(8.3-8.7).xlsx"'),
      "AI+外呼周报(8.3-8.7).xlsx",
    );
  });

  it("passes ASCII and UTF-8 names through untouched", () => {
    assert.equal(parseContentDispositionFilename('attachment; filename="plain.xlsx"'), "plain.xlsx");
    assert.equal(parseContentDispositionFilename("attachment; filename*=UTF-8''report.pdf"), "report.pdf");
    assert.equal(parseContentDispositionFilename('attachment; filename="\u5468\u62a5.xlsx"'), "周报.xlsx");
  });

  it("decodes RFC 2047 encoded-words with their declared charset", () => {
    // "周报.xlsx" as GBK bytes (0xD6 0xDC 0xB1 0xA8 + ".xlsx") latin1-encoded.
    const gbkPayload = Buffer.from("\u00d6\u00dc\u00b1\u00a8.xlsx", "latin1").toString("base64");
    assert.equal(
      parseContentDispositionFilename(`attachment; filename="=?GBK?B?${gbkPayload}?="`),
      "周报.xlsx",
    );
  });

  it("falls back to a generic name for missing headers", () => {
    assert.equal(parseContentDispositionFilename(""), "attachment");
    assert.equal(parseContentDispositionFilename("inline"), "attachment");
  });
});

describe("_fetchEmlHeaders and readMessage EML fallback", () => {
  afterEach(() => {
    fetchBehavior = null;
  });

  it("streams raw .eml headers and aborts before reading large attachment chunks", async () => {
    let secondPullReached = false;
    let canceled = false;
    let aborted = false;
    const encoder = new TextEncoder();

    fetchBehavior = async (url, options = {}) => {
      assert.match(url, /\/mbox-data\?.*mode=text/);
      options.signal?.addEventListener?.("abort", () => { aborted = true; });
      let pullCount = 0;
      const stream = new ReadableStream({
        pull(controller) {
          pullCount++;
          if (pullCount === 1) {
            controller.enqueue(encoder.encode(
              "From: me@example.test\r\n"
              + "In-Reply-To: <orig@example.test>\r\n"
              + "References: <root@example.test>\r\n"
              + " <orig@example.test>\r\n\r\n"
              + "--boundary\r\n"
              + "Content-Type: application/pdf\r\n",
            ));
            return;
          }
          secondPullReached = true;
          return new Promise(() => {});
        },
        cancel() {
          canceled = true;
        },
      }, { highWaterMark: 0 });
      return {
        status: 200,
        headers: new Headers({ "content-type": "text/plain" }),
        body: stream,
      };
    };

    const session = new ApiSession();
    session.sid = "SID_EML";
    session.cookieString = "coremail_sid=SID_EML";

    const headers = await session._fetchEmlHeaders("1:large-pdf-mid");
    assert.deepEqual(headers, {
      inReplyTo: "<orig@example.test>",
      references: "<root@example.test> <orig@example.test>",
    });
    assert.equal(canceled, true);
    assert.equal(aborted, true);
    assert.equal(secondPullReached, false);
  });

  it("skips _fetchEmlHeaders when includeEmlFallback is false", async () => {
    const session = new ApiSession();
    let emlFallbackCalls = 0;
    session._jspCall = async () => ({
      json: async () => ({
        code: "S_OK",
        var: {
          mail: {
            from: ["Sender <sender@example.test>"],
            to: ["Receiver <receiver@example.test>"],
            cc: [],
            subject: "No headers in JSON",
            headers: {},
            mainPartData: { content: "<p>hello</p>" },
            attachments: [],
            inlineAttachments: [],
          },
          mailInfo: {
            hmid: "<no-hdrs@example.test>",
            receivedDate: "2026-11-11 18:00:00",
            sentDate: "2026-11-11 17:59:00",
            flags: { read: true },
          },
        },
      }),
    });
    session._fetchEmlHeaders = async () => {
      emlFallbackCalls++;
      return { references: "<ref@example.test>", inReplyTo: "<in@example.test>" };
    };

    const fast = await session.readMessage("1:target-mid", { includeEmlFallback: false });
    assert.equal(fast.messageId, "<no-hdrs@example.test>");
    assert.equal(fast.references, null);
    assert.equal(emlFallbackCalls, 0);

    const full = await session.readMessage("1:target-mid");
    assert.equal(full.references, "<ref@example.test>");
    assert.equal(full.inReplyTo, "<in@example.test>");
    assert.equal(emlFallbackCalls, 1);
  });

  it("stops streaming .eml headers when the blank line is split across chunks", async () => {
    let thirdPullReached = false;
    let canceled = false;
    let aborted = false;
    const encoder = new TextEncoder();

    fetchBehavior = async (_url, options = {}) => {
      options.signal?.addEventListener?.("abort", () => { aborted = true; });
      let pullCount = 0;
      const stream = new ReadableStream({
        pull(controller) {
          pullCount++;
          if (pullCount === 1) {
            controller.enqueue(encoder.encode("From: me@example.test\r\nReferences: <r1@example.test>\r\n"));
            return;
          }
          if (pullCount === 2) {
            controller.enqueue(encoder.encode("\r\n--boundary\r\nContent-Type: application/pdf\r\n"));
            return;
          }
          thirdPullReached = true;
          return new Promise(() => {});
        },
        cancel() {
          canceled = true;
        },
      }, { highWaterMark: 0 });
      return {
        status: 200,
        headers: new Headers({ "content-type": "text/plain" }),
        body: stream,
      };
    };

    const session = new ApiSession();
    session.sid = "SID_SPLIT";
    session.cookieString = "coremail_sid=SID_SPLIT";

    const headers = await session._fetchEmlHeaders("1:split-boundary");
    assert.deepEqual(headers, { inReplyTo: null, references: "<r1@example.test>" });
    assert.equal(aborted, true);
    assert.equal(canceled, true);
    assert.equal(thirdPullReached, false);
  });

  it("stops streaming .eml headers at MAX_EML_HEADER_BYTES when no blank line arrives", async () => {
    let pullCount = 0;
    let fifthPullReached = false;
    let canceled = false;
    let aborted = false;
    const encoder = new TextEncoder();
    const padChunk = encoder.encode(`X-Pad: ${"a".repeat(64 * 1024 - 9)}\r\n`);
    const firstChunk = encoder.encode(`In-Reply-To: <capped@example.test>\r\nX-Pad: ${"b".repeat(64 * 1024 - 45)}\r\n`);

    fetchBehavior = async (_url, options = {}) => {
      options.signal?.addEventListener?.("abort", () => { aborted = true; });
      const stream = new ReadableStream({
        pull(controller) {
          pullCount++;
          if (pullCount === 1) {
            controller.enqueue(firstChunk);
            return;
          }
          if (pullCount <= 4) {
            controller.enqueue(padChunk);
            return;
          }
          fifthPullReached = true;
          return new Promise(() => {});
        },
        cancel() {
          canceled = true;
        },
      }, { highWaterMark: 0 });
      return {
        status: 200,
        headers: new Headers({ "content-type": "text/plain" }),
        body: stream,
      };
    };

    const session = new ApiSession();
    session.sid = "SID_CAP";
    session.cookieString = "coremail_sid=SID_CAP";

    const headers = await session._fetchEmlHeaders("1:capped-headers");
    assert.deepEqual(headers, { inReplyTo: "<capped@example.test>", references: null });
    assert.equal(pullCount, 4);
    assert.equal(fifthPullReached, false);
    assert.equal(aborted, true);
    assert.equal(canceled, true);
  });

  it("falls back to resp.text() when _fetchEmlHeaders response lacks ReadableStream getReader", async () => {
    fetchBehavior = async () => ({
      status: 200,
      headers: new Headers({ "content-type": "text/plain" }),
      body: null,
      text: async () => "In-Reply-To: <txt@example.test>\r\nReferences: <r@example.test>\r\n\r\nIgnored body",
    });

    const session = new ApiSession();
    session.sid = "SID_TEXT";
    session.cookieString = "coremail_sid=SID_TEXT";

    const headers = await session._fetchEmlHeaders("1:text-fallback");
    assert.deepEqual(headers, {
      inReplyTo: "<txt@example.test>",
      references: "<r@example.test>",
    });
  });
});
