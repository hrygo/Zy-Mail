/**
 * Shared HTML text canonicalization for authored-vs-readback comparison.
 *
 * Coremail normalizes HTML on readback: it decodes character references,
 * escapes bare `<` in text, strips presentational attributes and drops
 * conditional comments. Comparing raw markup or a tag-stripping regex therefore
 * reports content drift even when the delivered message is identical.
 *
 * Parsing with a real HTML parser (parse5) keeps text extraction aligned with
 * the HTML spec; canonical text then ignores invisible characters and
 * presentation whitespace so layout-only differences never block delivery
 * verification.
 */
import { parseFragment } from "parse5";

const SKIPPED_TEXT_ELEMENTS = new Set(["script", "style", "template", "noscript", "head", "title"]);

// Zero-width and invisible formatting characters that mail editors use as
// preheader padding or that providers normalize differently.
const INVISIBLE_CHARACTERS = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/gu;

function collectText(node, parts) {
  if (!node) return;
  if (node.nodeName === "#text") {
    parts.push(node.value || "");
    return;
  }
  if (node.nodeName === "#comment") return;
  if (node.tagName && SKIPPED_TEXT_ELEMENTS.has(node.tagName)) return;
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) collectText(child, parts);
  }
}

function fallbackText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<[^>]*>/gu, " ");
}

/**
 * Return comparable visible text for an HTML fragment.
 *
 * Uses parse5 so entities are decoded (including numeric references and
 * `&zwnj;`), bare `<` in text stays text instead of swallowing following
 * content, and comments/script/style never leak into the comparison.
 */
export function canonicalHtmlText(html) {
  const source = String(html ?? "");
  if (!source) return "";
  let text;
  try {
    const fragment = parseFragment(source);
    const parts = [];
    collectText(fragment, parts);
    text = parts.join(" ");
  } catch {
    text = fallbackText(source);
  }
  return text
    .replace(/\u00a0/gu, " ")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/**
 * Conservative write-side repair for authored HTML: escape `<` characters that
 * the HTML tokenizer would treat as text (for example `<0.1%`), while leaving
 * tags, closing tags, comments and doctypes untouched.
 */
export function normalizeAuthoredHtml(html) {
  const source = String(html ?? "");
  if (!source) return source;
  return source.replace(/<(?![A-Za-z!/?])/gu, "&lt;");
}
