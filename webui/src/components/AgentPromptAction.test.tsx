import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentPromptAction } from "./AgentPromptAction";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderAction(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
}

function button(name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((item) => (
    item.getAttribute("aria-label") === name || item.textContent?.trim() === name
  ));
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}

async function clickButton(name: string) {
  await act(async () => {
    button(name).click();
    await Promise.resolve();
  });
}

test("copies the default prompt and reports success", async () => {
  await renderAction(<AgentPromptAction prompt="DEFAULT PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(writeText).toHaveBeenCalledWith("DEFAULT PROMPT");
  expect(container.textContent).toContain("✓ 已复制");
  expect(container.textContent).toContain("已复制，可直接粘贴给 Agent");
  expect(button("交给 Agent")).toBeDefined();
  expect(container.querySelector('[aria-label="选择 Agent 分析场景"]')).toBeNull();
  expect(container.querySelector('[aria-label="查看提示词"]')).toBeNull();
});

test("keeps copied feedback out of layout flow and preserves the button label width", async () => {
  await renderAction(<AgentPromptAction prompt="DEFAULT PROMPT" resetKey={7} />);

  const copyButton = button("交给 Agent");
  const labelSlot = copyButton.querySelector<HTMLElement>("[data-copy-label]");
  const feedback = container.querySelector<HTMLElement>(".agent-prompt-action__feedback");
  expect(labelSlot?.style.visibility).toBe("visible");
  expect(feedback?.style.position).toBe("absolute");
  expect(feedback?.style.minHeight).toBe("");
  expect(feedback?.querySelector('[role="status"]')).not.toBeNull();
  expect(feedback?.querySelector('[role="alert"]')).not.toBeNull();

  await clickButton("交给 Agent");

  expect(copyButton.querySelector<HTMLElement>("[data-copy-label]")?.style.visibility).toBe("hidden");
  expect(copyButton.querySelector("[data-copy-success]")).not.toBeNull();
  expect(feedback?.style.position).toBe("absolute");
});

test("reports clipboard failure without opening a prompt preview", async () => {
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="MANUAL PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(document.body.textContent).toContain("复制失败，请重试");
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("reports unavailable clipboard without opening a prompt preview", async () => {
  vi.stubGlobal("navigator", {});
  await renderAction(<AgentPromptAction prompt="MANUAL PROMPT" resetKey={7} />);

  await clickButton("交给 Agent");

  expect(document.body.textContent).toContain("复制失败，请重试");
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("clears copied and preview state when resetKey changes", async () => {
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="MAIL 7" resetKey={7} />);
  await clickButton("交给 Agent");
  expect(container.textContent).toContain("复制失败，请重试");

  writeText.mockResolvedValue(undefined);
  await renderAction(<AgentPromptAction prompt="MAIL 8" resetKey={8} />);

  expect(container.textContent).not.toContain("复制失败，请重试");
  expect(container.querySelector('[role="alert"] .agent-prompt-action__toast')).toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
  expect(container.textContent).toContain("交给 Agent");
});

test("ignores a stale clipboard result after resetKey changes", async () => {
  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValue(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await renderAction(<AgentPromptAction prompt="MAIL 7" resetKey={7} />);

  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });
  await renderAction(<AgentPromptAction prompt="MAIL 8" resetKey={8} />);
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });

  expect(container.textContent).not.toContain("✓ 已复制");
  expect(container.textContent).not.toContain("已复制，可直接粘贴给 Agent");
  expect(document.querySelector("textarea")).toBeNull();
});

test("clears an earlier success state while a new copy is pending", async () => {
  await renderAction(<AgentPromptAction prompt="PROMPT" resetKey={7} />);
  await clickButton("交给 Agent");
  expect(container.textContent).toContain("✓ 已复制");

  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValueOnce(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });

  expect(container.textContent).not.toContain("✓ 已复制");
  expect(container.textContent).not.toContain("已复制，可直接粘贴给 Agent");
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });
});

