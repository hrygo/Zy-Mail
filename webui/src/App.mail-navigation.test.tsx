import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { ONBOARDING_STORAGE_KEY } from "./components/OnboardingModal";
import { NAVIGATION_STORAGE_KEY } from "./navigation";

const state = vi.hoisted(() => ({
  guard: null as (() => Promise<boolean>) | null,
  mounts: 0,
  query: "项目进展",
  composeSession: null as any,
  delivery: null as any,
  useRealMailDetail: false,
}));

// These integration tests exercise the real App/Sidebar navigation. Editors use
// deferred guards so no mailbox, service, real browser store or user data is touched.
vi.mock("./components/ComposeMailView", async () => {
  const { useEffect, useState } = await import("react");
  return {
    ComposeMailView: ({ composeId, launch, onNavigationGuardChange, onSessionChange, onDeliverySettled, onViewSent, onExit }: any) => {
      const [instance] = useState(() => ++state.mounts);
      useEffect(() => {
        onNavigationGuardChange?.(() => state.guard?.() ?? Promise.resolve(true));
        return () => onNavigationGuardChange?.(null);
      }, [onNavigationGuardChange]);
      return <div data-testid="navigation-compose" data-compose-id={composeId || ""} data-fresh={String(Boolean(launch?.fresh))} data-mode={launch?.mode} data-instance={instance}>
        写邮件
        <button data-testid="compose-exit" onClick={onExit}>返回来源</button>
        <button data-testid="compose-saved" onClick={() => onSessionChange?.(state.composeSession)}>完成保存</button>
        <button data-testid="compose-delivered" onClick={() => onDeliverySettled?.(state.delivery)}>收到投递回执</button>
        <button data-testid="compose-view-sent" onClick={() => onViewSent?.(state.composeSession)}>查看本次投递</button>
      </div>;
    },
  };
});

vi.mock("./components/MailDraftsPanel", async () => {
  const { useEffect } = await import("react");
  return {
    MailDraftsPanel: ({ onOpenCompose, onNavigationGuardChange, initialState, onStateChange }: any) => {
      useEffect(() => {
        onNavigationGuardChange?.(() => state.guard?.() ?? Promise.resolve(true));
        return () => onNavigationGuardChange?.(null);
      }, [onNavigationGuardChange]);
      return <div data-testid="navigation-drafts" data-state={JSON.stringify(initialState)}>
        <button data-testid="resume-reply" onClick={() => onOpenCompose({ mode: "new" }, "hc_reply_exact")}>继续回复草稿</button>
        <button data-testid="new-mail" onClick={() => onOpenCompose({ mode: "new" })}>新建邮件</button>
        <button data-testid="draft-snapshot" onClick={() => onStateChange?.({ filter: "personal", page: 2, limit: 20, selectedId: null, selectedPersonalId: "hc_reply_exact", activeTab: "review", approvalRequestId: null })}>保存列表位置</button>
      </div>;
    },
  };
});

vi.mock("./components/Header", () => ({
  Header: ({ search, onOpenJobs, onOpenUpdate }: any) => <header>
    <button data-testid="header-search" onClick={() => search.onSubmit(state.query, "all")}>提交全局搜索</button>
    <button data-testid="header-focus-search" onClick={search.onFocus}>聚焦全局搜索</button>
    <button data-testid="header-jobs" onClick={onOpenJobs}>打开同步记录</button>
    <button data-testid="header-update" onClick={onOpenUpdate}>软件更新</button>
  </header>,
}));

vi.mock("./components/SearchView", () => ({
  SearchView: ({ context, originLabel, onExitSearch, onOpenHumanCompose }: any) => <div data-testid="navigation-search" data-query={context.query}>
    <button data-testid="search-exit" onClick={onExitSearch}>{originLabel}</button>
    <button data-testid="search-reply" onClick={() => onOpenHumanCompose({ mode: "reply", sourceEmailId: 42 })}>回复搜索邮件</button>
  </div>,
}));

vi.mock("./components/MailDetail", async (importOriginal) => {
  const { MailDetail } = await importOriginal<typeof import("./components/MailDetail")>();
  return {
    MailDetail: (props: ComponentProps<typeof MailDetail>) => state.useRealMailDetail ? <MailDetail {...props} /> : (
      <div data-testid="navigation-detail" data-mail-id={props.id}>
        <button data-testid="detail-reply" onClick={() => props.onOpenHumanCompose?.({ mode: "reply", sourceEmailId: props.id })}>回复当前邮件</button>
      </div>
    ),
  };
});

