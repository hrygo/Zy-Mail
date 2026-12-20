export type AgentHandoffSourceKind =
  | "email"
  | "thread"
  | "attachment"
  | "all_attachments"
  | "daily_schedule";

export interface AgentHandoffMeta {
  title?: string;
  emailId?: number;
  threadId?: string;
  attachmentId?: number;
}

export interface AgentHandoffResult {
  ok: boolean;
  delivery: "draft" | "clipboard" | "cancelled" | "rejected";
  reason?: string;
}

async function copyPromptToClipboard(prompt: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(prompt);
      return true;
    }
  } catch {
    // ignore clipboard errors
  }
  return false;
}

/** Copy an Agent prompt to the clipboard: the workbench opens in an external browser. */
export async function handoffAgentPrompt(req: {
  sourceKind: AgentHandoffSourceKind;
  prompt: string;
  meta?: AgentHandoffMeta;
  timeoutMs?: number;
  resultTimeoutMs?: number;
}): Promise<AgentHandoffResult> {
  const copied = await copyPromptToClipboard(req.prompt);
  return copied
    ? { ok: true, delivery: "clipboard" }
    : { ok: false, delivery: "rejected", reason: "CLIPBOARD_UNAVAILABLE" };
}
