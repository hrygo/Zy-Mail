import { expect, test, vi } from "vitest";

import { createWorkspaceApi } from "./api";

function response(body: unknown, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body } as Response;
}

test("human compose API serializes saved content without agent or thread fields", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ compose_id: "hc_abcdefghijklmnopqrstuvwxyz234567" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.createHumanCompose({ to: ["alice@example.test"], subject: "主题", html_body: "<p>正文</p>" });
  await api.updateHumanCompose("hc_abcdefghijklmnopqrstuvwxyz234567", {
    expected_version: 1,
    to: ["alice@example.test"],
    cc: [],
    bcc: [],
    subject: "新主题",
    html_body: "<p>新正文</p>",
  });
  await api.sendHumanCompose("hc_abcdefghijklmnopqrstuvwxyz234567", { expected_version: 2 });

  const createBody = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as Record<string, unknown>;
  const updateBody = JSON.parse(String(fetchMock.mock.calls[1][1].body)) as Record<string, unknown>;
  const sendBody = JSON.parse(String(fetchMock.mock.calls[2][1].body)) as Record<string, unknown>;
  expect(createBody).not.toHaveProperty("approval_token");
  expect(createBody).not.toHaveProperty("reply_to_api_mid");
  expect(updateBody).toMatchObject({ expected_version: 1, subject: "新主题" });
  expect(sendBody).toEqual({ expected_version: 2, request_id: expect.stringMatching(/^req_[a-z2-7]{26}$/) });
  expect(sendBody).not.toHaveProperty("html_body");
});

test("creates targeted human compose sessions with intent metadata and no Coremail target fields", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ compose_id: "hc_abcdefghijklmnopqrstuvwxyz234567" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.createHumanCompose({ mode: "reply", reply_scope: "all", source_email_id: 42 });

  const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as Record<string, unknown>;
  expect(body).toMatchObject({ mode: "reply", reply_scope: "all", source_email_id: 42 });
  expect(body).not.toHaveProperty("reply_to_api_mid");
  expect(body).not.toHaveProperty("reply_target_rfc_message_id");
  expect(body).not.toHaveProperty("approval_token");
});

test("searches local contacts through a no-store read endpoint", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 1, query: "示例联系人", candidates: [], total: 0, request_id: "req_contact" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.contacts("示例联系人", 12);

  expect(fetchMock).toHaveBeenCalledWith(
    "/api/contacts?query=%E7%A4%BA%E4%BE%8B%E8%81%94%E7%B3%BB%E4%BA%BA&limit=12",
    expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
  );
});

test("forwards selected recipient context emails on zero-query contact recommendations", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_zero" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);

  await api.contacts("", 8, undefined, ["alice@example.test", "bob@example.test"]);

  expect(fetchMock).toHaveBeenCalledWith(
    "/api/contacts?limit=8&context=alice%40example.test%2Cbob%40example.test",
    expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
  );
});

test("keeps the decoded contact context within the 2000-character CSV limit", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 1, query: "联系人", candidates: [], total: 0, request_id: "req_contact" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const makeAddress = (index: number, length: number) => {
    const suffix = `${index}@${"d".repeat(46)}.example.test`;
    return `${"a".repeat(length - suffix.length)}${suffix}`;
  };
  const prefix = Array.from({ length: 18 }, (_, index) => makeAddress(index, 106));
  const fits = makeAddress(19, 74);

  await api.contacts("联系人", 12, undefined, [...prefix, makeAddress(18, 75), fits]);

  const params = new URL(fetchMock.mock.calls[0][0], "http://localhost").searchParams;
  expect(params.get("query")).toBe("联系人");
  expect(params.get("context")).toHaveLength(2000);
  expect(params.get("context")?.split(",")).toEqual([...prefix, fits]);
});

test("sends at most 20 context email addresses for contact recommendations", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_zero" }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const recipients = Array.from({ length: 21 }, (_, index) => `contact${index}@example.test`);

  await api.contacts("", 8, undefined, recipients);

  const params = new URL(fetchMock.mock.calls[0][0], "http://localhost").searchParams;
  expect(params.get("context")?.split(",")).toEqual(recipients.slice(0, 20));
});

test("human compose attachment upload keeps binary content and opaque URL metadata", async () => {
  const fetchMock = vi.fn().mockResolvedValue(response({ compose_id: "hc_abcdefghijklmnopqrstuvwxyz234567", version: 2 }));
  const api = createWorkspaceApi(fetchMock as typeof fetch);
  const file = new File(["attachment"], "说明.txt", { type: "text/plain" });

  await api.uploadHumanComposeAttachment("hc_abcdefghijklmnopqrstuvwxyz234567", file, 1);

  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toContain("/api/compose-sessions/hc_abcdefghijklmnopqrstuvwxyz234567/attachments?");
  expect(url).toContain("filename=%E8%AF%B4%E6%98%8E.txt");
  expect(url).toContain("media_type=text%2Fplain");
  expect(init).toEqual(expect.objectContaining({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/octet-stream", "x-zymail-ui": "1" },
    body: file,
  }));
});
