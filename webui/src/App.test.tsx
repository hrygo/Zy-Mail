import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { App, preloadLazyViews } from "./App";
import * as headerModule from "./components/Header";
import { installLocalSessionRecovery } from "./local-session";
import { ONBOARDING_STORAGE_KEY } from "./components/OnboardingModal";
import { APP_VERSION, normalizeAppVersion } from "./version";

beforeAll(async () => {
  await preloadLazyViews();
});

vi.mock("./components/MailDraftsPanel", () => ({
  MailDraftsPanel: () => <div data-testid="mail-drafts-panel">邮件草稿面板</div>,
}));

let mockComposeNavigationGuard: (() => Promise<boolean>) | null = null;

vi.mock("./components/ComposeMailView", () => ({
  ComposeMailView: ({
    onExit,
    onNavigationGuardChange,
  }: {
    onExit?: () => void;
    onNavigationGuardChange?: (guard: (() => Promise<boolean>) | null) => void;
  }) => {
    useEffect(() => {
      if (!onNavigationGuardChange) return undefined;
      onNavigationGuardChange(() => (mockComposeNavigationGuard ? mockComposeNavigationGuard() : Promise.resolve(true)));
      return () => onNavigationGuardChange(null);
    }, [onNavigationGuardChange]);
    return (
      <div data-testid="human-compose-view">
        人类写邮件
        {onExit && <button type="button" data-testid="compose-exit" onClick={onExit}>返回</button>}
      </div>
    );
  },
}));

try {
  if (!globalThis.localStorage) throw new Error("missing localStorage");
} catch {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
}

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  localStorage.clear();
  mockComposeNavigationGuard = null;
  try {
    window.history.replaceState(null, "", "/");
  } catch {}
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const threadResult = {
  count: 1,
  total: 1,
  page: 1,
  pageCount: 1,
  limit: 100,
  results: [{
    thread_id: "thread-1",
    anchor_email_id: 1,
    subject: "Test thread",
    latest_date: "2026-08-10T10:00:00+08:00",
    latest_direction: "inbound",
    latest_from_name: "Alice",
    latest_snippet: "Latest",
    highest_level: "P0",
    participants: [{ name: "Alice", email: "alice@example.com" }],
    participant_count: 1,
    message_count: 2,
    inbound_count: 2,
    outbound_count: 0,
    unread_count: 1,
    attachment_count: 0,
    pending_action_count: 0,
  }],
};

const threadDetailResult = {
  thread_id: "thread-1",
  count: 2,
  summary: {
    thread_id: "thread-1",
    subject: "Test thread",
    highest_level: "P0",
    participants: [{ name: "Alice", email: "alice@example.com" }],
    participant_count: 1,
    first_date: "2026-08-09T09:00:00+08:00",
    latest_date: "2026-08-10T10:00:00+08:00",
    attachment_count: 0,
    pending_action_count: 0,
  },
  emails: [
    { id: 2, subject: "Test thread", direction: "inbound", from_name: "Alice", date: "2026-08-09T09:00:00+08:00", text_body: "First", attachment_count: 0, action_count: 0 },
    { id: 1, subject: "Re: Test thread", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", text_body: "Latest", attachment_count: 0, action_count: 0 },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * A V2 knowledge search with nothing in it. The legacy stubs answered
 * `/api/workspace/knowledge` with a paged collection; the surface now lists
 * through `POST /api/knowledge/search`, which answers with an explicit
 * `search_complete` and an explicit cursor -- an absent cursor means "more to
 * come", which is how a stub that omits `items` used to read as a crash.
 */
function emptyKnowledgeSearch() {
  return {
    schema_version: "knowledge.search-result.v2",
    items: [],
    next_cursor: null,
    search_complete: true,
    coverage: { searched_entries: 0, truncated: false },
    warnings: [],
  };
}

function updateButton(scope: ParentNode, label: string) {
  const button = Array.from(scope.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  return button!;
}

function updateDialog() {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open][aria-labelledby="software-update-title"]');
  expect(dialog).not.toBeNull();
  return dialog!;
}

async function updateEntry(scope: ParentNode) {
  const button = scope.querySelector<HTMLButtonElement>("button#software-update-trigger");
  expect(button).not.toBeNull();
  return button!;
}

test("announces an available version once and keeps the version entry after choosing later", async () => {
  let version = "1.19.0";
  let candidateId = "a".repeat(64);
  let status = "available";
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/update/status" || url === "/api/update/check") {
      return { ok: true, json: async () => ({
        status,
        current_version: "1.18.1",
        candidate: { candidate_id: candidateId, version, release_summary: '<img src="https://private.example">更新摘要' },
        last_success_at: "2026-11-19T00:00:00.000Z",
      }) };
    }
    if (url === "/api/status") return { ok: true, json: async () => ({ components: [], data_flows: [] }) };
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));

  const pulse = () => container!.querySelector(".version-update-trigger__pulse");
  const opener = await updateEntry(container);
  expect(opener.getAttribute("aria-label")).toContain("有新版本 v1.19.0");
  expect(pulse()).not.toBeNull();
  const firstPulse = pulse();
  expect(container.querySelector('[aria-label="软件更新提醒"], .software-update')).toBeNull();
  expect(fetchMock).toHaveBeenCalledWith("/api/update/status", expect.objectContaining({ credentials: "same-origin", cache: "no-store" }));
  opener.focus();
  await act(async () => opener.click());
  const details = updateDialog();
  expect(details.textContent).toContain("1.18.1");
  expect(details.textContent).toContain("1.19.0");
  expect(details.textContent).not.toContain("zy-mail update check");
  expect(details.textContent).not.toContain("zy-mail update apply");
  expect(details.textContent).toContain("开始更新");
  expect(details.textContent).toContain("短暂重启");
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/status" || url === "/api/update/apply")).toHaveLength(0);
  expect(details.textContent).toContain('<img src="https://private.example">更新摘要');
  expect(details.querySelector("img")).toBeNull();
  const beforeChecks = fetchMock.mock.calls.filter(([url]) => url === "/api/update/check").length;
  await act(async () => updateButton(details, "检查更新").click());
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/update/check")).toHaveLength(beforeChecks + 1);
  expect(pulse()).toBe(firstPulse);
  await act(async () => details.dispatchEvent(new Event("cancel", { cancelable: true })));
  expect(details.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener);
  status = "check_failed";
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(pulse()).toBeNull();
  status = "available";
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(pulse()).toBeNull();
  await act(async () => opener.click());
  await act(async () => updateButton(updateDialog(), "稍后处理").click());
  expect(await updateEntry(container)).toBe(opener);
  expect(opener.getAttribute("aria-label")).toContain("有新版本 v1.19.0");
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(pulse()).toBeNull();

  await act(async () => root?.unmount());
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));
  expect(pulse()).toBeNull();
  expect((await updateEntry(container)).getAttribute("aria-label")).toContain("有新版本 v1.19.0");
  version = "1.20.0";
  candidateId = "b".repeat(64);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(pulse()).not.toBeNull();
  expect((await updateEntry(container)).getAttribute("aria-label")).toContain("有新版本 v1.20.0");
});

test("keeps update progress across service restart and protects a compose window from reload", async () => {
  const candidateId = "d".repeat(64);
  let disconnect = false;
  let currentStatus: Record<string, unknown> = {
    status: "available",
    current_version: "1.18.1",
    candidate: { candidate_id: candidateId, version: "1.19.0", release_summary: "无缝重启更新" },
    last_success_at: "2026-11-19T00:00:00.000Z",
    error: null,
  };
  const runningStatus = {
    ...currentStatus,
    apply: {
      candidate_id: candidateId,
      target_version: "1.19.0",
      state: "running",
      phase: "installing",
      message: "正在安装新版本并重启本地服务…",
      started_at: "2026-11-19T00:01:00.000Z",
      updated_at: "2026-11-19T00:01:00.000Z",
      error_code: null,
      job_id: null,
      resume_available: false,
    },
  };
  const readyStatus = {
    status: "up_to_date",
    current_version: "1.19.0",
    candidate: null,
    last_success_at: "2026-11-19T00:02:00.000Z",
    error: null,
    apply: {
      candidate_id: candidateId,
      target_version: "1.19.0",
      state: "ready",
      phase: "ready",
      message: "已完成更新，当前已切换至最新版本。",
      started_at: "2026-11-19T00:01:00.000Z",
      updated_at: "2026-11-19T00:02:00.000Z",
      error_code: null,
      job_id: "up_1",
      resume_available: false,
    },
  };

  const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/update/status") {
      if (disconnect) throw new Error("ECONNREFUSED");
      return { ok: true, json: async () => currentStatus };
    }
    if (url === "/api/update/apply" && init?.method === "POST") {
      currentStatus = runningStatus;
      return { ok: true, status: 202, json: async () => runningStatus };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 2 }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="compose" />));

  const opener = await updateEntry(container);
  await act(async () => opener.click());
  const details = updateDialog();
  await act(async () => updateButton(details, "开始更新").click());

  disconnect = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(opener.getAttribute("aria-label")).toContain("更新中 v1.19.0");
  expect(opener.textContent).toContain("重连中");
  expect(opener.querySelector(".version-update-trigger__progress")).toBeNull();
  expect(details.textContent).toContain("正在重连本地工作台");
  expect(container.querySelector(".zymail-health-pill--error")).toBeNull();

  disconnect = false;
  currentStatus = {
    ...readyStatus,
    apply: {
      ...readyStatus.apply,
      state: "needs_user_action",
      message: "需要先完成邮箱登录验证。",
      next_actions: [{ code: "COMPLETE_2FA" }],
      resume_available: true,
    },
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(opener.getAttribute("aria-label")).toContain("待继续 v1.19.0");
  expect(details.textContent).toContain("更新需要你完成一步操作");
  expect(updateButton(details, "完成邮箱登录")).toBeDefined();

  currentStatus = readyStatus;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(details.textContent).toContain("v1.19.0 已就绪");
  expect(details.querySelector("footer")?.textContent).not.toContain("刷新工作台");
  await act(async () => updateButton(details, "稍后刷新").click());
  expect(container.querySelector('[data-testid="human-compose-view"]')).not.toBeNull();
  expect(opener.getAttribute("aria-label")).toContain("待刷新 v1.19.0");
  expect(document.activeElement).toBe(opener);

  currentStatus = {
    ...readyStatus, status: "available", apply: null,
    candidate: { candidate_id: "b".repeat(64), version: "1.19.1", release_summary: "新候选" },
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(opener.getAttribute("aria-label")).toContain("待刷新 v1.19.0");
  await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="compose-exit"]')!.click());
  await act(async () => opener.click());
  expect(updateButton(updateDialog(), "刷新工作台")).toBeDefined();
});

test("aligns header and modal presentation for known non-login update handoffs such as automation setup", async () => {
  const candidateId = "f".repeat(64);
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/update/status") {
      return {
        ok: true,
        json: async () => ({
          status: "available",
          current_version: "1.18.1",
          candidate: { candidate_id: candidateId, version: "1.19.0", release_summary: "自动化交接更新" },
          last_success_at: "2026-11-19T00:00:00.000Z",
          error: null,
          apply: {
            candidate_id: candidateId,
            target_version: "1.19.0",
            state: "needs_user_action",
            phase: "handoff",
            message: "请完成晨间日报自动化配置后继续。",
            started_at: "2026-11-19T00:01:00.000Z",
            updated_at: "2026-11-19T00:01:30.000Z",
            error_code: null,
            job_id: "up_auto",
            resume_available: true,
            next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true }],
          },
        }),
      };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 1 }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));

  const opener = await updateEntry(container);
  expect(opener.dataset.updateState).toBe("resumable");
  expect(opener.getAttribute("aria-label")).toContain("待继续 v1.19.0");
  expect(opener.getAttribute("aria-label")).not.toContain("需协助");

  await act(async () => opener.click());
  const details = updateDialog();
  expect(details.textContent).toContain("更新需要你完成一步操作");
  expect(details.textContent).toContain("今日聚焦 → 晨间日报 → 定时设置");
  expect(details.textContent).toContain("让它设置日报或核对原有任务");
  expect(updateButton(details, "已完成操作，继续更新")).toBeDefined();
});

test("keeps the version entry idle when the page already matches the installed version", async () => {
  const candidateId = "e".repeat(64);
  const currentSemver = normalizeAppVersion(APP_VERSION)!;
  expect(normalizeAppVersion(`v${currentSemver}`)).toBe(currentSemver);
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/update/status") {
      return {
        ok: true,
        json: async () => ({
          status: "up_to_date",
          current_version: currentSemver,
          candidate: null,
          last_success_at: "2026-11-20T00:02:00.000Z",
          error: null,
          apply: {
            candidate_id: candidateId,
            target_version: currentSemver,
            state: "ready",
            phase: "ready",
            message: `已安装 Zy-Mail ${currentSemver}，工作台已通过运行检查。`,
            started_at: "2026-11-20T00:01:00.000Z",
            updated_at: "2026-11-20T00:02:00.000Z",
            error_code: null,
            job_id: "up_same",
            resume_available: false,
          },
        }),
      };
    }
    if (url === "/api/status") return { ok: true, json: async () => ({ components: [], data_flows: [] }) };
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 1 }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));

  const opener = await updateEntry(container);
  expect(opener.getAttribute("aria-label")).toBe(`软件更新，当前版本 ${APP_VERSION}`);
  await act(async () => opener.click());
  expect(updateDialog().textContent).toContain("当前渠道暂无可用更新");
  expect(updateDialog().textContent).not.toContain("刷新工作台");
});

test("follows the first server check and submits only after confirmation in the update dialog", async () => {
  vi.useFakeTimers();
  const candidateId = "c".repeat(64);
  let currentStatus: Record<string, unknown> = {
    status: "check_failed",
    current_version: "1.18.1",
    candidate: null,
    last_success_at: null,
    error: { code: "UPDATE_CHECK_NOT_RUN" },
  };
  const availableStatus = {
    status: "available",
    current_version: "1.18.1",
    candidate: { candidate_id: candidateId, version: "1.19.0", release_summary: "自动检测并一键升级" },
    last_success_at: "2026-11-19T00:00:00.000Z",
    error: null,
  };
  const runningStatus = {
    ...availableStatus,
    apply: {
      candidate_id: candidateId,
      target_version: "1.19.0",
      state: "running",
      phase: "preparing",
      message: "正在下载并校验更新包…",
      started_at: "2026-11-19T00:01:00.000Z",
      updated_at: "2026-11-19T00:01:00.000Z",
      error_code: null,
      job_id: null,
      resume_available: false,
    },
  };
  const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/update/status") {
      return { ok: true, json: async () => currentStatus };
    }
    if (url === "/api/update/apply" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ candidate_id: candidateId });
      currentStatus = runningStatus;
      return { ok: true, status: 202, json: async () => runningStatus };
    }
    if (url === "/api/status") return { ok: true, json: async () => ({ components: [], data_flows: [] }) };
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));

  const opener = await updateEntry(container);
  const focused = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')!;
  focused.focus();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/update/status")).toHaveLength(1);
  currentStatus = availableStatus;
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(opener.getAttribute("aria-label")).toContain("有新版本 v1.19.0");
  expect(document.activeElement).toBe(focused);
  expect(container.querySelector('[aria-label="软件更新提醒"], .software-update')).toBeNull();
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/update/check")).toHaveLength(0);
  await act(async () => opener.click());
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/update/apply")).toHaveLength(0);
  await act(async () => updateButton(updateDialog(), "开始更新").click());

  expect(fetchMock).toHaveBeenCalledWith("/api/update/apply", expect.objectContaining({
    method: "POST",
    headers: expect.objectContaining({ "x-zymail-ui": "1", "content-type": "application/json" }),
  }));
  expect(opener.getAttribute("aria-label")).toContain("更新中 v1.19.0");
});

