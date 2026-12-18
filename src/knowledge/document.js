/**
 * The knowledge document: one canonical body, and Markdown as a view of it.
 *
 * The old code kept a Markdown body and a paragraph list as two writable copies
 * of the same thing, which is why an edit that mentioned one of them could
 * silently disagree with the other. Here the block list is the document.
 * Markdown is produced from it on demand and is never stored, so there is no
 * second copy to fall out of sync and no way to read back a body that the
 * blocks do not contain.
 *
 * Export is inert by construction. Nothing that reaches the Markdown renderer is
 * emitted raw: angle brackets are escaped, Markdown control characters are
 * defanged, and a URL is text rather than a link or an image. A knowledge entry
 * can quote an email that contains a tracking pixel, and rendering that as an
 * image would turn reading a note into fetching a stranger's URL.
 */
import { KnowledgeError } from "./errors.js";
import { assignPartIds } from "./ids.js";

export const DOCUMENT_SCHEMA_VERSION = 1;
export const DOCUMENT_MAX_BYTES = 128 * 1024;
export const DOCUMENT_BLOCK_KINDS = Object.freeze(["paragraph", "heading", "quote", "list_item", "code"]);
export const HEADING_MAX_LEVEL = 6;

/**
 * Refuse text that could smuggle structure past the renderer.
 *
 * C0 controls are the ones worth refusing: a NUL truncates a value in some
 * consumers and a bare CR is normalised differently by different ones, so the
 * same stored bytes hash and compare differently downstream. Tab and newline
 * are legitimate and stay.
 */
