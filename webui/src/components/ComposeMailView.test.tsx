import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  ComposeMailView,
  emailTemplateSourceFormat,
  hasForgottenAttachment,
  type ComposeMailApi,
  type HumanComposeLaunch,
} from "./ComposeMailView";
import { draftBackupKey, PENDING_BACKUP_ID } from "../compose-draft-backup";
import { WorkspaceApiError } from "../workspace/api";
import type { EmailTemplateRenderResult, HumanComposeSession, HumanComposeSendResult } from "../workspace/types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");

// Every editor gets a clean browser store. Unmount writes recovery state, and
// restoring the original descriptor alone does not clear that shared state.
beforeEach(() => { installStorage(); });

afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  restoreStorage();
});

/**
 * 每个测试使用独立内存存储，避免草稿指针和恢复副本跨测试泄漏。
 */
function installStorage(): Storage {
  const entries = new Map<string, string>();
  const store: Storage = {
    get length() { return entries.size; },
    clear: () => { entries.clear(); },
    getItem: (key: string) => entries.get(key) ?? null,
    key: (index: number) => [...entries.keys()][index] ?? null,
    removeItem: (key: string) => { entries.delete(key); },
    setItem: (key: string, value: string) => { entries.set(key, String(value)); },
  };
  Object.defineProperty(window, "localStorage", { configurable: true, value: store });
  return store;
}

function restoreStorage(): void {
  if (originalStorage) Object.defineProperty(window, "localStorage", originalStorage);
  else delete (window as unknown as Record<string, unknown>).localStorage;
}

const session: HumanComposeSession = {
  schema_version: 1,
  compose_id: "hc_abcdefghijklmnopqrstuvwxyz234567",
  version: 1,
  status: "editing",
  from: { name: "Zy User", email: "zy@example.test" },
  to: ["alice@example.test"],
  cc: [],
  bcc: [],
  subject: "项目进展",
  html_body: "<p>请查看最新进展。</p>",
  text_body: "请查看最新进展。",
  content_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  intent: { mode: "new", reply_scope: "sender", source: null },
  attachments: [],
  active_send_id: null,
  last_send_id: null,
  sent_api_mid: null,
  sent_rfc_message_id: null,
  last_error_code: null,
  last_error_at: null,
  created_at: "2026-09-13T00:00:00.000Z",
  updated_at: "2026-09-13T00:00:00.000Z",
  sent_at: null,
  discarded_at: null,
};

function createApi(overrides: Partial<ComposeMailApi> = {}): ComposeMailApi {
  return {
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [], total: 0, next: null }),
    humanComposeSession: vi.fn().mockResolvedValue(session),
    contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_contact" }),
    createHumanCompose: vi.fn().mockResolvedValue(session),
    updateHumanCompose: vi.fn().mockImplementation(async (_id, input) => ({ ...session, ...input, version: session.version + 1 })),
    uploadHumanComposeAttachment: vi.fn().mockResolvedValue(session),
    removeHumanComposeAttachment: vi.fn().mockResolvedValue(session),
    sendHumanCompose: vi.fn().mockResolvedValue({
      schema_version: 1,
      compose_id: session.compose_id,
      send_id: "hs_abcdefghijklmnopqrstuvwxyz234567",
      status: "sent_verified",
      server_accepted: true,
      sent_api_mid: "1:sent-mid",
      sent_rfc_message_id: "<sent@example.test>",
      verification: { ok: true, attempts: 1, sent_mid: "1:sent-mid", sent_server_mid: null, failures: [] },
      attachment_materialization: null,
      session: { ...session, status: "sent_verified", version: 3 },
      attempt: null,
    } satisfies HumanComposeSendResult),
    humanComposeSend: vi.fn().mockResolvedValue({} as HumanComposeSendResult),
    verifyHumanComposeSend: vi.fn().mockResolvedValue({} as HumanComposeSendResult),
    discardHumanCompose: vi.fn().mockResolvedValue({ ...session, status: "discarded", version: 2 }),
    ...overrides,
  };
}

async function mount(
  api: ComposeMailApi,
  composeId: string | null = session.compose_id,
  onViewSent?: (session: HumanComposeSession) => void,
  launch?: HumanComposeLaunch,
  undoBufferMs = 0,
  onOpenActions?: (sourceEmailId?: number) => void,
  onExit?: () => void,
  onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void,
  onDeliverySettled?: (result: HumanComposeSendResult) => void,
  onSessionChange?: (session: HumanComposeSession) => void,
) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(<ComposeMailView api={api} composeId={composeId} launch={launch} onViewSent={onViewSent} onDeliverySettled={onDeliverySettled} onSessionChange={onSessionChange} onOpenActions={onOpenActions} undoBufferMs={undoBufferMs} onExit={onExit} onNavigationGuardChange={onNavigationGuardChange} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function input(label: string): HTMLInputElement {
  const element = container?.querySelector(`input[aria-label="${label}"]`);
  if (!(element instanceof HTMLInputElement)) throw new Error(`input not found: ${label}`);
  return element;
}

test("renders a human compose surface, parses recipient separators, and autosaves sanitized content", async () => {
  vi.useFakeTimers();
  const api = createApi();
  await mount(api);

  expect(container?.querySelector("[data-testid=human-compose-view]")).toBeTruthy();
  expect(container?.querySelector(".compose-sender-badge")).toBeNull();

  const to = input("收件人");
  await act(() => {
    to.value = "bob@example.test, carol@example.test; dave@example.test";
    to.dispatchEvent(new Event("input", { bubbles: true }));
    to.dispatchEvent(new Event("change", { bubbles: true }));
    to.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(container?.querySelectorAll("[data-testid=recipient-chip]").length).toBe(4);

  const editor = container?.querySelector("[contenteditable=true]");
  expect(editor).toBeTruthy();
  if (editor) {
    editor.innerHTML = "<p>安全内容<script>window.bad()</script></p>";
    await act(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" })));
  }
  await act(() => vi.advanceTimersByTime(900));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const update = api.updateHumanCompose as ReturnType<typeof vi.fn>;
  expect(update).toHaveBeenCalled();
  const payload = update.mock.calls.at(-1)?.[1] as { to: string[]; html_body: string };
  expect(payload.to).toEqual(["alice@example.test", "bob@example.test", "carol@example.test", "dave@example.test"]);
  expect(payload.html_body).not.toMatch(/script/i);
});

test("sends only after the current version is saved and locks the surface during delivery", async () => {
  const api = createApi();
  await mount(api);
  const send = container?.querySelector("[data-testid=compose-send]");
  expect(send).toBeInstanceOf(HTMLButtonElement);
  await act(() => (send as HTMLButtonElement).click());

  const sendApi = api.sendHumanCompose as ReturnType<typeof vi.fn>;
  expect(sendApi).toHaveBeenCalledWith(session.compose_id, { expected_version: session.version }, expect.anything());
  expect(container?.textContent).toContain("已发送");
  expect(container?.querySelector(".compose-editor")?.getAttribute("contenteditable")).toBe("false");
  const body = JSON.stringify(sendApi.mock.calls[0][1]);
  expect(body).not.toContain("approval_token");
  expect(body).not.toContain("reply_to_api_mid");
});

test("keeps the reverify action after reopening an accepted but unverified send", async () => {
  const sendId = "hs_abcdefghijklmnopqrstuvwxyz234567";
  const unverified = { ...session, status: "sent_unverified" as const, version: 3, last_send_id: sendId, sent_api_mid: "1:sent-mid" };
  const verifiedResult = {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: sendId,
    status: "sent_verified",
    server_accepted: true,
    sent_api_mid: "1:sent-mid",
    sent_rfc_message_id: "<sent@example.test>",
    verification: { ok: true, attempts: 1, sent_mid: "1:sent-mid", sent_server_mid: null, failures: [] },
    attachment_materialization: null,
    session: { ...unverified, status: "sent_verified" as const },
    attempt: null,
  } satisfies HumanComposeSendResult;
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(unverified),
    verifyHumanComposeSend: vi.fn().mockResolvedValue(verifiedResult),
  });
  await mount(api);

  const verify = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("重新核验"));
  expect(verify).toBeInstanceOf(HTMLButtonElement);
  await act(() => (verify as HTMLButtonElement).click());
  expect(api.verifyHumanComposeSend).toHaveBeenCalledWith(session.compose_id, sendId);
  expect(container?.textContent).toContain("已发送");
});

test("offers a path back to the sent mailbox after a verified delivery", async () => {
  const onViewSent = vi.fn();
  const verified = { ...session, status: "sent_verified" as const, version: 3, sent_api_mid: "1:sent-mid" };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(verified) });
  await mount(api, session.compose_id, onViewSent);
  const button = Array.from(container?.querySelectorAll("button") || []).find((item) => item.textContent?.includes("查看已发送"));
  expect(button).toBeInstanceOf(HTMLButtonElement);
  await act(() => (button as HTMLButtonElement).click());
  expect(onViewSent).toHaveBeenCalledTimes(1);
  expect(onViewSent).toHaveBeenCalledWith(verified);
});

test.each(["throws", "rejects"])("delivery stays verified when the linked-view callback %s", async (failure) => {
  const onDeliverySettled = vi.fn(() => {
    if (failure === "throws") throw new Error("linked view unavailable");
    return Promise.reject(new Error("linked view unavailable"));
  });
  const api = createApi();
  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, undefined, onDeliverySettled);
  await act(() => (container?.querySelector("[data-testid=compose-send]") as HTMLButtonElement).click());
  expect(onDeliverySettled).toHaveBeenCalledTimes(1);
  expect(onDeliverySettled).toHaveBeenCalledWith(expect.objectContaining({ status: "sent_verified", server_accepted: true }));
  expect(container?.textContent).toContain("邮件已成功发送");
  expect(container?.textContent).not.toContain("linked view unavailable");
  expect(api.sendHumanCompose).toHaveBeenCalledTimes(1);
  expect(container?.querySelector(".compose-editor")?.getAttribute("contenteditable")).toBe("false");
});

test("a resumed in-flight delivery reads the same attempt once and never sends again", async () => {
  const sendId = "hs_abcdefghijklmnopqrstuvwxyz234567";
  const sending: HumanComposeSession = { ...session, status: "sending", active_send_id: sendId, last_send_id: sendId, version: 2 };
  const receipt = (status: "send_in_progress" | "sent_unverified" | "sent_verified"): HumanComposeSendResult => ({
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: sendId,
    status,
    server_accepted: status !== "send_in_progress",
    sent_api_mid: status === "send_in_progress" ? null : "1:sent-mid",
    sent_rfc_message_id: null,
    session: { ...sending, status: status === "send_in_progress" ? "sending" : status, sent_api_mid: status === "send_in_progress" ? null : "1:sent-mid" },
    attempt: null,
  });
  let finishRead!: (result: HumanComposeSendResult) => void;
  const read = vi.fn()
    .mockImplementationOnce(() => new Promise<HumanComposeSendResult>((resolve) => { finishRead = resolve; }))
    .mockResolvedValueOnce(receipt("sent_unverified"));
  const verify = vi.fn()
    .mockResolvedValueOnce(receipt("sent_unverified"))
    .mockResolvedValueOnce(receipt("sent_verified"));
  const onDeliverySettled = vi.fn();
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(sending), humanComposeSend: read, verifyHumanComposeSend: verify });
  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, undefined, onDeliverySettled);
  const refresh = () => Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "刷新发送状态")!;
  await act(() => { refresh().click(); refresh().click(); });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(session.compose_id, sendId);
  expect(refresh().disabled).toBe(true);
  expect(container?.textContent).toContain("正在读取发送状态");
  expect(input("主题").disabled).toBe(true);
  await act(async () => finishRead(receipt("send_in_progress")));
  expect(onDeliverySettled).not.toHaveBeenCalled();
  expect(refresh().disabled).toBe(false);
  await act(() => refresh().click());
  expect(onDeliverySettled).toHaveBeenCalledTimes(1);
  expect(onDeliverySettled).toHaveBeenLastCalledWith(expect.objectContaining({ status: "sent_unverified" }));
  const reverify = () => Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "重新核验")!;
  await act(() => reverify().click());
  expect(onDeliverySettled).toHaveBeenCalledTimes(1);
  await act(() => reverify().click());
  expect(onDeliverySettled).toHaveBeenCalledTimes(2);
  expect(onDeliverySettled).toHaveBeenLastCalledWith(expect.objectContaining({ status: "sent_verified" }));
  expect(verify.mock.calls.every(([composeId, id]) => composeId === session.compose_id && id === sendId)).toBe(true);
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("邮件已成功发送");
});

test("a failed read of an in-flight delivery preserves its lock and offers a read-only retry", async () => {
  const sendId = "hs_abcdefghijklmnopqrstuvwxyz234567";
  const sending: HumanComposeSession = { ...session, status: "sending", active_send_id: sendId, version: 2 };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(sending), humanComposeSend: vi.fn().mockRejectedValue(new Error("状态读取暂不可用")) });
  const onDeliverySettled = vi.fn();
  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, undefined, onDeliverySettled);
  const refresh = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "刷新发送状态")!;
  await act(() => refresh.click());
  expect(refresh.disabled).toBe(false);
  expect(input("主题").disabled).toBe(true);
  expect(container?.textContent).toContain("状态读取暂不可用");
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  expect(api.verifyHumanComposeSend).not.toHaveBeenCalled();
  expect(onDeliverySettled).not.toHaveBeenCalled();
});

test.each([undefined, 101])("verified reply opens actions with the available launch source %s without completing work", async (sourceEmailId) => {
  const onOpenActions = vi.fn();
  const verified = { ...session, status: "sent_verified" as const, intent: { mode: "reply" as const, reply_scope: "sender" as const, source: null } };
  await mount(createApi({ humanComposeSession: vi.fn().mockResolvedValue(verified) }), session.compose_id, undefined, sourceEmailId === undefined ? undefined : { mode: "reply", sourceEmailId }, 0, onOpenActions);
  expect(container?.textContent).toContain("回复成功不代表关联待办已完成");
  const open = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("查看待办"));
  await act(() => open?.click());
  expect(onOpenActions).toHaveBeenCalledTimes(1);
  expect(onOpenActions).toHaveBeenCalledWith(sourceEmailId);
});

test("verified reply names the exact leftover count and opens the authoritative receipt source", async () => {
  const onOpenActions = vi.fn();
  const replying = { ...session, intent: { mode: "reply" as const, reply_scope: "sender" as const, source: null } };
  const sent = {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: "hs_abcdefghijklmnopqrstuvwxyz234567",
    status: "sent_verified",
    server_accepted: true,
    sent_api_mid: "1:sent-mid",
    sent_rfc_message_id: "<sent@example.test>",
    verification: { ok: true, attempts: 1, sent_mid: "1:sent-mid", sent_server_mid: null, failures: [] },
    attachment_materialization: null,
    reply_target: { email_id: 7608, related_pending_count: 2, ambiguous: false },
    session: { ...replying, status: "sent_verified" as const, version: 3 },
    attempt: null,
  } satisfies HumanComposeSendResult;
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(replying),
    sendHumanCompose: vi.fn().mockResolvedValue(sent),
  });
  await mount(api, session.compose_id, undefined, { mode: "reply", sourceEmailId: 999 }, 0, onOpenActions);
  const send = container?.querySelector("[data-testid=compose-send]");
  expect(send).toBeInstanceOf(HTMLButtonElement);
  await act(() => (send as HTMLButtonElement).click());
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("该来源还有 2 项待办未关闭");
  const open = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "查看待办");
  expect(open).toBeInstanceOf(HTMLButtonElement);
  await act(() => open?.click());
  expect(onOpenActions).toHaveBeenCalledExactlyOnceWith(7608);
});

test("allows tracking counterparty reply right after verified delivery", async () => {
  const onTrackCreated = vi.fn();
  const onOpenWaiting = vi.fn();
  const verified = { ...session, status: "sent_verified" as const, version: 3, sent_api_mid: "1:sent-mid", subject: "Re: 联调排期", to: ["partner@example.com"] };
  const emailByMid = vi.fn().mockResolvedValue({
    id: 901,
    subject: "Re: 联调排期",
    from_name: "Me",
    from_addr: "me@example.com",
    date: "2026-09-08T10:00:00+08:00",
    thread_id: "th-901",
    snippet: "请确认",
    text_body: "请确认",
  });
  const createSituation = vi.fn().mockResolvedValue({
    situation: { situation_id: "sit_track901", version: 1 },
    links: { email_ids: [901], thread_ids: ["th-901"] },
    history: [],
    request_id: "req_track",
  });
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(verified),
    emailByMid,
    createSituation,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ComposeMailView
        composeId={session.compose_id}
        api={api}
        launch={{ mode: "reply", sourceEmailId: 900 }}
        onTrackCreated={onTrackCreated}
        onOpenWaiting={onOpenWaiting}
      />,
    );
  });

  const trackTrigger = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("跟踪对方回复"),
  );
  expect(trackTrigger).toBeDefined();
  await act(() => trackTrigger?.click());

  const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
  expect(form).not.toBeNull();
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(emailByMid).toHaveBeenCalledWith("1:sent-mid");
  expect(createSituation).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "联调排期",
      status: "waiting",
      waiting_on: "partner@example.com",
      email_ids: [901, 900],
      thread_ids: ["th-901"],
    }),
  );
  expect(onTrackCreated).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("已加入「今日 → 等待中」");

  const viewWaitingBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("查看等待中"),
  );
  await act(() => viewWaitingBtn?.click());
  expect(onOpenWaiting).toHaveBeenCalledTimes(1);
});

test("shows targeted context and carries forward participants only after an explicit action", async () => {
  const forward = {
    ...session,
    to: [],
    cc: [],
    subject: "Fwd: 项目进展",
    intent: {
      mode: "forward" as const,
      reply_scope: "sender" as const,
      source: {
        subject: "项目进展",
        from: { name: "Alice", email: "alice@example.test" },
        to: ["Zy User <zy@example.test>", "bob@example.test"],
        cc: ["carol@example.test"],
        date: "2026-09-13T09:00:00.000Z",
        attachment_count: 1,
      },
    },
  };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(forward) });
  await mount(api);

  expect(container?.textContent).toContain("转发上下文");
  expect(container?.textContent).toContain("原收件人 2 人");
  const carryTo = container?.querySelector("[data-testid='compose-carry-to']");
  expect(carryTo).toBeInstanceOf(HTMLButtonElement);
  await act(() => (carryTo as HTMLButtonElement).click());
  expect(Array.from(container?.querySelectorAll("[data-testid='recipient-chip']") || []).map((node) => node.textContent)).toContain("bob@example.test×");

  const carryCc = container?.querySelector("[data-testid='compose-carry-cc']");
  await act(() => (carryCc as HTMLButtonElement).click());
  expect(Array.from(container?.querySelectorAll("[data-testid='recipient-chip']") || []).map((node) => node.textContent)).toContain("carol@example.test×");
});

test("keeps sender-only reply as the default and exposes reply-all as an explicit Cc action", async () => {
  const reply = {
    ...session,
    to: ["alice@example.test"],
    cc: [],
    subject: "Re: 项目进展",
    intent: {
      mode: "reply" as const,
      reply_scope: "sender" as const,
      source: {
        subject: "项目进展",
        from: { name: "Alice", email: "alice@example.test" },
        to: ["Zy User <zy@example.test>", "bob@example.test"],
        cc: ["carol@example.test"],
        date: null,
        attachment_count: 0,
      },
    },
  };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(reply) });
  await mount(api);

  expect(container?.textContent).toContain("默认仅回复发件人");
  expect(container?.textContent).toContain("回复全部（添加 2 位）");
  await act(() => (container?.querySelector("[data-testid='compose-reply-all']") as HTMLButtonElement).click());
  const chips = Array.from(container?.querySelectorAll("[data-testid='recipient-chip']") || []).map((node) => node.textContent);
  expect(chips).toContain("alice@example.test×");
  expect(chips).toContain("bob@example.test×");
  expect(chips).toContain("carol@example.test×");
});

