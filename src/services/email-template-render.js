import { extname } from "node:path";

import { Marked } from "marked";
import { parseFragment, serialize } from "parse5";

import { sanitizeHumanComposeHtml } from "./human-compose-html.js";
import { validateEmailDraft, validateEmailTemplate } from "./email-template-validation.js";
import { normalizeInstalledSignatureHtml } from "./mail-signature.js";

const EMAIL_MARKDOWN = new Marked({
  async: false,
  breaks: true,
  gfm: true,
});

// Strict CommonMark leaves `**标点：**正文` unclosed when a punctuation mark
// sits immediately before the closing `**` and a non-whitespace CJK/word char
// follows it. Match that inline boundary explicitly outside code spans/blocks.
EMAIL_MARKDOWN.use({
  extensions: [{
    name: "cjkPunctuationStrong",
    level: "inline",
    start(src) {
      const index = src.indexOf("**");
      return index >= 0 ? index : undefined;
    },
    tokenizer(src) {
      if (!src.startsWith("**") || src.startsWith("***")) return undefined;
      const close = src.indexOf("**", 2);
      if (close <= 2 || src[close - 1] === "\\") return undefined;
      const inner = src.slice(2, close);
      if (/[\r\n]/u.test(inner) || /^\s|\s$/u.test(inner)) return undefined;
      if (!/[：:。！？!?,，、；;）)】》」』"”'’]$/u.test(inner)) return undefined;
      const next = src.slice(close + 2, close + 4);
      if (!next || /^[\s\p{P}*]/u.test(next)) return undefined;
      return {
        type: "strong",
        raw: src.slice(0, close + 2),
        text: inner,
        tokens: this.lexer.inlineTokens(inner),
      };
    },
  }],
});

const MAX_SOURCE_BYTES = 512 * 1024;
const SOURCE_FORMATS = new Set(["markdown", "text", "html"]);
const FORMAT_EXTENSIONS = new Map([
  [".md", "markdown"],
  [".markdown", "markdown"],
  [".mdown", "markdown"],
  [".txt", "text"],
  [".text", "text"],
  [".html", "html"],
  [".htm", "html"],
]);

const COMPACT_CONTAINERS = new Set(["blockquote", "li", "td", "th"]);
const BLOCK_LEVEL_TAGS = new Set([
  "div", "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "blockquote", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  "pre", "hr", "section", "footer", "main",
]);

class EmailTemplateRenderError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "EmailTemplateRenderError";
    this.code = code;
  }
}

