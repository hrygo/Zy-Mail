import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../App";

const requestId = "req_recall-fixture";
const url = `/api/mail-recall-approvals/${requestId}`;
const previewHash = `sha256:${"a".repeat(64)}`;

const pending = {
  approval_request_id: requestId,
  status: "pending",
  actionable: true,
  binding_current: true,
  expired: false,
  expires_at: "2099-01-01T00:00:00Z",
  preview_hash: previewHash,
  email_id: 108,
  server_mid: "fixture-mid",
  mboxa: "Archive/Sent",
  preview: {
    email_id: 108,
    server_mid: "fixture-mid",
    subject: "季度资料 <img src=bad>",
    to: ["a@example.invalid"],
    cc: ["cc@example.invalid"],
    bcc: ["bcc@example.invalid"],
    sent_at: "2026-11-20T12:00:00+08:00",
  },
};

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function open(request: object = pending, actionResult: object = request) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.method === "POST" ? actionResult : request));
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", `/?mail_recall_approval_request_id=${requestId}`);
  const element = document.createElement("div");
  container = element;
  document.body.append(element);
  const app = createRoot(element);
  root = app;
  await act(() => app.render(<App />));
  return { element, fetchMock };
}

test("opens a recall deep link with one protected read and renders bound target text", async () => {
  const { element, fetchMock } = await open();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
    credentials: "same-origin",
    cache: "no-store",
  }));
  expect(fetchMock.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  expect(element.textContent).toContain(pending.preview.subject);
  expect(element.querySelector("img")).toBeNull();
  expect(element.textContent).toContain("a@example.invalid");
  expect(element.textContent).toContain("cc@example.invalid");
  expect(element.textContent).toContain("bcc@example.invalid");
  expect(element.textContent).toContain("108");
  expect(element.textContent).toContain("fixture-mid");
  expect(element.textContent).toContain("Archive/Sent");
  expect(element.querySelector('time[datetime="2026-11-20T12:00:00+08:00"]')).not.toBeNull();
});

test("posts only the shown preview hash on an explicit approval click and returns to chat", async () => {
  const { element, fetchMock } = await open(pending, {
    ...pending, status: "approved", actionable: false, recalled: false,
  });
  await act(() => element.querySelector<HTMLButtonElement>("[data-testid=recall-approve]")?.click());
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenNthCalledWith(2, `${url}/approve`, expect.objectContaining({
    method: "POST",
    headers: { "content-type": "application/json", "x-zymail-ui": "1" },
    body: JSON.stringify({ expected_preview_hash: previewHash }),
  }));
  expect(element.textContent).toContain("回原会话");
  expect(element.textContent).toContain("邮件尚未撤回");
  expect(element.querySelector("[data-testid=recall-approve]")).toBeNull();
});

test("posts an empty rejection request only after an explicit click", async () => {
  const { element, fetchMock } = await open(pending, {
    ...pending, status: "rejected", actionable: false,
  });
  await act(() => element.querySelector<HTMLButtonElement>("[data-testid=recall-reject]")?.click());
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenNthCalledWith(2, `${url}/reject`, expect.objectContaining({
    method: "POST",
    body: "{}",
  }));
  expect(element.textContent).toContain("已拒绝");
  expect(element.querySelector("[data-testid=recall-approve]")).toBeNull();
});

test.each([
  ["目标已变更", { binding_current: false, actionable: false, preview: undefined }],
  ["已过期", { expired: true, actionable: false }],
  ["已过期", { expired: false, expires_at: "2020-01-01T00:00:00Z" }],
  ["已批准", { status: "approved", actionable: false }],
])("shows %s without a write action", async (label, changes) => {
  const { element, fetchMock } = await open({ ...pending, ...changes });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(element.textContent).toContain(label);
  expect(element.querySelector("[data-testid=recall-approve], [data-testid=recall-reject]")).toBeNull();
});

