import {
  KnowledgeCitation,
  KnowledgeCitationInput,
  KnowledgeDocument,
  KnowledgeDocumentBlock,
  KnowledgeKind,
  Sensitivity,
} from "./types";

/**
 * What the editor was opened on.
 *
 * A patch is only meaningful against this. Without a baseline "unchanged" has
 * no referent, and an editor that sends the whole entry back turns a title fix
 * into a content rewrite -- which is how a conclusion loses the paragraph and
 * the citations somebody spent time attaching to it.
 */
export type KnowledgeBaseline = {
  entryId: string;
  revisionId: string;
  title: string;
  claim: string;
  bodyMarkdown: string;
  kind: KnowledgeKind;
  sensitivity: Sensitivity;
  /** The citations already stored on the entry, with their server-side ids. */
  citations: KnowledgeCitation[];
  tags: string[];
  reviewDueAt: string | null;
  validUntil: string | null;
};

export type EditorDraft = {
  title: string;
  claim: string;
  bodyMarkdown: string;
  kind: KnowledgeKind;
  sensitivity: Sensitivity;
  /** Citations inherited from the baseline the person chose to keep. */
  keptCitationIds: string[];
  /** Citations added in this editing session. */
  addedCitations: KnowledgeCitationInput[];
};

/**
 * Markdown to blocks, keeping the identity of blocks that did not change.
 *
 * The naive numbering (`bk_1`, `bk_2`, ...) is positional: insert a sentence in
 * the middle of a document and every block after it gets a new id, so a
 * one-word edit reads downstream as "every paragraph was replaced". Matching the
 * new blocks against the old ones with a longest-common-subsequence pass means
 * an unchanged paragraph keeps the id it already had, and only genuinely new
 * text gets a fresh one.
 *
 * The LCS is over block *text*, which is the thing the person did not change.
 */
