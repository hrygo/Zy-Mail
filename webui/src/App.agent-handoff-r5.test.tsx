import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { ONBOARDING_STORAGE_KEY } from "./components/OnboardingModal";
import { resetRuntimeSurfaceCacheForTests } from "./utils/hostSurface";
import { useAgentHandoffContext } from "./agent-handoff";

const testState = vi.hoisted(() => ({
  drawerProps: null as any,
  composeProps: null as any,
  guardFn: null as (() => Promise<boolean>) | null,
  ctxOpenDrawer: null as ((runId: string) => void) | null,
  backfillOutcome: null as any,
  commitFn: null as any,
}));

vi.mock("./components/SettingsPanel", () => ({
  SettingsPanel: ({ returnLabel, onBack }: any) => (
    <div data-testid="mock-settings">
      <button type="button" data-testid="settings-back-btn" onClick={onBack}>
        {returnLabel || "返回"}
      </button>
    </div>
  ),
}));

vi.mock("./components/ComposeMailView", async () => {
  const ReactMod = await import("react");
  return {
    mergeReplyDraftHtml: (existing: string, text: string) => `${existing}<p>${text}</p>`,
    ComposeMailView: (props: any) => {
      testState.composeProps = props;
      const ctx = useAgentHandoffContext();
      testState.ctxOpenDrawer = (runId: string) => ctx?.openDrawerForRun(runId);
      ReactMod.useEffect(() => {
        props.onNavigationGuardChange?.(() => (testState.guardFn ? testState.guardFn() : Promise.resolve(true)));
        return () => props.onNavigationGuardChange?.(null);
      }, [props.onNavigationGuardChange]);
      return (
        <div
          data-testid="mock-compose"
          data-compose-id={props.composeId ?? ""}
          data-has-initial-body={String(Boolean(props.launch?.initialBodyText))}
        >
          <button
            type="button"
            data-testid="open-agent-drawer"
            onClick={() => ctx?.openDrawerForRun("run_1")}
          >
            open-drawer
          </button>
          <button
            type="button"
            data-testid="emit-discarded"
            onClick={() =>
              props.onSessionChange?.({
                compose_id: "hc_disc_1",
                status: "discarded",
                version: 2,
                intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 9 },
                to: [],
                cc: [],
                bcc: [],
                subject: "Re: test",
                html_body: "",
                text_body: "",
                attachments: [],
                created_at: "2027-01-01T00:00:00Z",
                updated_at: "2027-01-01T00:00:00Z",
              })
            }
          >
            discard
          </button>
          <button
            type="button"
            data-testid="emit-active"
            onClick={() =>
              props.onSessionChange?.({
                compose_id: "hc_keep_1",
                status: "editing",
                version: 1,
                intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 9 },
                to: [],
                cc: [],
                bcc: [],
                subject: "Re: keep",
                html_body: "<p>kept</p>",
                text_body: "kept",
                attachments: [],
                created_at: "2027-01-01T00:00:00Z",
                updated_at: "2027-01-01T00:00:00Z",
              })
            }
          >
            keep
          </button>
        </div>
      );
    },
  };
});

vi.mock("./components/AgentRunDrawer", async () => {
  const actual = await vi.importActual<typeof import("./components/AgentRunDrawer")>("./components/AgentRunDrawer");
  return {
    ...actual,
    AgentRunDrawer: (props: any) => {
      testState.drawerProps = props;
      return props.open ? <div data-testid="mock-agent-drawer">drawer</div> : null;
    },
    prepareReplyDraftBackfill: (...args: any[]) =>
      testState.backfillOutcome ? Promise.resolve(testState.backfillOutcome) : actual.prepareReplyDraftBackfill(...(args as [any, any])),
    commitReplyDraftBackfill: (...args: any[]) =>
      testState.commitFn ? testState.commitFn(...args) : actual.commitReplyDraftBackfill(...(args as [any, any, any])),
  };
});

let container: HTMLDivElement;
let root: Root;

