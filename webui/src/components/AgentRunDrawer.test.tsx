import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRunDrawer, getRunContextPresentation, prepareReplyDraftBackfill } from "./AgentRunDrawer";
import { BRAND_DISPLAY_NAME } from "../brand";
import { extractMailReplyDraftText, SafeAgentMarkdown } from "../utils/safe-agent-markdown";
import type { AgentRunDto, AgentTurnDto, PendingPermissionDto } from "../agent-handoff";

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

  triggerError(closed = false) {
    if (closed) this.readyState = 2;
    this.onerror?.(new Event("error"));
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

function makeRun(overrides: Partial<AgentRunDto> = {}): AgentRunDto {
  return {
    runId: "ar_1",
    providerId: "workbuddy",
    transport: "acp",
    sourceKind: "email",
    emailId: 12,
    emailIds: [],
    threadId: null,
    attachmentId: null,
    title: "季度预算评审",
    status: "running",
    latestTurnIndex: 1,
    artifacts: { draftIds: [], todoIds: [] },
    errorCode: null,
    errorMessage: null,
    skillReady: true,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<AgentTurnDto> = {}): AgentTurnDto {
  return {
    turnId: "turn_1",
    runId: "ar_1",
    turnIndex: 1,
    sessionReset: false,
    userPrompt: "请总结邮件并草拟回复",
    assistantMarkdown: "",
    status: "running",
    stopReason: null,
    usage: null,
    errorCode: null,
    errorMessage: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SafeAgentMarkdown & extractMailReplyDraftText", () => {
  it("renders safe AST markdown without dangerouslySetInnerHTML, blocks remote images and unsafe protocols", () => {
    const malicious = [
      "# 分析报告",
      "",
      "<script>alert(1)</script><img src=x onerror=alert(2)>",
      "",
      "[合法外链](https://example.com/docs) · [危险脚本](javascript:alert(1)) · [内部协议](zy-mail://open)",
      "",
      "![跟踪像素](https://evil.test/track.png)",
      "",
      "- [x] 已核对预算",
      "- [ ] 等待确认",
      "",
      "| 项目 | 金额 |",
      "| :--- | ---: |",
      "| 云服务 | 100 |",
    ].join("\n");

    act(() => {
      root.render(<SafeAgentMarkdown markdown={malicious} />);
    });

    // Zero <img> and zero <script> tags
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("[图片：跟踪像素]");

    // Only https: link rendered as <a> with target=_blank and rel=noopener noreferrer
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://example.com/docs");
    expect(links[0].getAttribute("target")).toBe("_blank");
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");

    // Task checkboxes & table rendered safely
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[0].disabled).toBe(true);
    expect(container.querySelector("table")).not.toBeNull();
  });

  it("extracts mail-reply fenced block deterministically or falls back to full markdown", () => {
    const withFence = "分析结论如下：\n\n```mail-reply\n您好，预算已核对无误。\n```\n\n以上。";
    expect(extractMailReplyDraftText(withFence)).toBe("您好，预算已核对无误。");
    expect(extractMailReplyDraftText("直接回复全文内容")).toBe("直接回复全文内容");
  });

  it("ignores Markdown reference link definitions (def tokens) without dumping raw syntax", () => {
    const md = "请查看 [预算规范][spec-link]。\n\n[spec-link]: https://example.com/budget-spec";
    act(() => {
      root.render(<SafeAgentMarkdown markdown={md} />);
    });
    const link = container.querySelector<HTMLAnchorElement>("a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://example.com/budget-spec");
    expect(container.textContent).not.toContain("[spec-link]:");
  });
});

describe("getRunContextPresentation 5-sourceKind ON DELETE SET NULL matrix", () => {
  it("computes exact subtitles, mismatch banners, and replyDraft rules across all 5 sourceKinds", () => {
    // email
    const emailOk = getRunContextPresentation(makeRun({ sourceKind: "email", emailId: 12 }), 99, null);
    expect(emailOk.subtitle).toBe("邮件 #12 · 季度预算评审");
    expect(emailOk.mismatch?.buttonLabel).toBe("切回原邮件");
    expect(emailOk.replyDraft).toEqual({ visible: true, enabled: true, disabledReason: undefined, targetEmailId: 12 });

    const emailDeleted = getRunContextPresentation(makeRun({ sourceKind: "email", emailId: null }), 99, null);
    expect(emailDeleted.subtitle).toBe("原关联邮件已删除 · 季度预算评审");
    expect(emailDeleted.mismatch).toBeNull();
    expect(emailDeleted.replyDraft.visible).toBe(true);
    expect(emailDeleted.replyDraft.enabled).toBe(false);

    // attachment
    const attOk = getRunContextPresentation(makeRun({ sourceKind: "attachment", emailId: 12, attachmentId: 5 }), 12, null);
    expect(attOk.subtitle).toBe("附件 #5（邮件 #12） · 季度预算评审");
    expect(attOk.replyDraft.enabled).toBe(true);

    const attRemoved = getRunContextPresentation(makeRun({ sourceKind: "attachment", emailId: 12, attachmentId: null }), 12, null);
    expect(attRemoved.subtitle).toBe("原附件已移除（邮件 #12） · 季度预算评审");
    expect(attRemoved.replyDraft.enabled).toBe(true);

    const attMailDeleted = getRunContextPresentation(makeRun({ sourceKind: "attachment", emailId: null, attachmentId: null }), 12, null);
    expect(attMailDeleted.subtitle).toBe("原关联邮件已删除 · 季度预算评审");
    expect(attMailDeleted.replyDraft.enabled).toBe(false);

    // all_attachments
    const allAttOk = getRunContextPresentation(makeRun({ sourceKind: "all_attachments", emailId: 12 }), 12, null);
    expect(allAttOk.subtitle).toBe("全部附件（邮件 #12） · 季度预算评审");
    expect(allAttOk.replyDraft.enabled).toBe(true);

    const allAttDeleted = getRunContextPresentation(makeRun({ sourceKind: "all_attachments", emailId: null }), 12, null);
    expect(allAttDeleted.subtitle).toBe("原关联邮件已删除 · 季度预算评审");
    expect(allAttDeleted.replyDraft.enabled).toBe(false);

    // thread
    const threadOk = getRunContextPresentation(makeRun({ sourceKind: "thread", threadId: "th_1", emailId: 12 }), 12, "th_2");
    expect(threadOk.subtitle).toBe("会话线程 · 季度预算评审");
    expect(threadOk.mismatch?.buttonLabel).toBe("切回原线程");
    expect(threadOk.replyDraft).toEqual({ visible: true, enabled: true, targetEmailId: 12 });

    const threadOrphan = getRunContextPresentation(makeRun({ sourceKind: "thread", threadId: null, emailId: 12 }), 99, null);
    expect(threadOrphan.subtitle).toBe("单邮件会话（邮件 #12） · 季度预算评审");
    expect(threadOrphan.mismatch?.buttonLabel).toBe("切回原邮件");
    expect(threadOrphan.replyDraft.visible).toBe(true);

    const threadDeleted = getRunContextPresentation(makeRun({ sourceKind: "thread", threadId: null, emailId: null }), 99, null);
    expect(threadDeleted.subtitle).toBe("原会话线程已移除 · 季度预算评审");
    expect(threadDeleted.replyDraft.visible).toBe(false);

    // daily_schedule
    const daily = getRunContextPresentation(makeRun({ sourceKind: "daily_schedule", emailId: null }), 12, "th_1");
    expect(daily.subtitle).toBe("日程与自动化引导 · 季度预算评审");
    expect(daily.mismatch).toBeNull();
    expect(daily.replyDraft.visible).toBe(false);
  });
});

describe("AgentRunDrawer SSE streaming, permissions, gap recovery, and retry", () => {
  it("streams text deltas, detects offset gap to reconnect, handles permission approval & artifacts", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/agent-runs?")) {
        return new Response(JSON.stringify({ items: [makeRun()], nextCursor: null }), { status: 200 });
      }
      if (url === "/api/agent-runs/ar_1/permissions/perm_1" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, status: "running" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onOpenDraft = vi.fn();
    const onInsertReplyDraft = vi.fn();
    const onSwitchToEmail = vi.fn();

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_1"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "请总结邮件" }}
          activeEmailId={99}
          onClose={vi.fn()}
          onOpenDraft={onOpenDraft}
          onInsertReplyDraft={onInsertReplyDraft}
          onSwitchToEmail={onSwitchToEmail}
        />,
      );
      await Promise.resolve();
    });

    expect(MockEventSource.instances).toHaveLength(1);
    const es1 = MockEventSource.instances[0];
    expect(es1.url).toBe("/api/agent-runs/ar_1/stream");

    // 1. Snapshot initializes authoritative state + mismatch banner
    await act(async () => {
      es1.emit("snapshot", {
        snapshotSeq: 2,
        run: makeRun(),
        turns: [makeTurn({ assistantMarkdown: "你好" })],
        pendingPermissions: [],
      });
    });
    expect(container.textContent).toContain("你好");
    expect(container.querySelector('[data-testid="agent-run-mismatch-banner"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-run-switch-back-btn"]')?.click();
    });
    expect(onSwitchToEmail).toHaveBeenCalledWith(12);

    // 2. Contiguous text_delta appends cleanly
    await act(async () => {
      es1.emit("text_delta", { turnIndex: 1, offset: 2, delta: "，世界" });
    });
    expect(container.textContent).toContain("你好，世界");

    // 3. Gap detected (offset 20 > length 5) closes es1 and opens es2 with ?afterSeq=2
    await act(async () => {
      es1.emit("text_delta", { turnIndex: 1, offset: 20, delta: "gap" });
    });
    expect(es1.closed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(2);
    const es2 = MockEventSource.instances[1];
    expect(es2.url).toBe("/api/agent-runs/ar_1/stream?afterSeq=2");
    expect(container.querySelector('[data-testid="agent-run-reconnecting"]')).not.toBeNull();

    // 4. Snapshot clears reconnecting banner and delivers pending permission card
    const perm: PendingPermissionDto = {
      reqId: "perm_1",
      runId: "ar_1",
      turnIndex: 1,
      scopeKey: "zy-mail:draft:prepare",
      title: "准备本地邮件草稿",
      commandDisplay: "zy-mail draft prepare --reply-to 12",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 90_000).toISOString(),
    };
    await act(async () => {
      es2.emit("snapshot", {
        snapshotSeq: 4,
        run: makeRun({ status: "waiting_permission" }),
        turns: [makeTurn({ assistantMarkdown: "```mail-reply\n已收到，周一回复您。\n```" })],
        pendingPermissions: [perm],
      });
    });
    expect(container.querySelector('[data-testid="agent-run-reconnecting"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-permission-card-perm_1"]')).not.toBeNull();
    expect(container.textContent).toContain("zy-mail draft prepare --reply-to 12");

    // Approve once
    const allowBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "允许一次",
    );
    await act(async () => {
      allowBtn!.click();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agent-runs/ar_1/permissions/perm_1",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-zymail-ui": "1" }),
        body: JSON.stringify({ decision: "allow_once" }),
      }),
    );

    // 5. Tool trace + completion + artifact actions
    await act(async () => {
      es2.emit("tool_call", { callId: "c1", turnIndex: 1, title: "生成本地草稿", commandDisplay: "zy-mail draft prepare", level: "L2" }, "5");
      es2.emit("tool_result", { callId: "c1", ok: true, durationMs: 42, summary: "已生成草稿", artifactsAdded: { draftIds: ["dr_88"] } }, "6");
      es2.emit("turn_completed", { turnId: "turn_1", turnIndex: 1, stopReason: "end_turn", usage: null, artifacts: { draftIds: ["dr_88"], todoIds: [] } }, "7");
      es2.emit("run_completed", { latestTurnIndex: 1, artifacts: { draftIds: ["dr_88"], todoIds: [] } }, "8");
    });

    const draftBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-artifact-draft-dr_88"]');
    expect(draftBtn).not.toBeNull();
    await act(async () => {
      draftBtn!.click();
    });
    expect(onOpenDraft).toHaveBeenCalledWith("dr_88");

    const insertBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-insert-reply-btn"]');
    expect(insertBtn?.disabled).toBe(false);
    await act(async () => {
      insertBtn!.click();
    });
    expect(onInsertReplyDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        emailId: 12,
        extractedText: "已收到，周一回复您。",
      }),
    );
  });

  it("retries a failed turn by posting a new UUID clientRequestId with the failed turn userPrompt", async () => {
    let postedBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs/ar_fail/messages" && init?.method === "POST") {
        postedBody = JSON.parse(String(init.body || "{}"));
        return new Response(
          JSON.stringify({
            run: makeRun({ runId: "ar_fail", status: "running", latestTurnIndex: 2 }),
            turn: makeTurn({ runId: "ar_fail", turnId: "turn_2", turnIndex: 2, userPrompt: String(postedBody?.prompt || "") }),
            sessionReset: false,
            deduplicated: false,
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_fail"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "请分析" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    await act(async () => {
      MockEventSource.instances[0].emit("snapshot", {
        snapshotSeq: 3,
        run: makeRun({
          runId: "ar_fail",
          status: "failed",
          errorCode: "AGENT_TURN_TIMEOUT",
          errorMessage: "本轮执行超时",
        }),
        turns: [makeTurn({ runId: "ar_fail", status: "failed", userPrompt: "失败轮次的原始提示词" })],
        pendingPermissions: [],
      });
    });

    expect(container.querySelector('[data-testid="agent-run-error-callout"]')?.textContent).toContain("AGENT_TURN_TIMEOUT");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-run-retry-turn-btn"]')?.click();
      await Promise.resolve();
    });

    expect(postedBody).not.toBeNull();
    expect(postedBody!.prompt).toBe("失败轮次的原始提示词");
    expect(typeof postedBody!.clientRequestId).toBe("string");
    expect(String(postedBody!.clientRequestId).length).toBeGreaterThan(8);
  });

  it("preserves assistantMarkdown and reply backfill when backend replays persisted events after snapshot (B-04)", async () => {
    const onInsertReplyDraft = vi.fn();

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_replay"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "请草拟回复" }}
          onClose={vi.fn()}
          onInsertReplyDraft={onInsertReplyDraft}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[0];
    // Real backend SSE order: snapshot with snapshotSeq=6 followed by replayed seq 1..6 persisted events
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 6,
        run: makeRun({
          runId: "ar_replay",
          status: "completed",
          latestTurnIndex: 1,
          artifacts: { draftIds: ["dr_1"], todoIds: [] },
        }),
        turns: [
          makeTurn({
            runId: "ar_replay",
            turnIndex: 1,
            status: "completed",
            userPrompt: "请草拟回复",
            assistantMarkdown: "```mail-reply\n这是完整的建议回复\n```",
          }),
        ],
        pendingPermissions: [],
      });

      es.emit("run_started", { runId: "ar_replay" }, "1");
      es.emit("turn_started", { turnId: "turn_1", turnIndex: 1, sessionReset: false }, "2");
      es.emit("tool_call", { callId: "tc_1", title: "读取邮件", commandDisplay: "zy-mail read 12", level: "L1" }, "3");
      es.emit("tool_result", { callId: "tc_1", ok: true, durationMs: 35, summary: "已读取" }, "4");
      es.emit("turn_completed", { turnIndex: 1, stopReason: "end_turn" }, "5");
      es.emit("run_completed", { latestTurnIndex: 1, artifacts: { draftIds: ["dr_1"], todoIds: [] } }, "6");
    });

    // assistantMarkdown must remain intact, trace reconstructed, and reply backfill enabled
    expect(container.textContent).toContain("这是完整的建议回复");
    expect(container.textContent).toContain("读取邮件");
    expect(container.textContent).toContain("zy-mail read 12");

    const insertBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-insert-reply-btn"]');
    expect(insertBtn).not.toBeNull();
    expect(insertBtn!.disabled).toBe(false);
    await act(async () => {
      insertBtn!.click();
    });
    expect(onInsertReplyDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        emailId: 12,
        extractedText: "这是完整的建议回复",
      }),
    );

    // Even a stray live turn_started (seq > snapshotSeq) must never wipe completed turn markdown or downgrade status
    await act(async () => {
      es.emit("turn_started", { turnId: "turn_1", turnIndex: 1, sessionReset: false }, "9");
    });
    expect(container.textContent).toContain("这是完整的建议回复");
    expect(container.querySelector('[data-testid="agent-run-turn-1"]')?.textContent).toContain("已完成");
  });

  it("preserves userPrompt, assistantMarkdown, and traces in loadDetailFallback when EventSource is undefined", async () => {
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/agent-runs/ar_fallback")) {
        return new Response(
          JSON.stringify({
            run: makeRun({ runId: "ar_fallback", status: "completed", latestTurnIndex: 1 }),
            turns: [
              makeTurn({
                runId: "ar_fallback",
                turnIndex: 1,
                status: "completed",
                userPrompt: "兜底模式的用户提示词",
                assistantMarkdown: "兜底模式的助手回复结论",
              }),
            ],
            events: [
              { seq: 1, runId: "ar_fallback", turnIndex: 1, eventType: "turn_started", payload: { turnId: "turn_1", turnIndex: 1 }, createdAt: "2027-01-01T00:00:00.000Z" },
              { seq: 2, runId: "ar_fallback", turnIndex: 1, eventType: "tool_call", payload: { callId: "c_fb", title: "查询正文", commandDisplay: "zy-mail show 12", level: "L1" }, createdAt: "2027-01-01T00:00:01.000Z" },
              { seq: 3, runId: "ar_fallback", turnIndex: 1, eventType: "tool_result", payload: { callId: "c_fb", ok: true, durationMs: 18, summary: "OK" }, createdAt: "2027-01-01T00:00:02.000Z" },
              { seq: 4, runId: "ar_fallback", turnIndex: 1, eventType: "turn_completed", payload: { turnIndex: 1 }, createdAt: "2027-01-01T00:00:03.000Z" },
              { seq: 5, runId: "ar_fallback", turnIndex: 1, eventType: "run_completed", payload: { latestTurnIndex: 1 }, createdAt: "2027-01-01T00:00:04.000Z" },
            ],
            eventsHasMore: false,
            pendingPermissions: [],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_fallback"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "兜底模式的用户提示词" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("兜底模式的用户提示词");
    expect(container.textContent).toContain("兜底模式的助手回复结论");
    expect(container.textContent).toContain("查询正文");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="agent-run-insert-reply-btn"]')?.disabled).toBe(false);
  });

  it("attributes replayed multi-turn tool_call events without payload.turnIndex to the correct turn", async () => {
    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_multi"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "多轮分析" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[0];
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 6,
        run: makeRun({ runId: "ar_multi", status: "completed", latestTurnIndex: 2 }),
        turns: [
          makeTurn({ runId: "ar_multi", turnId: "t_1", turnIndex: 1, status: "completed", assistantMarkdown: "第一轮回复" }),
          makeTurn({ runId: "ar_multi", turnId: "t_2", turnIndex: 2, status: "completed", assistantMarkdown: "第二轮回复" }),
        ],
        pendingPermissions: [],
      });

      // Tool calls omit payload.turnIndex; must follow replayed turn_started turnIndex rather than latestTurnIndex=2
      es.emit("turn_started", { turnId: "t_1", turnIndex: 1 }, "1");
      es.emit("tool_call", { callId: "tc_t1", title: "第一轮工具", commandDisplay: "zy-mail show 12", level: "L1" }, "2");
      es.emit("tool_result", { callId: "tc_t1", ok: true, durationMs: 10 }, "3");
      es.emit("turn_started", { turnId: "t_2", turnIndex: 2 }, "4");
      es.emit("tool_call", { callId: "tc_t2", title: "第二轮工具", commandDisplay: "zy-mail todo list", level: "L1" }, "5");
      es.emit("tool_result", { callId: "tc_t2", ok: true, durationMs: 20 }, "6");
    });

    const turn1El = container.querySelector('[data-testid="agent-run-turn-1"]')!;
    const turn2El = container.querySelector('[data-testid="agent-run-turn-2"]')!;
    expect(turn1El.textContent).toContain("第一轮工具");
    expect(turn1El.textContent).not.toContain("第二轮工具");
    expect(turn2El.textContent).toContain("第二轮工具");
    expect(turn2El.textContent).not.toContain("第一轮工具");
  });

  it("handles POST /cancel, follow-up submission, renders BRAND_DISPLAY_NAME, and stops reconnecting on 404 probe", async () => {
    vi.useFakeTimers();
    let followUpBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs/ar_ops/cancel" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, status: "cancelled" }), { status: 200 });
      }
      if (url === "/api/agent-runs/ar_ops/messages" && init?.method === "POST") {
        followUpBody = JSON.parse(String(init.body || "{}"));
        return new Response(
          JSON.stringify({
            run: makeRun({ runId: "ar_ops", status: "running", latestTurnIndex: 2 }),
            turn: makeTurn({ runId: "ar_ops", turnId: "turn_2", turnIndex: 2, userPrompt: String(followUpBody?.prompt || "") }),
            sessionReset: false,
            deduplicated: false,
          }),
          { status: 201 },
        );
      }
      if (url.startsWith("/api/agent-runs/ar_ops?")) {
        return new Response(JSON.stringify({ code: "NOT_FOUND", message: "会话不存在", retryable: false }), { status: 404 });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_ops"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "初始分析" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const es1 = MockEventSource.instances[0];
    await act(async () => {
      es1.emit("snapshot", {
        snapshotSeq: 1,
        run: makeRun({ runId: "ar_ops", status: "running" }),
        turns: [makeTurn({ runId: "ar_ops", status: "running", assistantMarkdown: "部分输出" })],
        pendingPermissions: [],
      });
    });

    // Verify BRAND_DISPLAY_NAME is rendered in composer hint
    expect(container.textContent).toContain(`发信与撤回始终由你在 ${BRAND_DISPLAY_NAME} 人工确认`);

    // 1. Cancel running task
    const cancelBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agent-runs/ar_ops/cancel",
      expect.objectContaining({ method: "POST" }),
    );
    expect(container.textContent).toContain("已取消");

    // 2. Submit follow-up prompt on cancelled run -> posts /messages and opens new SSE stream
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="agent-run-followup-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(textarea, "请补充截止日期");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-followup-submit"]')!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((followUpBody as Record<string, unknown> | null)?.prompt).toBe("请补充截止日期");
    expect(textarea.value).toBe("");
    expect(MockEventSource.instances).toHaveLength(2);

    // 3. Trigger closed EventSource error -> probes GET /api/agent-runs/ar_ops?... -> 404 stops reconnecting!
    const es2 = MockEventSource.instances[1];
    await act(async () => {
      es2.triggerError(true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("会话不存在");
    expect(container.querySelector('[data-testid="agent-run-reconnecting"]')).toBeNull();

    // Advancing timers must NOT spawn another EventSource
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("keys toolTraces by turnIndex:callId so Turn 2 colliding callId never overwrites or drops Turn 1 traces (R2-M03)", async () => {
    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_collide"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "多轮分析" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[0];
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 6,
        run: makeRun({ runId: "ar_collide", status: "completed", latestTurnIndex: 2 }),
        turns: [
          makeTurn({ runId: "ar_collide", turnId: "t_1", turnIndex: 1, status: "completed", assistantMarkdown: "第一轮完成" }),
          makeTurn({ runId: "ar_collide", turnId: "t_2", turnIndex: 2, status: "completed", assistantMarkdown: "第二轮完成" }),
        ],
        pendingPermissions: [],
      });

      // Turn 1 and Turn 2 both reuse callId="call_1" (e.g. Codex/ACP per-turn call numbering)
      es.emit("turn_started", { turnId: "t_1", turnIndex: 1 }, "1");
      es.emit("tool_call", { callId: "call_1", title: "第一轮查邮件", commandDisplay: "zy-mail show 12", level: "L1" }, "2");
      es.emit("tool_result", { callId: "call_1", ok: true, durationMs: 12, summary: "T1成功" }, "3");
      es.emit("turn_started", { turnId: "t_2", turnIndex: 2 }, "4");
      es.emit("tool_call", { callId: "call_1", title: "第二轮建草稿", commandDisplay: "zy-mail draft prepare", level: "L2" }, "5");
      es.emit("tool_result", { callId: "call_1", ok: false, durationMs: 45, summary: "T2失败" }, "6");
    });

    const turn1El = container.querySelector('[data-testid="agent-run-turn-1"]')!;
    const turn2El = container.querySelector('[data-testid="agent-run-turn-2"]')!;
    expect(turn1El.textContent).toContain("第一轮查邮件");
    expect(turn1El.textContent).toContain("T1成功");
    expect(turn1El.textContent).toContain("完成 (12ms)");
    expect(turn1El.textContent).not.toContain("第二轮建草稿");
    expect(turn2El.textContent).toContain("第二轮建草稿");
    expect(turn2El.textContent).toContain("T2失败");
    expect(turn2El.textContent).toContain("失败");
    expect(turn2El.textContent).not.toContain("第一轮查邮件");
  });

  it("clears pendingPermissions immediately on handleCancelRun and guards against stale run switches (R2-M19)", async () => {
    let resolveCancelA: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs/ar_perm_cancel/cancel" && init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, status: "cancelled" }), { status: 200 }));
      }
      if (url === "/api/agent-runs/ar_a/cancel" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveCancelA = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const perm: PendingPermissionDto = {
      reqId: "perm_cancel_1",
      runId: "ar_perm_cancel",
      turnIndex: 1,
      scopeKey: "zy-mail:draft:prepare",
      title: "待取消的审批",
      commandDisplay: "zy-mail draft prepare",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_perm_cancel"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "分析" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    await act(async () => {
      MockEventSource.instances[0].emit("snapshot", {
        snapshotSeq: 2,
        run: makeRun({ runId: "ar_perm_cancel", status: "waiting_permission" }),
        turns: [makeTurn({ runId: "ar_perm_cancel", status: "waiting_permission" })],
        pendingPermissions: [perm],
      });
    });

    expect(container.querySelector('[data-testid="agent-permission-card-perm_cancel_1"]')).not.toBeNull();

    // Clicking cancel must clear pendingPermissions immediately on HTTP 200
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="agent-permission-card-perm_cancel_1"]')).toBeNull();
    expect(container.textContent).toContain("已取消");

    // Stale run switch guard: start cancelling ar_a, switch drawer to ar_b before ar_a resolves
    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_a"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "A" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    const esA = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      esA.emit("snapshot", {
        snapshotSeq: 1,
        run: makeRun({ runId: "ar_a", status: "running", title: "会话A" }),
        turns: [makeTurn({ runId: "ar_a", status: "running" })],
        pendingPermissions: [],
      });
    });

    // Kick off cancel on ar_a (stays pending)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')?.click();
      await Promise.resolve();
    });

    // Switch drawer to ar_b while ar_a cancel is still in flight
    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_b"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "B" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });
    const esB = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      esB.emit("snapshot", {
        snapshotSeq: 1,
        run: makeRun({ runId: "ar_b", status: "running", title: "会话B" }),
        turns: [makeTurn({ runId: "ar_b", status: "running", assistantMarkdown: "B进行中" })],
        pendingPermissions: [],
      });
    });

    // Now resolve stale ar_a cancel response — must NOT flip ar_b to cancelled!
    await act(async () => {
      resolveCancelA?.(new Response(JSON.stringify({ ok: true, status: "cancelled" }), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("运行中");
    expect(container.textContent).not.toContain("已取消");
    expect(container.textContent).toContain("B进行中");
  });

  it("caps consecutive text_delta gap-recovery reconnects per turn with backoff (R2-M19)", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_gap_cap"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "gap test" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const emitStaleSnapshotAndGap = async () => {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1];
      await act(async () => {
        es.emit("snapshot", {
          snapshotSeq: 1,
          run: makeRun({ runId: "ar_gap_cap", status: "running" }),
          turns: [makeTurn({ runId: "ar_gap_cap", status: "running", assistantMarkdown: "hi" })],
          pendingPermissions: [],
        });
      });
      await act(async () => {
        es.emit("text_delta", { turnIndex: 1, offset: 50, delta: "future" });
      });
    };

    // Attempt 1 (immediate reconnect -> 2 instances)
    await emitStaleSnapshotAndGap();
    await act(async () => { await Promise.resolve(); });
    expect(MockEventSource.instances).toHaveLength(2);

    // Attempt 2 (500ms backoff -> 3 instances)
    await emitStaleSnapshotAndGap();
    expect(MockEventSource.instances).toHaveLength(2);
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(MockEventSource.instances).toHaveLength(3);

    // Attempt 3 (1000ms backoff -> 4 instances)
    await emitStaleSnapshotAndGap();
    expect(MockEventSource.instances).toHaveLength(3);
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(MockEventSource.instances).toHaveLength(4);

    // 4th consecutive gap exceeds cap (3) -> paused, no further EventSource spawned
    await emitStaleSnapshotAndGap();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(MockEventSource.instances).toHaveLength(4);
    expect(container.querySelector('[data-testid="agent-run-reconnecting"]')).toBeNull();
  });

  it("R3-M10: cancel settles non-terminal turns and hydrates detail when cancel reports completed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/agent-runs/ar_cancel_done/cancel" && init?.method === "POST") {
          return new Response(JSON.stringify({ ok: true, status: "completed" }), { status: 200 });
        }
        if (url.startsWith("/api/agent-runs/ar_cancel_done?")) {
          return new Response(
            JSON.stringify({
              run: makeRun({
                runId: "ar_cancel_done",
                status: "completed",
                artifacts: { draftIds: ["d_final"], todoIds: [42] },
              }),
              turns: [
                makeTurn({
                  runId: "ar_cancel_done",
                  status: "completed",
                  assistantMarkdown: "最终完整结论",
                }),
              ],
              events: [],
              eventsHasMore: false,
              pendingPermissions: [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_cancel_done"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "cancel done" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 1,
        run: makeRun({ runId: "ar_cancel_done", status: "running" }),
        turns: [makeTurn({ runId: "ar_cancel_done", status: "running", assistantMarkdown: "部分输出" })],
        pendingPermissions: [],
      });
    });

    const cancelBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("已完成");
    expect(container.textContent).toContain("最终完整结论");
    expect(container.querySelector('[data-testid="agent-artifact-draft-d_final"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-artifact-todo-42"]')).not.toBeNull();
  });

  it("R3-M10: handles concurrent multi-permission submits and removes stale card on 409 transitioning to running", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/permissions/req_1") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, status: "waiting_permission" }), { status: 200 });
      }
      if (url.includes("/permissions/req_2") && init?.method === "POST") {
        return new Response(JSON.stringify({ code: "CONFLICT", message: "审批请求已失效" }), { status: 409 });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentRunDrawer
          open
          runId="ar_multi_perm"
          slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "multi perm" }}
          onClose={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      es.emit("snapshot", {
        snapshotSeq: 1,
        run: makeRun({ runId: "ar_multi_perm", status: "waiting_permission" }),
        turns: [makeTurn({ runId: "ar_multi_perm", status: "running" })],
        pendingPermissions: [
          {
            reqId: "req_1",
            runId: "ar_multi_perm",
            turnIndex: 1,
            scopeKey: "zy-mail:draft:prepare",
            title: "审批 1",
            commandDisplay: "zy-mail draft prepare --reply-to 1",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 90_000).toISOString(),
          },
          {
            reqId: "req_2",
            runId: "ar_multi_perm",
            turnIndex: 1,
            scopeKey: "zy-mail:draft:prepare",
            title: "审批 2",
            commandDisplay: "zy-mail draft prepare --reply-to 2",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 90_000).toISOString(),
          },
        ],
      });
    });

    const card1Btn = container.querySelector<HTMLButtonElement>('[data-testid="agent-permission-card-req_1"] button.btn-primary')!;
    const card2Btn = container.querySelector<HTMLButtonElement>('[data-testid="agent-permission-card-req_2"] button.btn-primary')!;

    await act(async () => {
      card1Btn.click();
      card2Btn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/permissions/req_1"))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/permissions/req_2"))).toBe(true);
    expect(container.querySelector('[data-testid="agent-permission-card-req_1"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-permission-card-req_2"]')).toBeNull();
    expect(container.textContent).toContain("运行中");
  });

  it("R3-M11: Branch 2 aborts before calling updateHumanCompose when ensureCanOpenCompose returns false", async () => {
    const updateHumanCompose = vi.fn();
    const openCompose = vi.fn();
    const humanComposeSessions = vi.fn().mockResolvedValue({
      items: [
        {
          compose_id: "hc_ephemeral_1",
          version: 1,
          status: "editing",
          draft_value: "ephemeral",
          intent: { mode: "reply", source_email_id: 55 },
          to: ["a@example.com"],
          cc: [],
          bcc: [],
          subject: "Re: 测试",
          html_body: "<p></p>",
        },
      ],
    });

    await expect(
      prepareReplyDraftBackfill(
        { emailId: 55, extractedText: "建议回复内容" },
        {
          api: { humanComposeSessions, updateHumanCompose },
          getMountedController: () => null,
          mergeHtml: (existing, text) => `${existing}<p>${text}</p>`,
          ensureCanOpenCompose: async () => false,
          openCompose,
        },
      ),
    ).rejects.toThrow("已取消跳转至写信页");

    expect(updateHumanCompose).not.toHaveBeenCalled();
    expect(openCompose).not.toHaveBeenCalled();
  });

  it("R5-M14: disables composer while cancelling and ignores stale cancel/detail responses after run switch or newer turn", async () => {
    const run1 = makeRun({ runId: "run_r5_1", status: "running", latestTurnIndex: 2 });
    const run2 = makeRun({ runId: "run_r5_2", status: "completed", latestTurnIndex: 0 });
    const run3 = makeRun({ runId: "run_r5_3", status: "running", latestTurnIndex: 2 });
    let resolveCancel!: (res: Response) => void;
    let resolveDetail!: (res: Response) => void;
    let detailCallCount = 0;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs/run_r5_1/cancel" && init?.method === "POST") {
        return new Promise<Response>((resolve) => { resolveCancel = resolve; });
      }
      if (url === "/api/agent-runs/run_r5_3/cancel" && init?.method === "POST") {
        return new Response(JSON.stringify({ runId: "run_r5_3", status: "cancelled" }), { status: 200 });
      }
      if (url.startsWith("/api/agent-runs/run_r5_3?")) {
        detailCallCount += 1;
        return new Promise<Response>((resolve) => { resolveDetail = resolve; });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mountRun = async (id: string) => {
      await act(async () => {
        root.render(
          <AgentRunDrawer
            open
            runId={id}
            slotContext={{ sourceKind: "email", meta: { emailId: 12 }, resetKey: 12, prompt: "r5" }}
            onClose={vi.fn()}
          />,
        );
        await Promise.resolve();
      });
    };

    await mountRun("run_r5_1");
    const es1 = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      es1.emit("snapshot", {
        snapshotSeq: 1,
        run: run1,
        turns: [makeTurn({ runId: "run_r5_1", turnIndex: 2, status: "running", assistantMarkdown: "working" })],
        pendingPermissions: [],
      });
    });

    const cancelBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')!;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });

    // While cancelling, follow-up composer textarea must be disabled
    const followUpInput = container.querySelector<HTMLTextAreaElement>('[data-testid="agent-run-followup-input"]')!;
    expect(followUpInput.disabled).toBe(true);

    // Switch to run_r5_2 while run_r5_1 cancel is still in flight
    await mountRun("run_r5_2");
    const es2 = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      es2.emit("snapshot", {
        snapshotSeq: 1,
        run: run2,
        turns: [makeTurn({ runId: "run_r5_2", turnIndex: 0, status: "completed", assistantMarkdown: "done-2" })],
        pendingPermissions: [],
      });
    });
    expect(container.textContent).toContain("done-2");

    // Stale cancel response from run_r5_1 resolves -> must NOT clobber run_r5_2
    await act(async () => {
      resolveCancel(new Response(JSON.stringify({ runId: "run_r5_1", status: "cancelled" }), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("done-2");
    expect(container.textContent).not.toContain("已取消");

    // Test stale getAgentRunDetail with lower latestTurnIndex ignored after cancel
    await mountRun("run_r5_3");
    const es3 = MockEventSource.instances[MockEventSource.instances.length - 1];
    await act(async () => {
      es3.emit("snapshot", {
        snapshotSeq: 1,
        run: run3,
        turns: [makeTurn({ runId: "run_r5_3", turnIndex: 2, status: "running", assistantMarkdown: "latest-turn-2" })],
        pendingPermissions: [],
      });
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-run-cancel-btn"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(detailCallCount).toBe(1);
    await act(async () => {
      resolveDetail(
        new Response(
          JSON.stringify({
            run: { ...run3, status: "cancelled", latestTurnIndex: 0 },
            turns: [makeTurn({ runId: "run_r5_3", turnIndex: 0, status: "cancelled", assistantMarkdown: "stale-turn-0" })],
            events: [],
            pendingPermissions: [],
            latestSeq: 0,
            hasMoreBefore: false,
            hasMoreAfter: false,
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("latest-turn-2");
    expect(container.textContent).not.toContain("stale-turn-0");
  });
});
