import assert from "node:assert/strict";
import test from "node:test";

import {
  createContextPackService,
  HARD_MAX_CONTEXT_EVIDENCE_IDS,
  HARD_MAX_CONTEXT_KNOWLEDGE,
  HARD_MAX_CONTEXT_SITUATIONS,
  HARD_MAX_CONTEXT_TIMELINE,
} from "../src/workspace/context-pack.js";
import { hashCanonical } from "../src/workspace/canonical.js";

const EMAIL_ID = 7;
const THREAD_ID = "thread-context-pack";
const SITUATION_ID = `sit_${"s".repeat(26)}`;
const KNOWLEDGE_A = `kn_${"a".repeat(26)}`;
const PRINCIPAL = Object.freeze({
  principal_id: "pack-reader",
  kind: "agent",
  scopes: ["personal"],
  capabilities: ["knowledge_read"],
  clearance: "restricted",
});
const SCOPE = "personal";
const KNOWLEDGE_B = `kn_${"b".repeat(26)}`;
const CONTEXT_ID = `ctx_${"c".repeat(26)}`;
const SNAPSHOT_VERSION = `sv_${"v".repeat(26)}`;

function source({
  source_type = "email",
  stable_id = "api-mid-context-pack",
  source_state = "reference_resolved",
  source_version_id,
  excerpt = "source excerpt",
} = {}) {
  return {
    source_type,
    stable_id,
    fingerprint: "sha256:" + "f".repeat(64),
    excerpt,
    source_state,
    ...(source_version_id ? { source_version_id } : {}),
  };
}

function revision({ entry_id, revision_id = `kr_${"r".repeat(26)}`, body_markdown = "knowledge body" } = {}) {
  return {
    schema_version: 1,
    revision_id,
    entry_id,
    revision_no: 1,
    content_hash: hashCanonical("knowledge-direct-revision", 1, { body_markdown }),
    title: "A knowledge entry",
    claim: "A bounded claim",
    context: "A bounded context",
    implications: ["A consequence"],
    facts: { owner: "human" },
    body_markdown,
    paragraphs: [
      { kind: "observation", text: "An observation", source_indexes: [] },
    ],
    sources: [source()],
    created_by: "agent",
    created_at: "2026-09-05T01:00:00.000Z",
  };
}

function entry(entryId, options = {}) {
  const current_revision = revision({ entry_id: entryId, ...options });
  return {
    schema_version: 1,
    entry_id: entryId,
    version: 1,
    kind: "analysis",
    identity_key: null,
    sensitivity: "normal",
    status: "active",
    current_revision_id: current_revision.revision_id,
    current_revision,
    created_at: "2026-09-05T01:00:00.000Z",
    updated_at: "2026-09-05T01:00:00.000Z",
  };
}

/**
 * The reader's answer for one entry, in the reader's shape.
 *
 * The pack no longer asks the knowledge service for an entry, so the fixture
 * has to speak the language the pack actually consumes -- otherwise these
 * tests would go on passing against a service the pack no longer calls.
 */
function documentRow(value) {
  const rev = value.current_revision;
  return {
    view: "document",
    summary: {
      entry_id: value.entry_id,
      revision_id: value.current_revision_id,
      version: value.version,
      identity_key: value.identity_key,
      title: rev.title,
      claim: rev.claim,
      kind: value.kind,
      status: value.status,
      sensitivity: value.sensitivity,
      created_at: value.created_at,
      updated_at: value.updated_at,
      review_due: false,
      source_count: Array.isArray(rev.sources) ? rev.sources.length : 0,
      matched_fields: [],
      warnings: [],
    },
    document: {
      schema_version: 1,
      blocks: (rev.paragraphs ?? []).map((paragraph, index) => ({
        id: `bk_${index + 1}`,
        kind: paragraph.kind,
        text: paragraph.text,
        citation_ids: [],
      })),
    },
    citations: Array.isArray(rev.sources) ? rev.sources : [],
    truncated: false,
    next_cursor: null,
    content_hash: rev.content_hash,
    warnings: [],
    state: {},
    current_revision_id: value.current_revision_id,
  };
}

