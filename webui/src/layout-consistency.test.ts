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
});
