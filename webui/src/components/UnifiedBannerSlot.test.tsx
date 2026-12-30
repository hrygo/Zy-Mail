import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedBannerSlot, type UnifiedBannerSlotProps } from "./UnifiedBannerSlot";
import type { ClassificationSuggestion } from "../types";
import type { HumanComposeSession } from "../workspace/types";

let mockDesktopBannerActive = false;

vi.mock("./StandaloneDesktopStatusBanner", () => ({
  StandaloneDesktopStatusBanner: ({ onActiveChange }: { onActiveChange?: (active: boolean) => void }) => {
    useEffect(() => {
      onActiveChange?.(mockDesktopBannerActive);
    }, [onActiveChange]);
    return mockDesktopBannerActive ? <div data-testid="mock-p1-banner">P1 Desktop Banner</div> : null;
  },
}));

const SAMPLE_SESSION: HumanComposeSession = {
  schema_version: 1,
  compose_id: "session-1",
  version: 1,
  status: "sent_verified",
  from: { name: "我", email: "me@example.com" },
  to: ["alice@example.com"],
  cc: [],
  bcc: [],
  subject: "周报确认",
  html_body: "<p>请查收</p>",
  text_body: "请查收",
  content_hash: "hash-1",
  intent: { mode: "new", reply_scope: "sender", source: null },
  attachments: [],
  active_send_id: null,
  last_send_id: null,
  sent_api_mid: null,
  sent_rfc_message_id: null,
  last_error_code: null,
  last_error_at: null,
  created_at: "2026-12-27T09:50:00Z",
  updated_at: "2026-12-27T10:00:00Z",
  sent_at: "2026-12-27T10:00:00Z",
  discarded_at: null,
};

const SAMPLE_SUGGESTIONS: ClassificationSuggestion[] = [
  {
    id: 1,
    type: "sender",
    pattern: "boss@example.com",
    proposed_level: "P0",
    evidence_count: 3,
    status: "pending",
    created_at: "2026-12-27T09:00:00Z",
  },
  {
    id: 2,
    type: "sender",
    pattern: "ops@example.com",
    proposed_level: "P1",
    evidence_count: 2,
    status: "pending",
    created_at: "2026-12-27T09:30:00Z",
  },
];

