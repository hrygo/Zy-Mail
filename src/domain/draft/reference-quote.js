/**
 * Structural helpers for Coremail's HTML ReferenceQuote blocks.
 *
 * A forwarded/replied message can legitimately contain a ReferenceQuote
 * inside another ReferenceQuote: the outer block belongs to the current
 * reply, while the inner block was already present in the message being
 * quoted. Counting class names alone therefore cannot detect duplication.
 *
 * This scanner only inspects blockquote tags. It never parses or executes
 * message HTML, which remains untrusted data throughout the mail pipeline.
 */

const BLOCKQUOTE_TAG_RE = /<\/?blockquote\b[^>]*>/gi;

function isReferenceQuoteTag(tag) {
  const classMatch = tag.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const classValue = classMatch?.[1] ?? classMatch?.[2] ?? classMatch?.[3] ?? "";
  return classValue.split(/\s+/).some((name) => name.toLowerCase() === "referencequote");
}

/**
 * Return the total and top-level ReferenceQuote structure in an HTML value.
 * `topLevel` counts only ReferenceQuote blocks without a ReferenceQuote
 * ancestor; nested historical quotes do not count as duplicates.
 */
export function analyzeReferenceQuotes(value) {
  const html = String(value || "");
  const stack = [];
  const blocks = [];
  let malformed = false;
  let match;

  while ((match = BLOCKQUOTE_TAG_RE.exec(html))) {
    const tag = match[0];
    if (/^<\//.test(tag)) {
      const block = stack.pop();
      if (!block) {
        malformed = true;
        continue;
      }
      block.end = match.index + tag.length;
      continue;
    }

    const block = {
      start: match.index,
      end: null,
      isReferenceQuote: isReferenceQuoteTag(tag),
      referenceAncestorDepth: stack.reduce(
        (count, item) => count + (item.isReferenceQuote ? 1 : 0),
        0,
      ),
      depth: stack.length + 1,
    };
    blocks.push(block);
    stack.push(block);
  }

  if (stack.length > 0) malformed = true;

  const referenceBlocks = blocks.filter((block) => block.isReferenceQuote);
  const completeReferenceBlocks = referenceBlocks.filter((block) => block.end !== null);
  const topLevelBlocks = completeReferenceBlocks.filter((block) => block.referenceAncestorDepth === 0);
  const maxDepth = completeReferenceBlocks.reduce((max, block) => {
    return Math.max(max, block.referenceAncestorDepth + 1);
  }, 0);

  return {
    total: referenceBlocks.length,
    topLevel: topLevelBlocks.length,
    maxDepth,
    balanced: !malformed,
    blocks: completeReferenceBlocks,
  };
}

/**
 * Extract the first complete top-level ReferenceQuote block without changing
 * its opaque markup. Returns null for missing or structurally incomplete HTML.
 */
export function firstReferenceQuoteMarkup(value) {
  const html = String(value || "");
  const analysis = analyzeReferenceQuotes(html);
  if (!analysis.balanced) return null;
  const block = analysis.blocks.find((item) => item.referenceAncestorDepth === 0);
  return block ? html.slice(block.start, block.end) : null;
}