test("offers a keep-local or load-server choice on optimistic version conflict", async () => {
  vi.useFakeTimers();
  const api = createApi({
    updateHumanCompose: vi.fn().mockRejectedValue(new WorkspaceApiError(
      "COMPOSE_VERSION_CONFLICT",
      "Compose session was updated elsewhere",
      409,
      "req_abcdefghijklmnopqrstuvwxyz234567",
      false,
      { current_version: 4 },
    )),
  });
  await mount(api);
  const subject = input("主题");
  await act(() => {
    subject.value = "本地更新";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
    await Promise.resolve();
  });
  expect(container?.textContent).toContain("保留本地内容");
  expect(container?.textContent).toContain("载入服务端版本");
});

test("keeps the version committed by a save that finished after newer typing", async () => {
  vi.useFakeTimers();
  let settleFirst: ((value: HumanComposeSession) => void) | undefined;
  const firstResponse = new Promise<HumanComposeSession>((resolve) => { settleFirst = resolve; });
  const committed = { ...session, subject: "第一稿", version: 2 };
  const update = vi.fn()
    .mockImplementationOnce(() => firstResponse)
    .mockImplementation(async (_composeId: string, payload: { expected_version: number; subject: string }) => {
      // 服务端已经落库了上一次保存（version 2），任何仍带旧版本的请求都会被乐观锁拒绝。
      if (payload.expected_version !== 2) {
        throw new WorkspaceApiError(
          "COMPOSE_VERSION_CONFLICT",
          "Compose session was updated elsewhere",
          409,
          "req_abcdefghijklmnopqrstuvwxyz234567",
          false,
          { current_version: 2 },
        );
      }
      return { ...session, subject: payload.subject, version: 3 };
    });
  const api = createApi({ updateHumanCompose: update });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "第一稿";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect((update.mock.calls[0][1] as { expected_version: number }).expected_version).toBe(1);

  // 自动保存还在途中，用户继续输入。
  await act(() => {
    subject.value = "第一稿补充";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // 服务端已经提交这次保存，前端此时才收到响应。
  await act(async () => {
    settleFirst?.(committed);
    await Promise.resolve();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });

  expect(update).toHaveBeenCalledTimes(2);
  const retry = update.mock.calls[1][1] as { expected_version: number; subject: string };
  expect(retry.expected_version).toBe(2);
  expect(retry.subject).toBe("第一稿补充");
  expect(container?.querySelector(".compose-conflict")).toBeNull();
});

test("resolves a version conflict without looping or silently dropping the local draft", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockImplementation(async (_composeId: string, payload: { expected_version: number; subject: string }) => {
    if (payload.expected_version !== 4) {
      throw new WorkspaceApiError(
        "COMPOSE_VERSION_CONFLICT",
        "Compose session was updated elsewhere",
        409,
        "req_abcdefghijklmnopqrstuvwxyz234567",
        false,
        { current_version: 4 },
      );
    }
    return { ...session, subject: payload.subject, version: 5 };
  });
  const api = createApi({ updateHumanCompose: update });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "本地更新";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(container?.textContent).toContain("保留本地内容");
  expect(update).toHaveBeenCalledTimes(1);

  // 冲突尚未处理时继续输入：不再重复撞版本，提示也不能被一次输入抹掉。
  await act(() => {
    subject.value = "本地更新继续";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(container?.textContent).toContain("保留本地内容");

  const keepLocal = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "保留本地内容");
  await act(() => (keepLocal as HTMLButtonElement).click());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });

  const last = update.mock.calls.at(-1)?.[1] as { expected_version: number; subject: string };
  expect(last.expected_version).toBe(4);
  expect(last.subject).toBe("本地更新继续");
  expect(container?.querySelector(".compose-conflict")).toBeNull();
  expect(container?.textContent).toContain("已保存于");
});

test("does not carry the version of a previous compose session into a new one", async () => {
  vi.useFakeTimers();
  const fresh = {
    ...session,
    compose_id: "hc_zyxwvutsrqponmlkjihgfedcba234567",
    version: 1,
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    html_body: "",
  };
  const update = vi.fn().mockImplementation(async (composeId: string, payload: { subject: string }) => ({
    ...fresh,
    compose_id: composeId,
    subject: payload.subject,
    version: 2,
  }));
  const create = vi.fn().mockResolvedValue(fresh);
  const api = createApi({ updateHumanCompose: update, createHumanCompose: create });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "第一封";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  expect((update.mock.calls[0][1] as { expected_version: number }).expected_version).toBe(1);

  const newCompose = container?.querySelector("[data-testid=compose-new]");
  await act(() => (newCompose as HTMLButtonElement).click());
  await act(async () => {
    await Promise.resolve();
  });

  // 新窗口先保持本地草稿：没有服务端行，就没有可以把旧版本号串过去的对象。
  expect(create).toHaveBeenCalledTimes(0);
  const freshSubject = input("主题");
  expect(freshSubject.value).toBe("");
  await act(() => {
    freshSubject.value = "第二封";
    freshSubject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });

  // 第一次写入是「建行并带上内容」，不带任何旧版本号；后续保存才用新会话自己的版本。
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({ mode: "new", subject: "第二封" });
  expect(update).toHaveBeenCalledTimes(1);

  await act(() => {
    freshSubject.value = "第二封改";
    freshSubject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });

  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1][0]).toBe(fresh.compose_id);
  const second = update.mock.calls[1][1] as { expected_version: number; subject: string };
  expect(second.expected_version).toBe(1);
  expect(second.subject).toBe("第二封改");
  expect(container?.querySelector(".compose-conflict")).toBeNull();
});

function hidePage(): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function showPage(): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
}

test("saves on the max wait even when the typing never pauses", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockImplementation(async (_composeId: string, payload: { subject: string }) => ({ ...session, subject: payload.subject, version: 2 }));
  const api = createApi({ updateHumanCompose: update });
  await mount(api);

  const subject = input("主题");
  let keystrokes = 0;
  for (let index = 0; index < 20 && update.mock.calls.length === 0; index += 1) {
    keystrokes += 1;
    await act(() => {
      subject.value = `连续输入 ${index}`;
      subject.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 每 400ms 敲一次：始终落在 700ms 防抖窗口内，纯 debounce 永远不会保存。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  }

  expect(update).toHaveBeenCalledTimes(1);
  // 8 秒连续输入里必须至少保存过一次，而不是一直等到停顿。
  expect(keystrokes).toBeLessThan(20);
  expect((update.mock.calls[0][1] as { subject: string }).subject).toMatch(/^连续输入 \d+$/);
});

test("flushes the draft to the server when the page is hidden", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockImplementation(async (_composeId: string, payload: { subject: string }) => ({ ...session, subject: payload.subject, version: 2 }));
  const api = createApi({ updateHumanCompose: update });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "离页前的内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    hidePage();
    await Promise.resolve();
  });

  expect(update).toHaveBeenCalledTimes(1);
  const options = update.mock.calls[0][3] as { keepalive?: boolean } | undefined;
  expect(options?.keepalive).toBe(true);
});

test("flushes the draft on pagehide without waiting for the debounce", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockImplementation(async (_composeId: string, payload: { subject: string }) => ({ ...session, subject: payload.subject, version: 2 }));
  const api = createApi({ updateHumanCompose: update });
  await mount(api);
  const subject = input("主题");
  await act(() => {
    subject.value = "关页前的内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect((update.mock.calls[0][3] as { keepalive?: boolean }).keepalive).toBe(true);
});

test("re-learns the version after a flush that left the page unacknowledged", async () => {
  vi.useFakeTimers();
  const update = vi.fn()
    .mockImplementationOnce(() => new Promise<HumanComposeSession>(() => { /* 页面在响应返回前就离开了 */ }))
    .mockImplementation(async (_composeId: string, payload: { subject: string }) => ({ ...session, subject: payload.subject, version: 3 }));
  const humanComposeSession = vi.fn().mockResolvedValue({ ...session, version: 2 });
  const api = createApi({ updateHumanCompose: update, humanComposeSession });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "第一段";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    hidePage();
    await Promise.resolve();
  });
  expect(update).toHaveBeenCalledTimes(1);

  const readsBeforeReturn = humanComposeSession.mock.calls.length;
  // 页面被恢复：看门狗释放保存槽位，下一次保存必须先对齐服务端版本。
  await act(async () => {
    await vi.advanceTimersByTimeAsync(11000);
  });
  await act(async () => {
    showPage();
    subject.value = "第二段";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });

  expect(humanComposeSession.mock.calls.length).toBeGreaterThan(readsBeforeReturn);
  expect(update).toHaveBeenCalledTimes(2);
  expect((update.mock.calls[1][1] as { expected_version: number }).expected_version).toBe(2);
  expect(container?.querySelector(".compose-conflict")).toBeNull();
});

test("retries a transient save failure with the same idempotent request", async () => {
  vi.useFakeTimers();
  const update = vi.fn()
    .mockRejectedValueOnce(new WorkspaceApiError("WORKSPACE_REQUEST_FAILED", "服务未就绪", 503, null, true))
    .mockImplementation(async (_composeId: string, payload: { subject: string }) => ({ ...session, subject: payload.subject, version: 2 }));
  const api = createApi({ updateHumanCompose: update });
  await mount(api);

  const subject = input("主题");
  await act(() => {
    subject.value = "重试内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(update).toHaveBeenCalledTimes(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1200);
  });

  expect(update).toHaveBeenCalledTimes(2);
  const first = update.mock.calls[0][3] as { requestId?: string };
  const second = update.mock.calls[1][3] as { requestId?: string };
  expect(first.requestId).toBeTruthy();
  expect(second.requestId).toBe(first.requestId);
  expect(container?.textContent).toContain("已保存于");
});

test("keeps an untouched window local until the first edit creates the draft with its content", async () => {
  vi.useFakeTimers();
  installStorage();
  const create = vi.fn().mockResolvedValue({ ...session, to: [], cc: [], bcc: [], subject: "只写了一句话", html_body: "" });
  const api = createApi({ createHumanCompose: create });
  await mount(api, null);

  // 打开空窗口不落库：既没有服务端行，也没有可恢复的本地指针。
  expect(container?.querySelector("[data-testid=human-compose-view]")).toBeTruthy();
  expect(create).toHaveBeenCalledTimes(0);
  expect(window.localStorage.getItem("zymail.compose_id")).toBeNull();
  expect(container?.textContent).toContain("尚未保存");

  const subject = input("主题");
  await act(() => {
    subject.value = "只写了一句话";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });

  // 第一次写入把草稿建出来，并带上已经写下的内容，不需要第二次请求。
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({ mode: "new", subject: "只写了一句话" });
  expect((create.mock.calls[0][2] as { requestId?: string } | undefined)?.requestId).toBeTruthy();
  expect(window.localStorage.getItem("zymail.compose_id")).toBe(session.compose_id);
});

test("flushes the first save of a new window as keepalive too", async () => {
  vi.useFakeTimers();
  const create = vi.fn().mockResolvedValue({ ...session, to: [], cc: [], bcc: [], subject: "离页前的内容", html_body: "" });
  const api = createApi({ createHumanCompose: create });
  await mount(api, null);

  const subject = input("主题");
  await act(() => {
    subject.value = "离页前的内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    hidePage();
    await Promise.resolve();
  });

  // 建行请求必须和普通保存一样能在页面卸载后继续，否则新窗口的第一段永远丢。
  expect(create).toHaveBeenCalledTimes(1);
  expect((create.mock.calls[0][2] as { keepalive?: boolean } | undefined)?.keepalive).toBe(true);
  expect(create.mock.calls[0][0]).toMatchObject({ subject: "离页前的内容" });
});

test("replays the same create request when the first save of a new window fails", async () => {
  vi.useFakeTimers();
  installStorage();
  const create = vi.fn()
    .mockRejectedValueOnce(new WorkspaceApiError("WORKSPACE_REQUEST_FAILED", "服务未就绪", 503, null, true))
    .mockResolvedValue({ ...session, subject: "第一次保存的内容", version: 1 });
  const api = createApi({ createHumanCompose: create });
  await mount(api, null);

  const subject = input("主题");
  await act(() => {
    subject.value = "第一次保存的内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(create).toHaveBeenCalledTimes(1);

  // 重试必须复用同一个 request_id，否则一次丢失的响应会留下两行草稿。
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1200);
  });
  expect(create).toHaveBeenCalledTimes(2);
  const first = create.mock.calls[0][2] as { requestId?: string };
  const second = create.mock.calls[1][2] as { requestId?: string };
  expect(second.requestId).toBe(first.requestId);
});

test("keeps a local copy when a window that never reached the server fails to save", async () => {
  vi.useFakeTimers();
  const store = installStorage();
  const create = vi.fn().mockRejectedValue(new WorkspaceApiError("WORKSPACE_REQUEST_FAILED", "服务未就绪", 503, null, false));
  const api = createApi({ createHumanCompose: create });
  await mount(api, null);

  const subject = input("主题");
  await act(() => {
    subject.value = "没保存上的内容";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });

  expect(create).toHaveBeenCalled();
  expect(container?.querySelector("[data-testid=compose-status]")?.textContent).toContain("服务未就绪");
  expect(input("主题").value).toBe("没保存上的内容");
  const raw = store.getItem(draftBackupKey(PENDING_BACKUP_ID));
  expect(raw).toBeTruthy();
  expect((JSON.parse(raw as string) as { subject: string }).subject).toBe("没保存上的内容");
});

test("offers the local copy of a lost window and restores it into the editor", async () => {
  vi.useFakeTimers();
  const store = installStorage();
  store.setItem(draftBackupKey(PENDING_BACKUP_ID), JSON.stringify({
    compose_id: PENDING_BACKUP_ID,
    saved_at: new Date().toISOString(),
    to: ["bob@example.test"],
    cc: [],
    bcc: [],
    subject: "没保存上的主题",
    html_body: "<p>没保存上的正文</p>",
  }));
  const api = createApi();
  await mount(api, null);

  expect(container?.querySelector("[data-testid=compose-backup-offer]")).toBeTruthy();
  expect(container?.textContent).toContain("本机保留了一份未保存的内容");

  const restore = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("恢复这份内容"));
  await act(() => (restore as HTMLButtonElement).click());

  expect(input("主题").value).toBe("没保存上的主题");
  expect(container?.querySelector(".compose-editor")?.innerHTML).toContain("没保存上的正文");
  expect(container?.querySelector("[data-testid=compose-backup-offer]")).toBeNull();
});

test("drops a local safety copy the user rejects and does not offer it again", async () => {
  const store = installStorage();
  store.setItem(draftBackupKey(PENDING_BACKUP_ID), JSON.stringify({
    compose_id: PENDING_BACKUP_ID,
    saved_at: new Date().toISOString(),
    to: [],
    cc: [],
    bcc: [],
    subject: "不想要的主题",
    html_body: "",
  }));
  const api = createApi();
  await mount(api, null);

  const dismiss = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "丢弃");
  await act(() => (dismiss as HTMLButtonElement).click());

  expect(container?.querySelector("[data-testid=compose-backup-offer]")).toBeNull();
  expect(store.getItem(draftBackupKey(PENDING_BACKUP_ID))).toBeNull();
  expect(input("主题").value).toBe("");
});

test("clears the resumable draft pointer after the mail is sent", async () => {
  const store = installStorage();
  const api = createApi();
  await mount(api);
  expect(store.getItem("zymail.compose_id")).toBe(session.compose_id);

  const send = container?.querySelector("[data-testid=compose-send]");
  await act(() => (send as HTMLButtonElement).click());

  expect(container?.textContent).toContain("已发送");
  expect(store.getItem("zymail.compose_id")).toBeNull();
});

test("discards a window that never reached the server without calling the API", async () => {
  const api = createApi();
  await mount(api, null);

  const subject = input("主题");
  await act(() => {
    subject.value = "写了一半";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const discard = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "放弃");
  await act(() => (discard as HTMLButtonElement).click());
  expect(input("主题").value).toBe("写了一半");
  expect(container?.textContent).toContain("确认放弃");

  const cancel = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "继续编辑");
  await act(() => (cancel as HTMLButtonElement).click());
  expect(input("主题").value).toBe("写了一半");
  expect(container?.textContent).not.toContain("确认放弃");

  await act(() => (discard as HTMLButtonElement).click());
  const confirm = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "确认放弃");
  await act(() => (confirm as HTMLButtonElement).click());

  expect(api.discardHumanCompose).not.toHaveBeenCalled();
  expect(input("主题").value).toBe("");
  expect(container?.textContent).toContain("尚未保存");
});

test("keeps edits made while another draft is loading", async () => {
  const other = { ...session, compose_id: "hc_otherdraftabcdefghijklmnopqrstuvwxyz", subject: "另一封" };
  let finishLoad: (value: HumanComposeSession) => void = () => {};
  const pendingLoad = new Promise<HumanComposeSession>((resolve) => { finishLoad = resolve; });
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
    humanComposeSession: vi.fn().mockImplementation((id: string) => id === other.compose_id ? pendingLoad : Promise.resolve(session)),
  });
  await mount(api);
  const recent = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("最近撰写") || button.textContent === "最近邮件");
  await act(async () => (recent as HTMLButtonElement).click());
  const otherButton = container?.querySelector(".compose-drafts-popover__item") as HTMLButtonElement;
  await act(() => otherButton.click());
  const subject = input("主题");
  await act(() => {
    subject.value = "读取期间继续写";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => finishLoad(other));
  expect(input("主题").value).toBe("读取期间继续写");
});

test("does not switch drafts when a recipient address is typed during loading", async () => {
  const other = { ...session, compose_id: "hc_otherdraftabcdefghijklmnopqrstuvwxyz", subject: "另一封" };
  let finishLoad: (value: HumanComposeSession) => void = () => {};
  const pendingLoad = new Promise<HumanComposeSession>((resolve) => { finishLoad = resolve; });
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
    humanComposeSession: vi.fn().mockImplementation((id: string) => id === other.compose_id ? pendingLoad : Promise.resolve(session)),
  });
  await mount(api);
  const recent = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("最近撰写") || button.textContent === "最近邮件");
  await act(async () => (recent as HTMLButtonElement).click());
  const otherButton = container?.querySelector(".compose-drafts-popover__item") as HTMLButtonElement;
  await act(() => otherButton.click());
  const to = input("收件人");
  await act(() => {
    to.value = "still-editing@example.test";
    to.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => finishLoad(other));
  expect(input("收件人").value).toBe("still-editing@example.test");
  expect(input("主题").value).toBe(session.subject);
  expect(container?.textContent).toContain("当前邮件已变化");
});

test("does not change the resume pointer when a draft request finishes after leaving compose", async () => {
  const store = installStorage();
  const other = { ...session, compose_id: "hc_otherdraftabcdefghijklmnopqrstuvwxyz", subject: "另一封" };
  let finishLoad: (value: HumanComposeSession) => void = () => {};
  const pendingLoad = new Promise<HumanComposeSession>((resolve) => { finishLoad = resolve; });
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
    humanComposeSession: vi.fn().mockImplementation((id: string) => id === other.compose_id ? pendingLoad : Promise.resolve(session)),
  });
  await mount(api);
  const recent = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("最近撰写") || button.textContent === "最近邮件");
  await act(async () => (recent as HTMLButtonElement).click());
  const otherButton = container?.querySelector(".compose-drafts-popover__item") as HTMLButtonElement;
  await act(() => otherButton.click());
  await act(() => root?.unmount());
  root = undefined;
  await act(async () => finishLoad(other));
  expect(store.getItem("zymail.compose_id")).toBe(session.compose_id);
});