test("requires a fresh result after the update request rejects a changed candidate", async () => {
  const available = {
    status: "available",
    current_version: "1.18.1",
    candidate: { candidate_id: "a".repeat(64), version: "1.19.0", release_summary: "更新内容" },
    last_success_at: "2026-11-19T00:00:00.000Z",
    error: null,
  };
  let retry = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/update/apply") {
      return { ok: false, status: 409, json: async () => ({ code: "UPDATE_TARGET_CHANGED" }) };
    }
    if (url === "/api/update/status") return { ok: true, json: async () => available };
    if (url === "/api/update/check") return retry.promise;
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));

  const opener = await updateEntry(container!);
  await act(async () => opener.click());
  const dialog = updateDialog();
  await act(async () => updateButton(dialog, "开始更新").click());
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(dialog.textContent).toContain("发布版本已变化");
  expect(dialog.textContent).not.toContain("开始更新");

  const check = updateButton(dialog, "重试检查");
  check.focus();
  await act(async () => check.click());
  expect(dialog.contains(document.activeElement)).toBe(true);
  await act(async () => retry.resolve({ ok: true, json: async () => ({
    ...available, status: "check_failed", candidate: null, previous_candidate: available.candidate,
    error: { code: "UPDATE_STATUS_WRITE_FAILED" },
  }) }));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(dialog.textContent).toContain("无法保存检查结果");
  expect(dialog.textContent).not.toContain("开始更新");

  retry = deferred();
  await act(async () => updateButton(dialog, "重试检查").click());
  await act(async () => retry.resolve({ ok: true, json: async () => ({
    ...available, candidate: { ...available.candidate, candidate_id: "b".repeat(64), version: "1.20.0" },
  }) }));
  expect(dialog.textContent).toContain("1.20.0");
  expect(dialog.textContent).toContain("开始更新");
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/update/apply")).toHaveLength(1);
});

test("follows a concurrent update reported by a manual check through a disconnect", async () => {
  const available = {
    status: "available", current_version: "1.19.9",
    candidate: { candidate_id: "a".repeat(64), version: "1.19.10" }, error: null,
  };
  let disconnected = false;
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
    if (url === "/api/update/status") {
      if (disconnected) throw new TypeError("Disconnected");
      return { ok: true, json: async () => available };
    }
    if (url === "/api/update/check") {
      return { ok: true, json: async () => ({ ...available, apply: {
        candidate_id: available.candidate.candidate_id, target_version: available.candidate.version,
        state: "running", phase: "installing",
      } }) };
    }
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url.startsWith("/api/emails?")) return { ok: true, json: async () => ({ total: 0, pageCount: 1, results: [] }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [] }) };
  }));
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));
  const opener = await updateEntry(container!);
  await act(async () => opener.click());
  const dialog = updateDialog();
  await act(async () => updateButton(dialog, "检查更新").click());
  expect(dialog.textContent).toContain("正在更新软件");
  disconnected = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(dialog.textContent).toContain("正在重连本地工作台");
});

test("defaults to per-mail mode and persists an explicit thread-mode switch", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => threadResult });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [{ id: 1, subject: "Test Mail", level: "P0", date: "2026-08-07 10:00:00" }] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/emails?direction=inbound&page=1&limit=100"))).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/threads?"))).toBe(false);

  const threadMode = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("会话"));
  expect(threadMode).toBeDefined();
  await act(async () => {
    threadMode?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(localStorage.getItem("zymail_list_mode")).toBe("thread");
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/threads?direction=inbound"))).toBe(true);

  await act(async () => root?.unmount());
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("会话"))?.querySelector("input")?.checked).toBe(true);
});

test("keeps human compose as a first-level view separate from Agent mail drafts", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="compose" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector("[data-testid='human-compose-view']")).not.toBeNull();
  const draftsButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "草稿箱");
  expect(draftsButton).toBeDefined();
  await act(async () => {
    draftsButton?.click();
    await Promise.resolve();
  });
  expect(container.querySelector("[data-testid='mail-drafts-panel']")).not.toBeNull();

  const composeButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "写邮件");
  expect(composeButton).toBeDefined();
  await act(async () => {
    composeButton?.click();
    await Promise.resolve();
  });
  expect(container.querySelector("[data-testid='human-compose-view']")).not.toBeNull();
});

test("submits the Header search globally and returns from Compose to the search context", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 30, results: [{ id: 1, subject: "预算邮件", direction: "inbound", date: "2026-09-14T10:00:00+08:00" }], search: { mode: "like", degraded: true } }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const input = container!.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  expect(input).not.toBeNull();
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "预算");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container?.textContent).toContain("搜索结果");
  expect(container?.textContent).toContain("预算邮件");
  expect(fetchMock.mock.calls.some(([url]) => {
    const parsed = new URL(`http://localhost${String(url)}`);
    return parsed.pathname === "/api/emails" && parsed.searchParams.get("direction") === "all" && parsed.searchParams.get("keyword") === "预算";
  })).toBe(true);

  const composeButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "写邮件");
  await act(async () => composeButton?.click());
  expect(container.querySelector("[data-testid='human-compose-view']")).not.toBeNull();
  await act(async () => container?.querySelector<HTMLButtonElement>("[data-testid='compose-exit']")?.click());
  expect(container?.textContent).toContain("搜索结果");
  expect(container?.textContent).toContain("预算邮件");
});

test("returns from composing a reply to the same search detail and query", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({
      ok: true,
      json: async () => ({
        count: 1,
        total: 1,
        page: 1,
        pageCount: 1,
        limit: 30,
        results: [{ id: 1, subject: "预算邮件", direction: "inbound", from_name: "Alice", date: "2026-09-14T10:00:00+08:00" }],
        search: { mode: "fts", degraded: false },
      }),
    });
    if (url === "/api/emails/1") return Promise.resolve({
      ok: true,
      json: async () => ({
        email: { id: 1, subject: "预算邮件", direction: "inbound", from_name: "Alice", date: "2026-09-14T10:00:00+08:00", text_body: "正文" },
        actions: [],
        attachments: [],
        threadMails: [],
      }),
    });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "预算");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".mail-row__select")?.click();
    await flush();
  });
  const reply = Array.from(container!.querySelectorAll("button")).find((button) => button.textContent?.includes("回复"));
  expect(reply).toBeDefined();
  await act(async () => {
    reply?.click();
    await flush();
  });
  expect(container!.querySelector("[data-testid='human-compose-view']")).not.toBeNull();
  await act(async () => {
    container!.querySelector<HTMLButtonElement>("[data-testid='compose-exit']")?.click();
    await flush();
  });
  expect(container!.textContent).toContain("搜索结果");
  expect(container!.textContent).toContain("“预算”");
  expect(container!.textContent).toContain("预算邮件");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/1")).toBe(true);
});

test("persists a read change made directly in the search result list", async () => {
  const searchResult = {
    id: 7,
    subject: "未读预算邮件",
    direction: "inbound",
    date: "2026-09-14T10:00:00+08:00",
    is_read: 0,
    triage_state: "open",
    triage_version: 0,
  };
  const fetchMock = vi.fn().mockImplementation((url: string, options?: { method?: string }) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 30, results: [searchResult], search: { mode: "like", degraded: true } }) });
    if (url === "/api/emails/7/read" && options?.method === "PATCH") return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 7, is_read: 1 }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "预算");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });

  const readToggle = container.querySelector<HTMLButtonElement>(".search-view__list-pane .mail-row__read-toggle");
  expect(readToggle).not.toBeNull();
  await act(async () => {
    readToggle?.click();
    await flush();
    readToggle?.click();
    await flush();
  });
  expect(fetchMock.mock.calls.filter(([url, options]) => url === "/api/emails/7/read" && options?.method === "PATCH")).toHaveLength(1);
});

test("rolls back search result read and triage mutations when persistence fails", async () => {
  const searchResult = {
    id: 8,
    subject: "已处理预算邮件",
    direction: "inbound",
    date: "2026-09-14T10:00:00+08:00",
    is_read: 0,
    triage_state: "handled",
    triage_version: 3,
  };
  const fetchMock = vi.fn().mockImplementation((url: string, options?: { method?: string }) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 30, results: [searchResult], search: { mode: "like", degraded: false } }) });
    if (url === "/api/emails/8/read" && options?.method === "PATCH") {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ message: "read failed" }) });
    }
    if (url === "/api/emails/8/triage" && options?.method === "PATCH") {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ message: "triage failed" }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "预算");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });

  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".mail-row__read-toggle")?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".mail-row__triage-toggle")?.click();
    await flush();
  });

  expect(container.querySelector(".mail-row__read-toggle")?.getAttribute("aria-label")).toBe("标记为已读");
  expect(container.querySelector(".mail-row__triage-toggle")?.textContent).toContain("已处理");
  expect(container.textContent).toContain("triage failed");
});

test("keeps an unsubmitted keyword draft separate from committed filter changes", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  const setInput = async (input: HTMLInputElement, value: string) => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  expect(input).not.toBeNull();
  if (!input) return;
  await setInput(input, "预算");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  await setInput(input, "合同");
  expect(container.textContent).toContain("按 Enter 搜索");

  const filterButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("筛选"));
  await act(async () => {
    filterButton?.click();
    await flush();
  });
  const attachment = container.querySelector<HTMLSelectElement>('select[name="hasAttachment"]');
  expect(attachment).not.toBeNull();
  await act(async () => {
    if (!attachment) return;
    attachment.value = "true";
    attachment.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  await act(async () => {
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "应用筛选")?.click();
    await flush();
  });
  const filterRequest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(filterRequest).toContain("keyword=%E9%A2%84%E7%AE%97");
  expect(filterRequest).toContain("has_attachment=true");
  expect((input as HTMLInputElement).value).toBe("合同");

  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  const keywordRequest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(keywordRequest).toContain("keyword=%E5%90%88%E5%90%8C");
  expect(keywordRequest).toContain("has_attachment=true");
});

test("prevents a stale search response from overwriting a newer committed query", async () => {
  const oldRequest = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const newRequest = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) {
      const keyword = new URL(`http://localhost${url}`).searchParams.get("keyword");
      if (keyword === "旧结果") return oldRequest.promise;
      if (keyword === "新结果") return newRequest.promise;
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  const submit = async (value: string) => {
    const input = container!.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      nativeSetter?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flush();
    });
  };
  const searchResponse = (subject: string) => ({
    ok: true,
    json: async () => ({
      count: 1,
      total: 1,
      page: 1,
      pageCount: 1,
      limit: 30,
      results: [{ id: subject === "新结果" ? 2 : 1, subject, direction: "inbound", date: "2026-09-14T10:00:00+08:00" }],
      search: { mode: "fts", degraded: false },
    }),
  });

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  await submit("旧结果");
  await submit("新结果");

  await act(async () => {
    newRequest.resolve(searchResponse("新结果"));
    await flush();
  });
  expect(container.textContent).toContain("新结果");

  await act(async () => {
    oldRequest.resolve(searchResponse("旧结果"));
    await flush();
  });
  expect(container.textContent).toContain("新结果");
  expect(container.textContent).not.toContain("旧结果");
});

test("records a search in recent queries only after the request succeeds", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ message: "search failed", request_id: "req_failed" }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(input, "失败查询");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  expect(container.textContent).toContain("search failed");
  await act(async () => {
    input?.focus();
    await flush();
  });
  expect(container.querySelector(".global-mail-search__suggestions")).toBeNull();
});

test("runs a pure filter search with latest ordering and no keyword", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  expect(input).not.toBeNull();
  if (!input) return;
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });

  const filterButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("筛选"));
  await act(async () => {
    filterButton?.click();
    await flush();
  });
  const attachment = container.querySelector<HTMLSelectElement>('select[name="hasAttachment"]');
  await act(async () => {
    if (!attachment) return;
    attachment.value = "true";
    attachment.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "应用筛选")?.click();
    await flush();
  });
  const request = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(request).toContain("has_attachment=true");
  expect(request).toContain("sort=latest");
  expect(request).not.toContain("keyword=");
});

test("shows mailbox scope before submission and explicitly inherits current filters", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });
  const p1 = container.querySelector<HTMLSelectElement>(".mailbox-level-filter select");
  expect(p1).not.toBeNull();
  await act(async () => {
    if (!p1) return;
    p1.value = "P1";
    p1.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const inherit = container.querySelector<HTMLButtonElement>(".mailbox-search-inherit");
  expect(inherit).not.toBeNull();
  await act(async () => {
    inherit?.click();
    await flush();
  });
  const scope = container.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]');
  expect(scope?.value).toBe("inbound");
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  expect(input).not.toBeNull();
  if (!input) return;
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  nativeSetter?.call(input, "预算");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  const request = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(request).toContain("direction=inbound");
  expect(request).toContain("level=P1");
});

test("carries the spam state from the spam mailbox into a primary-entry search", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-secondary-toggle"]')?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-item"]')?.click();
    await flush();
  });
  expect(container!.querySelector(".mailbox-panel")?.getAttribute("aria-label")).toBe("垃圾邮件列表");

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    await flush();
  });
  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  nativeSetter?.call(input, "预算");
  input?.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  const request = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1) || "";
  expect(request).toContain("direction=inbound");
  expect(request).toContain("triage_state=spam");
});

test("resets draft, committed query, filters and scope from the results more menu", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          count: 1,
          total: 1,
          page: 1,
          pageCount: 1,
          limit: 30,
          results: [{
            id: 11,
            subject: "预算审批",
            from_name: "Alice",
            from_addr: "alice@example.com",
            date: "2026-09-14T10:00:00+08:00",
            direction: "inbound",
            is_read: 0,
            has_attachment: 0,
            level: "P1",
            snippet: "预算正文片段",
            match_fields: ["subject"],
          }],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  const input = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]');
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  nativeSetter?.call(input, "预算");
  input?.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  expect(container.querySelector(".search-view__result-count")).not.toBeNull();

  const searchCallsBefore = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/emails?")).length;
  const moreButton = container.querySelector<HTMLButtonElement>(".search-view__more-anchor button");
  await act(async () => { moreButton?.click(); await flush(); });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[role="menuitem"]')?.click();
    await flush();
  });

  expect(container.querySelector(".search-view__result-count")).toBeNull();
  expect(container.textContent).toContain("输入关键词，或添加筛选条件");
  expect(container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')?.value).toBe("");
  expect(container.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]')?.value).toBe("all");
  expect(container.querySelector(".search-view__filter-chips")).toBeNull();
  // Resetting to a non-effective context must not fire another query.
  expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/emails?")).length).toBe(searchCallsBefore);
});

test("falls back to per-mail mode when list-mode storage is invalid", async () => {
  localStorage.setItem("zymail_list_mode", "invalid");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => threadResult });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/emails?direction=inbound&page=1&limit=100"))).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/threads?"))).toBe(false);
});

test("selecting a thread loads the thread detail", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => threadResult });
    if (url === "/api/emails/1/thread") return Promise.resolve({ ok: true, json: async () => threadDetailResult });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const threadButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Test thread"));
  expect(threadButton).toBeDefined();
  await act(async () => {
    threadButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/emails/1/thread")).toBe(true);
  expect(container.textContent).toContain("返回会话列表");
  expect(container.textContent).toContain("Latest");
});

