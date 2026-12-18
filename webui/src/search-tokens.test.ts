import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8");
const indexCss = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8");
const searchCss = readFileSync(resolve(process.cwd(), "webui/src/styles/search.css"), "utf8");
const mailListTsx = readFileSync(resolve(process.cwd(), "webui/src/components/MailList.tsx"), "utf8");
const headerTsx = readFileSync(resolve(process.cwd(), "webui/src/components/Header.tsx"), "utf8");
const syncStatusTsx = readFileSync(resolve(process.cwd(), "webui/src/components/SyncStatusWidget.tsx"), "utf8");

/** Returns the CSS rule block for a selector, plus any pseudo-class variant of it. */
function readRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inSelectorList = new RegExp(`(?:^|[\\s,>])${escaped}(?![\\w-])`);
  return [...searchCss.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((match) => inSelectorList.test(match[1]))
    .map((match) => match[0])
    .join("\n");
}

describe("global search design token contract", () => {
  it("defines reusable layout and indicator primitives in the shared token file", () => {
    expect(tokensCss).toMatch(/--control-2xs:\s*14px;/);
    expect(tokensCss).toMatch(/--layout-search-max-width:\s*560px;/);
    expect(tokensCss).toMatch(/--layout-search-list-min-width:\s*320px;/);
    expect(tokensCss).toMatch(/--layout-search-list-track:\s*clamp\(300px, 32%, 384px\);/);
    expect(tokensCss).toMatch(/--layout-search-detail-track:\s*minmax\(0, 1fr\);/);
    expect(tokensCss).toMatch(/--layout-search-header-padding:\s*var\(--space-3\) var\(--space-4\);/);
    expect(tokensCss).toMatch(/--layout-search-body-padding:\s*var\(--space-2\);/);
    expect(tokensCss).toMatch(/--layout-search-detail-min-width:\s*460px;/);
    expect(tokensCss).toMatch(/--layout-search-list-compact-min-width:\s*240px;/);
    expect(tokensCss).toMatch(/--layout-search-detail-compact-min-width:\s*300px;/);
    expect(tokensCss).toMatch(/--layout-sync-popover-width:\s*320px;/);
    expect(tokensCss).toMatch(/--layer-header:\s*100;/);
    expect(tokensCss).toMatch(/--layer-popover:\s*120;/);
  });

  it("keeps search visual styles on product colors, typography, radius, spacing, and elevation tokens", () => {
    expect(searchCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(searchCss).not.toMatch(/rgba?\(/i);
    expect(searchCss).not.toMatch(/border-radius:\s*(?:\d|['"])/i);
    expect(searchCss).not.toMatch(/font-size:\s*(?:\d|['"])/i);
    expect(searchCss).not.toMatch(/font-weight:\s*(?:\d|['"])/i);
    expect(searchCss).not.toMatch(/(?:padding|margin|gap):[^;]*(?:\d+(?:px|rem|em)\b)/i);
    const boxShadowDeclarations = [...searchCss.matchAll(/box-shadow:\s*([^;]+);/gi)].map((match) => match[1].trim());
    expect(boxShadowDeclarations.length).toBeGreaterThan(0);
    expect(boxShadowDeclarations.every((value) => value.startsWith("var(--"))).toBe(true);
    expect(searchCss).not.toMatch(/transition:\s*all\b/i);
    expect(searchCss).toContain("var(--focus-ring)");
    expect(searchCss).toContain("var(--status-info-bg)");
    expect(searchCss).toContain("var(--status-success-bg)");
    expect(searchCss).toContain("var(--layout-search-max-width)");
    expect(searchCss).toContain("var(--layout-search-list-track)");
    expect(searchCss).toContain("var(--layout-search-detail-track)");
    expect(searchCss).toContain("var(--layout-search-header-padding)");
    expect(searchCss).toContain("var(--layer-popover)");
  });

  it("does not reference an undefined token from the search shell styles", () => {
    const declaredTokens = new Set([...`${tokensCss}\n${indexCss}`.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((match) => match[1]));
    const usedTokens = [...searchCss.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((match) => match[1]);
    expect([...new Set(usedTokens.filter((token) => !declaredTokens.has(token)))]).toEqual([]);
  });

  it("gives every search control a visible keyboard focus indicator", () => {
    const focusable = [
      ".sidebar-nav__item",
      ".mailbox-search-trigger",
      ".search-view__filter-chip",
      ".search-view__more-item",
      ".mail-row__match-attachment--action",
      ".global-mail-search__control",
    ];
    const withoutRing = focusable.filter((selector) => {
      const rule = readRule(selector);
      return !(rule.includes(":focus-visible") || rule.includes(":focus-within"))
        || !rule.includes("var(--focus-ring)");
    });
    expect(withoutRing).toEqual([]);
  });

  it("sizes the results more menu with a layout token and keeps a coarse-pointer target", () => {
    const menu = readRule(".search-view__more-menu");
    expect(menu).toContain("var(--layout-search-menu-min-width)");
    // Clamped to the container so a narrow viewport cannot push it off-screen.
    expect(menu).toContain("calc(100cqw - var(--space-4))");
    // A control-height token is not a width token; this guards that mix-up.
    expect(menu).not.toMatch(/min-width:\s*var\(--(?:control|button)-/);
    expect(tokensCss).toMatch(/--layout-search-menu-min-width:\s*160px;/);

    const coarse = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(searchCss)?.[1] || "";
    expect(coarse).toContain(".search-view__more-item");
    expect(coarse).toContain("var(--button-target-coarse)");

    // Narrow containers stack the result actions, so the menu must grow
    // rightward from the trigger instead of overflowing the left edge.
    const narrow = /@container search \(max-width: 820px\) \{([\s\S]*?)\n\}/.exec(searchCss)?.[1] || "";
    expect(narrow).toMatch(/\.search-view__more-menu\s*\{[^}]*left:\s*0;/);
  });

  it("keeps the shared result row free of visual inline styles", () => {
    expect(mailListTsx).not.toMatch(/\bstyle\s*=/);
  });

  it("keeps the tokenized header status controls free of visual inline styles", () => {
    expect(headerTsx).not.toMatch(/\bstyle\s*=/);
    expect(syncStatusTsx).not.toMatch(/\bstyle\s*=/);
  });
});