test("uses warning toast styling, aligns start when requested, and auto-dismisses errors", async () => {
  vi.useFakeTimers();
  writeText.mockRejectedValue(new Error("denied"));
  await renderAction(<AgentPromptAction prompt="FAIL" resetKey={9} align="start" />);

  await clickButton("交给 Agent");
  const feedback = container.querySelector<HTMLElement>(".agent-prompt-action__feedback")!;
  expect(feedback.getAttribute("role")).toBeNull();
  expect(feedback.style.left).toBe("0px");
  expect(feedback.style.right).toBe("");
  expect(feedback.querySelector('[role="status"] .agent-prompt-action__toast')).toBeNull();
  expect(feedback.querySelector('[role="alert"] .agent-prompt-action__toast--warning')).not.toBeNull();

  await act(async () => {
    vi.advanceTimersByTime(2700);
  });
  expect(container.textContent).not.toContain("复制失败，请重试");
});

test("ignores pending handoff resolution after unmount without scheduling a leaked timer", async () => {
  vi.useFakeTimers();
  let resolveCopy: (() => void) | undefined;
  writeText.mockReturnValue(new Promise<void>((resolve) => {
    resolveCopy = resolve;
  }));
  await renderAction(<AgentPromptAction prompt="UNMOUNT" resetKey={10} />);

  await act(async () => {
    button("交给 Agent").click();
    await Promise.resolve();
  });
  await act(async () => {
    root?.unmount();
  });
  await act(async () => {
    resolveCopy?.();
    await Promise.resolve();
  });
  expect(vi.getTimerCount()).toBe(0);
});

import {
  AgentHandoffProvider,
  buildAgentRunsQueryForSlot,
  computeActiveSlotKey,
  normalizeDailyScheduleEmailIds,
  useAgentHandoffContext,
  type AgentRunDto,
  type AgentsListResponse,
  type ProviderStatusDto,
} from "../agent-handoff";

function makeProvider(overrides: Partial<ProviderStatusDto> = {}): ProviderStatusDto {
  return {
    providerId: "workbuddy",
    displayName: "WorkBuddy",
    priority: 0,
    enabled: true,
    isDefault: true,
    preferredTransport: "acp",
    activeTransport: "acp",
    customBinaryPath: null,
    minVersionHint: "1.0.0",
    installPageUrl: "https://www.workbuddy.ai/download",
    acpUpgradeCommand: null,
    health: {
      runtime: "acp_ready",
      auth: "likely_ready",
      cli: "ready",
      skill: "current",
      cliFixCommand: null,
      loginHint: null,
    },
    ...overrides,
  };
}