test("keeps single-mail detail mounted after a local read commit", async () => {
  const mailResult = {
    count: 1,
    total: 1,
    page: 1,
    pageCount: 1,
    limit: 100,
    results: [{ id: 1, subject: "Unread mail", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", is_read: 0 }],
  };
  let detailRequests = 0;
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 0 }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url.startsWith("/api/emails?") && !url.includes("/api/emails/")) return Promise.resolve({ ok: true, json: async () => mailResult });
    if (url === "/api/emails/1") {
      detailRequests += 1;
      return Promise.resolve({ ok: true, json: async () => ({
        email: { id: 1, subject: "Unread mail", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", text_body: "Body", is_read: 0 },
        actions: [], attachments: [], threadMails: [],
      }) });
    }
    if (url === "/api/emails/1/read") return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 1, is_read: 1 }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const mailRow = Array.from(container.querySelectorAll<HTMLDivElement>(".mail-row")).find((row) => row.textContent?.includes("Unread mail"));
  expect(mailRow).toBeDefined();
  await act(async () => {
    mailRow?.querySelector<HTMLButtonElement>(".mail-row__select")?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(detailRequests).toBe(1);
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/emails/1/read")).toBe(true);
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".mail-detail__overflow-trigger")?.click();
  });
  expect(container.querySelector(".mail-detail__overflow-menu")?.textContent).toContain("标为未读");
});

test("supports compact thread and direct-mail back navigation", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const mailResult = {
    count: 1,
    total: 1,
    page: 1,
    pageCount: 1,
    limit: 100,
    results: [{ id: 1, subject: "Test Mail", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", level: "P0" }],
  };
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => threadResult });
    if (url.startsWith("/api/emails?") && !url.includes("/api/emails/")) return Promise.resolve({ ok: true, json: async () => mailResult });
    if (url === "/api/emails/1/thread") return Promise.resolve({ ok: true, json: async () => threadDetailResult });
    if (url === "/api/emails/1") return Promise.resolve({ ok: true, json: async () => ({
      email: { id: 1, subject: "Test Mail", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", level: "P0", text_body: "body" },
      actions: [],
      attachments: [],
      threadMails: [],
    }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query === "(max-width: 1100px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const threadButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Test thread"));
  await act(async () => {
    threadButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector(".mailbox-pane")?.classList.contains("workspace-pane--hidden-narrow")).toBe(true);
  expect(container.querySelector(".detail-pane")?.classList.contains("workspace-pane--hidden-narrow")).toBe(false);
  const backToThreads = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "返回会话列表");
  expect(backToThreads).toBeDefined();
  await act(async () => {
    backToThreads?.click();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("会话卷宗");

  const mailMode = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => {
    mailMode?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const mailRow = Array.from(container.querySelectorAll<HTMLDivElement>(".mail-row")).find((row) => row.textContent?.includes("Test Mail"));
  await act(async () => {
    mailRow?.querySelector<HTMLButtonElement>(".mail-row__select")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const backToMails = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "返回邮件列表");
  expect(backToMails).toBeDefined();
  await act(async () => {
    backToMails?.click();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("邮件正文");
});

test("clicking the active folder does not abandon an in-flight mailbox request", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const pending = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url.startsWith("/api/threads?")) return pending.promise;
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
  });

  const inboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("收件箱"));
  expect(inboundButton).toBeDefined();
  await act(async () => {
    inboundButton?.click();
    await Promise.resolve();
  });
  pending.resolve({ ok: true, json: async () => threadResult });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Test thread");
  expect(container.textContent).not.toContain("正在更新列表…");
});

test("list changes clear selection and reset the page", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 5, byDirection: [{ direction: "inbound", cnt: 5 }, { direction: "outbound", cnt: 0 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => ({ ...threadResult, page: Number(new URL(`http://localhost${url}`).searchParams.get("page")), pageCount: 3 }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [{ id: 1, subject: "Test Mail", level: "P0", date: "2026-08-07 10:00:00" }] }) });
    if (url === "/api/emails/1") return Promise.resolve({ ok: true, json: async () => ({ email: { id: 1, subject: "Test Mail", direction: "inbound", date: "2026-08-07 10:00:00", text_body: "body" }, actions: [], attachments: [], threadMails: [] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const nextButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("下页"));
  await act(async () => {
    nextButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/threads?direction=inbound&page=2"))).toBe(true);
  const mode = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => {
    mode?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const latestMailRequest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?"));
  expect(latestMailRequest.at(-1)).toContain("direction=inbound&page=1");
  const outboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"));
  await act(async () => {
    outboundButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?"))).toContainEqual(expect.stringContaining("direction=outbound&page=1"));
  const level = container.querySelector("select.mailbox-level-filter select") || container.querySelector(".mailbox-level-filter select");
  if (level) {
    await act(async () => {
      (level as HTMLSelectElement).value = "P1";
      level.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url)).at(-1)).toContain("page=1");
  }
});

test("mode, folder, filters, and limit changes clear a selection and reset to page one", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const mailResult = {
    count: 1,
    total: 2,
    page: 1,
    pageCount: 2,
    limit: 100,
    results: [{ id: 1, subject: "Test Mail", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", level: "P0" }],
  };
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }, { direction: "outbound", cnt: 0 }] }) });
    if (url.startsWith("/api/threads?")) {
      const page = Number(new URL(`http://localhost${url}`).searchParams.get("page"));
      return Promise.resolve({ ok: true, json: async () => ({ ...threadResult, page, pageCount: 2 }) });
    }
    if (url.startsWith("/api/emails?")) {
      const page = Number(new URL(`http://localhost${url}`).searchParams.get("page"));
      return Promise.resolve({ ok: true, json: async () => ({ ...mailResult, page }) });
    }
    if (url === "/api/emails/1/thread") return Promise.resolve({ ok: true, json: async () => threadDetailResult });
    if (url === "/api/emails/1") return Promise.resolve({ ok: true, json: async () => ({ email: { ...mailResult.results[0], text_body: "body" }, actions: [], attachments: [], threadMails: [] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const pageTwo = async () => {
    const next = Array.from(container!.querySelectorAll("button")).find((button) => button.textContent?.includes("下页"));
    await act(async () => {
      next?.click();
      await flush();
    });
  };
  const selectThreadRow = async () => {
    const row = Array.from(container!.querySelectorAll<HTMLButtonElement>("ul[role='list'] button")).find((button) => button.textContent?.includes("Test thread"));
    await act(async () => {
      row?.click();
      await flush();
    });
  };
  const selectMailRow = async () => {
    const row = Array.from(container!.querySelectorAll<HTMLDivElement>("ul[role='list'] .mail-row")).find((item) => item.textContent?.includes("Test Mail"));
    await act(async () => {
      row?.querySelector<HTMLButtonElement>(".mail-row__select")?.click();
      await flush();
    });
  };
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "true");
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  await pageTwo();
  await selectThreadRow();
  expect(container.textContent).toContain("返回会话列表");
  const mailMode = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => {
    mailMode?.click();
    await flush();
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1)).toContain("direction=inbound&page=1");
  expect(container.textContent).not.toContain("返回会话列表");

  await pageTwo();
  await selectMailRow();
  expect(container.textContent).toContain("邮件正文");
  const outboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"));
  await act(async () => {
    outboundButton?.click();
    await flush();
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1)).toContain("direction=outbound&page=1");
  expect(container.textContent).not.toContain("邮件正文");

  await pageTwo();
  await selectMailRow();
  const level = container.querySelector(".mailbox-level-filter select") as HTMLSelectElement;
  await act(async () => {
    level.value = "P1";
    level.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1)).toContain("direction=outbound&page=1&limit=100&level=P1");
  expect(container.textContent).not.toContain("邮件正文");

  await pageTwo();
  await selectMailRow();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    await flush();
  });
  expect(document.activeElement).toBe(container.querySelector('input[aria-label="全局邮件搜索"]'));
  const searchRequest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(searchRequest).toContain("direction=outbound&page=2&limit=100&level=P1");
  // Focusing global search is not navigation; the source remains available until submit.
  expect(container.textContent).toContain("邮件正文");

  await pageTwo();
  await selectMailRow();
  const limitSelect = container.querySelector(".mailbox-panel__footer select") as HTMLSelectElement;
  await act(async () => {
    limitSelect.value = "200";
    limitSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const limitRequest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1);
  expect(limitRequest).toContain("direction=outbound&page=1&limit=200&level=P1");
  expect(container.textContent).not.toContain("邮件正文");
});

test("list refresh failure preserves rows and retry uses the current URL", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  vi.useFakeTimers();
  let fail = false;
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url.startsWith("/api/threads?")) {
      if (fail) return Promise.reject(new Error("network down"));
      return Promise.resolve({ ok: true, json: async () => threadResult });
    }
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs" && options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ job: { id: 31, type: "fetchSent", status: "running" } }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ current: { id: 31, type: "fetchSent", status: "succeeded" }, history: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  const mountedContainer = document.createElement("div");
  container = mountedContainer;
  document.body.append(mountedContainer);
  root = createRoot(mountedContainer);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Test thread");
  fail = true;
  await act(async () => {
    mountedContainer.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
  });
  await act(async () => {
    const sendButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item")).find((button) => button.textContent?.includes("同步发件"));
    sendButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Test thread");
  expect(container.textContent).toContain("重新加载");
  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("重新加载"));
  fail = false;
  await act(async () => {
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const threadRequests = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/threads?"));
  expect(threadRequests.at(-1)).toBe("/api/threads?direction=inbound&page=1&limit=100");
  expect(container.textContent).toContain("Test thread");
});

test("uses the Chinese list fallback for a non-JSON error response", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/threads?")) {
      return Promise.resolve({
        ok: false,
        status: 503,
        json: async () => { throw new SyntaxError("Unexpected token < in JSON"); },
      });
    }
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("无法加载邮件列表");
  expect(container.textContent).not.toContain("Unexpected token");
});

test("corrects an out-of-range page from the list response", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 3, byDirection: [{ direction: "inbound", cnt: 3 }] }) });
    if (url.startsWith("/api/threads?")) {
      const page = Number(new URL(`http://localhost${url}`).searchParams.get("page"));
      if (page === 3) {
        return Promise.resolve({ ok: true, json: async () => ({ ...threadResult, page, pageCount: 2, results: [{ ...threadResult.results[0], subject: "Out-of-range row" }] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ...threadResult, page, pageCount: 3 }) });
    }
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const nextButton = () => Array.from(container!.querySelectorAll("button")).find((button) => button.textContent?.includes("下页"));
  await act(async () => {
    nextButton()?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    nextButton()?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const requests = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/threads?"));
  expect(requests.some((url) => url.includes("page=3"))).toBe(true);
  expect(requests.at(-1)).toContain("page=2");
  expect(container.textContent).not.toContain("Out-of-range row");
});

test("a stale thread response cannot overwrite a newer mail response", async () => {
  localStorage.setItem("zymail_list_mode", "thread");
  const inboundThreadRequest = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const outboundThreadRequest = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  const mailRequest = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
  let threadCalls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/threads?")) return threadCalls++ === 0 ? inboundThreadRequest.promise : outboundThreadRequest.promise;
    if (url.startsWith("/api/emails?")) return mailRequest.promise;
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
  });
  const outboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"));
  await act(async () => {
    outboundButton?.click();
    await Promise.resolve();
  });
  const mailMode = () => Array.from(container!.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => {
    mailMode()?.click();
    await Promise.resolve();
  });
  mailRequest.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [{ id: 9, subject: "Newest outbound mail", direction: "outbound", date: "2026-08-10T10:00:00+08:00" }] }) });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  outboundThreadRequest.resolve({ ok: true, json: async () => ({ ...threadResult, subject: "Stale outbound thread" }) });
  inboundThreadRequest.resolve({ ok: true, json: async () => ({ ...threadResult, subject: "Stale inbound thread" }) });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const mailRequests = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?"));
  expect(mailRequests.at(-1)).toContain("direction=outbound&page=1");
  expect(container.textContent).toContain("Newest outbound mail");
  expect(container.textContent).not.toContain("Stale outbound thread");
  expect(container.textContent).not.toContain("Stale inbound thread");
});

test("shows the local service and the local files workspace", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string) => {
      if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
      if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
      if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => threadResult });
      if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [{ id: "notes", label: "邮件笔记", available: true }] }) });
      if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
      return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
    })
  );

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
  });

  expect(container.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("已同步");
  expect(container.querySelector('[data-testid="sidebar-settings-trigger"]')).not.toBeNull();
  expect(container.textContent).toContain("知识");
  expect(container.textContent).toContain("收件箱");
});