function renderError(code, message) {
  return new EmailTemplateRenderError(code, message);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function textToHtml(source) {
  return source
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replaceAll("\n", "<br>")}</p>`)
    .join("\n");
}

function markdownToHtml(source) {
  const html = String(EMAIL_MARKDOWN.parse(source.replace(/\r\n?/g, "\n")));
  // GFM task-list checkboxes are stripped during HTML sanitization; preserve the
  // check status as plain typographic glyphs for email clients.
  return html.replace(/<input\b([^>]*\btype=["']?checkbox["']?[^>]*)>[ \t]?/gi, (_match, attrs) => (
    /\bchecked\b/i.test(attrs) ? "☑ " : "☐ "
  ));
}

function sourceToHtml(source, format) {
  if (format === "markdown") return markdownToHtml(source);
  if (format === "html") return source;
  return textToHtml(source);
}

function nodeText(node) {
  if (node.nodeName === "#text") return node.value || "";
  return (node.childNodes || []).map(nodeText).join("");
}

function attrValue(node, name) {
  const target = name.toLowerCase();
  return (node.attrs || []).find((attribute) => String(attribute.name).toLowerCase() === target)?.value ?? null;
}

function setStyle(node, style) {
  node.attrs = (node.attrs || []).filter((attribute) => attribute.name !== "style");
  node.attrs.push({ name: "style", value: style });
}

function setAttribute(node, name, value) {
  const existing = (node.attrs || []).find((attribute) => attribute.name === name);
  if (existing) existing.value = value;
  else node.attrs = [...(node.attrs || []), { name, value }];
}

function cellAlign(node) {
  const declared = attrValue(node, "align")?.trim().toLowerCase();
  if (declared && ["left", "center", "right"].includes(declared)) return declared;
  const inline = attrValue(node, "style");
  const match = inline ? /\btext-align\s*:\s*(left|center|right)\b/i.exec(inline) : null;
  return match ? match[1].toLowerCase() : "left";
}

function containsBlockDescendant(node) {
  return (node?.childNodes || []).some((child) => {
    if (!child?.tagName) return false;
    const tag = String(child.tagName).toLowerCase();
    return BLOCK_LEVEL_TAGS.has(tag) || containsBlockDescendant(child);
  });
}

function isLeafTextDiv(node) {
  if (!node?.tagName || String(node.tagName).toLowerCase() !== "div") return false;
  if (blockName(node)) return false;
  return !containsBlockDescendant(node) && hasVisibleText(node.childNodes);
}

function containsNonTextBlockContent(node) {
  if (!node?.tagName) return false;
  const tag = String(node.tagName).toLowerCase();
  if (["hr", "table", "img", "blockquote", "pre", "ul", "ol"].includes(tag)) return true;
  return (node.childNodes || []).some(containsNonTextBlockContent);
}

function isEmptyEdgeBlock(node) {
  if (!node?.tagName) return false;
  const tag = String(node.tagName).toLowerCase();
  if (tag !== "p" && tag !== "div") return false;
  if (blockName(node)) return false;
  if (containsNonTextBlockContent(node)) return false;
  return !hasVisibleText([node]);
}

function isIgnorableTextNode(node) {
  return node?.nodeName === "#text" && (node.value || "").replace(/[\s\u00a0\u200b\ufeff]/g, "") === "";
}

function trimEmptyEdgeBlocks(nodes) {
  const list = [...(nodes || [])];
  while (list.length > 0 && (isIgnorableTextNode(list[0]) || isEmptyEdgeBlock(list[0]))) {
    list.shift();
  }
  while (list.length > 0 && (isIgnorableTextNode(list.at(-1)) || isEmptyEdgeBlock(list.at(-1)))) {
    list.pop();
  }
  return list;
}

function trimPreTrailingNewline(preNode) {
  const children = preNode.childNodes || [];
  let targetContainer = preNode;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child?.tagName && String(child.tagName).toLowerCase() === "code") {
      targetContainer = child;
      break;
    }
    if (child?.nodeName === "#text" && (child.value || "").trim() !== "") {
      break;
    }
  }
  const leaves = targetContainer.childNodes || [];
  for (let i = leaves.length - 1; i >= 0; i -= 1) {
    const leaf = leaves[i];
    if (leaf?.nodeName === "#text" && typeof leaf.value === "string") {
      leaf.value = leaf.value.replace(/\r?\n$/, "");
      break;
    }
  }
}

function collectTableRows(node, out = []) {
  for (const child of node.childNodes || []) {
    if (!child?.tagName) continue;
    const tag = String(child.tagName).toLowerCase();
    if (tag === "tr") out.push(child);
    else if (tag === "thead" || tag === "tbody" || tag === "tfoot") collectTableRows(child, out);
  }
  return out;
}

function buildTableMeta(tableNode) {
  const rows = collectTableRows(tableNode);
  const dataRows = rows.filter((row) => (row.childNodes || []).some(
    (cell) => cell?.tagName && String(cell.tagName).toLowerCase() === "td",
  ));
  const rowMeta = new WeakMap();
  dataRows.forEach((row, index) => {
    rowMeta.set(row, {
      dataRowIndex: index,
      isLastDataRow: index === dataRows.length - 1,
    });
  });

  const columns = new Map();
  for (const row of rows) {
    let colIndex = 0;
    for (const cell of row.childNodes || []) {
      const tag = cell?.tagName ? String(cell.tagName).toLowerCase() : "";
      if (tag !== "th" && tag !== "td") continue;
      const colspan = Math.max(1, Number.parseInt(attrValue(cell, "colspan") || "1", 10) || 1);
      if (colspan === 1) {
        const list = columns.get(colIndex) || [];
        list.push({ isHeader: tag === "th", text: nodeText(cell).trim() });
        columns.set(colIndex, list);
      } else {
        for (let offset = 0; offset < colspan; offset += 1) {
          columns.set(colIndex + offset, null);
        }
      }
      colIndex += colspan;
    }
  }

  const compactColumns = new Set();
  for (const [colIndex, cells] of columns.entries()) {
    if (!Array.isArray(cells) || cells.length < 2) continue;
    const headers = cells.filter((cell) => cell.isHeader);
    const dataCells = cells.filter((cell) => !cell.isHeader);
    if (headers.length === 0 || dataCells.length === 0) continue;
    const headerCompact = headers.every((cell) => {
      const chars = Array.from(cell.text);
      return chars.length > 0 && chars.length <= 4 && !/\s/u.test(cell.text);
    });
    const dataCompact = dataCells.every((cell) => {
      const chars = Array.from(cell.text);
      return chars.length > 0 && chars.length <= 10 && !/\s/u.test(cell.text);
    });
    if (headerCompact && dataCompact) {
      compactColumns.add(colIndex);
    }
  }

  return { rowMeta, compactColumns };
}

function elementStyle(tagName, node, tokens, context = {}) {
  const {
    color,
    accent,
    secondary,
    soft,
    border,
    rowBorder,
    zebraBg,
    muted,
    danger,
    codeBackground,
    sectionStyle,
    tableStyle,
    fontSize,
    lineHeight,
    h1Size,
    h2Size,
    h3Size,
    h4Size,
    tableFontSize,
    codeFontSize,
    smallFontSize,
  } = tokens;

  const {
    insidePre = false,
    compact = false,
    insideListItem = false,
    isFirstRoot = false,
    isLastRoot = false,
    isLastSibling = false,
    rowInfo = null,
    compactColumn = false,
    leafDiv = false,
  } = context;

  const text = `color:${color};font-size:${fontSize};line-height:${lineHeight};`;
  const top = (value) => (isFirstRoot ? "0" : value);
  const bottom = (value) => (isLastRoot ? "0" : value);

  if (tagName === "h1") {
    return `margin:${top("20px")} 0 ${bottom("16px")};color:${accent};font-size:${h1Size};font-weight:700;line-height:1.35;`;
  }
  if (tagName === "h2") {
    if (sectionStyle === "band") {
      return `margin:${top("24px")} 0 ${bottom("12px")};padding:7px 14px;border:0;border-left:4px solid ${accent};border-radius:0 4px 4px 0;background-color:${soft};color:${accent};font-size:${h2Size};font-weight:700;line-height:1.45;`;
    }
    if (sectionStyle === "plain") {
      return `margin:${top("22px")} 0 ${bottom("10px")};color:${accent};font-size:${h2Size};font-weight:700;line-height:1.45;`;
    }
    return `margin:${top("24px")} 0 ${bottom("12px")};padding:0 0 7px;border:0;border-bottom:1px solid ${border};color:${accent};font-size:${h2Size};font-weight:700;line-height:1.45;`;
  }
  if (tagName === "h3") {
    return `margin:${top("18px")} 0 ${bottom("8px")};color:${accent};font-size:${h3Size};font-weight:700;line-height:1.5;`;
  }
  if (tagName === "h4" || tagName === "h5" || tagName === "h6") {
    return `margin:${top("14px")} 0 ${bottom("6px")};color:${color};font-size:${h4Size};font-weight:700;line-height:1.55;`;
  }
  if (tagName === "p" || (tagName === "div" && leafDiv)) {
    if (compact) {
      return isLastSibling ? `margin:0;${text}` : `margin:0 0 8px;${text}`;
    }
    return isLastRoot ? `margin:0;${text}` : `margin:0 0 12px;${text}`;
  }
  if (tagName === "ul" || tagName === "ol") {
    if (insideListItem) {
      return `margin:6px 0 4px;padding-left:20px;${text}`;
    }
    return `margin:0 0 ${bottom("14px")};padding-left:22px;${text}`;
  }
  if (tagName === "li") {
    return isLastSibling ? `margin:0;${text}` : `margin:0 0 6px;${text}`;
  }
  if (tagName === "blockquote") {
    const important = /\b(?:important|warning|urgent)\b|重要|紧急/i.test(nodeText(node));
    return important
      ? `margin:${top("16px")} 0 ${bottom("16px")};padding:11px 16px;border:0;border-left:4px solid ${danger};border-radius:0 4px 4px 0;background-color:#FFF4F2;color:${color};`
      : `margin:${top("16px")} 0 ${bottom("16px")};padding:11px 16px;border:0;border-left:4px solid ${accent};border-radius:0 4px 4px 0;background-color:${soft};color:${color};`;
  }
  if (tagName === "table") {
    return tableStyle === "minimal"
      ? `width:100%;margin:${top("14px")} 0 ${bottom("16px")};border-collapse:collapse;border-spacing:0;border:0;border-top:2px solid ${accent};border-bottom:1px solid ${border};`
      : `width:100%;margin:${top("14px")} 0 ${bottom("16px")};border-collapse:collapse;border-spacing:0;border:1px solid ${border};`;
  }
  if (tagName === "th") {
    const align = cellAlign(node);
    const nowrap = compactColumn ? "white-space:nowrap;" : "";
    return tableStyle === "minimal"
      ? `padding:9px 12px;border:0;border-bottom:1px solid ${accent};background-color:transparent;color:${accent};font-size:${tableFontSize};font-weight:700;line-height:1.55;word-break:keep-all;${nowrap}vertical-align:top;text-align:${align};`
      : `padding:9px 12px;border:1px solid ${border};background-color:${soft};color:${accent};font-size:${tableFontSize};font-weight:700;line-height:1.55;word-break:keep-all;${nowrap}vertical-align:top;text-align:${align};`;
  }
  if (tagName === "td") {
    const align = cellAlign(node);
    const nowrap = compactColumn ? "white-space:nowrap;" : "";
    const tableText = `color:${color};font-size:${tableFontSize};line-height:1.6;${nowrap}vertical-align:top;text-align:${align};`;
    if (tableStyle === "minimal") {
      const bottomBorder = rowInfo?.isLastDataRow ? "0" : `1px solid ${rowBorder}`;
      return `padding:9px 12px;border:0;border-bottom:${bottomBorder};${tableText}`;
    }
    const zebra = rowInfo && rowInfo.dataRowIndex % 2 === 1 ? `background-color:${zebraBg};` : "";
    return `padding:9px 12px;border:1px solid ${border};${zebra}${tableText}`;
  }
  if (tagName === "a") {
    return `color:${secondary};text-decoration:underline;`;
  }
  if (tagName === "strong" || tagName === "b") {
    return `color:${color};font-weight:700;`;
  }
  if (tagName === "s" || tagName === "del") {
    return `color:${muted};text-decoration:line-through;`;
  }
  if (tagName === "code") {
    if (insidePre) {
      return `padding:0;border:0;background-color:transparent;color:${color};font-family:Consolas,'SFMono-Regular',Menlo,monospace;font-size:${codeFontSize};`;
    }
    return `padding:2px 5px;border:1px solid ${border};border-radius:3px;background-color:${codeBackground};color:${accent};font-family:Consolas,'SFMono-Regular',Menlo,monospace;font-size:${codeFontSize};word-break:break-word;`;
  }
  if (tagName === "pre") {
    return `margin:${top("14px")} 0 ${bottom("16px")};padding:12px 16px;border:1px solid ${border};border-radius:4px;background-color:${codeBackground};color:${color};font-family:Consolas,'SFMono-Regular',Menlo,monospace;font-size:${codeFontSize};line-height:1.6;white-space:pre-wrap;word-break:break-word;`;
  }
  if (tagName === "hr") {
    return `margin:${top("22px")} 0 ${bottom("22px")};border:0;border-top:1px solid ${border};height:0;`;
  }
  if (tagName === "small") {
    return `color:${muted};font-size:${smallFontSize};line-height:1.6;`;
  }
  return "";
}

