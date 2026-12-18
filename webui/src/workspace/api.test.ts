import { expect, test, vi } from "vitest";

import { createWorkspaceApi } from "./api";

const REQUEST_ID = "req_abcdefghijklmnopqrstuvwxyz";

function response(body: unknown, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body } as Response;
}

test("the retired workspace search helper is gone rather than left pointing at a dead route", () => {
  // T27 retired `/api/workspace/search`. A client helper that still built that
  // URL would look fine in review and fail at runtime, so the absence is the
  // assertion: nothing in the WebUI may reach the old surface.
  const fetchMock = vi.fn();
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  expect(Object.hasOwn(api, "search")).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("serializes global mail search to the bounded email endpoint", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [], search: { mode: "like", degraded: true } }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const controller = new AbortController();

  await api.mailSearch({
    keyword: "预算 调整",
    direction: "all",
    level: "P1",
    read_status: "unread",
    triage_state: "open",
    has_attachment: "true",
    since: "2026-09-01",
    until: "2026-09-14",
    sender: "alice@example.com",
    page: 2,
    limit: 30,
    sort: "relevance",
  }, controller.signal);

  const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(path).toContain("/api/emails?");
  expect(new URL(path, "http://localhost").searchParams.get("keyword")).toBe("预算 调整");
  expect(decodeURIComponent(path)).toContain("direction=all");
  expect(decodeURIComponent(path)).toContain("sender=alice@example.com");
  expect(init).toEqual(expect.objectContaining({
    signal: controller.signal,
    credentials: "same-origin",
    cache: "no-store",
  }));
});

test("turns flat API errors into a stable typed error", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ code: "VERSION_CONFLICT", message: "知识已更新", request_id: REQUEST_ID, retryable: false, details: { current_version: 4 } }, { ok: false, status: 409 }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await expect(api.knowledgeSummary("kn_abcdefghijklmnopqrstuvwxyz")).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
    status: 409,
    requestId: REQUEST_ID,
    retryable: false,
    details: { current_version: 4 },
  });
});

test("reads a knowledge summary through the V2 read route, naming the local scope", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 2, items: [], returned_chars: 0 }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const controller = new AbortController();

  await api.knowledgeSummary("kn_abcdefghijklmnopqrstuvwxyz", controller.signal);

  const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  // Not `/api/workspace/knowledge/{id}`. That was the V1 single-entry route;
  // the summary now costs one read item rather than a whole entry payload.
  expect(path).toBe("/api/knowledge/read");
  expect(init).toEqual(expect.objectContaining({
    method: "POST",
    signal: controller.signal,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
  }));
  expect(JSON.parse(String(init.body))).toEqual({
    scope_id: "personal",
    items: [{ entry_id: "kn_abcdefghijklmnopqrstuvwxyz", view: "summary" }],
  });
});

test("searches knowledge by POST, defaulting an empty box to a browse rather than a recall", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 2, items: [], next_cursor: null }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  // No status asked for means no status sent. The client must not invent a
  // filter the caller did not name -- the registry's own default is
  // `["active"]`, and restating it here would freeze that default into the UI.
  await api.knowledgeSearch({ limit: 50 });
  expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
    scope_id: "personal",
    purpose: "browse",
    limit: 50,
  });

  await api.knowledgeSearch({ query: "部署窗口", purpose: "recall", status: ["active", "draft"], kinds: ["rule"], limit: 50, cursor: "cur_two" });
  expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toEqual({
    scope_id: "personal",
    query: "部署窗口",
    purpose: "recall",
    status: ["active", "draft"],
    kinds: ["rule"],
    limit: 50,
    cursor: "cur_two",
  });
});

