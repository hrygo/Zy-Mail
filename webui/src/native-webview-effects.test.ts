import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveNativeBackdropBlurTokens } from "../webkit-backdrop-fallback.mjs";

const root = resolve(process.cwd(), "webui/src");
const tokensCss = readFileSync(join(root, "styles/tokens.css"), "utf8");
const indexCss = readFileSync(join(root, "index.css"), "utf8");

function walkFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory()
      ? walkFiles(join(directory, entry.name))
      : [join(directory, entry.name)]
  ));
}

function fileLabel(file: string): string {
  return relative(root, file);
}

function blurPixels(kind: "popover" | "dialog"): string {
  const value = tokensCss.match(new RegExp(`--native-${kind}-blur\\s*:\\s*([^;]+);`))?.[1]?.trim();
  if (!value || !/^\d+px$/u.test(value)) throw new Error(`Missing pixel blur token for ${kind}`);
  return value;
}

function keyframeBlocks(css: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf("@keyframes ", cursor);
    if (start < 0) break;
    const open = css.indexOf("{", start);
    if (open < 0) break;
    let depth = 1;
    let end = open + 1;
    for (; end < css.length && depth > 0; end += 1) {
      if (css[end] === "{") depth += 1;
      else if (css[end] === "}") depth -= 1;
    }
    blocks.push(css.slice(open + 1, end - 1));
    cursor = end;
  }
  return blocks;
}

const cssFiles = walkFiles(root).filter((file) => file.endsWith(".css"));
const sourceFiles = walkFiles(root).filter((file) => (
  /\.(?:ts|tsx)$/u.test(file) && !/\.test\.(?:ts|tsx)$/u.test(file)
));

describe("Native WebView visual effects", () => {
  it("resolves native blur tokens before production CSS minification", () => {
    const minified = ".overlay{-webkit-backdrop-filter:blur(var(--native-popover-blur));backdrop-filter:blur(var(--native-popover-blur))}"
      + ".dialog{-webkit-backdrop-filter:blur(var(--native-dialog-blur));backdrop-filter:blur(var(--native-dialog-blur))}";
    expect(resolveNativeBackdropBlurTokens(minified, { popover: "14px", dialog: "6px" })).toBe(
      ".overlay{-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}"
      + ".dialog{-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}",
    );
  });

  it("keeps backdrop-filter working on WKWebView versions that require literal prefixed values", () => {
    const violations: string[] = [];
    for (const file of cssFiles) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        if (/-webkit-backdrop-filter\s*:[^;]*var\(/iu.test(line)) {
          violations.push(`${fileLabel(file)}:${index + 1} uses var() in -webkit-backdrop-filter`);
        }
        const match = line.match(/^\s*backdrop-filter\s*:\s*blur\(\s*var\(--native-(popover|dialog)-blur\s*\)\s*\)\s*;/u);
        if (!match) return;
        const kind = match[1] as "popover" | "dialog";
        const fallback = `-webkit-backdrop-filter: blur(${blurPixels(kind)});`;
        const preceding = lines.slice(Math.max(0, index - 2), index);
        if (!preceding.some((candidate) => candidate.trim() === fallback)) {
          violations.push(`${fileLabel(file)}:${index + 1} missing ${fallback}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("pairs inline WebKit-sensitive styles with literal fallbacks", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        if (/(?:WebkitBackdropFilter|-webkit-backdrop-filter)\s*:\s*["'][^"']*var\(/u.test(line)) {
          violations.push(`${fileLabel(file)}:${index + 1} uses var() in a prefixed backdrop filter`);
        }

        const jsxBackdrop = line.match(/backdropFilter\s*:\s*["']blur\(\s*var\(--native-(popover|dialog)-blur\s*\)\s*\)["']/u);
        if (jsxBackdrop) {
          const kind = jsxBackdrop[1] as "popover" | "dialog";
          const expected = `WebkitBackdropFilter: "blur(${blurPixels(kind)})"`;
          if (!lines.slice(Math.max(0, index - 2), index).some((candidate) => candidate.includes(expected))) {
            violations.push(`${fileLabel(file)}:${index + 1} missing ${expected}`);
          }
        }

        const templateBackdrop = line.match(/(?<!-webkit-)backdrop-filter\s*:\s*(blur\([^;]+\))\s*;/u);
        if (templateBackdrop && !jsxBackdrop) {
          const tokenMatch = templateBackdrop[1].match(/--native-(popover|dialog)-blur/u);
          const value = tokenMatch
            ? `blur(${blurPixels(tokenMatch[1] as "popover" | "dialog")})`
            : templateBackdrop[1].trim();
          const expected = `-webkit-backdrop-filter: ${value};`;
          if (!lines.slice(Math.max(0, index - 2), index).some((candidate) => candidate.includes(expected))) {
            violations.push(`${fileLabel(file)}:${index + 1} missing ${expected}`);
          }
        }

        if (/\buserSelect\s*:\s*["']none["']/u.test(line)) {
          const preceding = lines.slice(Math.max(0, index - 2), index);
          if (!preceding.some((candidate) => /WebkitUserSelect\s*:\s*["']none["']/u.test(candidate))) {
            violations.push(`${fileLabel(file)}:${index + 1} missing WebkitUserSelect fallback`);
          }
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps brand ripples on composited transforms and uses units for SVG geometry keyframes", () => {
    const header = readFileSync(join(root, "components/Header.tsx"), "utf8");
    const rings = [...header.matchAll(/<circle\b[^>]*className="silver-ripple-ring-[123]"[^>]*\/>/gu)];
    expect(rings).toHaveLength(3);
    for (const [ring] of rings) {
      expect(ring).toContain('r="28"');
      expect(ring).toContain('vectorEffect="non-scaling-stroke"');
    }

    const ripple = indexCss.match(/@keyframes silverRipplePulse\s*\{([\s\S]*?)\n\}/u)?.[1] ?? "";
    expect(ripple).not.toBe("");
    const animatedProperties = [...ripple.matchAll(/^\s*([a-z-]+)\s*:/gmu)].map((match) => match[1]);
    expect([...new Set(animatedProperties)].sort()).toEqual(["opacity", "transform"]);
    expect(indexCss).toMatch(/\.silver-ripple-ring-1,\s*\.silver-ripple-ring-2,\s*\.silver-ripple-ring-3\s*\{[\s\S]*?transform-box:\s*fill-box;[\s\S]*?transform-origin:\s*center;/u);

    const geometryProperties = new Set(["r", "cx", "cy", "x", "y", "rx", "ry"]);
    const violations: string[] = [];
    for (const file of cssFiles) {
      const css = readFileSync(file, "utf8");
      for (const block of keyframeBlocks(css)) {
        for (const match of block.matchAll(/(?:^|[;{\s])([a-z-]+)\s*:\s*([^;{}]+);/gmu)) {
          const [, property, value] = match;
          if (!geometryProperties.has(property)) continue;
          const normalized = value.trim();
          if (/^0(?:\.0+)?$/u.test(normalized)) continue;
          if (!/(?:px|%|em|rem|vw|vh|vmin|vmax|ch|ex|cm|mm|in|pt|pc|q|var\(|calc\()/u.test(normalized)) {
            violations.push(`${fileLabel(file)} animates ${property}: ${normalized} without CSS units`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
