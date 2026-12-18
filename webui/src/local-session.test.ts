import { afterEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  createLocalSessionRecovery,
  extractBootstrapNonce,
  installLocalSessionRecovery,
  subscribeMutationDataVersion,
} from "./local-session";

const BOOTSTRAP = "/api/local-session/bootstrap";
const KNOWLEDGE = "/api/workspace/knowledge";

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function htmlResponse(html: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => html,
  } as unknown as Response;
}

function sessionRequired() {
  return jsonResponse({
    code: "LOCAL_SESSION_REQUIRED",
    message: "A valid local session is required",
    request_id: "req_stale",
    retryable: false,
  }, 401);
}

function startupPage(nonce: string) {
  return htmlResponse(`<!doctype html><html><head><meta name="zymail-bootstrap-nonce" content="${nonce}"></head><body></body></html>`);
}

function setDocumentNonce(nonce: string | null) {
  document.head.innerHTML = nonce === null ? "" : `<meta name="zymail-bootstrap-nonce" content="${nonce}">`;
}

afterEach(() => {
  setDocumentNonce(null);
});

test("reads a startup nonce from either attribute order", () => {
  expect(extractBootstrapNonce('<meta name="zymail-bootstrap-nonce" content="abc123">')).toBe("abc123");
  expect(extractBootstrapNonce('<meta content="abc123" name="zymail-bootstrap-nonce">')).toBe("abc123");
  expect(extractBootstrapNonce('<meta name="other" content="abc123">')).toBeNull();
});

test("keeps the first request behind the startup nonce exchange", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  let releaseBootstrap: (() => void) | null = null;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) {
      await new Promise<void>((resolve) => { releaseBootstrap = resolve; });
      return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    }
    return jsonResponse({ data: [] });
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);

  const bootstrap = recovery.ensure();
  const request = recovery.request(KNOWLEDGE);
  await Promise.resolve();
  expect(calls).toEqual([BOOTSTRAP]);

  releaseBootstrap!();
  expect(await bootstrap).toBe(true);
  expect((await request).status).toBe(200);
  expect(calls).toEqual([BOOTSTRAP, KNOWLEDGE]);
});

test("re-exchanges a fresh nonce and replays the request once the service restarted", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  let knowledgeCalls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    if (url === "/") return startupPage("nonce-after-restart");
    knowledgeCalls += 1;
    return knowledgeCalls === 1 ? sessionRequired() : jsonResponse({ data: [{ entry_id: "kn_1" }] });
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);

  const response = await recovery.request(KNOWLEDGE);

  expect(response.status).toBe(200);
  expect(calls).toEqual([BOOTSTRAP, KNOWLEDGE, "/", BOOTSTRAP, KNOWLEDGE]);
  const bootstrapPayloads = fetchMock.mock.calls
    .filter(([input]) => String(input) === BOOTSTRAP)
    .map(([, init]) => String((init as RequestInit | undefined)?.body ?? ""));
  expect(bootstrapPayloads).toEqual([
    JSON.stringify({ nonce: "nonce-initial" }),
    JSON.stringify({ nonce: "nonce-after-restart" }),
  ]);
  expect(document.querySelector('meta[name="zymail-bootstrap-nonce"]')).toBeNull();
});

test("falls back to a fresh startup page when the document nonce was already consumed", async () => {
  setDocumentNonce("nonce-consumed");
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) {
      const nonce = JSON.parse(String(init?.body ?? "{}")).nonce;
      return nonce === "nonce-consumed"
        ? jsonResponse({ code: "INVALID_BOOTSTRAP_NONCE", message: "Bootstrap nonce is invalid or already consumed", request_id: "req_stale" }, 401)
        : jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    }
    if (url === "/") return startupPage("nonce-fresh");
    return jsonResponse({ data: [] });
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);

  expect(await recovery.ensure()).toBe(true);

  expect(calls).toEqual([BOOTSTRAP, "/", BOOTSTRAP]);
  expect(document.querySelector('meta[name="zymail-bootstrap-nonce"]')).toBeNull();
});

test("replays a rejected request at most once and then surfaces the server error", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    if (url === "/") return startupPage("nonce-after-restart");
    return sessionRequired();
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);

  const response = await recovery.request(KNOWLEDGE);

  expect(response.status).toBe(401);
  expect(calls).toEqual([BOOTSTRAP, KNOWLEDGE, "/", BOOTSTRAP, KNOWLEDGE]);
});

