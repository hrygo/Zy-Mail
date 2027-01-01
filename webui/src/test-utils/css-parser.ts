import { readdirSync } from "node:fs";
import { join } from "node:path";

export interface CssRule {
  header: string;
  selectors: string[];
  body: string;
  headerIndex: number;
  bodyStart: number;
  bodyEnd: number;
  depth: number;
}

export interface CssBlockRange {
  prelude: string;
  start: number;
  open: number;
  end: number;
  body: string;
}

export function normalizeCssWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function lineAt(source: string, index: number): number {
  let line = 1;
  const limit = Math.max(0, Math.min(index, source.length));
  for (let i = 0; i < limit; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Strips CSS block comments while preserving line numbers and leaving quoted strings intact.
 */
export function stripCssCommentsPreserveLines(css: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < css.length) {
        const c = css[i];
        if (c === "*" && css[i + 1] === "/") {
          out += "  ";
          i += 1;
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Splits a selector list on commas outside quotes, parentheses, and attribute brackets.
 */
export function splitSelectorList(header: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (quote) {
      if (ch === "\\" && i + 1 < header.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const normalized = normalizeCssWhitespace(header.slice(start, i));
      if (normalized) parts.push(normalized);
      start = i + 1;
    }
  }
  const tail = normalizeCssWhitespace(header.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Removes balanced `:not(...)` clauses so pseudo checks do not match or get suppressed inside `:not`.
 */
export function stripPseudoNot(selector: string): string {
  let out = "";
  let i = 0;
  while (i < selector.length) {
    if (selector.slice(i, i + 5).toLowerCase() === ":not(") {
      let depth = 1;
      let quote: string | null = null;
      i += 5;
      while (i < selector.length && depth > 0) {
        const ch = selector[i];
        if (quote) {
          if (ch === "\\" && i + 1 < selector.length) i += 1;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "(") {
          depth += 1;
        } else if (ch === ")") {
          depth -= 1;
        }
        i += 1;
      }
      continue;
    }
    out += selector[i];
    i += 1;
  }
  return out;
}

interface StackFrame {
  kind: "at" | "keyframes" | "rule";
  header: string;
  headerIndex: number;
  bodyStart: number;
  depth: number;
}

/**
 * Parses CSS style rules while respecting comments, quoted strings, semicolon `@`-rules,
 * nested braces, and functional pseudo-classes (`:is()`, `:has()`, `:not()`, `:where()`).
 */
export function parseCssRules(
  css: string,
  options: { topLevelOnly?: boolean; includeKeyframeSteps?: boolean } = {},
): CssRule[] {
  const clean = stripCssCommentsPreserveLines(css);
  const topLevelOnly = options.topLevelOnly ?? true;
  const includeKeyframeSteps = options.includeKeyframeSteps ?? false;
  const rules: CssRule[] = [];
  const stack: StackFrame[] = [];
  let tokenStart = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      if (ch === "\\" && i + 1 < clean.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (parenDepth > 0 || bracketDepth > 0) continue;

    if (ch === ";") {
      tokenStart = i + 1;
      continue;
    }

    if (ch === "{") {
      const raw = clean.slice(tokenStart, i);
      const firstNonWs = raw.search(/\S/);
      const headerIndex = firstNonWs >= 0 ? tokenStart + firstNonWs : tokenStart;
      const header = normalizeCssWhitespace(raw);
      const kind: StackFrame["kind"] = /^@(?:-[a-z-]+-)?keyframes\b/i.test(header)
        ? "keyframes"
        : header.startsWith("@")
          ? "at"
          : "rule";
      stack.push({
        kind,
        header,
        headerIndex,
        bodyStart: i + 1,
        depth: stack.length,
      });
      tokenStart = i + 1;
      continue;
    }

    if (ch === "}") {
      const frame = stack.pop();
      if (frame && frame.kind === "rule") {
        const insideKeyframes = stack.some((ancestor) => ancestor.kind === "keyframes");
        if ((!topLevelOnly || frame.depth === 0) && (includeKeyframeSteps || !insideKeyframes)) {
          rules.push({
            header: frame.header,
            selectors: splitSelectorList(frame.header),
            body: clean.slice(frame.bodyStart, i),
            headerIndex: frame.headerIndex,
            bodyStart: frame.bodyStart,
            bodyEnd: i,
            depth: frame.depth,
          });
        }
      }
      tokenStart = i + 1;
    }
  }

  return rules;
}

export function readCssRuleBodies(
  css: string,
  selector: string,
  options?: { topLevelOnly?: boolean },
): string {
  const target = normalizeCssWhitespace(selector);
  return parseCssRules(css, options)
    .filter((rule) => rule.header === target || rule.selectors.includes(target))
    .map((rule) => rule.body)
    .join("\n");
}

/**
 * Extracts all balanced `@`-rule blocks whose normalized prelude matches `exactPrelude`.
 */
export function extractAtRuleBlockRanges(css: string, exactPrelude: string): CssBlockRange[] {
  const clean = stripCssCommentsPreserveLines(css);
  const target = normalizeCssWhitespace(exactPrelude);
  const ranges: CssBlockRange[] = [];
  let tokenStart = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      if (ch === "\\" && i + 1 < clean.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (parenDepth > 0 || bracketDepth > 0) continue;

    if (ch === ";") {
      tokenStart = i + 1;
      continue;
    }

    if (ch === "{") {
      const raw = clean.slice(tokenStart, i);
      const firstNonWs = raw.search(/\S/);
      const start = firstNonWs >= 0 ? tokenStart + firstNonWs : tokenStart;
      const prelude = normalizeCssWhitespace(raw);
      if (prelude === target) {
        let depth = 1;
        let innerQuote: string | null = null;
        let end = i + 1;
        for (; end < clean.length && depth > 0; end += 1) {
          const c = clean[end];
          if (innerQuote) {
            if (c === "\\" && end + 1 < clean.length) end += 1;
            else if (c === innerQuote) innerQuote = null;
            continue;
          }
          if (c === '"' || c === "'") {
            innerQuote = c;
          } else if (c === "{") {
            depth += 1;
          } else if (c === "}") {
            depth -= 1;
          }
        }
        ranges.push({
          prelude,
          start,
          open: i,
          end,
          body: clean.slice(i + 1, Math.max(i + 1, end - 1)),
        });
        i = Math.max(i, end - 1);
        tokenStart = end;
        continue;
      }
      tokenStart = i + 1;
      continue;
    }

    if (ch === "}") {
      tokenStart = i + 1;
    }
  }

  return ranges;
}

export function extractAtRuleBlocks(css: string, exactPrelude: string): string {
  return extractAtRuleBlockRanges(css, exactPrelude).map((range) => range.body).join("\n");
}

export function extractMediaBlocks(css: string, mediaPrelude: string): string {
  return extractAtRuleBlocks(css, mediaPrelude);
}

/**
 * Replaces matching `@`-rule blocks with spaces (preserving newlines) so line numbers remain stable.
 */
export function maskAtRuleBlocksPreserveLines(css: string, exactPrelude: string): string {
  const clean = stripCssCommentsPreserveLines(css);
  const ranges = extractAtRuleBlockRanges(clean, exactPrelude);
  if (ranges.length === 0) return clean;
  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    out += clean.slice(cursor, range.start);
    out += clean.slice(range.start, range.end).replace(/[^\n]/g, " ");
    cursor = range.end;
  }
  out += clean.slice(cursor);
  return out;
}

/**
 * Lists all managed application stylesheets relative to `webui/src` (excluding `tokens.css`).
 */
export function listManagedCssFiles(srcRoot: string): string[] {
  return [
    "index.css",
    ...readdirSync(join(srcRoot, "styles"))
      .filter((name) => name.endsWith(".css") && name !== "tokens.css")
      .sort()
      .map((name) => `styles/${name}`),
  ];
}
