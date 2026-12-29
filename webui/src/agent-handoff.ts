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

const CLIPBOARD_WRITE_TIMEOUT_MS = 1200;

function fallbackExecCopy(prompt: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function" || !document.body) {
    return false;
  }
  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = prompt;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) selection.addRange(range);
    }
    previousActive?.focus?.({ preventScroll: true });
  }
}

async function copyPromptToClipboard(prompt: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const wrote = await Promise.race([
        navigator.clipboard.writeText(prompt).then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), CLIPBOARD_WRITE_TIMEOUT_MS);
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (wrote) return true;
    }
  } catch {
    // Fall through to legacy execCommand copy.
  }
  return fallbackExecCopy(prompt);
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
