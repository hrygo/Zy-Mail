import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const indexCss = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8");
const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8");
const linkedActionsDialog = readFileSync(resolve(process.cwd(), "webui/src/components/LinkedActionsDialog.tsx"), "utf8");
const onboardingModal = readFileSync(resolve(process.cwd(), "webui/src/components/OnboardingModal.tsx"), "utf8");
const onboardingCss = readFileSync(resolve(process.cwd(), "webui/src/styles/onboarding.css"), "utf8");
const unifiedBannerSlotSource = readFileSync(resolve(process.cwd(), "webui/src/components/UnifiedBannerSlot.tsx"), "utf8");
const sideDrawerSource = readFileSync(resolve(process.cwd(), "webui/src/components/ui/SideDrawer.tsx"), "utf8");
const mailDetailSource = readFileSync(resolve(process.cwd(), "webui/src/components/MailDetail.tsx"), "utf8");
const imageLightboxSource = readFileSync(resolve(process.cwd(), "webui/src/components/ImageLightbox.tsx"), "utf8");
const actionItemsPanelSource = readFileSync(resolve(process.cwd(), "webui/src/components/ActionItemsPanel.tsx"), "utf8");

function readCssRule(source: string, selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`CSS rule not found: ${selector}`);
  return match[1];
}