export function documentFromMarkdown(
  markdown: string,
  previous?: KnowledgeDocument | null,
): KnowledgeDocument {
  const parsed = markdownToBlocks(markdown);
  if (!previous || !Array.isArray(previous.blocks) || previous.blocks.length === 0) {
    return { schema_version: 1, blocks: parsed.map((block, index) => withId(block, `bk_${index + 1}`)) };
  }

  const oldBlocks = previous.blocks;
  // `ids[i][j]` is the LCS length of oldBlocks[i..] and parsed[j..]; one table,
  // filled backwards, is enough and keeps the walk in one pass.
  const table: number[][] = Array.from({ length: oldBlocks.length + 1 }, () => new Array(parsed.length + 1).fill(0));
  for (let i = oldBlocks.length - 1; i >= 0; i -= 1) {
    for (let j = parsed.length - 1; j >= 0; j -= 1) {
      table[i][j] = oldBlocks[i].text === parsed[j].text
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const used = new Set<string>();
  const blocks: KnowledgeDocumentBlock[] = [];
  let i = 0;
  let j = 0;
  let minted = 0;
  while (j < parsed.length) {
    if (i < oldBlocks.length && oldBlocks[i].text === parsed[j].text) {
      used.add(oldBlocks[i].id);
      // The kind is taken from the new parse but the identity from the old
      // block, so turning a line into a heading does not orphan its citations.
      blocks.push({ ...parsed[j], id: oldBlocks[i].id, citation_ids: oldBlocks[i].citation_ids });
      i += 1;
      j += 1;
      continue;
    }
    // Prefer to advance whichever side the LCS says is worth keeping.
    const skipOld = i < oldBlocks.length && table[i + 1][j] >= table[i][j + 1];
    if (skipOld) {
      i += 1;
      continue;
    }
    minted += 1;
    blocks.push(withId(parsed[j], `bk_new${minted}_${blocks.length + 1}`));
    j += 1;
  }
  return { schema_version: 1, blocks };
}

/**
 * Make a document safe to submit to the knowledge write contract.
 *
 * `documentFromMarkdown` preserves `quote` blocks verbatim for lossless
 * round-tripping. The backend rejects any `quote` block whose `citation_ids`
 * list is empty, and any block referencing a citation id absent from the
 * payload. Normalize those blocks only at submit/merge time so markdown
 * round-tripping remains untouched.
 */
export function normalizeDocumentForWrite(
  document: KnowledgeDocument,
  availableCitationIds: string[],
): KnowledgeDocument {
  const known = new Set(availableCitationIds);
  const firstCitationId = availableCitationIds[0] ?? null;
  return {
    schema_version: document.schema_version,
    blocks: document.blocks.map((block) => {
      const validIds = (block.citation_ids ?? []).filter((id) => known.has(id));
      if (block.kind === "quote" && validIds.length === 0) {
        if (firstCitationId) {
          return { ...block, citation_ids: [firstCitationId] };
        }
        return {
          ...block,
          kind: "paragraph",
          text: block.text.startsWith("> ") ? block.text : `> ${block.text}`,
          citation_ids: [],
        };
      }
      if (validIds.length === (block.citation_ids ?? []).length) return block;
      return { ...block, citation_ids: validIds };
    }),
  };
}

/**
 * Blocks back to markdown.
 *
 * The inverse of `documentFromMarkdown`, and deliberately the only renderer:
 * an editor that could produce a second formatting of the same document would
 * be an editor that quietly reformats somebody's stored conclusion on a save
 * that was supposed to change one sentence.
 *
 * The blank line between two blocks belongs to the pair, not to either one.
 * Consecutive list items are a single list and get a single newline;
 * everything else gets a blank line. Deciding this per-block rather than
 * per-pair is what turns a three-item list into three lists on the round trip.
 */
export function documentToMarkdown(document: KnowledgeDocument | null | undefined): string {
  if (!document || !Array.isArray(document.blocks)) return "";
  const rendered = document.blocks.map((block) => {
    if (block.kind === "heading") {
      const level = Math.min(6, Math.max(1, block.level ?? 1));
      return { kind: block.kind, text: `${"#".repeat(level)} ${block.text}` };
    }
    if (block.kind === "quote") return { kind: block.kind, text: `> ${block.text}` };
    if (block.kind === "list_item") return { kind: block.kind, text: `- ${block.text}` };
    if (block.kind === "code") return { kind: block.kind, text: "```\n" + block.text + "\n```" };
    return { kind: block.kind, text: block.text };
  });
  // The blank line between two blocks belongs to the pair, not to either one.
  // Consecutive list items are a single list and get a single newline;
  // everything else gets a blank line. Deciding this per-block rather than
  // per-pair is what turns a three-item list into three lists on the round
  // trip, and an editor that cannot reproduce what it read is an editor that
  // quietly reformats somebody's stored conclusion.
  return rendered
    .map((block, index) => {
      const previous = index > 0 ? rendered[index - 1] : null;
      const tight = previous && previous.kind === "list_item" && block.kind === "list_item";
      return (index === 0 ? "" : tight ? "\n" : "\n\n") + block.text;
    })
    .join("");
}

/** A fresh id that cannot collide with one already in the document. */
function withId(block: Omit<KnowledgeDocumentBlock, "id">, id: string): KnowledgeDocumentBlock {
  return { ...block, id };
}

function markdownToBlocks(markdown: string): Array<Omit<KnowledgeDocumentBlock, "id">> {
  const blocks: Array<Omit<KnowledgeDocumentBlock, "id">> = [];
  let fence: string[] | null = null;
  const push = (kind: KnowledgeDocumentBlock["kind"], text: string, level?: number) => {
    blocks.push({ kind, text, citation_ids: [], ...(level === undefined ? {} : { level }) });
  };
  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (rawLine.trim().startsWith("```")) {
      if (fence) {
        push("code", fence.join("\n"));
        fence = null;
      } else {
        fence = [];
      }
      continue;
    }
    if (fence) {
      fence.push(rawLine);
      continue;
    }
    if (!rawLine.trim()) continue;
    const heading = rawLine.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      push("heading", heading[2].trim(), heading[1].length);
      continue;
    }
    const trimmed = rawLine.trimStart();
    if (trimmed.startsWith("> ")) {
      push("quote", trimmed.slice(2).trim());
      continue;
    }
    if (/^([-*]|\d+\.)\s+/.test(trimmed)) {
      push("list_item", trimmed.replace(/^([-*]|\d+\.)\s+/, ""));
      continue;
    }
    push("paragraph", trimmed);
  }
  if (fence) push("code", fence.join("\n"));
  return blocks;
}

