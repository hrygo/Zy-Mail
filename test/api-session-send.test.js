import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../src/auth/browser-session.js", {
  namedExports: {
    refreshSession: async () => ({ sid: "refreshed", cookieString: "cookie", auth: null }),
    loadSession: () => null,
    saveSession: () => {},
  },
});

mock.module("../src/config.js", {
  namedExports: { config: { webmail: { base: "https://example.test/coremail" } } },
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

const fetchCalls = [];
let fetchImplementation;
const fetchMock = mock.method(globalThis, "fetch", async (...args) => {
  fetchCalls.push(args);
  return fetchImplementation(...args);
});

const { ApiSession } = await import("../src/auth/api-session.js");

beforeEach(() => {
  fetchCalls.length = 0;
  fetchMock.mock.resetCalls();
  fetchImplementation = async () => jsonResponse({
    code: "S_OK",
    savedSent: { mid: "sent-mid", msid: "sent-msid", mailSize: 123 },
  });
});

function jsonResponse(data, { status = 200, contentType = "application/json" } = {}) {
  return {
    status,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? contentType : null },
    json: async () => data,
  };
}

function htmlResponse(status = 200, {
  body = '<html><form id="loginForm"><input name="uid"><input name="password"></form></html>',
  url = "https://example.test/coremail/login.jsp",
} = {}) {
  return {
    status,
    url,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "text/html" : null },
    json: async () => { throw new Error("login HTML is not JSON"); },
    clone: () => ({
      json: async () => JSON.parse(body),
      text: async () => body,
    }),
  };
}

function makeSession() {
  const session = new ApiSession();
  session.sid = "sid";
  session.cookieString = "coremail_sid=sid";
  return session;
}

