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
    expect(list310).toContain(".mailbox-panel__footer .mailbox-pagination__range");
    expect(list310).toContain(".mail-batch-bar__actions");

    expect(indexCss).toMatch(/\.jobs-panel__summary-card\s*\{[^}]*repeat\(auto-fit,\s*minmax\(/);
    expect(searchCss).toMatch(/@media \(max-width: 480px\)\s*\{[\s\S]*?\.zymail-header/);
  });

  it("caps primary list rails consistently at 348px on web and collapses workbench safely without trapping fixed modals", () => {
    expect(tokensCss).toContain("--shell-list-width: clamp(284px, 22.8vw, 348px);");
    expect(tokensCss).toContain("--workspace-mail-list-width: var(--shell-list-width);");
    expect(tokensCss).toContain("--mail-workspace-list-width: var(--shell-list-width);");
    expect(tokensCss).toContain("--shell-split-rail: var(--shell-list-width);");
    expect(tokensCss).toContain("--layout-search-list-track: clamp(300px, 32%, 384px);");
    expect(indexCss).toContain("--layout-search-list-track: clamp(260px, 32%, 348px);");
    const workbenchRoot = /\.knowledge-workbench\s*\{([^}]*)\}/.exec(workbenchCss)?.[1] ?? "";
    expect(workbenchRoot).not.toContain("container-type:");
    expect(workbenchCss).toMatch(/@media \(max-width: 760px\)\s*\{[\s\S]*?\.workspace-master-detail/);
  });

  it("prevents title wrapping, draft chip truncation, sidebar badge wrapping, and knowledge-library split override in narrow containers", () => {
    expect(indexCss).toMatch(/\.mailbox-panel__title-row h2,\s*\.mailbox-panel__title\s*\{[^}]*white-space:\s*nowrap;/);
    expect(indexCss).toMatch(/\.mail-drafts-title-copy h2\s*\{[^}]*white-space:\s*nowrap;/);
    expect(indexCss).toMatch(/@container mailbox-list \(max-width: 310px\)\s*\{[\s\S]*?\.mailbox-panel__count\s*\{\s*display:\s*none;/);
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
});
