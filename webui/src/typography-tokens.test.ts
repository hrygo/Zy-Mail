import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_DIR = __dirname;
const TOKENS_CSS = readFileSync(join(SRC_DIR, "styles/tokens.css"), "utf8");

function collectFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectFiles(full, exts));
      continue;
    }
    if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) continue;
    if (exts.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

function parseRootTokens(css: string): Map<string, string> {
  const match = css.match(/:root\s*\{([\s\S]*?)\}/);
  const map = new Map<string, string>();
  if (!match) return map;
  for (const line of match[1].split("\n")) {
    const m = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i);
    if (m) map.set(m[1], m[2].trim());
  }
  return map;
}

function resolveToken(name: string, tokens: Map<string, string>, seen = new Set<string>()): string {
  if (seen.has(name)) return "";
  seen.add(name);
  const raw = tokens.get(name) ?? "";
  const ref = raw.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (ref) return resolveToken(ref[1], tokens, seen);
  return raw;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const num = Number.parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

describe("typography system tokens", () => {
  it("defines 4 reliable CJK weights, tracking scale, and placeholder text token", () => {
    const tokens = parseRootTokens(TOKENS_CSS);
    expect(tokens.get("--weight-regular")).toBe("400");
    expect(tokens.get("--weight-medium")).toBe("500");
    expect(tokens.get("--weight-semibold")).toBe("600");
    expect(tokens.get("--weight-bold")).toBe("700");
    expect(tokens.get("--weight-extrabold")).toBe("700");
    expect(tokens.get("--font-3xl")).toBe("36px");
    expect(tokens.get("--leading-loose")).toBe("1.75");
    expect(tokens.has("--tracking-tighter")).toBe(true);
    expect(tokens.has("--tracking-tight")).toBe(true);
    expect(tokens.has("--tracking-ui")).toBe(true);
    expect(tokens.has("--tracking-wide")).toBe(true);
    expect(tokens.has("--tracking-wider")).toBe(true);
    expect(tokens.has("--tracking-widest")).toBe(true);
    expect(tokens.has("--text-placeholder")).toBe(true);
  });

  it("ensures --text-placeholder meets WCAG AA (4.5:1) on default and subtle surfaces", () => {
    const tokens = parseRootTokens(TOKENS_CSS);
    const placeholder = resolveToken("--text-placeholder", tokens);
    const surfaceDefault = resolveToken("--surface-default", tokens);
    const surfaceSubtle = resolveToken("--surface-subtle", tokens);
    const textMuted = resolveToken("--text-muted", tokens);
    const surfaceApp = resolveToken("--surface-app", tokens);

    expect(contrastRatio(placeholder, surfaceDefault)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(placeholder, surfaceSubtle)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(textMuted, surfaceApp)).toBeGreaterThanOrEqual(4.5);
  });

  it("forbids hardcoded font-size, font-weight, line-height, and letter-spacing in managed CSS", () => {
    const cssFiles = collectFiles(SRC_DIR, [".css"]).filter((f) => !f.endsWith("tokens.css"));
    const declRe = /^\s*(font-size|font-weight|line-height|letter-spacing)\s*:\s*([^;!]+)/;
    const violations: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(SRC_DIR, file);
      const lines = readFileSync(file, "utf8").split("\n");
      let curSelector = "";
      let selBuf: string[] = [];
      let braceDepth = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const stripped = line.trim();
        if (!stripped.startsWith("/*") && !stripped.startsWith("*")) {
          if (stripped.includes("{")) {
            const before = stripped.split("{")[0].trim();
            if (!before.startsWith("@")) {
              selBuf.push(before);
              curSelector = selBuf.join(" ");
              selBuf = [];
            }
            braceDepth += (stripped.match(/\{/g)?.length ?? 0) - (stripped.match(/\}/g)?.length ?? 0);
          } else if (stripped.includes("}")) {
            braceDepth += (stripped.match(/\{/g)?.length ?? 0) - (stripped.match(/\}/g)?.length ?? 0);
            if (braceDepth <= 0) {
              braceDepth = 0;
              curSelector = "";
              selBuf = [];
            }
          } else if (braceDepth === 0 && stripped && !stripped.startsWith("@")) {
            selBuf.push(stripped);
          }
        }

        if (curSelector.includes(".rich-email-body")) continue;

        const m = line.match(declRe);
        if (!m) continue;
        const val = m[2].trim();
        if (val.includes("var(--") || ["inherit", "normal", "initial", "unset"].includes(val)) continue;
        violations.push(`${rel}:${i + 1} ${m[1]}: ${val}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("forbids hardcoded inline typography literals in TSX components", () => {
    const tsxFiles = collectFiles(SRC_DIR, [".tsx"]);
    const propRe = /\b(fontSize|fontWeight|lineHeight|letterSpacing)\s*:\s*([^,}\n]+)/g;
    const violations: string[] = [];

    for (const file of tsxFiles) {
      const rel = relative(SRC_DIR, file);
      const lines = readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        for (const m of lines[i].matchAll(propRe)) {
          const val = m[2].trim();
          if (val.includes("var(--")) continue;
          violations.push(`${rel}:${i + 1} ${m[1]}: ${val}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
