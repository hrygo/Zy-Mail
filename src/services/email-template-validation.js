import { parseFragment } from "parse5";

const MAX_HTML_BYTES = 1024 * 1024;
const MAX_NODE_COUNT = 10_000;
const MAX_DEPTH = 64;
const MAX_STYLE_LENGTH = 2_048;
const MODES = Object.freeze(["direct", "reply", "threaded-forward"]);
const BLOCK_NAMES = Object.freeze(["greeting", "body", "closing", "signature"]);
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const REQUIRED_STYLE_KEYS = Object.freeze([
  "fontFamily",
  "fontSize",
  "lineHeight",
  "color",
  "backgroundColor",
  "accentColor",
  "maxWidth",
]);
const OPTIONAL_STYLE_KEYS = Object.freeze([
  "secondaryColor",
  "softColor",
  "borderColor",
  "mutedColor",
  "dangerColor",
  "codeBackgroundColor",
  "sectionStyle",
  "tableStyle",
]);

const ALLOWED_ELEMENTS = new Set([
  "a", "abbr", "b", "blockquote", "body", "br", "caption", "center", "code",
  "col", "colgroup", "del", "div", "em", "font", "footer", "h1", "h2", "h3", "h4",
  "h5", "h6", "head", "hr", "html", "i", "li", "main", "ol", "p", "pre", "s",
  "section", "small", "span", "strong", "sub", "sup", "table", "tbody", "td",
  "tfoot", "th", "thead", "tr", "u", "ul",
]);

const MEDIA_ELEMENTS = new Set([
  "applet", "audio", "canvas", "embed", "iframe", "img", "map", "object", "picture",
  "source", "track", "video",
]);

const COMMON_ATTRIBUTES = new Set([
  "aria-describedby", "aria-hidden", "aria-label", "class", "dir", "id", "lang", "role",
  "style", "title",
]);

const TAG_ATTRIBUTES = Object.freeze({
  a: new Set(["href", "rel", "target"]),
  col: new Set(["span", "width"]),
  font: new Set(["color", "face", "size"]),
  table: new Set(["align", "bgcolor", "border", "cellpadding", "cellspacing", "height", "valign", "width"]),
  tbody: new Set(["align", "valign"]),
  td: new Set(["align", "bgcolor", "colspan", "height", "rowspan", "valign", "width"]),
  tfoot: new Set(["align", "valign"]),
  th: new Set(["align", "bgcolor", "colspan", "height", "rowspan", "valign", "width"]),
  thead: new Set(["align", "valign"]),
  tr: new Set(["align", "bgcolor", "height", "valign"]),
});

const RESOURCE_ATTRIBUTES = new Set([
  "action", "background", "code", "codebase", "data", "formaction", "ping", "poster", "src",
  "srcset", "usemap", "xlink:href",
]);

const ALLOWED_CSS_PROPERTIES = new Set([
  "background", "background-color", "border", "border-bottom", "border-collapse", "border-left",
  "border-radius", "border-right", "border-spacing", "border-top", "color", "display", "font-family",
  "font-size", "font-style", "font-weight", "height", "letter-spacing", "line-height", "margin",
  "margin-bottom", "margin-left", "margin-right", "margin-top", "max-width", "min-width", "padding",
  "padding-bottom", "padding-left", "padding-right", "padding-top", "box-sizing", "text-align",
  "text-decoration", "vertical-align", "white-space", "width", "word-break",
]);

const NAMED_COLORS = new Set([
  "black", "blue", "gray", "green", "grey", "navy", "orange", "purple", "red", "transparent",
  "white", "yellow",
]);

const LENGTH_PROPERTIES = new Set([
  "border-spacing", "font-size", "height", "letter-spacing", "margin", "margin-bottom", "margin-left",
  "margin-right", "margin-top", "max-width", "min-width", "padding", "padding-bottom", "padding-left",
  "padding-right", "padding-top", "width",
]);