function makeRun(overrides: Partial<AgentRunDto> = {}): AgentRunDto {
  return {
    runId: "ar_100",
    providerId: "workbuddy",
    transport: "acp",
    sourceKind: "email",
    emailId: 10,
    emailIds: [],
    threadId: "thread-shared",
    attachmentId: null,
    title: "测试邮件",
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

test("computes collision-free activeSlotKey tuples aligned 1-to-1 with GET /api/agent-runs", () => {
  // Email ignores threadId so two emails in the same thread never collide.
  expect(computeActiveSlotKey("email", { emailId: 10, threadId: "t1" }, 10)).toBe('["email",10]');
  expect(computeActiveSlotKey("email", { emailId: 11, threadId: "t1" }, 11)).toBe('["email",11]');
  expect(computeActiveSlotKey("all_attachments", { emailId: 10 }, 10)).toBe('["all_attachments",10]');
  expect(computeActiveSlotKey("attachment", { emailId: 10, attachmentId: 99 }, "10:99")).toBe('["attachment",99]');
  expect(computeActiveSlotKey("thread", { emailId: 10, threadId: "t1" }, 10)).toBe('["thread","tid","t1"]');
  expect(computeActiveSlotKey("thread", { emailId: 10 }, 10)).toBe('["thread","eid",10]');
  expect(computeActiveSlotKey("daily_schedule")).toBe('["daily_schedule"]');

  expect(buildAgentRunsQueryForSlot("email", { emailId: 10, threadId: "t1" }, 10)).toEqual({
    sourceKind: "email",
    emailId: 10,
  });
  expect(buildAgentRunsQueryForSlot("all_attachments", { emailId: 10 }, 10)).toEqual({
    sourceKind: "all_attachments",
    emailId: 10,
  });
  expect(buildAgentRunsQueryForSlot("attachment", { emailId: 10, attachmentId: 99 })).toEqual({
    sourceKind: "attachment",
    attachmentId: 99,
  });
  expect(buildAgentRunsQueryForSlot("thread", { emailId: 10, threadId: "t1" })).toEqual({
    sourceKind: "thread",
    threadId: "t1",
  });
  expect(buildAgentRunsQueryForSlot("thread", { emailId: 10 })).toEqual({
    sourceKind: "thread",
    emailId: 10,
    threadIdNull: "1",
  });
  expect(buildAgentRunsQueryForSlot("daily_schedule")).toEqual({
    sourceKind: "daily_schedule",
  });
  expect(normalizeDailyScheduleEmailIds([3, -1, 0, 3, 5, "x", 2.5])).toEqual([3, 5]);
  expect(normalizeDailyScheduleEmailIds(undefined)).toEqual([]);
});

test("4-state Split Button isolates activeSlotKey across sibling buttons and same-thread emails", async () => {
  const createdRuns: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/agent-runs" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      createdRuns.push({ url, body });
      return new Response(
        JSON.stringify({
          run: makeRun({
            runId: `ar_${createdRuns.length}`,
            sourceKind: body.sourceKind,
            emailId: body.meta?.emailId ?? null,
            threadId: body.meta?.threadId ?? null,
            attachmentId: body.meta?.attachmentId ?? null,
            providerId: body.providerId || "workbuddy",
            status: "running",
          }),
          turn: {
            turnId: "t_1",
            runId: `ar_${createdRuns.length}`,
            turnIndex: 1,
            sessionReset: false,
            userPrompt: body.prompt,
            assistantMarkdown: "",
            status: "running",
            stopReason: null,
            usage: null,
            errorCode: null,
            errorMessage: null,
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
            completedAt: null,
          },
          deduplicated: false,
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const onOpenAgentHub = vi.fn();
  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [
      makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", priority: 0, enabled: true, isDefault: true }),
      makeProvider({ providerId: "codex", displayName: "Codex", priority: 1, enabled: true, isDefault: false }),
    ],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents} onOpenAgentHub={onOpenAgentHub}>
      <div data-testid="btn-email-10">
        <AgentPromptAction prompt="EMAIL 10" resetKey={10} sourceKind="email" meta={{ emailId: 10, threadId: "thread-shared" }} />
      </div>
      <div data-testid="btn-email-11">
        <AgentPromptAction prompt="EMAIL 11" resetKey={11} sourceKind="email" meta={{ emailId: 11, threadId: "thread-shared" }} />
      </div>
      <div data-testid="btn-all-att-10">
        <AgentPromptAction prompt="ALL ATT 10" resetKey={10} sourceKind="all_attachments" meta={{ emailId: 10 }} />
      </div>
      <div data-testid="btn-thread-shared">
        <AgentPromptAction prompt="THREAD" resetKey={10} sourceKind="thread" meta={{ emailId: 10, threadId: "thread-shared" }} />
      </div>
    </AgentHandoffProvider>,
  );

  const email10Btn = container.querySelector<HTMLButtonElement>('[data-testid="btn-email-10"] button.agent-prompt-action__btn')!;
  const email11Btn = container.querySelector<HTMLButtonElement>('[data-testid="btn-email-11"] button.agent-prompt-action__btn')!;
  const allAtt10Btn = container.querySelector<HTMLButtonElement>('[data-testid="btn-all-att-10"] button.agent-prompt-action__btn')!;
  const threadBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-thread-shared"] button.agent-prompt-action__btn')!;

  expect(email10Btn.textContent).toContain("交给 WorkBuddy");
  await act(async () => {
    email10Btn.click();
    await Promise.resolve();
  });

  // Only email-10 is busy; email-11 (same threadId!), all_attachments-10 (same resetKey!), and thread remain idle.
  expect(email10Btn.getAttribute("aria-busy")).toBe("true");
  expect(email11Btn.getAttribute("aria-busy")).toBeNull();
  expect(allAtt10Btn.getAttribute("aria-busy")).toBeNull();
  expect(threadBtn.getAttribute("aria-busy")).toBeNull();
  expect(createdRuns).toHaveLength(1);

  // Clicking busy email-10 again focuses drawer without creating a duplicate run.
  await act(async () => {
    email10Btn.click();
    await Promise.resolve();
  });
  expect(createdRuns).toHaveLength(1);

  // Dropdown on email-11 allows one-shot Codex run without changing global default.
  const caret11 = container.querySelector<HTMLButtonElement>('[data-testid="btn-email-11"] button.agent-prompt-action__split-caret')!;
  await act(async () => {
    caret11.click();
  });
  const oneShotCodex = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((el) => el.textContent?.includes("本次交给 Codex"));
  expect(oneShotCodex).toBeDefined();
  await act(async () => {
    oneShotCodex!.click();
    await Promise.resolve();
  });
  expect(createdRuns).toHaveLength(2);
  expect(createdRuns[1].body.providerId).toBe("codex");
  expect(fetchMock.mock.calls.some(([u]) => u === "/api/agents/default")).toBe(false);

  // Dropdown "打开 AI Agent 接入中心…" triggers callback.
  await act(async () => {
    caret11.click();
  });
  const hubItem = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((el) => el.textContent?.includes("打开 AI Agent 接入中心"));
  await act(async () => {
    hubItem!.click();
  });
  expect(onOpenAgentHub).toHaveBeenCalledTimes(1);
});

test("Quick Connect popover connects ready provider and preserves connection when createRun returns 403 SPAM_BLOCKED", async () => {
  const connectedProvider = makeProvider({ providerId: "workbuddy", enabled: true, isDefault: true });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          provider: connectedProvider,
          handshake: { transport: "acp", protocolVersion: 1, latencyMs: 120 },
        }),
        { status: 200 },
      );
    }
    if (url === "/api/agents") {
      return new Response(
        JSON.stringify({
          defaultProviderId: "workbuddy",
          isDesktopShell: false,
          providers: [connectedProvider],
        }),
        { status: 200 },
      );
    }
    if (url === "/api/agent-runs" && init?.method === "POST") {
      return new Response(
        JSON.stringify({ code: "SPAM_BLOCKED", message: "垃圾邮件已阻断 Agent 分析", retryable: false }),
        { status: 403 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const initialAgents: AgentsListResponse = {
    defaultProviderId: null,
    isDesktopShell: false,
    providers: [
      makeProvider({ providerId: "workbuddy", enabled: false, isDefault: false }),
    ],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents}>
      <AgentPromptAction prompt="SPAM PROMPT" resetKey={42} sourceKind="email" meta={{ emailId: 42 }} />
    </AgentHandoffProvider>,
  );

  // Clicking primary button opens Quick Connect popover.
  await clickButton("交给 Agent");
  const popover = container.querySelector('[data-testid="agent-quick-connect-popover"]');
  expect(popover).not.toBeNull();
  expect(popover?.textContent).toContain("检测到 WorkBuddy → 一键接入并开始分析");

  await clickButton("一键接入并开始分析");
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // Even though POST /api/agent-runs returned 403 SPAM_BLOCKED, WorkBuddy stays connected!
  expect(container.textContent).toContain("交给 WorkBuddy");
  expect(container.querySelector('[data-testid="agent-quick-connect-popover"]')).toBeNull();
});

test("deduplicates double-clicks before createAgentRun resolves and shows active non-default provider label (N-02)", async () => {
  let resolveRunCreate: ((resp: Response) => void) | null = null;
  let createCalls = 0;
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/agent-runs" && init?.method === "POST") {
      createCalls += 1;
      const body = JSON.parse(String(init.body || "{}"));
      return new Promise<Response>((resolve) => {
        resolveRunCreate = resolve;
      }).then((resp) => resp ?? new Response(JSON.stringify({ run: makeRun({ providerId: body.providerId || "workbuddy" }) }), { status: 201 }));
    }
    return Promise.resolve(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
  });
  vi.stubGlobal("fetch", fetchMock);

  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [
      makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", priority: 0, enabled: true, isDefault: true }),
      makeProvider({ providerId: "codex", displayName: "Codex", priority: 1, enabled: true, isDefault: false }),
    ],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents}>
      <AgentPromptAction prompt="DOUBLE CLICK" resetKey={55} sourceKind="email" meta={{ emailId: 55 }} />
    </AgentHandoffProvider>,
  );

  const primaryBtn = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__btn")!;
  // Synchronous double-click before POST resolves must issue only 1 request
  await act(async () => {
    primaryBtn.click();
    primaryBtn.click();
    await Promise.resolve();
  });
  expect(createCalls).toBe(1);

  // Resolve with a non-default providerId ("codex") to verify N-02 active provider label
  await act(async () => {
    resolveRunCreate?.(
      new Response(
        JSON.stringify({
          run: makeRun({ runId: "ar_codex_55", providerId: "codex", emailId: 55, status: "running" }),
          turn: {
            turnId: "t_55",
            runId: "ar_codex_55",
            turnIndex: 1,
            sessionReset: false,
            userPrompt: "DOUBLE CLICK",
            assistantMarkdown: "",
            status: "running",
            stopReason: null,
            usage: null,
            errorCode: null,
            errorMessage: null,
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
            completedAt: null,
          },
          deduplicated: false,
        }),
        { status: 201 },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(primaryBtn.textContent).toContain("Codex 运行中…");
  expect(primaryBtn.textContent).not.toContain("WorkBuddy 运行中…");
});

test("surfaces 429 and 403 launch errors in drawerState when POST /api/agent-runs fails", async () => {
  const responses = [
    new Response(JSON.stringify({ code: "RATE_LIMITED", message: "并发任务数已达上限", retryable: true }), { status: 429 }),
    new Response(JSON.stringify({ code: "SPAM_BLOCKED", message: "垃圾邮件禁止分析", retryable: false }), { status: 403 }),
  ];
  let idx = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs" && init?.method === "POST") {
        return responses[idx++];
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }),
  );

  function LaunchErrorProbe() {
    const ctx = useAgentHandoffContext();
    return (
      <div data-testid="launch-error-probe">
        {ctx?.drawerState.open ? "OPEN:" : "CLOSED:"}
        {ctx?.drawerState.launchError?.code ?? ""}
        {":"}
        {ctx?.drawerState.launchError?.message ?? ""}
      </div>
    );
  }

  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", enabled: true, isDefault: true })],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents}>
      <AgentPromptAction prompt="ERR PROMPT" resetKey={66} sourceKind="email" meta={{ emailId: 66 }} />
      <LaunchErrorProbe />
    </AgentHandoffProvider>,
  );

  const primaryBtn = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__btn")!;
  await act(async () => {
    primaryBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="launch-error-probe"]')?.textContent).toBe(
    "OPEN:RATE_LIMITED:并发任务数已达上限",
  );

  await act(async () => {
    primaryBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="launch-error-probe"]')?.textContent).toBe(
    "OPEN:SPAM_BLOCKED:垃圾邮件禁止分析",
  );
});