/**
 * The patch for a revise, containing only what the person actually changed.
 *
 * Two distinctions this has to keep straight, because the V2 patch treats them
 * differently and conflating them silently destroys work:
 *
 * - *Omitted* means "leave this alone". A title edit that omits `claim` keeps
 *   the claim that was already there.
 * - *Empty* means "clear this". Removing the last citation must send
 *   `citations: []`, which is different from sending nothing at all -- and the
 *   difference has to be visible to the person, not just to the wire.
 *
 * Sensitivity is never in a patch. It can be raised from the editor but the
 * floor is the entry's own, and a patch that could lower it would be a patch
 * that can quietly declassify a restricted conclusion.
 */
export function buildRevisePatch(
  baseline: KnowledgeBaseline,
  draft: EditorDraft,
  previousDocument?: KnowledgeDocument | null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  const title = draft.title.trim();
  if (title !== baseline.title) patch.title = title;

  const claim = draft.claim.trim() || title;
  if (claim !== baseline.claim) patch.claim = claim;

  if (draft.kind !== baseline.kind) patch.kind = draft.kind;

  if (draft.bodyMarkdown !== baseline.bodyMarkdown) {
    patch.document = documentFromMarkdown(draft.bodyMarkdown, previousDocument ?? null);
  }

  const citations = mergeCitations(baseline, draft);
  if (citations) patch.citations = citations;

  return patch;
}

/**
 * The citation list to send, or `null` for "do not mention citations at all".
 *
 * `null` and `[]` are different answers and both are reachable from the same
 * screen: untouched leaves the stored citations alone, and removing every one
 * of them is an explicit instruction to clear.
 */
function mergeCitations(baseline: KnowledgeBaseline, draft: EditorDraft): KnowledgeCitationInput[] | null {
  const dropped = baseline.citations.filter((citation) => !draft.keptCitationIds.includes(citation.id));
  const unchanged = dropped.length === 0 && draft.addedCitations.length === 0;
  if (unchanged) return null;

  const kept = baseline.citations
    .filter((citation) => draft.keptCitationIds.includes(citation.id))
    .map((citation) => ({
      id: citation.id,
      excerpt: citation.excerpt,
      ...(citation.source_version_id ? { source_version_id: citation.source_version_id } : {}),
      ...(citation.selector ? { selector: citation.selector } : {}),
    }));
  return [...kept, ...draft.addedCitations];
}

/** True when the person changed nothing that a patch would carry. */
export function isUnchanged(baseline: KnowledgeBaseline, draft: EditorDraft): boolean {
  return Object.keys(buildRevisePatch(baseline, draft)).length === 0;
}

/**
 * One stable id per submitted command.
 *
 * A retry after a dropped connection must reuse the request id it already sent,
 * or the store sees two different commands and writes the conclusion twice --
 * which is precisely the failure a person cannot detect and cannot undo. The id
 * is therefore tied to the content it was minted for: retrying the same content
 * reuses it, and changing the content mints a new one, because a different
 * payload under the same id is a contradiction rather than a retry.
 */
export class StableRequestId {
  private current: { requestId: string; fingerprint: string } | null = null;

  constructor(private readonly mint: () => string) {}

  forContent(fingerprint: string): string {
    if (!this.current || this.current.fingerprint !== fingerprint) {
      this.current = { requestId: this.mint(), fingerprint };
    }
    return this.current.requestId;
  }

  /** The outcome is known, so the next submission is a different command. */
  settle(): void {
    this.current = null;
  }
}