function decorateNodes(nodes, tokens, context = {}) {
  const elementNodes = (nodes || []).filter((node) => Boolean(node?.tagName));
  const isRoot = Boolean(context.isRoot);
  let rowColIndex = 0;

  elementNodes.forEach((node, index) => {
    const tagName = String(node.tagName).toLowerCase();
    const leafDiv = tagName === "div" && isLeafTextDiv(node);
    const isFirstSibling = index === 0;
    const isLastSibling = index === elementNodes.length - 1;
    const isFirstRoot = isRoot && isFirstSibling;
    const isLastRoot = isRoot && isLastSibling;

    if (tagName === "pre") {
      trimPreTrailingNewline(node);
    }

    let compactColumn = false;
    if (tagName === "th" || tagName === "td") {
      const colspan = Math.max(1, Number.parseInt(attrValue(node, "colspan") || "1", 10) || 1);
      compactColumn = colspan === 1 && Boolean(context.compactColumns?.has(rowColIndex));
      rowColIndex += colspan;
    }

    const rowInfo = tagName === "tr" ? context.tableRowMeta?.get(node) ?? null : context.rowInfo ?? null;
    const style = elementStyle(tagName, node, tokens, {
      ...context,
      leafDiv,
      isFirstRoot,
      isLastRoot,
      isLastSibling,
      rowInfo,
      compactColumn,
    });
    if (style) setStyle(node, style);

    if (tagName === "a") {
      setAttribute(node, "target", "_blank");
      setAttribute(node, "rel", "noreferrer noopener");
    }
    if (tagName === "table") {
      setAttribute(node, "cellpadding", "0");
      setAttribute(node, "cellspacing", "0");
      setAttribute(node, "border", "0");
    }

    const nextCompact = COMPACT_CONTAINERS.has(tagName)
      || (Boolean(context.compact) && !["ul", "ol", "table"].includes(tagName));
    const tableMeta = tagName === "table" ? buildTableMeta(node) : null;
    const nextTableRowMeta = tableMeta
      ? tableMeta.rowMeta
      : ["thead", "tbody", "tfoot", "tr"].includes(tagName)
        ? context.tableRowMeta
        : null;
    const nextCompactColumns = tableMeta
      ? tableMeta.compactColumns
      : ["thead", "tbody", "tfoot", "tr"].includes(tagName)
        ? context.compactColumns
        : null;
    const propagateRoot = isRoot && tagName === "div" && !leafDiv && !blockName(node) && elementNodes.length === 1;

    decorateNodes(node.childNodes, tokens, {
      insidePre: Boolean(context.insidePre) || tagName === "pre",
      compact: nextCompact,
      insideListItem: tagName === "li",
      isRoot: propagateRoot,
      tableRowMeta: nextTableRowMeta,
      compactColumns: nextCompactColumns,
      rowInfo,
    });
  });
}

