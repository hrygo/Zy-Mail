import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRunDrawer, getRunContextPresentation } from "./AgentRunDrawer";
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
});