function createFixture({ entries = new Map(), snapshotAvailability = new Map(), emailResult, threadResult, situationResult, contextResult } = {}) {
  const calls = {
    email: [],
    thread: [],
    situation: [],
    knowledge: [],
    context: [],
    writes: 0,
    prepared: [],
  };
  const db = {
    prepare(sql) {
      calls.prepared.push(sql);
      if (!/^\s*SELECT\b/i.test(sql)) calls.writes += 1;
      return {
        get(value) {
          if (!/\bFROM\s+source_versions\b/i.test(sql)) return undefined;
          const availability = snapshotAvailability.get(value);
          return availability === undefined ? undefined : { availability };
        },
      };
    },
  };
  const agentContextService = {
    readEmail(input) {
      calls.email.push(input);
      return emailResult || {
        schema_version: 1,
        email_id: EMAIL_ID,
        api_mid: "api-mid-context-pack",
        message_id: "message-context-pack",
        thread_id: null,
        subject: "A message",
        participants: [],
        date: "2026-09-05T09:00:00+08:00",
        direction: "inbound",
        text: "email body",
        content_hash: "sha256:" + "e".repeat(64),
        full_length: 10,
        truncated: false,
        truncation_reason: null,
      };
    },
    readThread(input) {
      calls.thread.push(input);
      return threadResult || {
        schema_version: 1,
        thread_id: THREAD_ID,
        count: 1,
        total_count: 1,
        truncated: false,
        truncation_reason: null,
        has_more: false,
        emails: [],
      };
    },
  };
  const situationService = {
    get(input) {
      calls.situation.push(input);
      return situationResult || {
        situation: {
          schema_version: 1,
          situation_id: SITUATION_ID,
          version: 1,
          title: "A situation",
          description: "A description",
          priority: "P1",
          status: "active",
          deadline_at: null,
          next_follow_up_at: null,
          waiting_on: null,
          created_at: "2026-09-05T01:00:00.000Z",
          updated_at: "2026-09-05T01:00:00.000Z",
        },
        links: { email_ids: [EMAIL_ID], thread_ids: [THREAD_ID] },
        history: [],
      };
    },
  };
  const readService = {
    read({ items, max_chars: maxChars }) {
      calls.knowledge.push({ items, max_chars: maxChars });
      return {
        schema_version: 2,
        returned_chars: 0,
        items: items.map((item) => {
          const found = entries.get(item.entry_id);
          if (!found) {
            return { view: "error", error: { code: "OBJECT_NOT_AVAILABLE", details: { entry_id: item.entry_id } } };
          }
          const row = documentRow(found);
          // The reader owns the character budget. The stub honours it the same
          // way so that what these tests observe is the pack passing it through.
          if (maxChars !== undefined && row.document.blocks.some((block) => block.text.length > maxChars)) {
            return { ...row, truncated: true, next_cursor: "cur_1", warnings: ["The document was longer than the character budget."] };
          }
          return row;
        }),
      };
    },
  };
  const contextService = {
    get(input) {
      calls.context.push(input);
      return contextResult || {
        context: {
          schema_version: { token: "must-not-leak-schema" },
          context_id: CONTEXT_ID,
          version: 2,
          kind: "project",
          title: "A context",
          summary: "A bounded context summary",
          status: "active",
          situation_count: 1,
          knowledge_count: 1,
          created_at: "2026-09-05T01:00:00.000Z",
          updated_at: "2026-09-05T01:00:00.000Z",
          object_key: "must-not-leak",
        },
        linked_situations: [{
          schema_version: 1,
          situation_id: SITUATION_ID,
          version: 1,
          title: "A linked situation",
          priority: "P1",
          status: "active",
          deadline_at: null,
          next_follow_up_at: null,
          updated_at: "2026-09-05T01:00:00.000Z",
          path: "/private/situation",
        }],
        linked_knowledge: [{
          schema_version: 1,
          entry_id: KNOWLEDGE_A,
          version: 1,
          kind: "analysis",
          sensitivity: "sensitive",
          status: "active",
          updated_at: "2026-09-05T01:00:00.000Z",
          current_revision: {
            revision_id: `kr_${"r".repeat(26)}`,
            revision_no: 1,
            title: "A linked knowledge summary",
            created_at: "2026-09-05T01:00:00.000Z",
            body_markdown: "must-not-leak-body",
          },
          token: "must-not-leak-token",
        }],
        derived_mail_thread_evidence: {
          email_ids: [EMAIL_ID],
          thread_ids: [THREAD_ID],
          email_count: 1,
          thread_count: 1,
          remote_id: "must-not-leak-remote-id",
        },
        timeline: [{
          schema_version: 1,
          event_id: `ce_${"e".repeat(26)}`,
          context_id: CONTEXT_ID,
          version: 1,
          event_type: "created",
          actor: "agent",
          reason: "created for review",
          created_at: "2026-09-05T01:00:00.000Z",
          object_key: "must-not-leak",
        }],
      };
    },
  };
  const service = createContextPackService({ db, agentContextService, situationService, readService, contextService });
  return { service, calls };
}