function hasInlineStyle(node) {
  return (node.attrs || []).some(
    (attribute) => String(attribute.name).toLowerCase() === "style" && String(attribute.value || "").trim() !== "",
  );
}

function mergeMissingInlineStyles(node, additions) {
  const existingRaw = attrValue(node, "style") || "";
  const existingProps = new Set(
    existingRaw
      .split(";")
      .map((decl) => decl.split(":")[0]?.trim().toLowerCase())
      .filter(Boolean),
  );
  const missing = [];
  for (const [prop, val] of Object.entries(additions)) {
    const key = prop.toLowerCase();
    if (existingProps.has(key)) continue;
    if (key === "border" && ["border-top", "border-right", "border-bottom", "border-left"].some((side) => existingProps.has(side))) {
      continue;
    }
    missing.push(`${prop}:${val}`);
  }
  if (missing.length === 0) return;
  const trimmed = existingRaw.trim().replace(/;+\s*$/u, "");
  const combined = trimmed ? `${trimmed};${missing.join(";")};` : `${missing.join(";")};`;
  setStyle(node, combined);
}

function decorateSignatureNodes(nodes, tokens) {
  const elementNodes = (nodes || []).filter((node) => Boolean(node?.tagName));
  elementNodes.forEach((node, index) => {
    const tagName = String(node.tagName).toLowerCase();
    const isLastSibling = index === elementNodes.length - 1;
    if (tagName === "table") {
      setAttribute(node, "role", "presentation");
      setAttribute(node, "cellpadding", "0");
      setAttribute(node, "cellspacing", "0");
      setAttribute(node, "border", "0");
      mergeMissingInlineStyles(node, {
        border: "0",
        "border-collapse": "collapse",
        "border-spacing": "0",
      });
    } else if (tagName === "td" || tagName === "th") {
      mergeMissingInlineStyles(node, { border: "0" });
    } else if (!hasInlineStyle(node)) {
      if (tagName === "p" || isLeafTextDiv(node)) {
        setStyle(node, `margin:0${isLastSibling ? "" : " 0 4px"};line-height:1.65;`);
      } else if (tagName === "a") {
        setStyle(node, `color:${tokens.secondary};text-decoration:underline;`);
      } else if (tagName === "strong" || tagName === "b") {
        setStyle(node, `color:${tokens.color};font-weight:700;`);
      }
    }
    decorateSignatureNodes(node.childNodes, tokens);
  });
}

