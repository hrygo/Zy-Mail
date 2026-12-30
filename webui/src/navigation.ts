import { MailDetailTab } from "./types";
import { PrimaryAppView, resolveWorkspaceEntry } from "./workspace/state";

export const NAVIGATION_STORAGE_KEY = "zymail_navigation_state";

export type PersistedNavigation = {
  view: PrimaryAppView;
  folder?: "inbound" | "outbound";
  triageFilter?: "spam";
  mailId?: number | null;
  threadAnchorId?: number | null;
  mailTab?: MailDetailTab;
  historySample?: boolean;
  knowledgeEntryId?: string | null;
  actionSourceEmailId?: number | null;
  mailDraftId?: string | null;
};

const VALID_VIEWS = new Set<PrimaryAppView>([
  "today",
  "mail",
  "compose",
  "search",
  "mail-drafts",
  "actions",
  "jobs",
  "priority-rules",
  "protected-recipients",
  "service-status",
  "knowledge-workbench",
  "settings",
]);

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted or opaque origin
  }
  return null;
}

export function parseNavigationFromUrl(): PersistedNavigation | null {
  if (typeof window === "undefined" || !window.location) return null;
  try {
    const searchParams = new URLSearchParams(window.location.search || "");

    // Check approval deep link first
    const approvalDraftId = searchParams.get("mail_draft_id");
    if (approvalDraftId) {
      return {
        view: "mail-drafts",
        mailDraftId: approvalDraftId,
      };
    }

    // Check query param "view"
    let rawView = searchParams.get("view");

    // Fallback: check hash (e.g. #/knowledge-workbench or #view=...)
    if (!rawView && window.location.hash) {
      const hash = window.location.hash.replace(/^#\/?/, "");
      if (hash.includes("=")) {
        const hashParams = new URLSearchParams(hash);
        rawView = hashParams.get("view");
      } else {
        const parts = hash.split("/");
        if (parts[0] && VALID_VIEWS.has(parts[0] as PrimaryAppView)) {
          rawView = parts[0];
        }
      }
    }

    if (!rawView || !VALID_VIEWS.has(rawView as PrimaryAppView)) {
      return null;
    }

    const view = rawView as PrimaryAppView;
    const folder = searchParams.get("folder") === "outbound" ? "outbound" : "inbound";
    const isSpamRoute = view === "mail" && folder !== "outbound" && searchParams.get("triage") === "spam";
    const mailIdStr = searchParams.get("mail_id");
    const mailId = mailIdStr && /^\d+$/.test(mailIdStr) ? Number(mailIdStr) : null;
    const threadIdStr = searchParams.get("thread_id") || searchParams.get("anchor_id");
    const threadAnchorId = threadIdStr && /^\d+$/.test(threadIdStr) ? Number(threadIdStr) : null;
    const knowledgeEntryId = searchParams.get("entry") || searchParams.get("knowledge_id") || null;
    const actionSourceStr = searchParams.get("source_id") || searchParams.get("action_source_id");
    const actionSourceEmailId = actionSourceStr && /^\d+$/.test(actionSourceStr) ? Number(actionSourceStr) : null;
    const mailDraftId = searchParams.get("draft_id") || null;

    return {
      view,
      folder,
      ...(isSpamRoute ? { triageFilter: "spam" as const } : {}),
      mailId,
      threadAnchorId,
      ...(view === "mail" && mailId && searchParams.get("history_sample") === "1" ? { historySample: true } : {}),
      knowledgeEntryId,
      actionSourceEmailId,
      mailDraftId,
    };
  } catch {
    return null;
  }
}

export function parseNavigationFromStorage(): PersistedNavigation | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(NAVIGATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && VALID_VIEWS.has(parsed.view)) {
      const folder = parsed.folder === "outbound" ? "outbound" : "inbound";
      const isSpamStored = parsed.view === "mail" && folder !== "outbound" && parsed.triageFilter === "spam";
      return {
        view: parsed.view,
        folder,
        ...(isSpamStored ? { triageFilter: "spam" as const } : {}),
        mailId: typeof parsed.mailId === "number" ? parsed.mailId : null,
        threadAnchorId: typeof parsed.threadAnchorId === "number" ? parsed.threadAnchorId : null,
        knowledgeEntryId: typeof parsed.knowledgeEntryId === "string" ? parsed.knowledgeEntryId : null,
        actionSourceEmailId: typeof parsed.actionSourceEmailId === "number" ? parsed.actionSourceEmailId : null,
        mailDraftId: typeof parsed.mailDraftId === "string" ? parsed.mailDraftId : null,
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export function getInitialNavigation(explicitInitialView?: string): PersistedNavigation {
  // If an explicit view other than the default "today" is provided in props (e.g. in tests), honor it
  if (explicitInitialView && explicitInitialView !== "today") {
    const resolved = resolveWorkspaceEntry(explicitInitialView as any);
    return { view: resolved.app_view };
  }

  // 1. Try URL parameters first
  const fromUrl = parseNavigationFromUrl();
  if (fromUrl) return fromUrl;

  // 2. Try localStorage persistence
  const fromStorage = parseNavigationFromStorage();
  if (fromStorage) return fromStorage;

  // 3. Fallback to today
  return { view: "today" };
}

export function saveNavigationState(state: PersistedNavigation, options: { mode?: "replace" | "push" } = {}): void {
  // 1. Persist the workspace's default navigation. History samples stay in their own URLs.
  const storage = getStorage();
  if (storage && !state.historySample) {
    try {
      storage.setItem(NAVIGATION_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore quota errors
    }
  }

  // 2. Sync to browser URL without reloading
  if (typeof window !== "undefined" && window.location && window.history && typeof window.history.replaceState === "function") {
    try {
      const currentParams = new URLSearchParams(window.location.search || "");

      // Retain approval deep-link query, embed mode & Today sub-tab if present
      const approvalDraftId = currentParams.get("mail_draft_id");
      const approvalRequestId = currentParams.get("mail_approval_request_id");
      const embedParam = currentParams.get("embed");
      const todayTabParam = currentParams.get("today");

      const params = new URLSearchParams();
      if (embedParam) params.set("embed", embedParam);
      if (approvalDraftId) params.set("mail_draft_id", approvalDraftId);
      if (approvalRequestId) params.set("mail_approval_request_id", approvalRequestId);

      if (state.view !== "today") {
        params.set("view", state.view);
      } else if (todayTabParam === "waiting" || todayTabParam === "tracking") {
        params.set("today", todayTabParam);
      }

      if (state.view === "knowledge-workbench" && state.knowledgeEntryId) {
        params.set("entry", state.knowledgeEntryId);
      } else if (state.view === "mail") {
        if (state.folder) params.set("folder", state.folder);
        if (state.folder !== "outbound" && state.triageFilter === "spam") {
          params.set("triage", "spam");
        }
        if (state.mailId) {
          params.set("mail_id", String(state.mailId));
          if (state.historySample) params.set("history_sample", "1");
        }
        if (state.threadAnchorId) params.set("anchor_id", String(state.threadAnchorId));
      } else if (state.view === "actions" && state.actionSourceEmailId) {
        params.set("source_id", String(state.actionSourceEmailId));
      } else if (state.view === "mail-drafts" && state.mailDraftId) {
        params.set("draft_id", state.mailDraftId);
      }

      const queryString = params.toString();
      const pathname = window.location.pathname || "/";
      const nextUrl = queryString ? `${pathname}?${queryString}` : pathname;
      if (nextUrl !== `${pathname}${window.location.search || ""}`) {
        if (options.mode === "push" && typeof window.history.pushState === "function") {
          window.history.pushState(null, "", nextUrl);
        } else {
          window.history.replaceState(null, "", nextUrl);
        }
      }
    } catch {
      // Ignore history API errors
    }
  }
}
