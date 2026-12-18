import {
  DSH_PROTOCOL,
  getEmbedMode,
  isDshChatBridgeReady,
} from "./embed-mode";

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

const HANDSHAKE_TIMEOUT_MS = 800;
const RESULT_TIMEOUT_MS = 10_000;

function generateRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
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

export async function handoffAgentPrompt(req: {
  sourceKind: AgentHandoffSourceKind;
  prompt: string;
  meta?: AgentHandoffMeta;
  timeoutMs?: number;
  resultTimeoutMs?: number;
}): Promise<AgentHandoffResult> {
  const {
    sourceKind,
    prompt,
    meta,
    timeoutMs = HANDSHAKE_TIMEOUT_MS,
    resultTimeoutMs = RESULT_TIMEOUT_MS,
  } = req;

  if (
    typeof window === "undefined" ||
    getEmbedMode() !== "dsh" ||
    !isDshChatBridgeReady() ||
    window.self === window.top
  ) {
    const copied = await copyPromptToClipboard(prompt);
    return copied
      ? { ok: true, delivery: "clipboard" }
      : { ok: false, delivery: "rejected", reason: "CLIPBOARD_UNAVAILABLE" };
  }

  const requestId = generateRequestId();

  return await new Promise<AgentHandoffResult>((resolve) => {
    let settled = false;
    let ackReceived = false;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    let resultTimer: ReturnType<typeof setTimeout> | null = null;

    const cancelAckTimer = () => {
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
    };

    const cancelResultTimer = () => {
      if (resultTimer !== null) {
        clearTimeout(resultTimer);
        resultTimer = null;
      }
    };

    const cleanup = () => {
      cancelAckTimer();
      cancelResultTimer();
      window.removeEventListener("message", onMessage);
      window.removeEventListener("pagehide", onPageHide);
    };

    const finish = (result: AgentHandoffResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onPageHide = () => {
      // Host switched panels and unloaded the iframe; settle without overwriting clipboard.
      ackReceived = true;
      finish({ ok: false, delivery: "cancelled", reason: "PAGE_HIDDEN" });
    };

    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== window.parent) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data.protocol !== DSH_PROTOCOL) return;
      if (data.requestId !== requestId) return;

      if (data.type === "handoffToAgentAck") {
        if (!ackReceived) {
          ackReceived = true;
          cancelAckTimer();
          resultTimer = setTimeout(async () => {
            resultTimer = null;
            if (settled) return;
            const copied = await copyPromptToClipboard(prompt);
            if (copied) {
              finish({ ok: true, delivery: "clipboard", reason: "RESULT_TIMEOUT" });
            } else {
              finish({ ok: false, delivery: "rejected", reason: "RESULT_TIMEOUT" });
            }
          }, resultTimeoutMs);
        }
        return;
      }

      if (data.type === "handoffToAgentResult") {
        cancelAckTimer();
        cancelResultTimer();
        const delivery = data.delivery;
        const reason = typeof data.reason === "string" ? data.reason : undefined;

        if (delivery === "draft") {
          finish({ ok: true, delivery: "draft" });
          return;
        }
        if (delivery === "clipboard_fallback") {
          finish({ ok: true, delivery: "clipboard", reason });
          return;
        }
        if (delivery === "cancelled") {
          finish({ ok: false, delivery: "cancelled", reason: reason ?? "USER_CANCELLED" });
          return;
        }
        if (
          delivery === "rejected" &&
          (reason === "PAYLOAD_TOO_LARGE" || reason === "COMPOSER_UNAVAILABLE")
        ) {
          const copied = await copyPromptToClipboard(prompt);
          if (copied) {
            finish({ ok: true, delivery: "clipboard", reason });
          } else {
            finish({ ok: false, delivery: "rejected", reason });
          }
          return;
        }
        finish({ ok: false, delivery: "rejected", reason });
      }
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("pagehide", onPageHide, { once: true });

    ackTimer = setTimeout(async () => {
      ackTimer = null;
      if (settled || ackReceived) return;
      const copied = await copyPromptToClipboard(prompt);
      if (copied) {
        finish({ ok: true, delivery: "clipboard", reason: "ACK_TIMEOUT" });
      } else {
        finish({ ok: false, delivery: "rejected", reason: "ACK_TIMEOUT" });
      }
    }, timeoutMs);

    try {
      window.parent.postMessage(
        {
          protocol: DSH_PROTOCOL,
          type: "handoffToAgent",
          requestId,
          sourceKind,
          prompt,
          ...(meta ? { meta } : {}),
        },
        window.location.origin,
      );
    } catch {
      cancelAckTimer();
      void copyPromptToClipboard(prompt).then((copied) => {
        finish(
          copied
            ? { ok: true, delivery: "clipboard", reason: "POST_MESSAGE_FAILED" }
            : { ok: false, delivery: "rejected", reason: "POST_MESSAGE_FAILED" },
        );
      });
    }
  });
}
