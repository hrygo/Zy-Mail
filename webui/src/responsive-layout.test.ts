import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8").replace(/\r\n/g, "\n");
const indexCss = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8").replace(/\r\n/g, "\n");
const searchCss = readFileSync(resolve(process.cwd(), "webui/src/styles/search.css"), "utf8").replace(/\r\n/g, "\n");
const mailWorkspaceCss = readFileSync(resolve(process.cwd(), "webui/src/styles/mail-workspace.css"), "utf8").replace(/\r\n/g, "\n");
const draftsCss = readFileSync(resolve(process.cwd(), "webui/src/styles/drafts.css"), "utf8").replace(/\r\n/g, "\n");
const workbenchCss = readFileSync(resolve(process.cwd(), "webui/src/styles/workbench.css"), "utf8").replace(/\r\n/g, "\n");
const desktopBridgeCss = readFileSync(resolve(process.cwd(), "webui/src/styles/desktop-bridge.css"), "utf8").replace(/\r\n/g, "\n");
const todayCss = readFileSync(resolve(process.cwd(), "webui/src/styles/today.css"), "utf8").replace(/\r\n/g, "\n");
const composeCss = readFileSync(resolve(process.cwd(), "webui/src/styles/compose.css"), "utf8").replace(/\r\n/g, "\n");
const serviceStatusCss = readFileSync(resolve(process.cwd(), "webui/src/styles/service-status.css"), "utf8").replace(/\r\n/g, "\n");
const protectedRecipientsCss = readFileSync(resolve(process.cwd(), "webui/src/styles/protected-recipients.css"), "utf8").replace(/\r\n/g, "\n");
const onboardingCss = readFileSync(resolve(process.cwd(), "webui/src/styles/onboarding.css"), "utf8").replace(/\r\n/g, "\n");