test("shares a single exchange between concurrent rejected requests", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  let rejectNext = 2;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    if (url === "/") return startupPage("nonce-after-restart");
    if (rejectNext > 0) {
      rejectNext -= 1;
      return sessionRequired();
    }
    return jsonResponse({ data: [] });
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);
  await recovery.ensure();

  const [first, second] = await Promise.all([
    recovery.request(KNOWLEDGE),
    recovery.request(KNOWLEDGE),
  ]);

  expect([first.status, second.status]).toEqual([200, 200]);
  expect(calls.filter((url) => url === "/")).toHaveLength(1);
  expect(calls.filter((url) => url === BOOTSTRAP)).toHaveLength(2);
  expect(calls.filter((url) => url === KNOWLEDGE)).toHaveLength(4);
});

test("surfaces the original error and stops probing when no startup nonce is available", async () => {
  setDocumentNonce(null);
  let clock = 0;
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === "/") return htmlResponse("<!doctype html><html><head></head><body></body></html>");
    return sessionRequired();
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch, { now: () => clock });

  const first = await recovery.request(KNOWLEDGE);
  clock += 100;
  const second = await recovery.request(KNOWLEDGE);

  expect([first.status, second.status]).toEqual([401, 401]);
  expect(calls.filter((url) => url === "/")).toHaveLength(1);
  expect(calls.filter((url) => url === BOOTSTRAP)).toHaveLength(0);

  clock += 2000;
  await recovery.request(KNOWLEDGE);
  expect(calls.filter((url) => url === "/")).toHaveLength(2);
});

test("does not replay a non-session failure or a streamed body", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === BOOTSTRAP) return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
    return jsonResponse({ code: "REVISION_CONFLICT", message: "知识已更新", request_id: "req_conflict" }, 409);
  });
  const recovery = createLocalSessionRecovery(fetchMock as typeof fetch);

  expect((await recovery.request(KNOWLEDGE)).status).toBe(409);
  expect(calls.filter((url) => url === "/")).toHaveLength(0);

  const streamMock = vi.fn(async (input: RequestInfo | URL) => (
    String(input) === BOOTSTRAP
      ? jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" })
      : sessionRequired()
  ));
  setDocumentNonce("nonce-initial");
  const streamRecovery = createLocalSessionRecovery(streamMock as typeof fetch);
  const body = new ReadableStream();
  expect((await streamRecovery.request(KNOWLEDGE, { method: "POST", body })).status).toBe(401);
  expect(streamMock.mock.calls.filter(([input]) => String(input) === "/")).toHaveLength(0);
});

test("installs the session lifecycle on the fetch used by the app and restores it on dispose", async () => {
  setDocumentNonce("nonce-initial");
  const calls: string[] = [];
  const target = {
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === BOOTSTRAP) return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
      return jsonResponse({ data: [] });
    }) as unknown as typeof fetch,
  };
  const original = target.fetch;

  const dispose = installLocalSessionRecovery({ target });
  expect(target.fetch).not.toBe(original);
  await vi.waitFor(() => expect(calls).toEqual([BOOTSTRAP]));

  expect((await target.fetch(KNOWLEDGE)).status).toBe(200);
  expect(calls).toEqual([BOOTSTRAP, KNOWLEDGE]);
  expect(document.querySelector('meta[name="zymail-bootstrap-nonce"]')).toBeNull();

  dispose();
  expect(target.fetch).toBe(original);
});

test("the app entry point installs the session lifecycle before it renders", () => {
  const entry = readFileSync(resolve(process.cwd(), "webui/src/main.tsx"), "utf8");

  expect(entry).toContain("installLocalSessionRecovery();");
  expect(entry.indexOf("installLocalSessionRecovery();")).toBeLessThan(entry.indexOf("createRoot("));
});

test("notifies mutation dataVersion listeners with both version and beforeVersion headers", async () => {
  setDocumentNonce("nonce-initial");
  const received: Array<[number, number | undefined]> = [];
  const unsubscribe = subscribeMutationDataVersion((version, beforeVersion) => {
    received.push([version, beforeVersion]);
  });

  const target = {
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === BOOTSTRAP) {
        return jsonResponse({ authenticated: true, expires_at: "2026-09-23T00:00:00.000Z", request_id: "req_bootstrap" });
      }
      if (url === "/api/emails/1/triage") {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "x-zymail-data-version": "13",
            "x-zymail-data-version-before": "10",
          }),
          json: async () => ({ success: true }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "x-zymail-data-version": "14",
        }),
        json: async () => ({ success: true }),
      } as unknown as Response;
    }) as unknown as typeof fetch,
  };

  const dispose = installLocalSessionRecovery({ target });
  try {
    await target.fetch("/api/emails/1/triage", { method: "PATCH" });
    await target.fetch("/api/emails/1/read", { method: "PATCH" });
    // GET requests must never trigger mutation dataVersion notifications
    await target.fetch("/api/emails/1", { method: "GET" });
  } finally {
    unsubscribe();
    dispose();
  }

  expect(received).toEqual([
    [13, 10],
    [14, undefined],
  ]);
});
