import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getInitialNavigation,
  NAVIGATION_STORAGE_KEY,
  parseNavigationFromStorage,
  parseNavigationFromUrl,
  saveNavigationState,
} from "./navigation";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const fake = {
    get length() { return map.size; },
    clear: () => { map.clear(); },
    getItem: (key: string) => (map.has(key) ? String(map.get(key)) : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  } as unknown as Storage;
  Object.defineProperty(window, "localStorage", { configurable: true, value: fake });
}

describe("navigation persistence", () => {
  beforeEach(() => {
    installMemoryStorage();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("defaults to today when neither URL nor storage is present", () => {
    const nav = getInitialNavigation();
    expect(nav.view).toBe("today");
  });

  it("honors explicit initial view from props", () => {
    const nav = getInitialNavigation("mail");
    expect(nav.view).toBe("mail");
  });

  it("parses view and knowledge entry from URL search params", () => {
    window.history.replaceState(null, "", "/?view=knowledge-workbench&entry=k_test123");
    const nav = parseNavigationFromUrl();
    expect(nav).toEqual({
      view: "knowledge-workbench",
      folder: "inbound",
      mailId: null,
      threadAnchorId: null,
      knowledgeEntryId: "k_test123",
      actionSourceEmailId: null,
      mailDraftId: null,
    });
  });

  it("parses mail folder and email ID from URL search params", () => {
    window.history.replaceState(null, "", "/?view=mail&folder=outbound&mail_id=789");
    const nav = parseNavigationFromUrl();
    expect(nav).toEqual({
      view: "mail",
      folder: "outbound",
      mailId: 789,
      threadAnchorId: null,
      knowledgeEntryId: null,
      actionSourceEmailId: null,
      mailDraftId: null,
    });
  });

  it("parses navigation from storage when URL is clean", () => {
    window.localStorage.setItem(
      NAVIGATION_STORAGE_KEY,
      JSON.stringify({
        view: "knowledge-workbench",
        knowledgeEntryId: "k_saved456",
      }),
    );
    const nav = parseNavigationFromStorage();
    expect(nav?.view).toBe("knowledge-workbench");
    expect(nav?.knowledgeEntryId).toBe("k_saved456");

    const initial = getInitialNavigation();
    expect(initial.view).toBe("knowledge-workbench");
    expect(initial.knowledgeEntryId).toBe("k_saved456");
  });

  it("saves navigation state to both storage and URL history", () => {
    saveNavigationState({
      view: "knowledge-workbench",
      knowledgeEntryId: "k_current",
    });

    const stored = JSON.parse(window.localStorage.getItem(NAVIGATION_STORAGE_KEY) || "{}");
    expect(stored.view).toBe("knowledge-workbench");
    expect(stored.knowledgeEntryId).toBe("k_current");

    expect(window.location.search).toContain("view=knowledge-workbench");
    expect(window.location.search).toContain("entry=k_current");
  });

  it("pushes a new history entry when mode is push", () => {
    const startLength = window.history.length;
    saveNavigationState({ view: "mail-drafts" }, { mode: "push" });
    expect(window.location.search).toContain("view=mail-drafts");
    expect(window.history.length).toBeGreaterThanOrEqual(startLength + 1);
  });

  it("persists and parses triage=spam for inbound mail view", () => {
    saveNavigationState({ view: "mail", folder: "inbound", triageFilter: "spam" });
    expect(window.location.search).toContain("view=mail");
    expect(window.location.search).toContain("folder=inbound");
    expect(window.location.search).toContain("triage=spam");

    const fromUrl = parseNavigationFromUrl();
    expect(fromUrl?.triageFilter).toBe("spam");

    window.history.replaceState(null, "", "/");
    const fromStorage = parseNavigationFromStorage();
    expect(fromStorage?.triageFilter).toBe("spam");
  });

  it("silently redirects legacy standalone settings views from URL, storage, and initialView props", () => {
    const cases: Array<[string, string, string | undefined, string | undefined]> = [
      ["service-status", "account", undefined, undefined],
      ["jobs", "account", undefined, "activity"],
      ["priority-rules", "rules", "priority", undefined],
      ["protected-recipients", "rules", "protected", undefined],
    ];
    for (const [legacyView, section, rulesTab, accountFocus] of cases) {
      window.history.replaceState(null, "", `/?view=${legacyView}`);
      const fromUrl = parseNavigationFromUrl();
      expect(fromUrl?.view).toBe("settings");
      expect(fromUrl?.settingsSection).toBe(section);
      expect(fromUrl?.settingsRulesTab).toBe(rulesTab);
      expect(fromUrl?.settingsAccountFocus).toBe(accountFocus);

      window.history.replaceState(null, "", "/");
      window.localStorage.setItem(NAVIGATION_STORAGE_KEY, JSON.stringify({ view: legacyView }));
      const fromStorage = parseNavigationFromStorage();
      expect(fromStorage?.view).toBe("settings");
      expect(fromStorage?.settingsSection).toBe(section);
      expect(fromStorage?.settingsRulesTab).toBe(rulesTab);
      expect(fromStorage?.settingsAccountFocus).toBe(accountFocus);

      const fromProp = getInitialNavigation(legacyView);
      expect(fromProp.view).toBe("settings");
      expect(fromProp.settingsSection).toBe(section);
      expect(fromProp.settingsRulesTab).toBe(rulesTab);
      expect(fromProp.settingsAccountFocus).toBe(accountFocus);
    }
  });

  it("round-trips unified settings section, rules tab, and account focus query parameters", () => {
    saveNavigationState({ view: "settings", settingsSection: "rules", settingsRulesTab: "protected" });
    expect(window.location.search).toContain("view=settings");
    expect(window.location.search).toContain("section=rules");
    expect(window.location.search).toContain("tab=protected");
    expect(parseNavigationFromUrl()?.settingsRulesTab).toBe("protected");

    saveNavigationState({ view: "settings", settingsSection: "account", settingsAccountFocus: "activity" });
    expect(window.location.search).toContain("section=account");
    expect(window.location.search).toContain("focus=activity");
    expect(parseNavigationFromUrl()?.settingsAccountFocus).toBe("activity");
  });

  it("parses hash-based settings routes and safely falls back on malformed params", () => {
    window.history.replaceState(null, "", "/#view=settings&section=rules&tab=protected");
    expect(parseNavigationFromUrl()).toMatchObject({
      view: "settings",
      settingsSection: "rules",
      settingsRulesTab: "protected",
    });

    window.history.replaceState(null, "", "/#/settings?section=rules&tab=protected");
    expect(parseNavigationFromUrl()).toMatchObject({
      view: "settings",
      settingsSection: "rules",
      settingsRulesTab: "protected",
    });

    window.history.replaceState(null, "", "/#/jobs?from=toast");
    expect(parseNavigationFromUrl()).toMatchObject({
      view: "settings",
      settingsSection: "account",
      settingsAccountFocus: "activity",
    });

    window.history.replaceState(null, "", "/#view=priority-rules");
    expect(parseNavigationFromUrl()).toMatchObject({
      view: "settings",
      settingsSection: "rules",
      settingsRulesTab: "priority",
    });

    window.history.replaceState(null, "", "/?view=settings&section=bogus&tab=nope&focus=bad");
    const malformed = parseNavigationFromUrl();
    expect(malformed?.view).toBe("settings");
    expect(malformed?.settingsSection).toBe("general");
    expect(malformed?.settingsRulesTab).toBeUndefined();
    expect(malformed?.settingsAccountFocus).toBeUndefined();
  });
});