test("does not switch drafts while an attachment upload is in progress", async () => {
  const other = { ...session, compose_id: "hc_otherdraftabcdefghijklmnopqrstuvwxyz", subject: "另一封" };
  let finishUpload: (value: HumanComposeSession) => void = () => {};
  const pendingUpload = new Promise<HumanComposeSession>((resolve) => { finishUpload = resolve; });
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
    humanComposeSession: vi.fn().mockImplementation((id: string) => Promise.resolve(id === other.compose_id ? other : session)),
    uploadHumanComposeAttachment: vi.fn().mockReturnValue(pendingUpload),
  });
  await mount(api);
  const file = new File(["content"], "note.txt", { type: "text/plain" });
  const field = container?.querySelector("[data-testid=compose-attachment-input]") as HTMLInputElement;
  await act(() => {
    Object.defineProperty(field, "files", { configurable: true, value: [file] });
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const recent = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("最近撰写") || button.textContent === "最近邮件");
  await act(async () => (recent as HTMLButtonElement).click());
  const otherButton = container?.querySelector(".compose-drafts-popover__item") as HTMLButtonElement;
  await act(() => otherButton.click());
  expect(api.humanComposeSession).not.toHaveBeenCalledWith(other.compose_id);
  await act(async () => finishUpload(session));
  expect(input("主题").value).toBe(session.subject);
});

test("clears the previous draft's backup offer after switching to a draft without a backup", async () => {
  const store = installStorage();
  store.setItem(draftBackupKey(session.compose_id), JSON.stringify({
    compose_id: session.compose_id,
    saved_at: new Date().toISOString(),
    to: session.to,
    cc: [],
    bcc: [],
    subject: "第一封的本机副本",
    html_body: session.html_body,
  }));
  const other = { ...session, compose_id: "hc_otherdraftabcdefghijklmnopqrstuvwxyz", subject: "另一封" };
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
    humanComposeSession: vi.fn().mockImplementation((id: string) => Promise.resolve(id === other.compose_id ? other : session)),
  });
  await mount(api);
  expect(container?.querySelector("[data-testid=compose-backup-offer]")).toBeTruthy();
  const recent = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("最近撰写") || button.textContent === "最近邮件");
  await act(async () => (recent as HTMLButtonElement).click());
  const otherButton = container?.querySelector(".compose-drafts-popover__item") as HTMLButtonElement;
  await act(async () => otherButton.click());
  expect(input("主题").value).toBe("另一封");
  expect(container?.querySelector("[data-testid=compose-backup-offer]")).toBeNull();
});

test("opens a reply after StrictMode replays initialization without creating duplicate drafts", async () => {
  const replied = { ...session, intent: { mode: "reply" as const, reply_scope: "sender" as const, source: null } };
  const create = vi.fn().mockResolvedValue(replied);
  const api = createApi({ createHumanCompose: create });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<StrictMode><ComposeMailView api={api} launch={{ mode: "reply", sourceEmailId: 7 }} /></StrictMode>);
  });
  expect(container.textContent).not.toContain("正在打开写邮件");
  expect(input("主题").value).toBe(replied.subject);
  expect(create).toHaveBeenCalledTimes(1);
});

test("keeps an in-flight reply when equivalent launch props are recreated", async () => {
  let resolveCreate!: (value: HumanComposeSession) => void;
  const create = vi.fn().mockReturnValue(new Promise<HumanComposeSession>((resolve) => { resolveCreate = resolve; }));
  const api = createApi({ createHumanCompose: create });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(<ComposeMailView api={api} launch={{ mode: "reply", sourceEmailId: 7 }} />));
  await act(() => root?.render(<ComposeMailView api={api} launch={{ mode: "reply", sourceEmailId: 7 }} />));
  await act(async () => resolveCreate({ ...session, intent: { mode: "reply", reply_scope: "sender", source: null } }));
  expect(input("主题").value).toBe(session.subject);
  expect(create).toHaveBeenCalledTimes(1);
});

test("keeps reply windows server-bound so the reply-all prefill is not postponed", async () => {
  const replied = {
    ...session,
    to: ["alice@example.test"],
    cc: ["bob@example.test"],
    intent: { mode: "reply" as const, reply_scope: "all" as const, source: null },
  };
  const create = vi.fn().mockResolvedValue(replied);
  const api = createApi({ createHumanCompose: create });
  await mount(api, null, undefined, { mode: "reply", sourceEmailId: 7, replyScope: "all" });

  // 回复窗口立即建行：意图、参与人预填与原邮件快照都要由服务端先算出来，延后建行会一并延后。
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({ mode: "reply", reply_scope: "all", source_email_id: 7 });
  expect(container?.querySelectorAll("[data-testid=recipient-chip]").length).toBe(2);
});

test("displays dropzone on drag enter and uploads attachments on drop", async () => {
  const api = createApi();
  await mount(api);

  const shell = container?.querySelector("[data-testid=human-compose-view]");
  expect(shell).toBeTruthy();

  const file = new File(["dummy content"], "doc.pdf", { type: "application/pdf" });
  const dragEnterEvent = new Event("dragenter", { bubbles: true }) as any;
  dragEnterEvent.dataTransfer = { types: ["Files"] };
  await act(() => shell?.dispatchEvent(dragEnterEvent));

  expect(container?.querySelector("[data-testid=compose-dropzone]")).toBeTruthy();

  const dropEvent = new Event("drop", { bubbles: true }) as any;
  dropEvent.dataTransfer = { files: [file] };
  await act(() => shell?.dispatchEvent(dropEvent));

  expect(api.uploadHumanComposeAttachment).toHaveBeenCalledWith(session.compose_id, file, expect.any(Number));
  expect(container?.querySelector("[data-testid=compose-dropzone]")).toBeNull();
});

test("uploads file attachments when pasting files into the editor", async () => {
  const api = createApi();
  await mount(api);

  const editor = container?.querySelector(".compose-editor");
  expect(editor).toBeTruthy();

  const file = new File(["image-bytes"], "screenshot.png", { type: "image/png" });
  const pasteEvent = new Event("paste", { bubbles: true }) as any;
  pasteEvent.clipboardData = { files: [file] };
  await act(() => editor?.dispatchEvent(pasteEvent));

  expect(api.uploadHumanComposeAttachment).toHaveBeenCalledWith(session.compose_id, file, expect.any(Number));
});