function blockName(node) {
  return (node.attrs || []).find((attribute) => attribute.name === "data-mail-block")?.value || null;
}

function hasVisibleText(nodes) {
  return (nodes || []).map(nodeText).join("").replace(/[\s\u00a0\u200b\ufeff]/g, "") !== "";
}

// Finds the first block outside any nested body block, so a legacy template
// wrapped inside another template only yields its outermost greeting/closing.
function findBlock(nodes, name) {
  for (const node of nodes || []) {
    if (!node.tagName) continue;
    const current = blockName(node);
    if (current === name) return node;
    if (current === "body") continue;
    const found = findBlock(node.childNodes, name);
    if (found) return found;
  }
  return null;
}

function removeBlocks(nodes, name) {
  return (nodes || []).filter((node) => {
    if (!node.tagName) return true;
    if (blockName(node) === name) return false;
    node.childNodes = removeBlocks(node.childNodes, name);
    return true;
  });
}

/**
 * Re-applying a template to an editor body that already carries a rendered
 * layout must restyle the content instead of nesting a second layout. The
 * outer layout chrome and old signature are dropped; user-edited greeting
 * and closing blocks are carried over.
 */
function unwrapRenderedTemplate(nodes) {
  let current = nodes;
  let greeting = null;
  let closing = null;
  for (let depth = 0; depth < 8; depth += 1) {
    const body = findBlock(current, "body");
    if (!body) break;
    const greetingBlock = findBlock(current, "greeting");
    const closingBlock = findBlock(current, "closing");
    if (!greeting && greetingBlock && hasVisibleText(greetingBlock.childNodes)) greeting = greetingBlock.childNodes;
    if (!closing && closingBlock && hasVisibleText(closingBlock.childNodes)) closing = closingBlock.childNodes;
    current = body.childNodes || [];
  }
  return { nodes: current, greeting, closing };
}

