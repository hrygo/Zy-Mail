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

  it("reports a rejected handoff when the clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });

    const result = await handoffAgentPrompt({ sourceKind: "thread", prompt: "Draft a reply" });

    expect(result).toEqual({ ok: false, delivery: "rejected", reason: "CLIPBOARD_UNAVAILABLE" });
  });
});