test("disables split menu one-shot provider items while slot is running (R2-M19)", async () => {
  let createCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agent-runs" && init?.method === "POST") {
        createCalls += 1;
        return new Response(
          JSON.stringify({
            run: makeRun({ runId: `ar_busy_${createCalls}`, emailId: 77, providerId: "workbuddy", status: "running" }),
            turn: {
              turnId: "t_77",
              runId: `ar_busy_${createCalls}`,
              turnIndex: 1,
              sessionReset: false,
              userPrompt: "BUSY SLOT",
              assistantMarkdown: "",
              status: "running",
              stopReason: null,
              usage: null,
              errorCode: null,
              errorMessage: null,
              createdAt: "2027-01-01T00:00:00.000Z",
              updatedAt: "2027-01-01T00:00:00.000Z",
              completedAt: null,
            },
            deduplicated: false,
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }),
  );

  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [
      makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", priority: 0, enabled: true, isDefault: true }),
      makeProvider({ providerId: "codex", displayName: "Codex", priority: 1, enabled: true, isDefault: false }),
    ],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents}>
      <AgentPromptAction prompt="BUSY SLOT" resetKey={77} sourceKind="email" meta={{ emailId: 77 }} />
    </AgentHandoffProvider>,
  );

  const primaryBtn = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__btn")!;
  await act(async () => {
    primaryBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(createCalls).toBe(1);
  expect(primaryBtn.getAttribute("aria-busy")).toBe("true");

  // Open split menu while running -> one-shot Codex item must be disabled and not fire duplicate run
  const caret = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__split-caret")!;
  await act(async () => {
    caret.click();
  });
  const oneShotCodex = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((el) => el.textContent?.includes("本次交给 Codex"))!;
  expect(oneShotCodex).toBeDefined();
  expect(oneShotCodex.disabled).toBe(true);
  await act(async () => {
    oneShotCodex.click();
    await Promise.resolve();
  });
  expect(createCalls).toBe(1);
});