const baseFetch = (url: string) => {
  if (url === "/api/health") return Promise.resolve({ ok: true, status: 200, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
  if (url === "/api/dashboard") return Promise.resolve({ ok: true, status: 200, json: async () => ({ total: 0, byDirection: [], spamCount: 0 }) });
  if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, status: 200, json: async () => ({ suggestions: [] }) });
  if (url === "/api/status") return Promise.resolve({ ok: true, status: 200, json: async () => ({ overall: "healthy", components: [], data_flows: [] }) });
  if (url === "/api/jobs") return Promise.resolve({ ok: true, status: 200, json: async () => ({ current: null, history: [] }) });
  if (url === "/api/agents") return Promise.resolve({ ok: true, status: 200, json: async () => ({ defaultProviderId: null, isDesktopShell: false, providers: [] }) });
  if (url.startsWith("/api/agent-runs")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ items: [], nextCursor: null }) });
  if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
  return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetRuntimeSurfaceCacheForTests();
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() { return values.size; },
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      key: (index: number) => [...values.keys()][index] ?? null,
    },
  });
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  window.history.replaceState(null, "", "/?view=compose");
  testState.drawerProps = null;
  testState.composeProps = null;
  testState.guardFn = null;
  testState.ctxOpenDrawer = null;
  testState.backfillOutcome = null;
  testState.commitFn = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetRuntimeSurfaceCacheForTests();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("R5-B02: hides ReplyDraftBackfillDialog while awaiting confirmUnsavedGuard and restores it if cancelled", async () => {
  vi.stubGlobal("fetch", vi.fn(baseFetch));
  let resolveGuard!: (ok: boolean) => void;
  testState.guardFn = () => new Promise<boolean>((resolve) => { resolveGuard = resolve; });
  testState.backfillOutcome = {
    status: "needs_confirmation",
    pending: {
      target: "unmounted",
      emailId: 77,
      extractedText: "建议回复内容",
      session: {
        compose_id: "hc_unmounted_77",
        status: "editing",
        version: 1,
        draft_value: "saved",
        subject: "已有回复",
        to: ["a@example.com"],
        cc: [],
        bcc: [],
        html_body: "<p>旧内容</p>",
        text_body: "旧内容",
        intent: { mode: "reply", reply_scope: "sender", source: null, source_email_id: 77 },
      },
    },
  };
  testState.commitFn = async (_pending: any, _choice: any, deps: any) => {
    const ok = await deps.ensureCanOpenCompose();
    if (!ok) throw new Error("已取消跳转");
  };

  await act(async () => {
    root.render(<App />);
  });
  await flush();

  await import("./components/AgentRunDrawer");
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="open-agent-drawer"]')?.click();
  });
  await flush(12);
  expect(testState.drawerProps).not.toBeNull();

  await act(async () => {
    testState.drawerProps.onInsertReplyDraft({ emailId: 77, extractedText: "建议回复内容" });
  });
  await flush();

  expect(container.querySelector('[data-testid="reply-backfill-dialog"]')).not.toBeNull();
  const appendBtn = container.querySelector<HTMLButtonElement>('[data-testid="reply-backfill-append-btn"]')!;
  await act(async () => {
    appendBtn.click();
  });
  await flush(4);

  // While confirmUnsavedGuard() is pending, ReplyDraftBackfillDialog must NOT be open
  expect(container.querySelector('[data-testid="reply-backfill-dialog"]')).toBeNull();

  await act(async () => {
    resolveGuard(false);
  });
  await flush(6);

  // After guard rejects, dialog reopens showing the cancellation error
  expect(container.querySelector('[data-testid="reply-backfill-dialog"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="reply-backfill-error"]')?.textContent).toContain("已取消跳转");
});

test("R5-M13: openSettings/returnFromSettings clears discarded composeId and leaving compose preserves active composeId while stripping initialBodyText", async () => {
  vi.stubGlobal("fetch", vi.fn(baseFetch));
  await act(async () => {
    root.render(<App />);
  });
  await flush();

  // Emit discarded session, navigate to settings, return -> composeId is cleared ("")
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="emit-discarded"]')?.click();
  });
  await flush(3);
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')?.click();
  });
  await flush(6);
  expect(container.querySelector('[data-testid="mock-settings"]')).not.toBeNull();
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="settings-back-btn"]')?.click();
  });
  await flush(6);
  expect(container.querySelector('[data-testid="mock-compose"]')?.getAttribute("data-compose-id")).toBe("");

  // Emit active draft, navigate to settings, return -> composeId is "hc_keep_1" and no initialBodyText
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="emit-active"]')?.click();
  });
  await flush(3);
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')?.click();
  });
  await flush(6);
  expect(container.querySelector('[data-testid="mock-settings"]')).not.toBeNull();
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="settings-back-btn"]')?.click();
  });
  await flush(6);
  expect(container.querySelector('[data-testid="mock-compose"]')?.getAttribute("data-compose-id")).toBe("hc_keep_1");
  expect(container.querySelector('[data-testid="mock-compose"]')?.getAttribute("data-has-initial-body")).toBe("false");
});

test("R5-N06: onOpenDraft surfaces non-404 errors without closing drawer, and onSwitchToThread aborts superseded lookup", async () => {
  const threadSignals: AbortSignal[] = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith("/api/mail-drafts/dr_err")) {
      return Promise.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: "DRAFT_READ_FAILED", message: "读取草稿失败" }),
      });
    }
    if (url.startsWith("/api/threads?")) {
      if (init?.signal) threadSignals.push(init.signal);
      return new Promise(() => {});
    }
    return baseFetch(url);
  });
  vi.stubGlobal("fetch", fetchMock);

  await act(async () => {
    root.render(<App />);
  });
  await flush();

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="open-agent-drawer"]')?.click();
  });
  await flush();
  expect(container.querySelector('[data-testid="mock-agent-drawer"]')).not.toBeNull();

  await act(async () => {
    testState.drawerProps.onOpenDraft("dr_err");
  });
  await flush(8);
  expect(container.querySelector('[data-testid="mock-agent-drawer"]')).not.toBeNull();
  expect(window.location.search).not.toContain("view=mail-drafts");

  await act(async () => {
    testState.drawerProps.onSwitchToThread("th_1");
    testState.drawerProps.onSwitchToThread("th_2");
  });
  await flush(4);
  expect(threadSignals.length).toBeGreaterThanOrEqual(2);
  expect(threadSignals[0].aborted).toBe(true);
});