const GREETING_PATTERN = /^(?:(?:尊敬的|亲爱的|各位|诸位)[^，,。！？!?\n]{0,20}|(?:大家|各位|领导|老师|您|你)好|(?:[^，,。！？!?\s\n]{1,12})(?:同事|同仁|领导|老师|同志|(?<![汇合])总|经理|主任|行长|部长|处长|科长|们)|dear\s+[^,\n]{1,30}|hi(?:\s+[^,\n]{1,20})?|hello(?:\s+[^,\n]{1,20})?)\s*[,，:：!！]?$/iu;
const CLOSING_PATTERN = /(?:谢谢|感谢|多谢|此致|敬礼|顺颂|商祺|时祺|祝好|best regards|kind regards|regards|thanks|thank you|sincerely)[\s。.!！,，~～]*$|^(?:谢谢|感谢|此致|顺颂|顺祝|祝好)/iu;

function paragraphCandidates(nodes) {
  return (nodes || []).filter((node) => node.tagName || (node.nodeName === "#text" && (node.value || "").trim() !== ""));
}

function paragraphText(node) {
  if (!node?.tagName) return null;
  const tagName = String(node.tagName).toLowerCase();
  if (tagName !== "p" && !isLeafTextDiv(node)) return null;
  if (blockName(node)) return null;
  return nodeText(node).replace(/[\s\u00a0]+/g, " ").trim();
}

/** Moves a leading salutation and trailing sign-off from the body into the layout blocks. */
function extractGreetingAndClosing(nodes, { greeting, closing }) {
  let remaining = nodes;
  let foundGreeting = greeting;
  let foundClosing = closing;
  if (!foundGreeting) {
    const candidates = paragraphCandidates(remaining);
    const [first] = candidates;
    const text = candidates.length > 1 ? paragraphText(first) : null;
    if (text && text.length <= 40 && GREETING_PATTERN.test(text)) {
      foundGreeting = first.childNodes;
      remaining = remaining.filter((node) => node !== first);
    }
  }
  if (!foundClosing) {
    const candidates = paragraphCandidates(remaining);
    const last = candidates.at(-1);
    const text = candidates.length > 1 ? paragraphText(last) : null;
    if (text && text.length <= 60 && CLOSING_PATTERN.test(text)) {
      foundClosing = last.childNodes;
      remaining = remaining.filter((node) => node !== last);
    }
  }
  return { nodes: remaining, greeting: foundGreeting, closing: foundClosing };
}