describe("ApiSession.sendMail direct and threaded reply routing", () => {
  it("keeps ordinary sends on the new-compose JSON API", async () => {
    const session = makeSession();
    let initArgs;
    session._jsonCall = async (...args) => {
      initArgs = args;
      return { code: "S_OK", var: "compose-direct" };
    };
    session._jspCall = async () => {
      throw new Error("direct send must not initialize a reply compose");
    };
    session._jspJsonCall = async () => {
      throw new Error("direct send must not initialize a reply compose");
    };

    const result = await session.sendMail({
      to: ["recipient@example.test"],
      subject: "New topic",
      html: "<p>New message</p>",
    });

    assert.deepEqual(initArgs, ["mbox:compose", {}, "sendMail:init"]);
    assert.equal(result.composeId, "compose-direct");
    assert.equal(fetchCalls.length, 1);

    const [url, options] = fetchCalls[0];
    assert.match(url, /\/common\/mbox\/compose\.jsp\?/);
    const payload = JSON.parse(options.body);
    assert.equal(payload.id, "compose-direct");
    assert.deepEqual(payload.attrs.to, ["recipient@example.test"]);
    assert.equal(payload.attrs.subject, "New topic");
  });

  it("normalizes \"Name <email>\" recipients to bare addresses before delivery", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-normalized" });
    session._jspJsonCall = async () => {
      throw new Error("direct send must not initialize a reply compose");
    };

    await session.sendMail({
      to: ["收件人甲 <recipient1@example.test>"],
      cc: ["收件人乙 <recipient2@example.test>"],
      subject: "Reply",
      html: "<p>Body</p>",
    });

    const [url, options] = fetchCalls[0];
    const payload = JSON.parse(options.body);
    assert.deepEqual(payload.attrs.to, ["recipient1@example.test"]);
    assert.deepEqual(payload.attrs.cc, ["recipient2@example.test"]);
  });

  it("rejects a recipient that cannot be reduced to a bare email", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-invalid" });

    await assert.rejects(
      () => session.sendMail({
        to: ["收件人甲 recipient1@example.test"],
        subject: "Reply",
        html: "<p>Body</p>",
      }),
      /invalid recipient address/,
    );
    assert.equal(fetchCalls.length, 0);
  });

  it("returns the authoritative upload part manifest in source order", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-with-attachment" });
    const dir = mkdtempSync(join(tmpdir(), "zymail-send-upload-manifest-"));
    const attachment = join(dir, "report.pdf");
    writeFileSync(attachment, "PDF!");
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/upload.jsp")) {
        return jsonResponse({
          code: "S_OK",
          var: { attachmentId: "uploaded-part-1", fileName: "report.pdf", size: 4 },
        });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    try {
      const result = await session.sendMail({
        to: ["recipient@example.test"],
        subject: "Attachment",
        html: "<p>Attached</p>",
        attachments: [attachment],
      });

      assert.deepEqual(result.uploadedAttachments, [{
        id: "uploaded-part-1",
        filename: "report.pdf",
        size: 4,
        sourceIndex: 0,
      }]);
      const deliver = fetchCalls.find(([url]) => url.includes("/common/mbox/compose.jsp"));
      assert.ok(deliver);
      assert.deepEqual(JSON.parse(deliver[1].body).attrs.attachments, [{
        id: "uploaded-part-1",
        type: "upload",
        name: "report.pdf",
        size: 4,
      }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("initializes a Coremail reply compose from the original api_mid", async () => {
    const session = makeSession();
    let directInitCalls = 0;
    session._jsonCall = async () => {
      directInitCalls++;
      throw new Error("reply send must not allocate a new-topic compose");
    };
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/mail.jsp")) {
        return jsonResponse({ code: "S_OK", var: { id: "compose-reply", isHtml: true, content: '<div class="signature">sig</div><blockquote class="ReferenceQuote">quoted</blockquote>' } });
      }
      return jsonResponse({
        code: "S_OK",
        savedSent: { mid: "sent-mid", msid: "sent-msid", mailSize: 123 },
      });
    };

    const result = await session.sendMail({
      replyTo: "2:original-api-mid",
      to: ["sender@example.test"],
      subject: "Re: Original subject",
      html: "<p>Threaded reply</p>",
    });

    assert.equal(directInitCalls, 0);
    assert.equal(result.composeId, "compose-reply");
    assert.equal(fetchCalls.length, 2);

    const [replyUrl, replyOptions] = fetchCalls[0];
    const parsedReplyUrl = new URL(replyUrl);
    assert.equal(parsedReplyUrl.pathname, "/coremail/XT5/jsp/mail.jsp");
    assert.equal(parsedReplyUrl.searchParams.get("sid"), "sid");
    assert.equal(parsedReplyUrl.searchParams.get("func"), "getInitCompose");
    const replyParams = new URLSearchParams(replyOptions.body);
    assert.equal(replyParams.has("func"), false, "func belongs in the wmCall URL query");
    assert.equal(replyParams.get("ctype"), "reply");
    assert.equal(replyParams.get("mid"), "2:original-api-mid");
    assert.equal(replyParams.get("returnInfo"), "true");

    const [, deliverOptions] = fetchCalls[1];
    const payload = JSON.parse(deliverOptions.body);
    assert.equal(payload.id, "compose-reply");
    assert.deepEqual(payload.attrs.to, ["sender@example.test"]);
    assert.equal(payload.attrs.subject, "Re: Original subject");
    assert.match(payload.attrs.content, /Threaded reply/);
    assert.doesNotMatch(payload.attrs.content, /class="signature"/);
    assert.match(payload.attrs.content, /ReferenceQuote/);
    assert.equal(payload.attrs.content.indexOf("Threaded reply") < payload.attrs.content.indexOf("ReferenceQuote"), true);
  });

  it("derives the upload MIME from the staged filename extension", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-mime" });
    const dir = mkdtempSync(join(tmpdir(), "zymail-send-upload-mime-"));
    // A staged attachment keeps the user's original filename, so the upload
    // MIME must follow that extension instead of degrading to octet-stream.
    const docx = join(dir, "战略规划.docx");
    const opaque = join(dir, "ha_2spuzl5g4cihna2nvozttyty3u");
    writeFileSync(docx, "DOCX!");
    writeFileSync(opaque, "OPAQUE!");
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/upload.jsp")) {
        return jsonResponse({
          code: "S_OK",
          var: { attachmentId: "uploaded-mime-1", fileName: "战略规划.docx", size: 5 },
        });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    try {
      await session.sendMail({
        to: ["recipient@example.test"],
        subject: "Attachment",
        html: "<p>Attached</p>",
        attachments: [docx],
      });
      const upload = fetchCalls.find(([url]) => url.includes("/XT5/jsp/upload.jsp"));
      assert.ok(upload, "the attachment must be uploaded");
      const file = upload[1].body.get("file");
      assert.equal(file.name, "战略规划.docx");
      assert.equal(
        file.type,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      assert.notEqual(file.type, "application/octet-stream");

      // The opaque compose storage name has no extension, which is exactly
      // why the send path must not upload `ha_<id>` as the display filename.
      fetchCalls.length = 0;
      await session.sendMail({
        to: ["recipient@example.test"],
        subject: "Attachment",
        html: "<p>Attached</p>",
        attachments: [opaque],
      });
      const opaqueUpload = fetchCalls.find(([url]) => url.includes("/XT5/jsp/upload.jsp"));
      assert.equal(opaqueUpload[1].body.get("file").name, "ha_2spuzl5g4cihna2nvozttyty3u");
      assert.equal(opaqueUpload[1].body.get("file").type, "application/octet-stream");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers a caller-declared media type over extension inference", async () => {
    // SVG is absent from the extension table, so a descriptor carrying the
    // real type must keep image/svg+xml instead of degrading to octet-stream.
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-mime-declared" });
    const dir = mkdtempSync(join(tmpdir(), "zymail-send-upload-declared-mime-"));
    const opaque = join(dir, "ha_2spuzl5g4cihna2nvozttyty3u");
    writeFileSync(opaque, "<svg/>");
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/upload.jsp")) {
        return jsonResponse({
          code: "S_OK",
          var: { attachmentId: "uploaded-declared-1", fileName: "diagram.svg", size: 6 },
        });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    try {
      await session.sendMail({
        to: ["recipient@example.test"],
        subject: "Attachment",
        html: "<p>Attached</p>",
        attachments: [{ path: opaque, filename: "diagram.svg", mediaType: "image/svg+xml" }],
      });
      const upload = fetchCalls.find(([url]) => url.includes("/XT5/jsp/upload.jsp"));
      assert.ok(upload, "the attachment must be uploaded");
      const file = upload[1].body.get("file");
      assert.equal(file.name, "diagram.svg");
      assert.equal(file.type, "image/svg+xml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a declared media type that could inject form-data headers", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-mime-injection" });
    const dir = mkdtempSync(join(tmpdir(), "zymail-send-upload-bad-mime-"));
    const source = join(dir, "note.txt");
    writeFileSync(source, "hello");
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/upload.jsp")) {
        return jsonResponse({
          code: "S_OK",
          var: { attachmentId: "uploaded-bad-mime-1", fileName: "note.txt", size: 5 },
        });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    try {
      await session.sendMail({
        to: ["recipient@example.test"],
        subject: "Attachment",
        html: "<p>Attached</p>",
        attachments: [{
          path: source,
          filename: "note.txt",
          mediaType: "text/plain\r\nX-Injected: 1",
        }],
      });
      const upload = fetchCalls.find(([url]) => url.includes("/XT5/jsp/upload.jsp"));
      const file = upload[1].body.get("file");
      // A hostile or malformed declaration falls back to inference, it never
      // reaches the request headers.
      assert.equal(file.type, "text/plain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves nested historical quotes without treating them as duplicate reply quotes", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("nested reply must not use direct init"); };
    const quote = '<blockquote class="ReferenceQuote">forwarded<blockquote class="ReferenceQuote"><div data-mail-block="signature">Historical signature</div></blockquote></blockquote>';
    const initializedContent = '<div>Unmarked server signature</div>' + quote;
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/mail.jsp")) {
        return jsonResponse({ code: "S_OK", var: { id: "compose-nested-reply", isHtml: true, content: initializedContent } });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    await session.sendMail({
      replyTo: "2:original-api-mid",
      to: ["sender@example.test"],
      subject: "转发：原主题",
      html: "<p>Forward note</p>",
    });

    const [, deliverOptions] = fetchCalls[1];
    const payload = JSON.parse(deliverOptions.body);
    assert.doesNotMatch(payload.attrs.content, /Unmarked server signature/);
    assert.equal(payload.attrs.content.includes(quote), true);
    assert.equal((payload.attrs.content.match(/ReferenceQuote/g) || []).length, 2);
  });

  for (const { subject, editorIncludesQuote } of [
    { subject: "Re: Original subject", editorIncludesQuote: false },
    { subject: "Fwd: Original subject", editorIncludesQuote: true },
  ]) {
    it(`delivers the approved signature and one complete server quote for ${subject}`, async () => {
      const session = makeSession();
      const approvedSignature = '<div data-mail-block="signature"><p>Approved local signature</p></div>';
      const serverSignature = '<div><p>Unmarked server signature</p></div>';
      const quote = '<blockquote class="ReferenceQuote"><p>Original message</p><blockquote class="ReferenceQuote"><div data-mail-block="signature">Historical signature</div></blockquote></blockquote>';
      fetchImplementation = async (url) => {
        if (url.includes("/XT5/jsp/mail.jsp")) {
          return jsonResponse({
            code: "S_OK",
            var: { id: "compose-signed-reply", isHtml: true, content: serverSignature + quote },
          });
        }
        return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
      };

      await session.sendMail({
        replyTo: "2:original-api-mid",
        to: ["sender@example.test"],
        subject,
        html: "<p>New message</p>" + approvedSignature + (editorIncludesQuote ? quote : ""),
      });

      const deliver = fetchCalls.find(([url]) => url.includes("/common/mbox/compose.jsp"));
      assert.ok(deliver);
      const { content } = JSON.parse(deliver[1].body).attrs;
      assert.equal(content.split(approvedSignature).length - 1, 1);
      assert.equal(content.split(quote).length - 1, 1);
      assert.equal((content.match(/ReferenceQuote/g) || []).length, 2);
      assert.ok(content.indexOf(approvedSignature) < content.indexOf(quote));
      assert.doesNotMatch(content, /Unmarked server signature/);
    });
  }

  it("refreshes and retries reply initialization after a followed login HTML response", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    let refreshCalls = 0;
    session._safeRefresh = async () => {
      refreshCalls++;
      return { sid: "fresh-sid", cookieString: "coremail_sid=fresh-sid", auth: null };
    };
    let requestNumber = 0;
    fetchImplementation = async (url) => {
      requestNumber++;
      if (requestNumber === 1) return htmlResponse(200);
      if (url.includes("/XT5/jsp/mail.jsp")) {
        return jsonResponse({ code: "S_OK", var: { id: "compose-reply", isHtml: true, content: '<div class="signature">sig</div><blockquote class="ReferenceQuote">quoted</blockquote>' } });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    const result = await session.sendMail({
      replyTo: "2:original-api-mid",
      to: ["sender@example.test"],
      subject: "Re: Original subject",
      html: "<p>Threaded reply</p>",
    });

    assert.equal(result.composeId, "compose-reply");
    assert.equal(refreshCalls, 1);
    const retriedUrl = new URL(fetchCalls[1][0]);
    assert.equal(retriedUrl.searchParams.get("sid"), "fresh-sid");
    assert.equal(fetchCalls[1][1].headers.Cookie, "coremail_sid=fresh-sid");
  });

  it("accepts a valid JSP JSON payload even when Coremail labels it text/html", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    session._safeRefresh = async () => {
      throw new Error("valid JSON must not trigger an auth refresh");
    };
    fetchImplementation = async (url) => {
      if (url.includes("/XT5/jsp/mail.jsp")) {
        return jsonResponse(
          { code: "S_OK", var: { id: "compose-reply", isHtml: true, content: '<div class="signature">sig</div><blockquote class="ReferenceQuote">quoted</blockquote>' } },
          { contentType: "text/html; charset=UTF-8" },
        );
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    const result = await session.sendMail({
      replyTo: "2:original-api-mid",
      to: ["sender@example.test"],
      subject: "Re: Original subject",
      html: "<p>Threaded reply</p>",
    });

    assert.equal(result.composeId, "compose-reply");
  });

  it("refreshes and retries reply initialization after a JSON auth failure", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    let refreshCalls = 0;
    session._safeRefresh = async () => {
      refreshCalls++;
      return { sid: "fresh-sid", cookieString: "coremail_sid=fresh-sid", auth: null };
    };
    let requestNumber = 0;
    fetchImplementation = async (url) => {
      requestNumber++;
      if (requestNumber === 1) return jsonResponse({ code: "FA_SESSION_EXPIRED" });
      if (url.includes("/XT5/jsp/mail.jsp")) {
        return jsonResponse({ code: "S_OK", var: { id: "compose-reply", isHtml: true, content: '<div class="signature">sig</div><blockquote class="ReferenceQuote">quoted</blockquote>' } });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    const result = await session.sendMail({
      replyTo: "2:original-api-mid",
      to: ["sender@example.test"],
      subject: "Re: Original subject",
      html: "<p>Threaded reply</p>",
    });

    assert.equal(result.composeId, "compose-reply");
    assert.equal(refreshCalls, 1);
    assert.equal(new URL(fetchCalls[1][0]).searchParams.get("sid"), "fresh-sid");
  });

  it("does not retry the final delivery POST after HTTP authentication failure", async () => {
    const session = makeSession();
    session._jsonCall = async () => ({ code: "S_OK", var: "compose-direct" });
    const refresh = mock.method(session, "_safeRefresh", async () => { throw new Error("unexpected refresh"); });
    fetchImplementation = async () => jsonResponse({}, { status: 401 });

    await assert.rejects(() => session.sendMail({
      to: ["recipient@example.test"],
      subject: "New topic",
      html: "<p>New message</p>",
    }), /Session expired: context=sendMail:deliver/);

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0][1].redirect, "error");
    assert.equal(refresh.mock.callCount(), 0);
  });

  it("does not retry the recall POST after a login page", async () => {
    const session = makeSession();
    const refresh = mock.method(session, "_safeRefresh", async () => { throw new Error("unexpected refresh"); });
    fetchImplementation = async () => htmlResponse(200);

    await assert.rejects(() => session.recallMessage("1:fixture-mid"), /Session expired: context=recallMessage/);

    assert.equal(fetchCalls.length, 1);
    assert.equal(new URL(fetchCalls[0][0]).searchParams.get("func"), "mbox:recallMessage2");
    assert.deepEqual(JSON.parse(fetchCalls[0][1].body), { mid: "fixture-mid", mboxa: "" });
    assert.equal(fetchCalls[0][1].redirect, "error");
    assert.equal(refresh.mock.callCount(), 0);
  });

  it("refreshes and retries direct compose initialization after followed login HTML", async () => {
    const session = makeSession();
    let refreshCalls = 0;
    session._safeRefresh = async () => {
      refreshCalls++;
      return { sid: "fresh-sid", cookieString: "coremail_sid=fresh-sid", auth: null };
    };
    let requestNumber = 0;
    fetchImplementation = async (url) => {
      requestNumber++;
      if (requestNumber === 1) return htmlResponse(200);
      if (url.includes("/s/json")) {
        return jsonResponse({ code: "S_OK", var: "compose-direct" });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    const result = await session.sendMail({
      to: ["recipient@example.test"],
      subject: "New topic",
      html: "<p>New message</p>",
    });

    assert.equal(result.composeId, "compose-direct");
    assert.equal(refreshCalls, 1);
    assert.equal(new URL(fetchCalls[1][0]).searchParams.get("sid"), "fresh-sid");
    assert.equal(fetchCalls[1][1].headers.Cookie, "coremail_sid=fresh-sid");
    assert.match(fetchCalls[1][1].headers.Referer, /sid=fresh-sid$/);
  });

  it("refreshes and retries direct compose initialization after HTTP auth failure", async () => {
    const session = makeSession();
    session._safeRefresh = async () => ({
      sid: "fresh-sid",
      cookieString: "coremail_sid=fresh-sid",
      auth: null,
    });
    let requestNumber = 0;
    fetchImplementation = async (url) => {
      requestNumber++;
      if (requestNumber === 1) return jsonResponse({}, { status: 401 });
      if (url.includes("/s/json")) {
        return jsonResponse({ code: "S_OK", var: "compose-direct" });
      }
      return jsonResponse({ code: "S_OK", savedSent: { mid: "sent-mid" } });
    };

    const result = await session.sendMail({
      to: ["recipient@example.test"],
      subject: "New topic",
      html: "<p>New message</p>",
    });

    assert.equal(result.composeId, "compose-direct");
    assert.equal(new URL(fetchCalls[1][0]).searchParams.get("sid"), "fresh-sid");
  });

  it("surfaces a non-auth HTML server error without refreshing the session", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    let refreshCalls = 0;
    session._safeRefresh = async () => {
      refreshCalls++;
      return { sid: "fresh-sid", cookieString: "coremail_sid=fresh-sid", auth: null };
    };
    fetchImplementation = async () => htmlResponse(500, {
      body: "<html><h1>Bad Gateway</h1></html>",
      url: "https://example.test/coremail/XT5/jsp/mail.jsp?func=getInitCompose",
    });

    await assert.rejects(
      () => session.sendMail({
        replyTo: "2:original-api-mid",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /sendMail:replyInit.*returned non-JSON HTML \(HTTP 500\)/,
    );
    assert.equal(refreshCalls, 0);
    assert.equal(fetchCalls.length, 1);
  });

  it("retries a login response only once and then fails closed", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    let refreshCalls = 0;
    session._safeRefresh = async () => {
      refreshCalls++;
      return { sid: "fresh-sid", cookieString: "coremail_sid=fresh-sid", auth: null };
    };
    fetchImplementation = async () => htmlResponse(200);

    await assert.rejects(
      () => session.sendMail({
        replyTo: "2:original-api-mid",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /Session expired: context=sendMail:replyInit/,
    );
    assert.equal(refreshCalls, 1);
    assert.equal(fetchCalls.length, 2);
  });

  it("rejects an empty reply target before making a request", async () => {
    const session = makeSession();

    await assert.rejects(
      () => session.sendMail({
        replyTo: "  ",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /sendMail: replyTo must be a non-empty Coremail api_mid/,
    );
    assert.equal(fetchCalls.length, 0);
  });

  it("rejects an explicitly null reply target instead of degrading to direct send", async () => {
    const session = makeSession();

    await assert.rejects(
      () => session.sendMail({
        replyTo: null,
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /sendMail: replyTo must be a non-empty Coremail api_mid/,
    );
    assert.equal(fetchCalls.length, 0);
  });

  it("stops when Coremail cannot initialize the reply compose", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    fetchImplementation = async () => jsonResponse({ code: "FA_INVALID_MID" });

    await assert.rejects(
      () => session.sendMail({
        replyTo: "2:missing-api-mid",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /sendMail: reply compose init failed: FA_INVALID_MID/,
    );
    assert.equal(fetchCalls.length, 1, "must not deliver after reply initialization fails");
  });

  it("reports a missing compose ID instead of echoing S_OK", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    fetchImplementation = async () => jsonResponse({ code: "S_OK", var: {} });

    await assert.rejects(
      () => session.sendMail({
        replyTo: "2:original-api-mid",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /sendMail: reply compose init failed: missing compose id/,
    );
    assert.equal(fetchCalls.length, 1, "must not deliver without a compose ID");
  });

  it("refuses to deliver when Coremail reply initialization has no content", async () => {
    const session = makeSession();
    session._jsonCall = async () => { throw new Error("reply must not use direct init"); };
    fetchImplementation = async () => jsonResponse({ code: "S_OK", var: {
      id: "compose-reply",
      isHtml: true,
      content: "",
    } });

    await assert.rejects(
      () => session.sendMail({
        replyTo: "2:original-api-mid",
        to: ["sender@example.test"],
        subject: "Re: Original subject",
        html: "<p>Reply</p>",
      }),
      /reply_init_content_missing/,
    );
    assert.equal(fetchCalls.length, 1, "must not deliver without initialized reply content");
  });
});