test("returns a bounded context block only for an explicit context selector", () => {
  const fixture = createFixture();

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, context_id: CONTEXT_ID });

  assert.deepEqual(result.selection, { context_id: CONTEXT_ID, knowledge_entry_ids: [] });
  assert.equal(result.mail, null);
  assert.equal(result.situation, null);
  assert.deepEqual(result.knowledge, {
    items: [],
    requested_count: 0,
    returned_count: 0,
    truncated: false,
    truncation_reason: null,
  });
  assert.deepEqual(fixture.calls.context, [{ context_id: CONTEXT_ID }]);
  assert.equal(result.context.context.context_id, CONTEXT_ID);
  assert.equal(result.context.context.schema_version, 1);
  assert.equal(result.context.linked_situations[0].situation_id, SITUATION_ID);
  assert.equal(result.context.linked_knowledge[0].current_revision.title, "A linked knowledge summary");
  assert.equal(result.context.linked_knowledge[0].sensitivity, "confidential");
  assert.equal(result.context.linked_knowledge[0].current_revision.body_markdown, undefined);
  assert.deepEqual(result.context.derived_mail_thread_evidence.email_ids, [EMAIL_ID]);
  assert.equal(result.context.timeline[0].event_id.startsWith("ce_"), true);
  assert.equal(result.context.context.object_key, undefined);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("must-not-leak"), false);
  assert.equal(serialized.includes("must-not-leak-body"), false);
  assert.equal(serialized.includes("must-not-leak-token"), false);
  assert.equal(serialized.includes("must-not-leak-schema"), false);
  assert.equal(serialized.includes("must-not-leak-remote-id"), false);
});

test("combines context_id with existing selectors without implicit mail expansion", () => {
  const fixture = createFixture({ entries: new Map([[KNOWLEDGE_A, entry(KNOWLEDGE_A)]]) });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE,
    context_id: CONTEXT_ID,
    email_id: EMAIL_ID,
    situation_id: SITUATION_ID,
    knowledge_entry_ids: [KNOWLEDGE_A],
  });

  assert.deepEqual(result.selection, {
    email_id: EMAIL_ID,
    situation_id: SITUATION_ID,
    knowledge_entry_ids: [KNOWLEDGE_A],
    context_id: CONTEXT_ID,
  });
  assert.equal(fixture.calls.context.length, 1);
  assert.equal(fixture.calls.email.length, 1);
  assert.equal(fixture.calls.situation.length, 1);
  assert.equal(fixture.calls.knowledge.length, 1);
  assert.equal(fixture.calls.thread.length, 0);
});

test("maps direct knowledge sensitivity to the public value", () => {
  const sensitive = entry(KNOWLEDGE_A);
  sensitive.sensitivity = "sensitive";
  const fixture = createFixture({ entries: new Map([[KNOWLEDGE_A, sensitive]]) });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A] });

  assert.equal(result.knowledge.items[0].sensitivity, "confidential");
});

test("fails closed for an invalid direct knowledge sensitivity", () => {
  const invalid = entry(KNOWLEDGE_A);
  invalid.sensitivity = "internal";
  const fixture = createFixture({ entries: new Map([[KNOWLEDGE_A, invalid]]) });

  assert.throws(
    () => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A] }),
    (error) => error.code === "CONTEXT_PACK_KNOWLEDGE_INVALID",
  );
});