test("focuses editor when pressing Enter in subject field", async () => {
  const api = createApi();
  await mount(api);

  const subjectInput = input("主题");
  const editor = container?.querySelector(".compose-editor") as HTMLElement;
  expect(editor).toBeTruthy();

  const focusSpy = vi.spyOn(editor, "focus");
  await act(() => {
    subjectInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  expect(focusSpy).toHaveBeenCalled();
});

test("executes rich text formatting commands for ordered list, blockquote, and removeFormat", async () => {
  const api = createApi();
  await mount(api);

  const execCommandMock = vi.fn();
  document.execCommand = execCommandMock;

  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const orderedListBtn = container?.querySelector("button[title='编号列表']") as HTMLButtonElement;
  expect(orderedListBtn).toBeTruthy();
  await act(() => orderedListBtn.click());
  expect(execCommandMock).toHaveBeenCalledWith("insertOrderedList", false, undefined);

  const quoteBtn = container?.querySelector("button[title='引用块']") as HTMLButtonElement;
  expect(quoteBtn).toBeTruthy();
  await act(() => quoteBtn.click());
  expect(execCommandMock).toHaveBeenCalledWith("formatBlock", false, "<blockquote>");

  expect(container?.querySelector("button[title='清除格式']")).toBeNull();
  const moreFormatsBtn = container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']");
  expect(moreFormatsBtn).not.toBeNull();
  await act(async () => moreFormatsBtn?.click());
  const removeFormatBtn = container?.querySelector("button[title='清除格式']") as HTMLButtonElement;
  expect(removeFormatBtn).toBeTruthy();
  await act(() => removeFormatBtn.click());
  expect(execCommandMock).toHaveBeenCalledWith("removeFormat", false, undefined);
});

/**
 * 链接插入不 mock execCommand：要验证的是正文里真的多出一个可点击的 <a>，
 * 而不是"调用过某个格式化命令"。光标折叠（⌘K 直接输入网址）是最容易静默失效的路径。
 */
async function insertLink(url: string, text: string) {
  const form = container?.querySelector("form");
  await act(() => {
    form?.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
  });
  expect(container?.querySelector(".compose-link-popover")).toBeTruthy();

  const urlInput = container?.querySelector(".compose-link-popover__input[aria-label='网址']") as HTMLInputElement;
  const textInput = container?.querySelector(".compose-link-popover__input[aria-label='显示文字']") as HTMLInputElement;
  expect(urlInput).toBeTruthy();
  expect(textInput).toBeTruthy();
  await act(() => {
    urlInput.value = url;
    urlInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => {
    textInput.value = text;
    textInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const insertBtn = Array.from(container?.querySelectorAll(".compose-link-popover button") || []).find((b) => b.textContent === "插入") as HTMLButtonElement;
  expect(insertBtn).toBeTruthy();
  await act(() => {
    insertBtn.click();
  });
  return container?.querySelector(".compose-editor") as HTMLDivElement;
}

test("opens link popover with Cmd+K and inserts a real hyperlink node into the editor", async () => {
  const api = createApi();
  await mount(api);

  const editor = await insertLink("example.com/doc", "项目文档");
  const anchor = editor.querySelector("a");
  expect(anchor).not.toBeNull();
  expect(anchor?.getAttribute("href")).toBe("https://example.com/doc");
  expect(anchor?.textContent).toBe("项目文档");
  // 关闭弹层后不再残留状态
  expect(container?.querySelector(".compose-link-popover")).toBeNull();
});

test("keeps pasted markup inside a link out of the live editor DOM", async () => {
  const api = createApi();
  await mount(api);

  const editor = await insertLink('https://example.com/a"><img src=x onerror="alert(1)">', "点我");
  const anchor = editor.querySelector("a");
  expect(anchor).not.toBeNull();
  expect(anchor?.getAttribute("href")).toBe('https://example.com/a"><img src=x onerror="alert(1)">');
  expect(editor.querySelector("img")).toBeNull();
  expect(editor.querySelector("a")?.textContent).toBe("点我");
});

test("shows retry button on save failure and replays pushSave on click", async () => {
  vi.useFakeTimers();
  const failingApi = createApi({
    updateHumanCompose: vi.fn().mockRejectedValue(new Error("网络中断")),
  });
  await mount(failingApi);

  const subject = input("主题");
  await act(() => {
    subject.value = "新主题";
    subject.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(() => vi.advanceTimersByTime(900));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const retryBtn = container?.querySelector(".compose-status-retry-btn") as HTMLButtonElement;
  expect(retryBtn).toBeTruthy();
  expect(retryBtn.textContent).toContain("重试");

  await act(() => retryBtn.click());
  expect(failingApi.updateHumanCompose).toHaveBeenCalled();
});

test("toggles shortcuts popover when clicking shortcuts button", async () => {
  const api = createApi();
  await mount(api);

  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const shortcutsBtn = container?.querySelector("button[title='常用快捷键']") as HTMLButtonElement;
  expect(shortcutsBtn).toBeTruthy();

  expect(container?.querySelector(".compose-shortcuts-popover")).toBeNull();
  await act(() => shortcutsBtn.click());
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeTruthy();
  expect(container?.textContent).toContain("写邮件高效快捷键");

  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const shortcutsBtnClose = container?.querySelector("button[title='常用快捷键']") as HTMLButtonElement;
  await act(() => shortcutsBtnClose.click());
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeNull();
});

test("executes additional formatting commands: undo, redo, strikethrough, h2, h3, divider, and inline code", async () => {
  const api = createApi();
  await mount(api);

  const execSpy = vi.spyOn(document, "execCommand");

  const undoBtn = container?.querySelector("button[aria-label='撤销']") as HTMLButtonElement;
  const redoBtn = container?.querySelector("button[aria-label='重做']") as HTMLButtonElement;
  const h2Btn = container?.querySelector("button[aria-label='二级标题']") as HTMLButtonElement;
  const moreFormatsBtn = container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']");

  expect(undoBtn).toBeTruthy();
  expect(redoBtn).toBeTruthy();
  expect(h2Btn).toBeTruthy();
  expect(moreFormatsBtn).not.toBeNull();
  expect(container?.querySelector("button[aria-label='删除线']")).toBeNull();

  await act(() => undoBtn.click());
  expect(execSpy).toHaveBeenCalledWith("undo", false, undefined);

  await act(() => redoBtn.click());
  expect(execSpy).toHaveBeenCalledWith("redo", false, undefined);

  await act(() => h2Btn.click());
  expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "<h2>");

  await act(async () => moreFormatsBtn?.click());
  const strikeBtn = container?.querySelector("button[aria-label='删除线']") as HTMLButtonElement;
  expect(strikeBtn).toBeTruthy();
  expect(container?.querySelector("button[aria-label='三级标题']")).toBeTruthy();
  expect(container?.querySelector("button[aria-label='分割线']")).toBeTruthy();
  expect(container?.querySelector("button[aria-label='行内代码']")).toBeTruthy();
  await act(() => strikeBtn.click());
  expect(execSpy).toHaveBeenCalledWith("strikeThrough", false, undefined);

  await act(async () => moreFormatsBtn?.click());
  const h3Btn = container?.querySelector("button[aria-label='三级标题']") as HTMLButtonElement;
  await act(() => h3Btn.click());
  expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "<h3>");

  await act(async () => moreFormatsBtn?.click());
  const hrBtn = container?.querySelector("button[aria-label='分割线']") as HTMLButtonElement;
  await act(() => hrBtn.click());
  expect(execSpy).toHaveBeenCalledWith("insertHorizontalRule", false, undefined);

  execSpy.mockRestore();
});

test("toggles snippets popover and inserts quick snippet text into editor", async () => {
  const api = createApi();
  await mount(api);

  const snippetsBtn = container?.querySelector("button[aria-label='常用语与模板']") as HTMLButtonElement;
  expect(snippetsBtn).toBeTruthy();

  expect(container?.querySelector(".compose-snippets-popover")).toBeNull();
  await act(() => snippetsBtn.click());
  expect(container?.querySelector(".compose-snippets-popover")).toBeTruthy();
  expect(container?.textContent).toContain("高频常用语与回复模板");
  expect(container?.textContent).toContain("收到，辛苦！");

  const snippetOption = container?.querySelector(".compose-snippet-btn") as HTMLButtonElement;
  expect(snippetOption).toBeTruthy();
  await act(() => snippetOption.click());

  // Snippets popover should close and text should be in editor
  expect(container?.querySelector(".compose-snippets-popover")).toBeNull();
  const editor = container?.querySelector("[contenteditable=true]");
  expect(editor?.textContent).toContain("收到，辛苦！");
});

test("inserts subject quick tags into subject input", async () => {
  const api = createApi();
  await mount(api);

  expect(container?.querySelector(".compose-subject-tag-chip")).toBeNull();
  const tagTrigger = container?.querySelector<HTMLButtonElement>("[data-testid='compose-subject-tag-trigger']");
  expect(tagTrigger).not.toBeNull();
  await act(async () => tagTrigger?.click());

  const tagBtn = container?.querySelector(".compose-subject-tag-chip") as HTMLButtonElement;
  expect(tagBtn).toBeTruthy();
  expect(tagBtn.textContent).toBe("【通知】");

  await act(() => tagBtn.click());
  const subjectInput = input("主题");
  expect(subjectInput.value).toContain("【通知】");
  expect(container?.querySelector(".compose-subject-tag-chip")).toBeNull();
});

test("provides one-click deduplication for cross-field duplicate recipients", async () => {
  const api = createApi();
  await mount(api);

  // Add duplicate to CC
  const ccToggle = container?.querySelector("button[title='展开抄送']") as HTMLButtonElement;
  expect(ccToggle).toBeTruthy();
  await act(() => ccToggle.click());

  const ccInput = input("抄送");
  await act(() => {
    ccInput.value = "alice@example.test";
    ccInput.dispatchEvent(new Event("input", { bubbles: true }));
    ccInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  // Warning should appear
  expect(container?.querySelector(".compose-recipient-warning")).toBeTruthy();
  expect(container?.textContent).toContain("同一地址出现在多个收件人字段");

  const dedupBtn = container?.querySelector(".compose-dedup-btn") as HTMLButtonElement;
  expect(dedupBtn).toBeTruthy();
  expect(dedupBtn.textContent).toContain("一键去重");

  // Click dedup
  await act(() => dedupBtn.click());

  // Warning should be resolved
  expect(container?.querySelector(".compose-recipient-warning")).toBeNull();
});

test("displays live word count and reading time in editor footer", async () => {
  const api = createApi();
  await mount(api);

  const wordCountElem = container?.querySelector("[data-testid=compose-word-count]");
  expect(wordCountElem).toBeTruthy();
  expect(wordCountElem?.textContent).toContain("字");

  const editor = container?.querySelector("[contenteditable=true]");
  if (editor) {
    editor.innerHTML = "<p>这是一篇关于项目进展的完整报告，包含了十个重要的里程碑。</p>";
    await act(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" })));
  }

  expect(wordCountElem?.textContent).toContain("预计阅读");
});

test("detects forgotten attachments and prompts user before sending", async () => {
  expect(hasForgottenAttachment("【通知】", "详情请查看附件文档", 0)).toBe(true);
  expect(hasForgottenAttachment("查收附件请点击", "正文内容", 0)).toBe(true);
  expect(hasForgottenAttachment("普通邮件", "普通正文", 0)).toBe(false);
  expect(hasForgottenAttachment("【通知】", "请查收附件", 1)).toBe(false);

  const customSession = {
    ...session,
    text_body: "详情请查收附件。",
    html_body: "<p>详情请查收附件。</p>",
    attachments: [],
  };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(customSession),
  });
  await mount(api, customSession.compose_id);

  const send = container?.querySelector("[data-testid=compose-send]") as HTMLButtonElement;
  expect(send).toBeTruthy();
  await act(() => send.click());

  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  const guardModal = container?.querySelector(".compose-attachment-guard-modal");
  expect(guardModal).toBeTruthy();
  expect(guardModal?.textContent).toContain("正文似乎提到了附件");

  const sendAnywayBtn = container?.querySelector("[data-testid=guard-send-anyway]") as HTMLButtonElement;
  expect(sendAnywayBtn).toBeTruthy();
  await act(() => sendAnywayBtn.click());

  expect(api.sendHumanCompose).toHaveBeenCalledTimes(1);
});

test("supports 5-second undo send buffer with countdown and manual cancellation", async () => {
  vi.useFakeTimers();
  const api = createApi();
  await mount(api, session.compose_id, undefined, undefined, 5000);

  const send = container?.querySelector("[data-testid=compose-send]") as HTMLButtonElement;
  expect(send).toBeTruthy();
  await act(() => send.click());

  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  const undoBar = container?.querySelector("[data-testid=compose-undo-bar]");
  expect(undoBar).toBeTruthy();
  expect(undoBar?.textContent).toContain("秒后发送");

  const undoBtn = container?.querySelector("[data-testid=compose-undo-btn]") as HTMLButtonElement;
  expect(undoBtn).toBeTruthy();
  await act(() => undoBtn.click());

  expect(container?.querySelector("[data-testid=compose-undo-bar]")).toBeNull();
  await act(() => vi.advanceTimersByTime(6000));
  expect(api.sendHumanCompose).not.toHaveBeenCalled();

  await act(() => send.click());
  const sendNowBtn = container?.querySelector("[data-testid=compose-send-now-btn]") as HTMLButtonElement;
  expect(sendNowBtn).toBeTruthy();
  await act(() => sendNowBtn.click());

  expect(api.sendHumanCompose).toHaveBeenCalledTimes(1);
});

test("auto-converts inline markdown syntax to native block formatting on space", async () => {
  const api = createApi();
  await mount(api);

  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  expect(editor).toBeTruthy();

  const testMarkdownTrigger = async (prefix: string, expectedSelector: string) => {
    const textNode = document.createTextNode(prefix);
    editor.innerHTML = "";
    editor.appendChild(textNode);

    const range = document.createRange();
    range.setStart(textNode, prefix.length);
    range.collapse(true);
    const sel = {
      isCollapsed: true,
      anchorNode: textNode,
      anchorOffset: prefix.length,
      getRangeAt: () => range,
      removeAllRanges: () => {},
      addRange: () => {},
    };
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue(sel as any);

    const spaceEvent = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    await act(() => editor.dispatchEvent(spaceEvent));

    expect(editor.querySelector(expectedSelector)).not.toBeNull();
    selSpy.mockRestore();
  };

  await testMarkdownTrigger("#", "h2");
  await testMarkdownTrigger("##", "h3");
  await testMarkdownTrigger("-", "ul > li");
  await testMarkdownTrigger("1.", "ol > li");
  await testMarkdownTrigger(">", "blockquote");
  await testMarkdownTrigger("---", "hr");

  // Regression: typing `- ` in a sibling div right after <h2> must produce a sibling <ul>, never nest inside <h2>.
  editor.innerHTML = "<h2>审计标题</h2><div>-</div>";
  const dashNode = editor.querySelector("div")!.firstChild!;
  const afterHeadingRange = document.createRange();
  afterHeadingRange.setStart(dashNode, 1);
  afterHeadingRange.collapse(true);
  const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: true,
    anchorNode: dashNode,
    anchorOffset: 1,
    getRangeAt: () => afterHeadingRange,
    removeAllRanges: () => {},
    addRange: () => {},
  } as any);
  await act(() => editor.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
  selSpy.mockRestore();

  expect(editor.querySelector("h2 ul")).toBeNull();
  expect(editor.querySelector("h2")?.textContent).toBe("审计标题");
  expect(editor.querySelector("ul > li")).not.toBeNull();

  // Regression: typing `- ` inside an existing <li> must NOT trigger block conversion.
  editor.innerHTML = "<ul><li>-</li></ul>";
  const nestedDashNode = editor.querySelector("li")!.firstChild!;
  const nestedRange = document.createRange();
  nestedRange.setStart(nestedDashNode, 1);
  nestedRange.collapse(true);
  const nestedSelSpy = vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: true,
    anchorNode: nestedDashNode,
    anchorOffset: 1,
    getRangeAt: () => nestedRange,
    removeAllRanges: () => {},
    addRange: () => {},
  } as any);
  const nestedEvent = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
  await act(() => editor.dispatchEvent(nestedEvent));
  nestedSelSpy.mockRestore();

  expect(nestedEvent.defaultPrevented).toBe(false);
  expect(editor.querySelectorAll("ul").length).toBe(1);
});

test("supports Zen focus writing mode and renders recipient avatar chips", async () => {
  const api = createApi();
  await mount(api);

  const zenToggle = container?.querySelector("[data-testid=compose-zen-toggle]") as HTMLButtonElement;
  expect(zenToggle).toBeTruthy();

  const shell = container?.querySelector(".compose-shell");
  expect(shell?.classList.contains("compose-view--zen")).toBe(false);

  await act(() => zenToggle.click());
  expect(shell?.classList.contains("compose-view--zen")).toBe(true);

  const shortcutEvent = new KeyboardEvent("keydown", { key: "F", metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
  await act(() => container?.querySelector("form")?.dispatchEvent(shortcutEvent));
  expect(shell?.classList.contains("compose-view--zen")).toBe(false);

  const chips = container?.querySelectorAll("[data-testid=recipient-chip]");
  expect(chips?.length).toBeGreaterThan(0);
  const firstChipAvatar = chips?.[0]?.querySelector(".compose-recipient-chip__avatar");
  expect(firstChipAvatar).toBeTruthy();
  expect(firstChipAvatar?.getAttribute("data-initial")).toBeTruthy();
});

test("supports slash command menu, fuzzy filtering, and command execution", async () => {
  const api = createApi();
  await mount(api);

  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  expect(editor).toBeTruthy();

  const textNode = document.createTextNode("/callout");
  editor.innerHTML = "";
  editor.appendChild(textNode);

  const range = document.createRange();
  range.setStart(textNode, 8);
  range.collapse(true);
  const sel = {
    isCollapsed: true,
    anchorNode: textNode,
    anchorOffset: 8,
    getRangeAt: () => range,
    removeAllRanges: () => {},
    addRange: () => {},
  };
  vi.spyOn(window, "getSelection").mockReturnValue(sel as any);

  // Trigger input to open slash menu
  const inputEvent = new Event("input", { bubbles: true });
  await act(() => editor.dispatchEvent(inputEvent));

  const slashMenu = container?.querySelector("[data-testid=compose-slash-menu]");
  expect(slashMenu).toBeTruthy();

  const items = container?.querySelectorAll(".compose-slash-item");
  expect(items?.length).toBeGreaterThan(0);
  expect(items?.[0]?.textContent).toContain("高光提示块");

  // Press Enter to execute command
  const enterEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(() => editor.dispatchEvent(enterEvent));

  expect(container?.querySelector("[data-testid=compose-slash-menu]")).toBeFalsy();
  expect(editor.innerHTML).toContain("compose-callout");
  expect(editor.innerHTML).toContain("提示：");
  const calloutStyle = editor.querySelector("blockquote.compose-callout")?.getAttribute("style") || "";
  expect(calloutStyle).not.toContain("var(--");
  expect(calloutStyle).toContain("#EEF4FB");
});

test("supports auto-linking on URL paste over selected text", async () => {
  const api = createApi();
  await mount(api);

  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  expect(editor).toBeTruthy();

  const textNode = document.createTextNode("项目方案");
  editor.innerHTML = "";
  editor.appendChild(textNode);

  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 4);
  const sel = {
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: textNode,
    anchorOffset: 0,
    focusNode: textNode,
    focusOffset: 4,
    toString: () => "项目方案",
    getRangeAt: () => range,
    removeAllRanges: () => {},
    addRange: () => {},
  };
  vi.spyOn(window, "getSelection").mockReturnValue(sel as any);

  const clipboardData = {
    files: [],
    getData: (format: string) => (format === "text/plain" ? "https://example.com/plan" : ""),
  };
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as any;
  pasteEvent.clipboardData = clipboardData;

  await act(() => editor.dispatchEvent(pasteEvent));

  expect(editor.innerHTML).toContain('<a href="https://example.com/plan" target="_blank" rel="noopener noreferrer">项目方案</a>');
});

test("supports Cmd+S manual save, Cmd+/ shortcuts panel, and Cmd+Shift+D date insertion", async () => {
  const api = createApi();
  await mount(api);

  const form = container?.querySelector("form");
  expect(form).toBeTruthy();

  // Test Cmd+/ toggles shortcuts modal
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeFalsy();
  const toggleShortcutsEvent = new KeyboardEvent("keydown", { key: "/", metaKey: true, bubbles: true, cancelable: true });
  await act(() => form?.dispatchEvent(toggleShortcutsEvent));
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeTruthy();
  expect(container?.querySelector(".compose-shortcuts-popover")?.textContent).toContain("斜杠命令菜单");

  await act(() => form?.dispatchEvent(toggleShortcutsEvent));
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeFalsy();

  // Test Cmd+Shift+D inserts date
  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  editor.innerHTML = "";
  const dateShortcutEvent = new KeyboardEvent("keydown", { key: "d", metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
  await act(() => form?.dispatchEvent(dateShortcutEvent));
  const currentYear = new Date().getFullYear();
  expect(editor.textContent).toContain(String(currentYear));

  // Test Cmd+S prevents default and triggers save when dirty
  const saveEvent = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
  await act(() => form?.dispatchEvent(saveEvent));
  expect(saveEvent.defaultPrevented).toBe(true);
});

test("supports multiline code block insertion via toolbar button", async () => {
  const api = createApi();
  await mount(api);

  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  expect(editor).toBeTruthy();

  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const codeBlockBtn = container?.querySelector('button[aria-label="代码块"]') as HTMLButtonElement;
  expect(codeBlockBtn).toBeTruthy();

  await act(() => {
    codeBlockBtn.click();
  });

  const preBlock = editor.querySelector("pre.compose-code-block");
  expect(preBlock).toBeTruthy();
  expect(preBlock?.querySelector("code")).toBeTruthy();
  expect(preBlock?.textContent).toContain("在此输入代码");
  const preStyle = preBlock?.getAttribute("style") || "";
  expect(preStyle).not.toMatch(/rgba\(|var\(--/);
  expect(preStyle).toContain("#F4F7FB");

  // Also test inline code carries email-safe inline styles
  const textNode = document.createTextNode("foo");
  editor.innerHTML = "";
  editor.appendChild(textNode);
  const inlineRange = document.createRange();
  inlineRange.setStart(textNode, 0);
  inlineRange.setEnd(textNode, 3);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: textNode,
    focusNode: textNode,
    toString: () => "foo",
    getRangeAt: () => inlineRange,
    removeAllRanges: () => {},
    addRange: () => {},
  } as any);
  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const inlineBtn = container?.querySelector('button[aria-label="行内代码"]') as HTMLButtonElement;
  await act(() => {
    inlineBtn.click();
  });
  const inlineStyle = editor.querySelector("code.compose-inline-code")?.getAttribute("style") || "";
  expect(inlineStyle).toContain("#F4F7FB");
  expect(inlineStyle).toContain("#D5E1EF");
  expect(inlineStyle).not.toContain("var(--");
});

const officeTemplateFixture = {
  schema_version: 1,
  templates: [{ id: "bank-office", name: "日常正式办公", version: "1.0.0", description: "事项确认", accentColor: "#003584", valid: true }],
  capabilities: { dynamic_html: false, interactive_controls: false, clickable_links: true, reason: "static" },
};
const renderedTemplateFixture: EmailTemplateRenderResult = {
  schema_version: 1,
  template_id: "bank-office",
  format: "html",
  html: "<table><tr><td><p>异步返回的旧版式</p></td></tr></table>",
  warnings: [],
  capabilities: officeTemplateFixture.capabilities,
};

async function openTemplatePanel() {
  await act(async () => container?.querySelector<HTMLButtonElement>('button[aria-label="办公邮件模板"]')?.click());
}

function templateAction(label: string): HTMLButtonElement {
  const button = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || []).find((button) => button.textContent?.trim() === label);
  if (!button) throw new Error(`template action not found: ${label}`);
  return button;
}

test("a template file read never adopts edits made after the import began", async () => {
  let finishRead!: (value: ArrayBuffer) => void;
  const file = new File(["# 原内容"], "deferred.md", { type: "text/markdown" });
  Object.defineProperty(file, "arrayBuffer", { value: () => new Promise<ArrayBuffer>((resolve) => { finishRead = resolve; }) });
  const renderEmailTemplate = vi.fn().mockResolvedValue(renderedTemplateFixture);
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate });
  await mount(api);
  await openTemplatePanel();
  const fileInput = container?.querySelector<HTMLInputElement>('input[type="file"][accept*=".md"]')!;
  Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
  await act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
  const editor = container?.querySelector<HTMLDivElement>(".compose-editor")!;
  await act(() => {
    editor.innerHTML = "<p>导入期间继续写的内容</p>";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await act(async () => finishRead(new TextEncoder().encode("# 原内容").buffer));
  expect(renderEmailTemplate).not.toHaveBeenCalled();
  expect(editor.textContent).toContain("导入期间继续写的内容");
});

test("a template file read never migrates into another compose session", async () => {
  let finishRead!: (value: ArrayBuffer) => void;
  const file = new File(["# 原内容"], "deferred.md", { type: "text/markdown" });
  Object.defineProperty(file, "arrayBuffer", { value: () => new Promise<ArrayBuffer>((resolve) => { finishRead = resolve; }) });
  const other = { ...session, compose_id: "hc_otherabcdefghijklmnopqrstuvwxyz", html_body: "<p>另一封邮件的正文</p>", text_body: "另一封邮件的正文" };
  const renderEmailTemplate = vi.fn().mockResolvedValue(renderedTemplateFixture);
  const api = createApi({ humanComposeSession: vi.fn().mockImplementation(async (id) => id === other.compose_id ? other : session), emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate });
  await mount(api);
  await openTemplatePanel();
  const fileInput = container?.querySelector<HTMLInputElement>('input[type="file"][accept*=".md"]')!;
  Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
  await act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
  await act(async () => root?.render(<ComposeMailView api={api} composeId={other.compose_id} undoBufferMs={0} />));
  await act(async () => finishRead(new TextEncoder().encode("# 原内容").buffer));
  expect(renderEmailTemplate).not.toHaveBeenCalled();
  expect(container?.querySelector(".compose-editor")?.textContent).toContain("另一封邮件的正文");
});

test("closing a pending template operation keeps a subsequently sent body unchanged", async () => {
  let finishRender!: (value: EmailTemplateRenderResult) => void;
  const api = createApi({
    emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture),
    renderEmailTemplate: vi.fn(() => new Promise<EmailTemplateRenderResult>((resolve) => { finishRender = resolve; })),
  });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  await act(() => container?.querySelector<HTMLButtonElement>('[aria-label="关闭邮件版式面板"]')?.click());
  await act(() => container?.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')?.click());
  expect(api.sendHumanCompose).toHaveBeenCalledTimes(1);
  await act(async () => finishRender(renderedTemplateFixture));
  expect(container?.querySelector(".compose-editor")?.textContent).toContain(session.text_body);
  expect(container?.querySelector(".compose-editor")?.textContent).not.toContain("异步返回的旧版式");
});

test("previews an office email template and applies it only after explicit confirmation", async () => {
  const emailTemplates = vi.fn().mockResolvedValue({
    schema_version: 1,
    templates: [
      {
        id: "bank-office",
        name: "日常正式办公",
        version: "1.0.0",
        description: "适合日常沟通和事项确认。",
        accentColor: "#003584",
        valid: true,
      },
      {
        id: "bank-minutes",
        name: "会议纪要与项目进展",
        version: "1.0.0",
        description: "适合会议纪要和行动项。",
        accentColor: "#003584",
        valid: true,
      },
    ],
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "static",
    },
  });
  const renderEmailTemplate = vi.fn().mockResolvedValue({
    schema_version: 1,
    template_id: "bank-office",
    format: "html",
    html: '<table role="presentation"><tr><td><h1 style="color:#003584">项目进展</h1><p>已完成需求确认。</p></td></tr></table>',
    warnings: [],
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "static",
    },
  });
  const api = createApi({ emailTemplates, renderEmailTemplate });
  await mount(api);

  const open = container?.querySelector<HTMLButtonElement>('button[aria-label="办公邮件模板"]');
  expect(open).toBeInstanceOf(HTMLButtonElement);
  await act(async () => {
    open!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(emailTemplates).toHaveBeenCalledTimes(1);
  expect(container?.textContent).toContain("会议纪要与项目进展");

  const editor = container?.querySelector<HTMLDivElement>(".compose-editor");
  editor!.innerHTML = "<p>项目进展</p><p>已完成需求确认。</p>";
  await act(() => editor!.dispatchEvent(new InputEvent("input", { bubbles: true })));

  const apply = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || [])
    .find((button) => button.textContent?.includes("预览当前正文"));
  expect(apply).toBeInstanceOf(HTMLButtonElement);
  await act(async () => {
    apply!.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renderEmailTemplate).toHaveBeenCalledWith({
    template_id: "bank-office",
    source: "<p>项目进展</p><p>已完成需求确认。</p>",
    source_format: "html",
  }, expect.any(AbortSignal));
  expect(editor?.innerHTML).toBe("<p>项目进展</p><p>已完成需求确认。</p>");
  const frame = container?.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]');
  expect(frame?.getAttribute("sandbox")).toBe("");
  expect(frame?.srcdoc).toContain("color:#003584");
  await act(() => templateAction("应用到正文").click());
  expect(editor?.innerHTML).toContain("color:#003584");
  expect(editor?.innerHTML).toContain("已完成需求确认");
});

test("imports Markdown into a staged template preview before applying it to the body", async () => {
  const emailTemplates = vi.fn().mockResolvedValue({
    schema_version: 1,
    templates: [{
      id: "bank-minutes",
      name: "会议纪要与项目进展",
      version: "1.0.0",
      description: "适合会议纪要和行动项。",
      accentColor: "#003584",
      valid: true,
    }],
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "static",
    },
  });
  const renderEmailTemplate = vi.fn().mockResolvedValue({
    schema_version: 1,
    template_id: "bank-minutes",
    format: "markdown",
    html: "<table><tr><td><h2>会议纪要</h2><ul><li>确认责任人</li></ul></td></tr></table>",
    warnings: [],
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "static",
    },
  });
  const api = createApi({ emailTemplates, renderEmailTemplate });
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="办公邮件模板"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const input = container?.querySelector<HTMLInputElement>('input[type="file"][accept*=".md"]');
  expect(input).toBeInstanceOf(HTMLInputElement);
  const file = new File(["# 会议纪要\n\n- 确认责任人"], "minutes.md", { type: "text/markdown" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => {
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await file.text();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renderEmailTemplate).toHaveBeenCalledWith({
    template_id: "bank-minutes",
    source: "# 会议纪要\n\n- 确认责任人",
    source_format: "markdown",
  }, expect.any(AbortSignal));
  expect(container?.querySelector(".compose-editor")?.textContent).toBe(session.text_body);
  expect(container?.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]')?.srcdoc).toContain("确认责任人");
  await act(() => templateAction("应用到正文").click());
  expect(container?.querySelector(".compose-editor")?.textContent).toContain("确认责任人");
});

test("does not apply a stale template render after the body changes", async () => {
  const emailTemplates = vi.fn().mockResolvedValue({
    schema_version: 1,
    templates: [{
      id: "bank-office",
      name: "日常正式办公",
      version: "1.0.0",
      description: "适合日常沟通和事项确认。",
      accentColor: "#003584",
      valid: true,
    }],
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "static",
    },
  });
  let resolveRender!: (value: EmailTemplateRenderResult) => void;
  const renderEmailTemplate = vi.fn().mockImplementation(() => new Promise<EmailTemplateRenderResult>((resolve) => {
    resolveRender = resolve;
  }));
  const api = createApi({ emailTemplates, renderEmailTemplate });
  await mount(api);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="办公邮件模板"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const editor = container?.querySelector<HTMLDivElement>(".compose-editor");
  expect(editor).toBeInstanceOf(HTMLDivElement);
  editor!.innerHTML = "<p>模板渲染开始时的正文</p>";
  await act(() => editor!.dispatchEvent(new InputEvent("input", { bubbles: true })));

  const apply = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") || [])
    .find((button) => button.textContent?.includes("预览当前正文"));
  expect(apply).toBeInstanceOf(HTMLButtonElement);
  await act(async () => {
    apply!.click();
    await Promise.resolve();
  });

  editor!.innerHTML = "<p>用户在等待期间继续输入</p>";
  await act(() => editor!.dispatchEvent(new InputEvent("input", { bubbles: true })));
  await act(async () => {
    resolveRender({
      schema_version: 1,
      template_id: "bank-office",
      format: "html",
      html: "<table><tr><td><p>不应覆盖的新版式</p></td></tr></table>",
      warnings: [],
      capabilities: {
        dynamic_html: false,
        interactive_controls: false,
        clickable_links: true,
        reason: "static",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(editor?.textContent).toContain("用户在等待期间继续输入");
  expect(editor?.textContent).not.toContain("不应覆盖的新版式");
  expect(container?.textContent).toContain("当前邮件或正文已变化");
});

test("recognizes supported Markdown, text and HTML import extensions", () => {
  expect(emailTemplateSourceFormat("brief.md")).toBe("markdown");
  expect(emailTemplateSourceFormat("brief.MARKDOWN")).toBe("markdown");
  expect(emailTemplateSourceFormat("brief.txt")).toBe("text");
  expect(emailTemplateSourceFormat("brief.html")).toBe("html");
  expect(emailTemplateSourceFormat("brief.HTM")).toBe("html");
  expect(emailTemplateSourceFormat("brief.pdf")).toBeNull();
});

test.each(["html", "htm"])("stages a sanitized .%s preview without changing recipients, subject or attachments", async (extension) => {
  const attachment: HumanComposeSession["attachments"][number] = {
    attachment_id: "ha_template_unchanged", filename: "original.pdf", media_type: "application/pdf", size: 10,
    content_hash: session.content_hash, status: "staged", created_at: session.created_at,
  };
  const withAttachment = { ...session, cc: ["cc@example.test"], bcc: ["bcc@example.test"], attachments: [attachment] };
  const html = '<html><body><h2 onclick="alert(1)">文件内容</h2><script>window.attack()</script><form><input value="secret"></form><a href="javascript:alert(1)">链接</a><a href="https://example.test/report" target="_blank">正常链接</a><p>可保留的正文</p></body></html>';
  const renderEmailTemplate = vi.fn().mockResolvedValue({ ...renderedTemplateFixture, html });
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(withAttachment), emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate });
  await mount(api);
  await openTemplatePanel();
  const fileInput = container?.querySelector<HTMLInputElement>('input[type="file"][accept*=".html"]')!;
  const file = new File([html], `preview.${extension}`, { type: "text/html" });
  Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
  await act(async () => { fileInput.dispatchEvent(new Event("change", { bubbles: true })); await file.text(); });
  expect(renderEmailTemplate).toHaveBeenCalledWith({ template_id: "bank-office", source: html, source_format: "html" }, expect.any(AbortSignal));
  const frame = container?.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]')!;
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.srcdoc).toContain("可保留的正文");
  expect(frame.srcdoc).not.toMatch(/<script|<form|onclick|javascript:/i);
  const previewDocument = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(previewDocument.querySelector("a[href]")).toBeNull();
  expect(previewDocument.querySelector("a[target]")).toBeNull();
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(withAttachment.html_body);
  expect(api.updateHumanCompose).not.toHaveBeenCalled();
  expect(input("主题").value).toBe(withAttachment.subject);
  expect(container?.querySelectorAll("[data-testid=recipient-chip]").length).toBe(3);
  expect(container?.textContent).toContain("original.pdf");
  await act(() => templateAction("应用到正文").click());
  expect(container?.querySelector(".compose-editor")?.textContent).toContain("可保留的正文");
  expect(container?.querySelector('.compose-editor a[href="https://example.test/report"]')).not.toBeNull();
  expect(container?.querySelector(".compose-editor script, .compose-editor form, .compose-editor [onclick]")).toBeNull();
  expect(input("主题").value).toBe(withAttachment.subject);
  expect(container?.querySelectorAll("[data-testid=recipient-chip]").length).toBe(3);
  expect(container?.textContent).toContain("original.pdf");
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
});

test("canceling a ready preview preserves the original body without scheduling a save", async () => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(renderedTemplateFixture) });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).not.toBeNull();
  await act(() => templateAction("取消预览").click());
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
  expect(container?.textContent).toContain("已取消预览，正文未改变");
  expect(api.updateHumanCompose).not.toHaveBeenCalled();
});