test("a failed action receipt leaves a read-only recovery before permitting another decision", async () => {
  const { element, fetchMock } = await open();
  fetchMock.mockImplementationOnce(async () => Response.error());
  await act(() => element.querySelector<HTMLButtonElement>("[data-testid=recall-approve]")?.click());
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(element.textContent).toContain("无法确认这次操作的结果");
  expect(element.querySelector("[data-testid=recall-approve]")).toBeNull();

  const reload = Array.from(element.querySelectorAll("button")).find((button) => button.textContent === "重新读取");
  await act(() => reload?.click());
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(fetchMock.mock.calls[2][0]).toBe(url);
  expect(fetchMock.mock.calls[2][1]?.method ?? "GET").toBe("GET");
  expect(element.querySelector("[data-testid=recall-approve]")).not.toBeNull();
});

test("renders lockbar with short sha256 fingerprint, single-剩 TTL and two-step boundary note", async () => {
  const expiresAt = new Date(Date.now() + 14 * 60_000 + 30_000).toISOString();
  const { element } = await open({ ...pending, expires_at: expiresAt });
  const lockbar = element.querySelector("[data-testid=mail-recall-approval-lockbar]");
  expect(lockbar).not.toBeNull();
  expect(lockbar?.textContent).toContain("待批准");
  expect(lockbar?.textContent).toContain("sha256:aaaaaaaa…aaaa");
  expect(lockbar?.textContent).not.toContain("sha256:sha256:");
  expect(lockbar?.textContent).toMatch(/有效期 剩 14 分钟/);
  expect(lockbar?.textContent).not.toContain("剩 剩");
  expect(element.querySelector(".mail-recall-review-badge--warning")).not.toBeNull();
  expect(element.querySelector(".mail-recall-review-boundary-note")?.textContent).toContain("实际撤回仍需回到原会话");
});

test.each([
  ["revoked", "已取消批准", "neutral"],
  ["consumed", "批准已使用", "success"],
  ["rejected", "已拒绝", "neutral"],
])("renders semantic %s tone without write actions", async (status, label, tone) => {
  const { element } = await open({ ...pending, status, actionable: false });
  expect(element.textContent).toContain(label);
  expect(element.querySelector(`.mail-recall-review-badge--${tone}`)).not.toBeNull();
  expect(element.querySelector(`.mail-recall-review-status--${tone}`)).not.toBeNull();
  expect(element.querySelector("[data-testid=recall-approve], [data-testid=recall-reject]")).toBeNull();
});

test("supports embedded mode with h2 heading, no return link, and revoke action when approved", async () => {
  const { MailRecallApprovalView } = await import("./MailRecallApprovalView");
  const approved = { ...pending, status: "approved" as const, actionable: false };
  const revoked = { ...pending, status: "revoked" as const, actionable: false };
  const onStatusChanged = vi.fn();
  const api = {
    mailRecallApprovalRequest: vi.fn()
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(revoked),
    approveMailRecallRequest: vi.fn(),
    rejectMailRecallRequest: vi.fn(),
    revokeMailRecallApprovals: vi.fn().mockResolvedValue({ email_id: 108, revoked: 1 }),
  };

  const element = document.createElement("div");
  container = element;
  document.body.append(element);
  root = createRoot(element);
  await act(async () => {
    root?.render(
      <MailRecallApprovalView
        requestId={requestId}
        embedded
        api={api}
        initialDetail={approved}
        onStatusChanged={onStatusChanged}
      />,
    );
    await Promise.resolve();
  });

  expect(element.querySelector('[data-testid="mail-recall-embedded-view"]')).not.toBeNull();
  expect(element.querySelector("main")).toBeNull();
  expect(element.querySelector("h1")).toBeNull();
  expect(element.querySelector("h2")?.textContent).toBe("邮件撤回批准");
  expect(element.textContent).not.toContain("返回工作台");

  const revokeBtn = element.querySelector<HTMLButtonElement>('[data-testid="recall-revoke"]');
  expect(revokeBtn).not.toBeNull();
  await act(async () => {
    revokeBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.revokeMailRecallApprovals).toHaveBeenCalledWith(108);
  expect(api.mailRecallApprovalRequest).toHaveBeenCalledTimes(2);
  expect(onStatusChanged).toHaveBeenCalledWith(revoked);
  expect(element.textContent).toContain("已取消批准");
  expect(element.querySelector('[data-testid="recall-revoke"]')).toBeNull();
});
