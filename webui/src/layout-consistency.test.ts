import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = resolve(__dirname);
const readSrc = (rel: string) => readFileSync(resolve(SRC_ROOT, rel), "utf8");

const PAGE_COMPONENTS = [
  "components/TodayPanel.tsx",
  "components/MailboxListPanel.tsx",
  "components/ComposeMailView.tsx",
  "components/MailDraftsPanel.tsx",
  "components/SearchView.tsx",
  "components/ActionItemsPanel.tsx",
  "workspace/KnowledgeWorkbench.tsx",
  "components/SettingsPanel.tsx",
  "components/PriorityRulesPanel.tsx",
  "components/ProtectedRecipientsPanel.tsx",
  "components/ServiceStatusPanel.tsx",
];

describe("UI/UX layout consistency contract", () => {
  it("all 11 page components adopt PageHeaderPortal and zero legacy useHeaderSlots calls remain", () => {
    for (const rel of PAGE_COMPONENTS) {
      const source = readSrc(rel);
      expect(source, `${rel} should render PageHeaderPortal`).toContain("PageHeaderPortal");
      expect(source, `${rel} should not call legacy useHeaderSlots`).not.toContain("useHeaderSlots(");
    }
  });

  it("Header removes legacy zymail-header--mac-collapsed dual-height rule and locks 52px toolbar height", () => {
    const headerTsx = readSrc("components/Header.tsx");
    const searchCss = readSrc("styles/search.css");
    const tokensCss = readSrc("styles/tokens.css");

    expect(headerTsx).not.toContain("zymail-header--mac-collapsed");
    expect(searchCss).not.toContain("zymail-header--mac-collapsed");
    expect(tokensCss).toContain("--native-toolbar-height: 52px;");
  });

  it("declares and consumes the full z-index layer stack tokens", () => {
    const tokensCss = readSrc("styles/tokens.css");
    const uiCss = readSrc("styles/ui.css");
    const indexCss = readSrc("index.css");
    const composeCss = readSrc("styles/compose.css");
    const hotkeysTsx = readSrc("components/HotkeysHelpModal.tsx");
    const lightboxTsx = readSrc("components/ImageLightbox.tsx");
    const confirmModalTsx = readSrc("components/ConfirmModal.tsx");
    const agentPromptTsx = readSrc("components/AgentPromptAction.tsx");

    expect(tokensCss).toContain("--layer-dropdown: 50;");
    expect(tokensCss).toContain("--layer-header: 100;");
    expect(tokensCss).toContain("--layer-popover: 120;");
    expect(tokensCss).toContain("--layer-drawer: 500;");
    expect(tokensCss).toContain("--layer-drawer-popover: 520;");
    expect(tokensCss).toContain("--layer-modal: 1000;");
    expect(tokensCss).toContain("--layer-toast: 1100;");
    expect(tokensCss).toContain("--layer-lightbox: 1200;");

    expect(uiCss).toContain("z-index: var(--layer-drawer);");
    expect(uiCss).toContain("z-index: var(--layer-drawer-popover);");
    expect(hotkeysTsx).toContain('zIndex: "var(--layer-modal)"');
    expect(confirmModalTsx).toContain('zIndex: "var(--layer-modal)"');
    expect(agentPromptTsx).toContain('zIndex: "var(--layer-dropdown)"');
    expect(indexCss).toContain("z-index: var(--layer-toast);");
    expect(lightboxTsx).toContain('zIndex: "var(--layer-lightbox)"');

    // Compose overlay stack & Desktop Zen 52px clearance
    expect(composeCss).toContain("top: var(--native-toolbar-height);");
    expect(composeCss).toContain("min-height: calc(100dvh - var(--native-toolbar-height));");
    expect(composeCss).not.toContain("top: 44px;");
    expect(composeCss).not.toContain("calc(100dvh - 44px)");
    expect(composeCss).toContain("z-index: var(--layer-modal);");
    expect(composeCss).toContain("z-index: var(--layer-toast);");
    expect(composeCss).toContain("z-index: var(--layer-drawer);");
    expect(composeCss).toContain("z-index: var(--layer-popover);");
    expect(composeCss).toContain("z-index: var(--layer-dropdown);");
    expect(composeCss).not.toMatch(/z-index:\s*(999|1000|1200|1300)\b/);

    // Mailbox & detail popovers in index.css use semantic layer tokens
    expect(indexCss).toMatch(/\.mailbox-filter-popover\s*\{[^}]*z-index:\s*var\(--layer-popover\);/s);
    expect(indexCss).toMatch(/\.mail-detail__override-menu\s*\{[^}]*z-index:\s*var\(--layer-popover\);/s);
    expect(indexCss).toMatch(/\.mail-detail__status-toast\s*\{[^}]*z-index:\s*var\(--layer-dropdown\);/s);
    expect(indexCss).toMatch(/\.mail-selection-bar__menu\s*\{[^}]*z-index:\s*var\(--layer-dropdown\);/s);
  });

  it("all modal drawers and confirmation dialogs share the focus-trap and safe-restore contract", () => {
    const guardedDialogs = [
      "components/ui/SideDrawer.tsx",
      "components/TodayPlanDrawer.tsx",
      "components/TodayDailyReportDrawer.tsx",
      "components/LinkedActionsDialog.tsx",
      "components/ConfirmModal.tsx",
      "components/OnboardingModal.tsx",
      "workspace/KnowledgeLibrary.tsx",
      "components/ComposeMailView.tsx",
      "components/ImageLightbox.tsx",
      "components/HotkeysHelpModal.tsx",
    ];
    for (const rel of guardedDialogs) {
      const source = readSrc(rel);
      expect(source, `${rel} should use trapFocusInContainer`).toContain("trapFocusInContainer");
      expect(source, `${rel} should use restoreFocusSafely`).toContain("restoreFocusSafely");
      expect(source, `${rel} should declare aria-modal="true"`).toContain('aria-modal="true"');
    }
  });

  it("preserves short-window compact tokens and macOS non-fullscreen 78px traffic-light clearance", () => {
    const indexCss = readSrc("index.css");

    expect(indexCss).toContain("@media (max-height: 700px)");
    expect(indexCss).toContain("--list-row-min-height: 60px;");
    expect(indexCss).toContain("--shell-banner-height: 32px;");
    expect(indexCss).toContain(
      'html[data-embed="desktop"][data-desktop-platform="macos"]:not([data-window-fullscreen="true"])',
    );
    expect(indexCss).toContain("--shell-sidebar-collapsed-width: var(--desktop-traffic-light-left-clearance);");
  });

  it("locks canonical Split, Canvas, and SubToolbar container query breakpoints", () => {
    const uiCss = readSrc("styles/ui.css");

    expect(uiCss).toContain("@container workspace-stage (max-width: 960px)");
    expect(uiCss).toContain("@container workspace-stage (max-width: 750px)");
    expect(uiCss).toContain("@container workspace-stage (min-width: 820px)");
    expect(uiCss).toContain("@container sub-toolbar (max-width: 319px)");
    expect(uiCss).toContain("@container sub-toolbar (max-width: 259px)");
  });

  it("enforces unified header titles, 40px sub-toolbars, 28px segmented controls, left-aligned canvases, and list typography scale", () => {
    const uiCss = readSrc("styles/ui.css");
    const indexCss = readSrc("index.css");
    const draftsCss = readSrc("styles/drafts.css");
    const mailWorkspaceCss = readSrc("styles/mail-workspace.css");
    const searchCss = readSrc("styles/search.css");
    const settingsCss = readSrc("styles/settings.css");
    const todayCss = readSrc("styles/today.css");
    const workbenchCss = readSrc("styles/workbench.css");
    const protectedRecipientsCss = readSrc("styles/protected-recipients.css");
    const serviceStatusCss = readSrc("styles/service-status.css");

    // Header titles & adoption
    expect(uiCss).toMatch(/\.ui-header-title,[\s\S]*?font-size:\s*var\(--font-md\);/);
    for (const rel of ["components/SearchView.tsx", "components/ComposeMailView.tsx", "components/SettingsPanel.tsx"]) {
      expect(readSrc(rel), `${rel} should mount ui-header-title`).toContain("ui-header-title");
    }

    // Drafts: zero double-border shell + 40px aligned detail toolbar + no stray divider inside segmented track
    expect(indexCss).toMatch(/\.mail-drafts-list-header\s*\{[^}]*padding:\s*0;[^}]*border-bottom:\s*0;/s);
    expect(mailWorkspaceCss).toMatch(/\.mail-drafts-list-header\s*\{[^}]*padding:\s*0;[^}]*border-bottom:\s*0;/s);
    expect(mailWorkspaceCss).toMatch(/\.mail-draft-detail-toolbar\s*\{[^}]*height:\s*var\(--shell-subtoolbar-height\);/s);
    expect(indexCss).toMatch(/\.mail-draft-detail-toolbar\s*\{[^}]*height:\s*var\(--shell-subtoolbar-height\);/s);
    expect(draftsCss).not.toContain(".mail-drafts-filter-chip--personal");
    expect(draftsCss).not.toContain(".mail-drafts-filter-chip--exceptions");
    expect(draftsCss).toContain("@container mailbox-list (max-width: 279px)");
    expect(todayCss).toContain("@container header-bar (max-width: 1160px)");

    // Segmented controls locked to 28px native action height across primary modules
    expect(draftsCss).toMatch(/\.mail-drafts-filter-chips\s*\{[^}]*height:\s*var\(--native-action-height\);/s);
    expect(draftsCss).toMatch(/\.mail-draft-view-tabs\s*\{[^}]*height:\s*var\(--native-action-height\);/s);
    expect(indexCss).toMatch(/\.action-items-status-control\s*\{[^}]*height:\s*var\(--native-action-height\);/s);
    expect(indexCss).toMatch(/\.mailbox-mode-switch\s*\{[^}]*height:\s*var\(--native-action-height\);/s);
    expect(settingsCss).toMatch(/\.settings-segmented\s*\{[^}]*height:\s*var\(--native-action-height\);/s);
    expect(todayCss).toMatch(/\.today-segmented\s*\{[^}]*height:\s*var\(--native-action-height\);/s);

    // Search double-border elimination & 40px token bar
    expect(searchCss).toMatch(/\.search-view__header\s*\{[^}]*padding:\s*0;[^}]*border-bottom:\s*0;/s);
    expect(searchCss).toMatch(/\.search-view__token-bar\s*\{[^}]*min-height:\s*var\(--shell-subtoolbar-height\);/s);

    // Left-aligned canvases beneath left-aligned toolbars (no wide-screen centering chasm)
    expect(uiCss).toMatch(/\.archetype-canvas__inner\s*\{[^}]*margin-inline:\s*0;/s);
    expect(draftsCss).toMatch(/\.mail-draft-detail-body--simple\s*>\s*\.mail-draft-tab-content\s*\{[^}]*margin-inline:\s*0;/s);
    expect(settingsCss).toMatch(/\.settings-canvas\s*\{[^}]*margin:\s*0;/s);
    expect(protectedRecipientsCss).toMatch(/\.protected-recipients-canvas\.archetype-canvas\s*\{[^}]*margin:\s*0;/s);
    expect(serviceStatusCss).toMatch(/\.service-status-container\.archetype-canvas\s*\{[^}]*margin:\s*0;/s);
    expect(indexCss).toMatch(/\.priority-rules-canvas\.archetype-canvas\s*\{[^}]*margin:\s*0;/s);

    // Unified list title (13px), Knowledge summary (12px), date (11px), and detail reading body (14px)
    expect(indexCss).toMatch(/\.mail-row__subject\s*\{[^}]*font-size:\s*var\(--font-base\);/s);
    expect(draftsCss).toMatch(/\.mail-draft-item-subject\s*\{[^}]*font-size:\s*var\(--font-base\);/s);
    expect(todayCss).toMatch(/\.today-row-title-text\s*\{[^}]*font-size:\s*var\(--font-base\);/s);
    expect(indexCss).toMatch(/\.action-item-card__desc\s*\{[^}]*font-size:\s*var\(--font-base\);/s);
    expect(workbenchCss).toMatch(/\.knowledge-item-card__title\s*\{[^}]*font-size:\s*var\(--font-base\);/s);
    expect(workbenchCss).toMatch(/\.knowledge-item-card__claim\s*\{[^}]*font-size:\s*var\(--font-sm\);/s);
    expect(workbenchCss).toMatch(/\.knowledge-item-card__date\s*\{[^}]*font-size:\s*var\(--font-xs\);/s);
    expect(workbenchCss).toMatch(/\.workspace-markdown,\s*\.workspace-analysis-markdown\s*\{[^}]*font-size:\s*var\(--font-md\);/s);
  });
});
