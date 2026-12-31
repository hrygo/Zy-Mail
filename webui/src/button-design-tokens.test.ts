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
});
