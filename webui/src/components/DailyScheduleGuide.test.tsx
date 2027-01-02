/// <reference types="vitest/jsdom" />

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DailyScheduleGuide } from "./DailyScheduleGuide";
import { AgentHandoffProvider, type AgentsListResponse } from "../agent-handoff";

const initialStatus: {
  status: string;
  has_plan_hint: boolean;
  expired: boolean;
  provider: string | null;
  verified_at: string | null;
  mailbox_hint: string;
} = {
  status: "disabled",
  has_plan_hint: false,
  expired: false,
  provider: null,
  verified_at: null,
  mailbox_hint: "l***@example.test",
};

const readyStatus = {
  ...initialStatus,
  status: "external_ready",
  has_plan_hint: true,
  provider: "openclaw",
  verified_at: "2026-12-02T08:30:00+08:00",
};

const recurringTask = "使用 小原 Mail Skill 完成今天的邮件日报，并按本机已授权的设置交付。";

let container: HTMLDivElement;
let root: Root;
let fetchStatus: ReturnType<typeof vi.fn>;
let writeText: ReturnType<typeof vi.fn>;

const reply = (data = initialStatus, ok = true) => ({ ok, json: async () => data });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchStatus = vi.fn(async () => reply());
  writeText = vi.fn(async () => {});
  vi.stubGlobal("fetch", fetchStatus);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

async function render(props: ComponentProps<typeof DailyScheduleGuide> = {}) {
  await act(async () => root.render(<DailyScheduleGuide {...props} />));
}