test("a ready template preview keeps Ctrl and Cmd Enter from sending the underlying body", async () => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(renderedTemplateFixture) });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  for (const modifier of ["ctrlKey", "metaKey"]) {
    const shortcut = new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, bubbles: true, cancelable: true });
    await act(() => templateAction("应用到正文").dispatchEvent(shortcut));
    expect(shortcut.defaultPrevented).toBe(true);
    expect(api.sendHumanCompose).not.toHaveBeenCalled();
    expect(container?.querySelector('iframe[title="邮件版式预览"]')).not.toBeNull();
    expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
    expect(container?.querySelector(".compose-template-sheet")?.textContent).toContain("请先应用预览，或取消预览并关闭面板，再发送邮件");
  }
});

test("a template operation synchronously blocks duplicate work, send and navigation until canceled", async () => {
  let finishRender!: (result: EmailTemplateRenderResult) => void;
  const renderEmailTemplate = vi.fn(() => new Promise<EmailTemplateRenderResult>((resolve) => { finishRender = resolve; }));
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate });
  let guard: (() => Promise<boolean>) | null = null;
  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, (next) => { guard = next; });
  await openTemplatePanel();
  let allowed = true;
  await act(async () => {
    templateAction("预览当前正文").click();
    templateAction("预览当前正文").click();
    container?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    allowed = await guard!();
  });
  expect(renderEmailTemplate).toHaveBeenCalledTimes(1);
  expect(allowed).toBe(false);
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  expect(container?.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')?.disabled).toBe(true);
  expect(container?.textContent).toContain("模板正在处理，请等待完成或取消预览");
  await act(() => templateAction("取消预览").click());
  const signal = (renderEmailTemplate.mock.calls as unknown as Array<[unknown, AbortSignal]>)[0][1];
  expect(signal.aborted).toBe(true);
  await act(async () => { allowed = await guard!(); });
  expect(allowed).toBe(true);
  await act(async () => finishRender(renderedTemplateFixture));
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
});

test("a late template render cannot create a preview after the same session becomes sent", async () => {
  let finishRender!: (result: EmailTemplateRenderResult) => void;
  const api = createApi({
    emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture),
    renderEmailTemplate: vi.fn(() => new Promise<EmailTemplateRenderResult>((resolve) => { finishRender = resolve; })),
  });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  const sent = { ...session, status: "sent_verified" as const, html_body: "<p>服务器确认的发送正文</p>", text_body: "服务器确认的发送正文" };
  const refreshedApi = { ...api, humanComposeSession: vi.fn().mockResolvedValue(sent) };
  await act(async () => root?.render(<ComposeMailView api={refreshedApi} composeId={session.compose_id} undoBufferMs={0} />));
  await act(async () => finishRender(renderedTemplateFixture));
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(sent.html_body);
  expect(container?.querySelector(".compose-editor")?.getAttribute("contenteditable")).toBe("false");
});

test("a preview follows the same new draft through its first acknowledged autosave", async () => {
  vi.useFakeTimers();
  let finishCreate!: (result: HumanComposeSession) => void;
  let finishRender!: (result: EmailTemplateRenderResult) => void;
  const api = createApi({
    createHumanCompose: vi.fn(() => new Promise<HumanComposeSession>((resolve) => { finishCreate = resolve; })),
    emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture),
    renderEmailTemplate: vi.fn(() => new Promise<EmailTemplateRenderResult>((resolve) => { finishRender = resolve; })),
  });
  await mount(api, null, undefined, { mode: "new", fresh: true });
  const editor = container?.querySelector<HTMLDivElement>(".compose-editor")!;
  await act(() => {
    editor.innerHTML = "<p>首次保存正文</p>";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(api.createHumanCompose).toHaveBeenCalledTimes(1);
  await act(async () => finishCreate({ ...session, to: [], subject: "", html_body: "<p>首次保存正文</p>", text_body: "首次保存正文" }));
  await act(async () => finishRender(renderedTemplateFixture));
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).not.toBeNull();
  expect(container?.textContent).not.toContain("当前邮件或正文已变化");
  await act(() => templateAction("应用到正文").click());
  const appliedBody = editor.innerHTML;
  expect(appliedBody).toContain("异步返回的旧版式");
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(api.createHumanCompose).toHaveBeenCalledTimes(1);
  const lastSave = (api.updateHumanCompose as ReturnType<typeof vi.fn>).mock.calls.at(-1);
  expect(lastSave?.[0]).toBe(session.compose_id);
  expect(lastSave?.[1]).toMatchObject({ html_body: appliedBody });
});

test("changing the selected template or body invalidates an already rendered preview", async () => {
  const api = createApi({
    emailTemplates: vi.fn().mockResolvedValue({ ...officeTemplateFixture, templates: [...officeTemplateFixture.templates, { ...officeTemplateFixture.templates[0], id: "bank-minutes", name: "会议纪要" }] }),
    renderEmailTemplate: vi.fn().mockImplementation(async ({ template_id }) => ({ ...renderedTemplateFixture, template_id })),
  });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  await act(() => container?.querySelector<HTMLButtonElement>('[data-template-id="bank-minutes"]')?.click());
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  await act(() => templateAction("预览当前正文").click());
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).not.toBeNull();
  const editor = container?.querySelector<HTMLDivElement>(".compose-editor")!;
  await act(() => {
    editor.innerHTML = "<p>预览后再次更新正文</p>";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  expect(container?.textContent).toContain("当前邮件或正文已变化");
  expect(editor.textContent).toBe("预览后再次更新正文");
});

test.each(["oversize", "invalid UTF-8", "unsupported extension"])("rejects %s template imports before rendering", async (problem) => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn() });
  await mount(api);
  await openTemplatePanel();
  const file = new File(["body"], problem === "unsupported extension" ? "body.pdf" : "body.html", { type: "text/html" });
  if (problem === "oversize") Object.defineProperty(file, "size", { value: 512 * 1024 + 1 });
  if (problem === "invalid UTF-8") Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([255]).buffer });
  const fileInput = container?.querySelector<HTMLInputElement>('input[type="file"][accept*=".html"]')!;
  Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
  await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
  expect(api.renderEmailTemplate).not.toHaveBeenCalled();
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
  expect(container?.querySelector(".compose-template-sheet__error")?.textContent).toContain(problem === "oversize" ? "512 KB" : problem === "invalid UTF-8" ? "UTF-8" : "仅支持");
});

test("automatically closes snippets and shortcuts popovers on outside click and Escape", async () => {
  const api = createApi();
  await mount(api);

  const form = container?.querySelector("form");
  const snippetsBtn = container?.querySelector(".compose-toolbar__snippets-btn") as HTMLButtonElement;
  expect(snippetsBtn).toBeTruthy();

  // 1. Open snippets popover
  await act(() => {
    snippetsBtn.click();
  });
  expect(container?.querySelector(".compose-snippets-popover")).toBeTruthy();

  // 2. Click outside (document mousedown) should auto-close
  await act(() => {
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(container?.querySelector(".compose-snippets-popover")).toBeFalsy();

  // 3. Open snippets popover again and press Escape
  await act(() => {
    snippetsBtn.click();
  });
  expect(container?.querySelector(".compose-snippets-popover")).toBeTruthy();
  const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(() => {
    form?.dispatchEvent(escapeEvent);
  });
  expect(container?.querySelector(".compose-snippets-popover")).toBeFalsy();

  // 4. Test shortcuts popover outside click
  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const shortcutsBtn = container?.querySelector('button[aria-label="快捷键提示"]') as HTMLButtonElement;
  expect(shortcutsBtn).toBeTruthy();
  await act(() => {
    shortcutsBtn.click();
  });
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeTruthy();

  await act(() => {
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(container?.querySelector(".compose-shortcuts-popover")).toBeFalsy();
});

test("closes recent drafts popover on outside click and Escape", async () => {
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [], total: 0, next: null }),
  });
  await mount(api);
  const recentBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.includes("最近撰写")) as HTMLButtonElement;
  expect(recentBtn).toBeTruthy();

  // Open popover
  await act(async () => recentBtn.click());
  expect(container?.querySelector(".compose-drafts-popover")).toBeTruthy();

  // Click outside closes popover
  await act(() => {
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(container?.querySelector(".compose-drafts-popover")).toBeFalsy();

  // Open popover again and press Escape
  await act(async () => recentBtn.click());
  expect(container?.querySelector(".compose-drafts-popover")).toBeTruthy();
  await act(() => {
    container?.querySelector(".compose-drafts-menu")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(container?.querySelector(".compose-drafts-popover")).toBeFalsy();
});

test("shows anti-ambiguity notice, mode badges, and status badges in recent drafts popover", async () => {
  const draftReply = {
    ...session,
    compose_id: "hc_reply12345678901234567890123456",
    subject: "回复：项目进度",
    intent: { mode: "reply" as const, reply_scope: "sender" as const, source: null },
    status: "editing" as const,
  };
  const draftFailed = {
    ...session,
    compose_id: "hc_failed1234567890123456789012345",
    subject: "周报发送失败",
    intent: { mode: "new" as const, reply_scope: "sender" as const, source: null },
    status: "failed" as const,
  };
  const draftUnverified = {
    ...session,
    compose_id: "hc_unverified123456789012345678901",
    subject: "会议纪要待核验",
    intent: { mode: "forward" as const, reply_scope: "sender" as const, source: null },
    status: "sent_unverified" as const,
  };
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({
      schema_version: 1,
      items: [draftReply, draftFailed, draftUnverified],
      total: 3,
      next: null,
    }),
  });
  await mount(api);
  const recentBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.includes("最近撰写")) as HTMLButtonElement;
  await act(async () => recentBtn.click());

  const popover = container?.querySelector(".compose-drafts-popover");
  expect(popover).toBeTruthy();
  // Anti-ambiguity banner and header
  expect(popover?.textContent).toContain("本地撰写记录");
  expect(popover?.textContent).toContain("我的撰写");
  expect(popover?.textContent).toContain("Agent 起草的邮件可在「草稿箱」中审阅");

  // Mode badges
  expect(popover?.querySelector(".compose-draft-badge--mode-reply")?.textContent?.trim()).toBe("回复");
  expect(popover?.querySelector(".compose-draft-badge--mode-reply svg")).toBeTruthy();
  expect(popover?.querySelector(".compose-draft-badge--mode-forward")?.textContent?.trim()).toBe("转发");
  expect(popover?.querySelector(".compose-draft-badge--mode-forward svg")).toBeTruthy();
  expect(popover?.querySelector(".compose-draft-badge--mode-new")?.textContent?.trim()).toBe("新写");
  expect(popover?.querySelector(".compose-draft-badge--mode-new svg")).toBeTruthy();

  // Status badges
  expect(popover?.querySelector(".compose-draft-badge--failed")?.textContent).toBe("发送失败");
  expect(popover?.querySelector(".compose-draft-badge--unverified")?.textContent).toBe("待核验");
});

test("discards an inactive draft item directly from the recent drafts popover", async () => {
  const other = { ...session, compose_id: "hc_otherdraft12345678901234567890", subject: "待丢弃草稿", version: 1 };
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [other], total: 1, next: null }),
  });
  await mount(api);
  const recentBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.includes("最近撰写")) as HTMLButtonElement;
  await act(async () => recentBtn.click());

  const discardBtn = container?.querySelector(".compose-drafts-popover__discard-btn") as HTMLButtonElement;
  expect(discardBtn).toBeTruthy();
  await act(async () => discardBtn.click());

  expect(api.discardHumanCompose).toHaveBeenCalledWith(other.compose_id, other.version);
  expect(container?.querySelector(".compose-drafts-popover")?.textContent).toContain("暂无未发出的本地撰写草稿");
});

test("displays alert badge on recent drafts button when there is a failed or unverified draft", async () => {
  const failedDraft = { ...session, compose_id: "hc_failed_alert_test12345678901", status: "failed" as const };
  const api = createApi({
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [failedDraft], total: 1, next: null }),
  });
  await mount(api);
  const alertBadge = container?.querySelector(".compose-recent-badge--danger");
  expect(alertBadge).toBeTruthy();
  expect(alertBadge?.getAttribute("title")).toBe("有发送失败的写信记录待处理");
});

test("saves pending edits before returning and keeps the editor locked until acknowledgement", async () => {
  vi.useFakeTimers();
  let finishSave!: (value: HumanComposeSession) => void;
  const update = vi.fn().mockImplementation(() => new Promise<HumanComposeSession>((resolve) => { finishSave = resolve; }));
  const onExit = vi.fn();
  await mount(createApi({ updateHumanCompose: update }), session.compose_id, undefined, undefined, 0, undefined, onExit);
  const subjectInput = input("主题");
  await act(() => {
    subjectInput.value = "返回前必须保存";
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => (container?.querySelector("[data-testid=compose-exit]") as HTMLButtonElement).click());
  expect(onExit).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][1].subject).toBe("返回前必须保存");
  expect(subjectInput.disabled).toBe(true);
  await act(async () => finishSave({ ...session, subject: "返回前必须保存", version: 2 }));
  expect(onExit).toHaveBeenCalledTimes(1);
});

test("return waits for an in-flight save and flushes newer content using its acknowledged version", async () => {
  vi.useFakeTimers();
  let finishFirstSave!: (value: HumanComposeSession) => void;
  const update = vi.fn()
    .mockImplementationOnce(() => new Promise<HumanComposeSession>((resolve) => { finishFirstSave = resolve; }))
    .mockImplementation(async (_id, payload) => ({ ...session, ...payload, version: 3 }));
  const onExit = vi.fn();
  await mount(createApi({ updateHumanCompose: update }), session.compose_id, undefined, undefined, 0, undefined, onExit);
  const subjectInput = input("主题");
  await act(() => {
    subjectInput.value = "第一版";
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(800));
  await act(() => {
    subjectInput.value = "第二版";
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => (container?.querySelector("[data-testid=compose-exit]") as HTMLButtonElement).click());
  expect(update).toHaveBeenCalledTimes(1);
  expect(onExit).not.toHaveBeenCalled();
  await act(async () => finishFirstSave({ ...session, subject: "第一版", version: 2 }));
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1][1]).toMatchObject({ subject: "第二版", expected_version: 2 });
  expect(onExit).toHaveBeenCalledTimes(1);
});

test("failed save keeps the user in compose and preserves the recovery copy", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockRejectedValue(new Error("测试保存失败"));
  const onExit = vi.fn();
  await mount(createApi({ updateHumanCompose: update }), session.compose_id, undefined, undefined, 0, undefined, onExit);
  await act(() => {
    input("主题").value = "不能丢失的内容";
    input("主题").dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => (container?.querySelector("[data-testid=compose-exit]") as HTMLButtonElement).click());
  expect(onExit).not.toHaveBeenCalled();
  expect(input("主题").value).toBe("不能丢失的内容");
  expect(input("主题").disabled).toBe(false);
  expect(container?.textContent).toContain("草稿尚未保存完成");
  expect(window.localStorage.getItem(draftBackupKey(session.compose_id))).toContain("不能丢失的内容");
});

