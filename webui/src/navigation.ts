import { MailDetailTab } from "./types";
import {
  LegacySettingsView,
  PrimaryAppView,
  resolveWorkspaceEntry,
  SettingsRouteSection,
} from "./workspace/state";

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
  settingsSection?: SettingsRouteSection;
  settingsRulesTab?: "priority" | "protected";
  settingsAccountFocus?: "activity";
};

const VALID_VIEWS = new Set<PrimaryAppView>([
  "today",
  "mail",
  "compose",
  "search",
  "mail-drafts",
  "actions",
  "knowledge-workbench",
  "settings",
]);

const LEGACY_SETTINGS_VIEWS = new Set<LegacySettingsView>([
  "jobs",
  "priority-rules",
  "protected-recipients",
  "service-status",
]);

const VALID_SETTINGS_SECTIONS = new Set<SettingsRouteSection>([
  "general",
  "notifications",
  "account",
  "rules",
  "integration",
  "shortcuts",
]);

function normalizeSettingsFields(
  rawSection?: string | null,
  rawTab?: string | null,
  rawFocus?: string | null,
): Pick<PersistedNavigation, "settingsSection" | "settingsRulesTab" | "settingsAccountFocus"> {
  const settingsSection: SettingsRouteSection =
    rawSection && VALID_SETTINGS_SECTIONS.has(rawSection as SettingsRouteSection)
      ? (rawSection as SettingsRouteSection)
      : "general";
  const result: Pick<PersistedNavigation, "settingsSection" | "settingsRulesTab" | "settingsAccountFocus"> = {
    settingsSection,
  };
  if (settingsSection === "rules" && (rawTab === "priority" || rawTab === "protected")) {
    result.settingsRulesTab = rawTab;
  }
  if (settingsSection === "account" && rawFocus === "activity") {
    result.settingsAccountFocus = "activity";
  }
  return result;
}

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
    let hashParams: URLSearchParams | null = null;
    let hashView: string | null = null;

    if (window.location.hash) {
      const rawHash = window.location.hash.replace(/^#\/?/, "");
      const queryIndex = rawHash.indexOf("?");
      if (queryIndex >= 0) {
        const hashPath = rawHash.slice(0, queryIndex);
        const hashQuery = rawHash.slice(queryIndex + 1);
        hashParams = new URLSearchParams(hashQuery);
        const pathHead = hashPath.split("/")[0];
        if (
          pathHead
          && (VALID_VIEWS.has(pathHead as PrimaryAppView) || LEGACY_SETTINGS_VIEWS.has(pathHead as LegacySettingsView))
        ) {
          hashView = pathHead;
        } else {
          hashView = hashParams.get("view");
        }
      } else if (rawHash.includes("=")) {
        hashParams = new URLSearchParams(rawHash);
        hashView = hashParams.get("view");
      } else {
        const pathHead = rawHash.split("/")[0];
        if (
          pathHead
          && (VALID_VIEWS.has(pathHead as PrimaryAppView) || LEGACY_SETTINGS_VIEWS.has(pathHead as LegacySettingsView))
        ) {
          hashView = pathHead;
        }
      }
    }

    const getParam = (key: string): string | null => searchParams.get(key) ?? hashParams?.get(key) ?? null;

    // Check approval deep link first
    const approvalDraftId = getParam("mail_draft_id");
    if (approvalDraftId) {
      return {
        view: "mail-drafts",
        mailDraftId: approvalDraftId,
      };
    }

    // Check query param "view", falling back to hash route
    const rawView = searchParams.get("view") ?? hashView;
    if (!rawView) {
      return null;
    }

    // Silently normalize legacy standalone settings views to unified SettingsPanel routes.
    if (LEGACY_SETTINGS_VIEWS.has(rawView as LegacySettingsView)) {
      const resolved = resolveWorkspaceEntry(rawView as LegacySettingsView);
      if (resolved.app_view === "settings") {
        return {
          view: "settings",
          folder: "inbound",
          mailId: null,
          threadAnchorId: null,
          knowledgeEntryId: null,
          actionSourceEmailId: null,
          mailDraftId: null,
          settingsSection: resolved.settings_section,
          ...(resolved.settings_rules_tab ? { settingsRulesTab: resolved.settings_rules_tab } : {}),
          ...(resolved.settings_account_focus ? { settingsAccountFocus: resolved.settings_account_focus } : {}),
        };
      }
    }

    if (!VALID_VIEWS.has(rawView as PrimaryAppView)) {
      return null;
    }

    const view = rawView as PrimaryAppView;
    const folder = getParam("folder") === "outbound" ? "outbound" : "inbound";
    const isSpamRoute = view === "mail" && folder !== "outbound" && getParam("triage") === "spam";
    const mailIdStr = getParam("mail_id");
    const mailId = mailIdStr && /^\d+$/.test(mailIdStr) ? Number(mailIdStr) : null;
    const threadIdStr = getParam("thread_id") || getParam("anchor_id");
    const threadAnchorId = threadIdStr && /^\d+$/.test(threadIdStr) ? Number(threadIdStr) : null;
    const knowledgeEntryId = getParam("entry") || getParam("knowledge_id") || null;
    const actionSourceStr = getParam("source_id") || getParam("action_source_id");
    const actionSourceEmailId = actionSourceStr && /^\d+$/.test(actionSourceStr) ? Number(actionSourceStr) : null;
    const mailDraftId = getParam("draft_id") || null;
    const settingsFields =
      view === "settings"
        ? normalizeSettingsFields(
            getParam("section"),
            getParam("tab"),
            getParam("focus"),
          )
        : {};

    return {
      view,
      folder,
      ...(isSpamRoute ? { triageFilter: "spam" as const } : {}),
      mailId,
      threadAnchorId,
      ...(view === "mail" && mailId && getParam("history_sample") === "1" ? { historySample: true } : {}),
      knowledgeEntryId,
      actionSourceEmailId,
      mailDraftId,
      ...settingsFields,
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
    if (parsed && typeof parsed === "object" && LEGACY_SETTINGS_VIEWS.has(parsed.view)) {
      const resolved = resolveWorkspaceEntry(parsed.view as LegacySettingsView);
      if (resolved.app_view === "settings") {
        return {
          view: "settings",
          folder: "inbound",
          mailId: null,
          threadAnchorId: null,
          knowledgeEntryId: null,
          actionSourceEmailId: null,
          mailDraftId: null,
          settingsSection: resolved.settings_section,
          ...(resolved.settings_rules_tab ? { settingsRulesTab: resolved.settings_rules_tab } : {}),
          ...(resolved.settings_account_focus ? { settingsAccountFocus: resolved.settings_account_focus } : {}),
        };
      }
    }
    if (parsed && typeof parsed === "object" && VALID_VIEWS.has(parsed.view)) {
      const folder = parsed.folder === "outbound" ? "outbound" : "inbound";
      const isSpamStored = parsed.view === "mail" && folder !== "outbound" && parsed.triageFilter === "spam";
      const settingsFields =
        parsed.view === "settings"
          ? normalizeSettingsFields(parsed.settingsSection, parsed.settingsRulesTab, parsed.settingsAccountFocus)
          : {};
      return {
        view: parsed.view,
        folder,
        ...(isSpamStored ? { triageFilter: "spam" as const } : {}),
        mailId: typeof parsed.mailId === "number" ? parsed.mailId : null,
        threadAnchorId: typeof parsed.threadAnchorId === "number" ? parsed.threadAnchorId : null,
        knowledgeEntryId: typeof parsed.knowledgeEntryId === "string" ? parsed.knowledgeEntryId : null,
        actionSourceEmailId: typeof parsed.actionSourceEmailId === "number" ? parsed.actionSourceEmailId : null,
        mailDraftId: typeof parsed.mailDraftId === "string" ? parsed.mailDraftId : null,
        ...settingsFields,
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
    if (resolved.app_view === "settings") {
      return {
        view: "settings",
        settingsSection: resolved.settings_section,
        ...(resolved.settings_rules_tab ? { settingsRulesTab: resolved.settings_rules_tab } : {}),
        ...(resolved.settings_account_focus ? { settingsAccountFocus: resolved.settings_account_focus } : {}),
      };
    }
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
      } else if (state.view === "settings") {
        const section = state.settingsSection || "general";
        params.set("section", section);
        if (section === "rules" && state.settingsRulesTab) {
          params.set("tab", state.settingsRulesTab);
        } else if (section === "account" && state.settingsAccountFocus === "activity") {
          params.set("focus", "activity");
        }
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
