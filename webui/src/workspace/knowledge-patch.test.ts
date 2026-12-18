import { describe, expect, test } from "vitest";

import {
  EditorDraft,
  KnowledgeBaseline,
  StableRequestId,
  buildRevisePatch,
  documentFromMarkdown,
  isUnchanged,
} from "./knowledge-patch";
import { KnowledgeCitation, KnowledgeDocument } from "./types";

const citation = (id: string): KnowledgeCitation => ({
  id,
  excerpt: `摘录 ${id}`,
  source_version_id: `sv_${id}`,
});

function baselineOf(overrides: Partial<KnowledgeBaseline> = {}): KnowledgeBaseline {
  return {
    entryId: "ke_entry",
    revisionId: "kr_revision",
    title: "原标题",
    claim: "原结论",
    bodyMarkdown: "第一段\n\n第二段",
    kind: "fact",
    sensitivity: "normal",
    citations: [citation("ct_a")],
    tags: [],
    reviewDueAt: null,
    validUntil: null,
    ...overrides,
  };
}

function draftOf(baseline: KnowledgeBaseline, overrides: Partial<EditorDraft> = {}): EditorDraft {
  return {
    title: baseline.title,
    claim: baseline.claim,
    bodyMarkdown: baseline.bodyMarkdown,
    kind: baseline.kind,
    sensitivity: baseline.sensitivity,
    keptCitationIds: baseline.citations.map((item) => item.id),
    addedCitations: [],
    ...overrides,
  };
}

describe("a patch carries only what changed", () => {
  test("a title edit names the title and nothing else", () => {
    const baseline = baselineOf();
    const patch = buildRevisePatch(baseline, draftOf(baseline, { title: "改过的标题" }));

    expect(Object.keys(patch)).toEqual(["title"]);
    expect(patch).not.toHaveProperty("claim");
    expect(patch).not.toHaveProperty("document");
    expect(patch).not.toHaveProperty("citations");
  });

  test("an untouched form produces no patch at all", () => {
    const baseline = baselineOf();
    expect(isUnchanged(baseline, draftOf(baseline))).toBe(true);
    expect(buildRevisePatch(baseline, draftOf(baseline))).toEqual({});
  });

  test("sensitivity is never in a patch, because a patch could lower it", () => {
    const baseline = baselineOf({ sensitivity: "restricted" });
    const patch = buildRevisePatch(baseline, draftOf(baseline, { sensitivity: "normal", title: "改过" }));
    expect(patch).not.toHaveProperty("sensitivity");
  });

  test("a body edit carries the document and keeps the untouched ones alone", () => {
    const baseline = baselineOf();
    const patch = buildRevisePatch(baseline, draftOf(baseline, { bodyMarkdown: "第一段\n\n第二段改了\n\n第三段" }));
    expect(Object.keys(patch)).toEqual(["document"]);
    const document = patch.document as KnowledgeDocument;
    expect(document.blocks.map((block) => block.text)).toEqual(["第一段", "第二段改了", "第三段"]);
  });
});

describe("omitted and cleared are different instructions", () => {
  test("leaving citations alone omits them", () => {
    const baseline = baselineOf();
    const patch = buildRevisePatch(baseline, draftOf(baseline, { title: "改过" }));
    expect(patch).not.toHaveProperty("citations");
  });

  test("removing every citation sends an empty list, not nothing", () => {
    const baseline = baselineOf();
    const patch = buildRevisePatch(baseline, draftOf(baseline, { keptCitationIds: [], title: "改过" }));
    expect(patch.citations).toEqual([]);
  });

  test("a kept citation is re-sent by version, not re-resolved from the mailbox", () => {
    const baseline = baselineOf();
    const patch = buildRevisePatch(baseline, draftOf(baseline, { title: "改过" }));
    // Untouched, so omitted -- and that omission is what keeps the pinned
    // version from being resolved again against a message that may have changed.
    expect(patch).not.toHaveProperty("citations");

    const cleared = buildRevisePatch(baseline, draftOf(baseline, { keptCitationIds: [], addedCitations: [] }));
    expect(cleared.citations).toEqual([]);

    const readded = buildRevisePatch(baseline, draftOf(baseline, {
      keptCitationIds: [],
      addedCitations: [{
        id: "ct_new",
        excerpt: "新引用",
        source_ref: { source_kind: "email", locator: { api_mid: "mid-x" } },
      }],
    }));
    expect(readded.citations).toEqual([{
      id: "ct_new",
      excerpt: "新引用",
      source_ref: { source_kind: "email", locator: { api_mid: "mid-x" } },
    }]);
  });
});

describe("block identity survives an edit", () => {
  test("inserting a line does not renumber the blocks below it", () => {
    const before = documentFromMarkdown("第一段\n\n第二段\n\n第三段");
    // The previous document is what the ids are reconciled against; without
    // it there is nothing to keep, which is the create path.
    const after = documentFromMarkdown("第一段\n\n新增的一段\n\n第二段\n\n第三段", before);

    const beforeIds = Object.fromEntries(before.blocks.map((block) => [block.text, block.id]));
    for (const block of after.blocks) {
      if (block.text === "新增的一段") continue;
      expect(block.id, `block "${block.text}" kept its id`).toBe(beforeIds[block.text]);
    }
  });

  test("a replaced block gets a fresh id rather than inheriting the old one's", () => {
    const before = documentFromMarkdown("第一段\n\n第二段");
    const after = documentFromMarkdown("第一段\n\n第二段改了", before);
    expect(after.blocks[0].id).toBe(before.blocks[0].id);
    expect(after.blocks[1].id).not.toBe(before.blocks[1].id);
  });
});

describe("a request id is minted per content, not per press", () => {
  test("the same content gets the same id, so a retry is a retry", () => {
    let minted = 0;
    const ids = new StableRequestId(() => `req_generated${++minted}`);
    const first = ids.forContent("payload-a");
    expect(ids.forContent("payload-a")).toBe(first);
    expect(minted).toBe(1);
  });

  test("different content gets a different id", () => {
    let minted = 0;
    const ids = new StableRequestId(() => `req_generated${++minted}`);
    const first = ids.forContent("payload-a");
    const second = ids.forContent("payload-b");
    expect(second).not.toBe(first);
    expect(minted).toBe(2);
  });

  test("a settled outcome lets the next submission be a new command", () => {
    let minted = 0;
    const ids = new StableRequestId(() => `req_generated${++minted}`);
    const first = ids.forContent("payload-a");
    ids.settle();
    expect(ids.forContent("payload-a")).not.toBe(first);
  });
});