test("the registered navigation guard refuses an unfinished recipient and focuses that input", async () => {
  const api = createApi();
  let guard: (() => Promise<boolean>) | null = null;
  const register = (next: typeof guard) => { guard = next; };
  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, register);
  const recipient = input("收件人");
  await act(() => {
    recipient.value = "未完成的地址";
    recipient.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let allowed = true;
  await act(async () => { allowed = await guard!(); });
  expect(allowed).toBe(false);
  expect(document.activeElement).toBe(recipient);
  expect(recipient.value).toBe("未完成的地址");
  expect(api.updateHumanCompose).not.toHaveBeenCalled();
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await act(() => root?.unmount());
  root = undefined;
  expect(guard).toBeNull();
});

test("undo countdown freezes the submitted content and blocks navigation until cancelled", async () => {
  vi.useFakeTimers();
  const api = createApi();
  let guard: (() => Promise<boolean>) | null = null;
  await mount(api, session.compose_id, undefined, undefined, 5000, undefined, undefined, (next) => { guard = next; });
  await act(() => (container?.querySelector("[data-testid=compose-send]") as HTMLButtonElement).click());
  expect(input("主题").disabled).toBe(true);
  expect(container?.querySelector(".compose-editor")?.getAttribute("contenteditable")).toBe("false");
  let allowed = true;
  await act(async () => { allowed = await guard!(); });
  expect(allowed).toBe(false);
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  await act(() => (container?.querySelector("[data-testid=compose-undo-btn]") as HTMLButtonElement).click());
  expect(input("主题").disabled).toBe(false);
  expect(container?.querySelector(".compose-editor")?.getAttribute("contenteditable")).toBe("true");
  await act(async () => { allowed = await guard!(); });
  expect(allowed).toBe(true);
});

test("a fresh new-mail request opens an empty local editor without resuming the previous draft", async () => {
  window.localStorage.setItem("zymail.compose_id", session.compose_id);
  const api = createApi();
  await mount(api, null, undefined, { mode: "new", fresh: true });
  expect(api.humanComposeSession).not.toHaveBeenCalled();
  expect(api.createHumanCompose).not.toHaveBeenCalled();
  expect(input("主题").value).toBe("");
  expect(container?.querySelector(".compose-editor")?.textContent).toBe("");
});

test("navigation receives the newly saved compose identity before the guard allows leaving", async () => {
  vi.useFakeTimers();
  let finishCreate!: (result: HumanComposeSession) => void;
  const create = vi.fn(() => new Promise<HumanComposeSession>((resolve) => { finishCreate = resolve; }));
  let latestId = "";
  const onSessionChange = vi.fn((next: HumanComposeSession) => { latestId = next.compose_id; });
  let guard: (() => Promise<boolean>) | null = null;
  await mount(createApi({ createHumanCompose: create }), null, undefined, { mode: "new", fresh: true }, 0, undefined, undefined, (next) => { guard = next; }, undefined, onSessionChange);
  expect(latestId).toBe("");
  await act(() => {
    input("主题").value = "搜索资料后继续写";
    input("主题").dispatchEvent(new Event("input", { bubbles: true }));
  });
  let leaving!: Promise<boolean>;
  let idAtReturn = "";
  await act(() => {
    leaving = guard!().then((allowed) => { idAtReturn = latestId; return allowed; });
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(latestId).toBe("");
  await act(async () => finishCreate({ ...session, subject: "搜索资料后继续写" }));
  expect(await leaving).toBe(true);
  expect(idAtReturn).toBe(session.compose_id);
  expect(onSessionChange).toHaveBeenCalledTimes(2);
  expect(onSessionChange).toHaveBeenLastCalledWith(expect.objectContaining({ compose_id: session.compose_id, subject: "搜索资料后继续写" }));
});

test("an explicit compose id resumes the selected reply draft", async () => {
  const reply = { ...session, intent: { ...session.intent!, mode: "reply" as const }, subject: "回复：继续处理" };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(reply) });
  await mount(api, reply.compose_id, undefined, { mode: "new" });
  expect(api.humanComposeSession).toHaveBeenCalledWith(reply.compose_id);
  expect(api.createHumanCompose).not.toHaveBeenCalled();
  expect(input("主题").value).toBe(reply.subject);
  expect(container?.querySelector("h1")?.textContent).toBe("回复邮件");
});

test("readiness explains missing fields and keeps send disabled until complete", async () => {
  const incomplete = { ...session, subject: "", html_body: "<p><br></p>", text_body: "" };
  const api = createApi({ humanComposeSession: vi.fn().mockResolvedValue(incomplete) });
  await mount(api);
  expect(container?.querySelector("[data-testid=compose-readiness]")).toBeNull();
  expect((container?.querySelector("[data-testid=compose-send]") as HTMLButtonElement).disabled).toBe(true);
  expect(container?.querySelector("#compose-send-hint")?.textContent).toContain("待补充：主题、正文");
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
});

test("a stalled save releases the navigation lock after a bounded wait without replaying the write", async () => {
  vi.useFakeTimers();
  const update = vi.fn().mockImplementation(() => new Promise<HumanComposeSession>(() => {}));
  const onExit = vi.fn();
  await mount(createApi({ updateHumanCompose: update }), session.compose_id, undefined, undefined, 0, undefined, onExit);
  await act(() => {
    input("主题").value = "服务暂未响应时保留";
    input("主题").dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => (container?.querySelector("[data-testid=compose-exit]") as HTMLButtonElement).click());
  expect(input("主题").disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(10001); });
  expect(onExit).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
  expect(input("主题").disabled).toBe(false);
  expect(container?.textContent).toContain("保存暂未响应，已保留本机恢复副本");
  expect(window.localStorage.getItem(draftBackupKey(session.compose_id))).toContain("服务暂未响应时保留");
});

test("a ready template preview blocks sending the underlying draft body", async () => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(renderedTemplateFixture) });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  await act(async () => {
    container?.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("请先应用邮件模板预览，或取消预览后再发送。");
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
});

test("closing the template panel states that the preview was not applied", async () => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(renderedTemplateFixture) });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).not.toBeNull();
  await openTemplatePanel();
  expect(container?.querySelector('iframe[title="邮件版式预览"]')).toBeNull();
  expect(container?.querySelector(".compose-document-bar__note")?.textContent).toContain("模板面板已关闭，预览未应用，正文保持不变。");
  expect(container?.querySelector(".compose-editor")?.innerHTML).toBe(session.html_body);
  expect(api.updateHumanCompose).not.toHaveBeenCalled();
});

test("the send shortcut without a preview asks to close the panel instead of applying one", async () => {
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(renderedTemplateFixture) });
  await mount(api);
  await openTemplatePanel();
  const shortcut = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true });
  await act(() => container?.querySelector("form")?.dispatchEvent(shortcut));
  expect(shortcut.defaultPrevented).toBe(true);
  expect(api.sendHumanCompose).not.toHaveBeenCalled();
  expect(container?.textContent).toContain("请先关闭模板面板，再发送邮件。");
  expect(container?.textContent).not.toContain("请先应用预览");
});

test("a preview from an untrusted render result is sanitized and deactivated before it is shown or applied", async () => {
  const hostile = {
    schema_version: 1,
    template_id: "bank-office",
    format: "html",
    html: '<div data-mail-block="body"><h2>审查样例</h2><script>alert(1)</script>'
      + '<p onclick="alert(2)">保留段落</p>'
      + '<img src="https://example.test/track.png" onerror="alert(3)">'
      + '<iframe src="https://example.test/inner"></iframe>'
      + '<a href="javascript:alert(4)" target="_blank">危险链接</a>'
      + '<a href="https://example.test/ok" target="_blank">安全链接</a></div>',
    warnings: [],
  };
  const api = createApi({ emailTemplates: vi.fn().mockResolvedValue(officeTemplateFixture), renderEmailTemplate: vi.fn().mockResolvedValue(hostile) });
  await mount(api);
  await openTemplatePanel();
  await act(() => templateAction("预览当前正文").click());
  const frame = container?.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]');
  expect(frame).not.toBeNull();
  expect(frame?.getAttribute("sandbox")).toBe("");
  expect(frame?.srcdoc).toContain("保留段落");
  expect(frame?.srcdoc).not.toMatch(/<script|<iframe|\son[a-z]+=|javascript:/i);
  const parsedPreview = new DOMParser().parseFromString(frame?.srcdoc || "", "text/html");
  const previewLinks = Array.from(parsedPreview.querySelectorAll("a"));
  expect(previewLinks.length).toBeGreaterThan(0);
  for (const link of previewLinks) {
    expect(link.hasAttribute("href")).toBe(false);
    expect(link.hasAttribute("target")).toBe(false);
    expect(link.getAttribute("tabindex")).toBe("-1");
  }
  await act(() => templateAction("应用到正文").click());
  const editor = container?.querySelector(".compose-editor");
  expect(editor?.textContent).toContain("审查样例");
  expect(editor?.innerHTML).not.toMatch(/<script|<iframe|\son[a-z]+=|javascript:/i);
  expect(editor?.querySelector('a[href="https://example.test/ok"]')).not.toBeNull();
});

test("reply tracking falls back to source email thread_id when emailByMid returns null", async () => {
  const verified = { ...session, status: "sent_verified" as const, version: 3, sent_api_mid: "1:sent-mid", subject: "Re: 联调窗口", to: ["partner@example.com"] };
  const emailByMid = vi.fn().mockResolvedValue(null);
  const createSituation = vi.fn().mockResolvedValue({
    situation: { situation_id: "sit_fallback_900", version: 1 },
    links: { email_ids: [900], thread_ids: ["th-source-900"] },
    history: [],
    request_id: "req_fallback",
    version: 1,
  });
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/emails/900") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ email: { id: 900, thread_id: "th-source-900", pending_action_count: 0 } }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchSpy);

  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(verified),
    emailByMid,
    createSituation,
    situationMatch: vi.fn().mockResolvedValue({ situation: null }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ComposeMailView composeId={session.compose_id} api={api} launch={{ mode: "reply", sourceEmailId: 900 }} />,
    );
  });

  const trackTrigger = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("跟踪对方回复"),
  );
  await act(async () => {
    trackTrigger?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSituation).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "waiting",
      email_ids: [900],
      thread_ids: ["th-source-900"],
    }),
  );
  expect(container.textContent).toContain("对方回信或到跟进日将自动提醒");
});

test("multi-turn reply reuses matched open situation by reviewing inbound and updating to waiting instead of creating a duplicate", async () => {
  const verified = { ...session, status: "sent_verified" as const, version: 3, sent_api_mid: "1:sent-round2", subject: "Re: 联调窗口", to: ["partner@example.com"] };
  const createSituation = vi.fn();
  const reviewSituation = vi.fn().mockResolvedValue({ situation: { version: 4 }, version: 4 });
  const updateSituation = vi.fn().mockResolvedValue({ situation: { version: 5 }, version: 5 });
  const attachSituationEmail = vi.fn().mockResolvedValue({ situation: { version: 3 }, version: 3 });

  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(verified),
    emailByMid: vi.fn().mockResolvedValue({
      id: 905,
      subject: "Re: 联调窗口",
      from_name: "Me",
      from_addr: "me@example.com",
      date: "2026-09-08T12:00:00+08:00",
      thread_id: "th-900",
      snippet: "已更新计划",
      text_body: "已更新计划",
    }),
    situationMatch: vi.fn().mockResolvedValue({
      situation: {
        situation_id: "sit_existing_900",
        version: 2,
        title: "联调窗口",
        status: "waiting",
        waiting_on: "partner@example.com",
        next_follow_up_at: null,
        reviewed_inbound_id: 900,
        latest_inbound_id: 904,
        email_ids: [900],
        thread_ids: ["th-900"],
      },
    }),
    createSituation,
    attachSituationEmail,
    reviewSituation,
    updateSituation,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ComposeMailView composeId={session.compose_id} api={api} launch={{ mode: "reply", sourceEmailId: 900 }} />,
    );
  });

  const trackTrigger = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("跟踪对方回复"),
  );
  await act(async () => {
    trackTrigger?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("已存在关联跟踪");

  const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSituation).not.toHaveBeenCalled();
  expect(attachSituationEmail).toHaveBeenCalledWith("sit_existing_900", {
    expected_version: 2,
    email_id: 905,
  });
  expect(reviewSituation).toHaveBeenCalledWith("sit_existing_900", {
    expected_version: 3,
    observed_inbound_id: 904,
  });
  expect(updateSituation).toHaveBeenCalledWith(
    "sit_existing_900",
    expect.objectContaining({
      expected_version: 4,
      status: "waiting",
    }),
  );
  expect(container.textContent).toContain("已更新「今日 → 等待中」的跟进计划");
});

test("new compose tracking without thread_id shows follow-up-only notice until thread index syncs", async () => {
  const verified = { ...session, status: "sent_verified" as const, version: 3, sent_api_mid: "1:sent-new", subject: "新发起项目沟通", to: ["vendor@example.com"] };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(verified),
    emailByMid: vi.fn().mockResolvedValue(null),
    situationMatch: vi.fn().mockResolvedValue({ situation: null }),
    createSituation: vi.fn().mockResolvedValue({
      situation: { situation_id: "sit_no_thread", version: 1 },
      links: { email_ids: [], thread_ids: [] },
      history: [],
      request_id: "req_nt",
      version: 1,
    }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} />);
  });

  const trackTrigger = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("跟踪对方回复"),
  );
  await act(async () => trackTrigger?.click());

  const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("将在跟进日提醒（待发件会话索引同步后再自动感知回信）");
});

test("dismisses discard confirmation on Escape and exposes aria-haspopup on recent drafts button", async () => {
  const draftSession = {
    ...session,
    subject: "周报草稿",
    html_body: "<p>待发送内容</p>",
    text_body: "待发送内容",
  };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(draftSession),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={draftSession.compose_id} api={api} />);
  });

  const recentBtn = container.querySelector(".compose-recent-btn") as HTMLButtonElement;
  expect(recentBtn).not.toBeNull();
  expect(recentBtn.getAttribute("aria-haspopup")).toBe("dialog");

  const discardBtn = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "放弃",
  ) as HTMLButtonElement;
  expect(discardBtn).toBeDefined();
  await act(async () => discardBtn.click());
  expect(container.textContent).toContain("放弃后，这封邮件的正文和附件将无法从写邮件页面恢复");

  const form = container.querySelector("form.compose-form") as HTMLFormElement;
  expect(form).not.toBeNull();
  await act(async () => {
    form.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(container.textContent).not.toContain("放弃后，这封邮件的正文和附件将无法从写邮件页面恢复");
});

test("exposes toolbar ARIA states and traps focus in attachment guard dialog", async () => {
  const guardSession = {
    ...session,
    to: ["bob@example.com"],
    subject: "请查收附件",
    html_body: "<p>详见附件文档</p>",
    text_body: "详见附件文档",
    attachments: [],
  };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(guardSession),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={guardSession.compose_id} api={api} />);
  });

  const boldBtn = container.querySelector('button[aria-label="加粗"]') as HTMLButtonElement;
  const linkBtn = container.querySelector('button[aria-label="插入链接"]') as HTMLButtonElement;
  const snippetsBtn = container.querySelector('button[aria-label="常用语与模板"]') as HTMLButtonElement;
  const moreFormatsBtn = container.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']");
  expect(moreFormatsBtn?.getAttribute("aria-haspopup")).toBe("menu");
  expect(moreFormatsBtn?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => moreFormatsBtn?.click());
  const shortcutsBtn = container.querySelector('button[aria-label="快捷键提示"]') as HTMLButtonElement;
  expect(boldBtn.getAttribute("aria-pressed")).toBe("false");
  expect(linkBtn.getAttribute("aria-haspopup")).toBe("dialog");
  expect(linkBtn.getAttribute("aria-expanded")).toBe("false");
  expect(snippetsBtn.getAttribute("aria-haspopup")).toBe("dialog");
  expect(snippetsBtn.getAttribute("aria-expanded")).toBe("false");
  expect(shortcutsBtn.getAttribute("aria-haspopup")).toBe("dialog");
  expect(shortcutsBtn.getAttribute("aria-expanded")).toBe("false");

  const sendBtn = container.querySelector('[data-testid="compose-send"]') as HTMLButtonElement;
  await act(async () => {
    sendBtn.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });

  const backdrop = container.querySelector(".compose-modal-backdrop") as HTMLDivElement;
  const dialog = container.querySelector(".compose-attachment-guard-modal") as HTMLDivElement;
  expect(backdrop.getAttribute("role")).toBe("presentation");
  expect(dialog.getAttribute("role")).toBe("dialog");
  expect(dialog.getAttribute("aria-modal")).toBe("true");

  const addBtn = container.querySelector('[data-testid="guard-add-attachment"]') as HTMLButtonElement;
  const sendAnywayBtn = container.querySelector('[data-testid="guard-send-anyway"]') as HTMLButtonElement;
  expect(document.activeElement).toBe(addBtn);

  await act(async () => {
    sendAnywayBtn.focus();
    backdrop.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(addBtn);

  const attachInput = container.querySelector('[data-testid="compose-attachment-input"]') as HTMLInputElement;
  const clickSpy = vi.spyOn(attachInput, "click");
  await act(async () => {
    addBtn.click();
  });
  expect(clickSpy).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".compose-modal-backdrop")).toBeNull();
});

test("supports subject one-click clear, zen-mode footer exit, shortcuts close button, and snippets popover without a search box", async () => {
  const polishSession = {
    ...session,
    subject: "季度预算评审",
    html_body: "<p>正文内容</p>",
    text_body: "正文内容",
  };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(polishSession),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={polishSession.compose_id} api={api} />);
  });

  // 1. Subject clear button clears subject and retains focus on #compose-subject
  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject");
  const clearSubjectBtn = container.querySelector<HTMLButtonElement>('button[aria-label="清空主题"]');
  expect(subjectInput?.value).toBe("季度预算评审");
  expect(clearSubjectBtn).not.toBeNull();
  await act(async () => clearSubjectBtn!.click());
  expect(subjectInput?.value).toBe("");
  expect(document.activeElement).toBe(subjectInput);
  expect(container.querySelector('button[aria-label="清空主题"]')).toBeNull();

  // 2. Zen mode shows quick exit button in editor footer
  const zenToggle = container.querySelector<HTMLButtonElement>('[data-testid="compose-zen-toggle"]');
  expect(container.querySelector(".compose-zen-exit-btn")).toBeNull();
  await act(async () => zenToggle?.click());
  const zenExitBtn = container.querySelector<HTMLButtonElement>(".compose-zen-exit-btn");
  expect(zenExitBtn).not.toBeNull();
  await act(async () => zenExitBtn!.click());
  expect(container.querySelector(".compose-zen-exit-btn")).toBeNull();

  // 3. Shortcuts popover exposes close button and closes cleanly
  await act(async () => container!.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const shortcutsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="快捷键提示"]');
  await act(async () => shortcutsBtn?.click());
  const shortcutsClose = container.querySelector<HTMLButtonElement>('button[aria-label="关闭快捷键面板"]');
  expect(shortcutsClose).not.toBeNull();
  await act(async () => shortcutsClose!.click());
  expect(container.querySelector(".compose-shortcuts-popover")).toBeNull();

  // 4. Snippets popover opens without a search box and renders quick snippets
  const snippetsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="常用语与模板"]');
  await act(async () => snippetsBtn?.click());
  expect(container.querySelector(".compose-snippets-popover")).not.toBeNull();
  expect(container.querySelector('input[aria-label="筛选常用语"]')).toBeNull();
  expect(container.querySelector('input[type="search"]')).toBeNull();
  expect(container.querySelectorAll(".compose-snippet-btn").length).toBeGreaterThan(0);
});