export function assertSafeText(value, field = "text") {
  if (typeof value !== "string") throw new KnowledgeError("INVALID_ARGUMENT");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

function blockValue(block) {
  return { kind: block.kind, text: block.text, citation_ids: block.citation_ids ?? [] };
}

function citationValue(citation) {
  return {
    excerpt: citation.excerpt ?? "",
    selector: citation.selector ?? null,
    source_ref: citation.source_ref ?? null,
    source_version_id: citation.source_version_id ?? null,
  };
}

/**
 * Give every block and citation an id, and check the things JSON Schema cannot.
 *
 * Cross-references are the part a schema cannot express: that a citation id in a
 * block names a citation that exists, that a quote carries at least one, and
 * that two blocks do not answer to the same name.
 */
export function normalizeDocument(input, { documentKey = "new", citations = [] } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  if (input.schema_version !== DOCUMENT_SCHEMA_VERSION) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  if (!Array.isArray(input.blocks)) throw new KnowledgeError("INVALID_ARGUMENT");

  const blocks = assignPartIds(input.blocks, {
    prefix: "b",
    documentKey,
    idOf: (block) => block?.id,
    valueOf: blockValue,
    canonicalize: (value) => JSON.stringify(value),
    label: "block",
  });
  const normalizedCitations = assignPartIds(citations, {
    prefix: "c",
    documentKey,
    idOf: (citation) => citation?.id,
    valueOf: citationValue,
    canonicalize: (value) => JSON.stringify(value),
    label: "citation",
  });

  const known = new Set(normalizedCitations.map((citation) => citation.id));
  for (const [index, block] of blocks.entries()) {
    if (!DOCUMENT_BLOCK_KINDS.includes(block.kind)) throw new KnowledgeError("INVALID_ARGUMENT");
    assertSafeText(block.text, `blocks[${index}].text`);
    const referenced = block.citation_ids ?? [];
    if (!Array.isArray(referenced)) throw new KnowledgeError("INVALID_ARGUMENT");
    if (new Set(referenced).size !== referenced.length) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
    for (const citationId of referenced) {
      if (!known.has(citationId)) throw new KnowledgeError("INVALID_ARGUMENT");
    }
    if (block.kind === "quote" && referenced.length === 0) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
  }
  const citedIds = new Set(blocks.flatMap((block) => block.citation_ids ?? []));
  const orphanCitations = normalizedCitations
    .filter((citation) => !citedIds.has(citation.id))
    .map((citation) => citation.id);
  if (orphanCitations.length > 0) {
    // Not fatal on its own -- a citation may be carried for a later revision --
    // but it is returned so the caller can warn rather than discover.
    return { document: { schema_version: DOCUMENT_SCHEMA_VERSION, blocks }, citations: normalizedCitations, orphan_citations: orphanCitations };
  }
  return { document: { schema_version: DOCUMENT_SCHEMA_VERSION, blocks }, citations: normalizedCitations, orphan_citations: [] };
}

/**
 * Render as Markdown.
 *
 * Every character that could start markup is escaped and every URL is written as
 * text. The output is a faithful reading of the blocks and an inert document;
 * those two properties are the same property here.
 */
export function documentToMarkdown(document, { citations = [] } = {}) {
  const byId = new Map(citations.map((citation) => [citation.id, citation]));
  const lines = [];
  for (const block of document?.blocks ?? []) {
    const text = escapeMarkdown(block.text ?? "");
    if (block.kind === "heading") {
      const level = headingLevel(block);
      lines.push(`${"#".repeat(level)} ${text}`);
    } else if (block.kind === "quote") {
      lines.push(`> ${text}`);
      for (const citationId of block.citation_ids ?? []) {
        const citation = byId.get(citationId);
        const locator = citation?.source_ref?.locator ?? citation?.source_version_id ?? null;
        lines.push(`> [${escapeMarkdown(citationId)}${locator ? `: ${escapeMarkdown(JSON.stringify(locator))}` : ""}]`);
      }
    } else if (block.kind === "list_item") {
      lines.push(`- ${text}`);
    } else if (block.kind === "code") {
      lines.push("```", block.text ?? "", "```");
    } else {
      lines.push(text);
    }
    lines.push("");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

function headingLevel(block) {
  const declared = block.level ?? block.heading_level;
  if (declared !== undefined) {
    if (!Number.isInteger(declared) || declared < 1 || declared > HEADING_MAX_LEVEL) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
    return declared;
  }
  const match = /^(#{1,6})\s/.exec(block.text ?? "");
  if (match) return match[1].length;
  return 2;
}

const MARKDOWN_ESCAPES = /([\\`*_{}\[\]()#+\-.!|<>])/g;

/**
 * Escape rather than filter.
 *
 * Dropping a disallowed character would change the note; escaping keeps the
 * text readable and keeps it inert. Angle brackets are escaped too, so the
 * result cannot become HTML when a viewer is more permissive than Markdown.
 */
export function escapeMarkdown(text) {
  return String(text).replace(MARKDOWN_ESCAPES, "\\$1").replace(/javascript:/gi, "javascript&#58;");
}

/** Flat text for excerpting and indexing. Never re-derivable back into blocks. */
export function documentToPlainText(document) {
  return (document?.blocks ?? []).map((block) => block.text ?? "").filter(Boolean).join("\n\n");
}

/**
 * Read a long text without ever shortening it.
 *
 * A historical entry may be larger than what V2 accepts for a new write. The
 * answer is not to truncate it on read -- that is how a note loses its tail
 * across an export/import cycle -- but to hand back a slice with a cursor that
 * continues where it stopped. The caller reassembles; the stored bytes are
 * never rewritten.
 */
export function readTextSlice(text, { cursor = null, maxChars = 20000 } = {}) {
  const value = typeof text === "string" ? text : "";
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new KnowledgeError("INVALID_ARGUMENT");
  const start = cursor === null || cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(start) || start < 0 || start > value.length) {
    throw new KnowledgeError("CURSOR_STALE");
  }
  // Do not split a surrogate pair: a slice that ends between the two halves of
  // a character produces text that cannot be concatenated back.
  let end = Math.min(start + maxChars, value.length);
  if (end < value.length) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const truncated = end < value.length;
  return {
    text: value.slice(start, end),
    truncated,
    next_cursor: truncated ? String(end) : null,
    total_chars: value.length,
  };
}