function button(label: string) {
  const match = Array.from(container.querySelectorAll("button")).find((element) => element.textContent === label);
  expect(match, label).toBeDefined();
  return match!;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function field<T extends HTMLInputElement | HTMLSelectElement>(label: string) {
  const match = Array.from(container.querySelectorAll("label")).find((element) =>
    element.firstElementChild?.textContent === label,
  );
  expect(match, label).toBeDefined();
  return match!.control as T;
}

async function change(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
  await act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("DailyScheduleGuide", () => {
  it("offers the invitation and can skip without changing any settings", async () => {
    const onSkip = vi.fn();
    await render({ onSkip });
    expect(container.textContent).toContain("上班前，先看哪些邮件需要你处理");
    expect(container.textContent).toContain("在常用 Agent 的聊天框里发条消息，请它帮你创建定时任务");
    expect(button("设置定时日报")).toBeDefined();
    await click("稍后设置");
    expect(onSkip).toHaveBeenCalledOnce();
    expect(fetchStatus).toHaveBeenCalledOnce();
    expect(fetchStatus.mock.calls[0][0]).toBe("/api/daily-schedule/status");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies one setup request with the live origin, mailbox hint, and current schedule", async () => {
    await render();
    await click("设置定时日报");
    expect(document.activeElement).toBe(field("重复"));
    const example = "请帮我设置 小原 Mail 晨间日报，每周一至周五 08:00（Asia/Shanghai）运行。";
    const source = `来源工作台 ${window.location.origin} · 邮箱 ${initialStatus.mailbox_hint}`;
    expect(container.textContent).toContain("你可以用自己的话");
    expect(container.querySelector(".daily-schedule__steps")?.textContent).toContain(`${example} ${source}`);
    expect(container.textContent).toContain("Agent 会为你创建或复用定时任务");
    await click("复制设置消息");
    const copied = writeText.mock.lastCall?.[0];
    expect(copied.startsWith(example)).toBe(true);
    expect(copied).toContain("有符合安排的任务就沿用");
    expect(copied).toContain("先问我再改");
    expect(copied).toContain(recurringTask);
    expect(copied).toContain("核对并登记任务");
    expect(copied.endsWith(source)).toBe(true);
    expect(copied).not.toMatch(/codex/i);
    expect(container.textContent).toContain("打开 Agent 的聊天框，粘贴并发送这条消息");
    await change(field<HTMLSelectElement>("重复"), "daily");
    await change(field<HTMLInputElement>("时间"), "09:15");
    await change(field<HTMLSelectElement>("时区"), "Asia/Tokyo");
    expect(container.textContent).toContain("请帮我设置 小原 Mail 晨间日报，每天 09:15（Asia/Tokyo）运行。");
    expect(container.textContent).not.toContain("已复制。");
    await click("查看指令全文");
    expect(container.querySelector("textarea")?.value).toContain("每天 09:15（Asia/Tokyo）");
    await click("在 Agent 的任务页面手动设置");
    expect(container.textContent).toContain("任务名 晨间日报");
    await click("复制每次任务正文");
    expect(writeText.mock.lastCall?.[0]).toBe(recurringTask);
    expect(fetchStatus).toHaveBeenCalledOnce();
    await click("复制核对指令");
    expect(writeText.mock.lastCall?.[0]).toContain("找不到原计划就告诉我");
    expect(button("复制设置消息")).toBeDefined();
    await click("检查设置结果");
    expect(container.textContent).toContain("还没看到 Agent 的确认");
    expect(container.textContent).not.toContain("发出设置消息");
  });

  it("reports pending and verified registration after a handwritten request without using the clipboard", async () => {
    fetchStatus.mockResolvedValue(reply({ ...initialStatus, status: "needs_action" }));
    await render();
    await click("继续设置晨间日报");
    expect(container.textContent).not.toContain("还没看到 Agent 的确认");
    await click("检查设置结果");
    expect(container.textContent).toContain("还没看到 Agent 的确认");
    expect(container.textContent).toContain("核对并登记定时任务");
    fetchStatus.mockResolvedValue(reply(readyStatus));
    await click("再次检查");
    expect(container.textContent).toContain("日报计划已核对");
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each([
    ["http://127.0.0.1:12345", "a***@example.test"],
    ["http://127.0.0.1:12346", "b***@example.test"],
  ])("uses the open workbench %s and its mailbox in the chat example", async (origin, mailboxHint) => {
    const previousUrl = window.location.href;
    jsdom.reconfigure({ url: origin });
    try {
      fetchStatus.mockResolvedValue(reply({ ...initialStatus, mailbox_hint: mailboxHint }));
      await render({ initialExpanded: true });
      const example = container.querySelector(".daily-schedule__steps li");
      expect(example?.textContent).toContain(`来源工作台 ${origin} · 邮箱 ${mailboxHint}`);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      jsdom.reconfigure({ url: previousUrl });
    }
  });

  it("opens a selectable fallback on clipboard failure and checks only local registration", async () => {
    writeText.mockRejectedValue(new Error("Clipboard unavailable"));
    await render({ initialExpanded: true });
    await click("复制设置消息");
    const input = container.querySelector("textarea")!;
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(input.value.length);
    await click("全选");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    await click("已手动复制");
    await click("检查设置结果");
    expect(container.textContent).toContain("还没看到 Agent 的确认");
    expect(container.textContent).not.toContain("日报计划已核对");
    expect(button("再次检查")).toBeDefined();
    expect(button("重新复制")).toBeDefined();
  });

  it("recovers from failed reads with the selected time and refreshes when the browser regains focus", async () => {
    const onViewReport = vi.fn();
    await render({ initialExpanded: true, todayReportAvailable: true, onViewReport });
    await change(field<HTMLInputElement>("时间"), "09:15");
    await click("复制设置消息");
    fetchStatus.mockResolvedValueOnce(reply(initialStatus, false));
    await click("检查设置结果");
    expect(container.textContent).toContain("暂时无法读取设置结果");
    expect(field<HTMLInputElement>("时间").value).toBe("09:15");
    await click("重试");
    expect(container.textContent).toContain("还没看到 Agent 的确认");
    fetchStatus.mockResolvedValue(reply(readyStatus));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchStatus).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain("日报计划已核对");
    expect(container.textContent).toContain("上次核对 · openclaw");
    expect(container.textContent).toContain("Asia/Shanghai");
    await click("查看今日晨报");
    expect(onViewReport).toHaveBeenCalledOnce();
    await click("检查设置结果");
    expect(fetchStatus).toHaveBeenCalledTimes(5);
  });

  it("recovers existing overdue plans and supports all management requests", async () => {
    fetchStatus.mockResolvedValue(reply({ ...readyStatus, status: "needs_action", expired: true }));
    await render();
    expect(container.textContent).toContain("请让 Agent 再核对一次原计划");
    expect(container.textContent).toContain("上次核对已过期，计划可能仍在运行");
    await click("复制核对指令");
    expect(writeText.mock.lastCall?.[0]).toContain("找不到原计划就告诉我");
    expect(writeText.mock.lastCall?.[0]).toContain("来源工作台");
    fetchStatus.mockResolvedValue(reply(readyStatus));
    await click("检查设置结果");
    expect(container.textContent).not.toContain("今天的日报尚未生成");
    await render({ todayReportAvailable: false });
    expect(container.textContent).toContain("今天的日报尚未生成");
    await click("在 Agent 中管理");
    await click("更改时间");
    await change(field<HTMLInputElement>("时间"), "09:15");
    await click("复制改期指令");
    expect(writeText.mock.lastCall?.[0]).toContain("在原计划上改期");
    expect(writeText.mock.lastCall?.[0]).toContain("09:15（Asia/Shanghai）");
    await click("暂停日报");
    await click("复制暂停指令");
    expect(writeText.mock.lastCall?.[0]).toContain("停用原计划并回读");
    expect(writeText.mock.lastCall?.[0]).toContain("清空本地登记");
    await click("核对原计划");
    await click("复制核对指令");
    expect(writeText.mock.lastCall?.[0]).toContain("找不到原计划就告诉我");
    await click("检查最近一次运行");
    expect(container.textContent).toContain("任务记录");
  });

  it("supersedes a pending read on return and reflects a paused plan after local registration changes", async () => {
    fetchStatus.mockResolvedValue(reply(readyStatus));
    await render();
    await click("在 Agent 中管理");
    await click("暂停日报");
    await click("复制暂停指令");
    let finishRead: (response: ReturnType<typeof reply>) => void = () => {};
    fetchStatus.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await click("检查设置结果");
    await click("检查设置结果");
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    fetchStatus.mockResolvedValue(reply(initialStatus));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    expect(fetchStatus.mock.calls[1][1].signal.aborted).toBe(true);
    expect(container.textContent).toContain("本机尚无有效登记");
    expect(container.textContent).not.toContain("还没看到 Agent 的确认");
    await act(async () => finishRead(reply(readyStatus)));
    expect(container.textContent).not.toContain("日报计划已核对");
  });

  it("continues an enabled handoff and restores defaults on reopening", async () => {
    fetchStatus.mockResolvedValue(reply({ ...initialStatus, status: "needs_action" }));
    await render();
    await click("继续设置晨间日报");
    const time = field<HTMLInputElement>("时间");
    await change(time, "09:15");
    const bubbled = vi.fn();
    window.addEventListener("keydown", bubbled);
    try {
      const event = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
      expect(time.dispatchEvent(event)).toBe(true);
      expect(bubbled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbled);
    }
    await act(() => root.render(null));
    await render();
    await click("继续设置晨间日报");
    expect(field<HTMLInputElement>("时间").value).toBe("08:00");
  });

  it("R5-M12: uses a single AgentPromptAction without duplicate copy button inside AgentHandoffProvider and fires onRunStarted", async () => {
    const initialAgents: AgentsListResponse = {
      defaultProviderId: "codex",
      isDesktopShell: false,
      providers: [
        {
          providerId: "codex",
          displayName: "Codex",
          priority: 0,
          enabled: true,
          isDefault: true,
          installPageUrl: "https://example.test/codex",
          customBinaryPath: null,
          activeTransport: "acp",
          preferredTransport: "acp",
          acpUpgradeCommand: "",
          minVersionHint: "",
          health: {
            runtime: "acp_ready",
            auth: "verified",
            cli: "ready",
            skill: "current",
            cliFixCommand: null,
            loginHint: null,
          },
        },
      ],
    };
    fetchStatus.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/daily-schedule/status") return reply();
      if (url === "/api/agent-runs" && init?.method === "POST") {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            run: {
              runId: "run_daily_1",
              providerId: "codex",
              sourceKind: "daily_schedule",
              emailId: null,
              threadId: null,
              title: "晨间日报定时设置",
              status: "running",
              latestTurnIndex: 0,
              createdAt: "2027-01-01T00:00:00Z",
              updatedAt: "2027-01-01T00:00:00Z",
            },
            turn: {
              turnIndex: 0,
              userPrompt: "test",
              assistantMarkdown: "",
              status: "running",
              createdAt: "2027-01-01T00:00:00Z",
              completedAt: null,
            },
          }),
        };
      }
      if (String(url).startsWith("/api/agent-runs")) {
        return { ok: true, status: 200, json: async () => ({ items: [], nextCursor: null }) };
      }
      return reply();
    });

    await act(async () => {
      root.render(
        <AgentHandoffProvider initialAgents={initialAgents}>
          <DailyScheduleGuide initialExpanded />
        </AgentHandoffProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const primaryBtn = container.querySelector('[data-testid="daily-schedule-agent-run-btn"]');
    expect(primaryBtn).not.toBeNull();
    expect(primaryBtn?.tagName).toBe("BUTTON");
    const duplicateCopy = Array.from(container.querySelectorAll("button")).find((el) => el.textContent === "复制设置消息");
    expect(duplicateCopy).toBeUndefined();

    // Disabling time disables the primary button when idle
    await change(field<HTMLInputElement>("时间"), "");
    expect((container.querySelector('[data-testid="daily-schedule-agent-run-btn"]') as HTMLButtonElement).disabled).toBe(true);
    await change(field<HTMLInputElement>("时间"), "08:30");
    expect((container.querySelector('[data-testid="daily-schedule-agent-run-btn"]') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      (container.querySelector('[data-testid="daily-schedule-agent-run-btn"]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("已启动 Codex 协作分析");

    // While running, clearing time must still keep the open-drawer primary button enabled
    await change(field<HTMLInputElement>("时间"), "");
    expect((container.querySelector('[data-testid="daily-schedule-agent-run-btn"]') as HTMLButtonElement).disabled).toBe(false);
  });
});
