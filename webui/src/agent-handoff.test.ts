import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffAgentPrompt } from "./agent-handoff";

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  vi.restoreAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("agent-handoff", () => {
  it("copies the prompt to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const result = await handoffAgentPrompt({
      sourceKind: "email",
      prompt: "Summarize this email",
      meta: { title: "Weekly Sync", emailId: 1 },
    });

    expect(writeText).toHaveBeenCalledWith("Summarize this email");
    expect(result).toEqual({ ok: true, delivery: "clipboard" });
  });

  it("falls back to execCommand copy when clipboard writeText rejects", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });

    const result = await handoffAgentPrompt({ sourceKind: "thread", prompt: "Draft a reply" });

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(result).toEqual({ ok: true, delivery: "clipboard" });
    Reflect.deleteProperty(document, "execCommand");
  });

  it("falls back to execCommand copy when clipboard writeText hangs past timeout", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: vi.fn(() => new Promise<void>(() => {})) },
        configurable: true,
      });
      const execCommand = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });

      const promise = handoffAgentPrompt({ sourceKind: "email", prompt: "Timeout fallback" });
      await vi.advanceTimersByTimeAsync(1300);
      const result = await promise;

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(result).toEqual({ ok: true, delivery: "clipboard" });
      Reflect.deleteProperty(document, "execCommand");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a rejected handoff when the clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });

    const result = await handoffAgentPrompt({ sourceKind: "thread", prompt: "Draft a reply" });

    expect(result).toEqual({ ok: false, delivery: "rejected", reason: "CLIPBOARD_UNAVAILABLE" });
  });
});