test("bounds context associations, evidence IDs, and timeline with stable metadata", () => {
  const idChar = (index) => "abcdefghijklmnopqrstuvwxyz234567"[index % 32];
  const situations = Array.from({ length: HARD_MAX_CONTEXT_SITUATIONS + 3 }, (_, index) => ({
    schema_version: 1,
    situation_id: `sit_${idChar(index)}${"s".repeat(25)}`,
    version: 1,
    title: `Situation ${index + 1}`,
    priority: "P2",
    status: "active",
    deadline_at: null,
    next_follow_up_at: null,
    updated_at: "2026-09-05T01:00:00.000Z",
  }));
  const knowledge = Array.from({ length: HARD_MAX_CONTEXT_KNOWLEDGE + 2 }, (_, index) => ({
    schema_version: 1,
    entry_id: `kn_${idChar(index)}${"k".repeat(25)}`,
    version: 1,
    kind: "analysis",
    sensitivity: "normal",
    status: "active",
    updated_at: "2026-09-05T01:00:00.000Z",
    current_revision: {
      revision_id: `kr_${idChar(index)}${"r".repeat(25)}`,
      revision_no: 1,
      title: `Knowledge ${index + 1}`,
      created_at: "2026-09-05T01:00:00.000Z",
    },
  }));
  const emailIds = Array.from({ length: HARD_MAX_CONTEXT_EVIDENCE_IDS + 4 }, (_, index) => index + 1);
  const threadIds = emailIds.map((index) => `thread-${index}`);
  const timeline = Array.from({ length: HARD_MAX_CONTEXT_TIMELINE + 5 }, (_, index) => ({
    schema_version: 1,
    event_id: `ce_${idChar(index)}${"e".repeat(25)}`,
    context_id: CONTEXT_ID,
    version: index + 1,
    event_type: "updated",
    actor: "agent",
    reason: "bounded event",
    created_at: "2026-09-05T01:00:00.000Z",
  }));
  const fixture = createFixture({
    contextResult: {
      context: {
        context_id: CONTEXT_ID,
        version: 1,
        kind: "topic",
        title: "Large context",
        summary: "summary",
        status: "active",
        situation_count: situations.length,
        knowledge_count: knowledge.length,
        created_at: "2026-09-05T01:00:00.000Z",
        updated_at: "2026-09-05T01:00:00.000Z",
      },
      linked_situations: situations,
      linked_knowledge: knowledge,
      derived_mail_thread_evidence: {
        email_ids: emailIds,
        thread_ids: threadIds,
        email_count: emailIds.length,
        thread_count: threadIds.length,
      },
      timeline,
    },
  });

  const context = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, context_id: CONTEXT_ID }).context;

  assert.equal(context.linked_situations.length, HARD_MAX_CONTEXT_SITUATIONS);
  assert.equal(context.linked_situations_total_count, situations.length);
  assert.equal(context.linked_situations_truncated, true);
  assert.equal(context.linked_knowledge.length, HARD_MAX_CONTEXT_KNOWLEDGE);
  assert.equal(context.linked_knowledge_total_count, knowledge.length);
  assert.equal(context.linked_knowledge_truncated, true);
  assert.equal(context.derived_mail_thread_evidence.email_ids.length, HARD_MAX_CONTEXT_EVIDENCE_IDS);
  assert.equal(context.derived_mail_thread_evidence.email_count, emailIds.length);
  assert.equal(context.derived_mail_thread_evidence.email_truncated, true);
  assert.equal(context.timeline.length, HARD_MAX_CONTEXT_TIMELINE);
  assert.equal(context.timeline_total_count, timeline.length);
  assert.equal(context.timeline_truncated, true);
});