test("sends in a single click right after editing by flushing unsaved changes first", async () => {
  const updatedSession = {
    ...session,
    version: 2,
    subject: "更新后的主题",
    html_body: "<p>正文内容</p>",
    text_body: "正文内容",
  };
  const updateHumanCompose = vi.fn().mockResolvedValue(updatedSession);
  const sendHumanCompose = vi.fn().mockResolvedValue({
    compose_id: updatedSession.compose_id,
    status: "sent_verified",
    send_id: "send_single_click_1",
    sent_api_mid: "mid_single_click_1",
    session: { ...updatedSession, status: "sent_verified" },
  });
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(session),
    updateHumanCompose,
    sendHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
  const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;

  await act(async () => {
    setter?.call(subjectInput, "更新后的主题");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Immediately after typing (dirty = true, before autosave debounce), Send stays enabled.
  expect(sendBtn.disabled).toBe(false);
  expect(sendBtn.textContent).toContain("发送");

  await act(async () => {
    sendBtn.click();
  });

  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(updateHumanCompose).toHaveBeenCalledWith(
    session.compose_id,
    expect.objectContaining({ expected_version: 1, subject: "更新后的主题" }),
    undefined,
    expect.any(Object),
  );
  expect(sendHumanCompose).toHaveBeenCalledTimes(1);
  expect(sendHumanCompose).toHaveBeenCalledWith(
    session.compose_id,
    expect.objectContaining({ expected_version: 2 }),
    expect.any(AbortSignal),
  );
});

test("sends in a single Cmd+Enter keypress right after editing without requiring a second press", async () => {
  const updatedSession = {
    ...session,
    version: 2,
    subject: "快捷键直发主题",
    html_body: "<p>正文内容</p>",
    text_body: "正文内容",
  };
  const updateHumanCompose = vi.fn().mockResolvedValue(updatedSession);
  const sendHumanCompose = vi.fn().mockResolvedValue({
    compose_id: updatedSession.compose_id,
    status: "sent_verified",
    send_id: "send_shortcut_1",
    sent_api_mid: "mid_shortcut_1",
    session: { ...updatedSession, status: "sent_verified" },
  });
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(session),
    updateHumanCompose,
    sendHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "快捷键直发主题");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => {
    subjectInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
  });

  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(sendHumanCompose).toHaveBeenCalledTimes(1);
  expect(sendHumanCompose).toHaveBeenCalledWith(
    session.compose_id,
    expect.objectContaining({ expected_version: 2 }),
    expect.any(AbortSignal),
  );
});

test("commits a valid unconfirmed recipient and sends a fresh draft in a single click", async () => {
  const createdSession = {
    ...session,
    compose_id: "cmp_fresh_1",
    version: 1,
    to: ["alice@example.com"],
    subject: "新邮件主题",
    html_body: "<p>测试正文</p>",
    text_body: "测试正文",
  };
  const createHumanCompose = vi.fn().mockResolvedValue(createdSession);
  const sendHumanCompose = vi.fn().mockResolvedValue({
    compose_id: createdSession.compose_id,
    status: "sent_verified",
    send_id: "send_fresh_1",
    sent_api_mid: "mid_fresh_1",
    session: { ...createdSession, status: "sent_verified" },
  });
  const api = createApi({
    createHumanCompose,
    sendHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView api={api} undoBufferMs={0} />);
  });

  const toInput = container.querySelector<HTMLInputElement>('input[aria-label="收件人"]')!;
  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
  const editor = container.querySelector<HTMLDivElement>(".compose-editor")!;
  const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;

  // Type subject and body first, then type a valid recipient WITHOUT pressing Enter.
  await act(async () => {
    setter?.call(subjectInput, "新邮件主题");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
    editor.innerHTML = "<p>测试正文</p>";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    setter?.call(toInput, "alice@example.com");
    toInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(sendBtn.disabled).toBe(false);

  await act(async () => {
    sendBtn.click();
  });

  expect(createHumanCompose).toHaveBeenCalledTimes(1);
  expect(createHumanCompose).toHaveBeenCalledWith(
    expect.objectContaining({
      to: ["alice@example.com"],
      subject: "新邮件主题",
    }),
    undefined,
    expect.any(Object),
  );
  expect(sendHumanCompose).toHaveBeenCalledTimes(1);
  expect(sendHumanCompose).toHaveBeenCalledWith(
    "cmp_fresh_1",
    expect.objectContaining({ expected_version: 1 }),
    expect.any(AbortSignal),
  );
});

test("keeps Send disabled when an unconfirmed recipient input is invalid", async () => {
  const sendHumanCompose = vi.fn();
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(session),
    sendHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const toInput = container.querySelector<HTMLInputElement>('input[aria-label="收件人"]')!;
  const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;

  await act(async () => {
    setter?.call(toInput, "未完成的地址");
    toInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(sendBtn.disabled).toBe(true);
  await act(async () => {
    sendBtn.click();
  });
  expect(sendHumanCompose).not.toHaveBeenCalled();
});

test("displays failure banner and status on HTTP 200 failed_before_accept and allows retry", async () => {
  const failedSession: HumanComposeSession = {
    ...session,
    status: "failed",
    last_send_id: "hs_failed12345678901234567890",
    last_error_code: "COREMAIL_AUTH_EXPIRED",
    last_error_at: "2026-09-13T00:01:00.000Z",
    updated_at: "2026-09-13T00:01:00.000Z",
  };
  const failedResult: HumanComposeSendResult = {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: "hs_failed12345678901234567890",
    status: "failed_before_accept",
    server_accepted: false,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    reply_target: null,
    session: failedSession,
    attempt: {
      schema_version: 1,
      send_id: "hs_failed12345678901234567890",
      compose_id: session.compose_id,
      request_id: "req_failed1",
      state: "completed",
      status: "failed_before_accept",
      server_accepted: false,
      sent_api_mid: null,
      sent_rfc_message_id: null,
      verification: { ok: false, attempts: 0, sent_mid: null, sent_server_mid: null, failures: [] },
      result: null,
      error_code: "COREMAIL_AUTH_EXPIRED",
      error_message: "Coremail 会话已过期，请重新登录",
      started_at: "2026-09-13T00:01:00.000Z",
      finished_at: "2026-09-13T00:01:00.000Z",
    },
  };
  const sentSession: HumanComposeSession = {
    ...session,
    status: "sent_verified",
    last_send_id: "hs_sent1234567890123456789012",
    sent_api_mid: "mid_retry_ok",
    sent_at: "2026-09-13T00:02:00.000Z",
    updated_at: "2026-09-13T00:02:00.000Z",
  };
  const sentResult: HumanComposeSendResult = {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: "hs_sent1234567890123456789012",
    status: "sent_verified",
    server_accepted: true,
    sent_api_mid: "mid_retry_ok",
    sent_rfc_message_id: "<retry-ok@example.test>",
    reply_target: null,
    session: sentSession,
    attempt: {
      schema_version: 1,
      send_id: "hs_sent1234567890123456789012",
      compose_id: session.compose_id,
      request_id: "req_retry1",
      state: "completed",
      status: "sent_verified",
      server_accepted: true,
      sent_api_mid: "mid_retry_ok",
      sent_rfc_message_id: "<retry-ok@example.test>",
      verification: { ok: true, attempts: 1, sent_mid: "mid_retry_ok", sent_server_mid: "mid_retry_ok", failures: [] },
      result: null,
      error_code: null,
      error_message: null,
      started_at: "2026-09-13T00:02:00.000Z",
      finished_at: "2026-09-13T00:02:00.000Z",
    },
  };
  const sendHumanCompose = vi.fn()
    .mockResolvedValueOnce(failedResult)
    .mockResolvedValueOnce(sentResult);
  const api = createApi({ sendHumanCompose });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')!;
  await act(async () => {
    sendBtn.click();
  });

  const banner = container.querySelector('[data-testid="compose-failed-banner"]');
  expect(banner).not.toBeNull();
  expect(banner?.textContent).toContain("发送失败：Coremail 会话已过期，请重新登录");
  const statusEl = container.querySelector('[data-testid="compose-status"]');
  expect(statusEl?.textContent).toContain("发送失败");
  expect(statusEl?.className).toContain("compose-status--error");
  expect(container.querySelector("#compose-send-hint")?.textContent).toContain("上次发送失败");
  expect(sendBtn.disabled).toBe(false);

  await act(async () => {
    sendBtn.click();
  });
  expect(sendHumanCompose).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-testid="compose-failed-banner"]')).toBeNull();
  expect(container.querySelector('[data-testid="compose-status"]')?.textContent).toContain("已发送");
});

test("displays failure banner with error code when reopening a failed compose session", async () => {
  const failedSession: HumanComposeSession = {
    ...session,
    status: "failed",
    last_error_code: "SMTP_TIMEOUT",
    last_error_at: "2026-09-13T00:01:00.000Z",
  };
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(failedSession),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={failedSession.compose_id} api={api} undoBufferMs={0} />);
  });

  const banner = container.querySelector('[data-testid="compose-failed-banner"]');
  expect(banner).not.toBeNull();
  expect(banner?.textContent).toContain("发送失败：错误码 SMTP_TIMEOUT");
  expect(container.querySelector('[data-testid="compose-status"]')?.textContent).toContain("发送失败");
});

test("prevents premature recipient blur layout shift on Send button mousedown", async () => {
  const sendHumanCompose = vi.fn().mockResolvedValue({
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: "hs_mousedown12345678901234567",
    status: "sent_verified",
    server_accepted: true,
    sent_api_mid: "mid_mousedown_ok",
    sent_rfc_message_id: "<mousedown@example.test>",
    reply_target: null,
    session: { ...session, status: "sent_verified", to: ["alice@example.test", "bob@example.test"] },
    attempt: {
      schema_version: 1,
      send_id: "hs_mousedown12345678901234567",
      compose_id: session.compose_id,
      request_id: "req_mousedown1",
      state: "completed",
      status: "sent_verified",
      server_accepted: true,
      sent_api_mid: "mid_mousedown_ok",
      sent_rfc_message_id: "<mousedown@example.test>",
      verification: { ok: true, attempts: 1, sent_mid: "mid_mousedown_ok", sent_server_mid: "mid_mousedown_ok", failures: [] },
      result: null,
      error_code: null,
      error_message: null,
      started_at: "2026-09-13T00:02:00.000Z",
      finished_at: "2026-09-13T00:02:00.000Z",
    },
  });
  const updateHumanCompose = vi.fn().mockImplementation(async (_id, input) => ({
    ...session,
    ...input,
    version: session.version + 1,
  }));
  const api = createApi({ updateHumanCompose, sendHumanCompose });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const toInput = container.querySelector<HTMLInputElement>('input[aria-label="收件人"]')!;
  const sendBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;

  await act(async () => {
    toInput.focus();
    setter?.call(toInput, "bob@example.test");
    toInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => {
    sendBtn.dispatchEvent(mouseDownEvent);
  });
  expect(mouseDownEvent.defaultPrevented).toBe(true);

  await act(async () => {
    sendBtn.click();
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(sendHumanCompose).toHaveBeenCalledTimes(1);
});

test("flushes pending debounced edits on unmount when navigating away inside the SPA", async () => {
  const updateHumanCompose = vi.fn().mockImplementation(async (_id, input) => ({
    ...session,
    ...input,
    version: session.version + 1,
  }));
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(session),
    updateHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={session.compose_id} api={api} undoBufferMs={0} />);
  });

  const subjectInput = container.querySelector<HTMLInputElement>('input[placeholder*="主题"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "离场自动保存");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(updateHumanCompose).not.toHaveBeenCalled();

  await act(async () => {
    root?.unmount();
    root = undefined;
  });

  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(updateHumanCompose.mock.calls[0]?.[1]).toMatchObject({ subject: "离场自动保存" });
  expect(updateHumanCompose.mock.calls[0]?.[3]).toMatchObject({ keepalive: true });
});

test("CM-005/CM-007/CM-009: icon-only mode badge, h2 dialog headings, and dirty New Compose auto-saves before resetting", async () => {
  const savedSession = {
    ...session,
    compose_id: "hc_dirty_new_1",
    version: 1,
    subject: "",
    status: "editing" as const,
  };
  const updateHumanCompose = vi.fn(async (_id: string, body: { subject?: string }) => ({
    ...savedSession,
    version: 2,
    subject: body.subject || "",
    updated_at: "2026-12-28T14:15:00.000Z",
  }));
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(savedSession),
    updateHumanCompose,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<ComposeMailView composeId={savedSession.compose_id} api={api} undoBufferMs={0} />);
  });

  // CM-009: mode badge is decorative icon-only (no duplicate text next to h1)
  const modeBadge = container.querySelector(".compose-mode-badge");
  expect(modeBadge?.getAttribute("aria-hidden")).toBe("true");
  expect(modeBadge?.textContent?.trim()).toBe("");
  expect(container.querySelector("h1.compose-shell__title")?.textContent?.trim()).toBe("新邮件");

  // CM-007: make dirty and click New Compose directly without waiting for debounce
  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "切换前未保存标题");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const newBtn = container.querySelector<HTMLButtonElement>('[data-testid="compose-new"]')!;
  expect(newBtn.disabled).toBe(false);
  await act(async () => {
    newBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(updateHumanCompose.mock.calls[0]?.[1]).toMatchObject({ subject: "切换前未保存标题" });
  expect(subjectInput.value).toBe("");

  // CM-005: popovers use h2 instead of h4 (no heading skip from h1)
  await act(async () => container!.querySelector<HTMLButtonElement>("[data-testid='compose-toolbar-more']")?.click());
  const shortcutsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="快捷键提示"]')!;
  await act(async () => shortcutsBtn.click());
  expect(container.querySelector(".compose-shortcuts-popover h2")).not.toBeNull();
  expect(container.querySelector(".compose-shortcuts-popover h4")).toBeNull();
});

test("BUG-01: discarding a draft with a pending recipient clears pending text and unlocks leave guard", async () => {
  const guardRef: { current: (() => Promise<boolean>) | null } = { current: null };
  const discardHumanCompose = vi.fn().mockResolvedValue({ ...session, status: "discarded", version: 2 });
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue({ ...session, to: [], subject: "", text_body: "", html_body: "" }),
    discardHumanCompose,
  });

  await mount(api, session.compose_id, undefined, undefined, 0, undefined, undefined, (guard) => {
    guardRef.current = guard;
  });

  const toInput = input("收件人");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(toInput, "unfinished@example.com");
    toInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(toInput.value).toBe("unfinished@example.com");

  const discardBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "放弃",
  )!;
  await act(async () => discardBtn.click());
  const confirmBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "确认放弃",
  );
  if (confirmBtn) {
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  expect(discardHumanCompose).toHaveBeenCalledTimes(1);
  expect(toInput.value).toBe("");
  expect(guardRef.current).not.toBeNull();
  expect(await guardRef.current!()).toBe(true);
});

test("BUG-08: auto-discards untouched auto-created reply drafts on leave, keeps edited drafts", async () => {
  const guardRef: { current: (() => Promise<boolean>) | null } = { current: null };
  const replySession: HumanComposeSession = {
    ...session,
    compose_id: "hc_auto_reply_1",
    intent: {
      mode: "reply",
      reply_scope: "sender",
      source: {
        subject: "原邮件",
        from: { name: "Alice", email: "alice@example.com" },
        to: ["zy@example.test"],
        cc: [],
        date: "2026-12-28T08:00:00+08:00",
        attachment_count: 0,
      },
    },
    subject: "Re: 原邮件",
    text_body: "",
    html_body: "",
    version: 1,
  };
  const discardHumanCompose = vi.fn().mockResolvedValue({ ...replySession, status: "discarded", version: 2 });
  const createHumanCompose = vi.fn().mockResolvedValue(replySession);
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>(async (_id, body) => ({
    ...replySession,
    version: 2,
    subject: body.subject ?? replySession.subject,
  }));
  const api = createApi({
    createHumanCompose,
    discardHumanCompose,
    updateHumanCompose,
    humanComposeSessions: vi.fn().mockResolvedValue({ schema_version: 1, items: [replySession], total: 1, next: null }),
  });

  await mount(
    api,
    null,
    undefined,
    { mode: "reply", sourceEmailId: 42, replyScope: "sender" },
    0,
    undefined,
    undefined,
    (guard) => { guardRef.current = guard; },
  );

  expect(createHumanCompose).toHaveBeenCalledTimes(1);
  // Untouched auto-created draft must not inflate the "最近撰写" badge
  expect(container!.querySelector(".compose-recent-badge")).toBeNull();
  expect(guardRef.current).not.toBeNull();
  expect(await guardRef.current!()).toBe(true);
  expect(discardHumanCompose).toHaveBeenCalledTimes(1);
  expect(discardHumanCompose).toHaveBeenCalledWith("hc_auto_reply_1", 1);
  expect(container!.querySelector(".compose-recent-badge")).toBeNull();

  await act(() => root?.unmount());
  container?.remove();
  discardHumanCompose.mockClear();
  createHumanCompose.mockClear();

  // Clicking "+ 新建邮件" from an untouched auto-created reply draft must discard it too
  await mount(
    api,
    null,
    undefined,
    { mode: "reply", sourceEmailId: 42, replyScope: "sender" },
    0,
    undefined,
    undefined,
    (guard) => { guardRef.current = guard; },
  );
  const newBtn = container!.querySelector<HTMLButtonElement>('[data-testid="compose-new"]')!;
  await act(async () => {
    newBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(discardHumanCompose).toHaveBeenCalledTimes(1);
  expect(discardHumanCompose).toHaveBeenCalledWith("hc_auto_reply_1", 1);
  expect(container!.querySelector(".compose-recent-badge")).toBeNull();

  await act(() => root?.unmount());
  container?.remove();
  discardHumanCompose.mockClear();
  createHumanCompose.mockClear();

  await mount(
    api,
    null,
    undefined,
    { mode: "reply", sourceEmailId: 42, replyScope: "sender" },
    0,
    undefined,
    undefined,
    (guard) => { guardRef.current = guard; },
  );
  const subjectInput = container!.querySelector<HTMLInputElement>("#compose-subject")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "Re: 原邮件（补充）");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(guardRef.current).not.toBeNull();
  expect(await guardRef.current!()).toBe(true);
  expect(discardHumanCompose).not.toHaveBeenCalled();
});

test("shows upfront single-line protected-recipient precheck bar and clears when recipient removed", async () => {
  const api = createApi({
    protectedRecipients: vi.fn().mockResolvedValue({
      schema_version: 1,
      available: true,
      status: "ready",
      policy_version: "v1",
      expires_at: null,
      profile_present: true,
      recipients: ["alice@example.test"],
      history: [],
    }),
  });
  await mount(api, session.compose_id);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const precheck = container?.querySelector("[data-testid='compose-protected-precheck']");
  expect(precheck).not.toBeNull();
  expect(precheck?.textContent).toContain("已命中 1 位受保护收件人");
  expect(precheck?.textContent).toContain("alice@example.test");
  expect(container?.querySelector("[data-testid='recipient-chip'][data-protected='true']")).not.toBeNull();

  await act(async () => {
    container?.querySelector<HTMLButtonElement>(".compose-recipient-chip__remove")?.click();
    await Promise.resolve();
  });
  expect(container?.querySelector("[data-testid='compose-protected-precheck']")).toBeNull();
});

test("renders empty dashed dropzone, attachment preview trigger, and pre-send follow-up toggle", async () => {
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue({ ...session, attachments: [] }),
  });
  await mount(api, session.compose_id);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const dropzone = container?.querySelector<HTMLButtonElement>("[data-testid='compose-empty-dropzone']");
  expect(dropzone?.textContent).toContain("拖拽文件至此，或点击添加附件");

  const toggle = container?.querySelector<HTMLInputElement>("[data-testid='compose-follow-up-toggle'] input[type='checkbox']");
  expect(toggle).not.toBeNull();
  expect(toggle?.checked).toBe(false);
  await act(async () => {
    toggle?.click();
  });
  expect(toggle?.checked).toBe(true);
});