test("resets the mail page when the page size changes", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 250, byDirection: [{ direction: "inbound", cnt: 250 }] }) });
    if (url.startsWith("/api/emails")) return Promise.resolve({ ok: true, json: async () => ({ count: 100, total: 250, page: 2, pageCount: 3, limit: 100, results: [{ id: 1, subject: "Test Mail", level: "P0", date: "2026-08-07 10:00:00" }] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const nextButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("下页"));
  expect(nextButton).toBeDefined();
  await act(async () => {
    nextButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const pageSize = container.querySelector(".mailbox-panel__footer select") as HTMLSelectElement;
  await act(async () => {
    pageSize.value = "200";
    pageSize.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const emailRequests = fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/emails?"));
  expect(emailRequests.at(-1)).toContain("page=1&limit=200");
});

test("refreshes the workspace once when a launched sync reaches a terminal status", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  vi.useFakeTimers();
  let jobPolls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/emails")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [{ id: 1, subject: "Test Mail", level: "P0", date: "2026-08-07 10:00:00" }] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs" && options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ job: { id: 7, type: "fetchSent", status: "running", startedAt: "2026-08-09T09:00:00.000Z", log: "" } }) });
    if (url === "/api/jobs") {
      jobPolls += 1;
      const terminal = jobPolls >= 2;
      return Promise.resolve({ ok: true, json: async () => ({ current: terminal ? { id: 7, type: "fetchSent", status: "succeeded", startedAt: "2026-08-09T09:00:00.000Z", finishedAt: "2026-08-09T09:00:01.000Z", exitCode: 0, log: "done" } : { id: 7, type: "fetchSent", status: "running", startedAt: "2026-08-09T09:00:00.000Z", log: "" }, history: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const dashboardBeforeSync = fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length;
  const mailsBeforeSync = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/emails?")).length;

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
  });
  const sendButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item")).find((button) => button.textContent?.includes("同步发件"));
  expect(sendButton).toBeDefined();
  await act(async () => {
    sendButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length).toBe(dashboardBeforeSync);
  expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/emails?")).length).toBe(mailsBeforeSync);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length).toBe(dashboardBeforeSync + 1);
  expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/emails?")).length).toBe(mailsBeforeSync + 1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length).toBe(dashboardBeforeSync + 1);
});

function mockAppEventSource() {
  const sources: MockEventSource[] = [];
  class MockEventSource {
    listeners = new Map<string, (event: MessageEvent) => void>();
    close = vi.fn();
    onerror: (() => void) | null = null;
    constructor() {
      sources.push(this);
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      this.listeners.set(type, listener);
    }
    emit(type: string, data: unknown) {
      this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
    }
  }
  vi.stubGlobal("EventSource", MockEventSource);
  return sources;
}

async function startRealtimeSync() {
  vi.useFakeTimers();
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  const sources = mockAppEventSource();
  const state = { version: 1, subject: "原邮件" };
  const jobPolls: Array<{ signal?: AbortSignal | null; respond: (status: string) => void }> = [];
  const job = { id: 71, type: "fetchSent", status: "running", startedAt: "2026-08-09T09:00:00.000Z", log: "" };
  const json = <T,>(value: T) => ({ ok: true, json: async () => value });
  const fetchMock = vi.fn((url: string, options?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve(json({ status: "ok", service: "zy-mail-webui", dataVersion: state.version }));
    if (url === "/api/dashboard") return Promise.resolve(json({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }));
    if (url.startsWith("/api/emails?")) return Promise.resolve(json({
      count: 1, total: 1, page: 1, pageCount: 1, limit: 100,
      results: [{ id: 1, subject: state.subject, level: "P0", date: "2026-08-07 10:00:00" }],
    }));
    if (url === "/api/jobs" && options?.method === "POST") return Promise.resolve(json({ job }));
    if (url === "/api/jobs") {
      const reply = deferred<ReturnType<typeof json>>();
      jobPolls.push({
        signal: options?.signal,
        respond: (status) => reply.resolve(json({ current: { ...job, status }, history: [] })),
      });
      return reply.promise;
    }
    return Promise.resolve(json({ roots: [] }));
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<App initialView="mail" />));
  const source = sources[0]!;
  await act(async () => source.emit("ready", { dataVersion: state.version }));
  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
  });
  const syncButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item")).find((button) => button.textContent?.includes("同步发件"));
  expect(syncButton).toBeDefined();
  await act(async () => syncButton?.click());
  expect(jobPolls).toHaveLength(1);
  const mailboxRequests = () => fetchMock.mock.calls.filter(([url]) => url.startsWith("/api/emails?")).length;
  return { source, state, jobPolls, mailboxRequests };
}

test("keeps header renders stable when background statistics do not change the displayed health or dashboard", async () => {
  vi.useFakeTimers();
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  const sources = mockAppEventSource();
  const header = vi.spyOn(headerModule, "Header");
  const health = {
    status: "ok", service: "zy-mail-webui", dataVersion: 1, sessionState: "healthy",
    sync: {
      session: { last_attempt_at: "2026-08-09T09:00:00.000Z" },
      inbound: {
        last_attempt_at: "2026-08-09T09:00:00.000Z",
        last_success_at: "2026-08-09T09:00:00.000Z",
        consecutive_failures: 0,
      },
    },
  };
  const dashboard = {
    total: 3,
    priorityMail: 1,
    draftsCount: 2,
    spamCount: 10,
    spamUnread: 3,
    byDirection: [{ direction: "inbound", cnt: 1 }, { direction: "outbound", cnt: 2 }],
  };
  const fetchMock = vi.fn((url: string) => Promise.resolve({
    ok: true,
    json: async () => url === "/api/health" ? structuredClone(health)
      : url === "/api/dashboard" ? structuredClone(dashboard)
        : { roots: [], results: [] },
  }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  try {
    await act(async () => root?.render(<App initialView="mail" />));
    const source = sources[0]!;
    await act(async () => source.emit("ready", { dataVersion: 1 }));
    const emit = (type: string) => act(async () => {
      source.emit("change", { type, dataVersion: 1 });
      await vi.advanceTimersByTimeAsync(250);
    });
    header.mockClear();
    fetchMock.mockClear();

    health.sync.session.last_attempt_at = "2026-08-09T09:01:00.000Z";
    health.sync.inbound.last_attempt_at = "2026-08-09T09:01:00.000Z";
    await emit("sync_status");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/health")).toBe(true);
    expect(header).not.toHaveBeenCalled();

    dashboard.priorityMail += 1;
    dashboard.draftsCount += 1;
    dashboard.spamCount = (dashboard.spamCount ?? 0) + 1;
    dashboard.spamUnread = (dashboard.spamUnread ?? 0) + 1;
    dashboard.byDirection.reverse();
    await emit("draft_changed");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/dashboard")).toBe(true);
    expect(header).not.toHaveBeenCalled();

    health.sessionState = "needs_action";
    await emit("sync_status");
    expect(header).toHaveBeenCalledTimes(1);
    expect(container?.querySelector(".sidebar-hub__status-dot--error")).not.toBeNull();
    expect(container?.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("会话待重登");

    health.sync.inbound.consecutive_failures = 1;
    await emit("sync_status");
    header.mockClear();
    health.sync.inbound.consecutive_failures = 2;
    await emit("sync_status");
    expect(header).not.toHaveBeenCalled();

    header.mockClear();
    dashboard.total = 4;
    dashboard.byDirection.find(({ direction }) => direction === "inbound")!.cnt = 2;
    await emit("draft_changed");
    expect(header).toHaveBeenCalledTimes(1);
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
    });
    expect(document.body.querySelector(".zymail-header__metric-value--inbound")?.textContent).toBe("2");
  } finally {
    header.mockRestore();
  }
});

test.each(["sync_status", "coalesced data_version", "unchanged data_version"])(
  "shows the completed sync and refreshes the mailbox once within 500ms of %s",
  async (event) => {
    const { source, state, jobPolls, mailboxRequests } = await startRealtimeSync();
    await act(async () => jobPolls[0].respond("running"));
    const before = mailboxRequests();
    if (event !== "unchanged data_version") state.version += 1;
    state.subject = "同步后的邮件";

    await act(async () => {
      source.emit("change", { type: "sync_status", dataVersion: state.version });
      if (event === "coalesced data_version") source.emit("change", { type: "data_version", dataVersion: state.version });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(jobPolls).toHaveLength(2);
    await act(async () => {
      jobPolls[1].respond("succeeded");
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(container?.textContent).toContain("发件同步成功");
    expect(container?.textContent).toContain("同步后的邮件");
    expect(mailboxRequests()).toBe(before + 1);
  },
);

test("ignores outdated sync job results after disconnecting and polls again after two seconds", async () => {
  const { source, state, jobPolls, mailboxRequests } = await startRealtimeSync();
  const before = mailboxRequests();
  await act(async () => source.onerror?.());
  expect(jobPolls).toHaveLength(2);
  await act(async () => jobPolls[0].respond("succeeded"));
  expect(container?.textContent).not.toContain("发件同步成功");
  expect(mailboxRequests()).toBe(before);
  expect(jobPolls[0].signal?.aborted).toBe(true);

  await act(async () => jobPolls[1].respond("running"));
  await act(async () => vi.advanceTimersByTimeAsync(1999));
  expect(jobPolls).toHaveLength(2);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(jobPolls).toHaveLength(3);

  state.subject = "断线后的邮件";
  await act(async () => jobPolls[2].respond("succeeded"));
  expect(container?.textContent).toContain("发件同步成功");
  expect(container?.textContent).toContain("断线后的邮件");
  expect(mailboxRequests()).toBe(before + 1);
});

test("terminal sync refresh uses the latest folder instead of the polling closure", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  vi.useFakeTimers();
  let terminalAllowed = false;
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 1 }, { direction: "outbound", cnt: 1 }] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [{ id: 1, subject: "Test Mail", level: "P0", date: "2026-08-07 10:00:00" }] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs" && options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ job: { id: 8, type: "fetchSent", status: "running", startedAt: "2026-08-09T09:00:00.000Z", log: "" } }) });
    if (url === "/api/jobs") {
      const terminal = terminalAllowed;
      return Promise.resolve({ ok: true, json: async () => ({ current: terminal ? { id: 8, type: "fetchSent", status: "succeeded" } : { id: 8, type: "fetchSent", status: "running" }, history: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
  });
  const sendButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item")).find((button) => button.textContent?.includes("同步发件"));
  expect(sendButton).toBeDefined();
  await act(async () => {
    sendButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const outboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"));
  expect(outboundButton).toBeDefined();
  await act(async () => {
    outboundButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const afterFolderChange = fetchMock.mock.calls.length;
  terminalAllowed = true;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.resolve();
    await Promise.resolve();
  });
  const refreshRequests = fetchMock.mock.calls
    .slice(afterFolderChange)
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/emails?"));
  expect(refreshRequests.length).toBeGreaterThan(0);
  expect(refreshRequests.at(-1)).toContain("direction=outbound");
});

test("terminal sync refresh uses the latest mode, filters, page, limit, and keyword", async () => {
  vi.useFakeTimers();
  let terminalAllowed = false;
  let jobPolls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 3, byDirection: [{ direction: "inbound", cnt: 2 }, { direction: "outbound", cnt: 1 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => ({ ...threadResult, pageCount: 3 }) });
    if (url.startsWith("/api/emails?")) {
      const page = Number(new URL(`http://localhost${url}`).searchParams.get("page"));
      return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 3, page, pageCount: 3, limit: 200, results: [{ id: 1, subject: "Test Mail", direction: "outbound", date: "2026-08-10T10:00:00+08:00" }] }) });
    }
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs" && options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ job: { id: 21, type: "fetchSent", status: "running" } }) });
    if (url === "/api/jobs") {
      jobPolls += 1;
      return Promise.resolve({ ok: true, json: async () => ({ current: terminalAllowed ? { id: 21, type: "fetchSent", status: "succeeded" } : { id: 21, type: "fetchSent", status: "running" }, history: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  const mailMode = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => {
    mailMode?.click();
    await flush();
  });
  const outboundButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"));
  await act(async () => {
    outboundButton?.click();
    await flush();
  });
  const level = container.querySelector(".mailbox-level-filter select") as HTMLSelectElement;
  await act(async () => {
    level.value = "P1";
    level.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    await flush();
  });
  const limitSelect = container.querySelector(".mailbox-panel__footer select") as HTMLSelectElement;
  await act(async () => {
    limitSelect.value = "200";
    limitSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const nextButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("下页"));
  await act(async () => {
    nextButton?.click();
    await flush();
  });
  const expectedMailboxUrl = "/api/emails?direction=outbound&page=2&limit=200&level=P1";
  const currentMailboxRequests = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?"));
  expect(currentMailboxRequests.at(-1)).toBe(expectedMailboxUrl);

  await act(async () => {
    container?.querySelector<HTMLButtonElement>('button[aria-label="更多同步选项"]')?.click();
  });
  const sendButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".zymail-header__sync-menu-item")).find((button) => button.textContent?.includes("同步发件"));
  expect(sendButton).toBeDefined();
  await act(async () => {
    sendButton?.click();
    await flush();
    await flush();
  });
  expect(jobPolls).toBeGreaterThan(0);
  const terminalRefreshBoundary = fetchMock.mock.calls.length;
  const dashboardBeforeTerminal = fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length;
  terminalAllowed = true;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
  });

  const terminalCalls = fetchMock.mock.calls.slice(terminalRefreshBoundary);
  const terminalMailboxRequests = terminalCalls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/emails?"));
  expect(terminalMailboxRequests).toEqual([expectedMailboxUrl]);
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/dashboard").length).toBe(dashboardBeforeTerminal + 1);
});

test("action-source selection keeps the newest deferred detail response", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  const pending = new Map<number, Array<(response: Response) => void>>();
  const resolved = new Set<number>();
  const mailFor = (id: number) => ({ id, subject: id === 99 ? "Mail A" : "Mail B", direction: "inbound", from_name: "Sender", date: "2026-08-09 10:00:00", level: "P1", text_body: "body", html_body: "" });
  const responseFor = (id: number) => ({ email: mailFor(id), actions: [], attachments: [], threadMails: [] });
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    if (url === "/api/action-items?status=pending&priority=all") {
      return Promise.resolve({ ok: true, json: async () => ({ items: [
        { id: 1, email_id: 99, subject: "Source A", description: "A", status: "pending", priority: "normal" },
        { id: 2, email_id: 100, subject: "Source B", description: "B", status: "pending", priority: "normal" },
      ] }) });
    }
    const detail = url.match(/^\/api\/emails\/(99|100)$/);
    if (detail) {
      const id = Number(detail[1]);
      if (resolved.has(id)) return Promise.resolve({ ok: true, json: async () => responseFor(id) });
      return new Promise((resolve) => {
        const queue = pending.get(id) || [];
        queue.push(resolve);
        pending.set(id, queue);
      });
    }
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  const resolveDetail = async (id: number) => {
    resolved.add(id);
    const resolver = pending.get(id)?.shift();
    resolver?.({ ok: true, json: async () => responseFor(id) } as Response);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const actionNav = () => Array.from(container!.querySelectorAll("button")).find((button) => button.textContent?.trim() === "行动项");
  await act(async () => {
    actionNav()?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const sourceA = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Source A"));
  expect(sourceA).toBeDefined();
  await act(async () => sourceA?.click());

  await act(async () => {
    actionNav()?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const sourceB = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Source B"));
  expect(sourceB).toBeDefined();
  await act(async () => sourceB?.click());

  await resolveDetail(100);
  await resolveDetail(99);
  expect(container.textContent).toContain("Mail B");
  expect(container.textContent).not.toContain("Mail A");
});

test("folder navigation invalidates a deferred action-source selection", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  let resolveDetail: ((response: Response) => void) | undefined;
  const mail = { id: 99, subject: "Stale action mail", direction: "inbound", from_name: "Sender", date: "2026-08-09 10:00:00", level: "P1", text_body: "body", html_body: "" };
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    if (url === "/api/action-items?status=pending&priority=all") return Promise.resolve({ ok: true, json: async () => ({ items: [{ id: 1, email_id: 99, subject: "Source stale", description: "A", status: "pending", priority: "normal" }] }) });
    if (url === "/api/emails/99") return new Promise((resolve) => { resolveDetail = resolve; });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  const mountedContainer = document.createElement("div");
  container = mountedContainer;
  document.body.append(mountedContainer);
  root = createRoot(mountedContainer);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    Array.from(mountedContainer.querySelectorAll("button")).find((button) => button.textContent?.trim() === "行动项")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    Array.from(mountedContainer.querySelectorAll("button")).find((button) => button.textContent?.includes("Source stale"))?.click();
    await Promise.resolve();
  });
  await act(async () => {
    Array.from(mountedContainer.querySelectorAll("button")).find((button) => button.textContent?.includes("发件箱"))?.click();
    await Promise.resolve();
  });
  resolveDetail?.({ ok: true, json: async () => ({ email: mail, actions: [], attachments: [], threadMails: [] }) } as Response);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("Stale action mail");
});

test("defaults to Today decision workspace as the default landing view", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url === "/api/today") return Promise.resolve({ ok: true, json: async () => ({
      generated_at: "2026-08-25T08:00:00Z",
      actions: { total: 0, items: [] },
      open_p0: { total: 0, items: [] },
      unread_threads: { total: 0, items: [] },
      failures: { total: 0, items: [] },
      latest_report: null,
    }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const h1Texts = Array.from(container.querySelectorAll("h1")).map((h) => h.textContent?.trim());
  expect(h1Texts).toContain("今日");
});

test("reloads mailbox for quick filters and clears every active filter", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  await act(async () => { root?.render(<App initialView="mail" />); await flush(); });

  const button = (label: string) => Array.from(container!.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
  await act(async () => { button("未读")?.click(); await flush(); });
  let latest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1) || "";
  expect(latest).toContain("read_status=unread");

  const pendingButton = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes("待处理"));
  await act(async () => { pendingButton?.click(); await flush(); });
  latest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1) || "";
  expect(latest).toContain("read_status=unread");
  expect(latest).toContain("triage_state=open");

  await act(async () => { button("全部")?.click(); await flush(); });
  latest = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/emails?")).at(-1) || "";
  expect(latest).not.toContain("read_status=");
  expect(latest).not.toContain("triage_state=");
});

test("wires the status login action to a safe CLI instruction", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    if (url === "/api/status") return Promise.resolve({ ok: true, json: async () => ({
      overall: "needs_action",
      components: [{ id: "coremail.session", state: "needs_action", message: "需要登录", action: "login" }],
      data_flows: [],
    }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  await act(async () => { root?.render(<App initialView="mail" />); await flush(); });

  const statusButton = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sync-status"]');
  await act(async () => { statusButton?.click(); await flush(); });
  const loginButton = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes("去登录"));
  expect(loginButton).toBeDefined();
  await act(async () => { loginButton?.click(); await flush(); });
  expect(container.textContent).toContain("zy-mail login");
});

test("propagates read state changes from ThreadDetail to workspace list and dashboard", async () => {
  const threadItem = {
    anchor_email_id: 101,
    thread_id: "thread-101",
    subject: "项目周报",
    latest_from_name: "张三",
    latest_from_addr: "zhangsan@example.com",
    latest_date: "2026-08-25 10:00:00",
    message_count: 2,
    inbound_count: 2,
    outbound_count: 0,
    participant_count: 2,
    participants: [{ name: "张三", email: "zhangsan@example.com" }],
    highest_level: "P0",
    latest_direction: "inbound",
    latest_snippet: "请查收周报",
    unread_count: 1,
    attachment_count: 0,
    pending_action_count: 0,
  };

  const threadDetailData = {
    thread_id: "thread-101",
    count: 2,
    summary: {
      subject: "项目周报",
      first_date: "2026-08-25 09:00:00",
      latest_date: "2026-08-25 10:00:00",
      participant_count: 2,
      participants: [{ name: "张三", email: "zhangsan@example.com" }],
      attachment_count: 0,
      pending_action_count: 0,
      unread_count: 1,
    },
    emails: [
      {
        id: 101,
        subject: "项目周报",
        date: "2026-08-25 10:00:00",
        direction: "inbound",
        from_name: "张三",
        from_addr: "zhangsan@example.com",
        level: "P0",
        is_read: 0,
        text_body: "周报内容",
      },
    ],
  };

  const mailDetailData = {
    email: {
      id: 101,
      subject: "项目周报",
      from_name: "张三",
      from_addr: "zhangsan@example.com",
      to_addr: "user@example.com",
      date: "2026-08-25 10:00:00",
      direction: "inbound",
      level: "P0",
      is_read: 0,
      text_body: "周报内容",
    },
    actions: [],
    attachments: [],
    threadMails: [],
  };

  const fetchMock = vi.fn().mockImplementation((url: string, options?: { method?: string }) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url.startsWith("/api/threads?")) return Promise.resolve({ ok: true, json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 100, results: [threadItem] }) });
    if (url === "/api/emails/101/thread") return Promise.resolve({ ok: true, json: async () => threadDetailData });
    if (url === "/api/emails/101") return Promise.resolve({ ok: true, json: async () => mailDetailData });
    if (url === "/api/emails/101/read" && options?.method === "PATCH") return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 101, is_read: 1 }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  localStorage.setItem("zymail_list_mode", "thread");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  // Check initial unread signal
  expect(container.textContent).toContain("1 未读");

  // Click on the thread to open ThreadDetail
  const threadRow = container.querySelector(".thread-row");
  expect(threadRow).toBeDefined();
  await act(async () => {
    (threadRow as HTMLElement)?.click();
    await flush();
  });

  // Open the mail inside thread
  const openMailButton = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes("查看完整邮件"));
  expect(openMailButton).toBeDefined();
  await act(async () => {
    openMailButton?.click();
    await flush();
    await flush();
  });

  // Verify PATCH /api/emails/101/read was called
  const readPatchCall = fetchMock.mock.calls.find(([url, opts]) => url === "/api/emails/101/read" && opts?.method === "PATCH");
  expect(readPatchCall).toBeDefined();
});

test("navigates to priority rules and returns to mail without changing mailbox behavior", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1 }] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url === "/api/priority-rules") return Promise.resolve({ ok: true, json: async () => ({ schema_version: 1, revision: 3, updated_at: "2026-08-31T09:00:00+08:00", rules: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const settingsButton = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]');
  expect(settingsButton).not.toBeNull();
  await act(async () => {
    settingsButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  const rulesTab = container.querySelector<HTMLButtonElement>('[data-testid="settings-tab-rules"]');
  expect(rulesTab).not.toBeNull();
  await act(async () => {
    rulesTab?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="settings-page"]')).not.toBeNull();
  expect(container.textContent).toContain("优先级规则");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/priority-rules")).toBe(true);

  await act(async () => {
    Array.from(container!.querySelectorAll("button")).find((button) => button.textContent?.trim() === "收件箱")?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain("收件箱");
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/emails?direction=inbound"))).toBe(true);
});

test("accepts priority-rules as an initial view without affecting the default mail view contract", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url === "/api/priority-rules") return Promise.resolve({ ok: true, json: async () => ({ schema_version: 1, revision: 1, updated_at: "2026-08-31T09:00:00+08:00", rules: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="priority-rules" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector('[data-testid="settings-page"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="settings-rules-tab-priority"]')?.getAttribute("aria-selected")).toBe("true");
  expect(container.querySelectorAll("h1")).toHaveLength(1);
  expect(container.textContent).toContain("优先级规则");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/priority-rules")).toBe(true);
});

test("routes a legacy workspace review entry to the single conclusions surface", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url === "/api/knowledge/search") return Promise.resolve({ ok: true, json: async () => emptyKnowledgeSearch() });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="workspace-review" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("知识");
  expect(container.textContent).not.toContain("待处理");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/knowledge/search")).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/workspace/review?page_size=50")).toBe(false);
});

test("shows one knowledge workbench entry instead of domain and file top-level entries", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    if (url === "/api/workspace/overview?page_size=50") return Promise.resolve({ ok: true, json: async () => ({ data: [], next_page_token: null, degraded: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ data: [], next_page_token: null, degraded: null }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const labels = Array.from(container.querySelectorAll("button"), (button) => button.textContent?.trim());
  expect(labels).toContain("知识");
  for (const legacy of ["审阅", "证据", "导出", "审计", "本地文件"]) expect(labels).not.toContain(legacy);
});

test("routes a legacy workspace exports entry to the single conclusions surface", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url === "/api/knowledge/search") return Promise.resolve({ ok: true, json: async () => emptyKnowledgeSearch() });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="workspace-exports" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("知识");
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/knowledge/search")).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/workspace/exports?page_size=50")).toBe(false);
});

test("opens tasks and logs as a workspace page instead of an overlay", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    if (url === "/api/status") return Promise.resolve({ ok: true, json: async () => ({ overall: "healthy", components: [], data_flows: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ current: null, history: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const statusButton = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sync-status"]');
  expect(statusButton).not.toBeNull();
  await act(async () => {
    statusButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector('[data-testid="settings-page"]')).not.toBeNull();
  expect(container.querySelector(".workspace-single-pane [data-testid='service-status-page']")).not.toBeNull();
  expect(container.querySelectorAll("h1")).toHaveLength(1);
  expect(container.textContent).toContain("最近同步记录");
});

test("opens mail drafts from the mail area as a primary single-pane view", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const draftsButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "草稿箱");
  expect(draftsButton).toBeDefined();
  await act(async () => {
    draftsButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".workspace-grid--single-content")).not.toBeNull();
  expect(container.querySelector(".workspace-single-pane [data-testid='mail-drafts-panel']")).not.toBeNull();
});

test("keeps opened email in the unread list view and updates its read status instead of disappearing", async () => {
  const unreadMail1 = {
    id: 101,
    subject: "重要未读邮件A",
    from_name: "张三",
    from_addr: "zhangsan@example.com",
    to_addr: "user@example.com",
    date: "2026-08-25 10:00:00",
    direction: "inbound",
    level: "P0",
    is_read: 0,
    snippet: "请查收重要邮件A",
  };
  const unreadMail2 = {
    id: 102,
    subject: "重要未读邮件B",
    from_name: "李四",
    from_addr: "lisi@example.com",
    to_addr: "user@example.com",
    date: "2026-08-25 11:00:00",
    direction: "inbound",
    level: "P1",
    is_read: 0,
    snippet: "请查收重要邮件B",
  };

  const mailDetailData = {
    email: {
      ...unreadMail1,
      text_body: "这是重要邮件A的正文",
    },
    actions: [],
    attachments: [],
    threadMails: [],
  };

  const fetchMock = vi.fn().mockImplementation((url: string, options?: { method?: string }) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2 }] }) });
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          count: 2,
          total: 2,
          page: 1,
          pageCount: 1,
          limit: 100,
          results: [unreadMail1, unreadMail2],
        }),
      });
    }
    if (url === "/api/emails/101") return Promise.resolve({ ok: true, json: async () => mailDetailData });
    if (url === "/api/emails/101/read" && options?.method === "PATCH") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, id: 101, is_read: 1 }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  localStorage.setItem("zymail_list_mode", "mail");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  // Switch to unread filter
  const unreadFilterButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "未读");
  expect(unreadFilterButton).toBeDefined();
  await act(async () => {
    unreadFilterButton?.click();
    await flush();
  });

  // Verify both emails are listed initially
  let rows = container.querySelectorAll(".mail-row");
  expect(rows.length).toBe(2);
  expect(container.textContent).toContain("重要未读邮件A");
  expect(container.textContent).toContain("重要未读邮件B");

  // Click on the first mail to open it
  const firstMailSelectBtn = rows[0].querySelector<HTMLButtonElement>(".mail-row__select");
  expect(firstMailSelectBtn).toBeDefined();
  await act(async () => {
    firstMailSelectBtn?.click();
    await flush();
    await flush();
  });

  // Verify PATCH /api/emails/101/read was called
  const readPatchCall = fetchMock.mock.calls.find(
    ([url, opts]) => url === "/api/emails/101/read" && opts?.method === "PATCH",
  );
  expect(readPatchCall).toBeDefined();

  // CRITICAL CHECK: The mail MUST NOT disappear like a ghost!
  rows = container.querySelectorAll(".mail-row");
  expect(rows.length).toBe(2);
  expect(container.textContent).toContain("重要未读邮件A");
  expect(container.textContent).toContain("重要未读邮件B");

  // Check that the opened mail's read indicator has changed from unread to read
  const firstMailIndicator = rows[0].querySelector(".mail-row__read-indicator");
  expect(firstMailIndicator?.classList.contains("mail-row__read-indicator--read")).toBe(true);

  // Check that the second mail is still unread
  const secondMailIndicator = rows[1].querySelector(".mail-row__read-indicator");
  expect(secondMailIndicator?.classList.contains("mail-row__read-indicator--unread")).toBe(true);
});