test("preserves bounded Context totals reported by the domain detail reader", () => {
  const fixture = createFixture({
    contextResult: {
      context: {
        schema_version: 1,
        context_id: CONTEXT_ID,
        version: 1,
        kind: "project",
        title: "Bounded context",
        summary: "summary",
        status: "active",
        situation_count: 55,
        knowledge_count: 56,
        created_at: "2026-09-05T01:00:00.000Z",
        updated_at: "2026-09-05T01:00:00.000Z",
      },
      linked_situations: [{
        schema_version: 1,
        situation_id: SITUATION_ID,
        version: 1,
        title: "Situation one",
        priority: "P1",
        status: "active",
        deadline_at: null,
        next_follow_up_at: null,
        updated_at: "2026-09-05T01:00:00.000Z",
      }],
      linked_knowledge: [{
        schema_version: 1,
        entry_id: KNOWLEDGE_A,
        version: 1,
        kind: "analysis",
        sensitivity: "normal",
        status: "active",
        updated_at: "2026-09-05T01:00:00.000Z",
        current_revision: { revision_id: `kr_${"r".repeat(26)}`, revision_no: 1, title: "Knowledge one", created_at: "2026-09-05T01:00:00.000Z" },
      }],
      derived_mail_thread_evidence: {
        email_ids: [EMAIL_ID],
        thread_ids: [THREAD_ID],
        email_count: 57,
        thread_count: 58,
      },
      timeline: [{
        schema_version: 1,
        event_id: `ce_${"e".repeat(26)}`,
        context_id: CONTEXT_ID,
        version: 1,
        event_type: "created",
        actor: "agent",
        reason: null,
        created_at: "2026-09-05T01:00:00.000Z",
      }],
      detail: {
        linked_situations: { total_count: 55, returned_count: 1, truncated: true },
        linked_knowledge: { total_count: 56, returned_count: 1, truncated: true },
        derived_mail_thread_evidence: {
          email: { total_count: 57, returned_count: 1, truncated: true },
          thread: { total_count: 58, returned_count: 1, truncated: true },
        },
        timeline: { total_count: 59, returned_count: 1, truncated: true },
      },
    },
  });

  const context = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, context_id: CONTEXT_ID }).context;

  assert.equal(context.linked_situations_total_count, 55);
  assert.equal(context.linked_situations_returned_count, 1);
  assert.equal(context.linked_situations_truncated, true);
  assert.equal(context.linked_knowledge_total_count, 56);
  assert.equal(context.linked_knowledge_returned_count, 1);
  assert.equal(context.linked_knowledge_truncated, true);
  assert.equal(context.timeline_total_count, 59);
  assert.equal(context.timeline_returned_count, 1);
  assert.equal(context.timeline_truncated, true);
  assert.equal(context.derived_mail_thread_evidence.email_count, 57);
  assert.equal(context.derived_mail_thread_evidence.email_truncated, true);
});

test("combines only explicit selectors and delegates email/thread bounds to agent context", () => {
  const fixture = createFixture({
    entries: new Map([[KNOWLEDGE_A, entry(KNOWLEDGE_A)]]),
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE,
    email_id: EMAIL_ID,
    thread_id: THREAD_ID,
    situation_id: SITUATION_ID,
    knowledge_entry_ids: [KNOWLEDGE_A],
    include_attachments: true,
    max_chars: 123,
    max_emails: 4,
    max_chars_total: 456,
    max_knowledge_entries: 2,
    max_knowledge_chars: 789,
  });

  assert.deepEqual(result.selection, {
    email_id: EMAIL_ID,
    thread_id: THREAD_ID,
    situation_id: SITUATION_ID,
    knowledge_entry_ids: [KNOWLEDGE_A],
  });
  assert.equal(fixture.calls.email.length, 0);
  assert.deepEqual(fixture.calls.thread, [{
    email_id: EMAIL_ID,
    thread_id: THREAD_ID,
    include_attachments: true,
    max_chars: 123,
    max_emails: 4,
    max_chars_total: 456,
  }]);
  assert.deepEqual(fixture.calls.situation, [SITUATION_ID]);
  // The pack asks the reader for the entry it was given, under the reader's
  // own character budget -- one call, not one per entry.
  assert.deepEqual(fixture.calls.knowledge, [{
    items: [{ entry_id: KNOWLEDGE_A, view: "document" }],
    max_chars: 789,
  }]);
  assert.deepEqual(result.situation.links, { email_ids: [EMAIL_ID], thread_ids: [THREAD_ID] });
  assert.deepEqual(result.side_effects, {
    local_read: true,
    local_write: false,
    remote_read: false,
    remote_write: false,
  });
});

