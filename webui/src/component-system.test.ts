import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  extractAtRuleBlockRanges,
  extractMediaBlocks,
  listManagedCssFiles,
  parseCssRules,
  readCssRuleBodies,
  stripCssCommentsPreserveLines,
} from "./test-utils/css-parser";

const SRC_ROOT = resolve(__dirname);
const readSrc = (rel: string) => readFileSync(resolve(SRC_ROOT, rel), "utf8");

function readRuleBodies(css: string, selector: string, options?: { topLevelOnly?: boolean }): string {
  const joined = readCssRuleBodies(css, selector, options);
  if (!joined) throw new Error(`CSS rule not found: ${selector}`);
  return joined;
}

describe("Component system unification contract (forms, switches, overlays, badges, kbd, empty states)", () => {
  it("declares form, switch, modal, badge, and kbd tokens plus global select optgroup/disabled defaults", () => {
    const tokensCss = readSrc("styles/tokens.css");
    const indexCss = readSrc("index.css");
    const uiCss = readSrc("styles/ui.css");

    for (const token of [
      "--input-height-sm: var(--control-sm);",
      "--input-height-md: var(--control-md);",
      "--input-bg: var(--surface-default);",
      "--input-border: var(--control-border-muted);",
      "--input-border-hover: var(--control-border-hover);",
      "--input-border-focus: var(--focus-color);",
      "--input-border-error: var(--accent-rose);",
      "--input-disabled-bg: var(--action-disabled-bg);",
      "--input-disabled-fg: var(--action-disabled-fg);",
      "--input-disabled-border: var(--action-disabled-border);",
      "--switch-width: 36px;",
      "--switch-height: 20px;",
      "--switch-thumb-size: 16px;",
      "--switch-thumb-offset: 2px;",
      "--switch-thumb-translate: 16px;",
      "--switch-thumb-bg: var(--color-white);",
      "--modal-width-sm: 440px;",
      "--modal-width-md: 560px;",
      "--modal-width-lg: 740px;",
      "--badge-height-xs: 18px;",
      "--badge-height-sm: 20px;",
      "--badge-height-md: 22px;",
      "--kbd-height-sm: 18px;",
      "--kbd-height-md: 22px;",
    ]) {
      expect(tokensCss, `tokens.css should declare ${token}`).toContain(token);
    }

    expect(indexCss).toContain("accent-color: var(--focus-color);");
    expect(readRuleBodies(indexCss, "select option")).toContain("background-color: var(--surface-default);");
    expect(readRuleBodies(indexCss, "select optgroup")).toContain("color: var(--text-primary);");
    expect(readRuleBodies(indexCss, "select:disabled")).toContain("background-color: var(--input-disabled-bg);");

    // :user-invalid must stay separated from [aria-invalid="true"] across all CSS for macOS 12.0-13.3 WKWebView.
    const invalidBlock = readRuleBodies(uiCss, '.zy-input[aria-invalid="true"]');
    expect(invalidBlock).toContain("border-color: var(--input-border-error);");
    const cssFiles = listManagedCssFiles(SRC_ROOT);
    for (const rel of cssFiles) {
      for (const rule of parseCssRules(readSrc(rel), { topLevelOnly: false })) {
        if (rule.selectors.some((selector) => selector.includes(":user-invalid"))) {
          for (const selector of rule.selectors) {
            expect(selector, `${rel}: mixed :user-invalid selector list`).toContain(":user-invalid");
          }
        }
      }
    }
  });

  it("unifies switches onto <Switch> with white thumb, zero dead switch CSS, and proper disabled tokens", () => {
    const uiCss = readSrc("styles/ui.css");
    const settingsCss = readSrc("styles/settings.css");
    const indexCss = readSrc("index.css");
    const desktopPrefsTsx = readSrc("components/DesktopPreferencesSection.tsx");
    const priorityRulesTsx = readSrc("components/PriorityRulesPanel.tsx");

    const track = readRuleBodies(uiCss, ".zy-switch__track");
    expect(track).toContain("width: var(--switch-width);");
    expect(track).toContain("height: var(--switch-height);");
    expect(readRuleBodies(uiCss, ".zy-switch__track::after")).toContain("background: var(--switch-thumb-bg);");

    expect(settingsCss).not.toContain(".settings-switch__track");
    expect(indexCss).not.toContain(".priority-rules-switch");
    expect(indexCss).not.toMatch(/\.priority-rules-drag-handle--disabled\s*\{[^}]*opacity:/);
    expect(readRuleBodies(indexCss, ".priority-rules-control:disabled")).toContain("var(--input-disabled-bg)");
    expect(readRuleBodies(readSrc("styles/protected-recipients.css"), ".protected-recipients-control:disabled")).toContain("var(--input-disabled-bg)");
    expect(readRuleBodies(readSrc("styles/workbench.css"), ".knowledge-policy-field__input:disabled")).toContain("var(--input-disabled-bg)");
    expect(readRuleBodies(readSrc("styles/workbench.css"), '.workspace-analysis-editor__actions button[type="submit"]:disabled')).toContain("var(--action-disabled-bg)");

    expect(desktopPrefsTsx).toContain("<Switch");
    expect(desktopPrefsTsx).not.toContain("settings-switch");
    expect(priorityRulesTsx).toContain("<Switch");
    expect(priorityRulesTsx).toContain("<EmptyState");
    expect(priorityRulesTsx).toContain("<Callout");
  });

  it("keeps settings.css coarse-pointer targets after unconditional rules and prevents overflow in Today/Index/Compose", () => {
    const settingsCss = stripCssCommentsPreserveLines(readSrc("styles/settings.css"));
    const coarseRanges = extractAtRuleBlockRanges(settingsCss, "@media (pointer: coarse)");
    expect(coarseRanges).toHaveLength(1);
    const beforeCoarse = settingsCss.slice(0, coarseRanges[0].start);
    for (const selector of [".settings-pref-select", ".settings-segmented", ".settings-segmented__item"]) {
      expect(readRuleBodies(beforeCoarse, selector).length, `base ${selector} must precede coarse block`).toBeGreaterThan(0);
    }
    const settingsCoarse = coarseRanges[0].body;
    expect(readRuleBodies(settingsCoarse, ".settings-pref-select")).toContain("min-height: var(--button-target-coarse);");
    expect(readRuleBodies(settingsCoarse, ".settings-segmented__item")).toContain("min-height: var(--button-target-coarse);");
    expect(readRuleBodies(settingsCoarse, ".settings-segmented")).toContain("height: auto;");
    expect(readRuleBodies(settingsCss, ".zy-select.settings-pref-select")).toContain("width: auto;");
    expect(readRuleBodies(settingsCss, ".settings-pref-row:first-child")).toContain("padding-top: 0;");
    expect(readRuleBodies(settingsCss, ".settings-pref-row:last-child")).toContain("padding-bottom: 0;");
    expect(settingsCss.slice(coarseRanges[0].end).trim()).toBe("");

    const indexCoarse = extractMediaBlocks(readSrc("index.css"), "@media (pointer: coarse)");
    expect(readRuleBodies(indexCoarse, ".segmented-control")).toContain("height: auto;");
    expect(readRuleBodies(indexCoarse, ".contact-header-recipient-chip")).toContain("min-height: var(--button-target-coarse);");
    expect(readRuleBodies(indexCoarse, ".mailbox-panel__footer--compact")).toContain("height: auto;");
    expect(readRuleBodies(indexCoarse, ".mailbox-panel__footer--compact .mailbox-limit-select select")).toContain("min-height: var(--button-target-coarse);");
    expect(readRuleBodies(indexCoarse, ".mailbox-panel__footer--compact .pagination-page-input")).toContain("min-width: var(--button-target-coarse);");

    const todayCoarse = extractMediaBlocks(readSrc("styles/today.css"), "@media (pointer: coarse)");
    expect(readRuleBodies(todayCoarse, ".today-drawer-tabs")).toContain("height: auto;");
    expect(readRuleBodies(todayCoarse, ".today-subnav")).toContain("height: auto;");
    expect(readRuleBodies(todayCoarse, ".today-queue-search__input")).toContain("min-height: var(--button-target-coarse);");

    const composeCss = readSrc("styles/compose.css");
    const composeNarrow = extractMediaBlocks(composeCss, "@media (max-width: 640px)");
    expect(readRuleBodies(composeNarrow, ".zy-kbd.compose-kbd-hint")).toContain("display: none;");
    expect(readRuleBodies(composeCss, ".zy-kbd.compose-undo-bar__kbd")).toContain("background: var(--compose-undo-kbd-bg);");
  });

  it("unifies modal radius, ConfirmModal scrollability, drawer layer stack, and overscroll containment", () => {
    const uiCss = readSrc("styles/ui.css");
    const commandPaletteCss = readSrc("styles/command-palette.css");
    const updateCss = readSrc("styles/update.css");
    const composeCss = readSrc("styles/compose.css");
    const todayCss = readSrc("styles/today.css");
    const onboardingCss = readSrc("styles/onboarding.css");
    const workbenchCss = readSrc("styles/workbench.css");

    expect(readRuleBodies(uiCss, ".zy-modal--sm")).toContain("overflow-y: auto;");
    expect(readRuleBodies(uiCss, ".zy-modal__message")).toContain("overflow-y: auto;");
    expect(readRuleBodies(uiCss, ".zy-lightbox__error")).toContain("color: var(--floating-island-fg);");
    expect(readRuleBodies(uiCss, ".zy-lightbox__toolbar")).toContain("flex-wrap: wrap;");

    for (const [name, css, selector] of [
      ["ui.css", uiCss, ".zy-modal"],
      ["command-palette.css", commandPaletteCss, "dialog.command-palette"],
      ["update.css", updateCss, ".software-update"],
      ["compose.css", composeCss, ".compose-modal"],
      ["today.css", todayCss, ".linked-actions-dialog"],
      ["onboarding.css", onboardingCss, ".onboarding-card"],
      ["workbench.css", workbenchCss, ".workspace-modal-container"],
      ["workbench.css", workbenchCss, ".workspace-merge-modal"],
    ] as const) {
      expect(readRuleBodies(css, selector), `${name} ${selector} radius`).toContain("border-radius: var(--radius-xl);");
    }

    expect(readRuleBodies(composeCss, ".compose-template-backdrop")).toContain("z-index: var(--layer-drawer);");
    expect(readRuleBodies(composeCss, ".compose-template-backdrop")).toContain("overscroll-behavior: contain;");
    expect(readRuleBodies(workbenchCss, ".workspace-drawer-overlay")).toContain("z-index: var(--layer-drawer);");
    expect(readRuleBodies(readSrc("index.css"), ".mail-draft-action-dock")).toContain("z-index: var(--layer-raised);");
    expect(readRuleBodies(onboardingCss, ".onboarding-card")).toContain("max-width: var(--modal-width-lg);");

    const todayMotion = extractMediaBlocks(todayCss, "@media (prefers-reduced-motion: reduce)");
    expect(todayMotion).toContain(".linked-actions-backdrop");
    const composeMotion = extractMediaBlocks(composeCss, "@media (prefers-reduced-motion: reduce)");
    expect(composeMotion).toContain(".compose-attachment-guard-modal");
  });

  it("removes static inline styles, fixes ContactHeader drawer bubbling, and adopts primitives in modified views", () => {
    for (const rel of [
      "components/ConfirmModal.tsx",
      "components/HotkeysHelpModal.tsx",
      "components/Badge.tsx",
    ]) {
      expect(readSrc(rel), `${rel} should not contain inline style={{`).not.toContain("style={{");
    }

    const contactHeaderTsx = readSrc("components/ContactHeader.tsx");
    expect(contactHeaderTsx).not.toMatch(/<span[^>]*\bonClick=/);
    expect(contactHeaderTsx).toContain("contact-header-main");
    expect(contactHeaderTsx).toContain('role="status"');
    expect(contactHeaderTsx).toContain("copyTimerRef");
    expect(contactHeaderTsx).toMatch(/aria-label=\{`复制收件人 \$\{contact\.name\} 的邮箱/);

    const settingsTsx = readSrc("components/SettingsPanel.tsx");
    expect(settingsTsx).not.toContain("<kbd");
    expect(settingsTsx).not.toContain("settings-pill--");
    expect(settingsTsx).toContain("<Kbd");
    expect(settingsTsx).toContain("<StatusBadge");
    expect(settingsTsx).toContain("<Callout");

    expect(readSrc("components/ActionItemsPanel.tsx")).toContain('<Kbd size="sm" variant={undoToast.tone === "warning" ? "default" : "inverted"}');
    expect(readSrc("components/TodayPanel.tsx")).toContain("<StatusBadge");
    expect(readSrc("components/HotkeysHelpModal.tsx")).toContain("<Kbd");
    expect(readSrc("components/HotkeysHelpModal.tsx")).not.toContain("hotkeys-modal__kbd");
  });

  it("keeps all keycap (<kbd>) styles monospace with tabular-nums, badge borders, and balanced forced-colors rules", () => {
    const uiCss = readSrc("styles/ui.css");
    const indexCss = readSrc("index.css");
    const commandPaletteCss = readSrc("styles/command-palette.css");
    const composeCss = readSrc("styles/compose.css");
    const todayCss = readSrc("styles/today.css");
    const searchCss = readSrc("styles/search.css");
    const serviceStatusCss = readSrc("styles/service-status.css");

    for (const [name, css, selector] of [
      ["ui.css", uiCss, ".zy-kbd"],
      ["command-palette.css", commandPaletteCss, ".command-palette__kbd"],
      ["command-palette.css", commandPaletteCss, ".command-palette__item-kbd"],
      ["index.css", indexCss, ".mail-draft-kbd"],
      ["compose.css", composeCss, ".compose-kbd"],
      ["compose.css", composeCss, ".compose-kbd-hint"],
      ["compose.css", composeCss, ".compose-undo-bar__kbd"],
      ["search.css", searchCss, ".global-mail-search__shortcut"],
      ["today.css", todayCss, ".today-kbd"],
      ["today.css", todayCss, ".today-plan-drawer__footer kbd"],
      ["today.css", todayCss, ".today-hotkey-hints kbd"],
    ] as const) {
      const body = readRuleBodies(css, selector);
      expect(body, `${name} ${selector} monospace`).toContain("font-family: var(--font-mono);");
      expect(body, `${name} ${selector} tabular-nums`).toContain("font-variant-numeric: tabular-nums;");
    }

    for (const selector of [".sync-activity-badge", ".service-status-badge"]) {
      expect(readRuleBodies(serviceStatusCss, selector)).toContain("border: var(--border-width) solid");
    }

    const mailWorkspaceCss = readSrc("styles/mail-workspace.css");
    expect(readRuleBodies(extractMediaBlocks(mailWorkspaceCss, "@media (max-width: 760px)"), ".mail-drafts-list .mailbox-panel__footer")).toContain("flex-wrap: wrap;");
    expect(readRuleBodies(extractMediaBlocks(mailWorkspaceCss, "@media (pointer: coarse)"), ".mail-drafts-list .mailbox-panel__footer")).toContain("flex-wrap: wrap;");

    const desktopBridgeCss = readSrc("styles/desktop-bridge.css");
    expect(desktopBridgeCss).not.toContain(".zm-desktop-email-suffix-group--invalid");
    expect(desktopBridgeCss).toContain(".zm-desktop-email-suffix-group:not(.zm-desktop-email-suffix-group--disabled):hover");

    const workbenchCss = readSrc("styles/workbench.css");
    expect(readRuleBodies(workbenchCss, ".workspace-analysis-editor__field .workspace-analysis-editor__textarea--body")).toContain("font-family: var(--font-mono);");
    expect(readRuleBodies(readSrc("index.css"), ".priority-rules-row--disabled .priority-rules-control")).toContain("border-color: var(--input-border);");

    expect(readRuleBodies(uiCss, ".zy-modal:focus")).toContain("outline: none;");
    expect(readRuleBodies(uiCss, ".zy-lightbox:focus")).toContain("outline: none;");
    expect(readRuleBodies(uiCss, ".zy-modal__body:focus-visible")).toContain("outline-offset: -2px;");
    expect(readRuleBodies(readSrc("styles/service-status.css"), ".sync-activity-row:focus-visible")).toContain("outline-offset: -2px;");

    const forcedBlock = extractMediaBlocks(uiCss, "@media (forced-colors: active)");
    const forcedExpectations: Array<[string, string]> = [
      [".zy-modal", "border: 1px solid CanvasText;"],
      [".zy-side-drawer", "border: 1px solid CanvasText;"],
      [".zy-lightbox__toolbar", "border: 1px solid CanvasText;"],
      [".compose-template-sheet", "border: 1px solid CanvasText;"],
      [".workspace-drawer-container", "border: 1px solid CanvasText;"],
      [".zy-badge", "border: 1px solid CanvasText;"],
      [".zy-priority-badge", "border: 1px solid CanvasText;"],
      [".zy-kbd", "border: 1px solid CanvasText;"],
      [".zy-kbd.compose-undo-bar__kbd", "border: 1px solid CanvasText;"],
      [".zy-callout", "border: 1px solid CanvasText;"],
      [".zy-empty-state", "border: 1px solid CanvasText;"],
      [".zy-switch__track", "border: 1px solid ButtonText;"],
      [".zy-switch__track::after", "background: ButtonText;"],
      [".zy-switch__input:checked + .zy-switch__track::after", "background: HighlightText;"],
      [".zy-switch__input:disabled + .zy-switch__track", "background: ButtonFace;"],
      [".zy-switch__input:disabled + .zy-switch__track::after", "background: GrayText;"],
      [".zy-modal__body:focus-visible", "outline-offset: -2px;"],
      [".sync-activity-row:focus-visible", "outline-offset: -2px;"],
    ];
    for (const [selector, expected] of forcedExpectations) {
      expect(readRuleBodies(forcedBlock, selector, { topLevelOnly: true }), `forced-colors should cover ${selector}`).toContain(expected);
    }
    expect(forcedBlock).not.toContain(".settings-switch__track");
    expect(forcedBlock).not.toContain(".priority-rules-switch");
  });
});