describe("responsive layout architecture contract", () => {
  it("uses dynamic viewport height and percentage width on the app shell root", () => {
    const shellRoot = /\.app-shell-root\s*\{([^}]*)\}/.exec(indexCss)?.[1] ?? "";
    expect(shellRoot).toContain("height: 100dvh;");
    expect(shellRoot).toContain("max-height: 100dvh;");
    expect(shellRoot).toContain("width: 100%;");
    expect(shellRoot).not.toContain("100vw");
  });

  it("overrides DSH embed list widths and shell density via CSS custom properties instead of high-specificity grid rules", () => {
    const dshVars = /html\[data-embed="dsh"\]\s*\{([^}]*)\}/.exec(indexCss)?.[1] ?? "";
    expect(dshVars).toContain("--shell-gap: var(--space-2);");
    expect(dshVars).toContain("--shell-padding: var(--space-3);");
    expect(dshVars).toContain("--shell-header-padding: var(--space-2) var(--space-3);");
    expect(dshVars).toContain("--shell-sidebar-width: 168px;");
    expect(dshVars).toContain("--mail-workspace-list-width: var(--workspace-mail-list-dsh-width);");
    expect(dshVars).toContain("--workspace-mail-list-width: var(--workspace-mail-list-dsh-width);");
    expect(dshVars).toContain("--workspace-mail-list-compact-width: var(--workspace-mail-list-dsh-compact-width);");
    expect(indexCss).not.toMatch(/html\[data-embed="dsh"\]\s+\.workspace-grid\b/);
    expect(indexCss).not.toMatch(/html\[data-embed="dsh"\]\s+\.workspace-grid--sidebar-collapsed\b/);
    expect(mailWorkspaceCss).toMatch(/@media \(max-width: 1100px\) and \(min-width: 761px\)\s*\{[\s\S]*?var\(--mail-workspace-list-width/);
    expect(searchCss).toContain('html[data-embed="dsh"] .zymail-header');
    expect(searchCss).toContain("@media (min-width: 981px) and (max-width: 1180px)");
  });

  it("keeps primary and compact list widths fluid and shares the mailbox-list container across drafts", () => {
    expect(tokensCss).toMatch(/--shell-list-width:\s*clamp\(/);
    expect(tokensCss).toMatch(/--workspace-mail-list-dsh-compact-width:\s*clamp\(/);
    expect(indexCss).toMatch(/\.workspace-grid--sidebar-collapsed\s*\{[^}]*var\(--workspace-mail-list-width/);
    expect(mailWorkspaceCss).toMatch(/\.mail-drafts-list\s*\{[^}]*container-name:\s*mailbox-list;/);
  });

  it("drives detail, batch bar, and utility grids from container queries and fluid tracks", () => {
    const detail560 = /@container mail-detail \(max-width: 560px\) \{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";
    expect(detail560).toContain(".thread-summary__heading");
    expect(detail560).toContain(".thread-message__header");

    const detail520 = /@container mail-detail \(max-width: 520px\) \{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";
    expect(detail520).toContain(".mail-detail__subject-tier");

    const list310 = [...indexCss.matchAll(/@container mailbox-list \(max-width: 310px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .join("\n");
    const list265 = [...indexCss.matchAll(/@container mailbox-list \(max-width: 265px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .join("\n");
    expect(list310).toContain(".mailbox-panel__footer .mailbox-pagination__range");
    expect(list265).toContain(".mail-batch-bar__actions");

    expect(indexCss).toMatch(/\.jobs-panel__summary-card\s*\{[^}]*repeat\(auto-fit,\s*minmax\(/);
    expect(searchCss).toMatch(/@media \(max-width: 480px\)\s*\{[\s\S]*?\.zymail-header/);
  });

  it("caps primary list rails consistently at 348px on web and collapses workbench safely without trapping fixed modals", () => {
    expect(tokensCss).toContain("--shell-list-width: clamp(284px, 22.8vw, 348px);");
    expect(tokensCss).toContain("--workspace-mail-list-width: var(--shell-list-width);");
    expect(tokensCss).toContain("--mail-workspace-list-width: var(--shell-list-width);");
    expect(tokensCss).toContain("--shell-split-rail: var(--shell-list-width);");
    expect(tokensCss).toContain("--layout-search-list-track: var(--shell-list-width);");
    expect(indexCss).toContain("--layout-search-list-track: var(--shell-split-rail);");
    const workbenchRoot = /\.knowledge-workbench\s*\{([^}]*)\}/.exec(workbenchCss)?.[1] ?? "";
    expect(workbenchRoot).not.toContain("container-type:");
    expect(workbenchCss).toMatch(/@media \(max-width: 760px\)\s*\{[\s\S]*?\.workspace-master-detail/);
  });

  it("prevents title wrapping, draft chip truncation, sidebar badge wrapping, and knowledge-library split override in narrow containers", () => {
    expect(indexCss).toMatch(/\.mailbox-panel__title-row h2,\s*\.mailbox-panel__title\s*\{[^}]*white-space:\s*nowrap;/);
    expect(indexCss).toMatch(/\.mail-drafts-title-copy h2\s*\{[^}]*white-space:\s*nowrap;/);
    expect(indexCss).toMatch(/@container mailbox-list \(max-width: 310px\)\s*\{[\s\S]*?\.mailbox-panel__count-full\s*\{\s*display:\s*none;[\s\S]*?\.mailbox-panel__count-compact\s*\{\s*display:\s*inline;/);
    expect(indexCss).toMatch(/\.mailbox-filter-strip\s*\{[^}]*position:\s*relative;/);
    expect(draftsCss).toMatch(/\.mail-drafts-filter-chips\s*\{[^}]*overflow-x:\s*auto;/);
    expect(draftsCss).toMatch(/\.mail-drafts-filter-chip\s*\{[^}]*overflow:\s*hidden;/);

    expect(searchCss).toMatch(/\.sidebar-nav__item-content > span:not\(\.sidebar-nav__badge\):not\(\.sidebar-nav__unread-indicator\)\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/);
    expect(searchCss).toMatch(/\.sidebar-nav__badge\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/);
    const navContent = /\.sidebar-nav__item-content\s*\{([^}]*)\}/.exec(searchCss)?.[1] ?? "";
    expect(navContent).not.toContain("overflow: hidden");
    expect(navContent).not.toContain("flex: 1");
    expect(searchCss).toContain('html[data-embed="dsh"] .sidebar-nav__item:not(.sidebar-nav__item--collapsed)');
    expect(searchCss).toMatch(/html\[data-embed="dsh"\] \.sidebar-nav__item:not\(\.sidebar-nav__item--collapsed\)\s*\{[^}]*padding-inline:\s*var\(--space-2\);/);
    expect(searchCss).toMatch(/html\[data-embed="dsh"\] \.sidebar-nav__secondary-toggle:not\(\.sidebar-nav__secondary-toggle--collapsed\)\s*\{[^}]*padding-inline:\s*var\(--space-2\);/);
    expect(searchCss).toMatch(/\.sidebar-nav__top\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1;[^}]*min-height:\s*var\(--space-0\);/);
    expect(searchCss).toMatch(/\.sidebar-nav__footer\s*\{[^}]*flex-shrink:\s*0;/);
    expect(searchCss).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle\s*\{[^}]*min-height:\s*var\(--control-sm\);/);
    expect(searchCss).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle:focus-visible\s*\{[^}]*outline:\s*0;[^}]*box-shadow:\s*var\(--focus-ring\);/);
    const forcedColorsBlock = [...searchCss.matchAll(/@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
    expect(forcedColorsBlock).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[^}]*outline-offset:\s*-2px;/);
    const reducedMotionBlock = [...searchCss.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
    expect(reducedMotionBlock).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle,[\s\S]*?\.sidebar-nav__secondary-chevron[^{]*\{[^}]*transition:\s*none;/);
    const shortHeightBlock = /@media \(max-height: 740px\)\s*\{([\s\S]*?)\n\}/.exec(searchCss)?.[1] ?? "";
    expect(shortHeightBlock).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle\s*\{[^}]*min-height:\s*var\(--button-height-xs\);/);
    const narrowWidthBlock = /@media \(max-width: 760px\)\s*\{([\s\S]*?)\n\}/.exec(searchCss)?.[1] ?? "";
    expect(narrowWidthBlock).toMatch(/\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle\s*\{[^}]*min-height:\s*var\(--button-target-coarse\);/);
    expect(searchCss).toMatch(/@media \(pointer: coarse\)\s*\{\s*\.workspace-sidebar-nav \.sidebar-nav__secondary-toggle\s*\{[^}]*min-height:\s*var\(--button-target-coarse\);/);
    const toastWrapBlock = /@media \(max-width: 520px\)\s*\{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";
    expect(toastWrapBlock).toMatch(/\.sync-toast\s*\{[^}]*flex-wrap:\s*wrap;/);
    const indexCoarseBlock = /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";
    expect(indexCoarseBlock).toMatch(/\.sync-toast__action-btn\s*\{[^}]*min-height:\s*var\(--button-target-coarse\);/);

    expect(workbenchCss).toMatch(/\.workspace-surface\[data-workspace-surface="knowledge-library"\] > \.workspace-split\s*\{[^}]*grid-template-columns:\s*var\(--shell-split-rail\)\s*minmax\(0,\s*1fr\);/);
    expect(workbenchCss).toMatch(/@media \(max-width: 760px\)\s*\{[\s\S]*?\.workspace-surface\[data-workspace-surface="knowledge-library"\] > \.workspace-split\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  });

  it("keeps the desktop bootstrap shell scrollable at the minimum window height and labels out of its drag region", () => {
    const shell = /^\s*\.zm-desktop-shell\s*\{([^}]*)\}/m.exec(desktopBridgeCss)?.[1] ?? "";
    expect(shell).toContain("justify-content: flex-start;");
    expect(desktopBridgeCss).toMatch(/\.app-shell-root\.zm-desktop-shell\s*\{[^}]*overflow-y:\s*auto;/);
    expect(desktopBridgeCss).toMatch(/\.zm-desktop-shell\s*>\s*:first-child\s*\{[^}]*margin-top:\s*auto;/);
    expect(desktopBridgeCss).toMatch(/\.zm-desktop-shell\s*>\s*:last-child\s*\{[^}]*margin-bottom:\s*auto;/);
    expect(desktopBridgeCss).toMatch(/\.zm-desktop-shell\[data-window-drag="true"\]\s+label\s*,/);
    expect(desktopBridgeCss).toMatch(/\.zm-desktop-card-body\s*>\s*\.zm-desktop-actions\s*\{[^}]*margin-top:\s*var\(--space-3\);/);
  });

  it("preserves Apple-grade native desktop ergonomics across 960x640 to 1280x840 windows", () => {
    // Prevent WKWebView rubber-band bounce behind app chrome on fine-pointer desktops
    const finePointerOverscroll = /@media\s*\(pointer:\s*fine\)\s*\{\s*html,\s*body,\s*#root\s*\{([^}]*)\}/.exec(indexCss)?.[1] ?? "";
    expect(finePointerOverscroll).toContain("overscroll-behavior: none;");

    // Exclude interactive popovers, roles, labels, and search widget from desktop window drag region
    expect(indexCss).toContain('html[data-embed="desktop"] [data-window-drag] .global-mail-search');
    expect(indexCss).toContain('html[data-embed="desktop"] [data-window-drag] [role="listbox"]');

    // Keep full toolbar chrome at default 1280x840 native window
    expect(searchCss).toContain("@media (min-width: 1200px) and (max-width: 1280px)");
    expect(searchCss).toContain('html[data-embed="desktop"] .global-mail-search__control > .global-mail-search__shortcut');

    // Keep Today command bar single-row and split-toggle visible at default 1280x840 (~1088px container)
    expect(todayCss).toContain("@container today-page (min-width: 980px)");
    expect(todayCss).toContain("@container today-page (min-width: 820px)");

    // Compact vertical ergonomics for 960x640 minimum native window height
    expect(indexCss).toMatch(/@media \(max-height: 740px\)\s*\{[\s\S]*?html\[data-embed="desktop"\] \.app-shell-root/);
    expect(composeCss).toMatch(/@media \(max-height: 740px\)\s*\{[\s\S]*?\.compose-shell__header/);
    expect(onboardingCss).toContain("max-height: min(90dvh, calc(100dvh - var(--space-6)));");
    expect(desktopBridgeCss).not.toMatch(/\.zm-desktop-card:hover\s*\{[^}]*translateY/);

    // Expanded sidebar scrolls safely in short native windows while collapsed footer keeps a single gear trigger
    expect(searchCss).toMatch(/\.workspace-sidebar-nav\[data-collapsed="false"\]\s*\{[^}]*overflow-y:\s*auto;/);
    expect(searchCss).toMatch(/\.workspace-sidebar-nav\[data-collapsed="true"\]\s*\{[^}]*overflow:\s*visible;/);
    expect(searchCss).not.toContain(".sidebar-more-popover");
    expect(searchCss).toMatch(/\.sidebar-hub__settings-trigger\s*\{[^}]*position:\s*relative;/);
    expect(indexCss).toMatch(/\.sync-toast-container\s*\{[^}]*width:\s*min\(420px,\s*calc\(100% - var\(--space-8\)\)\);/);

    // M3 & M4: mailbox list & detail/thread native ergonomics
    expect(indexCss).toMatch(/\.mailbox-list-scroll\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(indexCss).toMatch(/\.thread-detail__timeline\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(indexCss).toMatch(/\.mail-detail__native-header\s*\{[^}]*-webkit-user-select:\s*none;/);
    expect(indexCss).toMatch(/\.mail-batch-bar\s*\{[^}]*-webkit-user-select:\s*none;/);
    expect(indexCss).not.toMatch(/\.mail-detail__priority-btn:hover\s*\{[^}]*translateY/);
    expect(indexCss).not.toContain("max-width: calc(100vw - 24px)");

    // M5 & M6: Today drawers & Compose native scroll/selection ergonomics
    expect(todayCss).toMatch(/\.today-plan-drawer__body\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(todayCss).toMatch(/\.today-report-drawer__body\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(todayCss).toMatch(/\.today-command-bar,\s*\.today-page-header\s*\{[^}]*-webkit-user-select:\s*none;/);
    expect(composeCss).toMatch(/\.compose-form\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(composeCss).toMatch(/\.compose-editor\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(composeCss).toMatch(/\.compose-template-sheet__body\s*\{[^}]*overscroll-behavior:\s*contain;/);

    // M7, M8 & M9: Drafts/Recall, SearchView, ActionItems & LinkedActionsDialog native ergonomics
    expect(draftsCss).toMatch(/\.mail-drafts-list-scroll\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(indexCss).toMatch(/\.mail-recall-review-shell\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(searchCss).toMatch(/\.search-view__results-scroll\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(searchCss).toMatch(/\.search-view__header\s*\{[^}]*-webkit-user-select:\s*none;/);
    expect(todayCss).toMatch(/\.linked-actions-backdrop\s*\{[^}]*-webkit-backdrop-filter:\s*blur\(6px\);/);
    expect(todayCss).toMatch(/\.linked-actions-dialog\s*\{[^}]*max-height:\s*min\(84dvh,/);

    // M10, M11 & M12: Workbench, Governance & Global Modals native ergonomics
    expect(workbenchCss).toMatch(/\.workspace-modal-container\s*\{[^}]*max-height:\s*calc\(100dvh - var\(--space-8\)\);/);
    expect(workbenchCss).toMatch(/\.workspace-merge-modal\s*\{[^}]*max-height:\s*calc\(100dvh - var\(--space-8\)\);/);
    expect(desktopBridgeCss).toMatch(/\.app-shell-root\.zm-desktop-shell\s*\{[^}]*overscroll-behavior:\s*contain;/);
    expect(indexCss).toMatch(/\.confirm-modal,\s*\.hotkeys-modal,\s*\.status-modal-content\s*\{[^}]*max-height:\s*min\(86dvh,/);
  });

  it("enforces native edge-to-edge desktop chrome and single-row toolbars across views", () => {
    expect(tokensCss).toContain("--shell-desktop-outer-padding: 0px;");
    expect(tokensCss).toContain("--shell-desktop-outer-gap: 0px;");
    expect(tokensCss).toContain("--window-border-active:");
    expect(tokensCss).toContain("--window-border-inactive:");

    expect(searchCss).toContain('html[data-embed="desktop"][data-desktop-platform="macos"] .zymail-header');
    expect(searchCss).toContain('html[data-embed="desktop"][data-desktop-platform="macos"][data-window-fullscreen="true"] .zymail-header');
    expect(searchCss).toContain(".zymail-win-caption-btn--close:hover");
    expect(indexCss).toContain('html[data-embed="desktop"][data-desktop-platform="windows"][data-windows-build="win10"]');

    expect(todayCss).toMatch(/\.today-command-bar,\s*\.today-page-header\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(todayCss).not.toMatch(/\.today-command-center\s*\{[^}]*flex:\s*1\s+0\s+100%;/);
    expect(todayCss).toMatch(/\.today-report-toolbar\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(todayCss).toMatch(/\.today-report-tabs\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(indexCss).toMatch(/\.mail-detail__action-bar\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(indexCss).toMatch(/\.mail-detail__body-tools\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(indexCss).toMatch(/\.action-items-header\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(workbenchCss).toMatch(/\.knowledge-workbench__header\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(workbenchCss).toMatch(/\.knowledge-workbench__header-actions\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(workbenchCss).toContain('html[data-embed="desktop"] .workspace-surface[data-workspace-surface="knowledge-library"] > .workspace-split');

    // Keep desktop titlebar at 44px even in short windows so macOS traffic lights and Win11 HTMAXBUTTON stay aligned
    const shortHeightSearchBlock = /@media \(max-height: 740px\) \{([\s\S]*?)\n\}/.exec(searchCss)?.[1] ?? "";
    expect(shortHeightSearchBlock).not.toContain('html[data-embed="desktop"] .zymail-header');
    expect(searchCss).toMatch(/@container search \(max-width: 820px\)\s*\{[\s\S]*?\.search-view__title-row\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(searchCss).toMatch(/@container search \(max-width: 820px\)\s*\{[\s\S]*?\.search-view__result-actions\s*\{[^}]*flex-wrap:\s*nowrap;/);

    // Flush desktop split panes and footer corners across search, drafts, today, and mailbox views
    expect(indexCss).toContain('html[data-embed="desktop"] .search-view__body');
    expect(indexCss).toContain('html[data-embed="desktop"] .search-view__list-pane');
    expect(indexCss).toContain('html[data-embed="desktop"] .mail-drafts-panel');
    expect(indexCss).toContain('html[data-embed="desktop"] .today-workspace-container');
    expect(indexCss).toContain('html[data-embed="desktop"] .mailbox-panel__footer');

    // Compose Zen mode respects the 44px unified desktop titlebar; residual toolbars stay single-row
    expect(composeCss).toContain('html[data-embed="desktop"] .compose-shell.compose-view--zen');
    expect(composeCss).toMatch(/\.compose-toolbar\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(composeCss).toMatch(/\.compose-action-bar__actions\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(serviceStatusCss).toMatch(/\.sync-hero-actions\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(protectedRecipientsCss).toMatch(/\.protected-recipients-header\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(mailWorkspaceCss).toMatch(/\.mail-draft-detail-toolbar,[\s\S]*?\.mail-draft-detail-toolbar-left[\s\S]*?flex-wrap:\s*nowrap;/);
    expect(indexCss).toMatch(/\.jobs-panel__actions\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(indexCss).toMatch(/\.priority-rules-title-row\s*\{[^}]*flex-wrap:\s*nowrap;/);
  });

  it("loads today.css after index.css, removes conflicting legacy Today rules, and unifies scrollbars across modules", () => {
    const mainTsx = readFileSync(resolve(process.cwd(), "webui/src/main.tsx"), "utf8").replace(/\r\n/g, "\n");
    const todayPanelTsx = readFileSync(resolve(process.cwd(), "webui/src/components/TodayPanel.tsx"), "utf8").replace(/\r\n/g, "\n");
    const linkedActionsTsx = readFileSync(resolve(process.cwd(), "webui/src/components/LinkedActionsDialog.tsx"), "utf8").replace(/\r\n/g, "\n");
    const indexCssPos = mainTsx.indexOf('import "./index.css";');
    const todayCssPos = mainTsx.indexOf('import "./styles/today.css";');
    expect(indexCssPos).toBeGreaterThan(-1);
    expect(todayCssPos).toBeGreaterThan(indexCssPos);
    expect(todayPanelTsx).not.toContain('import "../styles/today.css";');
    expect(linkedActionsTsx).not.toContain('import "../styles/today.css";');

    expect(indexCss).not.toMatch(/^\.today-filter-chips\s*\{/m);
    expect(indexCss).not.toMatch(/^\.today-filter-chip\s*\{/m);

    expect(tokensCss).toContain("--scrollbar-thumb:");
    expect(tokensCss).toContain("--scrollbar-track:");
    expect(indexCss).toContain("scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);");
    expect(indexCss).toContain("@supports not (scrollbar-color: auto)");

    expect(todayCss).toMatch(/\.today-list-scroll\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(todayCss).toMatch(/\.today-work-detail__body\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(todayCss).toMatch(/\.today-overview\s*\{[^}]*overflow:\s*clip;/);
    expect(todayCss).toMatch(/\.today-overview__header\s*\{[^}]*z-index:\s*var\(--layer-raised\);/);
    expect(todayCss).toMatch(/\.today-done-popover--portal\s*\{[^}]*position:\s*fixed;/);
    expect(todayCss).toMatch(/\.today-filter-chip\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
    expect(todayCss).toMatch(/\.today-split-toggle__icon\s*\{[^}]*display:\s*inline-flex;/);
    expect(todayCss).not.toContain("@container today-page (max-width: 979px)");
    expect(indexCss).toMatch(/\.action-items-container\s*\{[^}]*padding:\s*0;[^}]*overflow:\s*hidden;/);
    expect(indexCss).toMatch(/\.action-items-container\s*>\s*\.archetype-canvas\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(workbenchCss).toMatch(/html\[data-embed="desktop"\]\s*\.knowledge-workbench\s*\{[^}]*padding:\s*0;/);
    expect(workbenchCss).toMatch(/\.workspace-list-container\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(workbenchCss).toMatch(/\.workspace-surface\[data-workspace-surface="knowledge-library"\]\s+\.workspace-detail\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(draftsCss).toMatch(/\.mail-drafts-list-scroll\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
    expect(serviceStatusCss).toMatch(/\.service-status-page\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
  });
});
