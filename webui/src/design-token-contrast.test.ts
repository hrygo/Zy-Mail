import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tokensCss = readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8");
const rootBlock = tokensCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
if (!rootBlock.trim()) throw new Error("Missing :root block in styles/tokens.css");
const tokenValues = new Map(
  [...rootBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
);

const darkBlock = tokensCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
if (!darkBlock.trim()) throw new Error('Missing :root[data-theme="dark"] block in styles/tokens.css');
const darkTokenValues = new Map(tokenValues);
for (const match of darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
  darkTokenValues.set(match[1], match[2].trim());
}

type RGB = [number, number, number];

function parseHex(hex: string): RGB {
  const normalized = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  return [0, 2, 4].map((offset) => Number.parseInt(normalized.slice(offset, offset + 2), 16)) as RGB;
}

function resolveTokenColors(
  token: string,
  visiting = new Set<string>(),
  palette: Map<string, string> = tokenValues,
): RGB[] {
  const value = palette.get(token);
  expect(value, `missing design token ${token}`).toBeDefined();
  if (visiting.has(token)) throw new Error(`cyclic token reference: ${token}`);
  const nextVisiting = new Set(visiting).add(token);
  const directColors = [...value!.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)].map((match) => parseHex(match[1]));
  const references = [...value!.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((match) => match[1]);
  const referencedColors = references.flatMap((reference) => resolveTokenColors(reference, nextVisiting, palette));
  const colors = [...directColors, ...referencedColors];
  if (colors.length === 0) throw new Error(`token has no resolvable color: ${token}`);
  return [...new Map(colors.map((color) => [color.join(","), color])).values()];
}

function relativeLuminance([red, green, blue]: RGB): number {
  const linear = [red, green, blue].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(first: RGB, second: RGB): number {
  const values = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function resolveRgbaToken(token: string, palette: Map<string, string> = tokenValues): { color: RGB; alpha: number } {
  const value = palette.get(token);
  expect(value, `missing design token ${token}`).toBeDefined();
  const match = value!.match(/^rgba?\(([^)]+)\)$/i);
  expect(match, `${token} must be an explicit rgb/rgba surface`).toBeTruthy();
  const channels = match![1].split(",").map((channel) => Number(channel.trim()));
  return {
    color: channels.slice(0, 3) as RGB,
    alpha: channels[3] ?? 1,
  };
}

function compositeSurface(token: string, underlay: string, palette: Map<string, string> = tokenValues): RGB {
  const overlay = resolveRgbaToken(token, palette);
  const base = resolveTokenColors(underlay, new Set(), palette)[0];
  return overlay.color.map((channel, index) => Math.round(channel * overlay.alpha + base[index] * (1 - overlay.alpha))) as RGB;
}

function expectContrastAtLeast(
  foreground: string,
  background: string,
  minimum: number,
  palette: Map<string, string> = tokenValues,
  label = "",
) {
  for (const foregroundColor of resolveTokenColors(foreground, new Set(), palette)) {
    for (const backgroundColor of resolveTokenColors(background, new Set(), palette)) {
      expect(
        contrastRatio(foregroundColor, backgroundColor),
        `${label}${foreground} on ${background} must reach ${minimum}:1`,
      ).toBeGreaterThanOrEqual(minimum);
    }
  }
}

describe("WCAG 2.2 AA semantic color contrast", () => {
  it("keeps regular text and links at 4.5:1 across core surfaces", () => {
    const textRoles = ["--text-primary", "--text-secondary", "--text-muted", "--link-color"];
    const surfaces = ["--surface-app", "--surface-default", "--surface-subtle"];
    for (const foreground of textRoles) {
      for (const background of surfaces) expectContrastAtLeast(foreground, background, 4.5);
    }
  });

  it("keeps necessary controls and focus indicators at 3:1 against surfaces", () => {
    const surfaces = ["--surface-app", "--surface-default", "--surface-subtle"];
    for (const background of surfaces) {
      expectContrastAtLeast("--control-border", background, 3);
      expectContrastAtLeast("--control-border-muted", background, 3);
      expectContrastAtLeast("--control-border-hover", background, 3);
      expectContrastAtLeast("--focus-color", background, 3);
    }
  });

  it("keeps primary and destructive button labels at 4.5:1 in every state", () => {
    const buttonPairs = [
      ["--action-primary-fg", "--action-primary-bg"],
      ["--action-primary-fg", "--action-primary-hover-bg"],
      ["--action-primary-fg", "--action-primary-pressed-bg"],
      ["--action-danger-fg", "--action-danger-bg"],
      ["--action-danger-fg", "--action-danger-hover-bg"],
      ["--action-danger-fg", "--action-danger-pressed-bg"],
      ["--action-disabled-fg", "--action-disabled-bg"],
    ];
    for (const [foreground, background] of buttonPairs) expectContrastAtLeast(foreground, background, 4.5);
  });

  it("keeps agent and toast action labels at 4.5:1 against all action fills", () => {
    const pairs = [
      ["--action-agent-fg", "--action-agent-bg"],
      ["--action-agent-fg", "--action-agent-hover-bg"],
      ["--action-agent-copied-fg", "--action-agent-copied-bg"],
      ["--color-white", "--toast-success-bg"],
      ["--color-white", "--toast-danger-bg"],
    ];
    for (const [foreground, background] of pairs) expectContrastAtLeast(foreground, background, 4.5);
  });

  it("keeps status labels at 4.5:1 on their status surfaces", () => {
    for (const status of ["info", "success", "warning", "danger"]) {
      expectContrastAtLeast(`--status-${status}-fg`, `--status-${status}-bg`, 4.5);
      expectContrastAtLeast(`--status-${status}-hover-fg`, `--status-${status}-hover-bg`, 4.5);
    }
    for (const status of ["attention", "neutral"]) {
      expectContrastAtLeast(`--status-${status}-fg`, `--status-${status}-bg`, 4.5);
      expectContrastAtLeast(`--status-${status}-fg`, "--surface-default", 4.5);
    }
  });

  it("keeps contact-avatar initials at 4.5:1 on every palette surface", () => {
    for (const palette of ["blue", "emerald", "amber", "violet", "rose", "sky", "purple", "indigo"]) {
      expectContrastAtLeast(`--avatar-${palette}-fg`, `--avatar-${palette}-bg`, 4.5);
      expectContrastAtLeast(`--avatar-${palette}-fg`, "--surface-default", 4.5);
    }
  });

  it("keeps selected Today count text at 4.5:1 after alpha compositing", () => {
    const foreground = resolveTokenColors("--color-white")[0];
    for (const stateBackground of ["--color-blue-700", "--color-blue-800", "--color-blue-950"]) {
      const background = compositeSurface("--surface-filter-chip-count-active", stateBackground);
      expect(
        contrastRatio(foreground, background),
        `white selected-count text on ${stateBackground} with the translucent count surface`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps translucent app surfaces readable after compositing over light surfaces", () => {
    const pairs = [
      ["--text-primary", "--surface-sync-toast"],
      ["--color-blue-800", "--surface-sync-toast-running"],
      ["--status-info-fg", "--surface-sync-toast-running"],
      ["--color-emerald-800", "--surface-sync-toast-success"],
      ["--status-success-fg", "--surface-sync-toast-success"],
      ["--status-danger-fg", "--surface-sync-toast-danger"],
      ["--color-slate-900", "--surface-segmented-hover"],
      ["--color-blue-800", "--surface-mail-draft-thread-anchor"],
    ];
    const underlays = ["--surface-app", "--surface-default", "--surface-subtle"];
    for (const [foreground, translucentBackground] of pairs) {
      for (const underlay of underlays) {
        const backgroundColor = compositeSurface(translucentBackground, underlay);
        for (const foregroundColor of resolveTokenColors(foreground)) {
          expect(
            contrastRatio(foregroundColor, backgroundColor),
            `${foreground} on ${translucentBackground} composited over ${underlay}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    // Resting secondary action button borders use status-*-fg tokens (WCAG 1.4.11 >= 3:1)
    for (const [border, surface] of [
      ["--status-info-fg", "--surface-sync-toast-running"],
      ["--status-success-fg", "--surface-sync-toast-success"],
      ["--status-danger-fg", "--surface-sync-toast-danger"],
    ] as const) {
      const lightBg = compositeSurface(surface, "--surface-default", tokenValues);
      expect(
        contrastRatio(resolveTokenColors(border, new Set(), tokenValues)[0], lightBg),
        `[light] ${border} border on ${surface}`,
      ).toBeGreaterThanOrEqual(3.0);
      const darkBg = compositeSurface(surface, "--surface-default", darkTokenValues);
      expect(
        contrastRatio(resolveTokenColors(border, new Set(), darkTokenValues)[0], darkBg),
        `[dark] ${border} border on ${surface}`,
      ).toBeGreaterThanOrEqual(3.0);
    }
    // Muted sidebar disclosure & item tokens
    expectContrastAtLeast("--text-muted", "--surface-sidebar-bg", 4.5, tokenValues, "[light] ");
    expectContrastAtLeast("--text-muted", "--surface-sidebar-bg", 4.5, darkTokenValues, "[dark] ");
    const lightSidebarHover = compositeSurface("--surface-sidebar-item-hover", "--surface-sidebar-bg", tokenValues);
    expect(
      contrastRatio(resolveTokenColors("--text-secondary", new Set(), tokenValues)[0], lightSidebarHover),
      "[light] --text-secondary on sidebar hover",
    ).toBeGreaterThanOrEqual(4.5);
    const darkSidebarHover = compositeSurface("--surface-sidebar-item-hover", "--surface-sidebar-bg", darkTokenValues);
    expect(
      contrastRatio(resolveTokenColors("--text-secondary", new Set(), darkTokenValues)[0], darkSidebarHover),
      "[dark] --text-secondary on sidebar hover",
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps dark-mode core text, status badges, floating islands and actions at 4.5:1", () => {
    const textRoles = ["--text-primary", "--text-secondary", "--text-muted", "--link-color"];
    const surfaces = ["--surface-app", "--surface-default", "--surface-subtle"];
    for (const foreground of textRoles) {
      for (const background of surfaces) {
        expectContrastAtLeast(foreground, background, 4.5, darkTokenValues, "[dark] ");
      }
    }

    for (const status of ["info", "success", "warning", "danger", "attention", "neutral"]) {
      expectContrastAtLeast(`--status-${status}-fg`, `--status-${status}-bg`, 4.5, darkTokenValues, "[dark] ");
    }
    for (const status of ["info", "success", "danger"]) {
      expectContrastAtLeast(`--status-${status}-hover-fg`, `--status-${status}-hover-bg`, 4.5, tokenValues, "[light] ");
      expectContrastAtLeast(`--status-${status}-hover-fg`, `--status-${status}-hover-bg`, 4.5, darkTokenValues, "[dark] ");
    }
    const toastDarkPairs: Array<[string, string]> = [
      ["--status-info-fg", "--surface-sync-toast-running"],
      ["--status-success-fg", "--surface-sync-toast-success"],
      ["--status-danger-fg", "--surface-sync-toast-danger"],
    ];
    for (const [foreground, translucentBackground] of toastDarkPairs) {
      const backgroundColor = compositeSurface(translucentBackground, "--surface-default", darkTokenValues);
      for (const foregroundColor of resolveTokenColors(foreground, new Set(), darkTokenValues)) {
        expect(
          contrastRatio(foregroundColor, backgroundColor),
          `[dark] ${foreground} on ${translucentBackground} composited over --surface-default`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    const pairs: Array<[string, string]> = [
      ["--floating-island-fg", "--floating-island-bg"],
      ["--filter-chip-active-fg", "--filter-chip-active-bg"],
      ["--action-primary-fg", "--action-primary-bg"],
      ["--action-danger-fg", "--action-danger-bg"],
      ["--action-agent-fg", "--action-agent-bg"],
      ["--action-agent-fg", "--action-agent-hover-bg"],
      ["--action-agent-copied-fg", "--action-agent-copied-bg"],
      ["--surface-default", "--status-success-fg"],
    ];
    for (const [foreground, background] of pairs) {
      expectContrastAtLeast(foreground, background, 4.5, darkTokenValues, "[dark] ");
    }
    expectContrastAtLeast("--surface-default", "--status-success-fg", 4.5, tokenValues, "[light] ");
  });

  it("prevents pairing white text with lightened dark-mode palette variables in stylesheets", () => {
    const stylesDir = resolve(process.cwd(), "webui/src/styles");
    const files = [
      resolve(process.cwd(), "webui/src/index.css"),
      ...readdirSync(stylesDir)
        .filter((name) => name.endsWith(".css") && name !== "tokens.css")
        .map((name) => resolve(stylesDir, name)),
    ];
    const forbiddenBg = /background(?:-color)?\s*:\s*[^;]*var\(--(?:color-slate-900|color-blue-[678]00|color-emerald-600|color-amber-[56]00|color-rose-700|accent-blue|accent-amber|accent-rose|status-info-fg|status-success-fg)\)/;
    const whiteFg = /color\s*:\s*var\(--color-white\)/;
    const violations: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const match of content.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const selector = match[1].trim().replace(/\s+/g, " ");
        const body = match[2];
        if (whiteFg.test(body) && forbiddenBg.test(body)) {
          violations.push(`${file.replace(`${process.cwd()}/`, "")}: ${selector}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
