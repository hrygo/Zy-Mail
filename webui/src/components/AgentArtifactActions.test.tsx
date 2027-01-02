import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComposeMailView,
  extractUserBodyRegionHtml,
  mergeReplyDraftHtml,
  type ComposeMailApi,
  type ComposeMailLiveController,
} from "./ComposeMailView";
import {
  AgentRunDrawer,
  commitReplyDraftBackfill,
  prepareReplyDraftBackfill,
  ReplyDraftBackfillDialog,
  type ReplyDraftBackfillPendingConfirm,
} from "./AgentRunDrawer";
import { writeDraftBackup } from "../compose-draft-backup";
import { WorkspaceApiError } from "../workspace/api";
import type { AgentRunDto, AgentTurnDto } from "../agent-handoff";
import type { HumanComposeSession, HumanComposeUpdateInput } from "../workspace/types";

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  onerror: ((event: Event) => void) | null = null;
  readyState = 1;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (event: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }

  removeEventListener(type: string, cb: (event: Event) => void) {
    this.listeners.get(type)?.delete(cb);
  }

  emit(type: string, data: unknown, lastEventId = "") {
    const event = new MessageEvent(type, {
      data: JSON.stringify(data),
      lastEventId,
    });
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const SIGNATURE_HTML = '<div data-mail-block="signature"><p>张三 · 研发部</p></div>';
const QUOTE_HTML = '<blockquote class="ReferenceQuote"><p>原始邮件正文内容</p></blockquote>';

function makeComposeSession(overrides: Partial<HumanComposeSession> = {}): HumanComposeSession {
  return {
    schema_version: 1,
    compose_id: "hc_reply_001",
    version: 1,
    status: "editing",
    from: { name: "张三", email: "zhangsan@example.test" },
    to: ["alice@example.test"],
    cc: [],
    bcc: [],
    subject: "Re: 季度预算评审",
    html_body: `<p><br></p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    text_body: "原始邮件正文内容",
    content_hash: "sha256:abc",
    intent: {
      mode: "reply",
      reply_scope: "sender",
      source_email_id: 42,
      source: {
        subject: "季度预算评审",
        from: { name: "Alice", email: "alice@example.test" },
        to: ["zhangsan@example.test"],
        cc: [],
        date: "2027-01-01T08:00:00.000Z",
        attachment_count: 0,
      },
    },
    attachments: [],
    active_send_id: null,
    last_send_id: null,
    sent_api_mid: null,
    sent_rfc_message_id: null,
    last_error_code: null,
    last_error_at: null,
    created_at: "2027-01-01T09:00:00.000Z",
    updated_at: "2027-01-01T09:00:00.000Z",
    sent_at: null,
    discarded_at: null,
    draft_value: "ephemeral",
    expires_at: null,
    ...overrides,
  };
}

function makeComposeApi(overrides: Partial<ComposeMailApi> = {}): ComposeMailApi {
  return {
    humanComposeSessions: vi.fn(async () => ({ schema_version: 1 as const, items: [], total: 0, next: null })),
    humanComposeSession: vi.fn(async () => makeComposeSession()),
    contacts: vi.fn(async () => ({ schema_version: 1 as const, query: "", candidates: [], total: 0, request_id: "req_c" })),
    createHumanCompose: vi.fn(async () => makeComposeSession()),
    updateHumanCompose: vi.fn(async (id, input) => makeComposeSession({
      compose_id: id,
      version: input.expected_version + 1,
      to: input.to ?? ["alice@example.test"],
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      subject: input.subject ?? "Re: 季度预算评审",
      html_body: input.html_body ?? "",
      draft_value: "substantive",
    })),
    uploadHumanComposeAttachment: vi.fn(async () => makeComposeSession()),
    removeHumanComposeAttachment: vi.fn(async () => makeComposeSession()),
    sendHumanCompose: vi.fn(async () => ({
      schema_version: 1 as const,
      compose_id: "hc_reply_001",
      send_id: "hs_1",
      status: "sent_verified" as const,
      server_accepted: true,
      sent_api_mid: "mid_1",
      sent_rfc_message_id: "<mid_1@example.test>",
      session: makeComposeSession({ status: "sent_verified" }),
      attempt: null,
    })),
    humanComposeSend: vi.fn(async () => ({
      schema_version: 1 as const,
      compose_id: "hc_reply_001",
      send_id: "hs_1",
      status: "sent_verified" as const,
      server_accepted: true,
      sent_api_mid: "mid_1",
      sent_rfc_message_id: "<mid_1@example.test>",
      session: makeComposeSession({ status: "sent_verified" }),
      attempt: null,
    })),
    verifyHumanComposeSend: vi.fn(async () => ({
      schema_version: 1 as const,
      compose_id: "hc_reply_001",
      send_id: "hs_1",
      status: "sent_verified" as const,
      server_accepted: true,
      sent_api_mid: "mid_1",
      sent_rfc_message_id: "<mid_1@example.test>",
      session: makeComposeSession({ status: "sent_verified" }),
      attempt: null,
    })),
    discardHumanCompose: vi.fn(async () => makeComposeSession({ status: "discarded" })),
    protectedRecipients: vi.fn(async () => ({
      schema_version: 1 as const,
      available: true,
      status: "ready" as const,
      policy_version: null,
      expires_at: null,
      profile_present: true,
      recipients: [],
      history: [],
    })),
    ...overrides,
  };
}

function makeRun(overrides: Partial<AgentRunDto> = {}): AgentRunDto {
  return {
    runId: "ar_art_1",
    providerId: "workbuddy",
    transport: "acp",
    sourceKind: "email",
    emailId: 42,
    emailIds: [],
    threadId: null,
    attachmentId: null,
    title: "季度预算评审",
    status: "completed",
    latestTurnIndex: 2,
    artifacts: { draftIds: ["dr_99"], todoIds: [77] },
    errorCode: null,
    errorMessage: null,
    skillReady: true,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    completedAt: "2027-01-01T00:01:00.000Z",
    ...overrides,
  };
}

function makeTurn(overrides: Partial<AgentTurnDto> = {}): AgentTurnDto {
  return {
    turnId: "art_1",
    runId: "ar_art_1",
    turnIndex: 1,
    sessionReset: false,
    userPrompt: "请草拟回复",
    assistantMarkdown: "```mail-reply\n第一轮回复建议\n```",
    status: "completed",
    stopReason: "end_turn",
    usage: null,
    errorCode: null,
    errorMessage: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:30.000Z",
    completedAt: "2027-01-01T00:00:30.000Z",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;
const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");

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
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  return store;
}

function restoreStorage(): void {
  if (originalStorage) {
    Object.defineProperty(window, "localStorage", originalStorage);
    Object.defineProperty(globalThis, "localStorage", originalStorage);
  }
}

beforeEach(() => {
  installStorage();
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  container?.remove();
  restoreStorage();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("mergeReplyDraftHtml DOM boundary & XSS safety", () => {
  it("escapes XSS payloads and preserves signature and blockquote in append and replace modes", () => {
    const existing = `<p>已有草稿内容</p>${SIGNATURE_HTML}${QUOTE_HTML}`;
    const payload = '<script>alert("xss")</script><img src=x onerror=alert(2)>\n第二行正文';

    const appended = mergeReplyDraftHtml(existing, payload, "append");
    const docAppend = new DOMParser().parseFromString(appended, "text/html");
    expect(docAppend.querySelector("script")).toBeNull();
    expect(docAppend.querySelector("img")).toBeNull();
    expect(appended).toContain('&lt;script&gt;alert("xss")&lt;/script&gt;');
    expect(appended).toContain("第二行正文");

    const sigIdx = appended.indexOf('data-mail-block="signature"');
    const quoteIdx = appended.indexOf("<blockquote");
    const existingIdx = appended.indexOf("已有草稿内容");
    const injectedIdx = appended.indexOf("第二行正文");
    expect(existingIdx).toBeGreaterThanOrEqual(0);
    expect(injectedIdx).toBeGreaterThan(existingIdx);
    expect(sigIdx).toBeGreaterThan(injectedIdx);
    expect(quoteIdx).toBeGreaterThan(sigIdx);

    const replaced = mergeReplyDraftHtml(existing, "全新替换正文", "replace");
    expect(replaced).not.toContain("已有草稿内容");
    expect(replaced).toContain("全新替换正文");
    expect(replaced).toContain('data-mail-block="signature"');
    expect(replaced).toContain("<blockquote");
    expect(replaced.indexOf("全新替换正文")).toBeLessThan(replaced.indexOf('data-mail-block="signature"'));
  });

  it("handles ReferenceQuote before signature and signature nested inside ReferenceQuote without breaking quote boundary", () => {
    const existing = '<p>本地内容</p><blockquote class="ReferenceQuote"><p>引用正文</p><div data-mail-block="signature">对方签名</div></blockquote>';
    expect(extractUserBodyRegionHtml(existing)).toBe("<p>本地内容</p>");

    const replaced = mergeReplyDraftHtml(existing, "更新内容", "replace");
    expect(replaced).not.toContain("本地内容");
    expect(replaced).toContain("更新内容");
    expect(replaced).toContain("引用正文");
    expect(replaced).toContain("对方签名");
    expect(replaced.indexOf("更新内容")).toBeLessThan(replaced.indexOf('<blockquote class="ReferenceQuote"'));
  });

  it("never misidentifies user <blockquote class=\"compose-callout\"> as original ReferenceQuote during append or replace backfill (M-06)", () => {
    const calloutHtml = '<blockquote class="compose-callout"><p>用户重点提醒</p></blockquote>';
    const existing = `<p>已有开场白</p>${calloutHtml}${SIGNATURE_HTML}${QUOTE_HTML}`;

    // extractUserBodyRegionHtml must include compose-callout as part of user body
    const userRegion = extractUserBodyRegionHtml(existing);
    expect(userRegion).toContain("已有开场白");
    expect(userRegion).toContain("用户重点提醒");
    expect(userRegion).not.toContain("原始邮件正文内容");

    // In append mode, compose-callout is preserved in user body BEFORE the appended AI text and BEFORE signature/ReferenceQuote
    const appended = mergeReplyDraftHtml(existing, "AI 补充结论", "append");
    expect(appended).toContain("用户重点提醒");
    expect(appended).toContain("AI 补充结论");
    expect(appended.indexOf("用户重点提醒")).toBeLessThan(appended.indexOf("AI 补充结论"));
    expect(appended.indexOf("AI 补充结论")).toBeLessThan(appended.indexOf('data-mail-block="signature"'));
    expect(appended.indexOf('data-mail-block="signature"')).toBeLessThan(appended.indexOf("ReferenceQuote"));

    // In replace mode, user callout is replaced along with old user body rather than leaking as quoted mail,
    // while signature and ReferenceQuote remain preserved.
    const replaced = mergeReplyDraftHtml(existing, "全新替换正文", "replace");
    expect(replaced).not.toContain("用户重点提醒");
    expect(replaced).not.toContain("已有开场白");
    expect(replaced).toContain("全新替换正文");
    expect(replaced).toContain('data-mail-block="signature"');
    expect(replaced).toContain("ReferenceQuote");
    expect(replaced.indexOf("全新替换正文")).toBeLessThan(replaced.indexOf('data-mail-block="signature"'));
  });
});

describe("3-Branch Reply Backfill Orchestration", () => {
  it("Branch 3: never pre-calls createHumanCompose, creates once inside ComposeMailView, suppresses stale hasNewerBackup, preserves quote/signature & escapes HTML", async () => {
    const createdSession = makeComposeSession({
      compose_id: "hc_new_branch3",
      version: 1,
      updated_at: "2027-01-01T09:00:00.000Z",
      html_body: `<p><br></p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });
    // Seed a stale newer localStorage backup for this compose_id to verify suppression
    writeDraftBackup({
      compose_id: "hc_new_branch3",
      saved_at: "2027-01-02T12:00:00.000Z",
      to: ["alice@example.test"],
      cc: [],
      bcc: [],
      subject: "Stale Backup Subject",
      html_body: "<p>陈旧本地备份内容</p>",
    });

    const api = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({ schema_version: 1 as const, items: [], total: 0, next: null })),
      createHumanCompose: vi.fn(async () => createdSession),
      updateHumanCompose: vi.fn(async (id, input) => makeComposeSession({
        compose_id: id,
        version: input.expected_version + 1,
        html_body: input.html_body ?? "",
      })),
    });

    const openCompose = vi.fn();
    const extracted = '<script>evil()</script>\n您好，预算已核对无误。';

    const outcome = await prepareReplyDraftBackfill(
      { emailId: 42, extractedText: extracted },
      {
        api,
        getMountedController: () => null,
        mergeHtml: mergeReplyDraftHtml,
        openCompose,
      },
    );

    expect(outcome).toEqual({ status: "applied", branch: "new_reply", composeId: null });
    expect(api.humanComposeSessions).toHaveBeenCalledWith(["editing", "failed"], undefined, { sourceEmailId: 42 });
    // Crucial Branch 3 invariant: drawer/App NEVER pre-calls createHumanCompose
    expect(api.createHumanCompose).not.toHaveBeenCalled();
    expect(openCompose).toHaveBeenCalledWith({
      mode: "reply",
      sourceEmailId: 42,
      initialBodyText: extracted,
    });

    // Now mount ComposeMailView with composeId=null and the exact launch payload
    const [launchArg] = openCompose.mock.calls[0];
    await act(async () => {
      root!.render(<ComposeMailView composeId={null} launch={launchArg} api={api} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.createHumanCompose).toHaveBeenCalledTimes(1);
    const editor = container.querySelector<HTMLDivElement>('[contenteditable="true"]');
    expect(editor).not.toBeNull();
    // Stale backup must NOT take over or block initialBodyText
    expect(container.textContent).not.toContain("陈旧本地备份内容");
    expect(editor!.querySelector("script")).toBeNull();
    expect(editor!.innerHTML).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(editor!.innerHTML).toContain("您好，预算已核对无误。");
    expect(editor!.innerHTML).toContain('data-mail-block="signature"');
    expect(editor!.innerHTML).toContain("<blockquote");
    expect(editor!.innerHTML.indexOf("您好，预算已核对无误。")).toBeLessThan(
      editor!.innerHTML.indexOf('data-mail-block="signature"'),
    );
  });

  it("Branch 2 (ephemeral unmounted): updates user body region with request_id + expected_version and preserves signature & blockquote", async () => {
    const ephemeralSession = makeComposeSession({
      compose_id: "hc_ephemeral_1",
      version: 3,
      draft_value: "ephemeral",
      html_body: `<p><br></p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });
    const updateCalls: Array<{ id: string; input: HumanComposeUpdateInput }> = [];
    const api = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({
        schema_version: 1 as const,
        items: [ephemeralSession],
        total: 1,
        next: null,
      })),
      updateHumanCompose: vi.fn(async (id, input) => {
        updateCalls.push({ id, input });
        return makeComposeSession({ ...ephemeralSession, version: input.expected_version + 1, html_body: input.html_body ?? "" });
      }),
    });
    const openCompose = vi.fn();

    const outcome = await prepareReplyDraftBackfill(
      { emailId: 42, extractedText: "收到，下周一前反馈。" },
      {
        api,
        getMountedController: () => null,
        mergeHtml: mergeReplyDraftHtml,
        openCompose,
      },
    );

    expect(outcome).toEqual({ status: "applied", branch: "unmounted_ephemeral", composeId: "hc_ephemeral_1" });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].id).toBe("hc_ephemeral_1");
    expect(updateCalls[0].input.request_id).toMatch(/^req_/);
    expect(updateCalls[0].input.expected_version).toBe(3);
    const updatedHtml = updateCalls[0].input.html_body ?? "";
    expect(updatedHtml).toContain("收到，下周一前反馈。");
    expect(updatedHtml).toContain('data-mail-block="signature"');
    expect(updatedHtml).toContain("<blockquote");
    expect(updatedHtml.indexOf("收到，下周一前反馈。")).toBeLessThan(updatedHtml.indexOf('data-mail-block="signature"'));
    expect(openCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 42 }, "hc_ephemeral_1");
  });

  it("Branch 1 (non-ephemeral unmounted): prompts Append / Replace / Cancel, preserves signature & blockquote, sends request_id + expected_version", async () => {
    const existingSession = makeComposeSession({
      compose_id: "hc_existing_1",
      version: 5,
      draft_value: "substantive",
      html_body: `<p>王总您好，我已初步查看。</p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });
    const updateCalls: Array<{ id: string; input: HumanComposeUpdateInput }> = [];
    const api = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({
        schema_version: 1 as const,
        items: [existingSession],
        total: 1,
        next: null,
      })),
      updateHumanCompose: vi.fn(async (id, input) => {
        updateCalls.push({ id, input });
        return makeComposeSession({ ...existingSession, version: input.expected_version + 1, html_body: input.html_body ?? "" });
      }),
    });
    const openCompose = vi.fn();

    const outcome = await prepareReplyDraftBackfill(
      { emailId: 42, extractedText: "补充：预算明细已核对。" },
      {
        api,
        getMountedController: () => null,
        mergeHtml: mergeReplyDraftHtml,
        openCompose,
      },
    );

    expect(outcome.status).toBe("needs_confirmation");
    if (outcome.status !== "needs_confirmation") throw new Error("expected confirmation");
    const pending: ReplyDraftBackfillPendingConfirm = outcome.pending;
    expect(pending.target).toBe("unmounted");

    // Verify 3-option confirmation dialog buttons & cancel behavior
    const chosen: string[] = [];
    const cancelled = vi.fn();
    await act(async () => {
      root!.render(
        <ReplyDraftBackfillDialog
          open
          subject={existingSession.subject}
          onChoose={(c) => chosen.push(c)}
          onCancel={cancelled}
        />,
      );
    });
    const cancelBtn = container.querySelector<HTMLButtonElement>('[data-testid="reply-backfill-cancel-btn"]');
    const replaceBtn = container.querySelector<HTMLButtonElement>('[data-testid="reply-backfill-replace-btn"]');
    const appendBtn = container.querySelector<HTMLButtonElement>('[data-testid="reply-backfill-append-btn"]');
    expect(cancelBtn?.textContent).toBe("取消");
    expect(replaceBtn?.textContent).toBe("替换草稿正文");
    expect(appendBtn?.textContent).toBe("追加到正文末尾");

    await act(async () => { cancelBtn!.click(); });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(updateCalls).toHaveLength(0);

    // Append flow
    await commitReplyDraftBackfill(pending, "append", {
      api,
      getMountedController: () => null,
      mergeHtml: mergeReplyDraftHtml,
      openCompose,
    });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].input.request_id).toMatch(/^req_/);
    expect(updateCalls[0].input.expected_version).toBe(5);
    const appendHtml = updateCalls[0].input.html_body ?? "";
    expect(appendHtml).toContain("王总您好，我已初步查看。");
    expect(appendHtml).toContain("补充：预算明细已核对。");
    expect(appendHtml).toContain('data-mail-block="signature"');
    expect(appendHtml).toContain("<blockquote");
    expect(appendHtml.indexOf("补充：预算明细已核对。")).toBeLessThan(appendHtml.indexOf('data-mail-block="signature"'));
    expect(openCompose).toHaveBeenCalledWith({ mode: "reply", sourceEmailId: 42 }, "hc_existing_1");

    // Replace flow
    await commitReplyDraftBackfill(pending, "replace", {
      api,
      getMountedController: () => null,
      mergeHtml: mergeReplyDraftHtml,
      openCompose,
    });
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1].input.request_id).toMatch(/^req_/);
    expect(updateCalls[1].input.expected_version).toBe(5);
    const replaceHtml = updateCalls[1].input.html_body ?? "";
    expect(replaceHtml).not.toContain("王总您好，我已初步查看。");
    expect(replaceHtml).toContain("补充：预算明细已核对。");
    expect(replaceHtml).toContain('data-mail-block="signature"');
    expect(replaceHtml).toContain("<blockquote");
  });

  it("Branch 1 (mounted ComposeMailView with unsaved typing): goes through live controller, preserves unsaved typing, increments version monotonically, and subsequent autosave has ZERO 409 conflicts", async () => {
    vi.useFakeTimers();

    // Stateful server stub with strict optimistic locking (throws 409 on any version mismatch)
    let serverSession = makeComposeSession({
      compose_id: "hc_live_mounted",
      version: 2,
      draft_value: "substantive",
      html_body: `<p>初始已保存内容</p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });
    const observedVersions: number[] = [];
    let conflictCount = 0;

    const api = makeComposeApi({
      humanComposeSession: vi.fn(async () => ({ ...serverSession })),
      updateHumanCompose: vi.fn(async (id, input) => {
        if (input.expected_version !== serverSession.version) {
          conflictCount += 1;
          throw new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "version mismatch", 409, "req_409", false, {
            current_version: serverSession.version,
          });
        }
        observedVersions.push(input.expected_version);
        serverSession = {
          ...serverSession,
          compose_id: id,
          version: serverSession.version + 1,
          to: input.to ?? serverSession.to,
          cc: input.cc ?? serverSession.cc,
          bcc: input.bcc ?? serverSession.bcc,
          subject: input.subject ?? serverSession.subject,
          html_body: input.html_body ?? serverSession.html_body,
          updated_at: new Date().toISOString(),
        };
        return { ...serverSession };
      }),
    });

    let liveController: ComposeMailLiveController | null = null;
    await act(async () => {
      root!.render(
        <ComposeMailView
          composeId="hc_live_mounted"
          launch={{ mode: "reply", sourceEmailId: 42 }}
          api={api}
          onControllerReady={(ctrl) => { liveController = ctrl; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(liveController).not.toBeNull();
    const editor = container.querySelector<HTMLDivElement>('[contenteditable="true"]');
    expect(editor).not.toBeNull();

    // Simulate unsaved typing directly in the mounted editor (within 700ms debounce window)
    await act(async () => {
      editor!.innerHTML = `<p>初始已保存内容</p><p>未保存的新输入</p>${SIGNATURE_HTML}${QUOTE_HTML}`;
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Advance only 200ms so debounced autosave has NOT fired yet
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api.updateHumanCompose).not.toHaveBeenCalled();

    // Trigger Branch 1 backfill while ComposeMailView is mounted
    vi.mocked(api.humanComposeSessions).mockClear();
    const openCompose = vi.fn();
    const outcome = await prepareReplyDraftBackfill(
      { emailId: 42, extractedText: "AI 建议追加段落" },
      {
        api,
        getMountedController: () => liveController,
        mergeHtml: mergeReplyDraftHtml,
        openCompose,
      },
    );
    expect(outcome.status).toBe("needs_confirmation");
    if (outcome.status !== "needs_confirmation") throw new Error("expected confirmation");
    expect(outcome.pending.target).toBe("mounted");
    // Must NOT bypass mounted editor with REST list query
    expect(api.humanComposeSessions).not.toHaveBeenCalled();

    // Commit "append" through live controller
    await act(async () => {
      await commitReplyDraftBackfill(outcome.pending, "append", {
        api,
        getMountedController: () => liveController,
        mergeHtml: mergeReplyDraftHtml,
        openCompose,
      });
    });

    expect(openCompose).not.toHaveBeenCalled();
    expect(conflictCount).toBe(0);
    expect(serverSession.version).toBe(3);
    expect(observedVersions).toEqual([2]);
    // Both unsaved typing and AI suggestion are preserved before signature & blockquote
    expect(serverSession.html_body).toContain("未保存的新输入");
    expect(serverSession.html_body).toContain("AI 建议追加段落");
    expect(serverSession.html_body).toContain('data-mail-block="signature"');
    expect(serverSession.html_body).toContain("<blockquote");
    expect(serverSession.html_body.indexOf("AI 建议追加段落")).toBeLessThan(
      serverSession.html_body.indexOf('data-mail-block="signature"'),
    );

    // Subsequent typing & debounced autosave uses version=3 -> advances to version=4 with ZERO 409 conflicts
    await act(async () => {
      editor!.innerHTML = editor!.innerHTML.replace("AI 建议追加段落", "AI 建议追加段落（已微调）");
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(conflictCount).toBe(0);
    expect(serverSession.version).toBe(4);
    expect(observedVersions).toEqual([2, 3]);
    expect(serverSession.html_body).toContain("AI 建议追加段落（已微调）");
  });
});

describe("AgentRunDrawer artifact jumps & per-turn reply extraction", () => {
  it("wires draftIds and todoIds jump buttons and extracts clicked turn vs latest turn reply draft", async () => {
    const onOpenDraft = vi.fn();
    const onOpenTodo = vi.fn();
    const onInsertReplyDraft = vi.fn();

    await act(async () => {
      root!.render(
        <AgentRunDrawer
          open
          runId="ar_art_1"
          slotContext={{ sourceKind: "email", meta: { emailId: 42 }, resetKey: 42, prompt: "请分析" }}
          onClose={vi.fn()}
          onOpenDraft={onOpenDraft}
          onOpenTodo={onOpenTodo}
          onInsertReplyDraft={onInsertReplyDraft}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[0];
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 4,
        run: makeRun(),
        turns: [
          makeTurn({ turnIndex: 1, turnId: "art_1", assistantMarkdown: "分析\n```mail-reply\n第一轮正文\n```" }),
          makeTurn({ turnIndex: 2, turnId: "art_2", assistantMarkdown: "修订\n```mail-reply\n第二轮修订正文\n```" }),
        ],
        pendingPermissions: [],
      });
    });

    const draftBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-artifact-draft-dr_99"]');
    const todoBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-artifact-todo-77"]');
    expect(draftBtn).not.toBeNull();
    expect(todoBtn).not.toBeNull();

    await act(async () => {
      draftBtn!.click();
      todoBtn!.click();
    });
    expect(onOpenDraft).toHaveBeenCalledWith("dr_99");
    expect(onOpenTodo).toHaveBeenCalledWith(77);

    // Click turn 1 specific insert button -> extracts turn 1 mail-reply block
    const turn1Btn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-turn-1-insert-reply-btn"]');
    expect(turn1Btn).not.toBeNull();
    await act(async () => {
      turn1Btn!.click();
    });
    expect(onInsertReplyDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ emailId: 42, extractedText: "第一轮正文" }),
    );

    // Click bottom summary insert button -> extracts last completed turn (turn 2)
    const summaryBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-insert-reply-btn"]');
    await act(async () => {
      summaryBtn!.click();
    });
    expect(onInsertReplyDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ emailId: 42, extractedText: "第二轮修订正文" }),
    );
  });

  it("refetches fresh session version before PATCH and keeps modal/drawer open on save failure or blocked navigation (M-06)", async () => {
    const staleSession = makeComposeSession({
      compose_id: "hc_stale_1",
      version: 5,
      draft_value: "substantive",
      html_body: `<p>旧草稿</p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });
    const freshSession = makeComposeSession({
      compose_id: "hc_stale_1",
      version: 8,
      draft_value: "substantive",
      html_body: `<p>已更新草稿</p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });

    const updateCalls: Array<{ id: string; expected_version: number }> = [];
    const api = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({
        schema_version: 1 as const,
        items: [freshSession],
        total: 1,
        next: null,
      })),
      updateHumanCompose: vi.fn(async (id, input) => {
        updateCalls.push({ id, expected_version: input.expected_version });
        return makeComposeSession({ ...freshSession, version: input.expected_version + 1, html_body: input.html_body ?? "" });
      }),
    });

    // 1. commitReplyDraftBackfill refetches version 8 instead of sending stale version 5
    const pending: ReplyDraftBackfillPendingConfirm = {
      target: "unmounted",
      session: staleSession,
      emailId: 42,
      extractedText: "最新建议",
    };
    const closeDrawer = vi.fn();
    await commitReplyDraftBackfill(pending, "append", {
      api,
      getMountedController: () => null,
      mergeHtml: mergeReplyDraftHtml,
      openCompose: vi.fn(),
    });
    expect(updateCalls).toEqual([{ id: "hc_stale_1", expected_version: 8 }]);

    // 2. Blocked navigation rejects prepareReplyDraftBackfill without invoking closeDrawer
    const blockedNavApi = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({ schema_version: 1 as const, items: [], total: 0, next: null })),
    });
    const runBlockedBackfill = async () => {
      try {
        await prepareReplyDraftBackfill(
          { emailId: 42, extractedText: "草稿内容" },
          {
            api: blockedNavApi,
            getMountedController: () => null,
            mergeHtml: mergeReplyDraftHtml,
            openCompose: async () => {
              throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
            },
          },
        );
        closeDrawer();
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
      return null;
    };
    expect(await runBlockedBackfill()).toContain("当前页面有未完成的操作");
    expect(closeDrawer).not.toHaveBeenCalled();

    // 3. Mounted ComposeMailView save failure (409 conflict) throws from applyReplyBackfill
    // so confirmation dialog stays open with error message and drawer is not closed.
    const conflictApi = makeComposeApi({
      humanComposeSession: vi.fn(async () => makeComposeSession({
        compose_id: "hc_conflict_live",
        version: 2,
        draft_value: "substantive",
        html_body: `<p>当前正文</p>${SIGNATURE_HTML}${QUOTE_HTML}`,
      })),
      updateHumanCompose: vi.fn(async () => {
        throw new WorkspaceApiError("COMPOSE_VERSION_CONFLICT", "草稿版本冲突", 409, "req_409", false, {
          current_version: 9,
        });
      }),
    });

    let liveController: ComposeMailLiveController | null = null;
    await act(async () => {
      root!.render(
        <ComposeMailView
          composeId="hc_conflict_live"
          launch={{ mode: "reply", sourceEmailId: 42 }}
          api={conflictApi}
          onControllerReady={(ctrl) => { liveController = ctrl; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(liveController).not.toBeNull();

    let caughtError: string | null = null;
    await act(async () => {
      try {
        await commitReplyDraftBackfill(
          {
            target: "mounted",
            composeId: "hc_conflict_live",
            emailId: 42,
            extractedText: "冲突测试内容",
            subject: "Re: 季度预算评审",
          },
          "append",
          {
            api: conflictApi,
            getMountedController: () => liveController,
            mergeHtml: mergeReplyDraftHtml,
            openCompose: vi.fn(),
          },
        );
        closeDrawer();
      } catch (err) {
        caughtError = err instanceof Error ? err.message : String(err);
      }
    });
    expect(caughtError).not.toBeNull();
    expect(closeDrawer).not.toHaveBeenCalled();

    // Verify ReplyDraftBackfillDialog renders inline error Callout when kept open
    await act(async () => {
      root!.render(
        <ReplyDraftBackfillDialog
          open
          subject="Re: 季度预算评审"
          error={caughtError}
          onChoose={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
    });
    const errorEl = container.querySelector('[data-testid="reply-backfill-error"]');
    expect(errorEl).not.toBeNull();
    expect(errorEl!.textContent).toContain(caughtError!);
  });

  it("R4-M17 & R4-M18: passes guardConfirmed on single-check non-compose nav, preserves hc_A when PATCH hc_B fails, and never replaces body with empty string", async () => {
    const existingB = makeComposeSession({
      compose_id: "hc_B",
      version: 3,
      draft_value: "ephemeral",
      intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 77 },
      html_body: `<p><br></p>${SIGNATURE_HTML}${QUOTE_HTML}`,
    });

    // 1. Failed PATCH hc_B never calls openCompose (so untouched hc_A is never discarded) or closeDrawer
    const closeDrawer = vi.fn();
    const openComposeOnFail = vi.fn();
    const guardMock = vi.fn(async () => true);
    const failPatchApi = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({
        schema_version: 1 as const,
        items: [existingB],
        total: 1,
        next: null,
      })),
      updateHumanCompose: vi.fn(async () => {
        throw new Error("PATCH failed");
      }),
    });

    let patchErr: string | null = null;
    try {
      await prepareReplyDraftBackfill(
        { emailId: 77, extractedText: "回复正文" },
        {
          api: failPatchApi,
          getMountedController: () => null,
          mergeHtml: mergeReplyDraftHtml,
          ensureCanOpenCompose: guardMock,
          openCompose: openComposeOnFail,
        },
      );
      closeDrawer();
    } catch (err) {
      patchErr = err instanceof Error ? err.message : String(err);
    }
    expect(patchErr).toBe("PATCH failed");
    expect(openComposeOnFail).not.toHaveBeenCalled();
    expect(closeDrawer).not.toHaveBeenCalled();

    // 2. Succeeding PATCH hc_B forwards { guardConfirmed: true } so non-compose dirty view only prompts once
    const openComposeOnOk = vi.fn();
    const okPatchApi = makeComposeApi({
      humanComposeSessions: vi.fn(async () => ({
        schema_version: 1 as const,
        items: [existingB],
        total: 1,
        next: null,
      })),
      updateHumanCompose: vi.fn(async () => ({ ...existingB, version: 4 })),
    });
    const singleGuard = vi.fn(async () => true);
    await prepareReplyDraftBackfill(
      { emailId: 77, extractedText: "回复正文" },
      {
        api: okPatchApi,
        getMountedController: () => null,
        mergeHtml: mergeReplyDraftHtml,
        ensureCanOpenCompose: singleGuard,
        openCompose: openComposeOnOk,
      },
    );
    expect(singleGuard).toHaveBeenCalledTimes(1);
    expect(openComposeOnOk).toHaveBeenCalledWith(
      { mode: "reply", sourceEmailId: 77 },
      "hc_B",
      { guardConfirmed: true },
    );

    // 3. mergeReplyDraftHtml never wipes existing draft body with empty extractedText
    const original = `<p>已有草稿内容</p>${SIGNATURE_HTML}${QUOTE_HTML}`;
    const merged = mergeReplyDraftHtml(original, "   ", "replace");
    expect(merged).toContain("已有草稿内容");
  });
});