test("supports timeline table and source-action slash commands plus attachment drop hint", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "/api/emails/42") {
      return {
        ok: true,
        json: async () => ({
          actions: [
            { id: 1, task: "确认上线窗口", status: "pending", assignee: "张伟", due_date: "12月31日" },
            { id: 2, task: "已完成事项", status: "done", assignee: "李敏" },
          ],
        }),
      } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  });

  try {
    const api = createApi({
      createHumanCompose: vi.fn().mockResolvedValue({
        ...session,
        intent: { mode: "reply", reply_scope: "sender", source: null },
        attachments: [{
          attachment_id: "att_1",
          filename: "架构方案.pdf",
          media_type: "application/pdf",
          size: 2048,
          content_hash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          status: "staged",
          created_at: "2026-09-13T00:00:00.000Z",
        }],
      }),
    });
    await mount(api, null, undefined, { mode: "reply", sourceEmailId: 42, replyScope: "sender" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const dropHint = container?.querySelector("[data-testid='compose-drop-hint']");
    expect(dropHint?.textContent).toContain("拖入文件添加附件");
    expect(dropHint?.textContent).toContain("Quick Look");

    const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
    expect(editor).toBeTruthy();

    const triggerSlash = async (query: string) => {
      const textNode = document.createTextNode(query);
      editor.innerHTML = "";
      editor.appendChild(textNode);
      const range = document.createRange();
      range.setStart(textNode, query.length);
      range.collapse(true);
      vi.spyOn(window, "getSelection").mockReturnValue({
        isCollapsed: true,
        anchorNode: textNode,
        anchorOffset: query.length,
        rangeCount: 1,
        getRangeAt: () => range,
        removeAllRanges: () => {},
        addRange: () => {},
      } as unknown as Selection);
      await act(async () => {
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    await triggerSlash("/时间线");
    expect(container?.querySelector("[data-testid=compose-slash-menu]")?.textContent).toContain("插入时间线表格");
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(editor.innerHTML).toContain("compose-timeline-table");
    expect(editor.innerHTML).toContain("里程碑");
    expect(editor.innerHTML).toContain("责任人");

    await triggerSlash("/待办");
    expect(container?.querySelector("[data-testid=compose-slash-menu]")?.textContent).toContain("引用原邮件待办");
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledWith("/api/emails/42");
    expect(editor.innerHTML).toContain("关联待办事项：");
    expect(editor.innerHTML).toContain("确认上线窗口（张伟 · 12月31日）");
    expect(editor.innerHTML).not.toContain("已完成事项");
  } finally {
    fetchSpy.mockRestore();
  }
});

test("falls back to starter checklist for source-action slash command on a new mail", async () => {
  const api = createApi();
  await mount(api, null, undefined, { mode: "new", fresh: true });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const editor = container?.querySelector(".compose-editor") as HTMLDivElement;
  const textNode = document.createTextNode("/待办");
  editor.innerHTML = "";
  editor.appendChild(textNode);
  const range = document.createRange();
  range.setStart(textNode, 3);
  range.collapse(true);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: true,
    anchorNode: textNode,
    anchorOffset: 3,
    rangeCount: 1,
    getRangeAt: () => range,
    removeAllRanges: () => {},
    addRange: () => {},
  } as unknown as Selection);
  await act(async () => {
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(editor.innerHTML).toContain("待办事项确认：");
  expect(editor.innerHTML).toContain("事项 1（责任人 · 截止时间）");
});

test("R2-M20: applyReplyBackfill rolls back DOM/HTML/backup atomically on save failure and never double-appends on retry", async () => {
  vi.useFakeTimers();
  const replySession: HumanComposeSession = {
    ...session,
    compose_id: "hc_backfill_rollback_1",
    version: 1,
    intent: { mode: "reply", reply_scope: "sender", source: null },
    html_body: '<p>原草稿正文</p><div data-mail-block="signature">-- 签名</div>',
    text_body: "原草稿正文",
  };
  let failOnce = true;
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>(async (_id, body) => {
    if (failOnce) {
      failOnce = false;
      throw new WorkspaceApiError("SERVICE_UNAVAILABLE", "临时网络故障", 503, null, true);
    }
    return {
      ...replySession,
      version: 2,
      html_body: body.html_body ?? replySession.html_body,
    };
  });
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(replySession),
    updateHumanCompose,
  });

  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ComposeMailView
        composeId={replySession.compose_id}
        api={api}
        undoBufferMs={0}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  const editor = container.querySelector(".compose-editor") as HTMLDivElement;
  expect(editor.innerHTML).toContain("原草稿正文");
  const beforeHtml = editor.innerHTML;

  // 1. Failed backfill must reject, restore editor DOM & backup, and schedule NO retry timer
  const caught: { error: Error | null } = { error: null };
  await act(async () => {
    try {
      await liveController!.applyReplyBackfill("AI 建议补充内容", "append");
    } catch (err) {
      caught.error = err as Error;
    }
  });
  expect(caught.error?.message).toContain("临时网络故障");
  expect(editor.innerHTML).toBe(beforeHtml);
  expect(editor.innerHTML).not.toContain("AI 建议补充内容");
  expect(window.localStorage.getItem(draftBackupKey(replySession.compose_id))).toBeNull();

  // Advancing timers must NOT fire a background retry or mutate server
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);

  // 2. Retrying append succeeds and appends "AI 建议补充内容" exactly ONCE (never double-appended)
  await act(async () => {
    await liveController!.applyReplyBackfill("AI 建议补充内容", "append");
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(2);
  const matches = editor.innerHTML.match(/AI 建议补充内容/g) ?? [];
  expect(matches).toHaveLength(1);
  expect(editor.innerHTML).toContain("原草稿正文");
  expect(editor.innerHTML).toContain('data-mail-block="signature"');
});

test("R2-M20: handleDiscard cancels pending saveRetryTimer so discarded draft is never resurrected", async () => {
  vi.useFakeTimers();
  const editableSession: HumanComposeSession = {
    ...session,
    compose_id: "hc_discard_retry_1",
    version: 1,
    subject: "初始标题",
    html_body: "<p>初始正文</p>",
    text_body: "初始正文",
  };
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>().mockRejectedValue(
    new WorkspaceApiError("SERVICE_UNAVAILABLE", "服务重启中", 503, null, true),
  );
  let resolveDiscard!: (value: HumanComposeSession) => void;
  const discardHumanCompose = vi.fn(
    () =>
      new Promise<HumanComposeSession>((resolve) => {
        resolveDiscard = resolve;
      }),
  );
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(editableSession),
    updateHumanCompose,
    discardHumanCompose,
  });

  await mount(api, editableSession.compose_id);

  const subjectInput = container!.querySelector<HTMLInputElement>("#compose-subject")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "触发自动保存重试");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Trigger initial debounced autosave (700ms) -> fails with retryable 503 and arms 1000ms saveRetryTimer
  await act(async () => {
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);

  // User types again while retry timer is still pending -> markDirty sets saveState="idle" so Discard is clickable
  await act(async () => {
    setter?.call(subjectInput, "触发后立即放弃");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Immediately discard before the 1000ms retry timer (or new 700ms debounce) fires
  const discardBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "放弃",
  )!;
  expect(discardBtn.disabled).toBe(false);
  await act(async () => discardBtn.click());
  const confirmBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "确认放弃",
  );
  expect(confirmBtn).toBeDefined();
  await act(async () => {
    confirmBtn!.click();
    await Promise.resolve();
  });
  expect(discardHumanCompose).toHaveBeenCalledTimes(1);

  // R3-M19: advance timers BEFORE resolving discardHumanCompose to prove timer cancellation
  // + draftSessionToken guard prevent retry while discard request is still in flight.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveDiscard({
      ...editableSession,
      status: "discarded",
      version: 2,
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
});

test("R3-B09: applyReplyBackfill aborts on cross-draft switch during saveSettled and never overwrites concurrent typing on rollback", async () => {
  vi.useFakeTimers();
  const draftA: HumanComposeSession = {
    ...session,
    compose_id: "hc_r3_b09_a",
    version: 1,
    subject: "草稿 A",
    html_body: "<p>草稿A正文</p>",
    text_body: "草稿A正文",
  };
  const draftB: HumanComposeSession = {
    ...session,
    compose_id: "hc_r3_b09_b",
    version: 1,
    subject: "草稿 B",
    html_body: "<p>草稿B正文</p>",
    text_body: "草稿B正文",
  };

  let resolveDraftASave!: (value: HumanComposeSession) => void;
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>().mockImplementation((id) => {
    if (id === draftA.compose_id) {
      return new Promise<HumanComposeSession>((resolve) => {
        resolveDraftASave = resolve;
      });
    }
    return Promise.reject(new Error("unexpected update for draft B"));
  });

  const api = createApi({
    humanComposeSession: vi.fn().mockImplementation((id: string) =>
      Promise.resolve(id === draftB.compose_id ? draftB : draftA),
    ),
    updateHumanCompose,
  });

  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        composeId={draftA.compose_id}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  // Trigger an in-flight autosave on draft A
  const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(subjectInput, "草稿 A 修改中");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);

  // Start applyReplyBackfill while autosave is in flight
  let backfillPromise!: Promise<HumanComposeSession | null>;
  await act(async () => {
    backfillPromise = liveController!.applyReplyBackfill("AI 建议内容", "append");
    await Promise.resolve();
  });

  // Switch to draft B before autosave settles
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        composeId={draftB.compose_id}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  let caughtError: unknown = null;
  await act(async () => {
    resolveDraftASave({ ...draftA, version: 2, subject: "草稿 A 修改中" });
    try {
      await backfillPromise;
    } catch (err) {
      caughtError = err;
    }
  });
  expect(caughtError).toBeInstanceOf(Error);
  expect((caughtError as Error).message).toContain("当前草稿已切换");
  expect(container.querySelector<HTMLInputElement>("#compose-subject")?.value).toBe("草稿 B");
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);

  // Part 2: concurrent user typing while backfill save fails must NOT be overwritten by rollback
  let rejectBackfillSave!: (reason?: unknown) => void;
  updateHumanCompose.mockImplementationOnce(
    () =>
      new Promise<HumanComposeSession>((_resolve, reject) => {
        rejectBackfillSave = reject;
      }),
  );

  let concurrentError: unknown = null;
  let concurrentPromise!: Promise<HumanComposeSession | null>;
  await act(async () => {
    concurrentPromise = liveController!.applyReplyBackfill("待回滚的 AI 内容", "append");
    await Promise.resolve();
  });

  const editor = container.querySelector<HTMLDivElement>("[contenteditable='true']")!;
  await act(async () => {
    editor.innerHTML = "<p>草稿B正文</p><p>用户并发新输入</p>";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => {
    rejectBackfillSave(new Error("保存失败"));
    try {
      await concurrentPromise;
    } catch (err) {
      concurrentError = err;
    }
  });
  expect(concurrentError).toBeInstanceOf(Error);
  expect(editor.innerHTML).toContain("用户并发新输入");
});

test("R3-B10 / R4-B04: clean 409 reloads authoritative server version without stale rollback; dirty 409 preserves conflictLock and backup", async () => {
  vi.useFakeTimers();
  window.localStorage.clear();
  const cleanSession: HumanComposeSession = {
    ...session,
    compose_id: "hc_r3_b10_1",
    version: 1,
    subject: "冲突测试",
    html_body: "<p>原干净正文</p>",
    text_body: "原干净正文",
  };
  let callCount = 0;
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>().mockImplementation((_id, input) => {
    callCount += 1;
    if (callCount === 1) {
      return Promise.reject(
        new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "版本冲突", 409, "req_r3_b10_conflict_1", false, { current_version: 5 }),
      );
    }
    if (callCount === 2) {
      return Promise.resolve({
        ...cleanSession,
        version: 6,
        html_body: input.html_body ?? cleanSession.html_body,
      });
    }
    if (callCount === 3) {
      return Promise.reject(
        new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "版本冲突", 409, "req_r3_b10_conflict_2", false, { current_version: 7 }),
      );
    }
    return Promise.resolve({
      ...cleanSession,
      version: 8,
      html_body: input.html_body ?? cleanSession.html_body,
    });
  });

  const api = createApi({
    humanComposeSession: vi.fn()
      .mockResolvedValueOnce(cleanSession)
      .mockResolvedValue({
        ...cleanSession,
        version: 5,
        html_body: "<p>远端版本5</p>",
      }),
    updateHumanCompose,
  });

  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        composeId={cleanSession.compose_id}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  // 1. Clean draft hits 409 conflict -> reloads authoritative server version 5 (never reverts to v1)
  let conflictErr: unknown = null;
  await act(async () => {
    try {
      await liveController!.applyReplyBackfill("AI 建议冲突", "append");
    } catch (err) {
      conflictErr = err;
    }
  });
  expect(conflictErr).toBeInstanceOf(Error);
  expect(container.textContent).not.toContain("保留本地内容");
  const editor = container.querySelector<HTMLDivElement>("[contenteditable='true']")!;
  expect(editor.innerHTML).toContain("远端版本5");
  expect(editor.innerHTML).not.toContain("原干净正文");
  expect(liveController!.getState().version).toBe(5);

  // 2. Subsequent applyReplyBackfill is NOT blocked by conflictLock and sends authoritative expected_version: 5 (no 409 loop)
  await act(async () => {
    await liveController!.applyReplyBackfill("AI 第二次尝试", "append");
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(2);
  expect(updateHumanCompose.mock.calls[1]?.[1]?.expected_version).toBe(5);

  // 3. Dirty draft hits 409 conflict -> conflictLock remains active, backup keeps prevHtmlBody
  await act(async () => {
    editor.innerHTML = "<p>本地未保存修改</p>";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let dirtyConflictErr: unknown = null;
  await act(async () => {
    try {
      await liveController!.applyReplyBackfill("AI 脏草稿冲突", "append");
    } catch (err) {
      dirtyConflictErr = err;
    }
  });
  expect(dirtyConflictErr).toBeInstanceOf(Error);
  expect(container.textContent).toContain("保留本地内容");
  const backupRaw = window.localStorage.getItem(`zymail.compose_backup.${cleanSession.compose_id}`);
  expect(backupRaw).toContain("本地未保存修改");
  expect(backupRaw).not.toContain("AI 脏草稿冲突");

  // 4. Clicking "保留本地内容" clears conflictLock and triggers save with server version 7
  const keepLocalBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "保留本地内容",
  )!;
  expect(keepLocalBtn).toBeDefined();
  await act(async () => {
    keepLocalBtn.click();
    await vi.advanceTimersByTimeAsync(800);
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(4);
  expect(updateHumanCompose.mock.calls[3]?.[1]?.expected_version).toBe(7);
});

test("R4-B04: clean 409 keeps conflictLock and server version when authoritative reload fails", async () => {
  vi.useFakeTimers();
  window.localStorage.clear();
  const cleanSession: HumanComposeSession = {
    ...session,
    compose_id: "hc_r4_b04_reload_fail",
    version: 1,
    subject: "重载失败测试",
    html_body: "<p>原干净正文</p>",
    text_body: "原干净正文",
  };
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>().mockRejectedValueOnce(
    new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "版本冲突", 409, "req_r4_b04_conflict", false, { current_version: 5 }),
  );
  const api = createApi({
    humanComposeSession: vi.fn()
      .mockResolvedValueOnce(cleanSession)
      .mockRejectedValue(new Error("网络异常")),
    updateHumanCompose,
  });

  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        composeId={cleanSession.compose_id}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    await expect(liveController!.applyReplyBackfill("AI 建议冲突", "append")).rejects.toThrow();
  });

  expect(liveController!.getState().version).toBe(5);
  expect(await liveController!.canLeave?.()).toBe(false);
  expect(container.textContent).toContain("保留本地内容");
  await act(async () => {
    await expect(liveController!.applyReplyBackfill("再次尝试", "append")).rejects.toThrow("版本冲突");
  });
  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
});

test("R4-M17: canLeave is read-only and never discards untouched auto-created compose session", async () => {
  const autoSession: HumanComposeSession = {
    ...session,
    compose_id: "hc_auto_a",
    version: 1,
    intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 99 },
    draft_value: "ephemeral",
    html_body: `<p><br></p>`,
  };
  const discardHumanCompose = vi.fn();
  const api = createApi({
    createHumanCompose: vi.fn().mockResolvedValue(autoSession),
    humanComposeSession: vi.fn().mockResolvedValue(autoSession),
    discardHumanCompose,
  });
  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  const getController = () => liveController;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        launch={{ mode: "reply", sourceEmailId: 99 }}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(getController()).not.toBeNull();
  expect(await getController()?.canLeave?.()).toBe(true);
  expect(discardHumanCompose).not.toHaveBeenCalled();
});

test("R5-M11: canLeave waits for in-flight/dirty save flush and returns false when save retry is pending", async () => {
  const dirtySession: HumanComposeSession = {
    ...session,
    compose_id: "hc_r5_m11",
    version: 1,
    subject: "初始主题",
    html_body: "<p>内容</p>",
    text_body: "内容",
  };
  let rejectSave!: (err: Error) => void;
  const updateHumanCompose = vi.fn<ComposeMailApi["updateHumanCompose"]>().mockImplementation(
    () => new Promise((_, reject) => { rejectSave = reject; }),
  );
  const discardHumanCompose = vi.fn();
  const api = createApi({
    humanComposeSession: vi.fn().mockResolvedValue(dirtySession),
    updateHumanCompose,
    discardHumanCompose,
  });
  let liveController: import("./ComposeMailView").ComposeMailLiveController | null = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        composeId={dirtySession.compose_id}
        onControllerReady={(ctrl) => { liveController = ctrl; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  const subjectInput = container.querySelector<HTMLInputElement>('input[aria-label="主题"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(subjectInput, "修改后主题");
    subjectInput.dispatchEvent(new Event("input", { bubbles: true }));
    subjectInput.dispatchEvent(new Event("change", { bubbles: true }));
  });

  let leaveResult: boolean | undefined;
  await act(async () => {
    const p = Promise.resolve(liveController!.canLeave?.()).then((ok) => { leaveResult = ok; });
    await Promise.resolve();
    rejectSave(new Error("网络断开"));
    await p;
  });

  expect(updateHumanCompose).toHaveBeenCalledTimes(1);
  expect(leaveResult).toBe(false);
  expect(discardHumanCompose).not.toHaveBeenCalled();
});

test("R5-M13: prepareToLeave notifies onSessionChange with discarded session when dropping untouched auto-created draft", async () => {
  const autoSession: HumanComposeSession = {
    ...session,
    compose_id: "hc_r5_m13_auto",
    version: 1,
    intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 99 },
    draft_value: "ephemeral",
    html_body: "<p><br></p>",
  };
  const discardedSession: HumanComposeSession = { ...autoSession, status: "discarded", version: 2 };
  const discardHumanCompose = vi.fn().mockResolvedValue(discardedSession);
  const onSessionChange = vi.fn();
  let guard: (() => Promise<boolean>) | null = null;
  const api = createApi({
    createHumanCompose: vi.fn().mockResolvedValue(autoSession),
    humanComposeSession: vi.fn().mockResolvedValue(autoSession),
    discardHumanCompose,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ComposeMailView
        api={api}
        launch={{ mode: "reply", sourceEmailId: 99 }}
        onSessionChange={onSessionChange}
        onNavigationGuardChange={(fn) => { guard = fn; }}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(guard).not.toBeNull();
  let allowed = false;
  await act(async () => {
    allowed = await guard!();
  });
  expect(allowed).toBe(true);
  expect(discardHumanCompose).toHaveBeenCalledWith("hc_r5_m13_auto", 1);
  expect(onSessionChange).toHaveBeenCalledWith(expect.objectContaining({
    compose_id: "hc_r5_m13_auto",
    status: "discarded",
  }));
});
