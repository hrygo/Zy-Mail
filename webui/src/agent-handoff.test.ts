import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handoffAgentPrompt } from "./agent-handoff";
import {
  DSH_PROTOCOL,
  initEmbedMode,
  resetEmbedModeCacheForTests,
  setDshChatBridgeReadyForTests,
} from "./embed-mode";

describe("agent-handoff", () => {
  beforeEach(() => {
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetEmbedModeCacheForTests();
    document.documentElement.removeAttribute("data-embed");
  });

  it("falls back to clipboard copy in web mode", async () => {
    window.history.replaceState({}, "", "/");
    initEmbedMode();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const result = await handoffAgentPrompt({
      sourceKind: "email",
      prompt: "Summarize this email",
      meta: { title: "Weekly Sync", emailId: 1 },
    });

    expect(writeText).toHaveBeenCalledWith("Summarize this email");
    expect(result).toEqual({ ok: true, delivery: "clipboard" });
  });

  it("completes two-phase handoffToAgent in dsh mode when bridge is ready", async () => {
    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();
    setDshChatBridgeReadyForTests(true);

    let fakeParent: Window;
    const postSpy = vi.fn((payload: { requestId?: string; type?: string }) => {
      if (payload.type === "handoffToAgent" && payload.requestId) {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              origin: window.location.origin,
              source: fakeParent,
              data: {
                protocol: DSH_PROTOCOL,
                type: "handoffToAgentAck",
                requestId: payload.requestId,
                accepted: true,
              },
            }),
          );
          window.dispatchEvent(
            new MessageEvent("message", {
              origin: window.location.origin,
              source: fakeParent,
              data: {
                protocol: DSH_PROTOCOL,
                type: "handoffToAgentResult",
                requestId: payload.requestId,
                delivery: "draft",
              },
            }),
          );
        });
      }
    });

    fakeParent = { postMessage: postSpy } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    const result = await handoffAgentPrompt({
      sourceKind: "thread",
      prompt: "Reply to thread",
      meta: { title: "Project Update", threadId: "t-9" },
      timeoutMs: 1000,
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, delivery: "draft" });
  });

  it("returns cancelled when host cancels handoff", async () => {
    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();
    setDshChatBridgeReadyForTests(true);

    let fakeParent: Window;
    const postSpy = vi.fn((payload: { requestId?: string; type?: string }) => {
      if (payload.type === "handoffToAgent" && payload.requestId) {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              origin: window.location.origin,
              source: fakeParent,
              data: {
                protocol: DSH_PROTOCOL,
                type: "handoffToAgentResult",
                requestId: payload.requestId,
                delivery: "cancelled",
                reason: "USER_CANCELLED",
              },
            }),
          );
        });
      }
    });

    fakeParent = { postMessage: postSpy } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    const result = await handoffAgentPrompt({
      sourceKind: "attachment",
      prompt: "Analyze attachment",
      meta: { attachmentId: 2 },
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      ok: false,
      delivery: "cancelled",
      reason: "USER_CANCELLED",
    });
  });

  it("falls back to clipboard on ACK_TIMEOUT and returns rejected when clipboard is unavailable", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();
    setDshChatBridgeReadyForTests(true);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const fakeParent = { postMessage: vi.fn() } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    const promise1 = handoffAgentPrompt({
      sourceKind: "email",
      prompt: "Prompt 1",
      timeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(60);
    await expect(promise1).resolves.toEqual({
      ok: true,
      delivery: "clipboard",
      reason: "ACK_TIMEOUT",
    });
    expect(writeText).toHaveBeenCalledWith("Prompt 1");

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const promise2 = handoffAgentPrompt({
      sourceKind: "email",
      prompt: "Prompt 2",
      timeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(60);
    await expect(promise2).resolves.toEqual({
      ok: false,
      delivery: "rejected",
      reason: "ACK_TIMEOUT",
    });
  });

  it("times out in phase 2 with RESULT_TIMEOUT when host acks but never sends result", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();
    setDshChatBridgeReadyForTests(true);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let fakeParent: Window;
    const postSpy = vi.fn((payload: { requestId?: string; type?: string }) => {
      if (payload.type === "handoffToAgent" && payload.requestId) {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              origin: window.location.origin,
              source: fakeParent,
              data: {
                protocol: DSH_PROTOCOL,
                type: "handoffToAgentAck",
                requestId: payload.requestId,
                accepted: true,
              },
            }),
          );
        });
      }
    });
    fakeParent = { postMessage: postSpy } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    const promise = handoffAgentPrompt({
      sourceKind: "email",
      prompt: "Slow host",
      timeoutMs: 50,
      resultTimeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(110);

    await expect(promise).resolves.toEqual({
      ok: true,
      delivery: "clipboard",
      reason: "RESULT_TIMEOUT",
    });
    expect(writeText).toHaveBeenCalledWith("Slow host");
  });

  it("handles clipboard_fallback, rejected reasons, POST_MESSAGE_FAILED, pagehide, and message filtering", async () => {
    window.history.replaceState({}, "", "/?embed=dsh");
    initEmbedMode();
    setDshChatBridgeReadyForTests(true);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let fakeParent: Window;
    const otherWindow = {} as Window;
    let nextDelivery: Record<string, unknown> = { delivery: "clipboard_fallback", reason: "HOST_FALLBACK" };
    const postSpy = vi.fn((payload: { requestId?: string }) => {
      queueMicrotask(() => {
        // Ignored messages: wrong origin, wrong source, wrong protocol, wrong requestId
        window.dispatchEvent(new MessageEvent("message", {
          origin: "https://evil.invalid",
          source: fakeParent,
          data: { protocol: DSH_PROTOCOL, type: "handoffToAgentResult", requestId: payload.requestId, delivery: "draft" },
        }));
        window.dispatchEvent(new MessageEvent("message", {
          origin: window.location.origin,
          source: otherWindow,
          data: { protocol: DSH_PROTOCOL, type: "handoffToAgentResult", requestId: payload.requestId, delivery: "draft" },
        }));
        window.dispatchEvent(new MessageEvent("message", {
          origin: window.location.origin,
          source: fakeParent,
          data: { protocol: "other/v1", type: "handoffToAgentResult", requestId: payload.requestId, delivery: "draft" },
        }));
        window.dispatchEvent(new MessageEvent("message", {
          origin: window.location.origin,
          source: fakeParent,
          data: { protocol: DSH_PROTOCOL, type: "handoffToAgentResult", requestId: "wrong-id", delivery: "draft" },
        }));
        // Valid message
        window.dispatchEvent(new MessageEvent("message", {
          origin: window.location.origin,
          source: fakeParent,
          data: { protocol: DSH_PROTOCOL, type: "handoffToAgentResult", requestId: payload.requestId, ...nextDelivery },
        }));
      });
    });

    fakeParent = { postMessage: postSpy } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(fakeParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(fakeParent);

    await expect(handoffAgentPrompt({ sourceKind: "email", prompt: "p1" })).resolves.toEqual({
      ok: true,
      delivery: "clipboard",
      reason: "HOST_FALLBACK",
    });

    nextDelivery = { delivery: "rejected", reason: "PAYLOAD_TOO_LARGE" };
    await expect(handoffAgentPrompt({ sourceKind: "email", prompt: "p2" })).resolves.toEqual({
      ok: true,
      delivery: "clipboard",
      reason: "PAYLOAD_TOO_LARGE",
    });
    expect(writeText).toHaveBeenCalledWith("p2");

    nextDelivery = { delivery: "rejected", reason: "UNAUTHORIZED" };
    await expect(handoffAgentPrompt({ sourceKind: "email", prompt: "p3" })).resolves.toEqual({
      ok: false,
      delivery: "rejected",
      reason: "UNAUTHORIZED",
    });

    // pagehide settles cleanly without overwriting clipboard
    writeText.mockClear();
    const hangingParent = { postMessage: vi.fn() } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(hangingParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(hangingParent);
    const pageHidePromise = handoffAgentPrompt({ sourceKind: "email", prompt: "p4", timeoutMs: 5000 });
    window.dispatchEvent(new Event("pagehide"));
    await expect(pageHidePromise).resolves.toEqual({
      ok: false,
      delivery: "cancelled",
      reason: "PAGE_HIDDEN",
    });
    expect(writeText).not.toHaveBeenCalled();

    // postMessage throwing falls back to clipboard with POST_MESSAGE_FAILED
    const throwingParent = {
      postMessage: vi.fn(() => {
        throw new Error("boom");
      }),
    } as unknown as Window;
    vi.spyOn(window, "top", "get").mockReturnValue(throwingParent);
    vi.spyOn(window, "parent", "get").mockReturnValue(throwingParent);
    await expect(handoffAgentPrompt({ sourceKind: "email", prompt: "p5" })).resolves.toEqual({
      ok: true,
      delivery: "clipboard",
      reason: "POST_MESSAGE_FAILED",
    });
  });
});