function injectLayout(layout, bodyHtml, signatureHtml, tokens, overrides = {}) {
  const fragment = parseFragment(layout);
  let greetingNode = null;
  let closingNode = null;
  let bodyNode = null;
  let bodyCount = 0;
  let signatureNode = null;
  let signatureNodeParent = null;
  let signatureSlot = null;

  function visit(nodes, parent = null) {
    for (const node of nodes || []) {
      if (!node.tagName) continue;
      const bodyMarker = (node.attrs || []).find((attribute) => (
        attribute.name === "data-mail-block" && attribute.value === "body"
      ));
      if (bodyMarker) {
        bodyCount += 1;
        bodyNode = node;
      }
      if (!greetingNode && blockName(node) === "greeting") greetingNode = node;
      if (!closingNode && blockName(node) === "closing") closingNode = node;
      const signatureMarker = (node.attrs || []).find((attribute) => (
        attribute.name === "data-mail-block" && attribute.value === "signature"
      ));
      if (signatureMarker) {
        signatureNode = node;
        signatureNodeParent = parent;
      }
      if ((node.attrs || []).some((attribute) => attribute.name === "data-mail-signature-slot")) {
        signatureSlot = { node, parent };
      }
      visit(node.childNodes, node);
    }
  }

  visit(fragment.childNodes);
  if (bodyCount !== 1 || !bodyNode) {
    throw renderError("EMAIL_TEMPLATE_RENDER_LAYOUT_INVALID", "template must contain exactly one body block");
  }
  bodyNode.childNodes = parseFragment(bodyHtml).childNodes;
  if (overrides.greetingHtml && greetingNode) greetingNode.childNodes = parseFragment(overrides.greetingHtml).childNodes;
  if (overrides.closingHtml && closingNode) closingNode.childNodes = parseFragment(overrides.closingHtml).childNodes;

  const signature = signatureHtml.trim();
  if (!signature) {
    const removable = signatureSlot?.node || signatureNode;
    const parent = signatureSlot?.parent || signatureNodeParent;
    if (removable && parent) {
      parent.childNodes = (parent.childNodes || []).filter((node) => node !== removable);
    }
    if (overrides.clearSignature) {
      fragment.childNodes.push(parseFragment('<div data-mail-block="signature"></div>').childNodes[0]);
    }
    return serialize(fragment).trim();
  }

  const signatureFragment = parseFragment(signature);
  if (!overrides.installedSignature) decorateSignatureNodes(signatureFragment.childNodes, tokens);
  if (signatureNode) {
    signatureNode.childNodes = signatureFragment.childNodes;
  } else {
    const wrapper = parseFragment(
      `<div data-mail-block="signature" style="margin:24px 0 0;padding:16px 0 0;border-top:1px solid ${tokens.border};color:${tokens.muted};font-family:${tokens.fontFamily};font-size:13px;line-height:1.65;"></div>`,
    ).childNodes[0];
    wrapper.childNodes = signatureFragment.childNodes;
    fragment.childNodes.push(wrapper);
  }
  if (signatureSlot?.node) {
    signatureSlot.node.attrs = (signatureSlot.node.attrs || [])
      .filter((attribute) => attribute.name !== "data-mail-signature-slot");
  }
  return serialize(fragment).trim();
}

function parseBaseFontPx(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.min(24, Math.max(12, Math.round(value)));
  if (typeof value === "string") {
    const match = /^(\d+(?:\.\d+)?)\s*px$/i.exec(value.trim());
    if (match) return Math.min(24, Math.max(12, Math.round(Number(match[1]))));
  }
  return 15;
}

function themeTokens(style) {
  const accent = style.accentColor || "#003584";
  const fontSize = typeof style.fontSize === "number" ? `${style.fontSize}px` : (style.fontSize || "15px");
  const baseFontPx = parseBaseFontPx(style.fontSize);

  return {
    color: style.color || "#172B4D",
    accent,
    secondary: style.secondaryColor || accent,
    soft: style.softColor || "#F3F6FB",
    border: style.borderColor || "#E2E8F0",
    rowBorder: style.borderColor ? "#E6EEF7" : "#E5E7EB",
    zebraBg: style.softColor ? "#F8FBFE" : "#F9FAFB",
    muted: style.mutedColor || "#6B7280",
    danger: style.dangerColor || "#C00000",
    codeBackground: style.codeBackgroundColor || "#F8FAFC",
    fontFamily: style.fontFamily,
    fontSize,
    h1Size: `${baseFontPx + 7}px`,
    h2Size: `${baseFontPx + 2}px`,
    h3Size: `${baseFontPx + 1}px`,
    h4Size: `${baseFontPx}px`,
    tableFontSize: `${Math.max(13, baseFontPx - 1)}px`,
    codeFontSize: `${Math.max(12, baseFontPx - 2)}px`,
    smallFontSize: `${Math.max(12, baseFontPx - 2)}px`,
    lineHeight: style.lineHeight || 1.75,
    sectionStyle: style.sectionStyle || "rule",
    tableStyle: style.tableStyle || "bordered",
  };
}