test("normalizes numeric slot keys, cleans up activeRunsBySlot by runId across keys, hydrates under StrictMode, and polls non-drawer active runs (R2-M18/M19)", async () => {
  // 1. Numeric ID normalization in computeActiveSlotKey
  expect(computeActiveSlotKey("email", undefined, "10")).toBe(computeActiveSlotKey("email", { emailId: 10 }, 10));
  expect(computeActiveSlotKey("email", undefined, "010")).toBe('["email",10]');
  expect(computeActiveSlotKey("thread", undefined, "42")).toBe('["thread","eid",42]');

  // 2. React StrictMode active-run hydration + background polling while drawer inspects another run + cross-slot runId cleanup
  vi.useFakeTimers();
  let polledOtherRun = false;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/agent-runs?limit=10")) {
      return new Response(
        JSON.stringify({
          items: [
            makeRun({ runId: "ar_bg", sourceKind: "email", emailId: 88, status: "running" }),
          ],
          nextCursor: null,
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("/api/agent-runs/ar_bg?")) {
      polledOtherRun = true;
      return new Response(
        JSON.stringify({
          run: makeRun({ runId: "ar_bg", sourceKind: "email", emailId: 88, status: "completed" }),
          turns: [],
          events: [],
          eventsHasMore: false,
          pendingPermissions: [],
        }),
        { status: 200 },
      );
    }
    if (url === "/api/agent-runs" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          run: makeRun({ runId: "ar_thread_resolve", sourceKind: "thread", emailId: 90, threadId: "th_resolved", status: "running" }),
          turn: {
            turnId: "t_90",
            runId: "ar_thread_resolve",
            turnIndex: 1,
            sessionReset: false,
            userPrompt: "THREAD",
            assistantMarkdown: "",
            status: "running",
            stopReason: null,
            usage: null,
            errorCode: null,
            errorMessage: null,
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
            completedAt: null,
          },
          deduplicated: false,
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const ctxHolder: { current: ReturnType<typeof useAgentHandoffContext> } = { current: null };
  function CtxSpy() {
    ctxHolder.current = useAgentHandoffContext();
    return null;
  }

  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", enabled: true, isDefault: true })],
  };

  await renderAction(
    <React.StrictMode>
      <AgentHandoffProvider initialAgents={initialAgents}>
        <AgentPromptAction prompt="BG" resetKey={88} sourceKind="email" meta={{ emailId: 88 }} />
        <CtxSpy />
      </AgentHandoffProvider>
    </React.StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // StrictMode remount must still hydrate ar_bg!
  expect(ctxHolder.current?.activeRunsBySlot['["email",88]']?.runId).toBe("ar_bg");

  // Open drawer on a DIFFERENT (terminal) run; 3s poller must still poll ar_bg and clear it when completed
  await act(async () => {
    ctxHolder.current?.openDrawerForRun("ar_other_done");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3100);
  });
  expect(polledOtherRun).toBe(true);
  expect(ctxHolder.current?.activeRunsBySlot['["email",88]']).toBeUndefined();

  // Launch thread without threadId (stored under ["thread","eid",90]); server returns threadId="th_resolved".
  // Completing via syncRunSummary must clear the original launch slot too!
  await act(async () => {
    await ctxHolder.current?.startRun({ sourceKind: "thread", prompt: "THREAD", meta: { emailId: 90 }, resetKey: 90 });
  });
  expect(ctxHolder.current?.activeRunsBySlot['["thread","eid",90]']?.runId).toBe("ar_thread_resolve");
  await act(async () => {
    ctxHolder.current?.syncRunSummary(makeRun({ runId: "ar_thread_resolve", sourceKind: "thread", emailId: 90, threadId: "th_resolved", status: "completed" }));
  });
  expect(ctxHolder.current?.activeRunsBySlot['["thread","eid",90]']).toBeUndefined();
  expect(ctxHolder.current?.activeRunsBySlot['["thread","tid","th_resolved"]']).toBeUndefined();
});

test("R3-M09: normalizes leading-zero/zero/overflow IDs consistently and guards refreshAgents with epoch", async () => {
  expect(buildAgentRunsQueryForSlot("email", undefined, "010")).toEqual({ sourceKind: "email", emailId: 10 });
  expect(computeActiveSlotKey("email", undefined, "0")).toBe('["email",null]');
  expect(computeActiveSlotKey("email", undefined, "999999999999999999999999")).toBe('["email",null]');

  let resolveStaleRefresh!: (value: Response) => void;
  let agentsCallCount = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents" && (!init?.method || init.method === "GET")) {
        agentsCallCount += 1;
        if (agentsCallCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveStaleRefresh = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            defaultProviderId: "workbuddy",
            isDesktopShell: false,
            providers: [makeProvider({ providerId: "workbuddy", enabled: true, isDefault: true })],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            provider: makeProvider({ providerId: "workbuddy", enabled: true, isDefault: true }),
            handshake: { transport: "acp", latencyMs: 12 },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/agent-runs" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            run: makeRun({ runId: "ar_epoch", emailId: 10, providerId: "workbuddy", status: "running" }),
            turn: {
              turnId: "t_epoch",
              runId: "ar_epoch",
              turnIndex: 1,
              sessionReset: false,
              userPrompt: "EPOCH",
              assistantMarkdown: "",
              status: "running",
              stopReason: null,
              usage: null,
              errorCode: null,
              errorMessage: null,
              createdAt: "2027-01-01T00:00:00.000Z",
              updatedAt: "2027-01-01T00:00:00.000Z",
              completedAt: null,
            },
            deduplicated: false,
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }),
  );

  const ctxHolder: { current: ReturnType<typeof useAgentHandoffContext> } = { current: null };
  function CtxSpy() {
    ctxHolder.current = useAgentHandoffContext();
    return null;
  }

  await renderAction(
    <AgentHandoffProvider
      initialAgents={{
        defaultProviderId: null,
        isDesktopShell: false,
        providers: [makeProvider({ providerId: "workbuddy", enabled: false, isDefault: false })],
      }}
    >
      <CtxSpy />
    </AgentHandoffProvider>,
  );

  let staleRefreshPromise!: Promise<AgentsListResponse | null>;
  await act(async () => {
    staleRefreshPromise = ctxHolder.current!.refreshAgents(false);
    await Promise.resolve();
  });

  await act(async () => {
    await ctxHolder.current!.quickConnectAndRun({
      providerId: "workbuddy",
      sourceKind: "email",
      prompt: "EPOCH",
      meta: { emailId: 10 },
      resetKey: 10,
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(ctxHolder.current?.defaultProviderId).toBe("workbuddy");

  // Resolve stale pre-connect refresh with defaultProviderId: null -> MUST be ignored
  await act(async () => {
    resolveStaleRefresh(
      new Response(
        JSON.stringify({
          defaultProviderId: null,
          isDesktopShell: false,
          providers: [makeProvider({ providerId: "workbuddy", enabled: false, isDefault: false })],
        }),
        { status: 200 },
      ),
    );
    await staleRefreshPromise;
    await Promise.resolve();
  });
  expect(ctxHolder.current?.defaultProviderId).toBe("workbuddy");
});

test("R3-M12: split menu supports focus/Arrow/Home/End/Escape stopPropagation and guards quickConnectAndRun across resetKey", async () => {
  const initialAgents: AgentsListResponse = {
    defaultProviderId: "workbuddy",
    isDesktopShell: false,
    providers: [
      makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", priority: 0, enabled: true, isDefault: true }),
      makeProvider({ providerId: "codex", displayName: "Codex", priority: 1, enabled: true, isDefault: false }),
    ],
  };

  await renderAction(
    <AgentHandoffProvider initialAgents={initialAgents}>
      <AgentPromptAction prompt="MENU KEY" resetKey={101} sourceKind="email" meta={{ emailId: 101 }} />
    </AgentHandoffProvider>,
  );

  const caret = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__split-caret")!;
  await act(async () => {
    caret.click();
  });
  const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  expect(menuItems.length).toBeGreaterThanOrEqual(2);
  expect(document.activeElement).toBe(menuItems[0]);

  const menuEl = container.querySelector<HTMLDivElement>('[role="menu"]')!;
  await act(async () => {
    menuEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(menuItems[1]);
  await act(async () => {
    menuEl.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(menuItems[menuItems.length - 1]);
  await act(async () => {
    menuEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(menuItems[0]);

  let windowSawEscape = false;
  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowSawEscape = true;
  };
  window.addEventListener("keydown", onWindowKeyDown);
  try {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(caret);
    expect(windowSawEscape).toBe(false);
  } finally {
    window.removeEventListener("keydown", onWindowKeyDown);
  }

  // quickGenRef guard: stale quickConnectAndRun error from resetKey=1 must not show after switching to resetKey=2
  let resolveConnect!: (value: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveConnect = resolve;
        });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }),
  );

  await renderAction(
    <AgentHandoffProvider
      key="quick-provider"
      initialAgents={{
        defaultProviderId: null,
        isDesktopShell: false,
        providers: [makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", enabled: false, isDefault: false, health: { runtime: "acp_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null } })],
      }}
    >
      <AgentPromptAction prompt="QUICK A" resetKey={1} sourceKind="email" meta={{ emailId: 1 }} />
    </AgentHandoffProvider>,
  );

  const primaryBtn = container.querySelector<HTMLButtonElement>("button.agent-prompt-action__btn")!;
  await act(async () => {
    primaryBtn.click();
  });
  const quickBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="agent-quick-connect-popover"] button'))
    .find((b) => b.textContent?.includes("一键接入并开始分析"))!;
  await act(async () => {
    quickBtn.click();
    await Promise.resolve();
  });

  // Switch resetKey before connect settles
  await renderAction(
    <AgentHandoffProvider
      key="quick-provider"
      initialAgents={{
        defaultProviderId: null,
        isDesktopShell: false,
        providers: [makeProvider({ providerId: "workbuddy", displayName: "WorkBuddy", enabled: false, isDefault: false, health: { runtime: "acp_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null } })],
      }}
    >
      <AgentPromptAction prompt="QUICK B" resetKey={2} sourceKind="email" meta={{ emailId: 2 }} />
    </AgentHandoffProvider>,
  );

  await act(async () => {
    resolveConnect(new Response(JSON.stringify({ message: "旧请求失败" }), { status: 500 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="agent-quick-connect-popover"]')).toBeNull();
  expect(container.textContent).not.toContain("旧请求失败");
});
