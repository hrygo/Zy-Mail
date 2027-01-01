import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractAtRuleBlocks, extractMediaBlocks, readCssRuleBodies } from "./test-utils/css-parser";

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
    expect(uiCss).toContain("z-index: var(--layer-modal);");
    expect(uiCss).toContain("z-index: var(--layer-lightbox);");
    expect(hotkeysTsx).toContain("zy-modal-backdrop");
    expect(confirmModalTsx).toContain("zy-modal-backdrop");
    expect(agentPromptTsx).toContain('zIndex: "var(--layer-dropdown)"');
    expect(indexCss).toContain("z-index: var(--layer-toast);");
    expect(lightboxTsx).toContain("zy-lightbox");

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
    expect(uiCss).toContain("@container mailbox-list (max-width: 279px)");
    expect(uiCss).not.toContain("@container sub-toolbar (max-width: 259px)");
    const subToolbar319 = /@container sub-toolbar \(max-width: 319px\)\s*\{([\s\S]*?)\n\}/.exec(uiCss)?.[1] ?? "";
    expect(subToolbar319).not.toMatch(/^\s*\.zy-subtoolbar\s*\{/m);
  });

  it("enforces unified header titles, 40px sub-toolbars, 28px segmented controls, left-aligned canvases, and list typography scale", () => {
    const uiCss = readSrc("styles/ui.css");
    const indexCss = readSrc("index.css");
    const draftsCss = readSrc("styles/drafts.css");
    const draftsTsx = readSrc("components/MailDraftsPanel.tsx");
    const mailWorkspaceCss = readSrc("styles/mail-workspace.css");
    const searchCss = readSrc("styles/search.css");
    const settingsCss = readSrc("styles/settings.css");
    const todayCss = readSrc("styles/today.css");
    const workbenchCss = readSrc("styles/workbench.css");
    const protectedRecipientsCss = readSrc("styles/protected-recipients.css");
    const serviceStatusCss = readSrc("styles/service-status.css");

    const expectRuleProps = (css: string, selector: string, props: string[]) => {
      const joined = readCssRuleBodies(css, selector);
      expect(joined.length, `rule ${selector} should exist`).toBeGreaterThan(0);
      for (const prop of props) {
        expect(joined, `${selector} should declare ${prop}`).toContain(prop);
      }
    };

    // Header titles & adoption across all 11 workspace views
    expect(uiCss).toMatch(/\.ui-header-title,[\s\S]*?font-size:\s*var\(--font-md\);/);
    for (const rel of PAGE_COMPONENTS) {
      expect(readSrc(rel), `${rel} should mount ui-header-title`).toContain("ui-header-title");
    }

    // Single-source Drafts chrome in mail-workspace.css (zero duplicates in index.css)
    expectRuleProps(mailWorkspaceCss, ".mail-drafts-list-header", ["padding: 0;", "border-bottom: 0;"]);
    expectRuleProps(mailWorkspaceCss, ".mail-draft-detail-toolbar", ["height: var(--shell-subtoolbar-height);"]);
    expect(indexCss).not.toMatch(/^\.mail-drafts-list-header\s*\{/m);
    expect(indexCss).not.toMatch(/^\.mail-draft-detail-toolbar\s*\{/m);
    expect(draftsCss).not.toContain(".mail-drafts-filter-chip--personal");
    expect(draftsCss).not.toContain(".mail-drafts-filter-chip--exceptions");
    expect(draftsTsx).not.toContain("mail-drafts-filter-chip--personal");
    expect(draftsTsx).not.toContain("mail-drafts-filter-chip--exceptions");
    expect(draftsCss).toContain("@container mailbox-list (max-width: 279px)");
    expect(todayCss).toContain("@container header-bar (max-width: 1160px)");

    // Inactive draft tab counts remain visible at desktop widths; hidden only inside narrow container queries
    expect(draftsCss).not.toMatch(/^\.mail-drafts-filter-chip:not\(\.active\)\[data-count\]::after\s*\{/m);
    const draftsSubToolbar319 = extractAtRuleBlocks(draftsCss, "@container sub-toolbar (max-width: 319px)");
    expect(draftsSubToolbar319).toContain(".mail-drafts-filter-chip:not(.active)[data-count]::after");

    // Coarse-pointer (44px) toolbar & segmented-track height relaxation
    const uiCoarse = extractMediaBlocks(uiCss, "@media (pointer: coarse)");
    const mailWorkspaceCoarse = extractMediaBlocks(mailWorkspaceCss, "@media (pointer: coarse)");
    const draftsCoarse = extractMediaBlocks(draftsCss, "@media (pointer: coarse)");
    expectRuleProps(uiCoarse, ".zy-subtoolbar", ["height: auto;"]);
    expectRuleProps(mailWorkspaceCoarse, ".mail-draft-detail-toolbar", ["height: auto;"]);
    expectRuleProps(draftsCoarse, ".mail-drafts-filter-chips, .mail-draft-view-tabs", ["height: auto;"]);

    // Token-only pill & clean overrides (ui.css is single source of truth)
    expectRuleProps(uiCss, ".ui-header-pill", ["gap: var(--space-1);", "height: var(--header-pill-height);"]);
    expect(settingsCss).not.toMatch(/^\.settings-version-pill\s*\{/m);
    expect(searchCss).not.toMatch(/^\.search-view__result-badge\s*\{/m);

    // Segmented controls locked to 28px native action height across primary modules
    expectRuleProps(draftsCss, ".mail-drafts-filter-chips", ["height: var(--native-action-height);"]);
    expectRuleProps(draftsCss, ".mail-draft-view-tabs", ["height: var(--native-action-height);"]);
    expectRuleProps(indexCss, ".action-items-status-control", ["height: var(--native-action-height);"]);
    expectRuleProps(indexCss, ".mailbox-mode-switch", ["height: var(--native-action-height);"]);
    expectRuleProps(settingsCss, ".settings-segmented", ["height: var(--native-action-height);"]);
    expectRuleProps(todayCss, ".today-segmented", ["height: var(--native-action-height);"]);

    // Search double-border elimination & 40px token bar (order-independent)
    expectRuleProps(searchCss, ".search-view__header", ["padding: 0;", "border-bottom: 0;"]);
    expectRuleProps(searchCss, ".search-view__token-bar", ["min-height: var(--shell-subtoolbar-height);"]);

    // Left-aligned canvases beneath left-aligned toolbars (no wide-screen centering chasm)
    expectRuleProps(uiCss, ".archetype-canvas__inner", ["margin-inline: 0;"]);
    expectRuleProps(draftsCss, ".mail-draft-detail-body--simple > .mail-draft-tab-content", ["margin-inline: 0;"]);
    expectRuleProps(settingsCss, ".settings-canvas", ["margin: 0;"]);
    expectRuleProps(protectedRecipientsCss, ".protected-recipients-canvas.archetype-canvas", ["margin: 0;"]);
    expectRuleProps(serviceStatusCss, ".service-status-container.archetype-canvas", ["margin: 0;"]);
    expectRuleProps(indexCss, ".priority-rules-canvas.archetype-canvas", ["margin: 0;"]);

    // 方案 A: unified 40px flush dual-pane baseline across Inbox/Outbox/Thread, Today, and Drafts
    expectRuleProps(uiCss, ".zy-subtoolbar", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(indexCss, ".mail-detail__native-header", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(indexCss, ".thread-detail__topbar", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(todayCss, ".today-subnav", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(todayCss, ".today-detail-heading", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(todayCss, ".today-reader-nav", ["height: var(--shell-subtoolbar-height);"]);
    expectRuleProps(indexCss, ".mailbox-filter-strip", ["height: var(--native-action-height);"]);
    expectRuleProps(indexCss, ".mail-detail__tablist", ["height: var(--native-action-height);"]);
    expectRuleProps(todayCss, ".today-subnav__tabs", ["height: var(--native-action-height);"]);

    const indexCoarse = extractMediaBlocks(indexCss, "@media (pointer: coarse)");
    const todayCoarse = extractMediaBlocks(todayCss, "@media (pointer: coarse)");
    expectRuleProps(indexCoarse, ".mail-detail__native-header", ["height: auto;"]);
    expectRuleProps(indexCoarse, ".mail-detail--embedded .mail-detail__native-header", ["height: auto;"]);
    expectRuleProps(indexCoarse, ".mail-detail__tablist", ["height: auto;"]);
    expectRuleProps(indexCoarse, ".mailbox-filter-strip", ["height: auto;"]);
    expectRuleProps(indexCoarse, ".thread-detail__topbar", ["height: auto;"]);
    expectRuleProps(indexCoarse, ".mail-detail__btn--compact-narrow", ["min-width: var(--button-target-coarse);"]);
    expectRuleProps(todayCoarse, ".today-subnav", ["height: auto;"]);
    expectRuleProps(todayCoarse, ".today-subnav__tabs", ["height: auto;"]);
    expectRuleProps(todayCoarse, ".today-detail-heading", ["height: auto;"]);
    expectRuleProps(todayCoarse, ".today-reader-nav", ["height: auto;"]);
    expectRuleProps(todayCoarse, ".today-inline-mail-reader--flush > .mail-detail--embedded .mail-detail__native-header", ["height: auto;"]);
    const todayContainer640 = extractAtRuleBlocks(todayCss, "@container mail-detail (max-width: 640px)");
    expectRuleProps(todayContainer640, ".today-inline-mail-reader--flush > .mail-detail--embedded .mail-detail__native-header", ["height: auto;"]);
    expectRuleProps(indexCss, ".mail-detail__subject-row", ["position: relative;"]);
    const uiForcedColors = extractMediaBlocks(uiCss, "@media (forced-colors: active)");
    expect(uiForcedColors).toContain("outline: 2px solid HighlightText;");
    expectRuleProps(indexCss, ".mail-detail__action-bar", ["flex: 0 1 auto;"]);
    expectRuleProps(indexCss, ".mail-detail__body-tools", ["flex: 0 1 auto;", "min-width: 0;"]);
    expect(readCssRuleBodies(indexCss, ".mail-row--checked")).not.toContain("border: 0;");
    expectRuleProps(draftsCss, ".mail-draft-detail-body--simple > .mail-draft-error,\n.mail-draft-detail-body--simple > .mail-draft-message,\n.mail-draft-detail-body--simple > .mail-draft-agent-approval", ["max-width: 960px;", "flex: 0 0 auto;"]);
    const searchRowRule = readCssRuleBodies(searchCss, ".search-view__list-pane .mail-row");
    expect(searchRowRule).toContain("padding-block: var(--space-2);");
    expect(searchRowRule).not.toMatch(/(?:^|[;\s])padding\s*:/);
    expect(readCssRuleBodies(indexCss, ".mail-detail__overflow-wrap--standalone")).not.toContain("display: none;");

    // Unified list title (13px), Knowledge summary (12px), date (11px), and detail reading body (14px)
    expectRuleProps(indexCss, ".mail-row__subject", ["font-size: var(--font-base);"]);
    expectRuleProps(draftsCss, ".mail-draft-item-subject", ["font-size: var(--font-base);"]);
    expectRuleProps(todayCss, ".today-row-title-text", ["font-size: var(--font-base);"]);
    expectRuleProps(indexCss, ".action-item-card__desc", ["font-size: var(--font-base);"]);
    expectRuleProps(workbenchCss, ".knowledge-item-card__title", ["font-size: var(--font-base);"]);
    expectRuleProps(workbenchCss, ".knowledge-item-card__claim", ["font-size: var(--font-sm);"]);
    expectRuleProps(workbenchCss, ".knowledge-item-card__date", ["font-size: var(--font-xs);"]);
    expectRuleProps(workbenchCss, ".workspace-markdown,\n.workspace-analysis-markdown", ["font-size: var(--font-md);"]);
  });
});