test("keeps an email selector exact and never merges another same-subject email", () => {
  const fixture = createFixture({
    emailResult: {
      schema_version: 1,
      email_id: EMAIL_ID,
      api_mid: "api-mid-exact",
      message_id: "message-exact",
      thread_id: null,
      subject: "same subject",
      participants: [],
      date: null,
      direction: "inbound",
      text: "only this mail",
      content_hash: "sha256:" + "1".repeat(64),
      full_length: 14,
      truncated: false,
      truncation_reason: null,
    },
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID });

  assert.equal(result.mail.email_id, EMAIL_ID);
  assert.equal(result.mail.thread_id, null);
  assert.equal(fixture.calls.email.length, 1);
  assert.equal(fixture.calls.thread.length, 0);
});

test("does not expand situation links into mail reads", () => {
  const fixture = createFixture();
  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, situation_id: SITUATION_ID });

  assert.equal(result.mail, null);
  assert.deepEqual(result.situation.links, { email_ids: [EMAIL_ID], thread_ids: [THREAD_ID] });
  assert.equal(fixture.calls.email.length, 0);
  assert.equal(fixture.calls.thread.length, 0);
});

test("hands the knowledge budget to the reader and reports what it decided", () => {
  const body = "甲乙😀丙";
  const knowledgeEntry = entry(KNOWLEDGE_A, { body_markdown: body });
  const fixture = createFixture({ entries: new Map([[KNOWLEDGE_A, knowledgeEntry]]) });
  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A], max_knowledge_chars: 3 });
  const item = result.knowledge.items[0];

  assert.equal(item.entry_id, KNOWLEDGE_A);
  // Cutting the body is the reader's job now. Cutting it twice -- once here,
  // once in the reader -- is how a document ends up looking complete when it is
  // not, so the pack forwards the budget and passes the verdict along.
  assert.equal(fixture.calls.knowledge[0].max_chars, 3);
  assert.equal(item.current_revision_id, knowledgeEntry.current_revision_id);
  assert.equal(item.content_hash, knowledgeEntry.current_revision.content_hash);
  assert.equal(item.truncated, true);
  assert.equal(item.next_cursor, "cur_1");
  assert.equal(result.knowledge.truncated, true);
  assert.equal(result.knowledge.truncation_reason, "MAX_KNOWLEDGE_CHARS");
  assert.equal(result.knowledge.requested_count, 1);
  assert.equal(result.knowledge.returned_count, 1);
});

test("carries only the citation an agent can act on, never storage metadata", () => {
  // The reader hands back whole citation rows. A pack that passed them through
  // would republish the remote message id and the object key to any agent that
  // asked for a context -- so the pack narrows them to what can be cited.
  const snapshotCitation = {
    id: "ci_snapshot",
    excerpt: "the cited text",
    source_version_id: SNAPSHOT_VERSION,
    source_ref: { source_kind: "attachment" },
    stable_id: JSON.stringify({ schema_version: 1, api_mid: "api-mid", remote_id: "remote-secret" }),
    resource_id: "rs_resource",
    object_key: "objects/secret-key",
  };
  const referenceCitation = {
    id: "ci_reference",
    excerpt: "reference only text",
    source_ref: { source_kind: "email" },
    stable_id: "api-mid-reference",
  };
  const knowledgeEntry = entry(KNOWLEDGE_A);
  knowledgeEntry.current_revision.sources = [snapshotCitation, referenceCitation];
  const fixture = createFixture({
    entries: new Map([[KNOWLEDGE_A, knowledgeEntry]]),
    snapshotAvailability: new Map([[SNAPSHOT_VERSION, "available"]]),
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A] });

  assert.deepEqual(result.knowledge.items[0].citations, [
    { id: "ci_snapshot", source_version_id: SNAPSHOT_VERSION, source_kind: "attachment", excerpt: "the cited text" },
    { id: "ci_reference", source_kind: "email", excerpt: "reference only text" },
  ]);
  assert.equal(JSON.stringify(result).includes("remote-secret"), false);
  assert.equal(JSON.stringify(result).includes("api-mid-reference"), false);
  assert.equal(JSON.stringify(result).includes("resource_id"), false);
  assert.equal(JSON.stringify(result).includes("object_key"), false);
  assert.equal("source_availability" in result, false, "the pack no longer classifies sources the reader owns");
});