vi.mock("./components/TodayPanel", () => ({
  TodayPanel: ({ initialViewState, onViewStateChange, onOpenHumanCompose, version }: any) => <div data-testid="navigation-today" data-state={JSON.stringify(initialViewState)} data-version={version}>
    <button data-testid="today-snapshot" onClick={() => onViewStateChange?.({ tracking: false, selectedKey: "mail:42", reading: true, filterCategory: "all", listScrollTop: 360, detailScrollTop: 180, loadedCounts: { today: 40, review: 20, tracking: 0 } })}>保留今日阅读位置</button>
    <button data-testid="today-reply" onClick={() => onOpenHumanCompose({ mode: "reply", sourceEmailId: 42 })}>回复今日邮件</button>
  </div>,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const storageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  window.history.replaceState(null, "", "/");
  state.guard = vi.fn().mockResolvedValue(true);
  state.mounts = 0;
  state.query = "项目进展";
  state.composeSession = { compose_id: "hc_current", status: "editing", sent_api_mid: null, intent: { mode: "new" } };
  state.delivery = null;
  state.useRealMailDetail = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/health") return { ok: true, json: async () => ({ status: "ok", service: "zy-mail-webui" }) };
    if (url === "/api/dashboard") return { ok: true, json: async () => ({ total: 0, byDirection: [] }) };
    if (url === "/api/update/status") return { ok: true, json: async () => ({ status: "up_to_date", current_version: "1.20.1" }) };
    return { ok: true, json: async () => ({ running: null, suggestions: [], items: [], results: [], total: 0, pageCount: 1 }) };
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (storageDescriptor) Object.defineProperty(window, "localStorage", storageDescriptor);
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function mount(initialView: "compose" | "mail-drafts" | "mail" | "today" = "compose") {
  await act(async () => { root.render(<App initialView={initialView} />); });
}

function sidebar(label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>(".workspace-sidebar button"))
    .find((item) => item.textContent?.trim() === label);
  if (!button) throw new Error(`Missing sidebar action: ${label}`);
  return button;
}

async function clickTestId(id: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  if (!button) throw new Error(`Missing action: ${id}`);
  await act(() => button.click());
}

test("sidebar waits for the editor save and ignores a second navigation while waiting", async () => {
  let resolve!: (allowed: boolean) => void;
  state.guard = vi.fn(() => new Promise<boolean>((done) => { resolve = done; }));
  await mount();
  await act(() => sidebar("草稿箱").click());
  await clickTestId("header-jobs");
  expect(state.guard).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
  await act(async () => { resolve(true); });
  expect(container.querySelector('[data-testid="navigation-drafts"]')).not.toBeNull();
  expect(window.location.search).toContain("view=mail-drafts");
});

test("rejected save keeps both sidebar and header-search navigation in the editor", async () => {
  state.guard = vi.fn().mockResolvedValue(false);
  await mount();
  await act(() => sidebar("草稿箱").click());
  await clickTestId("header-search");
  expect(state.guard).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
  expect(window.location.search).toContain("view=compose");
  expect(window.location.search).not.toContain("view=search");
});

test("rejected browser-history navigation restores the editor URL", async () => {
  state.guard = vi.fn().mockResolvedValue(false);
  await mount();
  const editorUrl = window.location.href;
  await act(async () => {
    window.history.pushState(null, "", "/?view=mail&folder=outbound");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
  expect(window.location.href).toBe(editorUrl);
});

test("explicit new mail starts a fresh editor, including repeated new actions", async () => {
  await mount();
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')?.dataset.fresh).toBe("false");
  await act(() => sidebar("新建一封").click());
  const firstNew = container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')!;
  expect(firstNew.dataset.fresh).toBe("true");
  const firstInstance = firstNew.dataset.instance;
  await act(() => sidebar("新建一封").click());
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')?.dataset.instance).not.toBe(firstInstance);
});

test("resume passes the exact compose ID instead of relying on a storage pointer", async () => {
  localStorage.setItem("zymail.compose_id", "hc_unrelated");
  await mount("mail-drafts");
  await clickTestId("resume-reply");
  const compose = container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')!;
  expect(compose.dataset.composeId).toBe("hc_reply_exact");
  expect(compose.dataset.fresh).toBe("false");
});

test("the compose editor can reject global navigation while changes are unsaved", async () => {
  state.guard = vi.fn().mockResolvedValue(false);
  await mount("compose");
  await act(() => sidebar("收件箱").click());
  await clickTestId("header-search");
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
});

test("draft list state survives compose and repeated new mail keeps the original return destination", async () => {
  await mount("mail-drafts");
  await clickTestId("draft-snapshot");
  await clickTestId("resume-reply");
  await act(() => sidebar("新建一封").click());
  await clickTestId("compose-exit");
  const restored = JSON.parse(container.querySelector<HTMLElement>('[data-testid="navigation-drafts"]')!.dataset.state!);
  expect(restored).toMatchObject({ filter: "personal", page: 2, selectedPersonalId: "hc_reply_exact" });
});

test("search returns to the exact saved compose session and retains its original draft-list origin", async () => {
  await mount("mail-drafts");
  await clickTestId("new-mail");
  await clickTestId("compose-saved");
  await clickTestId("header-search");
  expect(container.querySelector('[data-testid="search-exit"]')?.textContent).toBe("返回写邮件");
  await clickTestId("search-exit");
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')?.dataset.composeId).toBe("hc_current");
  await clickTestId("compose-exit");
  expect(container.querySelector('[data-testid="navigation-drafts"]')).not.toBeNull();
});

test.each(["resumed", "reply"])("an internal fresh compose replaces the stale %s identity when returning from search", async (origin) => {
  await mount(origin === "resumed" ? "mail-drafts" : "mail");
  if (origin === "resumed") await clickTestId("resume-reply");
  else {
    await clickTestId("header-search");
    await clickTestId("search-reply");
  }
  state.composeSession = { compose_id: "", status: "editing", sent_api_mid: null, intent: { mode: "new" } };
  await clickTestId("compose-saved");
  await clickTestId("header-search");
  await clickTestId("search-exit");
  const compose = container.querySelector<HTMLElement>('[data-testid="navigation-compose"]')!;
  expect(compose.dataset.composeId).toBe("");
  expect(compose.dataset.mode).toBe("new");
  expect(compose.dataset.fresh).toBe("true");
});

test("an explicit new approval deep link takes precedence over a saved draft-list snapshot", async () => {
  await mount("mail-drafts");
  await clickTestId("draft-snapshot");
  await act(async () => {
    window.history.pushState(null, "", "/?mail_draft_id=proposal_new&mail_approval_request_id=request_new");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-drafts"]')?.dataset.state).toBe("null");
  expect(window.location.search).toContain("mail_draft_id=proposal_new");
});

test("nested search from a reply restores the original search query on final return", async () => {
  await mount("mail");
  state.query = "第一组搜索";
  await clickTestId("header-search");
  await clickTestId("search-reply");
  await clickTestId("compose-saved");
  state.query = "第二组搜索";
  await clickTestId("header-search");
  await clickTestId("search-exit");
  await clickTestId("compose-exit");
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-search"]')?.dataset.query).toBe("第一组搜索");
  expect(container.querySelector('[data-testid="search-exit"]')?.textContent).toBe("返回收件箱");
});

test("focusing search preserves the selected source and search exit restores it", async () => {
  window.history.replaceState(null, "", "/?view=mail&mail_id=42");
  await mount("today");
  await clickTestId("header-focus-search");
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-detail"]')?.dataset.mailId).toBe("42");
  await clickTestId("header-search");
  await clickTestId("search-exit");
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-detail"]')?.dataset.mailId).toBe("42");
});

test("opens history samples without marking read and restores automatic read on ordinary navigation", async () => {
  state.useRealMailDetail = true;
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  let isRead = 0;
  vi.mocked(fetch).mockImplementation(async (...args) => {
    if (args[0] === "/api/emails/42") return {
      ok: true,
      json: async () => ({ email: { id: 42, subject: "未读重算样例", date: "2026-08-10", direction: "inbound", is_read: isRead } }),
    } as Response;
    if (args[0] === "/api/emails/42/read") {
      isRead = JSON.parse(String(args[1]?.body)).is_read;
      return { ok: true, json: async () => ({ success: true, id: 42, is_read: isRead }) } as Response;
    }
    return originalFetch(...args);
  });
  const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/emails/42/read");

  window.history.replaceState(null, "", "/?view=mail&mail_id=42&history_sample=1");
  await mount("today");
  expect(container.textContent).toContain("未读重算样例");
  expect(reads()).toHaveLength(0);
  expect(window.location.search).toContain("history_sample=1");
  expect(localStorage.getItem(NAVIGATION_STORAGE_KEY)).toBeNull();

  await act(() => container.querySelector<HTMLButtonElement>(".mail-detail__overflow-trigger")!.click());
  const markReadBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".mail-detail__overflow-menu button"))
    .find((btn) => btn.textContent?.includes("标为已读"));
  await act(() => markReadBtn!.click());
  expect(isRead).toBe(1);
  await act(() => container.querySelector<HTMLButtonElement>(".mail-detail__overflow-trigger")!.click());
  const markUnreadBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".mail-detail__overflow-menu button"))
    .find((btn) => btn.textContent?.includes("标为未读"));
  await act(() => markUnreadBtn!.click());
  expect(isRead).toBe(0);

  await act(async () => {
    window.history.pushState(null, "", "/?view=mail&mail_id=42");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(reads()).toHaveLength(3);
  expect(reads()[2][1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ is_read: 1 }) });
});

test("mailbox page and scroll position survive replying and returning", async () => {
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (...args) => String(args[0]).startsWith("/api/emails?")
    ? { ok: true, json: async () => ({ results: [], total: 300, pageCount: 3 }) } as Response
    : originalFetch(...args));
  window.history.replaceState(null, "", "/?view=mail&mail_id=42");
  await mount("today");
  await act(() => container.querySelector<HTMLButtonElement>('[aria-label="下一页"]')!.click());
  const list = container.querySelector<HTMLDivElement>(".mailbox-list-scroll")!;
  await act(() => { list.scrollTop = 280; list.dispatchEvent(new Event("scroll")); });
  await clickTestId("detail-reply");
  await clickTestId("compose-exit");
  expect(container.querySelector<HTMLInputElement>('[aria-label="跳转页码"]')?.value).toBe("2");
  expect(container.querySelector<HTMLDivElement>(".mailbox-list-scroll")?.scrollTop).toBe(280);
});

test("Today context returns intact and accepted delivery refreshes its authoritative data", async () => {
  await mount("today");
  await clickTestId("today-snapshot");
  await clickTestId("today-reply");
  const dashboardReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/dashboard").length;
  const before = dashboardReads();
  state.delivery = { status: "failed_before_accept" };
  await clickTestId("compose-delivered");
  expect(dashboardReads()).toBe(before);
  state.delivery = { status: "sent_unverified", server_accepted: true };
  await clickTestId("compose-delivered");
  expect(dashboardReads()).toBe(before + 1);
  await clickTestId("compose-exit");
  const today = container.querySelector<HTMLElement>('[data-testid="navigation-today"]')!;
  expect(today.dataset.version).toBe("1");
  expect(JSON.parse(today.dataset.state!)).toMatchObject({ selectedKey: "mail:42", reading: true, listScrollTop: 360 });
});

test("view sent resolves this delivery by its opaque API id and opens that exact message", async () => {
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (...args) => String(args[0]).startsWith("/api/emails/by-mid/")
    ? { ok: true, json: async () => ({ id: 901 }) } as Response
    : originalFetch(...args));
  await mount();
  state.composeSession = { compose_id: "hc_current", status: "sent_verified", sent_api_mid: "sent/+?=" };
  await clickTestId("compose-view-sent");
  expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/emails/by-mid/sent%2F%2B%3F%3D")).toBe(true);
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-detail"]')?.dataset.mailId).toBe("901");
  expect(window.location.search).toContain("folder=outbound");
  expect(container.querySelector(".mail-journey-notice")).toBeNull();
});

