const ENTITY_REPLACEMENTS = {
  "&nbsp;": " ",
  "&apos;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
};

const HTML_TAG_PATTERN = /<\/?(?:a|abbr|article|aside|b|blockquote|body|br|button|caption|code|col|colgroup|dd|details|div|dl|dt|em|figcaption|figure|footer|form|h[1-6]|header|hr|html|i|img|input|label|li|link|main|meta|nav|ol|option|p|pre|section|select|small|span|strong|sub|summary|sup|table|tbody|td|textarea|tfoot|th|thead|title|tr|u|ul)\b[^>]*>/gi;

/**
 * Normalize an untrusted plain-text preview without guessing whether braces
 * contain CSS. React escapes the returned text when rendering it.
 */
export function normalizePlainTextSnippet(text, limit = 160) {
  if (!text) return "";
  const maxLength = Number.isSafeInteger(limit) && limit > 0 ? limit : 160;
  return String(text)
    .replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(HTML_TAG_PATTERN, " ")
    .replace(/&(nbsp|apos|lt|gt|amp|quot);/gi, (entity) => ENTITY_REPLACEMENTS[entity.toLowerCase()] || " ")
    .replace(/&#(\d+);/g, (_, value) => String.fromCharCode(Number.parseInt(value, 10)))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}
