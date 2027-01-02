import { parseFragment, serialize } from "parse5";

/**
 * HTML sanitiser for human-compose content and email templates.
 *
 * Infrastructure layer: drives the third-party HTML parser.
 * `src/services/human-compose-html.js` stays as the legacy compatibility
 * facade.
 */

const ALLOWED_ELEMENTS = new Set([
  "a", "b", "blockquote", "br", "caption", "code", "del", "div", "em", "h1", "h2", "h3",
  "h4", "h5", "h6", "hr", "i", "li", "ol", "p", "pre", "s", "small",
  "strong", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
]);

const BLOCKED_ELEMENTS = new Set([
  "base", "embed", "form", "head", "iframe", "link", "meta", "object", "script", "style",
  "svg", "template", "title",
]);

const SAFE_ATTRIBUTES = new Map([
  ["a", new Set(["href", "rel", "target", "title"])],
  ["blockquote", new Set(["cite"])],
  ["code", new Set(["title"])],
  ["div", new Set(["dir", "title"])],
  ["img", new Set(["alt", "height", "src", "title", "width"])],
  ["p", new Set(["dir", "title"])],
  ["pre", new Set(["title"])],
  ["table", new Set(["align", "bgcolor", "border", "cellpadding", "cellspacing", "height", "role", "valign", "width"])],
  ["tbody", new Set(["align", "role", "valign"])],
  ["td", new Set(["align", "bgcolor", "colspan", "height", "role", "rowspan", "valign", "width"])],
  ["tfoot", new Set(["align", "role", "valign"])],
  ["th", new Set(["align", "bgcolor", "colspan", "height", "role", "rowspan", "valign", "width"])],
  ["thead", new Set(["align", "role", "valign"])],
  ["tr", new Set(["align", "bgcolor", "height", "role", "valign"])],
  ["*", new Set(["dir", "role", "title"])],
]);

const SAFE_STYLE_PROPERTIES = new Set([
  "background", "background-color", "border", "border-bottom", "border-collapse", "border-left",
  "border-radius", "border-right", "border-spacing", "border-top", "box-sizing", "color",
  "display", "font-family", "font-size", "font-style", "font-weight", "height", "letter-spacing",
  "line-height", "margin", "margin-bottom", "margin-left", "margin-right", "margin-top", "max-width",
  "min-width", "padding", "padding-bottom", "padding-left", "padding-right", "padding-top", "text-align",
  "text-decoration", "vertical-align", "white-space", "width", "word-break",
]);