test("missing local sent mail offers sync and read-only lookup retry without resending", async () => {
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  let lookups = 0;
  vi.mocked(fetch).mockImplementation(async (...args) => {
    if (String(args[0]).startsWith("/api/emails/by-mid/")) {
      lookups += 1;
      return { ok: lookups > 1, status: lookups > 1 ? 200 : 404, json: async () => lookups > 1 ? { id: 902 } : { message: "not synced" } } as Response;
    }
    return originalFetch(...args);
  });
  await mount();
  state.composeSession = { compose_id: "hc_current", status: "sent_unverified", sent_api_mid: "accepted-id" };
  await clickTestId("compose-view-sent");
  expect(container.querySelector(".mail-journey-notice")?.textContent).toContain("无需再次发送");
  const retry = Array.from(container.querySelectorAll<HTMLButtonElement>(".mail-journey-notice button")).find((button) => button.textContent === "重试定位")!;
  await act(() => retry.click());
  expect(lookups).toBe(2);
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-detail"]')?.dataset.mailId).toBe("902");
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/sends"))).toBe(false);
});

test("a late sent lookup cannot replace a newer browser-history selection", async () => {
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  let resolve!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation(async (...args) => String(args[0]).startsWith("/api/emails/by-mid/")
    ? new Promise<Response>((done) => { resolve = done; })
    : originalFetch(...args));
  await mount();
  state.composeSession = { compose_id: "hc_current", status: "sent_verified", sent_api_mid: "delayed-id" };
  await clickTestId("compose-view-sent");
  expect(container.querySelector(".mail-journey-notice")?.getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    window.history.pushState(null, "", "/?view=mail&folder=outbound&mail_id=777");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await act(async () => { resolve({ ok: true, json: async () => ({ id: 901 }) } as Response); });
  expect(container.querySelector<HTMLElement>('[data-testid="navigation-detail"]')?.dataset.mailId).toBe("777");
  expect(container.querySelector(".mail-journey-notice")).toBeNull();
});

test("an unsaved drafts edit keeps the compose handoff inside the drafts view", async () => {
  state.guard = vi.fn().mockResolvedValue(false);
  await mount("mail-drafts");
  await clickTestId("resume-reply");
  expect(container.querySelector('[data-testid="navigation-drafts"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="navigation-compose"]')).toBeNull();
});

test("a navigation the guard cannot confirm explains itself instead of doing nothing", async () => {
  state.guard = vi.fn().mockRejectedValue(new Error("save state unavailable"));
  await mount("compose");
  await act(() => sidebar("收件箱").click());
  const notice = container.querySelector('[data-testid="navigation-error"]');
  expect(notice).not.toBeNull();
  expect(notice?.textContent).toContain("暂时无法确认草稿是否已保存");
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
});

test("a second navigation while the first is still waiting is reported", async () => {
  state.guard = vi.fn(() => new Promise<boolean>(() => {}));
  await mount("compose");
  await act(() => sidebar("收件箱").click());
  await clickTestId("header-search");
  const notice = container.querySelector('[data-testid="navigation-error"]');
  expect(notice?.textContent).toContain("上一步导航尚未完成");
  expect(container.querySelector('[data-testid="navigation-compose"]')).not.toBeNull();
});

test("an unsaved drafts edit blocks update reload and dismisses the update dialog", async () => {
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === "/api/update/status") {
      return {
        ok: true,
        json: async () => ({
          status: "up_to_date",
          current_version: "1.99.0",
          candidate: null,
          previous_candidate: null,
          last_success_at: "2026-11-22T00:00:00.000Z",
          error: null,
          apply: {
            candidate_id: "a".repeat(64),
            target_version: "1.99.0",
            state: "ready",
            phase: "ready",
            message: "新版本已就绪",
            started_at: "2026-11-22T00:00:00.000Z",
            updated_at: "2026-11-22T00:01:00.000Z",
            error_code: null,
            job_id: "up_draft_guard",
            resume_available: false,
          },
        }),
      } as Response;
    }
    return originalFetch(url, init);
  });
  const reloadSpy = vi.fn();
  const originalLocation = window.location;
  vi.stubGlobal("location", {
    href: originalLocation.href,
    origin: originalLocation.origin,
    pathname: originalLocation.pathname,
    search: originalLocation.search,
    hash: originalLocation.hash,
    reload: reloadSpy,
  });

  state.guard = vi.fn().mockResolvedValue(false);
  await mount("mail-drafts");
  await clickTestId("header-update");
  await act(async () => { await vi.dynamicImportSettled(); });
  const dialog = container.querySelector<HTMLDialogElement>("dialog.software-update");
  expect(dialog).not.toBeNull();
  const reloadBtn = Array.from(dialog!.querySelectorAll("button")).find((btn) => btn.textContent === "刷新工作台");
  expect(reloadBtn).toBeDefined();
  await act(async () => reloadBtn?.click());

  expect(state.guard).toHaveBeenCalledTimes(1);
  expect(reloadSpy).not.toHaveBeenCalled();
  expect(container.querySelector("dialog.software-update")).toBeNull();
  expect(container.querySelector('[data-testid="navigation-drafts"]')).not.toBeNull();
});