test("sanitizes attachment identifiers and private metadata from safe dependency results", () => {
  const knowledgeEntry = entry(KNOWLEDGE_A);
  knowledgeEntry.current_revision.facts = {
    safe: "value",
    object_key: "workspace/private/object",
    token: "secret-token",
    nested: { path: "/private/data", remote_id: "remote-secret" },
  };
  const fixture = createFixture({
    emailResult: {
      schema_version: 1,
      email_id: EMAIL_ID,
      api_mid: "api-mid-safe",
      message_id: "message-safe",
      thread_id: null,
      subject: "safe",
      participants: [],
      date: null,
      direction: "inbound",
      text: "body",
      content_hash: "sha256:" + "2".repeat(64),
      full_length: 4,
      truncated: false,
      truncation_reason: null,
      attachments: [{
        attachment_id: 99,
        filename: "file.pdf",
        mime_type: "application/pdf",
        size: 10,
        availability: "available",
        parsed_path: "/private/file.pdf",
        remote_id: "remote-secret",
      }],
    },
    entries: new Map([[KNOWLEDGE_A, knowledgeEntry]]),
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID, include_attachments: true, knowledge_entry_ids: [KNOWLEDGE_A] });
  const serialized = JSON.stringify(result);

  assert.equal(Object.hasOwn(result.mail.attachments[0], "attachment_id"), false);
  assert.equal(Object.hasOwn(result.mail.attachments[0], "parsed_path"), false);
  assert.equal(serialized.includes("remote-secret"), false);
  assert.equal(serialized.includes("/private/file.pdf"), false);
  assert.equal(serialized.includes("object_key"), false);
  assert.equal(serialized.includes("token"), false);
  assert.equal(serialized.includes("path"), false);
});

test("retains only exact current source references needed for a later knowledge writeback", () => {
  const emailFingerprint = "sha256:" + "a".repeat(64);
  const attachmentFingerprint = "sha256:" + "b".repeat(64);
  const fixture = createFixture({
    emailResult: {
      schema_version: 1,
      email_id: EMAIL_ID,
      api_mid: "api-mid-writeback",
      message_id: "message-writeback",
      thread_id: null,
      subject: "writeback source",
      participants: [],
      date: null,
      direction: "inbound",
      text: "body",
      content_hash: "sha256:" + "3".repeat(64),
      full_length: 4,
      truncated: false,
      truncation_reason: null,
      // The write path's locator shape: account-scoped, with the fingerprint it
      // will re-check. The old flat `type`/`api_mid` pair is not what a citation
      // resolves against any more, so a pack that echoed it would hand the agent
      // a reference that cannot be written back.
      source_ref: {
        source_kind: "email",
        locator: { account_key: "fixture-account", api_mid: "api-mid-writeback" },
        expected_fingerprint: emailFingerprint,
        object_key: "must-not-leak",
      },
      attachments: [{
        attachment_id: 99,
        filename: "file.pdf",
        mime_type: "application/pdf",
        size: 10,
        availability: "available",
        remote_id: "must-not-leak-outside-source-ref",
        source_ref: {
          source_kind: "attachment",
          locator: {
            account_key: "fixture-account",
            api_mid: "api-mid-writeback",
            remote_id: "part-writeback-1",
          },
          expected_fingerprint: attachmentFingerprint,
          object_key: "must-not-leak",
        },
      }],
    },
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID, include_attachments: true });

  assert.deepEqual(result.mail.source_ref, {
    source_kind: "email",
    locator: { account_key: "fixture-account", api_mid: "api-mid-writeback" },
    expected_fingerprint: emailFingerprint,
  });
  assert.deepEqual(result.mail.attachments[0].source_ref, {
    source_kind: "attachment",
    locator: {
      account_key: "fixture-account",
      api_mid: "api-mid-writeback",
      remote_id: "part-writeback-1",
    },
    expected_fingerprint: attachmentFingerprint,
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("must-not-leak"), false);
  assert.equal(serialized.includes("must-not-leak-outside-source-ref"), false);
});

test("drops malformed source references instead of widening the context-pack boundary", () => {
  const fixture = createFixture({
    emailResult: {
      schema_version: 1,
      email_id: EMAIL_ID,
      api_mid: "api-mid-malformed",
      message_id: "message-malformed",
      thread_id: null,
      subject: "malformed source",
      participants: [],
      date: null,
      direction: "inbound",
      text: "body",
      content_hash: "sha256:" + "4".repeat(64),
      full_length: 4,
      truncated: false,
      truncation_reason: null,
      source_ref: {
        type: "email",
        api_mid: "api mid contains whitespace",
        expected_fingerprint: "not-a-hash",
      },
      attachments: [{
        filename: "file.pdf",
        mime_type: "application/pdf",
        size: 10,
        availability: "available",
        source_ref: {
          type: "attachment",
          api_mid: "api-mid-malformed",
          remote_id: "part malformed",
          expected_fingerprint: "not-a-hash",
        },
      }],
    },
  });

  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID, include_attachments: true });

  assert.equal(Object.hasOwn(result.mail, "source_ref"), false);
  assert.equal(Object.hasOwn(result.mail.attachments[0], "source_ref"), false);
});