const MAIL_BLOCKS = new Set(["greeting", "body", "closing", "signature"]);
const ALIGNMENTS = new Set(["left", "center", "right", "justify"]);
const VERTICAL_ALIGNMENTS = new Set(["baseline", "bottom", "middle", "top"]);
const NAMED_COLORS = new Set([
  "black", "blue", "gray", "green", "grey", "navy", "orange", "purple", "red", "transparent",
  "white", "yellow",
]);

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const UNSAFE_STYLE_PATTERN = /\\|@import|expression\s*\(|image-set\s*\(|url\s*\(|https?:|\/\//iu;

function safeColor(value) {
  const token = String(value || "").trim().toLowerCase();
  if (NAMED_COLORS.has(token) || /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(token)) {
    return true;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/iu.exec(token);
  return Boolean(rgb) && [rgb[1], rgb[2], rgb[3]].every((part) => Number(part) <= 255);
}

function safeUrl(tagName, attribute, value) {
  const normalized = String(value || "").trim();
  if (!normalized || normalized.length > 2_048 || CONTROL_CHARACTER_PATTERN.test(normalized)) return false;
  if (/[\t\n\r\\]/u.test(normalized)) return false;
  if (/^(?:javascript|vbscript|data|file):/iu.test(normalized)) return false;
  if (normalized.startsWith("//")) return false;
  if (tagName === "a" && attribute === "href") {
    return /^(?:https?:|mailto:|tel:|\/(?!\/)|\.\.?\/|#)/iu.test(normalized);
  }
  return /^(?:\/(?!\/)|\.\.?\/|#)/u.test(normalized);
}

function safeStyle(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 1_024 || CONTROL_CHARACTER_PATTERN.test(raw) || UNSAFE_STYLE_PATTERN.test(raw)) return "";
  const declarations = raw.split(";").flatMap((declaration) => {
    const separator = declaration.indexOf(":");
    if (separator < 1) return [];
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const styleValue = declaration.slice(separator + 1).trim();
    if (!SAFE_STYLE_PROPERTIES.has(property) || !styleValue || styleValue.length > 160) return [];
    return [`${property}: ${styleValue}`];
  });
  return declarations.join("; ");
}

const SAFE_CLASSES = new Set([
  "compose-code-block",
  "compose-inline-code",
  "compose-callout",
  // `human_compose_sessions.html_body` must never persist `ReferenceQuote`;
  // Coremail injects it at send time and reply-merge.js/send-verification.js rely on that boundary.
]);

function sanitizeAttributes(node, tagName) {
  const allowed = new Set([...(SAFE_ATTRIBUTES.get("*") || []), ...(SAFE_ATTRIBUTES.get(tagName) || [])]);
  const attributes = [];
  let targetBlank = false;
  for (const attribute of node.attrs || []) {
    const name = String(attribute.name || "").toLowerCase();
    const value = String(attribute.value || "").trim();
    if (name === "data-mail-block") {
      if (MAIL_BLOCKS.has(value)) attributes.push({ name, value });
      continue;
    }
    if (name.startsWith("on") || name === "srcdoc" || name.startsWith("data-")) continue;
    if (name === "class") {
      const classes = value
        .split(/\s+/)
        .filter((className) => SAFE_CLASSES.has(className));
      if (classes.length > 0) attributes.push({ name: "class", value: classes.join(" ") });
      continue;
    }
    if (name === "style") {
      const style = safeStyle(value);
      if (style) attributes.push({ name, value: style });
      continue;
    }
    if (!allowed.has(name)) continue;
    if ((name === "href" || name === "src" || name === "cite") && !safeUrl(tagName, name, value)) continue;
    if (name === "target") {
      if (value !== "_blank") continue;
      targetBlank = true;
    }
    if ((name === "width" || name === "height" || name === "cellpadding" || name === "cellspacing"
      || name === "border" || name === "colspan" || name === "rowspan")
      && !/^\d{1,4}$/u.test(value)) continue;
    if ((name === "align" && !ALIGNMENTS.has(value.toLowerCase()))
      || (name === "valign" && !VERTICAL_ALIGNMENTS.has(value.toLowerCase()))) continue;
    if (name === "bgcolor" && !safeColor(value)) continue;
    if (name === "role" && !/^[a-z][a-z0-9 _:-]{0,63}$/iu.test(value)) continue;
    attributes.push({ name, value });
  }
  if (tagName === "a" && targetBlank) {
    const relIndex = attributes.findIndex((attribute) => attribute.name === "rel");
    if (relIndex === -1) {
      attributes.push({ name: "rel", value: "noreferrer noopener" });
    } else {
      const tokens = attributes[relIndex].value.split(/\s+/).filter(Boolean);
      const lower = new Set(tokens.map((token) => token.toLowerCase()));
      if (!lower.has("noreferrer") || !lower.has("noopener")) {
        const merged = [];
        const seen = new Set();
        for (const token of ["noreferrer", "noopener", ...tokens]) {
          const key = token.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(token);
          }
        }
        attributes[relIndex] = { name: "rel", value: merged.join(" ") };
      }
    }
  }
  return attributes;
}

function sanitizeNodes(nodes) {
  const result = [];
  for (const node of nodes || []) {
    if (node.nodeName === "#text") {
      result.push(node);
      continue;
    }
    if (node.nodeName === "#comment") continue;
    const tagName = String(node.tagName || node.nodeName || "").toLowerCase();
    const children = sanitizeNodes(node.childNodes);
    if (BLOCKED_ELEMENTS.has(tagName)) continue;
    if (!ALLOWED_ELEMENTS.has(tagName)) {
      result.push(...children);
      continue;
    }
    node.attrs = sanitizeAttributes(node, tagName);
    node.childNodes = children;
    result.push(node);
  }
  return result;
}

/**
 * Sanitize HTML written by the human Compose editor before persistence or send.
 * This is the server-side equivalent of the WebUI email HTML boundary: it is
 * deliberately narrower than a general email renderer and never trusts DOM
 * event attributes, executable elements, external passive resources, or CSS
 * loaders.
 */
export function sanitizeHumanComposeHtml(html) {
  if (typeof html !== "string" || !html.trim()) return "";
  const fragment = parseFragment(html);
  fragment.childNodes = sanitizeNodes(fragment.childNodes);
  return serialize(fragment).trim();
}