test("restores knowledge view and selected entry on refresh from localStorage", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string, opts?: any) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    if (url === "/api/knowledge/search") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          schema_version: "knowledge.search-result.v2",
          items: [{ entry_id: "entry-99", title: "Saved Knowledge Entry", kind: "fact", status: "active", revision_count: 1, updated_at: "2026-08-10T10:00:00Z" }],
          next_cursor: null,
          search_complete: true,
          coverage: { searched_entries: 1, truncated: false },
          warnings: [],
        }),
      });
    }
    if (url === "/api/knowledge/read") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          schema_version: "knowledge.read-result.v2",
          items: [{
            view: "document",
            summary: {
              entry_id: "entry-99",
              title: "Saved Knowledge Entry",
              kind: "fact",
              status: "active",
              revision_count: 1,
              updated_at: "2026-08-10T10:00:00Z",
            },
            document: {
              body_format: "markdown",
              body_bytes: "Persisted body content",
              citations: [],
            },
            citations: [],
            truncated: false,
            next_cursor: null,
            content_hash: "hash123",
            warnings: [],
            state: {
              schema_version: 1,
              scope_id: "default",
              kind: "fact",
              status: "active",
              identity_key: null,
              sensitivity: "internal",
              tags: [],
              verified_at: null,
              review_due_at: null,
              valid_until: null,
              merged_into_id: null,
              recipient_group: null,
              origin: {},
            },
          }],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  localStorage.setItem(
    "zymail_navigation_state",
    JSON.stringify({ view: "knowledge-workbench", knowledgeEntryId: "entry-99" }),
  );

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  // Verify that it rendered knowledge workbench, not today
  expect(container.querySelector(".knowledge-workbench")).toBeDefined();
  expect(container.textContent).toContain("知识");
});

test("subscribes to SSE realtime events to refresh data immediately and relaxes fallback polling", async () => {
  vi.useFakeTimers();
  const createdSources: Array<{
    listeners: Map<string, Array<(event: MessageEvent) => void>>;
    close: ReturnType<typeof vi.fn>;
    onopen: ((event: Event) => void) | null;
    onerror: ((event: Event) => void) | null;
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => void;
    emit: (type: string, data?: unknown) => void;
  }> = [];

  class MockEventSource {
    listeners = new Map<string, Array<(event: MessageEvent) => void>>();
    close = vi.fn();
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(_url: string) {
      createdSources.push(this);
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    emit(type: string, data?: unknown) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener({ data: data === undefined ? "" : JSON.stringify(data) } as MessageEvent);
      }
    }
  }
  vi.stubGlobal("EventSource", MockEventSource);

  let dataVersion = 1;
  let healthCalls = 0;
  let dashboardCalls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") {
      healthCalls += 1;
      return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion }) });
    }
    if (url === "/api/dashboard") {
      dashboardCalls += 1;
      return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [] }) });
    }
    if (url.startsWith("/api/threads")) {
      return Promise.resolve({ ok: true, json: async () => threadResult });
    }
    if (url === "/api/threads/thread-1") {
      return Promise.resolve({ ok: true, json: async () => threadDetailResult });
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const sseInstance = createdSources[0];
  expect(sseInstance).toBeDefined();
  const baselineHealth = healthCalls;
  const baselineDashboard = dashboardCalls;

  await act(async () => {
    sseInstance?.emit("ready", { dataVersion: 1 });
    await Promise.resolve();
  });

  // Fallback polling is relaxed to 60s when SSE is connected (no extra poll at 15s)
  await act(async () => {
    vi.advanceTimersByTime(20_000);
    await Promise.resolve();
  });
  expect(healthCalls).toBe(baselineHealth);

  // Pushing a change event refreshes dashboard + health after the 250ms debounce
  dataVersion = 2;
  await act(async () => {
    sseInstance?.emit("change", { type: "mail_drafts", dataVersion: 2 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(dashboardCalls).toBeGreaterThan(baselineDashboard);
  expect(healthCalls).toBeGreaterThan(baselineHealth);

  // After 60s, fallback poll still runs cleanly
  const before60s = healthCalls;
  await act(async () => {
    vi.advanceTimersByTime(60_000);
    await Promise.resolve();
  });
  expect(healthCalls).toBeGreaterThan(before60s);

  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  expect(sseInstance?.close).toHaveBeenCalledTimes(1);
});

test("supports multi-select checkboxes and batch handled triage bar in mail list", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem("zymail_navigation_state", JSON.stringify({ view: "mail", folder: "inbound" }));
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");

  const mailRows = [
    {
      id: 101,
      subject: "First Batch Item",
      direction: "inbound",
      from_name: "Alice",
      from_addr: "alice@example.com",
      date: "2026-08-10T10:00:00+08:00",
      snippet: "First",
      level: "P1",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 102,
      subject: "Second Batch Item",
      direction: "inbound",
      from_name: "Bob",
      from_addr: "bob@example.com",
      date: "2026-08-10T09:00:00+08:00",
      snippet: "Second",
      level: "P2",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
  ];

  const batchCalls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const fetchMock = vi.fn().mockImplementation((url: string, opts?: RequestInit) => {
    if (url === "/api/emails/triage" && opts?.method === "PATCH") {
      batchCalls.push({ url, method: opts.method, body: JSON.parse(String(opts.body)) });
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, ids: [101, 102], state: "handled", count: 2 }),
      });
    }
    if (url === "/api/health") {
      return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 1 }) });
    }
    if (url === "/api/dashboard") {
      return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2, unread_cnt: 2 }] }) });
    }
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ count: 2, total: 2, page: 1, pageCount: 1, limit: 100, results: mailRows }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const checkboxes = container.querySelectorAll<HTMLInputElement>(".mail-row__checkbox");
  expect(checkboxes).toHaveLength(2);

  await act(async () => {
    checkboxes[0].click();
    checkboxes[1].click();
  });

  const bar = container.querySelector(".mail-batch-bar");
  expect(bar).not.toBeNull();
  expect(bar?.textContent).toContain("已选 2 封");

  const actionButtons = Array.from(bar?.querySelectorAll(".mail-batch-bar__actions button") ?? []);
  expect(actionButtons.map((b) => b.textContent?.trim())).toEqual(["已读", "未读", "已处理", "推迟", "垃圾"]);
  expect(actionButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
    "标为已读",
    "标为未读",
    "标为已处理",
    "推迟邮件",
    "标为垃圾邮件",
  ]);

  const markHandledBtn = bar?.querySelector<HTMLButtonElement>('button[aria-label="标为已处理"]');
  expect(markHandledBtn).not.toBeNull();

  await act(async () => {
    markHandledBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(batchCalls).toEqual([
    { url: "/api/emails/triage", method: "PATCH", body: { email_ids: [101, 102], state: "handled" } },
  ]);
  expect(container.querySelector(".mail-batch-bar")).toBeNull();
});