describe("Shared button design tokens", () => {
  it("uses the standard button heights and minimum heights", () => {
    for (const [selector, size, height] of [
      [".btn-xs", "xs", "24px"],
      [".btn-sm", "sm", "30px"],
      [".btn-md", "md", "36px"],
      [".btn-lg", "lg", "44px"],
    ]) {
      const rule = readCssRule(indexCss, selector);
      const token = `--button-height-${size}`;
      expect(rule).toContain(`height: var(${token})`);
      expect(rule).toContain(`min-height: var(${token})`);
      expect(tokensCss).toMatch(new RegExp(`${token}:\\s*${height};`));
    }
  });

  it("uses native control boundary tokens for secondary button states", () => {
    expect(readCssRule(indexCss, ".btn-secondary")).toContain("border-color: var(--native-control-border)");
    expect(readCssRule(indexCss, ".btn-secondary:hover:not(:disabled)")).toContain("border-color: var(--native-control-border-hover)");
    expect(tokensCss).toMatch(/--control-border:\s*var\(--color-slate-500\);/);
    expect(tokensCss).toMatch(/--control-border-hover:\s*var\(--color-slate-600\);/);
    expect(tokensCss).toMatch(/--native-control-border:\s*var\(--color-slate-300\);/);
    expect(tokensCss).toMatch(/--native-control-border-hover:\s*var\(--color-slate-400\);/);
  });

  it("uses shared xs/icon variants for compact App suggestion controls", () => {
    expect(unifiedBannerSlotSource).toContain('className="btn btn-xs btn-tint-amber"');
    expect(unifiedBannerSlotSource).toContain('className="btn btn-xs btn-secondary"');
    expect(sideDrawerSource).toContain('className="btn btn-icon btn-ghost"');
  });

  it("uses standard secondary geometry and focus for the MailDetail back control", () => {
    expect(mailDetailSource).toContain('className="btn btn-md btn-secondary mail-detail__back"');
    expect(mailDetailSource).not.toContain("MAIL_DETAIL_BACK_STYLE");
    expect(readCssRule(indexCss, ".btn:focus-visible")).toContain("outline: 2px solid var(--focus-color)");
  });

  it("uses standard sizes for linked-action and onboarding dialog buttons", () => {
    const buttonGroup = linkedActionsDialog.match(
      /<div className="linked-actions-buttons">([\s\S]*?)<\/div>/,
    )?.[1];
    expect(buttonGroup).toBeDefined();

    const buttonClasses = [...buttonGroup!.matchAll(/className="([^"]+)"/g)]
      .map((match) => match[1].split(/\s+/));
    expect(buttonClasses).toHaveLength(3);
    expect(buttonClasses.every((classes) => classes.includes("btn-md"))).toBe(true);

    const onboardingGroup = onboardingModal.match(
      /<div className="onboarding-btn-group">([\s\S]*?)<\/div>/,
    )?.[1];
    expect(onboardingGroup).toBeDefined();
    const onboardingButtonClasses = [...onboardingGroup!.matchAll(/className="([^"]+)"/g)]
      .map((match) => match[1].split(/\s+/));
    expect(onboardingButtonClasses).toHaveLength(2);
    expect(onboardingButtonClasses.every((classes) => classes.includes("btn-lg"))).toBe(true);

    const localGeometryOverride = onboardingCss.match(
      /\.onboarding-btn-group\s+\.btn\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(localGeometryOverride).not.toMatch(/(?:height|min-height|padding|font-size|border-radius)\s*:/);
    expect(readCssRule(onboardingCss, ".onboarding-btn-group .btn-primary")).toContain("var(--action-primary-bg)");
    expect(readCssRule(onboardingCss, ".onboarding-btn-group .btn-primary:hover:not(:disabled)")).toContain("var(--action-primary-hover-bg)");
    expect(readCssRule(onboardingCss, ".onboarding-btn-group .btn-secondary:hover:not(:disabled)")).toContain("border-color: var(--control-border-hover)");
  });

  it("uses shared geometry for onboarding close, skip, and stepper controls", () => {
    expect(onboardingModal).toContain('className="btn btn-icon btn-ghost onboarding-close-btn"');
    expect(onboardingModal).toContain('className="btn btn-sm btn-ghost onboarding-footer-skip-btn"');

    const stepTabRule = readCssRule(onboardingCss, ".onboarding-step-tab");
    expect(stepTabRule).toContain("min-height: var(--button-height-md)");
    expect(stepTabRule).toContain("border-radius: var(--radius-md)");

    const coarseRules = onboardingCss.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(readCssRule(coarseRules, ".onboarding-step-tab")).toContain("min-height: var(--button-target-coarse)");
    expect(readCssRule(coarseRules, ".onboarding-step-tab")).toContain("min-width: var(--button-target-coarse)");
  });

  it("uses shared button sizes and states for ImageLightbox controls", () => {
    expect([...imageLightboxSource.matchAll(/className="btn btn-icon btn-secondary zymail-lightbox-control(?: zymail-lightbox-control--close)?"/g)]).toHaveLength(3);
    expect([...imageLightboxSource.matchAll(/className="btn btn-sm btn-secondary zymail-lightbox-control"/g)]).toHaveLength(2);
    expect(imageLightboxSource).not.toMatch(/const controlStyle|style=\{controlStyle\}|width:\s*34/);
  });

  it("uses the shared icon-ghost button tokens for the task completion checkbox", () => {
    expect(actionItemsPanelSource).toContain('className="btn btn-icon btn-ghost action-item__complete-button action-item-card__checkbox"');
    const localGeometry = indexCss.match(/\.action-item__complete-button\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(localGeometry).not.toMatch(/(?:height|min-height|padding|font-size|font-weight|border-radius)\s*:/);
  });

  it("keeps desktop icon buttons at 30 by 30 pixels", () => {
    const rule = readCssRule(indexCss, ".btn-icon");
    expect(rule).toContain("width: var(--button-icon-size)");
    expect(rule).toContain("height: var(--button-icon-size)");
    expect(tokensCss).toMatch(/--button-icon-size:\s*30px;/);
  });

  it("expands button hit areas to 44 by 44 pixels for coarse pointers", () => {
    const mediaStart = indexCss.indexOf("@media (pointer: coarse)");
    expect(mediaStart).toBeGreaterThan(-1);
    const coarseRules = indexCss.slice(mediaStart);
    expect(readCssRule(coarseRules, ".btn")).toContain("min-width: var(--button-target-coarse)");
    expect(readCssRule(coarseRules, ".btn")).toContain("min-height: var(--button-target-coarse)");
    const iconRule = readCssRule(coarseRules, ".btn-icon");
    expect(iconRule).toContain("width: var(--button-target-coarse)");
    expect(iconRule).toContain("height: var(--button-target-coarse)");
    expect(tokensCss).toMatch(/--button-target-coarse:\s*44px;/);
  });

  it("uses semantic tokens for primary and destructive button states", () => {
    expect(readCssRule(indexCss, ".btn-primary")).toContain("var(--action-primary-bg)");
    expect(readCssRule(indexCss, ".btn-primary")).toContain("var(--action-primary-fg)");
    expect(readCssRule(indexCss, ".btn-primary:hover:not(:disabled)")).toContain("var(--action-primary-hover-bg)");
    expect(readCssRule(indexCss, ".btn-primary:active:not(:disabled)")).toContain("var(--action-primary-pressed-bg)");

    expect(readCssRule(indexCss, ".btn-danger")).toContain("var(--action-danger-bg)");
    expect(readCssRule(indexCss, ".btn-danger")).toContain("var(--action-danger-fg)");
    expect(readCssRule(indexCss, ".btn-danger:hover:not(:disabled)")).toContain("var(--action-danger-hover-bg)");
    expect(readCssRule(indexCss, ".btn-danger:active:not(:disabled)")).toContain("var(--action-danger-pressed-bg)");
  });

  it("uses shared semantic status roles for every tinted button and hover state", () => {
    for (const [variant, status] of [["blue", "info"], ["green", "success"], ["amber", "warning"], ["rose", "danger"]]) {
      const base = readCssRule(indexCss, `.btn-tint-${variant}`);
      const hover = readCssRule(indexCss, `.btn-tint-${variant}:hover:not(:disabled)`);
      expect(base).toContain(`background: var(--status-${status}-bg)`);
      expect(base).toContain(`color: var(--status-${status}-fg)`);
      expect(base).toContain(`border-color: var(--status-${status}-border)`);
      expect(hover).toContain(`background: var(--status-${status}-hover-bg)`);
      expect(hover).toContain(`color: var(--status-${status}-hover-fg)`);
      expect(hover).toContain(`border-color: var(--status-${status}-hover-border)`);
    }
  });

  it("uses a shared two-pixel focus indicator and preserves visible separation", () => {
    const focusRule = readCssRule(indexCss, ".btn:focus-visible");
    expect(focusRule).toContain("outline: 2px solid var(--focus-color)");
    expect(focusRule).toContain("outline-offset: 2px");
    expect(tokensCss).toMatch(/--focus-ring:\s*0 0 0 2px var\(--focus-color\);/);
  });

  it("uses shared focus color and geometry across every app-shell focus-visible rule", () => {
    const source = indexCss.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    const focusRules = [...source.matchAll(/([^{}]+:focus-visible[^{}]*)\s*\{([^{}]*)\}/g)];
    const declarationsBySelector = new Map<string, string[]>();
    for (const match of focusRules) {
      const selectors = match[1].split(",").map((selector) => selector.trim())
        .filter((selector) => selector.includes(":focus-visible"));
      for (const selector of selectors) {
        declarationsBySelector.set(selector, [...(declarationsBySelector.get(selector) ?? []), match[2]]);
      }
    }

    const violations = [...declarationsBySelector].flatMap(([selector, declarations]) => {
      const rule = declarations.join("\n");
      const usesSharedRing = /box-shadow\s*:\s*var\(--focus-ring\)\s*;/.test(rule);
      const usesSharedOutline = /outline\s*:\s*2px\s+solid\s+var\(--focus-color\)\s*;/.test(rule)
        && /outline-offset\s*:\s*2px\s*;/.test(rule);
      const keepsDraftFocusInsideScrollViewport = /\.mail-draft-item:focus-visible/.test(selector)
        && /outline\s*:\s*2px\s+solid\s+var\(--focus-color\)\s*;/.test(rule)
        && /outline-offset\s*:\s*-2px\s*;/.test(rule);

      return usesSharedRing || usesSharedOutline || keepsDraftFocusInsideScrollViewport
        ? []
        : [{ selector, rule: rule.trim() }];
    });

    expect(focusRules.length).toBeGreaterThan(10);
    expect(violations).toEqual([]);
  });

  it("does not reduce disabled button contrast with blanket opacity", () => {
    const disabledRule = readCssRule(indexCss, ".btn:disabled");
    expect(disabledRule).not.toMatch(/opacity\s*:/);
    expect(disabledRule).toContain("var(--action-disabled-fg)");
    expect(disabledRule).toContain("var(--action-disabled-bg)");
    expect(disabledRule).toContain("var(--action-disabled-border)");
  });

  it("uses shared geometry, color, and focus tokens for action-item filters and delete control", () => {
    const fieldRule = readCssRule(indexCss, ".action-items-select-field");
    expect(fieldRule).toContain("min-height: var(--native-action-height)");
    expect(fieldRule).toContain("border: var(--border-width) solid var(--native-control-border)");
    expect(fieldRule).toContain("border-radius: var(--radius-md)");
    expect(fieldRule).toContain("background: var(--surface-default)");
    expect(readCssRule(indexCss, ".action-items-select-field:hover")).toContain("border-color: var(--native-control-border-hover)");
    expect(readCssRule(indexCss, ".action-items-select-field:hover")).toContain("background: var(--surface-hover)");
    const fieldFocusWithin = readCssRule(indexCss, ".action-items-select-field:focus-within");
    expect(fieldFocusWithin).toContain("border-color: var(--focus-color)");
    expect(fieldFocusWithin).toContain("box-shadow: var(--focus-ring)");
    expect(readCssRule(indexCss, ".action-items-filter-toggle")).toContain("min-height: var(--native-action-height)");
    expect(readCssRule(indexCss, ".action-items-status-option input:focus-visible + span")).toContain("outline: 2px solid var(--focus-color)");
    expect(actionItemsPanelSource).toContain('className="action-item-card__more-item action-item-card__more-item--danger action-item__delete-button"');
    expect(actionItemsPanelSource).toContain('aria-label={`删除行动项“${item.description || item.task}”`}');

    const coarseStart = indexCss.indexOf("@media (pointer: coarse)");
    expect(coarseStart).toBeGreaterThan(-1);
    const coarseRules = indexCss.slice(coarseStart);
    const actionFilterCoarse = coarseRules.match(/\.action-items-status-control,\s*\.action-items-status-option,\s*\.action-items-filter-toggle,\s*\.action-items-select-field,\s*\.action-items-select[^{]*\{([^}]*)\}/)?.[1] ?? "";
    expect(actionFilterCoarse).toContain("min-height: var(--button-target-coarse)");
  });

  it("aligns Today filter chips to shared control boundary, height, and coarse-pointer target tokens", () => {
    const todayCss = readFileSync(resolve(process.cwd(), "webui/src/styles/today.css"), "utf8");
    const chip = readCssRule(todayCss, ".today-filter-chip");
    expect(chip).toContain("height: var(--button-height-xs)");
    expect(chip).toContain("min-height: var(--button-height-xs)");
    expect(chip).toContain("border: var(--border-width) solid var(--control-border)");
    expect(chip).toContain("background: var(--surface-default)");
    expect(chip).toContain("color: var(--text-muted)");
    expect(readCssRule(todayCss, ".today-filter-chip:hover")).toContain("border-color: var(--control-border-hover)");

    const chipCoarseStart = todayCss.indexOf("@media (pointer: coarse)");
    expect(chipCoarseStart).toBeGreaterThan(-1);
    const chipCoarse = todayCss.slice(chipCoarseStart).match(/\.today-filter-chip\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(chipCoarse).toContain("min-height: var(--button-target-coarse)");
    expect(chipCoarse).toContain("height: var(--button-target-coarse)");
  });

  it("re-asserts the 44px coarse-pointer target after Today's own button and chip geometry", () => {
    const todayCss = readFileSync(resolve(process.cwd(), "webui/src/styles/today.css"), "utf8");
    const start = todayCss.lastIndexOf("@media (pointer: coarse)");
    expect(start).toBeGreaterThan(-1);

    let depth = 0;
    let end = start;
    for (let index = todayCss.indexOf("{", start); index < todayCss.length; index += 1) {
      if (todayCss[index] === "{") depth += 1;
      else if (todayCss[index] === "}") {
        depth -= 1;
        if (depth === 0) { end = index; break; }
      }
    }
    const block = todayCss.slice(start, end + 1);
    const tail = todayCss.slice(end + 1);

    // Today re-sizes `.btn` and `.today-filter-chip` with page- and detail-scoped selectors, so the
    // coarse override only holds if it comes last and matches at least that specificity.
    expect(tail).not.toMatch(/\.today-filter-chip/);
    expect(tail).not.toMatch(/\.today-page[^{]*\.btn/);
    expect(block).toContain(".today-page .today-filter-chip");
    expect(block).toContain(".today-page .btn.btn-sm");
    expect(block).toContain(".today-page .today-header-actions .btn");

    const chipCoarse = block.match(/\.today-page \.today-filter-chip\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(chipCoarse).toContain("height: var(--button-target-coarse)");
    expect(chipCoarse).toContain("min-height: var(--button-target-coarse)");
    expect(chipCoarse).toContain("min-width: var(--button-target-coarse)");

    const buttonCoarse = block.match(/\.today-page \.btn,\s*\.today-page \.btn\.btn-sm[^{]*\{([^}]*)\}/)?.[1] ?? "";
    expect(buttonCoarse).toContain("min-height: var(--button-target-coarse)");
    expect(buttonCoarse).toContain("min-width: var(--button-target-coarse)");
  });

  it("enforces unified touch-action, tokenized sizing, icon scaling, active, busy, and ghost-disabled states", () => {
    const uiCss = readFileSync(resolve(process.cwd(), "webui/src/styles/ui.css"), "utf8");
    const baseBtn = readCssRule(indexCss, ".btn");
    expect(baseBtn).toContain("touch-action: manipulation");
    expect(baseBtn).toContain("gap: var(--button-gap)");
    expect(baseBtn).toContain("var(--native-transition-fast)");
    expect(baseBtn).toContain("transform var(--native-transition-fast)");

    // Variant rules inherit .btn's unified transition including transform
    for (const variant of [".btn-primary", ".btn-secondary", ".btn-ghost"]) {
      expect(readCssRule(indexCss, variant)).not.toMatch(/\btransition\s*:/);
    }

    expect(readCssRule(indexCss, ".btn-xs")).toContain("padding: 0 var(--button-padding-x-xs)");
    expect(readCssRule(indexCss, ".btn-sm")).toContain("padding: 0 var(--button-padding-x-sm)");
    expect(readCssRule(indexCss, ".btn-sm")).toContain("font-size: var(--font-sm)");
    expect(readCssRule(indexCss, ".btn-md")).toContain("padding: 0 var(--button-padding-x-md)");
    expect(readCssRule(indexCss, ".btn-lg")).toContain("padding: 0 var(--button-padding-x-lg)");

    for (const size of ["xs", "sm", "md", "lg"]) {
      const iconSized = readCssRule(indexCss, `.btn-icon.btn-${size}`);
      expect(iconSized).toContain(`width: var(--button-height-${size})`);
      expect(iconSized).toContain(`height: var(--button-height-${size})`);
    }

    for (const variant of ["blue", "green", "amber", "rose"]) {
      expect(readCssRule(indexCss, `.btn-tint-${variant}:active:not(:disabled)`)).toContain("box-shadow: none");
    }

    expect(indexCss).toContain('.btn[aria-disabled="true"]');
    expect(indexCss).toContain('.btn[aria-busy="true"]');
    expect(indexCss).toMatch(/\.btn-ghost:disabled,[\s\S]*?background:\s*var\(--color-transparent\);[\s\S]*?color:\s*var\(--text-disabled\);/);

    const reducedStart = indexCss.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedStart).toBeGreaterThan(-1);
    const reducedBlock = indexCss.slice(reducedStart);
    expect(reducedBlock).toContain(".btn:active");
    expect(reducedBlock).toContain("transform: none");

    const forcedStart = uiCss.indexOf("@media (forced-colors: active)");
    expect(forcedStart).toBeGreaterThan(-1);
    const forcedBlock = uiCss.slice(forcedStart);
    expect(forcedBlock).toContain("border: 1px solid ButtonText");
    expect(forcedBlock).toContain("background: Highlight");
    expect(forcedBlock).toContain("color: GrayText");
  });

  it("removes blanket opacity washout on disabled buttons and inline/classless button markup", () => {
    const desktopBridgeCss = readFileSync(resolve(process.cwd(), "webui/src/styles/desktop-bridge.css"), "utf8");
    const workbenchCss = readFileSync(resolve(process.cwd(), "webui/src/styles/workbench.css"), "utf8");
    const updateCss = readFileSync(resolve(process.cwd(), "webui/src/styles/update.css"), "utf8");
    const dailyScheduleCss = readFileSync(resolve(process.cwd(), "webui/src/styles/daily-schedule-guide.css"), "utf8");

    expect(readCssRule(desktopBridgeCss, ".zm-desktop-btn-secondary:disabled")).not.toMatch(/opacity\s*:/);
    expect(readCssRule(workbenchCss, ".workspace-btn-create:disabled")).not.toMatch(/opacity\s*:/);
    expect(readCssRule(workbenchCss, ".knowledge-detail-btn:disabled")).not.toMatch(/opacity\s*:/);
    expect(readCssRule(updateCss, '.software-update .btn[aria-disabled="true"]')).not.toMatch(/opacity\s*:/);
    expect(readCssRule(dailyScheduleCss, '.daily-schedule__actions .btn[aria-disabled="true"]')).not.toMatch(/opacity\s*:/);

    expect(mailDetailSource).not.toMatch(/handleOverrideClassification\("P0"\)[\s\S]{0,180}style=\{\{/);
    expect(mailDetailSource).toContain("mail-detail__override-item mail-detail__override-item--danger");
    expect(mailDetailSource).not.toMatch(/打包下载已禁用[\s\S]{0,40}style=\{\{/);

    const scanButtonOpenTags = (src: string): string[] => {
      const tags: string[] = [];
      let i = 0;
      while (true) {
        const idx = src.indexOf("<button", i);
        if (idx === -1) break;
        if (/[a-zA-Z0-9_-]/.test(src[idx + 7] || "")) { i = idx + 7; continue; }
        let j = idx + 7;
        let brace = 0;
        let quote: string | null = null;
        while (j < src.length) {
          const ch = src[j];
          if (quote) {
            if (ch === "\\" && j + 1 < src.length) { j += 2; continue; }
            if (ch === quote) quote = null;
          } else {
            if (ch === '"' || ch === "'" || ch === "`") quote = ch;
            else if (ch === "{") brace += 1;
            else if (ch === "}") brace = Math.max(0, brace - 1);
            else if (ch === ">" && brace === 0) break;
          }
          j += 1;
        }
        tags.push(src.slice(idx, j + 1));
        i = j + 1;
      }
      return tags;
    };

    for (const rel of [
      "webui/src/components/MailboxListPanel.tsx",
      "webui/src/components/ThreadDetail.tsx",
      "webui/src/components/ThreadTimeline.tsx",
      "webui/src/workspace/KnowledgeEditor.tsx",
      "webui/src/workspace/KnowledgeLibrary.tsx",
    ]) {
      const src = readFileSync(resolve(process.cwd(), rel), "utf8");
      const bareButtons = scanButtonOpenTags(src).filter((tag) => !/\bclassName\s*=/.test(tag));
      expect(bareButtons, `${rel} should not contain classless <button> elements`).toHaveLength(0);
    }
  });

  it("ensures every primary custom button, tab, segmented, and menu-item class declares :focus-visible", () => {
    const cssFiles = [
      "webui/src/index.css",
      "webui/src/styles/today.css",
      "webui/src/styles/workbench.css",
      "webui/src/styles/service-status.css",
      "webui/src/styles/search.css",
    ];
    const allCss = cssFiles.map((rel) => readFileSync(resolve(process.cwd(), rel), "utf8")).join("\n");
    const required = [
      ".segmented-btn",
      ".sync-segmented-btn",
      ".today-pill-btn",
      ".today-text-button",
      ".today-subnav-tab",
      ".today-drawer-tab",
      ".today-report-tab",
      ".today-report-more-item",
      ".knowledge-detail-btn",
      ".workspace-btn-warning",
      ".workspace-analysis-editor__close",
      ".mail-detail__tab",
      ".mail-detail__override-item",
      ".mailbox-filter-popover__item",
      ".action-item-card__more-item",
      ".zymail-header__sync-menu-item",
      ".search-view__saved-apply",
      ".search-view__saved-remove",
    ];
    for (const selector of required) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(allCss, `${selector} must declare :focus-visible`).toMatch(new RegExp(`${escaped}[^{]*:focus-visible`));
    }
  });

  it("enforces zero button disabled opacity/cursor:wait and zero broken transition shorthands across all stylesheets", () => {
    const cssRelFiles = [
      "webui/src/index.css",
      "webui/src/styles/command-palette.css",
      "webui/src/styles/compose.css",
      "webui/src/styles/daily-schedule-guide.css",
      "webui/src/styles/desktop-bridge.css",
      "webui/src/styles/drafts.css",
      "webui/src/styles/mail-workspace.css",
      "webui/src/styles/onboarding.css",
      "webui/src/styles/protected-recipients.css",
      "webui/src/styles/search.css",
      "webui/src/styles/service-status.css",
      "webui/src/styles/settings.css",
      "webui/src/styles/today.css",
      "webui/src/styles/ui.css",
      "webui/src/styles/update.css",
      "webui/src/styles/workbench.css",
    ];
    const allowedOpacityDisabledSelectors = [
      ".priority-rules-toggle input:disabled + .priority-rules-switch",
      ".protected-recipients-add-row:has(input:disabled)",
    ];
    const opacityViolations: string[] = [];
    const waitViolations: string[] = [];
    const brokenTransitions: string[] = [];

    for (const rel of cssRelFiles) {
      const raw = readFileSync(resolve(process.cwd(), rel), "utf8");
      const masked = raw.replace(/\/\*[\s\S]*?\*\//g, "");
      const lines = masked.split("\n");
      lines.forEach((line, i) => {
        if (/var\(--transition-[^)]+\)\s+(ease|linear|cubic-bezier)/.test(line)) {
          brokenTransitions.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      });

      for (const match of masked.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = match[1].trim().replace(/\s+/g, " ");
        const body = match[2];
        if (!/:disabled\b/.test(selector)) continue;
        if (allowedOpacityDisabledSelectors.some((allowed) => selector.includes(allowed))) continue;
        const isInputOnly = selector.split(",").every((part) => /\b(input|select|textarea):disabled\b/.test(part.trim()));
        if (isInputOnly) continue;
        if (/\bopacity\s*:/.test(body)) opacityViolations.push(`${rel}: ${selector}`);
        if (/\bcursor\s*:\s*wait\b/.test(body)) waitViolations.push(`${rel}: ${selector}`);
      }
    }

    expect(brokenTransitions).toEqual([]);
    expect(opacityViolations).toEqual([]);
    expect(waitViolations).toEqual([]);
  });

  it("unifies all 8 segmented controls onto --native-action-height, --native-segmented-track-*, and --native-segmented-thumb-fg", () => {
    const draftsCss = readFileSync(resolve(process.cwd(), "webui/src/styles/drafts.css"), "utf8");
    const settingsCss = readFileSync(resolve(process.cwd(), "webui/src/styles/settings.css"), "utf8");
    const serviceStatusCss = readFileSync(resolve(process.cwd(), "webui/src/styles/service-status.css"), "utf8");
    const todayCss = readFileSync(resolve(process.cwd(), "webui/src/styles/today.css"), "utf8");

    const tracks: Array<[string, string, string]> = [
      ["index.css", indexCss, ".segmented-control"],
      ["index.css", indexCss, ".mailbox-mode-switch"],
      ["index.css", indexCss, ".action-items-status-control"],
      ["drafts.css", draftsCss, ".mail-drafts-filter-chips"],
      ["drafts.css", draftsCss, ".mail-draft-view-tabs"],
      ["settings.css", settingsCss, ".settings-segmented"],
      ["service-status.css", serviceStatusCss, ".sync-segmented"],
      ["today.css", todayCss, ".today-segmented"],
    ];
    const readTopLevelRule = (css: string, selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "m"));
      if (!match) throw new Error(`Top-level CSS rule not found: ${selector}`);
      return match[1];
    };
    for (const [name, css, selector] of tracks) {
      const rule = readTopLevelRule(css, selector);
      expect(rule, `${name} ${selector} height`).toContain("height: var(--native-action-height)");
      expect(rule, `${name} ${selector} track bg`).toContain("var(--native-segmented-track-bg)");
      expect(rule, `${name} ${selector} track border`).toContain("var(--native-segmented-track-border)");
    }

    const activeThumbs: Array<[string, string, string]> = [
      ["index.css", indexCss, ".segmented-btn--active"],
      ["index.css", indexCss, ".mailbox-mode-switch__option--active"],
      ["index.css", indexCss, ".action-items-status-option--active,\n.action-items-status-option--active:hover"],
      ["drafts.css", draftsCss, ".mail-drafts-filter-chip.active"],
      ["drafts.css", draftsCss, ".mail-draft-view-tabs .mail-draft-tab-btn.active"],
      ["settings.css", settingsCss, ".settings-segmented__item--active"],
      ["service-status.css", serviceStatusCss, ".sync-segmented-btn.is-active"],
      ["today.css", todayCss, ".today-segmented-btn--active"],
    ];
    for (const [name, css, selector] of activeThumbs) {
      const rule = readCssRule(css, selector);
      expect(rule, `${name} ${selector} thumb fg`).toContain("color: var(--native-segmented-thumb-fg)");
    }

    // Remove stale duplicated Drafts segmented/tab blocks from index.css
    expect(indexCss).not.toMatch(/^\.mail-drafts-filter-chips\s*\{/m);
    expect(indexCss).not.toMatch(/^\.mail-drafts-filter-chip\s*\{/m);
    expect(indexCss).not.toMatch(/^\.mail-draft-tabs-nav\s*\{/m);
    expect(indexCss).not.toMatch(/^\.mail-draft-tab-btn\s*\{/m);
  });

  it("ensures all sub-page stylesheets declare coarse-pointer targets, key :focus-visible rules, and clean TSX button semantics", () => {
    const coarseRequired = [
      "webui/src/index.css",
      "webui/src/styles/ui.css",
      "webui/src/styles/today.css",
      "webui/src/styles/drafts.css",
      "webui/src/styles/mail-workspace.css",
      "webui/src/styles/workbench.css",
      "webui/src/styles/compose.css",
      "webui/src/styles/search.css",
      "webui/src/styles/settings.css",
      "webui/src/styles/service-status.css",
      "webui/src/styles/command-palette.css",
      "webui/src/styles/onboarding.css",
      "webui/src/styles/protected-recipients.css",
    ];
    for (const rel of coarseRequired) {
      const css = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(css, `${rel} must declare @media (pointer: coarse)`).toContain("@media (pointer: coarse)");
    }

    const agentPromptTsx = readFileSync(resolve(process.cwd(), "webui/src/components/AgentPromptAction.tsx"), "utf8");
    expect(agentPromptTsx).not.toMatch(/<button[^>]*\bstyle=\{\{/);
    expect(agentPromptTsx).toContain('compact ? "btn-xs" : "btn-sm"');

    const knowledgeSourceTsx = readFileSync(resolve(process.cwd(), "webui/src/workspace/KnowledgeSourceDrawer.tsx"), "utf8");
    expect(knowledgeSourceTsx).toContain('aria-label="关闭来源" title="关闭来源"');

    const todayWorkListTsx = readFileSync(resolve(process.cwd(), "webui/src/components/TodayWorkList.tsx"), "utf8");
    expect(todayWorkListTsx).not.toContain("加载工作中...");
  });
});