function makeProps(overrides: Partial<UnifiedBannerSlotProps> = {}): UnifiedBannerSlotProps {
  return {
    navigationError: null,
    onDismissNavigationError: vi.fn(),
    sentLookup: null,
    showSentLookup: false,
    syncRunning: false,
    onSyncSent: vi.fn(),
    onRetrySentLookup: vi.fn(),
    onDismissSentLookup: vi.fn(),
    suggestions: [],
    onAcceptSuggestion: vi.fn(),
    onRejectSuggestion: vi.fn(),
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  mockDesktopBannerActive = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("UnifiedBannerSlot", () => {
  it("renders only P2 when P2, P3, and P4 are all active, with a +2 queue badge, and cascades on dismiss", async () => {
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            navigationError: "目标邮件不存在",
            sentLookup: { session: SAMPLE_SESSION, loading: false },
            showSentLookup: true,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="navigation-error"]')).not.toBeNull();
    expect(container.textContent).not.toContain("暂时无法定位到已发送邮件");
    expect(container.querySelector('[data-testid="suggestions-summary-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+2");

    // Dismissing P2 falls through to P3 with +1 queue badge
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            navigationError: null,
            sentLookup: { session: SAMPLE_SESSION, loading: false },
            showSentLookup: true,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="navigation-error"]')).toBeNull();
    expect(container.textContent).toContain("暂时无法定位到已发送邮件");
    expect(container.querySelector('[data-testid="suggestions-summary-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+1");

    // Dismissing P3 falls through to P4 with no queue badge
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            navigationError: null,
            sentLookup: null,
            showSentLookup: true,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="suggestions-summary-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')).toBeNull();
  });

  it("suppresses P2–P4 when P1 desktop status banner is active", async () => {
    mockDesktopBannerActive = true;
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            navigationError: "导航失败",
            sentLookup: { session: SAMPLE_SESSION, loading: false },
            showSentLookup: true,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="mock-p1-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="navigation-error"]')).toBeNull();
    expect(container.textContent).not.toContain("暂时无法定位到已发送邮件");
    expect(container.querySelector('[data-testid="suggestions-summary-banner"]')).toBeNull();
  });

  it("opens SideDrawer from P4 aggregated banner and invokes accept/reject callbacks", async () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            suggestions: SAMPLE_SUGGESTIONS,
            onAcceptSuggestion: onAccept,
            onRejectSuggestion: onReject,
          })}
        />,
      );
    });

    const summaryBanner = container.querySelector('[data-testid="suggestions-summary-banner"]');
    expect(summaryBanner?.textContent).toContain("2 条");

    const openBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "查看全部");
    expect(openBtn).toBeDefined();
    await act(async () => {
      openBtn?.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("boss@example.com");
    expect(dialog?.textContent).toContain("ops@example.com");
    expect(dialog?.textContent).toContain("紧急");
    expect(dialog?.textContent).toContain("重要");
    expect(dialog?.textContent ?? "").not.toMatch(/\bP[012]\b/);

    const acceptButtons = Array.from(dialog?.querySelectorAll("button") ?? []).filter((b) =>
      b.textContent?.includes("采纳规则"),
    );
    const rejectButtons = Array.from(dialog?.querySelectorAll("button") ?? []).filter((b) =>
      b.textContent?.trim() === "忽略",
    );
    expect(acceptButtons).toHaveLength(2);
    expect(rejectButtons).toHaveLength(2);

    await act(async () => {
      acceptButtons[0]?.click();
    });
    expect(onAccept).toHaveBeenCalledWith(SAMPLE_SUGGESTIONS[0]);

    await act(async () => {
      rejectButtons[1]?.click();
    });
    expect(onReject).toHaveBeenCalledWith(SAMPLE_SUGGESTIONS[1]);
  });

  it("arbitrates unverified deliveries and failed jobs above sentLookup/suggestions with queue count", async () => {
    const onNavigateUnverified = vi.fn();
    const onOpenFailedJobs = vi.fn();
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            unverifiedDeliveriesCount: 2,
            unverifiedTarget: "done",
            onNavigateUnverifiedDeliveries: onNavigateUnverified,
            failedJobsCount: 1,
            onOpenFailedJobs,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    const unverifiedBanner = container.querySelector('[data-testid="unverified-deliveries-banner"]');
    expect(unverifiedBanner).not.toBeNull();
    expect(unverifiedBanner?.textContent).toContain("投递待核验/失败 2 封");
    expect(unverifiedBanner?.textContent).toContain("绝不自动重发");
    expect(container.querySelector('[data-testid="failed-jobs-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+2");

    const verifyBtn = Array.from(unverifiedBanner?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("前往核验"),
    );
    await act(async () => verifyBtn?.click());
    expect(onNavigateUnverified).toHaveBeenCalledWith("done");

    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            unverifiedDeliveriesCount: 0,
            failedJobsCount: 3,
            onOpenFailedJobs,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    const failedBanner = container.querySelector('[data-testid="failed-jobs-banner"]');
    expect(failedBanner?.textContent).toContain("同步任务异常 3 次");
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+1");
    const statusBtn = Array.from(failedBanner?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("查看状态"),
    );
    await act(async () => statusBtn?.click());
    expect(onOpenFailedJobs).toHaveBeenCalledTimes(1);
  });

  it("renders session expired amber banner at P2.2 above unverified deliveries and suggestions", async () => {
    const onSessionRelogin = vi.fn();
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            sessionExpired: true,
            onSessionRelogin,
            unverifiedDeliveriesCount: 2,
            suggestions: SAMPLE_SUGGESTIONS,
          })}
        />,
      );
    });

    const banner = container.querySelector('[data-testid="session-expired-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Coremail 会话已过期 · 点击重新登录");
    expect(banner?.textContent).toContain("本地缓存仍可只读浏览");
    expect(container.querySelector('[data-testid="unverified-deliveries-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+2");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="session-expired-relogin-btn"]')?.click();
    });
    expect(onSessionRelogin).toHaveBeenCalledTimes(1);
  });

  it("keeps dismissible navigationError at P2 above sessionExpired with +1 queue badge", async () => {
    const onSessionRelogin = vi.fn();
    await act(async () => {
      root.render(
        <UnifiedBannerSlot
          {...makeProps({
            navigationError: "导航失败",
            sessionExpired: true,
            onSessionRelogin,
          })}
        />,
      );
    });

    expect(container.querySelector('[data-testid="navigation-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="session-expired-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="banner-queue-badge"]')?.textContent).toBe("+1");
  });
});