test("writes knowledge by POST, passing the command through without inventing fields", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 2, results: [], side_effects: {} }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const command = {
    request_id: "req_abcdefghijklmnop",
    scope_id: "personal",
    action: "revise" as const,
    entry_id: "kn_abcdefghijklmnopqrstuvwxyz",
    expected_revision_id: "kr_abcdefghijklmnopqrstuvwxyz",
    patch: { title: "更新后的决策" },
  };

  await api.knowledgeWrite({ commands: [command] });

  const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  // Not `.../analysis-revisions`, which T13 retired to 410. A WebUI still
  // posting there would have had a guaranteed-to-fail save button.
  expect(path).toBe("/api/knowledge/write");
  expect(init).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
  }));
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  // The client does not generate the request id here: a retry has to reuse the
  // one the caller already holds, and inventing a fresh one on every attempt
  // is how a retried write becomes a second write.
  expect(body).toEqual({ commands: [command] });
  expect(body.actor).toBeUndefined();
  expect(body.body_markdown).toBeUndefined();
});

test("reads an operation receipt by GET, because a receipt lookup repairs nothing", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 2, operation_id: "op_abcdefghij" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const controller = new AbortController();

  await api.knowledgeOperation("op_abcdefghij", controller.signal);

  const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(path).toBe("/api/operations/op_abcdefghij");
  expect(init?.method).toBeUndefined();
  expect(init).toEqual(expect.objectContaining({
    signal: controller.signal,
    credentials: "same-origin",
    cache: "no-store",
  }));
});

test("loads mail draft lists, details, revisions, and events with encoded paths and cursors", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ data: [], next_after: null }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.mailDrafts({ status: "awaiting_confirmation", page_size: 7, after: "dr_cursor" });
  expect(fetchMock.mock.calls[0][0]).toBe("/api/mail-drafts?status=awaiting_confirmation&page_size=7&after=dr_cursor");

  await api.mailDraft("dr/with-slash");
  expect(fetchMock.mock.calls[1][0]).toBe("/api/mail-drafts/dr%2Fwith-slash");

  await api.mailDraftRevision("dv/with-slash");
  expect(fetchMock.mock.calls[2][0]).toBe("/api/mail-drafts/revisions/dv%2Fwith-slash");

  await api.mailDraftEvents("dr/with-slash", { page_size: 3, after: "de/cursor" });
  expect(fetchMock.mock.calls[3][0]).toBe("/api/mail-drafts/dr%2Fwith-slash/events?page_size=3&after=de%2Fcursor");
  for (const [, init] of fetchMock.mock.calls) {
    expect(init).toEqual(expect.objectContaining({ credentials: "same-origin", cache: "no-store" }));
  }
});

test("lists office email templates and renders Markdown through protected WebUI routes", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(response({ schema_version: 1, templates: [], capabilities: {} }))
    .mockResolvedValueOnce(response({ schema_version: 1, template_id: "bank-office", format: "markdown", html: "<p>正文</p>" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.emailTemplates();
  expect(fetchMock.mock.calls[0][0]).toBe("/api/email-templates");

  await api.renderEmailTemplate({
    template_id: "bank-office",
    source: "# 标题",
    source_format: "markdown",
  });
  const [path, init] = fetchMock.mock.calls[1] as [string, RequestInit];
  expect(path).toBe("/api/email-templates/render");
  expect(init).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
  }));
  expect(JSON.parse(String(init.body))).toEqual({
    template_id: "bank-office",
    source: "# 标题",
    source_format: "markdown",
  });
});

