const BLOCKED_TAGS = [
  "base",
  "embed",
  "form",
  "iframe",
  "link",
  "meta",
  "object",
  "script",
  "style",
  "svg",
  "template",
];

const URL_ATTRIBUTES = new Set(["action", "formaction", "href", "poster", "src", "xlink:href", "background", "cite", "data"]);

export const RESPONSIVE_EMAIL_IMAGE_CSS = `
img {
  display: block;
  width: auto !important;
  height: auto !important;
  max-width: 100% !important;
  max-height: 80vh;
  object-fit: contain;
  margin: 12px 0 !important;
  border-radius: 6px;
}
`;

export const EMAIL_SIGNATURE_SPACING_CSS = `
div[data-mail-block="signature"]:not([style]):not(:empty) { margin-top: 24px; }
`;

function isSafeUrl(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return !normalized.startsWith("javascript:")
    && !normalized.startsWith("vbscript:")
    && !normalized.startsWith("data:")
    && !normalized.startsWith("file:");
}

function isSafeAnchorUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return false;
  // Links may leave the iframe, but protocol-relative URLs are normalized to
  // an explicit HTTP(S) URL before they are kept.
  return /^(?:https?:|\/|#|mailto:|tel:)/i.test(trimmed) && !trimmed.startsWith("//");
}

function isSafePassiveUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return false;

  // Passive resources must stay inside the current WebUI origin. Relative
  // paths are the preferred form and cover the local API endpoints used by
  // the message viewer.
  if (/^(?:\/|\.\.?\/|#)/.test(trimmed) && !trimmed.startsWith("//")) return true;
  if (!/^https?:/i.test(trimmed) || typeof window === "undefined") return false;

  try {
    return new URL(trimmed, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

export type SanitizeEmailHtmlOptions = {
  isSpam?: boolean;
};

export type EmailPreviewSrcDocOptions = {
  disableLinks?: boolean;
  theme?: "light" | "dark";
};

export { isSpamEmail } from "./types";

/** Sanitize untrusted email HTML before placing it in the WebUI iframe. */
export function sanitizeEmailHtml(html: string, options?: SanitizeEmailHtmlOptions): string {
  if (!html || typeof DOMParser === "undefined") return "";

  const isSpam = options?.isSpam === true;
  const document = new DOMParser().parseFromString(html, "text/html");
  for (const selector of BLOCKED_TAGS) {
    document.querySelectorAll(selector).forEach((element) => element.remove());
  }

  // Coremail XT5 stores inserted images as `_src` placeholders and rewrites
  // stored outbound links from `href` to `_href`; promote them so standard
  // sanitization and security checks below apply consistently.
  document.querySelectorAll("img").forEach((element) => {
    if (!element.getAttribute("src") && element.getAttribute("_src")) {
      element.setAttribute("src", element.getAttribute("_src") || "");
    }
  });
  document.querySelectorAll("a").forEach((element) => {
    if (!element.getAttribute("href") && element.getAttribute("_href")) {
      element.setAttribute("href", element.getAttribute("_href") || "");
    }
    element.removeAttribute("_href");
  });

  document.querySelectorAll("img[src]").forEach((element) => {
    const source = element.getAttribute("src") || "";
    const normalized = source.trim().toLowerCase();
    if (normalized.startsWith("http:") || normalized.startsWith("https:") || normalized.startsWith("//")) {
      element.setAttribute("data-blocked-src", source);
      element.setAttribute("data-external-image-blocked", "true");
      element.removeAttribute("src");
    }
  });

  document.querySelectorAll("*").forEach((element) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || name === "srcdoc" || name === "srcset") {
        element.removeAttribute(attribute.name);
      } else if (URL_ATTRIBUTES.has(name)) {
        const tagName = element.tagName.toLowerCase();
        const safe = tagName === "a" && name === "href"
          ? isSafeAnchorUrl(attribute.value)
          : isSafePassiveUrl(attribute.value);
        if (!safe) element.removeAttribute(attribute.name);
      } else if (name === "style") {
        // CSS escapes can hide url()/expression() from a simple replacement;
        // discard the whole declaration whenever a loader/import marker or
        // a backslash is present. Plain formatting-only inline styles remain.
        if (/\\|@import|url\s*\(|expression\s*\(|image-set\s*\(|https?:|\/\//i.test(attribute.value)) {
          element.removeAttribute(attribute.name);
        }
      }
    }
  });

  if (isSpam) {
    document.querySelectorAll("a").forEach((element) => {
      const href = element.getAttribute("href");
      if (href) {
        element.setAttribute("data-disabled-link", href);
        element.removeAttribute("href");
      }
      element.setAttribute("tabindex", "-1");
      element.setAttribute("role", "link");
      element.setAttribute("aria-disabled", "true");
      element.setAttribute("title", "垃圾邮件已禁用正文链接");
    });
    document.querySelectorAll("button, input, select, textarea").forEach((element) => {
      element.setAttribute("disabled", "true");
      element.setAttribute("tabindex", "-1");
    });
  }

  // Trim trailing Coremail/editor spacer nodes (`<br><br>&nbsp;`) at body end.
  const isTrailingSpacer = (node: ChildNode): boolean => {
    if (node.nodeType === 3) {
      return (node.textContent || "").replace(/[\s\u00a0\u200b\ufeff]/g, "") === "";
    }
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") return true;
    if (tag === "p" || tag === "div") {
      if (el.hasAttribute("data-mail-block") || el.querySelector("img, table, hr, blockquote, pre")) return false;
      return (el.textContent || "").replace(/[\s\u00a0\u200b\ufeff]/g, "") === "";
    }
    return false;
  };
  while (document.body.lastChild && isTrailingSpacer(document.body.lastChild)) {
    document.body.lastChild.remove();
  }

  return document.body.innerHTML;
}

const PREVIEW_IFRAME_CSS = `
html, body {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  max-width: 100%;
  overflow-x: auto;
}
body {
  padding: 22px 28px;
  background: #ffffff;
  color: #172B4D;
  font-family: 'Microsoft YaHei', 'PingFang SC', 'Hiragino Sans GB', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 15px;
  line-height: 1.75;
  word-break: break-word;
  overflow-wrap: break-word;
}
body > :first-child { margin-top: 0; }
body > :last-child { margin-bottom: 0; }
a { color: #195E99; text-decoration: underline; }
a[aria-disabled="true"] { cursor: default; }
img { display: block; max-width: 100%; height: auto; }
table[role="presentation"] { display: table; border-collapse: collapse; border: 0; margin: 0; }
table[role="presentation"] > thead > tr > th,
table[role="presentation"] > tbody > tr > th,
table[role="presentation"] > tfoot > tr > th,
table[role="presentation"] > tr > th,
table[role="presentation"] > thead > tr > td,
table[role="presentation"] > tbody > tr > td,
table[role="presentation"] > tfoot > tr > td,
table[role="presentation"] > tr > td {
  border: 0;
  padding: 0;
}
table:not([role="presentation"]) {
  display: table;
  max-width: 100%;
  border-collapse: collapse;
}
${EMAIL_SIGNATURE_SPACING_CSS}
[data-mail-block="signature"] table,
[data-mail-block="signature"] td,
[data-mail-block="signature"] th {
  border: 0;
}
`;

/** Wrap sanitized email HTML in a realistic, white-paper preview document. */
export function buildEmailPreviewSrcDoc(html: string, options?: EmailPreviewSrcDocOptions): string {
  const safeHtml = sanitizeEmailHtml(html);
  if (!safeHtml.trim()) return "";

  let bodyHtml = safeHtml;
  if (options?.disableLinks && typeof DOMParser !== "undefined") {
    const parsed = new DOMParser().parseFromString(safeHtml, "text/html");
    parsed.querySelectorAll("a").forEach((link) => {
      link.removeAttribute("href");
      link.removeAttribute("target");
      link.setAttribute("tabindex", "-1");
      link.setAttribute("aria-disabled", "true");
    });
    parsed.querySelectorAll("button, input, select, textarea").forEach((control) => {
      control.setAttribute("disabled", "true");
      control.setAttribute("tabindex", "-1");
    });
    bodyHtml = parsed.body.innerHTML;
  }

  const darkOverrideCss = options?.theme === "dark"
    ? "\nhtml { color-scheme: dark; }\nbody { background: #1e1e22; color: #f5f5f7; }\na { color: #6ca6ff; }\nblockquote { border-left-color: #6ca6ff; color: #c7cbd1; }\n"
    : "";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${PREVIEW_IFRAME_CSS}${darkOverrideCss}</style></head><body>${bodyHtml}</body></html>`;
}