test("supports persistent selection bar presets and modifier-click row range selection", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem("zymail_navigation_state", JSON.stringify({ view: "mail", folder: "inbound" }));
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");

  const mailRows = [
    {
      id: 201,
      subject: "Unread Open Item",
      direction: "inbound",
      from_name: "Alice",
      from_addr: "alice@example.com",
      date: "2026-08-10T10:00:00+08:00",
      snippet: "One",
      level: "P1",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 202,
      subject: "Read Handled Item",
      direction: "inbound",
      from_name: "Bob",
      from_addr: "bob@example.com",
      date: "2026-08-10T09:00:00+08:00",
      snippet: "Two",
      level: "P2",
      is_read: 1,
      triage_state: "handled",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 203,
      subject: "Unread Open Item 2",
      direction: "inbound",
      from_name: "Carol",
      from_addr: "carol@example.com",
      date: "2026-08-10T08:00:00+08:00",
      snippet: "Three",
      level: "P2",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
  ];

  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") {
      return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 1 }) });
    }
    if (url === "/api/dashboard") {
      return Promise.resolve({ ok: true, json: async () => ({ total: 3, byDirection: [{ direction: "inbound", cnt: 3, unread_cnt: 2 }] }) });
    }
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ count: 3, total: 3, page: 1, pageCount: 1, limit: 100, results: mailRows }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".mail-selection-bar")).toBeNull();
  const bulkToggle = container.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]');
  expect(bulkToggle).not.toBeNull();
  await act(async () => {
    bulkToggle?.click();
  });
  const selectionBar = container.querySelector(".mail-selection-bar");
  expect(selectionBar).not.toBeNull();
  expect(container.querySelector(".mail-batch-bar")).toBeNull();

  const menuTrigger = selectionBar?.querySelector<HTMLButtonElement>('button[aria-label="批量选择菜单"]');
  expect(menuTrigger).not.toBeNull();
  await act(async () => {
    menuTrigger?.click();
  });

  const selectUnreadBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((btn) => btn.textContent?.includes("选择未读"));
  expect(selectUnreadBtn).toBeDefined();
  expect(selectUnreadBtn?.querySelector(".mail-selection-bar__menu-count")?.textContent).toBe("2");
  await act(async () => {
    selectUnreadBtn?.click();
  });

  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 2 封");
  const checkboxes = container.querySelectorAll<HTMLInputElement>(".mail-row__checkbox");
  expect(checkboxes[0].checked).toBe(true);
  expect(checkboxes[1].checked).toBe(false);
  expect(checkboxes[2].checked).toBe(true);

  await act(async () => {
    menuTrigger?.click();
  });
  const invertBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((btn) => btn.textContent?.includes("反选本页"));
  await act(async () => {
    invertBtn?.click();
  });

  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 1 封");
  expect(checkboxes[0].checked).toBe(false);
  expect(checkboxes[1].checked).toBe(true);
  expect(checkboxes[2].checked).toBe(false);

  // Opening menu and pressing Escape must close the menu, restore focus to trigger, and NOT clear selected mails
  await act(async () => {
    menuTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(menuItems.length).toBeGreaterThan(0);
  expect(document.activeElement).toBe(menuItems[0]);

  await act(async () => {
    menuItems[0].closest('[role="menu"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(menuItems[1]);

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(menuTrigger);
  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 1 封");

  // Second Escape when menu is closed clears selection
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(container.querySelector(".mail-batch-bar")).toBeNull();

  // Clicking expanded hit wrapper toggles checkbox
  const hitWrappers = container.querySelectorAll<HTMLLabelElement>(".mail-row__checkbox-hit");
  expect(hitWrappers).toHaveLength(3);
  await act(async () => {
    hitWrappers[0].click();
  });
  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 1 封");
  expect(checkboxes[0].checked).toBe(true);

  const selectAllCheckbox = selectionBar?.querySelector<HTMLInputElement>(".mail-selection-bar__checkbox");
  expect(selectAllCheckbox?.indeterminate).toBe(true);
  await act(async () => {
    selectAllCheckbox?.click();
  });
  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 3 封");
  await act(async () => {
    selectAllCheckbox?.click();
  });
  expect(container.querySelector(".mail-batch-bar")).toBeNull();

  const rowButtons = container.querySelectorAll<HTMLButtonElement>(".mail-row__select");
  expect(rowButtons).toHaveLength(3);
  await act(async () => {
    rowButtons[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
  });
  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 1 封");
  expect(checkboxes[0].checked).toBe(true);

  const shiftMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, shiftKey: true });
  await act(async () => {
    rowButtons[2].dispatchEvent(shiftMouseDown);
    rowButtons[2].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
  });
  expect(shiftMouseDown.defaultPrevented).toBe(true);
  expect(container.querySelector(".mail-batch-bar")?.textContent).toContain("已选 3 封");
  expect(checkboxes[0].checked).toBe(true);
  expect(checkboxes[1].checked).toBe(true);
  expect(checkboxes[2].checked).toBe(true);
});

test("suppresses sync_status, draft_changed, and self-write read SSE echo refreshes without mailbox loading jitter", async () => {
  vi.useFakeTimers();
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem("zymail_navigation_state", JSON.stringify({ view: "mail", folder: "inbound" }));
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");

  const createdSources: MockEventSource[] = [];

  class MockEventSource {
    listeners = new Map<string, Array<(event: MessageEvent) => void>>();
    close = vi.fn();
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(_url: string) {
      createdSources.push(this);
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    emit(type: string, data?: unknown) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener({ data: data === undefined ? "" : JSON.stringify(data) } as MessageEvent);
      }
    }
  }
  vi.stubGlobal("EventSource", MockEventSource);

  let dataVersion = 10;
  let emailListCalls = 0;
  let detailCalls = 0;
  let dashboardCalls = 0;
  let healthCalls = 0;
  let readState = 0;

  const mailRows = [
    {
      id: 201,
      subject: "Unread First",
      direction: "inbound",
      from_name: "Alice",
      from_addr: "alice@example.com",
      date: "2026-08-10T10:00:00+08:00",
      snippet: "Unread body",
      level: "P1",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
    {
      id: 202,
      subject: "Unread Second",
      direction: "inbound",
      from_name: "Bob",
      from_addr: "bob@example.com",
      date: "2026-08-10T09:00:00+08:00",
      snippet: "Second body",
      level: "P2",
      is_read: 0,
      triage_state: "open",
      attachment_count: 0,
      action_count: 0,
    },
  ];

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/health") {
      healthCalls += 1;
      return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion }) });
    }
    if (url === "/api/dashboard") {
      dashboardCalls += 1;
      return Promise.resolve({ ok: true, json: async () => ({ total: 2, byDirection: [{ direction: "inbound", cnt: 2, unread_cnt: readState ? 1 : 2 }] }) });
    }
    if (url.startsWith("/api/emails?")) {
      emailListCalls += 1;
      const isUnreadFilter = url.includes("read_status=unread");
      const results = isUnreadFilter
        ? mailRows.filter((m) => (m.id === 201 ? readState === 0 : true))
        : mailRows.map((m) => (m.id === 201 ? { ...m, is_read: readState } : m));
      return Promise.resolve({ ok: true, json: async () => ({ total: results.length, pageCount: 1, results }) });
    }
    if (url === "/api/emails/201") {
      detailCalls += 1;
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: { ...mailRows[0], is_read: readState, text_body: "Detailed body" },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/201/read" && init?.method === "PATCH") {
      readState = 1;
      dataVersion = 11;
      return Promise.resolve({
        ok: true,
        headers: new Headers({
          "x-zymail-data-version": "11",
          "x-zymail-data-version-before": "10",
        }),
        json: async () => ({ success: true, id: 201, is_read: 1 }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [], suggestions: [] }) });
  });
  const disposeSession = installLocalSessionRecovery({ fetchImpl: fetchMock as unknown as typeof fetch });

  try {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  const sse = createdSources[0];
  expect(sse).toBeDefined();
  const listCallsBeforeFirstReady = emailListCalls;
  await act(async () => {
    sse.emit("ready", { dataVersion: 10 });
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeFirstReady);

  // Switch to unread filter and open the first unread mail
  const unreadChip = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "未读");
  expect(unreadChip).toBeDefined();
  await act(async () => {
    unreadChip?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const firstRow = container.querySelector<HTMLButtonElement>('[data-mail-id="201"]');
  expect(firstRow).toBeDefined();
  await act(async () => {
    firstRow?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(detailCalls).toBe(1);

  const listCallsBeforeSse = emailListCalls;
  const detailCallsBeforeSse = detailCalls;
  const dashboardCallsBeforeSse = dashboardCalls;
  const healthCallsBeforeSse = healthCalls;

  // 1) Self-write SSE echo (dataVersion === 11 already known from PATCH /read header) must be a no-op
  await act(async () => {
    sse.emit("change", { type: "data_version", dataVersion: 11 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeSse);
  expect(detailCalls).toBe(detailCallsBeforeSse);
  expect(healthCalls).toBe(healthCallsBeforeSse);

  // 2) Periodic sync_status heartbeat (same version) must only poll health, never list or detail
  await act(async () => {
    sse.emit("change", { type: "sync_status", dataVersion: 11 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(healthCalls).toBeGreaterThan(healthCallsBeforeSse);
  expect(emailListCalls).toBe(listCallsBeforeSse);
  expect(detailCalls).toBe(detailCallsBeforeSse);
  expect(container.querySelector(".mailbox-loading")).toBeNull();

  // 3) draft_changed without dataVersion bump must only refresh dashboard, never list or detail
  await act(async () => {
    sse.emit("change", { type: "draft_changed", dataVersion: 11 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(dashboardCalls).toBeGreaterThan(dashboardCallsBeforeSse);
  expect(emailListCalls).toBe(listCallsBeforeSse);
  expect(detailCalls).toBe(detailCallsBeforeSse);

  // 4) Real external data_version change refreshes silently without .mailbox-loading, keeps #201 in place,
  // and keeps older page-2 backfill (#203) at the bottom instead of inverting it to the top!
  dataVersion = 12;
  const baseFetch0 = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url.startsWith("/api/emails?") && url.includes("read_status=unread")) {
      emailListCalls += 1;
      const olderBackfill = {
        id: 203,
        subject: "Older Page-2 Backfill",
        direction: "inbound",
        from_name: "Older",
        from_addr: "older@example.com",
        date: "2026-08-09T09:00:00+08:00",
        snippet: "Older body",
        level: "P2",
        is_read: 0,
        triage_state: "open",
        attachment_count: 0,
        action_count: 0,
      };
      return Promise.resolve({
        ok: true,
        json: async () => ({ total: 2, pageCount: 1, results: [mailRows[1], olderBackfill] }),
      });
    }
    return baseFetch0(url, init);
  });
  await act(async () => {
    sse.emit("change", { type: "data_version", dataVersion: 12 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeSse + 1);
  expect(container.querySelector(".mailbox-loading")).toBeNull();
  const rowIds = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-mail-id]")).map((el) => el.getAttribute("data-mail-id"));
  expect(rowIds).toEqual(["201", "202", "203"]);

  // 5) Concurrent external write (12 -> 13) before a self-write (13 -> 14) must NOT be swallowed:
  // when self-write returns X-Zymail-Data-Version: 14 / Before: 13 (non-contiguous from 12),
  // SSE data_version 14 still triggers silent refresh.
  const secondRow = container.querySelector<HTMLButtonElement>('[data-mail-id="202"]');
  expect(secondRow).toBeDefined();
  let secondReadPatched = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/emails/202") {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: { ...mailRows[1], is_read: secondReadPatched ? 1 : 0, text_body: "Second detailed body" },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/202/read" && init?.method === "PATCH") {
      secondReadPatched = true;
      dataVersion = 14; // Skipped 13 because an external write occurred between 12 and this self-write
      return Promise.resolve({
        ok: true,
        headers: new Headers({
          "x-zymail-data-version": "14",
          "x-zymail-data-version-before": "13",
        }),
        json: async () => ({ success: true, id: 202, is_read: 1 }),
      });
    }
    return baseFetch(url, init);
  });

  await act(async () => {
    secondRow?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(secondReadPatched).toBe(true);
  const listCallsBeforeJumpSse = emailListCalls;
  await act(async () => {
    sse.emit("change", { type: "data_version", dataVersion: 14 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeJumpSse + 1);

  // 6) draft_changed carrying an advanced dataVersion (e.g. send delivery in another tab) MUST refresh mailbox
  const listCallsBeforeDraftSend = emailListCalls;
  dataVersion = 15;
  await act(async () => {
    sse.emit("change", { type: "draft_changed", dataVersion: 15 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeDraftSend + 1);

  const listCallsBeforeUnversionedChange = emailListCalls;
  await act(async () => {
    sse.emit("change", { type: "data_version", dataVersion: 15, refreshMailbox: true });
    sse.emit("change", { type: "sync_status", dataVersion: 15 });
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeUnversionedChange + 1);
  expect(container.querySelector(".mailbox-loading")).toBeNull();

  const listCallsBeforeReady = emailListCalls;
  await act(async () => {
    sse.emit("ready", { dataVersion: 15, refreshMailbox: true });
    await Promise.resolve();
  });
  expect(emailListCalls).toBe(listCallsBeforeReady + 1);

  const listCallsBeforeReconnect = emailListCalls;
  await act(async () => {
    sse.onerror?.(new Event("error"));
    vi.advanceTimersByTime(1000);
  });
  expect(sse.close).toHaveBeenCalledTimes(1);
  expect(createdSources).toHaveLength(2);
  const reconnected = createdSources[1];
  await act(async () => {
    reconnected.onopen?.(new Event("open"));
  });
  expect(emailListCalls).toBe(listCallsBeforeReconnect);

  // Another tab may have consumed the mailbox refresh while this tab was disconnected.
  await act(async () => {
    reconnected.emit("ready", { dataVersion: 15 });
  });
  expect(emailListCalls).toBe(listCallsBeforeReconnect + 1);
  expect(container.querySelector(".mailbox-loading")).toBeNull();

  await act(async () => {
    reconnected.emit("ready", { dataVersion: 15 });
  });
  expect(emailListCalls).toBe(listCallsBeforeReconnect + 1);
  } finally {
    disposeSession();
  }
});

test("refreshes open SearchView detail when triaged via keyboard shortcut", async () => {
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  let detailCalls = 0;
  let triageState: "open" | "handled" = "open";
  let triageVersion = 0;

  const searchMail = {
    id: 301,
    subject: "Search Hotkey Mail",
    direction: "inbound",
    from_name: "Carol",
    from_addr: "carol@example.com",
    date: "2026-08-10T10:00:00+08:00",
    snippet: "Search snippet",
    level: "P1",
    is_read: 1,
    triage_state: "open",
    triage_version: 0,
    attachment_count: 0,
    action_count: 0,
  };

  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/health") {
      return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui", dataVersion: 1 }) });
    }
    if (url === "/api/dashboard") {
      return Promise.resolve({ ok: true, json: async () => ({ total: 1, byDirection: [{ direction: "inbound", cnt: 1, unread_cnt: 0 }] }) });
    }
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          total: 1,
          pageCount: 1,
          results: [{ ...searchMail, triage_state: triageState, triage_version: triageVersion }],
          search: { mode: "fts", degraded: false, keyword_mode: "phrase" },
        }),
      });
    }
    if (url === "/api/emails/301") {
      detailCalls += 1;
      return Promise.resolve({
        ok: true,
        json: async () => ({
          email: { ...searchMail, triage_state: triageState, triage_version: triageVersion, text_body: "Search detail body" },
          actions: [],
          attachments: [],
          threadMails: [],
        }),
      });
    }
    if (url === "/api/emails/301/triage" && init?.method === "PATCH") {
      triageState = "handled";
      triageVersion = 1;
      return Promise.resolve({
        ok: true,
        headers: new Headers({ "x-zymail-data-version": "2", "x-zymail-data-version-before": "1" }),
        json: async () => ({ success: true, triage: { email_id: 301, state: "handled", version: 1 } }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [], suggestions: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Trigger a global search to enter SearchView
  const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
  expect(searchInput).toBeDefined();
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setValue?.call(searchInput, "Hotkey");
    searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    searchInput?.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  const resultRow = container.querySelector<HTMLButtonElement>('[data-mail-id="301"]');
  expect(resultRow).toBeDefined();
  await act(async () => {
    resultRow?.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(detailCalls).toBe(1);

  // Press hotkey "e" to toggle handled in SearchView
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(triageState).toBe("handled");
  expect(detailCalls).toBe(2);
});

test("switching from inbound to outbound resets unread/open filters and omits them from outbound query", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 5, byDirection: [{ direction: "inbound", cnt: 3 }, { direction: "outbound", cnt: 2 }] }) });
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          count: 1,
          total: 1,
          page: 1,
          pageCount: 1,
          limit: 100,
          results: [{ id: 10, subject: "Mail", direction: url.includes("direction=outbound") ? "outbound" : "inbound", date: "2026-08-07 10:00:00" }],
        }),
      });
    }
    if (url === "/api/emails/10") return Promise.resolve({ ok: true, json: async () => ({ email: { id: 10, subject: "Mail", direction: "inbound", date: "2026-08-07 10:00:00", text_body: "body" }, actions: [], attachments: [], threadMails: [] }) });
    if (url === "/api/files/roots") return Promise.resolve({ ok: true, json: async () => ({ roots: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ running: null }) });
    return Promise.resolve({ ok: true, json: async () => ({ type: "directory", entries: [] }) });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await Promise.resolve();
    await Promise.resolve();
  });

  // Activate unread and open filters in inbound
  const unreadBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.includes("未读") && b.closest(".mailbox-filter-strip"),
  );
  const openBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.includes("待处理") && b.closest(".mailbox-filter-strip"),
  );
  expect(unreadBtn).toBeDefined();
  expect(openBtn).toBeDefined();

  await act(async () => {
    unreadBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    openBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const inboundWithFilters = fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/emails?direction=inbound"))
    .at(-1);
  expect(inboundWithFilters).toContain("read_status=unread");
  expect(inboundWithFilters).toContain("triage_state=open");

  // Switch to Outbox
  const outboundButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
    button.textContent?.includes("发件箱"),
  );
  await act(async () => {
    outboundButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const outboundRequest = fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/emails?direction=outbound"))
    .at(-1);
  expect(outboundRequest).toBeDefined();
  expect(outboundRequest).not.toContain("read_status=");
  expect(outboundRequest).not.toContain("triage_state=");
  const outboundStripButtons = Array.from(container.querySelectorAll(".mailbox-filter-strip button")).map(
    (b) => b.textContent ?? "",
  );
  expect(outboundStripButtons.some((t) => t.includes("未读"))).toBe(false);
  expect(outboundStripButtons.some((t) => t.includes("待处理"))).toBe(false);
});

test("enforces spam workflow isolation: resets leaked filters, keeps spam on clear, hides handle/open actions, blocks hotkey e, labels search origin, and offers undo toast", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  const triageMutations: Array<{ url: string; method: string; body: unknown }> = [];
  const spamRow = {
    id: 401,
    subject: "疑似钓鱼链接",
    from_name: "Fake Bank",
    from_addr: "phish@example.invalid",
    direction: "inbound",
    date: "2026-12-28T10:00:00+08:00",
    level: "P2",
    is_read: 0,
    triage_state: "spam",
    triage_version: 1,
  };
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, spamCount: 1, spamUnread: 1, byDirection: [] }) });
    if (url === "/api/emails/triage" && init?.method === "PATCH") {
      triageMutations.push({ url, method: "PATCH", body: JSON.parse(String(init.body)) });
      return Promise.resolve({ ok: true, json: async () => ({ success: true, count: 1 }) });
    }
    if (url.includes("/triage") && init?.method === "PATCH") {
      triageMutations.push({ url, method: "PATCH", body: JSON.parse(String(init.body)) });
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
    }
    if (url.startsWith("/api/emails?")) {
      const hasSpam = url.includes("triage_state=spam");
      return Promise.resolve({
        ok: true,
        json: async () => ({
          count: hasSpam ? 1 : 0,
          total: hasSpam ? 1 : 0,
          page: 1,
          pageCount: 1,
          limit: 100,
          results: hasSpam ? [spamRow] : [],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  // Set P0 filter in Inbox first
  const p0Chip = container.querySelector<HTMLButtonElement>('[data-filter-chip="P0"]');
  await act(async () => { p0Chip?.click(); await flush(); });

  // Switch to Spam via secondary disclosure -> leaked level=P0 must be reset and URL must carry triage=spam
  const secondaryToggle = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-secondary-toggle"]');
  expect(secondaryToggle?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { secondaryToggle?.click(); await flush(); });
  const spamNav = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-item"]');
  await act(async () => { spamNav?.click(); await flush(); });

  const lastSpamReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(lastSpamReq).toContain("triage_state=spam");
  expect(lastSpamReq).not.toContain("level=P0");
  expect(window.location.search).toContain("triage=spam");

  // Selection bar is hidden by default until bulk-select mode is toggled on
  expect(container.querySelector(".mail-selection-bar")).toBeNull();
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.click(); await flush(); });
  // Selection menu hides 选择待处理
  await act(async () => { container!.querySelector<HTMLButtonElement>(".mail-selection-bar__trigger")?.click(); await flush(); });
  expect(container.querySelector(".mail-selection-bar__menu")?.textContent).not.toContain("选择待处理");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush(); });

  // Pressing 'e' on a spam mail must NOT trigger handled mutation
  await act(async () => { container!.querySelector<HTMLButtonElement>(".mail-row__select")?.click(); await flush(); });
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true })); await flush(); });
  expect(triageMutations).toHaveLength(0);

  // Batch bar hides 已处理 and offers primary 移出垃圾 -> clicking shows undo toast
  await act(async () => { container!.querySelector<HTMLInputElement>(".mail-row__checkbox")?.click(); await flush(); });
  const batchBtns = Array.from(container.querySelectorAll<HTMLButtonElement>(".mail-batch-bar__actions button"));
  expect(batchBtns.map((b) => b.textContent?.trim())).toEqual(["已读", "未读", "移出垃圾"]);
  await act(async () => { batchBtns[2].click(); await flush(); });
  expect(triageMutations).toEqual([{ url: "/api/emails/triage", method: "PATCH", body: { email_ids: [401], state: "open" } }]);
  expect(container.querySelector(".sync-toast")?.textContent).toContain("撤销");
  expect(container.querySelector(".sync-toast__action-btn--secondary")).toBeNull();

  // Filter empty -> clear stays in Spam view
  await act(async () => { container!.querySelector<HTMLButtonElement>('[data-filter-chip="unread"]')?.click(); await flush(); });
  const clearBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".mailbox-state button")).find((b) => b.textContent?.includes("清除筛选"));
  await act(async () => { clearBtn?.click(); await flush(); });
  expect(container.querySelector(".mailbox-panel__title")?.textContent?.trim()).toBe("垃圾邮件");

  // Global search from Spam shows 返回垃圾邮件
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true })); await flush(); });
  const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "钓鱼");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => { searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await flush(); });
  expect(container.textContent).toContain("返回垃圾邮件");
});