test("creates and revises mail drafts with local request ids and protected JSON mutations", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ request_id: REQUEST_ID }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const createInput = {
    to: ["recipient@example.test"],
    cc: [],
    bcc: ["audit@example.test"],
    subject: "审批邮件",
    html_body: "<p>请审批。</p>",
    mode: "new" as const,
    attachments: ["rs_attachment"],
  };

  await api.createMailDraft(createInput);
  const [createPath, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(createPath).toBe("/api/mail-drafts");
  expect(createInit).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
  }));
  const createBody = JSON.parse(String(createInit.body)) as Record<string, unknown>;
  expect(createBody).toEqual({
    request_id: expect.stringMatching(/^req_[a-z2-7]{26}$/),
    to: createInput.to,
    cc: createInput.cc,
    bcc: createInput.bcc,
    subject: createInput.subject,
    html_body: createInput.html_body,
    mode: createInput.mode,
    attachments: createInput.attachments,
  });
  expect(createBody.actor).toBeUndefined();

  await api.reviseMailDraft("dr/draft", {
    ...createInput,
    expected_revision_id: "dv_previous",
    subject: "审批邮件（更新）",
  });
  const [revisePath, reviseInit] = fetchMock.mock.calls[1] as [string, RequestInit];
  expect(revisePath).toBe("/api/mail-drafts/dr%2Fdraft/revisions");
  expect(reviseInit).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
  }));
  const reviseBody = JSON.parse(String(reviseInit.body)) as Record<string, unknown>;
  expect(reviseBody).toEqual({
    request_id: expect.stringMatching(/^req_[a-z2-7]{26}$/),
    expected_revision_id: "dv_previous",
    to: createInput.to,
    cc: createInput.cc,
    bcc: createInput.bcc,
    subject: "审批邮件（更新）",
    html_body: createInput.html_body,
    mode: createInput.mode,
    attachments: createInput.attachments,
  });
  expect(reviseBody.actor).toBeUndefined();
});

test("previews and sends a mail draft through protected JSON endpoints without retaining the approval token", async () => {
  const approvalToken = "zat_v1_transient_approval_token";
  const previewValue = {
    draft_id: "dr_draft",
    status: "awaiting_confirmation" as const,
    revision_id: "dv_revision",
    content_hash: `sha256:${"a".repeat(64)}`,
    content_digest: "digest",
    approval_token: approvalToken,
    expires_at: "2026-09-05T10:00:00.000Z",
    approval_expires_at: "2026-09-05T10:00:00.000Z",
    force_required: false,
    preview: {
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "预览主题",
      html: "<p>预览正文</p>",
      attachments: [],
      mode: "new" as const,
    },
  };
  const deliveryValue = {
    draft_id: "dr_draft",
    revision_id: "dv_revision",
    status: "sent_unverified" as const,
    sent_api_mid: "mid_sent",
    sent_rfc_message_id: null,
    last_error_code: "DRAFT_DELIVERY_VERIFY_FAILED",
    verification: { ok: false, attempts: 1, failures: ["readback_failed"] },
    attachment_materialization: { status: "ready" as const, total: 0, materialized: 0, pending_count: 0, error_count: 0 },
  };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(response(previewValue))
    .mockResolvedValueOnce(response(deliveryValue));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  const preview = await api.previewMailDraft("dr/draft", { ttl_ms: 60_000 });
  expect(preview).toEqual(previewValue);
  const [previewPath, previewInit] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(previewPath).toBe("/api/mail-drafts/dr%2Fdraft/preview");
  expect(previewInit).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
    body: JSON.stringify({ ttl_ms: 60_000 }),
  }));

  const delivery = await api.sendMailDraft("dr/draft", { approval_token: approvalToken });
  expect(delivery).toEqual(deliveryValue);
  const [sendPath, sendInit] = fetchMock.mock.calls[1] as [string, RequestInit];
  expect(sendPath).toBe("/api/mail-drafts/dr%2Fdraft/send");
  expect(sendInit).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
    body: JSON.stringify({ approval_token: approvalToken }),
  }));
  expect(globalThis.localStorage?.length ?? 0).toBe(0);
  expect(globalThis.sessionStorage?.length ?? 0).toBe(0);
  expect(Reflect.ownKeys(api)).not.toContain("approval_token");
});

test("maps mail draft API errors through the shared typed error contract", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({
    code: "APPROVAL_CONTENT_MISMATCH",
    message: "草稿内容已变化",
    request_id: REQUEST_ID,
    retryable: false,
    details: { revision_id: "dv_current" },
  }, { ok: false, status: 409 }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await expect(api.sendMailDraft("dr_draft", { approval_token: "zat_v1_invalid" })).rejects.toMatchObject({
    code: "APPROVAL_CONTENT_MISMATCH",
    status: 409,
    requestId: REQUEST_ID,
    retryable: false,
    details: { revision_id: "dv_current" },
  });
});