export function detectEmailSourceFormat(filename) {
  if (typeof filename !== "string") return null;
  return FORMAT_EXTENSIONS.get(extname(filename).toLowerCase()) || null;
}

export function renderEmailTemplate({ profile, source, format = "markdown" } = {}) {
  if (!profile || typeof profile !== "object") {
    throw renderError("EMAIL_TEMPLATE_RENDER_PROFILE_INVALID", "template profile is required");
  }
  if (!SOURCE_FORMATS.has(format)) {
    throw renderError("EMAIL_TEMPLATE_RENDER_FORMAT_INVALID", "source format must be markdown, text, or html");
  }
  if (typeof source !== "string" || source.trim() === "") {
    throw renderError("EMAIL_TEMPLATE_RENDER_SOURCE_REQUIRED", "source content is required");
  }
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    throw renderError("EMAIL_TEMPLATE_RENDER_SOURCE_TOO_LARGE", "source content exceeds the size limit");
  }

  const profileValidation = validateEmailTemplate(profile);
  if (!profileValidation.valid) {
    throw renderError("EMAIL_TEMPLATE_RENDER_PROFILE_INVALID", "template profile is invalid");
  }

  const contentHtml = sanitizeHumanComposeHtml(sourceToHtml(source, format));
  if (!contentHtml) {
    throw renderError("EMAIL_TEMPLATE_RENDER_SOURCE_REQUIRED", "source content is required");
  }

  const tokens = themeTokens(profile.style);
  const contentFragment = parseFragment(contentHtml);
  const unwrapped = unwrapRenderedTemplate(contentFragment.childNodes);
  const signatureSource = profile.provenance?.["signature.html"];
  const installedSignature = signatureSource === "install";
  const signature = installedSignature ? normalizeInstalledSignatureHtml(profile.signature) : profile.signature;
  const clearSignature = !signature.trim() && Boolean(signatureSource);
  let contentNodes = unwrapped.nodes;
  if (signature.trim() || clearSignature) contentNodes = removeBlocks(contentNodes, "signature");
  contentNodes = trimEmptyEdgeBlocks(contentNodes);
  const blocks = extractGreetingAndClosing(contentNodes, unwrapped);
  contentFragment.childNodes = trimEmptyEdgeBlocks(blocks.nodes);
  if (!hasVisibleText(contentFragment.childNodes)) {
    throw renderError("EMAIL_TEMPLATE_RENDER_SOURCE_REQUIRED", "source content is required");
  }
  decorateNodes(contentFragment.childNodes, tokens, { isRoot: true });
  const inlineHtml = (nodes) => {
    if (!nodes) return "";
    const holder = parseFragment("");
    holder.childNodes = nodes;
    decorateNodes(holder.childNodes, tokens);
    return serialize(holder).trim();
  };
  const html = injectLayout(profile.layout, serialize(contentFragment).trim(), signature, tokens, {
    greetingHtml: inlineHtml(blocks.greeting),
    closingHtml: inlineHtml(blocks.closing),
    clearSignature,
    installedSignature,
  });
  const validation = validateEmailDraft(profile, { html, mode: "direct" });
  if (!validation.valid) {
    const codes = [...new Set(validation.errors.map((entry) => entry.code))].join(", ");
    throw renderError(
      "EMAIL_TEMPLATE_RENDER_LAYOUT_INVALID",
      `rendered email failed template validation${codes ? ` (${codes})` : ""}`,
    );
  }

  return {
    html,
    format,
    validation,
    capabilities: {
      dynamic_html: false,
      interactive_controls: false,
      clickable_links: true,
      reason: "Zy-Mail sanitizes compose HTML and sends a standard static HTML part; scripts, forms, and embedded controls are not supported.",
    },
  };
}