test("marking a mail as spam shows both Undo and View Spam actions in toast and View Spam navigates to spam", async () => {
  localStorage.setItem("zymail_list_mode", "mail");
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  const inboxRow = {
    id: 501,
    subject: "促销推广通知",
    from_name: "Promo Sender",
    from_addr: "promo@example.invalid",
    direction: "inbound",
    date: "2026-12-28T11:00:00+08:00",
    level: "P2",
    is_read: 0,
    triage_state: "open",
    triage_version: 1,
  };
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 1, spamCount: 0, spamUnread: 0, byDirection: [] }) });
    if (url === "/api/emails/triage" && init?.method === "PATCH") {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, count: 1 }) });
    }
    if (url.startsWith("/api/emails?")) {
      const hasSpam = url.includes("triage_state=spam");
      return Promise.resolve({
        ok: true,
        json: async () => ({
          count: hasSpam ? 0 : 1,
          total: hasSpam ? 0 : 1,
          page: 1,
          pageCount: 1,
          limit: 100,
          results: hasSpam ? [] : [inboxRow],
        }),
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLInputElement>(".mail-row__checkbox")?.click();
    await flush();
  });
  const spamBatchBtn = container.querySelector<HTMLButtonElement>('.mail-batch-bar__actions button[aria-label="标为垃圾邮件"]');
  expect(spamBatchBtn).not.toBeNull();
  await act(async () => {
    spamBatchBtn?.click();
    await flush();
  });

  const toast = container.querySelector(".sync-toast");
  expect(toast?.textContent).toContain("撤销");
  expect(toast?.querySelector(".sync-toast__detail")?.textContent).toBe("已更新本地识别模型");
  const viewSpamBtn = toast?.querySelector<HTMLButtonElement>(".sync-toast__action-btn--secondary");
  expect(viewSpamBtn?.textContent).toBe("查看垃圾邮件");

  // If navigation is cancelled by an active dirty-form guard, Toast stays intact
  mockComposeNavigationGuard = () => Promise.resolve(false);
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-compose"]')?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".sync-toast__action-btn--secondary")?.click();
    await flush();
  });
  expect(container.querySelector(".sync-toast")).not.toBeNull();
  expect(container.querySelector('[data-testid="human-compose-view"]')).not.toBeNull();

  // Once the guard permits navigation, clicking View Spam navigates, auto-reveals sidebar without polluting storage, and dismisses the Toast
  mockComposeNavigationGuard = () => Promise.resolve(true);
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".sync-toast__action-btn--secondary")?.click();
    await flush();
  });
  expect(container.querySelector(".sync-toast")).toBeNull();
  const lastEmailsReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(lastEmailsReq).toContain("triage_state=spam");
  expect(container.querySelector<HTMLButtonElement>('[data-testid="sidebar-secondary-toggle"]')?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[data-testid="sidebar-spam-item"]')?.getAttribute("aria-current")).toBe("page");
  expect(localStorage.getItem("zymail:sidebar:secondary-expanded")).toBeNull();
});

