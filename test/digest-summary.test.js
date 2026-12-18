import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";
import { insertKnowledgeEntry } from "./helpers/knowledge-v2-fixtures.js";
import {
  buildDigest,
  digestAgentResult,
  renderMarkdown,
  writeDigestOutputs,
} from "../scripts/pipeline/digest-summary.js";

const SINCE = "2026-09-01";
const UNTIL = "2026-09-07";
const AS_OF = "2026-09-05T12:00:00.000Z";

const tempRoots = [];

afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop(), { recursive: true, force: true });
});

function freshDb({ withOfficeContexts = true } = {}) {
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions();
  if (withOfficeContexts) {
    initSchema(db, { appVersion: "digest-summary-test", now: AS_OF });
    return db;
  }
  // A database that is missing the office tables is not something the runtime
  // builds any more -- epoch 2 creates every table at once. The legacy chain
  // still builds a partial shape on purpose, which is what this case needs to
  // see `OFFICE_REVIEW_TABLE_UNAVAILABLE` rather than a zero count.
  runMigrationsUnlocked(db, {
    definitions: definitions.filter((d) => d.id < "017-office-contexts"),
    appVersion: "digest-summary-test",
    now: AS_OF,
  });
  return db;
}

function seedOfficeRows(db) {
  db.prepare(`INSERT INTO office_contexts
    (context_id, version, kind, title, summary, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("ctx_project", 2, "project", "Project", "", "active", "2026-09-02T00:00:00.000Z", "2026-09-04T00:00:00.000Z");
  db.prepare(`INSERT INTO office_contexts
    (context_id, version, kind, title, summary, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("ctx_topic", 2, "topic", "Topic", "", "archived", "2026-08-20T00:00:00.000Z", "2026-09-03T00:00:00.000Z");
  db.prepare(`INSERT INTO office_contexts
    (context_id, version, kind, title, summary, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("ctx_old", 1, "project", "Old", "", "active", "2026-08-01T00:00:00.000Z", "2026-08-02T00:00:00.000Z");
  for (const [eventId, contextId, eventType, createdAt] of [
    ["evt_ctx_project_created", "ctx_project", "created", "2026-09-02T00:00:00.000Z"],
    ["evt_ctx_project_updated", "ctx_project", "updated", "2026-09-04T00:00:00.000Z"],
    ["evt_ctx_topic_updated", "ctx_topic", "updated", "2026-09-03T00:00:00.000Z"],
  ]) {
    db.prepare(`INSERT INTO context_events
      (event_id, context_id, version, event_type, actor, reason, created_at)
      VALUES (?, ?, ?, ?, 'fixture', NULL, ?)`)
      .run(eventId, contextId, eventType === "created" ? 1 : 2, eventType, createdAt);
  }

  const situations = [
    ["sit_active", "active", "2026-09-05T15:00:00.000Z"],
    ["sit_waiting", "waiting", "2026-09-04T10:00:00.000Z"],
    ["sit_future", "snoozed", "2026-09-06T10:00:00.000Z"],
  ];
  for (const [id, status, followUp] of situations) {
    db.prepare(`INSERT INTO situations
      (situation_id, version, title, description, priority, status, deadline_at,
       next_follow_up_at, waiting_on, created_at, updated_at)
      VALUES (?, 1, ?, '', 'P1', ?, NULL, ?, ?, ?, ?)`)
      .run(id, id, status, followUp, status === "waiting" ? "external" : null, "2026-08-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z");
  }
  db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)")
    .run("ctx_project", "sit_active", "2026-09-02T00:00:00.000Z");
  db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)")
    .run("ctx_project", "sit_waiting", "2026-09-02T00:00:00.000Z");
  db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)")
    .run("ctx_topic", "sit_future", "2026-09-03T00:00:00.000Z");

  // Epoch 2's revision carries the document and the state; the old `context`,
  // `implications_json` and `facts_json` columns are gone.
  insertKnowledgeEntry(db, {
    entry_id: "kn_analysis",
    revision_id: "kr_analysis",
    kind: "analysis",
    title: "Analysis",
    claim: "claim",
    texts: ["context"],
    created_at: "2026-09-03T00:00:00.000Z",
    updated_at: "2026-09-03T00:00:00.000Z",
  });
  insertKnowledgeEntry(db, {
    entry_id: "kn_fact",
    revision_id: "kr_fact",
    kind: "fact",
    title: "Fact",
    claim: "claim",
    texts: ["context"],
    created_at: "2026-08-20T00:00:00.000Z",
    updated_at: "2026-08-20T00:00:00.000Z",
    revision_created_at: "2026-09-04T00:00:00.000Z",
  });
  db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)")
    .run("ctx_project", "kn_analysis", "2026-09-03T00:00:00.000Z");
}

function digestOptions(overrides = {}) {
  return { period: "custom", since: SINCE, until: UNTIL, now: AS_OF, ...overrides };
}

test("buildDigest includes deterministic office Context, Situation, and Knowledge review counts", () => {
  const db = freshDb();
  try {
    seedOfficeRows(db);
    const digest = buildDigest(db, digestOptions());

    assert.equal(digest.meta.generated_at, AS_OF);
    assert.deepEqual(digest.office_review, {
      schema_version: 1,
      status: "available",
      available: true,
      degraded: false,
      reason_code: null,
      missing_tables: [],
      as_of: AS_OF,
      contexts: {
        created: 1,
        updated: 2,
        by_kind: {
          project: { created: 1, updated: 1 },
          topic: { created: 0, updated: 1 },
        },
        by_status: {
          active: { created: 1, updated: 1 },
          archived: { created: 0, updated: 1 },
        },
      },
      situations: {
        linked: 3,
        status_counts: { active: 1, waiting: 1, snoozed: 1, completed: 0, ignored: 0 },
        follow_up: { as_of: AS_OF, overdue: 1, due: 1 },
      },
      knowledge: {
        entries_created: 1,
        revisions_created: 2,
        entries_revised: 2,
      },
    });
  } finally {
    db.close();
  }
});

test("renderMarkdown includes office review and makes empty counts explicit", () => {
  const db = freshDb();
  try {
    seedOfficeRows(db);
    const digest = buildDigest(db, digestOptions());
    const md = renderMarkdown(digest);
    assert.match(md, /## 🗂️ 办公回顾/);
    assert.match(md, /Context：本周期创建 1，更新 2/);
    assert.match(md, /active \| 1 \| 1/);
    assert.match(md, /已关联 Situation：3 条/);
    assert.match(md, /跟进（as_of 2026-09-05T12:00:00.000Z）：逾期 1，到期 1/);
    assert.match(md, /KnowledgeEntry：创建 1，修订 2（涉及条目 2）/);
  } finally {
    db.close();
  }
});

test("missing office tables return explicit unavailable review instead of zero counts", () => {
  const db = freshDb({ withOfficeContexts: false });
  try {
    const digest = buildDigest(db, digestOptions());
    assert.equal(digest.office_review.status, "unavailable");
    assert.equal(digest.office_review.available, false);
    assert.equal(digest.office_review.degraded, true);
    assert.deepEqual(digest.office_review.contexts, null);
    assert.deepEqual(digest.office_review.situations, null);
    assert.deepEqual(digest.office_review.knowledge, null);
    assert.ok(digest.office_review.missing_tables.includes("office_contexts"));
    assert.match(renderMarkdown(digest), /OFFICE_REVIEW_TABLE_UNAVAILABLE/);
    assert.doesNotMatch(JSON.stringify(digest.office_review), /"created":0/);
  } finally {
    db.close();
  }
});

test("missing context timeline table is explicitly unavailable instead of a query failure", () => {
  const db = freshDb();
  try {
    db.exec("DROP TABLE context_events");
    const digest = buildDigest(db, digestOptions());
    assert.equal(digest.office_review.status, "unavailable");
    assert.equal(digest.office_review.reason_code, "OFFICE_REVIEW_TABLE_UNAVAILABLE");
    assert.ok(digest.office_review.missing_tables.includes("context_events"));
  } finally {
    db.close();
  }
});

test("json-only output leaves Markdown absent", () => {
  const db = freshDb();
  const root = mkdtempSync(join(tmpdir(), "zymail-digest-summary-"));
  tempRoots.push(root);
  try {
    seedOfficeRows(db);
    const digest = buildDigest(db, digestOptions());
    const result = writeDigestOutputs(digest, {
      dataDir: join(root, "data"),
      obsidianOut: join(root, "obsidian-output"),
      jsonOnly: true,
    });
    assert.equal(existsSync(result.jsonPath), true);
    assert.equal(result.mdPath, null);
    assert.equal(existsSync(join(root, "obsidian-output")), false);
  } finally {
    db.close();
  }
});

test("Markdown output failure does not change Context, Situation, or Knowledge rows", () => {
  const db = freshDb();
  const root = mkdtempSync(join(tmpdir(), "zymail-digest-summary-failure-"));
  tempRoots.push(root);
  try {
    seedOfficeRows(db);
    const before = {
      contexts: db.prepare("SELECT context_id, version, status, updated_at FROM office_contexts ORDER BY context_id").all(),
      situations: db.prepare("SELECT situation_id, version, status, next_follow_up_at FROM situations ORDER BY situation_id").all(),
      knowledge: db.prepare("SELECT entry_id, version, kind, updated_at FROM knowledge_entries ORDER BY entry_id").all(),
      revisions: db.prepare("SELECT revision_id, entry_id, revision_no, created_at FROM knowledge_revisions ORDER BY revision_id").all(),
    };
    const digest = buildDigest(db, digestOptions());
    assert.throws(
      () => writeDigestOutputs(digest, {
        dataDir: join(root, "data"),
        obsidianOut: join(root, "obsidian-output"),
        md: true,
        writeFile: (path, ...args) => {
          if (path.endsWith(".md")) throw new Error("injected output failure");
          return writeFileSync(path, ...args);
        },
      }),
      /injected output failure/,
    );
    assert.deepEqual(db.prepare("SELECT context_id, version, status, updated_at FROM office_contexts ORDER BY context_id").all(), before.contexts);
    assert.deepEqual(db.prepare("SELECT situation_id, version, status, next_follow_up_at FROM situations ORDER BY situation_id").all(), before.situations);
    assert.deepEqual(db.prepare("SELECT entry_id, version, kind, updated_at FROM knowledge_entries ORDER BY entry_id").all(), before.knowledge);
    assert.deepEqual(db.prepare("SELECT revision_id, entry_id, revision_no, created_at FROM knowledge_revisions ORDER BY revision_id").all(), before.revisions);
  } finally {
    db.close();
  }
});

test("the agent envelope carries the digest numbers and the paths to reach them", () => {
  // The digest is the one command whose product is a file. Before this
  // envelope existed, `--agent-json` returned `data: {}` and dropped the human
  // progress lines, so an Agent was told `DIGEST_READY` and given no way to
  // find the briefing it had just generated — the weekly/monthly capability
  // was unreachable for exactly the lane that needed it.
  const digest = {
    meta: { period: "week", since: SINCE, until: UNTIL },
    totals: { total: 2, p0: 0, p1: 1, p2: 1, unclassified: 0, sent: 0 },
    topSenders: [{ from_addr: "contact@example.test", total: 2 }],
    actionStats: [{ status: "pending", count: 1, overdue: 0, high_priority: 0 }],
    threadClusters: [],
  };
  const outputs = {
    jsonPath: "/tmp/data/digest-20260901_20260907.json",
    latestPath: "/tmp/data/digest-briefing.json",
    mdPath: "/tmp/obsidian-output/20260907-周报.md",
  };
  const result = digestAgentResult(digest, outputs, digestOptions({ period: "week" }));

  assert.equal(result.status, "ready");
  assert.equal(result.code, "DIGEST_READY");
  assert.equal(result.data.period, "week");
  assert.equal(result.data.since, SINCE);
  assert.equal(result.data.until, UNTIL);
  assert.equal(result.data.totals.total, 2);
  assert.equal(result.data.top_senders.length, 1);
  assert.equal(result.data.action_stats.length, 1);
  assert.deepEqual(result.data.paths, {
    digest_json: outputs.jsonPath,
    digest_latest: outputs.latestPath,
    markdown: outputs.mdPath,
  });
  assert.deepEqual(result.next_action, { code: "REVIEW_DIGEST_MARKDOWN", path: outputs.mdPath });
  assert.equal(result.side_effects.local_write, true);
  assert.equal(result.side_effects.remote_read, false);
});

test("no next_action is offered when the run produced no Markdown to review", () => {
  // `--json-only` and an empty period both legitimately yield `markdown:
  // null`. An instruction the caller cannot follow is worse than none, so the
  // envelope must not advertise a review step that has no artifact.
  const digest = {
    meta: { period: "week", since: SINCE, until: UNTIL },
    totals: { total: 0 },
    topSenders: [],
    actionStats: [],
    threadClusters: [],
  };
  const result = digestAgentResult(digest, {
    jsonPath: "/tmp/data/digest.json",
    latestPath: "/tmp/data/digest-briefing.json",
    mdPath: null,
  }, digestOptions({ period: "week" }));

  assert.equal(result.next_action, null);
  assert.equal(result.data.paths.markdown, null);
});