function result(errors = [], warnings = []) {
  const unique = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = `${item.code}\u0000${item.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const stableErrors = unique(errors);
  const stableWarnings = unique(warnings);
  return {
    valid: stableErrors.length === 0,
    errors: stableErrors,
    warnings: stableWarnings,
  };
}

function error(code, message) {
  return { code, message };
}

function addError(errors, code, message) {
  errors.push(error(code, message));
}

function addWarning(warnings, code, message) {
  warnings.push(error(code, message));
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeText(value, maxLength = 512) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function isSafeFontFamily(value) {
  return isSafeText(value, 256)
    && value.trim() !== ""
    && !/[;{}<>]/.test(value)
    && !/\b(?:url|expression|javascript)\b/i.test(value)
    && /^[\p{L}\p{N}\s,'"()._-]+$/u.test(value);
}

function numericToken(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeLength(value, { min = 0, max = 2_000, allowPercent = true, unitRequired = false } = {}) {
  if (typeof value === "number") return Number.isFinite(value) && value >= min && value <= max;
  if (typeof value !== "string") return false;
  const token = value.trim().toLowerCase();
  if (token === "0") return min <= 0;
  const match = /^(\d+(?:\.\d+)?)(px|pt|em|rem|%)?$/.exec(token);
  if (!match || (unitRequired && !match[2]) || (!allowPercent && match[2] === "%")) return false;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount >= min && amount <= max;
}

function safeLengthList(value, options = {}, { maxItems = 4, allowAuto = false } = {}) {
  const tokens = value.trim().split(/\s+/);
  if (tokens.length === 0 || tokens.length > maxItems) return false;
  return tokens.every((token) => (allowAuto && token.toLowerCase() === "auto") || safeLength(token, options));
}

function safeColor(value) {
  if (typeof value !== "string") return false;
  const token = value.trim().toLowerCase();
  if (NAMED_COLORS.has(token)) return true;
  if (/^#[0-9a-f]{3,4}$/i.test(token) || /^#[0-9a-f]{6,8}$/i.test(token)) return true;
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.exec(token);
  if (!rgb) return false;
  return [rgb[1], rgb[2], rgb[3]].every((part) => Number(part) <= 255);
}

function safeIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/.test(value);
}

function safeCssValue(property, value) {
  const token = value.trim();
  if (!isSafeText(token, MAX_STYLE_LENGTH) || /[<>;]/.test(token)) return false;

  if (property === "color" || property === "background" || property === "background-color") return safeColor(token);
  if (property === "font-family") return isSafeFontFamily(token);
  if (property === "font-size") return safeLength(token, { min: 8, max: 72, allowPercent: false, unitRequired: true });
  if (property === "line-height") {
    const number = numericToken(token);
    return (number !== null && number >= 0.8 && number <= 3.5)
      || safeLength(token, { min: 8, max: 96, allowPercent: false, unitRequired: true });
  }
  if (property === "box-sizing") return new Set(["border-box", "content-box"]).has(token.toLowerCase());
  if (LENGTH_PROPERTIES.has(property)) {
    const allowPercent = ["width", "max-width", "min-width"].includes(property);
    const allowAuto = property === "margin";
    const options = { min: 0, max: 2_000, allowPercent };
    return property === "margin" || property === "padding" || property === "border-spacing"
      ? safeLengthList(token, options, { maxItems: property === "border-spacing" ? 2 : 4, allowAuto })
      : safeLength(token, options);
  }
  if (["border", "border-top", "border-right", "border-bottom", "border-left"].includes(property)) {
    if (token === "0") return true;
    const parts = token.split(/\s+/);
    return parts.length === 3
      && safeLength(parts[0], { min: 0, max: 16, allowPercent: false, unitRequired: true })
      && new Set(["solid", "dashed", "dotted"]).has(parts[1].toLowerCase())
      && safeColor(parts[2]);
  }
  if (property === "border-radius") {
    return safeLengthList(token, { min: 0, max: 32, allowPercent: true }, { maxItems: 4 });
  }
  if (property === "font-style") return new Set(["normal", "italic", "oblique"]).has(token.toLowerCase());
  if (property === "font-weight") return /^(normal|bold|[1-9]00)$/.test(token.toLowerCase());
  if (property === "text-align") return new Set(["left", "center", "right", "justify", "start", "end"]).has(token.toLowerCase());
  if (property === "text-decoration") return /^(none|underline|overline|line-through)(?:\s+(solid|dashed|dotted))?$/.test(token.toLowerCase());
  if (property === "border-collapse") return new Set(["collapse", "separate"]).has(token.toLowerCase());
  if (property === "display") return new Set(["block", "inline", "inline-block", "table", "table-row", "table-cell", "contents"]).has(token.toLowerCase());
  if (property === "vertical-align") return new Set(["baseline", "bottom", "middle", "top"]).has(token.toLowerCase())
    || safeLength(token, { min: 0, max: 96, allowPercent: false });
  if (property === "white-space") return new Set(["normal", "nowrap", "pre", "pre-line", "pre-wrap"]).has(token.toLowerCase());
  if (property === "word-break") return new Set(["normal", "break-all", "break-word", "keep-all"]).has(token.toLowerCase());
  return false;
}

function validateCss(style, errors, warnings) {
  if (typeof style !== "string" || style.length > MAX_STYLE_LENGTH) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "inline style is invalid");
    return;
  }
  if (/\burl\s*\(/i.test(style)) {
    addWarning(warnings, "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED", "inline media is not enabled; remove media before sending");
  }
  if (/[\\@]|\/\*|\*\/|\b(?:url|expression)\s*\(|\bjavascript\s*:/i.test(style)) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "inline style is invalid");
    return;
  }

  const declarations = style.split(";").map((part) => part.trim()).filter(Boolean);
  if (declarations.length === 0) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "inline style is invalid");
    return;
  }
  for (const declaration of declarations) {
    const separator = declaration.indexOf(":");
    if (separator <= 0 || separator !== declaration.lastIndexOf(":")) {
      addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "inline style is invalid");
      continue;
    }
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (!ALLOWED_CSS_PROPERTIES.has(property) || !safeCssValue(property, value)) {
      addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "inline style is invalid");
    }
  }
}

function validateUrl(value, errors) {
  if (typeof value !== "string" || value.length > 2_048 || /[\u0000-\u0020\u007f]/.test(value)) {
    addError(errors, "EMAIL_TEMPLATE_URL_INVALID", "link URL is invalid");
    return;
  }
  const protocol = value.slice(0, value.indexOf(":") + 1).toLowerCase();
  if (protocol !== "http:" && protocol !== "https:" && protocol !== "mailto:" && protocol !== "tel:") {
    addError(errors, "EMAIL_TEMPLATE_URL_INVALID", "link URL is invalid");
    return;
  }
  try {
    const parsed = new URL(value);
    if ((protocol === "http:" || protocol === "https:") && !parsed.hostname) {
      addError(errors, "EMAIL_TEMPLATE_URL_INVALID", "link URL is invalid");
    }
  } catch {
    addError(errors, "EMAIL_TEMPLATE_URL_INVALID", "link URL is invalid");
  }
}

function allowedAttributesFor(tagName) {
  return new Set([
    ...COMMON_ATTRIBUTES,
    ...(TAG_ATTRIBUTES[tagName] || []),
    "data-mail-block",
  ]);
}

function validateAttribute(tagName, attribute, state) {
  const name = String(attribute.name || "").toLowerCase();
  const value = String(attribute.value || "");
  const allowed = allowedAttributesFor(tagName);

  if (name.startsWith("on")) {
    addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "event attributes are not allowed");
    return;
  }
  if (name === "data-mail-signature-slot") {
    if (value !== "true") addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
    return;
  }
  if (RESOURCE_ATTRIBUTES.has(name)) {
    addError(state.errors, "EMAIL_TEMPLATE_MEDIA_UNSUPPORTED", "external and inline media are not enabled");
    addWarning(state.warnings, "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED", "inline media is not enabled; remove media before sending");
    return;
  }
  if (!allowed.has(name)) {
    addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
    return;
  }

  if (name === "data-mail-block") {
    if (!BLOCK_NAMES.includes(value)) {
      addError(state.errors, "EMAIL_TEMPLATE_BLOCK_INVALID", "mail block marker is invalid");
    } else {
      state.blocks[value] += 1;
    }
    return;
  }
  if (name === "class") {
    const tokens = value.split(/\s+/).filter(Boolean);
    if (tokens.some((token) => token.toLowerCase() === "referencequote")) {
      addError(state.errors, "EMAIL_TEMPLATE_REFERENCE_QUOTE", "ReferenceQuote is not allowed in a new draft");
    }
    return;
  }
  if (name === "style") {
    validateCss(value, state.errors, state.warnings);
    return;
  }
  if (name === "href") {
    if (tagName !== "a") addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
    else validateUrl(value, state.errors);
    return;
  }
  if (name === "id" && !safeIdentifier(value)) addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
  if (name === "target" && !new Set(["_blank", "_self", "_parent", "_top"]).has(value.toLowerCase())) {
    addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
  }
  if (name === "rel" && !/^[A-Za-z\s-]{1,128}$/.test(value)) addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
  if (["width", "height", "cellpadding", "cellspacing", "border", "colspan", "rowspan", "span"].includes(name)
    && !/^\d{1,4}$/.test(value)) {
    addError(state.errors, "EMAIL_TEMPLATE_ATTRIBUTE_UNSUPPORTED", "HTML attribute is not allowed");
  }
  if (name === "bgcolor" && !safeColor(value)) addError(state.errors, "EMAIL_TEMPLATE_STYLE_INVALID", "HTML style token is invalid");
  if (name === "face" && !isSafeFontFamily(value)) addError(state.errors, "EMAIL_TEMPLATE_STYLE_INVALID", "HTML style token is invalid");
  if (name === "size" && !/^[1-7]$/.test(value)) addError(state.errors, "EMAIL_TEMPLATE_STYLE_INVALID", "HTML style token is invalid");
}

function validateHtml(html, { mode = null, requireBlocks = true } = {}) {
  const errors = [];
  const warnings = [];
  if (typeof html !== "string") {
    addError(errors, "EMAIL_TEMPLATE_HTML_INVALID", "HTML draft is invalid");
    return result(errors, warnings);
  }
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    addError(errors, "EMAIL_TEMPLATE_HTML_TOO_LARGE", "HTML draft exceeds the size limit");
    return result(errors, warnings);
  }
  if (html.trim() === "") {
    addError(errors, "EMAIL_TEMPLATE_HTML_INVALID", "HTML draft is invalid");
    return result(errors, warnings);
  }

  const parseErrors = [];
  let fragment;
  try {
    fragment = parseFragment(html, { onParseError: (parseError) => parseErrors.push(parseError) });
  } catch {
    addError(errors, "EMAIL_TEMPLATE_HTML_PARSE_ERROR", "HTML draft could not be parsed");
    return result(errors, warnings);
  }
  if (parseErrors.length > 0) addError(errors, "EMAIL_TEMPLATE_HTML_PARSE_ERROR", "HTML draft could not be parsed");

  const state = {
    blocks: { greeting: 0, body: 0, closing: 0, signature: 0 },
    bodyText: "",
    bodyDepth: 0,
    errors,
    warnings,
    nodes: 0,
  };

  function visit(node, depth) {
    if (state.nodes >= MAX_NODE_COUNT) {
      addError(errors, "EMAIL_TEMPLATE_HTML_TOO_LARGE", "HTML draft exceeds the node limit");
      return;
    }
    state.nodes += 1;
    if (depth > MAX_DEPTH) {
      addError(errors, "EMAIL_TEMPLATE_HTML_TOO_DEEP", "HTML draft exceeds the nesting limit");
      return;
    }
    if (node.nodeName === "#text") {
      if (state.bodyDepth > 0) state.bodyText += node.value || "";
      return;
    }
    if (node.nodeName === "#comment") {
      addError(errors, "EMAIL_TEMPLATE_HTML_COMMENT", "HTML comments are not allowed");
      return;
    }
    if (node.nodeName === "#documentType") {
      addError(errors, "EMAIL_TEMPLATE_ELEMENT_UNSUPPORTED", "HTML element is not allowed");
      return;
    }

    const tagName = String(node.tagName || node.nodeName || "").toLowerCase();
    if (!ALLOWED_ELEMENTS.has(tagName)) {
      if (MEDIA_ELEMENTS.has(tagName)) {
        addError(errors, "EMAIL_TEMPLATE_MEDIA_UNSUPPORTED", "external and inline media are not enabled");
        addWarning(warnings, "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED", "inline media is not enabled; remove media before sending");
      } else {
        addError(errors, "EMAIL_TEMPLATE_ELEMENT_UNSUPPORTED", "HTML element is not allowed");
      }
      return;
    }

    const previousBodyDepth = state.bodyDepth;
    let hasBodyBlock = false;
    let hasSignatureMarker = false;
    for (const attribute of node.attrs || []) {
      const name = String(attribute.name || "").toLowerCase();
      if (name === "data-mail-block" && attribute.value === "body") hasBodyBlock = true;
      if (name === "data-mail-block" && attribute.value === "signature") hasSignatureMarker = true;
      validateAttribute(tagName, attribute, state);
    }
    if (hasBodyBlock) state.bodyDepth += 1;
    const hasClassSignature = (node.attrs || []).some((attribute) => String(attribute.name).toLowerCase() === "class"
      && String(attribute.value).split(/\s+/).some((token) => token.toLowerCase() === "signature"));
    if (hasClassSignature && !hasSignatureMarker) {
      state.blocks.signature += 1;
    }
    for (const child of node.childNodes || []) visit(child, depth + 1);
    state.bodyDepth = previousBodyDepth;
  }

  for (const child of fragment.childNodes || []) visit(child, 1);

  if (state.blocks.signature > 1) {
    addError(errors, "EMAIL_TEMPLATE_SIGNATURE_COUNT", "at most one signature block is allowed");
  }
  if (requireBlocks) {
    if (!MODES.includes(mode)) {
      addError(errors, "EMAIL_TEMPLATE_MODE_INVALID", "email draft mode is invalid");
    } else {
      const required = mode === "direct" ? ["greeting", "body", "closing"] : ["body"];
      for (const block of required) {
        if (state.blocks[block] !== 1) addError(errors, "EMAIL_TEMPLATE_BLOCK_REQUIRED", "required mail block is missing");
      }
      const optional = mode === "direct" ? [] : ["greeting", "closing"];
      for (const block of [...required, ...optional]) {
        if (state.blocks[block] > 1) addError(errors, "EMAIL_TEMPLATE_BLOCK_COUNT", "mail block count is invalid");
      }
      if (state.blocks.body === 1 && state.bodyText.replace(/[\s\u00a0\u200b\ufeff]/g, "") === "") {
        addError(errors, "EMAIL_TEMPLATE_BODY_EMPTY", "visible body text is required");
      }
    }
  }

  return result(errors, warnings);
}

function validateManifest(profile, errors) {
  const manifest = profile?.manifest;
  if (!isPlainObject(manifest)
    || profile?.id !== manifest.id
    || typeof profile?.id !== "string"
    || !TEMPLATE_ID.test(profile.id)
    || manifest.schemaVersion !== 1
    || !isSafeText(manifest.name, 256) || manifest.name.trim() === ""
    || !isSafeText(manifest.version, 64) || manifest.version.trim() === ""
    || (Object.hasOwn(manifest, "description")
      && (!isSafeText(manifest.description, 240) || manifest.description.trim() === ""))
    || !Array.isArray(manifest.modes)
    || manifest.modes.length !== MODES.length
    || manifest.modes.some((mode, index) => mode !== MODES[index])) {
    addError(errors, "EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest is invalid");
  }
}

function validateStyle(style, errors) {
  const allowed = new Set([...REQUIRED_STYLE_KEYS, ...OPTIONAL_STYLE_KEYS]);
  if (!isPlainObject(style) || Object.keys(style).some((key) => !allowed.has(key))) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
    return;
  }
  for (const key of REQUIRED_STYLE_KEYS) {
    if (!Object.hasOwn(style, key)) addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
  }
  if (!isSafeFontFamily(style.fontFamily)
    || !safeLength(style.fontSize, { min: 8, max: 72, allowPercent: false, unitRequired: typeof style.fontSize === "string" })
    || !(numericToken(style.lineHeight) !== null
      ? numericToken(style.lineHeight) >= 0.8 && numericToken(style.lineHeight) <= 3.5
      : safeLength(style.lineHeight, { min: 8, max: 96, allowPercent: false, unitRequired: true }))
    || !safeColor(style.color)
    || !safeColor(style.backgroundColor)
    || !safeColor(style.accentColor)
    || !safeLength(style.maxWidth, { min: 320, max: 2_000, allowPercent: true, unitRequired: typeof style.maxWidth === "string" })) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
  }
  for (const key of ["secondaryColor", "softColor", "borderColor", "mutedColor", "dangerColor", "codeBackgroundColor"]) {
    if (Object.hasOwn(style, key) && !safeColor(style[key])) {
      addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
    }
  }
  if (Object.hasOwn(style, "sectionStyle") && !new Set(["rule", "band", "plain"]).has(style.sectionStyle)) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
  }
  if (Object.hasOwn(style, "tableStyle") && !new Set(["bordered", "minimal"]).has(style.tableStyle)) {
    addError(errors, "EMAIL_TEMPLATE_STYLE_INVALID", "template style is invalid");
  }
}

export function validateEmailSignature(html) {
  if (typeof html !== "string") return result([error("EMAIL_TEMPLATE_SIGNATURE_INVALID", "template signature is invalid")]);
  return html.trim() ? validateHtml(html, { requireBlocks: false }) : result([]);
}

export function validateEmailTemplate(profile) {
  const errors = [];
  const warnings = [];
  try {
    if (!isPlainObject(profile)) return result([error("EMAIL_TEMPLATE_PROFILE_INVALID", "template profile is invalid")], warnings);

    validateManifest(profile, errors);
    validateStyle(profile.style, errors);
    if (!isSafeText(profile.voice, 256 * 1024) || profile.voice.trim() === "") addError(errors, "EMAIL_TEMPLATE_VOICE_INVALID", "template voice is invalid");
    if (typeof profile.layout !== "string" || profile.layout.trim() === "") {
      addError(errors, "EMAIL_TEMPLATE_LAYOUT_INVALID", "template layout is invalid");
    } else {
      const layoutResult = validateHtml(profile.layout, { mode: "direct" });
      errors.push(...layoutResult.errors);
      warnings.push(...layoutResult.warnings);
    }
    const signatureResult = validateEmailSignature(profile.signature);
    errors.push(...signatureResult.errors);
    warnings.push(...signatureResult.warnings);
  } catch {
    return result([error("EMAIL_TEMPLATE_PROFILE_INVALID", "template profile is invalid")]);
  }
  return result(errors, warnings);
}

export function validateEmailDraft(profile, options = {}) {
  try {
    if (!isPlainObject(options)) return result([error("EMAIL_TEMPLATE_INPUT_INVALID", "email template input is invalid")]);
    const { html, mode = "direct" } = options;
    const profileResult = validateEmailTemplate(profile);
    const draftResult = validateHtml(html, { mode });
    const errors = [...profileResult.errors, ...draftResult.errors];
    const warnings = [...profileResult.warnings, ...draftResult.warnings];

    return result(errors, warnings);
  } catch {
    return result([error("EMAIL_TEMPLATE_INPUT_INVALID", "email template input is invalid")]);
  }
}
