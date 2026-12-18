/**
 * T03 - one document, one serialization, one hash.
 *
 * Two defects are pinned here, both reproduced against the shipped code rather
 * than described in the abstract.
 *
 * R01: the idempotency hash was assembled by listing the fields that mattered
 * when it was written. `claim` was not on the list, so the same request id
 * carrying a different conclusion hashed identically and the second request was
 * answered with the first one's receipt. The regression asserts that a changed
 * claim now changes the hash -- and the structural assertion is that no field
 * list exists to fall behind.
 *
 * R02: an edit was applied as a full replacement, so a patch that mentioned one
 * title replaced the conclusion with it and dropped the paragraphs. A field the
 * patch does not mention must now come back unchanged.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import {
  applyPatch,
  assertReferencesResolve,
  canonicalCommand,
  contentHash,
  diffFields,
  requestHash,
  revisionHash,
  stateHash,
} from "../../src/knowledge/canonical.js";
import {
  DOCUMENT_MAX_BYTES,
  assertSafeText,
  documentToMarkdown,
  documentToPlainText,
  escapeMarkdown,
  normalizeDocument,
  readTextSlice,
} from "../../src/knowledge/document.js";
import { isKnowledgeId, newKnowledgeId, stablePartId } from "../../src/knowledge/ids.js";
import { KnowledgeError } from "../../src/knowledge/errors.js";

const CITATION = Object.freeze({
  source_version_id: "sv_fixture_001",
  excerpt: "这是合成测试知识，不是真实企业规则。",
});

function documentOf(blocks) {
  return { schema_version: 1, blocks };
}

function baseCommand(overrides = {}) {
  return {
    request_id: "req_demo_20261003_001",
    scope_id: "personal",
    action: "create",
    kind: "rule",
    sensitivity: "normal",
    title: "变更前确认审批范围",
    claim: "变更应先确认实际适用的审批范围。",
    document: documentOf([
      { id: "block_1", kind: "paragraph", text: "这是合成测试知识。", citation_ids: ["cite_1"] },
    ]),
    citations: [{ id: "cite_1", ...CITATION }],
    capture_context: { mode: "explicit_agent" },
    ...overrides,
  };
}

const CONTEXT = Object.freeze({ scopeId: "personal", principalId: "local" });

describe("T03 R01 the idempotency hash covers the whole request", () => {
  it("changes when the claim changes", () => {
    const before = requestHash(baseCommand(), CONTEXT);
    const after = requestHash(baseCommand({ claim: "完全不同的结论。" }), CONTEXT);
    assert.notEqual(before, after, "a changed claim must not replay the first receipt");
  });

  it("changes when any other semantic field changes", () => {
    const base = requestHash(baseCommand(), CONTEXT);
    for (const override of [
      { title: "另一个标题" },
      { kind: "decision" },
      { sensitivity: "restricted" },
      { capture_context: { mode: "daily" } },
      { citations: [{ id: "cite_1", ...CITATION, excerpt: "不同的摘录" }] },
      { document: documentOf([{ id: "block_1", kind: "paragraph", text: "改过的正文。", citation_ids: ["cite_1"] }]) },
    ]) {
      assert.notEqual(requestHash(baseCommand(override), CONTEXT), base, JSON.stringify(Object.keys(override)));
    }
  });

  it("changes when the acting principal or scope changes", () => {
    const base = requestHash(baseCommand(), CONTEXT);
    assert.notEqual(requestHash(baseCommand(), { ...CONTEXT, scopeId: "work" }), base);
    assert.notEqual(requestHash(baseCommand(), { ...CONTEXT, principalId: "someone-else" }), base);
  });

  it("replays an identical request", () => {
    assert.equal(requestHash(baseCommand(), CONTEXT), requestHash(baseCommand(), CONTEXT));
  });

  it("ignores the request id, which is the lookup key rather than the content", () => {
    assert.equal(
      requestHash(baseCommand({ request_id: "req_demo_20261003_002" }), CONTEXT),
      requestHash(baseCommand(), CONTEXT),
    );
  });

  it("takes the scope from the authorized context, not from the caller", () => {
    assert.equal(
      requestHash(baseCommand({ scope_id: "work" }), CONTEXT),
      requestHash(baseCommand(), CONTEXT),
      "a client cannot widen its own scope by naming one",
    );
  });

  it("has no field list that a new field could be left out of", () => {
    const parsed = JSON.parse(canonicalCommand(baseCommand(), CONTEXT));
    for (const key of Object.keys(baseCommand())) {
      if (key === "request_id") continue;
      assert.ok(key in parsed, `${key} is missing from the hashed command`);
    }
  });
});

describe("T03 hashing is stable and order-aware", () => {
  it("does not change when keys are reordered", () => {
    const reordered = Object.fromEntries(Object.entries(baseCommand()).reverse());
    assert.equal(requestHash(reordered, CONTEXT), requestHash(baseCommand(), CONTEXT));
  });

  it("does not change when a document's keys are reordered", () => {
    const a = contentHash({ title: "T", claim: "C", document: documentOf([{ id: "block_1", kind: "paragraph", text: "这是合成测试知识。", citation_ids: ["cite_1"] }]), citations: [{ id: "cite_1", ...CITATION }] });
    const b = contentHash({
      title: "T",
      claim: "C",
      document: documentOf([{ citation_ids: ["cite_1"], text: "这是合成测试知识。", kind: "paragraph", id: "block_1" }]),
      citations: [{ id: "cite_1", ...CITATION }],
    });
    assert.equal(a, b);
  });

  it("preserves array order, because block order is meaning", () => {
    const args = {
      title: "T",
      claim: "C",
      document: documentOf([
        { id: "bl_1", kind: "paragraph", text: "第一段。", citation_ids: [] },
        { id: "bl_2", kind: "paragraph", text: "第二段。", citation_ids: [] },
      ]),
    };
    const shuffled = { ...args, document: documentOf([...args.document.blocks].reverse()) };
    assert.notEqual(contentHash(args), contentHash(shuffled));
  });

  it("changes the content hash when the claim changes", () => {
    const args = { title: "T", document: documentOf([]) };
    assert.notEqual(contentHash({ ...args, claim: "结论甲" }), contentHash({ ...args, claim: "结论乙" }));
  });

  it("changes the content hash when a citation excerpt changes", () => {
    const args = { title: "T", claim: "C", document: documentOf([]) };
    assert.notEqual(
      contentHash({ ...args, citations: [{ id: "ci_1", ...CITATION, excerpt: "甲" }] }),
      contentHash({ ...args, citations: [{ id: "ci_1", ...CITATION, excerpt: "乙" }] }),
    );
  });

  it("separates the revision hash from the content hash", () => {
    const content = contentHash({ title: "T", claim: "C", document: documentOf([]) });
    assert.match(content, /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(
      revisionHash({ content_hash: content, state: { status: "archived" } }),
      revisionHash({ content_hash: content, state: { status: "active" } }),
    );
    assert.match(stateHash({ status: "active" }), /^sha256:[a-f0-9]{64}$/);
  });
});

describe("T03 R02 a patch preserves what it did not mention", () => {
  const stored = Object.freeze({
    title: "原标题",
    claim: "精心整理的结论。",
    kind: "rule",
    tags: ["审批", "合规"],
    valid_until: "2026-12-31T00:00:00.000Z",
    identity_key: "approval-scope",
    document: documentOf([
      { id: "block_1", kind: "paragraph", text: "第一段。", citation_ids: ["cite_1"] },
      { id: "block_2", kind: "paragraph", text: "第二段。", citation_ids: [] },
    ]),
    citations: [{ id: "cite_1", ...CITATION }],
  });

  it("keeps the claim and the paragraphs when only the title is edited", () => {
    const { value, change } = applyPatch(stored, { title: "新标题" });
    assert.equal(value.title, "新标题");
    assert.equal(value.claim, stored.claim);
    assert.equal(value.document.blocks.length, 2);
    assert.deepEqual(change.preserved, ["citations", "claim", "document", "identity_key", "kind", "tags", "valid_until"]);
  });

  it("clears nullable metadata on an explicit null", () => {
    const { value, change } = applyPatch(stored, { valid_until: null });
    assert.equal(value.valid_until, null);
    assert.deepEqual(change.cleared, ["valid_until"]);
  });

  it("refuses an explicit null on a field that is not nullable", () => {
    assert.throws(() => applyPatch(stored, { claim: null }), (error) => error.code === "INVALID_ARGUMENT");
  });

  it("empties a list on an explicit empty array", () => {
    const { value, change } = applyPatch(stored, { tags: [] });
    assert.deepEqual(value.tags, []);
    assert.deepEqual(change.emptied, ["tags"]);
  });

  it("refuses an empty patch rather than reporting a no-op write", () => {
    assert.throws(() => applyPatch(stored, {}), (error) => error.code === "INVALID_ARGUMENT");
  });

  it("refuses a patch that leaves a block citing a citation it removed", () => {
    assert.throws(() => applyPatch(stored, { citations: [] }), (error) => error.code === "INVALID_ARGUMENT");
  });

  it("reports a no-op edit as no changed fields", () => {
    assert.deepEqual(diffFields(stored, { ...stored }), []);
    assert.deepEqual(diffFields(stored, { ...stored, title: "新标题" }), ["title"]);
  });
});

describe("T03 documents validate and render inertly", () => {
  it("fills in stable block and citation ids", () => {
    const build = () => normalizeDocument(documentOf([{ kind: "paragraph", text: "无 id 的段落。", citation_ids: [] }]), {
      documentKey: "ke_alpha",
      citations: [{ ...CITATION }],
    });
    const first = build();
    const second = build();
    assert.ok(isKnowledgeId(first.document.blocks[0].id));
    assert.equal(first.document.blocks[0].id, second.document.blocks[0].id, "the same content must keep its id");
    assert.equal(first.citations[0].id, second.citations[0].id);
  });

  it("gives two identical paragraphs in one document different ids", () => {
    const result = normalizeDocument(documentOf([
      { kind: "paragraph", text: "重复。", citation_ids: [] },
      { kind: "paragraph", text: "重复。", citation_ids: [] },
    ]), { documentKey: "ke_alpha", citations: [] });
    assert.notEqual(result.document.blocks[0].id, result.document.blocks[1].id);
  });

  it("refuses two blocks sharing one id", () => {
    assert.throws(
      () => normalizeDocument(documentOf([
        { id: "same", kind: "paragraph", text: "甲。", citation_ids: [] },
        { id: "same", kind: "paragraph", text: "乙。", citation_ids: [] },
      ]), { documentKey: "ke_alpha", citations: [] }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
  });

  it("refuses a block citing an id that does not exist", () => {
    assert.throws(
      () => normalizeDocument(documentOf([
        { id: "bl_1", kind: "paragraph", text: "甲。", citation_ids: ["cite_missing"] },
      ]), { documentKey: "ke_alpha", citations: [{ id: "cite_1", ...CITATION }] }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
  });

  it("refuses a quote with no citation", () => {
    assert.throws(
      () => normalizeDocument(documentOf([
        { id: "bl_1", kind: "quote", text: "无出处的引述。", citation_ids: [] },
      ]), { documentKey: "ke_alpha", citations: [] }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
  });

  it("escapes markup so an exported note cannot execute or fetch anything", () => {
    const markdown = documentToMarkdown(documentOf([
      { id: "bl_1", kind: "paragraph", text: '<script src="http://evil.example/x.js"></script> ![](http://tracker.example/pixel.gif)', citation_ids: [] },
    ]), { citations: [] });
    assert.ok(!/(^|[^\\])<[a-z/]/i.test(markdown), "no unescaped tag may survive export");
    assert.ok(!/\]\(http/.test(markdown), "no URL may become a link or an image");
    assert.ok(markdown.includes("\\<script"), "the text must still be readable");
    assert.equal(escapeMarkdown("[x](javascript:alert(1))").includes("javascript:alert"), false);
  });

  it("keeps Markdown a view: the stored document is the blocks", () => {
    const document = documentOf([{ id: "bl_1", kind: "paragraph", text: "唯一正文。", citation_ids: [] }]);
    assert.equal(Object.hasOwn(document, "body_markdown"), false);
    assert.equal(documentToPlainText(document), "唯一正文。");
    assert.equal(documentToMarkdown(document).includes("唯一正文。"), true);
  });

  it("refuses control characters that would hash differently downstream", () => {
    assert.throws(() => assertSafeText("带\u0007控制符的文本"), (error) => error.code === "INVALID_ARGUMENT");
    assert.equal(assertSafeText("正常\n制表\t文本"), "正常\n制表\t文本");
  });

  it("bounds a new document at the documented size", () => {
    assert.equal(DOCUMENT_MAX_BYTES, 131072);
  });
});

describe("T03 long content is read losslessly", () => {
  const long = "字".repeat(25000);

  it("continues from a cursor instead of truncating", () => {
    const first = readTextSlice(long, { maxChars: 20000 });
    assert.equal(first.truncated, true);
    assert.equal(first.text.length, 20000);
    assert.equal(first.next_cursor, "20000");
    const second = readTextSlice(long, { cursor: first.next_cursor, maxChars: 20000 });
    assert.equal(second.truncated, false);
    assert.equal(first.text + second.text, long, "the reassembled text must equal the original");
  });

  it("never splits a character in half", () => {
    const astral = "\u{1F600}".repeat(10);
    const slice = readTextSlice(astral, { maxChars: 3 });
    assert.equal([...slice.text].length, 1, "an emoji is two code units and cannot be halved");
    assert.equal(slice.text + readTextSlice(astral, { cursor: slice.next_cursor, maxChars: 100 }).text, astral);
  });

  it("refuses a cursor that no longer points into the text", () => {
    assert.throws(
      () => readTextSlice(long, { cursor: "99999999", maxChars: 100 }),
      (error) => error.code === "CURSOR_STALE",
    );
  });
});

describe("T03 history may repeat a hash", () => {
  const insert = (db, revisionId, revisionNo, claim, content) => db.prepare(
    `INSERT INTO knowledge_revisions
       (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
     VALUES (?, 'ke_alpha', ?, 'kr_r1', 'revise', '标题', ?, '{"schema_version":1,"blocks":[]}', '[]', '{}', ?, ?, 'tester', '2026-10-04T00:00:00.000Z')`,
  ).run(revisionId, revisionNo, claim, content, revisionHash({ content_hash: content, state: {} }));

  function seeded() {
    const db = createDatabase(":memory:");
    createSchemaV2(db, { appVersion: "test" });
    db.transaction(() => {
      db.prepare(
        `INSERT INTO knowledge_entries
           (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id, version, created_at, updated_at)
         VALUES ('ke_alpha', 'personal', 'rule', 'identity-1', 'active', 'normal', 'kr_r1', 1, '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO knowledge_revisions
           (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
            document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
         VALUES ('kr_r1', 'ke_alpha', 1, NULL, 'create', '标题', '初始结论',
                 '{"schema_version":1,"blocks":[]}', '[]', '{}', 'sha256:c0', 'sha256:r0', 'tester', '2026-10-04T00:00:00.000Z')`,
      ).run();
    })();
    return db;
  }

  it("lets a restored revision reuse content that was written before", () => {
    const db = seeded();
    const content = contentHash({ title: "标题", claim: "结论", document: documentOf([]) });
    insert(db, "kr_r2", 2, "结论", content);
    // Restoring an earlier body writes the same content again. A unique index on
    // content_hash would make that impossible, which is why there is none.
    insert(db, "kr_r3", 3, "结论", content);
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM knowledge_revisions WHERE content_hash = ?").get(content).count,
      2,
    );
    db.close();
  });

  it("keeps two different bodies on one entry apart", () => {
    const db = seeded();
    const first = contentHash({ title: "标题", claim: "结论甲", document: documentOf([]) });
    const second = contentHash({ title: "标题", claim: "结论乙", document: documentOf([]) });
    insert(db, "kr_r2", 2, "结论甲", first);
    insert(db, "kr_r3", 3, "结论乙", second);
    assert.equal(
      db.prepare(
        "SELECT count(DISTINCT content_hash) AS count FROM knowledge_revisions WHERE revision_id != 'kr_r1'",
      ).get().count,
      2,
      "a rewritten conclusion must not collapse onto the revision it replaced",
    );
    db.close();
  });

  it("exposes stable id helpers", () => {
    const id = stablePartId("b", "ke_alpha", 0, { kind: "paragraph", text: "甲。" }, JSON.stringify);
    assert.equal(isKnowledgeId(id), true);
    assert.equal(id, stablePartId("b", "ke_alpha", 0, { kind: "paragraph", text: "甲。" }, JSON.stringify));
    assert.notEqual(id, stablePartId("b", "ke_beta", 0, { kind: "paragraph", text: "甲。" }, JSON.stringify));
    assert.match(newKnowledgeId("ke", () => Buffer.alloc(16, 7)), /^ke_[a-z2-7]{26}$/);
    assert.ok(new KnowledgeError("INVALID_ARGUMENT") instanceof Error);
    assert.doesNotThrow(() => assertReferencesResolve({ document: documentOf([]), citations: [] }));
  });
});
