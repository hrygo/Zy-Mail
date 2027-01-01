import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  listManagedCssFiles,
  parseCssRules,
  stripCssCommentsPreserveLines,
} from "./test-utils/css-parser";

const tokensCss = stripCssCommentsPreserveLines(
  readFileSync(resolve(process.cwd(), "webui/src/styles/tokens.css"), "utf8"),
);
const rootBlock = tokensCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
if (!rootBlock.trim()) throw new Error("Missing :root block in styles/tokens.css");
const tokenValues = new Map(
  [...rootBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
);

function parsePaletteOverrides(block: string): Map<string, string> {
  const palette = new Map(tokenValues);
  for (const match of block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
    palette.set(match[1], match[2].trim());
  }
  return palette;
}

function extractBalancedBlock(css: string, header: string): string {
  const start = css.indexOf(header);
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  if (open < 0) return "";
  let depth = 1;
  let end = open + 1;
  for (; end < css.length && depth > 0; end += 1) {
    if (css[end] === "{") depth += 1;
    else if (css[end] === "}") depth -= 1;
  }
  return css.slice(open + 1, end - 1);
}

const darkBlock = extractBalancedBlock(tokensCss, ':root[data-theme="dark"]');
if (!darkBlock.trim()) throw new Error('Missing :root[data-theme="dark"] block in styles/tokens.css');
const darkTokenValues = parsePaletteOverrides(darkBlock);

const mediaDarkOuter = extractBalancedBlock(tokensCss, "@media (prefers-color-scheme: dark)");
const mediaDarkInner = extractBalancedBlock(mediaDarkOuter, ':root:not([data-theme="light"])');
if (!mediaDarkInner.trim()) throw new Error("Missing @media (prefers-color-scheme: dark) palette block in styles/tokens.css");
const mediaDarkTokenValues = parsePaletteOverrides(mediaDarkInner);

const DARK_PALETTES = [
  ["[dark] ", darkTokenValues],
  ["[media-dark] ", mediaDarkTokenValues],
] as const;

type RGB = [number, number, number];

function parseHex(hex: string): RGB {
  const normalized = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  return [0, 2, 4].map((offset) => Number.parseInt(normalized.slice(offset, offset + 2), 16)) as RGB;
}

function parseRgbString(raw: string): { color: RGB; alpha: number } {
  const parts = raw.split(",").map((channel) => channel.trim());
  if (parts.length !== 3 && parts.length !== 4) {
    throw new Error(`Invalid rgb/rgba stop: ${raw}`);
  }
  const rgb = parts.slice(0, 3).map((part) => {
    if (!part) throw new Error(`Empty rgb/rgba channel in: ${raw}`);
    const n = Number(part);
    if (!Number.isFinite(n) || n < 0 || n > 255) {
      throw new Error(`Invalid rgb/rgba channel in: ${raw}`);
    }
    return n;
  }) as RGB;
  let alpha = 1;
  if (parts.length === 4) {
    const rawAlpha = parts[3];
    if (!rawAlpha) throw new Error(`Empty alpha channel in: ${raw}`);
    alpha = rawAlpha.endsWith("%")
      ? Number(rawAlpha.slice(0, -1)) / 100
      : Number(rawAlpha);
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
      throw new Error(`Invalid alpha channel in: ${raw}`);
    }
  }
  return { color: rgb, alpha };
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
  const rgbColors = [...value!.matchAll(/rgba?\(([^)]+)\)/gi)].map((match) => {
    const parsed = parseRgbString(match[1]);
    if (parsed.alpha < 1) {
      throw new Error(`translucent rgb/rgba color stop in ${token} requires compositeSurface: ${match[0]}`);
    }
    return parsed.color;
  });
  const references = [...value!.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((match) => match[1]);
  const referencedColors = references.flatMap((reference) => resolveTokenColors(reference, nextVisiting, palette));
  const colors = [...directColors, ...rgbColors, ...referencedColors];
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

function resolveRgbaToken(
  token: string,
  palette: Map<string, string> = tokenValues,
  visiting = new Set<string>(),
): { color: RGB; alpha: number } {
  const value = palette.get(token);
  expect(value, `missing design token ${token}`).toBeDefined();
  if (visiting.has(token)) throw new Error(`cyclic token reference: ${token}`);
  const refMatch = value!.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/);
  if (refMatch) {
    return resolveRgbaToken(refMatch[1], palette, new Set(visiting).add(token));
  }
  const match = value!.match(/^rgba?\(([^)]+)\)$/i);
  expect(match, `${token} must be an explicit rgb/rgba surface`).toBeTruthy();
  return parseRgbString(match![1]);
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
      for (const [mode, palette] of DARK_PALETTES) {
        const darkBg = compositeSurface(surface, "--surface-default", palette);
        expect(
          contrastRatio(resolveTokenColors(border, new Set(), palette)[0], darkBg),
          `${mode}${border} border on ${surface}`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    }
    // Muted sidebar disclosure & item tokens
    expectContrastAtLeast("--text-muted", "--surface-sidebar-bg", 4.5, tokenValues, "[light] ");
    const lightSidebarHover = compositeSurface("--surface-sidebar-item-hover", "--surface-sidebar-bg", tokenValues);
    expect(
      contrastRatio(resolveTokenColors("--text-secondary", new Set(), tokenValues)[0], lightSidebarHover),
      "[light] --text-secondary on sidebar hover",
    ).toBeGreaterThanOrEqual(4.5);
    for (const [mode, palette] of DARK_PALETTES) {
      expectContrastAtLeast("--text-muted", "--surface-sidebar-bg", 4.5, palette, mode);
      const darkSidebarHover = compositeSurface("--surface-sidebar-item-hover", "--surface-sidebar-bg", palette);
      expect(
        contrastRatio(resolveTokenColors("--text-secondary", new Set(), palette)[0], darkSidebarHover),
        `${mode}--text-secondary on sidebar hover`,
      ).toBeGreaterThanOrEqual(4.5);
    }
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
    for (const status of ["info", "success", "warning", "danger"]) {
      expectContrastAtLeast(`--status-${status}-hover-fg`, `--status-${status}-hover-bg`, 4.5, tokenValues, "[light] ");
      for (const [label, palette] of DARK_PALETTES) {
        expectContrastAtLeast(`--status-${status}-hover-fg`, `--status-${status}-hover-bg`, 4.5, palette, label);
      }
    }
    const toastDarkPairs: Array<[string, string]> = [
      ["--status-info-fg", "--surface-sync-toast-running"],
      ["--status-success-fg", "--surface-sync-toast-success"],
      ["--status-danger-fg", "--surface-sync-toast-danger"],
    ];
    for (const [label, palette] of DARK_PALETTES) {
      for (const [foreground, translucentBackground] of toastDarkPairs) {
        const backgroundColor = compositeSurface(translucentBackground, "--surface-default", palette);
        for (const foregroundColor of resolveTokenColors(foreground, new Set(), palette)) {
          expect(
            contrastRatio(foregroundColor, backgroundColor),
            `${label}${foreground} on ${translucentBackground} composited over --surface-default`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    const pairs: Array<[string, string]> = [
      ["--floating-island-fg", "--floating-island-bg"],
      ["--filter-chip-active-fg", "--filter-chip-active-bg"],
      ["--action-primary-fg", "--action-primary-bg"],
      ["--action-danger-fg", "--action-danger-bg"],
      ["--action-disabled-fg", "--action-disabled-bg"],
      ["--action-agent-fg", "--action-agent-bg"],
      ["--action-agent-fg", "--action-agent-hover-bg"],
      ["--action-agent-copied-fg", "--action-agent-copied-bg"],
      ["--surface-default", "--status-success-fg"],
    ];
    for (const [label, palette] of DARK_PALETTES) {
      for (const [foreground, background] of pairs) {
        expectContrastAtLeast(foreground, background, 4.5, palette, label);
      }
    }
    expectContrastAtLeast("--surface-default", "--status-success-fg", 4.5, tokenValues, "[light] ");
  });

  it("keeps lightbox, switch thumb, borders, accent-color, avatars, templates, and sync logs readable in Light and both Dark palettes", () => {
    for (const [mode, palette] of [["[light] ", tokenValues], ...DARK_PALETTES] as const) {
      // ImageLightbox error text & toolbar labels composited over actual surfaces.
      const scrim = compositeSurface("--overlay-lightbox-scrim", "--surface-app", palette);
      const errorFg = resolveTokenColors("--floating-island-fg", new Set(), palette)[0];
      expect(contrastRatio(errorFg, scrim), `${mode}lightbox error on scrim`).toBeGreaterThanOrEqual(4.5);

      const overlay = resolveRgbaToken("--surface-lightbox-control", palette);
      const toolbarBg = overlay.color.map((channel, index) => Math.round(channel * overlay.alpha + scrim[index] * (1 - overlay.alpha))) as RGB;
      for (const fgToken of ["--text-secondary", "--text-muted"]) {
        const fg = resolveTokenColors(fgToken, new Set(), palette)[0];
        expect(contrastRatio(fg, toolbarBg), `${mode}${fgToken} on lightbox toolbar`).toBeGreaterThanOrEqual(4.5);
      }

      // Switch thumb non-text contrast (WCAG 1.4.11 >= 3:1) and track/borders/accent vs surfaces.
      expectContrastAtLeast("--switch-thumb-bg", "--desktop-switch-track-off", 3.0, palette, mode);
      expectContrastAtLeast("--switch-thumb-bg", "--desktop-switch-track-on", 3.0, palette, mode);
      expectContrastAtLeast("--switch-thumb-bg", "--control-border-hover", 3.0, palette, mode);
      for (const surface of ["--surface-default", "--surface-subtle", "--native-dialog-bg"]) {
        expectContrastAtLeast("--desktop-switch-track-off", surface, 3.0, palette, mode);
        expectContrastAtLeast("--input-border", surface, 3.0, palette, mode);
        expectContrastAtLeast("--input-border-hover", surface, 3.0, palette, mode);
        expectContrastAtLeast("--focus-color", surface, 3.0, palette, mode);
      }

      // Invalid form border non-text contrast (WCAG 1.4.11 >= 3:1).
      expectContrastAtLeast("--input-border-error", "--surface-default", 3.0, palette, mode);

      // ContactHeader avatar gradients and brand icon with pinned white initials/glyphs.
      for (const gradient of [
        "--gradient-avatar-emerald",
        "--gradient-avatar-sky",
        "--gradient-avatar-indigo",
        "--gradient-avatar-purple",
        "--gradient-avatar-rose",
        "--gradient-avatar-amber",
        "--gradient-brand-icon",
      ]) {
        expectContrastAtLeast("--color-white", gradient, 4.5, palette, mode);
      }

      // Compose email template sheet chrome.
      expectContrastAtLeast("--email-template-ink", "--surface-default", 4.5, palette, mode);
      expectContrastAtLeast("--email-template-accent", "--email-template-soft", 4.5, palette, mode);
      expectContrastAtLeast("--surface-default", "--email-template-brand", 4.5, palette, mode);

      // Sync log viewer pinned dark terminal lines.
      for (const lineToken of ["--color-rose-400", "--color-emerald-400", "--color-amber-400", "--color-sky-300"]) {
        expectContrastAtLeast(lineToken, "--body-dark-bg", 4.5, palette, mode);
      }
    }
  });

  it("prevents pairing white text with low-contrast dark-mode background tokens in stylesheets", () => {
    const srcRoot = resolve(process.cwd(), "webui/src");
    const files = listManagedCssFiles(srcRoot);
    const colorDecl = /(?:^|[;\s])color\s*:\s*var\(\s*(--[a-zA-Z0-9_-]+)\s*\)(?:\s*!important)?\s*(?:;|$)/gi;
    const bgDecl = /(?:^|[;\s])background(?:-color|-image)?\s*:\s*([^;]+)/gi;
    const violations: string[] = [];

    const TRANSLUCENT_UNDERLAYS = new Map<string, string>([
      ["--compose-undo-button-bg", "--compose-undo-bar-bg"],
      ["--compose-undo-button-hover-bg", "--compose-undo-bar-bg"],
    ]);
    const isPureWhiteToken = (token: string, palette: Map<string, string>): boolean => {
      if (!palette.has(token)) return false;
      const raw = palette.get(token)!;
      if (/^(?:transparent|inherit|initial|unset|currentcolor|none)$/i.test(raw)) return false;
      try {
        const colors = resolveTokenColors(token, new Set(), palette);
        return colors.length > 0 && colors.every(([r, g, b]) => r === 255 && g === 255 && b === 255);
      } catch {
        return false;
      }
    };

    for (const rel of files) {
      const content = readFileSync(resolve(srcRoot, rel), "utf8");
      for (const rule of parseCssRules(content, { topLevelOnly: false })) {
        const fgTokens = [...rule.body.matchAll(colorDecl)].map((match) => match[1]);
        if (fgTokens.length === 0) continue;
        const bgTokens = [...rule.body.matchAll(bgDecl)].flatMap((bgMatch) =>
          [...bgMatch[1].matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((tokMatch) => tokMatch[1]),
        );
        if (bgTokens.length === 0) continue;

        for (const [mode, palette] of DARK_PALETTES) {
          if (!fgTokens.some((token) => isPureWhiteToken(token, palette))) continue;
          for (const token of bgTokens) {
            if (token === "--color-transparent" || !palette.has(token)) continue;
            const rawBg = palette.get(token)!;
            if (/^(?:transparent|none|inherit|initial|unset)$/i.test(rawBg)) continue;
            const underlay = TRANSLUCENT_UNDERLAYS.get(token);
            const colors = underlay
              ? [compositeSurface(
                  token,
                  "--surface-default",
                  new Map([...palette, ["--surface-default", `rgb(${compositeSurface(underlay, "--surface-default", palette).join(",")})`]]),
                )]
              : resolveTokenColors(token, new Set(), palette);
            for (const bgColor of colors) {
              const ratio = contrastRatio([255, 255, 255], bgColor);
              if (ratio < 4.5) {
                violations.push(
                  `webui/src/${rel}: ${mode}${rule.header} (${token} => ${ratio.toFixed(2)}:1)`,
                );
              }
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