test("rescuing zero-result outbound search into spam syncs header scope dropdown and preserves inbound spam on re-submit", async () => {
  localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, spamCount: 0, spamUnread: 0, byDirection: [] }) });
    if (url.startsWith("/api/emails?")) {
      return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 30, results: [] }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  const scopeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(scopeSelect, "outbound");
    scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "发票");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });

  const rescueBtn = container.querySelector<HTMLButtonElement>('[data-testid="search-include-spam-btn"]');
  expect(rescueBtn).not.toBeNull();
  await act(async () => {
    rescueBtn?.click();
    await flush();
  });

  expect(container.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：收件（仅垃圾邮件）");
  expect(container.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]')?.value).toBe("inbound");
  expect(container.querySelector('button[aria-label="取消编辑"]')).toBeNull();

  await act(async () => {
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  const lastEmailsReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(lastEmailsReq).toContain("direction=inbound");
  expect(lastEmailsReq).toContain("triage_state=spam");

  // Switching header scope back to outbound clears triageState=spam and exits spam-only mode
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(scopeSelect, "outbound");
    scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const outboundReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(outboundReq).toContain("direction=outbound");
  expect(outboundReq).not.toContain("triage_state=spam");
  expect(container.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：发件（不含垃圾邮件）");

  // Rescue again into inbound spam, then switch header scope to all -> clears triageState=spam cleanly
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="search-include-spam-btn"]')?.click();
    await flush();
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(scopeSelect, "all");
    scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const allReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(allReq).toContain("direction=all");
  expect(allReq).not.toContain("triage_state=spam");
  expect(container.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：全部邮件（不含垃圾邮件）");

  // Dirty draft + switching header scope to outbound + Enter strips includeSpam while preserving triageState=open
  await act(async () => {
    container!.querySelector<HTMLButtonElement>(".search-view__add-filter-btn")?.click();
    await flush();
  });
  const includeSpamBox = container.querySelector<HTMLInputElement>('input[name="includeSpam"]')!;
  await act(async () => {
    includeSpamBox.click();
    await flush();
  });
  const triageSelect = container.querySelector<HTMLSelectElement>('select[name="triageState"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(triageSelect, "open");
    triageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  const applyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "应用筛选");
  await act(async () => {
    applyBtn?.click();
    await flush();
  });
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "报销");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(scopeSelect, "outbound");
    scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  await act(async () => {
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
  });
  const dirtyOutboundReq = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?")).at(-1) || "";
  expect(dirtyOutboundReq).toContain("direction=outbound");
  expect(dirtyOutboundReq).toContain("triage_state=open");
  expect(dirtyOutboundReq).not.toContain("include_spam=true");
});

test("spam search restore shows Undo toast, non-spam views suppress stale spam toast, and Today spam toast supports Undo and hover pause", async () => {
  vi.useFakeTimers();
  try {
    localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    const spamMail = {
      id: 701,
      subject: "误判合同邮件",
      from_name: "Alice",
      from_addr: "alice@example.invalid",
      direction: "inbound",
      date: "2026-12-28T11:00:00+08:00",
      level: "P2",
      is_read: 1,
      triage_state: "spam",
      triage_version: 1,
      body_text: "合同正文",
      attachments: [],
    };
    const normalMail = {
      id: 702,
      subject: "普通待跟进邮件",
      from_name: "Bob",
      from_addr: "bob@example.invalid",
      direction: "inbound",
      date: "2026-12-28T12:00:00+08:00",
      level: "P1",
      is_read: 0,
      triage_state: "handled",
      triage_version: 1,
      body_text: "正文内容",
      attachments: [],
    };
    const triagePatches: Array<Record<string, unknown>> = [];
    let holdSpamFetch: (() => void) | null = null;
    let spamFetchCount = 0;
    let spamFetchAborted = false;
    let syncJobDone = false;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok" }) });
      if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 2, unreadTotal: 1, spamCount: 1, spamUnread: 0, byDirection: [] }) });
      if (url === "/api/jobs" && init?.method === "POST") {
        syncJobDone = true;
        return Promise.resolve({ ok: true, json: async () => ({ job: { id: 901, status: "running" } }) });
      }
      if (url === "/api/jobs") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            current: null,
            history: syncJobDone ? [{ id: 901, status: "succeeded", inserted: 1 }] : [],
          }),
        });
      }
      if (url === "/api/emails/triage" && init?.method === "PATCH") {
        triagePatches.push(JSON.parse(String(init.body || "{}")));
        return Promise.resolve({ ok: true, json: async () => ({ success: true, count: 1 }) });
      }
      if (url.startsWith("/api/emails/701/triage") && init?.method === "PATCH") {
        triagePatches.push({ id: 701, ...JSON.parse(String(init.body || "{}")) });
        return Promise.resolve({ ok: true, json: async () => ({ success: true, state: "open" }) });
      }
      if (url.startsWith("/api/emails/702/triage") && init?.method === "PATCH") {
        triagePatches.push({ id: 702, ...JSON.parse(String(init.body || "{}")) });
        return Promise.resolve({ ok: true, json: async () => ({ success: true, state: JSON.parse(String(init.body || "{}")).state }) });
      }
      if (url.startsWith("/api/emails/701")) return Promise.resolve({ ok: true, json: async () => ({ email: spamMail, attachments: [] }) });
      if (url.startsWith("/api/emails/702")) return Promise.resolve({ ok: true, json: async () => ({ email: normalMail, attachments: [] }) });
      if (url.startsWith("/api/emails?")) {
        const isSpamQuery = url.includes("triage_state=spam");
        const isKeywordQuery = url.includes("keyword=");
        if (isSpamQuery && holdSpamFetch) {
          spamFetchCount += 1;
          const release = new Promise<void>((resolve) => { holdSpamFetch = resolve; });
          init?.signal?.addEventListener("abort", () => { spamFetchAborted = true; });
          return release.then(() => ({
            ok: true,
            json: async () => ({ count: 1, total: 1, page: 1, pageCount: 1, limit: 30, results: [spamMail] }),
          }));
        }
        const isNormalQuery = url.includes("keyword=") && url.includes(encodeURIComponent("普通"));
        const results = isSpamQuery ? [spamMail] : isNormalQuery ? [normalMail] : isKeywordQuery ? [] : [normalMail];
        return Promise.resolve({
          ok: true,
          json: async () => ({
            count: results.length,
            total: results.length,
            page: 1,
            pageCount: 1,
            limit: 30,
            results,
          }),
        });
      }
      if (url.startsWith("/api/today/focus")) {
        const isReview = url.includes("section=review");
        return Promise.resolve({
          ok: true,
          json: async () => ({
            schema_version: 1,
            section: isReview ? "review" : "today",
            snapshot_version: 1,
            total: isReview ? 1 : 0,
            next_offset: null,
            counts: {
              today: { work_count: 0, action_count: 0 },
              upcoming: { work_count: 0, action_count: 0 },
              review: { work_count: 1, action_count: 0 },
              waiting: { work_count: 0, action_count: 0 },
              tracking: { work_count: 0, action_count: 0 },
            },
            items: isReview ? [{
              key: "email:702",
              title: normalMail.subject,
              section: "review",
              reasons: ["direct_mail"],
              situation: null,
              actions: [],
              email_ids: [702],
              thread_ids: [],
              mail: normalMail,
            }] : [],
          }),
        });
      }
      if (url.startsWith("/api/today/work-summary")) {
        return Promise.resolve({ ok: true, json: async () => ({ pending_actions_total: 0, completed_actions_today: 0, handled_mails_today: 0 }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
    await act(async () => {
      root?.render(<App initialView="mail" />);
      await flush();
    });

    // Search -> empty rescue into spam -> detail restore shows Undo toast and refreshes search results
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "误判");
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flush();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="search-include-spam-btn"]')?.click();
      await flush();
    });
    expect(container.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：收件（仅垃圾邮件）");
    await act(async () => {
      container!.querySelector<HTMLButtonElement>(".mail-row__select")?.click();
      await flush();
    });
    const detailRestoreBtn = container.querySelector<HTMLButtonElement>(".mail-detail__spam-banner-action");
    expect(detailRestoreBtn).not.toBeNull();
    const spamSearchReqsBefore = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?") && u.includes("triage_state=spam")).length;
    await act(async () => {
      detailRestoreBtn?.click();
      await flush();
    });
    expect(container.querySelector(".sync-toast__title")?.textContent).toBe("已将 1 封邮件移出垃圾邮件");
    const spamSearchReqsAfter = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith("/api/emails?") && u.includes("triage_state=spam")).length;
    expect(spamSearchReqsAfter).toBeGreaterThan(spamSearchReqsBefore);

    // Return to results and verify batch restore also shows Undo toast
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("返回搜索结果"))?.click();
      await flush();
    });
    const bulkToggle = container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]');
    expect(bulkToggle).not.toBeNull();
    await act(async () => {
      bulkToggle!.click();
      await flush();
    });
    expect(container!.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(true);
    await act(async () => {
      container!.querySelector<HTMLInputElement>(".mail-row__checkbox")?.click();
      await flush();
    });
    expect(container!.querySelector(".mail-batch-bar")).not.toBeNull();
    expect(container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.getAttribute("aria-pressed")).toBe("true");
    // Clicking the toggle again while rows are checked clears selection and collapses bulk mode cleanly
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.click();
      await flush();
    });
    expect(container!.querySelector(".mail-batch-bar")).toBeNull();
    expect(container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(container!.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(false);
    // Re-open bulk mode and select row for restore-toast check
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="mailbox-bulk-select-toggle"]')?.click();
      await flush();
    });
    await act(async () => {
      container!.querySelector<HTMLInputElement>(".mail-row__checkbox")?.click();
      await flush();
    });
    const restoreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".mail-batch-bar__actions button"))
      .find((b) => b.textContent?.trim() === "移出垃圾");
    expect(restoreBtn).toBeDefined();
    await act(async () => {
      restoreBtn?.click();
      await flush();
    });
    expect(container.querySelector(".sync-toast__title")?.textContent).toBe("已将 1 封邮件移出垃圾邮件");
    expect(container.querySelector(".sync-toast__action-btn--secondary")).toBeNull();

    // Hover pauses 6s auto-dismiss and leave resumes it
    const toastEl = container.querySelector<HTMLElement>(".sync-toast")!;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      toastEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(container.querySelector(".sync-toast")).not.toBeNull();
    await act(async () => {
      toastEl.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(container.querySelector(".sync-toast")).toBeNull();

    // TodayPanel mark spam -> Undo sends PATCH state="open", and View Spam works too
    const todayBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "今日")!;
    await act(async () => { todayBtn.click(); await flush(); });
    const todayRow = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("普通待跟进邮件"))!;
    await act(async () => { todayRow.click(); await flush(); });
    const moreMenuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多邮件操作"]')!;
    expect(moreMenuTrigger).not.toBeNull();
    await act(async () => { moreMenuTrigger.click(); await flush(); });
    const markSpamItem = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((b) => b.textContent?.includes("标为垃圾"))!;
    expect(markSpamItem).toBeDefined();
    await act(async () => { markSpamItem.click(); await flush(); });
    expect(container.querySelector(".sync-toast__title")?.textContent).toBe("已将 1 封邮件标为垃圾邮件");
    expect(container.querySelector(".sync-toast__action-btn--secondary")?.textContent).toBe("查看垃圾邮件");
    const undoBtn = container.querySelector<HTMLButtonElement>(".sync-toast__action-btn--success")!;
    await act(async () => { undoBtn.click(); await flush(); });
    expect(triagePatches.some((p) => p.state === "open" && Array.isArray(p.email_ids) && p.email_ids.includes(702))).toBe(true);

    // Repeat mark spam -> click View Spam while holding the spam fetch in flight; clicking spam item again must NOT abort it
    holdSpamFetch = () => {};
    await act(async () => { container!.querySelector<HTMLButtonElement>('button[aria-label="更多邮件操作"]')?.click(); await flush(); });
    const markSpamAgain = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((b) => b.textContent?.includes("标为垃圾"))!;
    await act(async () => { markSpamAgain.click(); await flush(); });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>(".sync-toast__action-btn--secondary")?.click();
      await flush();
    });
    expect(container.querySelector(".mailbox-panel__title")?.textContent?.trim()).toBe("垃圾邮件");
    expect(spamFetchCount).toBe(1);
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-item"]')?.click();
      await flush();
    });
    expect(spamFetchAborted).toBe(false);
    const finishSpamFetch = holdSpamFetch as (() => void) | null;
    holdSpamFetch = null;
    await act(async () => { finishSpamFetch?.(); await flush(); });

    // Switch to Search while background triageFilter="spam" (clearing search scope to "all"), open normal handled mail 702 in standalone MailDetail -> must NOT show spam restore toast
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true })); await flush(); });
    const scopeSelectReset = container.querySelector<HTMLSelectElement>('select[aria-label="邮件范围"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(scopeSelectReset, "all");
      scopeSelectReset.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    const searchInputAgain = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInputAgain, "普通");
    searchInputAgain.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { searchInputAgain.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await flush(); });
    await act(async () => { container!.querySelector<HTMLButtonElement>(".mail-row__select")?.click(); await flush(); });
    const topReopenBtn = container.querySelector<HTMLButtonElement>('button[aria-label="标记未处理"]');
    expect(topReopenBtn).not.toBeNull();
    await act(async () => { topReopenBtn!.click(); await flush(); });
    expect(container.querySelector(".sync-toast")).toBeNull();

    // Sync completion 4s auto-dismiss must NOT wipe a newer spam undo toast
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="同步收件"]')?.click();
      await flush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
      await flush();
    });
    expect(container.querySelector(".sync-toast")).not.toBeNull();
    expect(container.querySelector(".sync-toast__title")?.textContent).not.toContain("标为垃圾邮件");
    await act(async () => { container!.querySelector<HTMLButtonElement>('button[aria-label="更多邮件操作"]')?.click(); await flush(); });
    const markSpamAfterSync = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((b) => b.textContent?.includes("标为垃圾"))!;
    expect(markSpamAfterSync).toBeDefined();
    await act(async () => { markSpamAfterSync.click(); await flush(); });
    expect(container.querySelector(".sync-toast__title")?.textContent).toBe("已将 1 封邮件标为垃圾邮件");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(container.querySelector(".sync-toast__title")?.textContent).toBe("已将 1 封邮件标为垃圾邮件");
  } finally {
    vi.useRealTimers();
  }
});

test("UI-02: leaving search view clears draft and committedValue so non-search pages do not stay dirty", async () => {
  const fetchMock = vi.fn(async (input: string) => {
    const url = String(input);
    if (url.startsWith("/api/health")) {
      return { ok: true, json: async () => ({ status: "ok", dataVersion: 1, sessionState: "healthy", sync: {} }) };
    }
    if (url.startsWith("/api/dashboard")) {
      return { ok: true, json: async () => ({ total: 0, unreadTotal: 0, spamCount: 0, spamUnread: 0, awaitingDraftsCount: 0, byDirection: [] }) };
    }
    if (url.startsWith("/api/emails/search") || url.startsWith("/api/search")) {
      return { ok: true, json: async () => ({ results: [], total: 0, page: 1, pageCount: 1, limit: 50, counts: { all: 0, inbound: 0, outbound: 0 } }) };
    }
    if (url.startsWith("/api/action-items")) {
      return { ok: true, json: async () => ({ items: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetchMock);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  await act(async () => {
    root?.render(<App initialView="mail" />);
    await flush();
  });

  const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="全局邮件搜索"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "zzzxxyyynomatch999");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => { searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await flush(); });
  expect(searchInput.value).toBe("zzzxxyyynomatch999");

  const actionsNav = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "行动项",
  );
  expect(actionsNav).toBeDefined();
  await act(async () => { actionsNav!.click(); await flush(); });

  const searchShellText = container.querySelector(".global-mail-search")?.textContent || "";
  expect(searchInput.value).toBe("");
  expect(searchShellText).not.toContain("还原");
  expect(searchShellText).not.toContain("取消编辑");
  expect(searchShellText).not.toContain("按 Enter 搜索");

  // Indirect exit: search -> compose -> actions must also clear searchDraft and avoid dirty edit state
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "间接跳转测试");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => { searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await flush(); });
  expect(searchInput.value).toBe("间接跳转测试");

  const composeNav = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === "写邮件",
  );
  expect(composeNav).toBeDefined();
  await act(async () => { composeNav!.click(); await flush(); });
  await act(async () => { actionsNav!.click(); await flush(); });

  const searchShellAfterIndirect = container.querySelector(".global-mail-search")?.textContent || "";
  expect(searchInput.value).toBe("");
  expect(searchShellAfterIndirect).not.toContain("还原");
  expect(searchShellAfterIndirect).not.toContain("取消编辑");
  expect(searchShellAfterIndirect).not.toContain("按 Enter 搜索");
});

test("unified settings avoids spurious leave prompts on no-op Cmd+, clears sticky activity focus, restores spam return, and resets rules tab on popstate", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/health") return Promise.resolve({ ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) });
    if (url === "/api/dashboard") return Promise.resolve({ ok: true, json: async () => ({ total: 0, byDirection: [], spamCount: 1 }) });
    if (url === "/api/classification-suggestions") return Promise.resolve({ ok: true, json: async () => ({ suggestions: [] }) });
    if (url === "/api/priority-rules") {
      return Promise.resolve({ ok: true, json: async () => ({ schema_version: 1, revision: 1, updated_at: "2026-08-31T09:00:00+08:00", rules: [] }) });
    }
    if (url === "/api/protected-recipients") {
      return Promise.resolve({ ok: true, json: async () => ({ available: true, policy_version: "1.0.0", entries: [], history: [] }) });
    }
    if (url === "/api/status") return Promise.resolve({ ok: true, json: async () => ({ overall: "healthy", components: [], data_flows: [] }) });
    if (url === "/api/jobs") return Promise.resolve({ ok: true, json: async () => ({ current: null, history: [] }) });
    if (url.startsWith("/api/emails?")) return Promise.resolve({ ok: true, json: async () => ({ count: 0, total: 0, page: 1, pageCount: 1, limit: 100, results: [] }) });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/?view=mail&folder=inbound&triage=spam");

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  await act(async () => {
    root?.render(<App />);
    await flush();
  });

  // Spam -> Settings -> Return restores spam triageFilter
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')?.click();
    await flush();
  });
  expect(container.querySelector('[data-testid="settings-back-btn"]')?.textContent).toContain("返回垃圾邮件");
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="settings-back-btn"]')?.click();
    await flush();
  });
  expect(window.location.search).toContain("triage=spam");

  // Enter Settings -> rules/priority, make dirty, press Cmd+, -> must NOT open leave modal
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="settings-tab-rules"]')?.click();
    await flush();
  });
  const addSenderBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes("新增发件人规则"),
  );
  await act(async () => {
    addSenderBtn?.click();
    await flush();
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    await flush();
  });
  expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  expect(container.textContent).not.toContain("放弃更改并离开");

  // Discard draft via switching to protected, then popstate to ?view=settings&section=rules resets to priority
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="settings-rules-tab-protected"]')?.click();
    await flush();
  });
  const confirmDiscard = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes("放弃") || b.textContent?.includes("离开"),
  );
  await act(async () => {
    confirmDiscard?.click();
    await flush();
  });
  expect(container.querySelector('[data-testid="settings-rules-tab-protected"]')?.getAttribute("aria-selected")).toBe("true");

  await act(async () => {
    window.history.pushState(null, "", "/?view=settings&section=rules");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await flush();
  });
  expect(container.querySelector('[data-testid="settings-rules-tab-priority"]')?.getAttribute("aria-selected")).toBe("true");

  // Sticky focus=activity clears when navigating via sidebar gear -> general -> account tab
  await act(async () => {
    window.history.pushState(null, "", "/?view=settings&section=account&focus=activity");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await flush();
  });
  expect(window.location.search).toContain("focus=activity");
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')?.click();
    await flush();
  });
  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-testid="settings-tab-account"]')?.click();
    await flush();
  });
  expect(window.location.search).toContain("section=account");
  expect(window.location.search).not.toContain("focus=activity");
});




