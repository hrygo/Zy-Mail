import { parseFragment, serialize } from "parse5";
import { htmlToText } from "../constants.js";
import { WorkspaceError } from "../workspace/errors.js";
import { readSharedEmailSignature } from "./email-template-profile.js";
import { validateEmailSignature } from "./email-template-validation.js";
import { analyzeReferenceQuotes } from "./reference-quote.js";

const SIGNATURE_CONTAINERS = new Set(["div", "section", "footer", "td", "th"]);

function quoteStart(html) {
  return analyzeReferenceQuotes(html).blocks.find((block) => block.referenceAncestorDepth === 0)?.start ?? html.length;
}

function bodyEnd(html) {
  return /<\/body\s*>\s*(?:<\/html\s*>\s*)?$|<\/html\s*>\s*$/i.exec(html)?.index ?? html.length;
}

export function authoredMailHtml(html) {
  return html.slice(0, quoteStart(html));
}

// Signature blocks mark the sender's footer. Quoted signatures belong to
// other messages.
export function authoredSignatureBlocks(html) {
  if (typeof html !== "string" || !/data-mail-block/i.test(html)) return [];
  const body = authoredMailHtml(html);
  const fragment = parseFragment(body, { sourceCodeLocationInfo: true });
  const blocks = [];
  const pending = fragment.childNodes.slice().reverse();
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName === "blockquote") continue;
    if (node.sourceCodeLocation && node.attrs?.some(({ name, value }) => name === "data-mail-block" && value === "signature")) {
      const { startOffset, endOffset, startTag, endTag } = node.sourceCodeLocation;
      blocks.push({
        start: startOffset,
        end: endOffset,
        contentStart: SIGNATURE_CONTAINERS.has(node.tagName) ? startTag?.endOffset : undefined,
        contentEnd: endTag?.startOffset,
        isPlainRootDiv: node.tagName === "div" && node.parentNode === fragment && node.attrs.length === 1,
        html: body.slice(startOffset, endOffset),
      });
    }
    for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  return blocks;
}

/** Keep the formatting of validated HTML and reserve mail block markers for the outer layout. */
export function normalizeInstalledSignatureHtml(html) {
  const fragment = parseFragment(html);
  const pending = [fragment];
  while (pending.length) {
    const node = pending.pop();
    if (node.attrs) node.attrs = node.attrs.filter(({ name }) => name !== "data-mail-block");
    if (node.childNodes) {
      node.childNodes = node.childNodes.filter((child) => child.nodeName !== "#comment");
      pending.push(...node.childNodes);
    }
  }
  const signature = serialize(fragment).trim();
  return htmlToText(signature).trim() ? signature : "";
}

export function withInstalledMailSignature(html) {
  const blocks = authoredSignatureBlocks(html);
  if (blocks.length > 1) {
    throw new WorkspaceError("EMAIL_SIGNATURE_MULTIPLE", "正文只能包含一个邮件签名区块", { status: 400 });
  }
  const [current] = blocks;
  if (!current && !htmlToText(html).trim()) return html;

  let signature;
  try {
    signature = readSharedEmailSignature();
  } catch {
    // A broken optional template file leaves ordinary compose available.
    return html;
  }
  if (signature === null || !validateEmailSignature(signature).valid) return html;
  signature = normalizeInstalledSignatureHtml(signature);
  const block = signature
    ? `<div data-mail-block="signature" style="margin-top: 24px">${signature}</div>`
    : '<div data-mail-block="signature"></div>';
  if (current) {
    if (signature && !current.isPlainRootDiv && current.contentStart !== undefined && current.contentEnd !== undefined) {
      return html.slice(0, current.contentStart) + signature + html.slice(current.contentEnd);
    }
    return html.slice(0, current.start) + block + html.slice(current.end);
  }
  if (!signature) return html;

  const end = Math.min(quoteStart(html), bodyEnd(html));
  const body = html.slice(0, end).trimEnd();
  if (!htmlToText(body).trim()) return html;
  // Recognize a verbatim copy at the end of the new body without guessing at
  // names, phone numbers or sign-offs elsewhere in the authored text.
  const alreadyPresent = signature.startsWith("<") && body.endsWith(signature)
    && parseFragment(body, { sourceCodeLocationInfo: true }).childNodes.some((node) => (
      node.tagName && node.sourceCodeLocation?.startOffset === body.length - signature.length
    ));
  const prefix = alreadyPresent ? body.slice(0, -signature.length) : html.slice(0, end);
  return prefix + block + html.slice(end);
}
