import { execFileSync } from "node:child_process";

/**
 * Bounded, page-anchored PDF text.
 *
 * `pdftotext` separates pages with a form feed, which is the only page anchor
 * available without a second parser. Two properties matter to a caller that is
 * paying per token:
 *
 * - every page carries a `[pN]` label, so a caller can ask for a specific page
 *   instead of paging blindly through a byte offset into a 200-page report;
 * - the cut is announced. The previous implementation kept the first 200 lines
 *   and said nothing, which is worse than either reading or refusing: the
 *   caller cannot tell a complete document from its first three pages.
 */
export const PDF_TEXT_MAX_CHARS = 20_000;

function pageBlocks(rawText) {
  const pages = String(rawText ?? "").split("\f");
  // pdftotext terminates the stream with a form feed; the trailing fragment is
  // not a page. Drop it only when it carries no text.
  if (pages.length > 1 && pages.at(-1).trim() === "") pages.pop();
  // `position` lets the formatter count the pages it did not emit without
  // re-deriving indices from page numbers (which skip over empty pages).
  return pages.map((page, index) => ({ number: index + 1, position: index, text: page.trimEnd() }));
}

/**
 * Format raw `pdftotext` output into labelled, bounded text.
 *
 * Exported so the bounding rules can be tested without a real PDF or a local
 * `pdftotext` binary: the interesting behaviour is entirely string handling.
 */
export function formatPdfText(rawText, { maxChars = PDF_TEXT_MAX_CHARS } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new TypeError("maxChars must be a positive integer");
  const pages = pageBlocks(rawText);
  if (pages.length === 0 || pages.every((page) => page.text.trim() === "")) return "";

  const blocks = [];
  let used = 0;
  let lastKept = 0;

  for (const page of pages) {
    if (page.text.trim() === "") continue; // An empty page is not evidence; skip its label.
    const block = `[p${page.number}]\n${page.text}`;

    // A single page larger than the whole budget is cut inside the page rather
    // than dropped: the caller asked for text, not for a page inventory.
    if (blocks.length === 0 && Array.from(block).length > maxChars) {
      const suffix = "\n…[truncated]";
      // A budget too small to hold a page label returns the marker alone: a cut
      // label ("[p" ) reads like corruption, and exceeding the budget would break
      // the one promise this function makes.
      if (maxChars <= Array.from(suffix).length) return "…".slice(0, maxChars);
      const room = maxChars - Array.from(suffix).length;
      return `${Array.from(block).slice(0, room).join("")}${suffix}`;
    }

    const cost = Array.from(block).length + 1;
    if (used + cost > maxChars) {
      // Count what was actually emitted, not what the page numbers imply: empty
      // pages are skipped above, so arithmetic on page numbers under-reports the
      // omission and names pages the caller never received.
      const remaining = pages.slice(page.position).filter((rest) => rest.text.trim() !== "");
      return `${blocks.join("\n")}\n\n…[truncated: kept p1-p${lastKept} of ${pages.length}, `
        + `${remaining.length} page(s) omitted]`;
    }
    blocks.push(block);
    lastKept = page.number;
    used += cost;
  }

  return blocks.join("\n");
}

/** Format the full extracted stream for a resumable local read. */
export function formatPdfTextComplete(rawText) {
  const pages = pageBlocks(rawText);
  const blocks = [];
  const page_spans = [];
  let offset = 0;
  for (const page of pages) {
    if (page.text.trim() === "") continue;
    const block = `[p${page.number}]\n${page.text}`;
    if (blocks.length) offset += 1;
    const start = offset;
    for (const _character of block) offset += 1;
    page_spans.push({ page: page.number, start, end: offset });
    blocks.push(block);
  }
  return { text: blocks.join("\n"), pages_total: pages.length, page_spans, parse_complete: true };
}

export function parse(source, { fullText = false } = {}) {
  const fromBytes = Buffer.isBuffer(source);
  try {
    const text = execFileSync("pdftotext", ["-enc", "UTF-8", fromBytes ? "-" : source, "-"], {
      ...(fromBytes ? { input: source } : {}),
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
      // The default 1 MiB buffer turns a long report into a parse failure that
      // reads like "no text", which is the same silent-loss bug in another
      // form.
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!text.trim()) return { ...formatPdfTextComplete(text), reason: "ocr_required" };
    return fullText ? formatPdfTextComplete(text) : formatPdfText(text);
  } catch (error) {
    const reason = {
      ENOENT: "pdf_tool_missing",
      ETIMEDOUT: "parse_timeout",
      ENOBUFS: "parse_output_limit",
    }[error.code] ?? "pdf_parse_failed";
    throw Object.assign(new Error("PDF text extraction failed"), { reason });
  }
}