test("rejects non-plain, unknown, empty, duplicate, sparse, query, and out-of-range inputs", () => {
  const fixture = createFixture({ entries: new Map([[KNOWLEDGE_A, entry(KNOWLEDGE_A)]]) });

  assert.throws(() => fixture.service.getContextPack(), (error) => error.code === "CONTEXT_PACK_INPUT_INVALID");
  assert.throws(() => fixture.service.getContextPack([]), (error) => error.code === "CONTEXT_PACK_INPUT_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE,}), (error) => error.code === "CONTEXT_PACK_SELECTOR_REQUIRED");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [] }), (error) => error.code === "CONTEXT_PACK_SELECTOR_REQUIRED");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID, unknown: true }), (error) => error.code === "CONTEXT_PACK_FIELD_UNKNOWN");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A, KNOWLEDGE_A] }), (error) => error.code === "CONTEXT_PACK_KNOWLEDGE_DUPLICATE");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: Object.assign([], { 1: KNOWLEDGE_A, length: 2 }) }), (error) => error.code === "CONTEXT_PACK_KNOWLEDGE_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [`${KNOWLEDGE_A}?query=1`] }), (error) => error.code === "CONTEXT_PACK_KNOWLEDGE_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: 0 }), (error) => error.code === "CONTEXT_PACK_EMAIL_ID_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, thread_id: "" }), (error) => error.code === "CONTEXT_PACK_THREAD_ID_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, situation_id: "situation" }), (error) => error.code === "CONTEXT_PACK_SITUATION_ID_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A], max_knowledge_entries: 21 }), (error) => error.code === "CONTEXT_PACK_LIMIT_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A], max_knowledge_chars: 200001 }), (error) => error.code === "CONTEXT_PACK_LIMIT_INVALID");
  assert.throws(() => fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, knowledge_entry_ids: [KNOWLEDGE_A], max_chars: 20001 }), (error) => error.code === "CONTEXT_PACK_LIMIT_INVALID");
});

test("is read-only and does not create retrieval traces or writes", () => {
  const fixture = createFixture({
    entries: new Map([[KNOWLEDGE_A, entry(KNOWLEDGE_A)]]),
    snapshotAvailability: new Map([[SNAPSHOT_VERSION, "malicious-path-value"]]),
  });
  const result = fixture.service.getContextPack({ principal: PRINCIPAL, scope_id: SCOPE, email_id: EMAIL_ID, situation_id: SITUATION_ID, knowledge_entry_ids: [KNOWLEDGE_A] });

  assert.equal(result.side_effects.local_write, false);
  assert.equal(result.side_effects.remote_read, false);
  assert.equal(result.side_effects.remote_write, false);
  assert.equal(fixture.calls.writes, 0);
  assert.equal(fixture.calls.prepared.every((sql) => /^\s*SELECT\b/i.test(sql)), true);
  assert.equal(JSON.stringify(result).includes("malicious-path-value"), false);
});
