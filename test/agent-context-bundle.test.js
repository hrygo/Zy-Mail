import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-context-bundle-suite-"));
process.env.ZYMAIL_HOME = isolatedHome;

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { insertEmail } = await import("./helpers/pipeline-fixtures.js");
const { insertKnowledgeEntry } = await import("./helpers/knowledge-v2-fixtures.js");
const { withoutSqliteExperimentalWarning } = await import("../scripts/test-diagnostics.js");

test.after(() => {
  rmSync(isolatedHome, { recursive: true, force: true });
});

const ROOT = resolve(import.meta.dirname, "..");
const BIN = resolve(ROOT, "bin/zy-mail.js");

function createSeededHome() {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-"));
  const dataDir = join(home, "data");
  const attDir = join(dataDir, "attachments", "email-1");
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, "notes.txt"), "Attachment text sample", "utf8");

  const db = createDatabase(join(dataDir, "mail.db"));
  initSchema(db);

  const e1 = insertEmail(db, {
    message_id: "<bundle-1@example.test>",
    api_mid: "mid-bundle-1",
    subject: "季度预算评审",
    from_name: "Alice",
    from_addr: "alice@example.test",
    to_addr: "me@example.test",
    date: "2026-11-20T09:00:00+08:00",
    text_body: "第一封邮件：预算基线为 100 万。",
    thread_id: "thread-budget-q4",
    direction: "inbound",
  });
  const e2 = insertEmail(db, {
    message_id: "<bundle-2@example.test>",
    api_mid: "mid-bundle-2",
    subject: "Re: 季度预算评审",
    from_name: "Me",
    from_addr: "me@example.test",
    to_addr: "alice@example.test",
    date: "2026-11-20T10:00:00+08:00",
    text_body: "第二封邮件：已收到，请补齐明细 😀。",
    thread_id: "thread-budget-q4",
    direction: "outbound",
  });
  const e3 = insertEmail(db, {
    message_id: "<bundle-3@example.test>",
    api_mid: "mid-bundle-3",
    subject: "Re: 季度预算评审",
    from_name: "Alice",
    from_addr: "alice@example.test",
    to_addr: "me@example.test",
    date: "2026-11-20T11:00:00+08:00",
    text_body: "第三封邮件：" + "甲".repeat(350),
    thread_id: "thread-budget-q4",
    direction: "inbound",
  });
  db.prepare("UPDATE emails SET thread_id = ? WHERE id IN (?, ?, ?)").run("thread-budget-q4", e1, e2, e3);
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = ?").run("mid-bundle-1", e1);
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = ?").run("mid-bundle-2", e2);
  db.prepare("UPDATE emails SET api_mid = ? WHERE id = ?").run("mid-bundle-3", e3);

  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(e1);
  db.prepare(
    "INSERT INTO action_items (email_id, description, deadline, priority, status, version) VALUES (?, '提交预算拆分表', '2026-11-24', 'high', 'pending', 0)",
  ).run(e3);
  db.prepare(
    "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'remote-part-1', 'notes.txt', 'text/plain', 22, 'email-1/notes.txt', 'document')",
  ).run(e1);

  const ctxId = `ctx_${"a".repeat(26)}`;
  const sitId = `sit_${"b".repeat(26)}`;
  const knPublicId = `kn_${"c".repeat(26)}`;
  const knHiddenId = `kn_${"d".repeat(26)}`;
  const now = "2026-11-20T12:00:00.000Z";

  db.prepare(
    "INSERT INTO situations (situation_id, version, title, description, priority, status, created_at, updated_at) VALUES (?, 1, 'Q4 预算', '季度预算跟踪', 'P0', 'active', ?, ?)",
  ).run(sitId, now, now);
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)").run(sitId, e1, now);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run(sitId, "thread-budget-q4", now);

  insertKnowledgeEntry(db, {
    entry_id: knPublicId,
    revision_id: `kr_${"e".repeat(26)}`,
    title: "Q4 预算审批口径",
    claim: "超 50 万须分管领导会签",
    sensitivity: "normal",
    texts: ["Q4 预算审批口径细则"],
    created_at: now,
    updated_at: now,
  });
  insertKnowledgeEntry(db, {
    entry_id: knHiddenId,
    revision_id: `kr_${"f".repeat(26)}`,
    title: "越界机密条目",
    claim: "SECRET_SHOULD_NOT_APPEAR",
    sensitivity: "restricted",
    texts: ["SECRET_SHOULD_NOT_APPEAR"],
    created_at: now,
    updated_at: now,
  });
  db.prepare("UPDATE knowledge_entries SET scope_id = 'foreign_scope' WHERE entry_id = ?").run(knHiddenId);

  db.prepare(
    "INSERT INTO office_contexts (context_id, version, kind, title, summary, status, created_at, updated_at) VALUES (?, 1, 'project', '季度预算', '预算专项项目', 'active', ?, ?)",
  ).run(ctxId, now, now);
  db.prepare("INSERT INTO context_situations (context_id, situation_id, created_at) VALUES (?, ?, ?)").run(ctxId, sitId, now);
  db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)").run(ctxId, knPublicId, now);
  db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)").run(ctxId, knHiddenId, now);

  db.close();
  return { home, e1, e2, e3, ctxId, knPublicId, knHiddenId };
}

function runCli(home, args) {
  return spawnSync(process.execPath, [BIN, ...args, "--agent-json"], {
    cwd: ROOT,
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    encoding: "utf8",
  });
}

test("zy-mail context bundle aggregates email, thread, actions, attachments, and authorized knowledge in one read", () => {
  const fixture = createSeededHome();
  try {
    const res = runCli(fixture.home, ["context", "bundle", "--email", String(fixture.e1), "--max-chars", "220"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(withoutSqliteExperimentalWarning(res.stderr), "");
    const payload = JSON.parse(res.stdout);

    assert.equal(payload.status, "ready");
    assert.equal(payload.code, "CONTEXT_BUNDLE_READY");
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_read, false);

    assert.equal(payload.data.anchor.kind, "email");
    assert.equal(payload.data.focus.id, fixture.e1);
    assert.equal(payload.data.thread_emails.length, 3);
    assert.equal(payload.data.thread_emails[2].body_truncated, true);
    assert.equal(payload.data.thread_emails[2].read_full_command, `zy-mail query show ${fixture.e3} --full --agent-json`);

    assert.equal(payload.data.action_items.length, 1);
    assert.equal(payload.data.action_items[0].description, "提交预算拆分表");

    assert.equal(payload.data.attachments.length, 1);
    assert.equal(payload.data.attachments[0].text_state, "parsed");
    assert.equal(Object.hasOwn(payload.data.attachments[0], "remote_id"), false);
    assert.match(payload.data.attachments[0].read_command, /attachment text --id 1/);

    // Bounded reads still enforce knowledge scope boundaries cleanly.
    const serialized = JSON.stringify(payload.data);
    assert.equal(serialized.includes("SECRET_SHOULD_NOT_APPEAR"), false);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle supports --topic with linked knowledge and --no-attachments / --no-knowledge", () => {
  const fixture = createSeededHome();
  try {
    const byTopic = runCli(fixture.home, ["context", "bundle", "--topic", fixture.ctxId, "--max-emails", "2"]);
    assert.equal(byTopic.status, 0, byTopic.stderr);
    const topicPayload = JSON.parse(byTopic.stdout);

    assert.equal(topicPayload.data.anchor.kind, "topic");
    assert.equal(topicPayload.data.anchor.context_id, fixture.ctxId);
    assert.equal(topicPayload.data.budget_summary.emails_total, 3);
    assert.equal(topicPayload.data.budget_summary.emails_returned, 2);
    assert.equal(topicPayload.data.budget_summary.emails_truncated, true);
    assert.equal(
      topicPayload.data.budget_summary.next_commands.includes(`zy-mail context bundle --topic ${fixture.ctxId} --max-emails 4 --agent-json`),
      true,
    );
    assert.equal(topicPayload.data.related_knowledge.length, 1);
    assert.equal(topicPayload.data.related_knowledge[0].entry_id, fixture.knPublicId);
    assert.equal(topicPayload.data.related_knowledge[0].read_command, "zy-mail knowledge read --input - --agent-json");
    assert.deepEqual(topicPayload.data.related_knowledge[0].read_request, {
      scope_id: "personal",
      items: [{ entry_id: fixture.knPublicId, view: "document" }],
    });
    assert.equal(JSON.stringify(topicPayload.data).includes("SECRET_SHOULD_NOT_APPEAR"), false);

    const lean = runCli(fixture.home, [
      "context",
      "bundle",
      "--thread",
      "thread-budget-q4",
      "--no-attachments",
      "--no-knowledge",
    ]);
    assert.equal(lean.status, 0, lean.stderr);
    const leanPayload = JSON.parse(lean.stdout);
    assert.deepEqual(leanPayload.data.attachments, []);
    assert.deepEqual(leanPayload.data.related_knowledge, []);
    assert.equal(leanPayload.data.budget_summary.include_attachments, false);
    assert.equal(leanPayload.data.budget_summary.include_knowledge, false);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle rejects bad flags before opening SQLite and attaches actionable next_action", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "zymail-context-bundle-empty-"));
  try {
    const cases = [
      ["context", "bundle"],
      ["context", "bundle", "--email", "1", "--thread", "t-1"],
      ["context", "bundle", "--email", "0"],
      ["context", "bundle", "--email", "1", "--unknown-flag"],
      ["context", "bundle", "--email", "1", "--include-attachments", "--no-attachments"],
    ];
    for (const args of cases) {
      const res = runCli(emptyHome, args);
      assert.equal(res.status, 1, args.join(" "));
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.status, "failed");
      assert.equal(payload.retryable, false);
      assert.equal(payload.side_effects.local_read, false);
      assert.equal(payload.next_action?.code, "INSPECT_USAGE");
      assert.equal(payload.next_action?.command, "zy-mail context bundle --help --agent-json");
      assert.equal(existsSync(join(emptyHome, "data")), false);
    }
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test("zy-mail context bundle topic fallback excludes spam, preserves true emails_total, and prefilters >100 citations", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-kw-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);

    const k1 = insertEmail(db, {
      message_id: "<kw-1@example.test>",
      api_mid: "mid-kw-1",
      subject: "供应商对账说明 1",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-18T09:00:00+08:00",
      text_body: "第一批对账说明内容。",
      thread_id: "t-kw-1",
      direction: "inbound",
    });
    const k2 = insertEmail(db, {
      message_id: "<kw-2@example.test>",
      api_mid: "mid-kw-2",
      subject: "供应商对账说明 2",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-19T09:00:00+08:00",
      text_body: "第二批对账说明内容。",
      thread_id: "t-kw-2",
      direction: "inbound",
    });
    const k3 = insertEmail(db, {
      message_id: "<kw-3@example.test>",
      api_mid: "mid-kw-3",
      subject: "供应商对账说明 3",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T09:00:00+08:00",
      text_body: "第三批对账说明内容。",
      thread_id: "t-kw-3",
      direction: "inbound",
    });
    const spamId = insertEmail(db, {
      message_id: "<kw-spam@example.test>",
      api_mid: "mid-kw-spam",
      subject: "供应商对账说明 垃圾广告",
      from_name: "Spammer",
      from_addr: "spam@example.test",
      to_addr: "me@example.test",
      date: "2026-11-21T09:00:00+08:00",
      text_body: "SPAM_SHOULD_BE_EXCLUDED",
      thread_id: "t-kw-spam",
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET api_mid = ? WHERE id = ?").run("mid-kw-3", k3);
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (?, 'spam', 1)").run(spamId);

    const resId = `rs_${"g".repeat(26)}`;
    db.prepare(`
      INSERT INTO workspace_resources
        (resource_id, version, kind, storage_class, media_type, size_bytes, display_name,
         sensitivity, availability, lifecycle_state, created_at, updated_at)
      VALUES (?, 1, 'document', 'missing', 'application/pdf', 128, 'contract.pdf',
              'sensitive', 'missing', 'active', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
    `).run(resId);

    const srcId = `ks_${"1".repeat(26)}`;
    db.prepare(`
      INSERT INTO knowledge_sources
        (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
         resource_id, verification, sensitivity, locator_json, provenance_json, created_by, created_at)
      VALUES (?, ?, 'email', ?, 'v1', ?, 'reference_verified', 'normal', ?, '{}', 'agent:test', '2026-11-01T00:00:00.000Z')
    `).run(srcId, "email:mid-kw-3", `sha256:${"a".repeat(64)}`, resId, JSON.stringify({ api_mid: "mid-kw-3" }));

    const citedEntryId = `kn_${"1".repeat(26)}`;
    const citedRevId = `kr_${"1".repeat(26)}`;
    db.transaction(() => {
      db.prepare(`
        INSERT INTO knowledge_entries
          (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id,
           version, index_version, created_at, updated_at)
        VALUES (?, 'personal', 'analysis', NULL, 'active', 'normal', ?, 1, 0, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
      `).run(citedEntryId, citedRevId);
      db.prepare(`
        INSERT INTO knowledge_revisions
          (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
           document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
        VALUES (?, ?, 1, NULL, 'create', '历史供应商对账规则', '必须保留历史引用召回', ?, ?, ?, ?, ?, 'agent:test', '2026-11-01T00:00:00.000Z')
      `).run(
        citedRevId,
        citedEntryId,
        JSON.stringify({ schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "历史引用正文", citation_ids: [] }] }),
        JSON.stringify([{ id: "cit_1", source_version_id: srcId }]),
        JSON.stringify({ kind: "analysis", sensitivity: "normal", status: "active" }),
        `sha256:${"b".repeat(64)}`,
        `sha256:${"c".repeat(64)}`,
      );
    })();

    // Insert 105 newer unrelated active entries so an unindexed top-100 memory scan would miss citedEntryId.
    for (let i = 0; i < 105; i += 1) {
      const hex = i.toString(16).padStart(4, "0");
      insertKnowledgeEntry(db, {
        entry_id: `kn_${hex}${"2".repeat(22)}`,
        revision_id: `kr_${hex}${"3".repeat(22)}`,
        title: `Noise Entry ${i}`,
        claim: `Noise Claim ${i}`,
        created_at: "2026-11-22T00:00:00.000Z",
        updated_at: `2026-11-22T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }
    // Insert a draft entry linked via context_knowledge (must be hidden by active-only rule),
    // an expired active entry (must be hidden by valid_until), and a merged entry that redirects to an active target.
    const draftCtxId = `ctx_${"h".repeat(26)}`;
    const draftKnId = `kn_${"h".repeat(26)}`;
    const expiredKnId = `kn_${"i".repeat(26)}`;
    const mergedFromKnId = `kn_${"j".repeat(26)}`;
    const mergedTargetKnId = `kn_${"k".repeat(26)}`;
    db.prepare(
      "INSERT INTO office_contexts (context_id, version, kind, title, summary, status, created_at, updated_at) VALUES (?, 1, 'project', '草稿测试上下文', '测试草稿屏蔽', 'active', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')",
    ).run(draftCtxId);
    insertKnowledgeEntry(db, {
      entry_id: draftKnId,
      revision_id: `kr_${"h".repeat(26)}`,
      title: "DRAFT_SHOULD_NOT_APPEAR",
      claim: "DRAFT_SHOULD_NOT_APPEAR",
      status: "draft",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    insertKnowledgeEntry(db, {
      entry_id: expiredKnId,
      revision_id: `kr_${"i".repeat(26)}`,
      title: "EXPIRED_SHOULD_NOT_APPEAR",
      claim: "EXPIRED_SHOULD_NOT_APPEAR",
      status: "active",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    db.prepare("UPDATE knowledge_entries SET valid_until = '2020-01-01T00:00:00.000Z' WHERE entry_id = ?").run(expiredKnId);
    insertKnowledgeEntry(db, {
      entry_id: mergedTargetKnId,
      revision_id: `kr_${"k".repeat(26)}`,
      title: "合并后有效结论",
      claim: "MERGED_TARGET_ACTIVE_CLAIM",
      status: "active",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    insertKnowledgeEntry(db, {
      entry_id: mergedFromKnId,
      revision_id: `kr_${"j".repeat(26)}`,
      title: "旧合并源",
      claim: "OLD_MERGED_SOURCE",
      status: "active",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    db.prepare("UPDATE knowledge_entries SET status = 'merged', merged_into_id = ? WHERE entry_id = ?").run(mergedTargetKnId, mergedFromKnId);
    db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')").run(draftCtxId, draftKnId);
    db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')").run(draftCtxId, expiredKnId);
    db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')").run(draftCtxId, mergedFromKnId);

    db.close();

    assert.ok(k1 < k2 && k2 < k3);
    const res = runCli(home, ["context", "bundle", "--topic", "供应商对账说明", "--max-emails", "2"]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    assert.equal(payload.data.budget_summary.emails_total, 3);
    assert.equal(payload.data.budget_summary.emails_returned, 2);
    assert.equal(payload.data.budget_summary.emails_truncated, true);
    assert.equal(payload.data.budget_summary.next_commands.includes("zy-mail query search --agent-json"), true);
    assert.equal(payload.data.budget_summary.next_commands.some((cmd) => cmd.startsWith("zy-mail query thread")), false);
    assert.equal(JSON.stringify(payload.data).includes("SPAM_SHOULD_BE_EXCLUDED"), false);

    const cited = payload.data.related_knowledge.find((item) => item.entry_id === citedEntryId);
    assert.ok(cited);
    assert.equal(cited.sensitivity, "sensitive");
    assert.equal(cited.read_command, "zy-mail knowledge read --input - --agent-json");

    // Non-truncated keyword fallback skips extra COUNT(*) and stays exact
    const nonTruncated = runCli(home, ["context", "bundle", "--topic", "供应商对账说明", "--max-emails", "5"]);
    assert.equal(nonTruncated.status, 0, nonTruncated.stderr);
    const nonTruncPayload = JSON.parse(nonTruncated.stdout);
    assert.equal(nonTruncPayload.data.budget_summary.emails_total, 3);
    assert.equal(nonTruncPayload.data.budget_summary.emails_returned, 3);
    assert.equal(nonTruncPayload.data.budget_summary.emails_truncated, false);

    // Draft & expired knowledge entries stay excluded, while merged entry resolves to its active target
    const draftCtxRes = runCli(home, ["context", "bundle", "--topic", draftCtxId]);
    assert.equal(draftCtxRes.status, 0, draftCtxRes.stderr);
    const draftCtxPayload = JSON.parse(draftCtxRes.stdout);
    assert.deepEqual(draftCtxPayload.data.related_knowledge.map((k) => k.entry_id), [mergedTargetKnId]);
    assert.equal(JSON.stringify(draftCtxPayload.data).includes("DRAFT_SHOULD_NOT_APPEAR"), false);
    assert.equal(JSON.stringify(draftCtxPayload.data).includes("EXPIRED_SHOULD_NOT_APPEAR"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 eliminates focus body duplication and emits preprocessed summary", () => {
  const fixture = createSeededHome();
  try {
    const res = runCli(fixture.home, ["context", "bundle", "--email", String(fixture.e1)]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    assert.equal(payload.data.schema_version, 2);
    assert.equal(payload.data.focus_email_id, fixture.e1);
    assert.equal(payload.data.focus.id, fixture.e1);
    assert.equal(payload.data.focus.in_thread_emails, true);
    assert.equal(Object.hasOwn(payload.data.focus, "body"), false);

    // Focus body appears exactly once in the serialized bundle (inside thread_emails only).
    const serialized = JSON.stringify(payload.data);
    const occurrences = serialized.split("第一封邮件：预算基线为 100 万。").length - 1;
    assert.equal(occurrences, 1);

    // Deterministic preprocessed summary layer.
    const pre = payload.data.preprocessed;
    assert.equal(pre.reply_state.has_outbound, true);
    assert.equal(pre.reply_state.awaiting_reply, true);
    assert.equal(pre.reply_state.inbound_count, 2);
    assert.equal(pre.reply_state.outbound_count, 1);
    assert.equal(pre.reply_state.latest_email_id, fixture.e3);
    assert.equal(pre.action_summary.total, 1);
    assert.equal(pre.action_summary.pending, 1);
    assert.equal(pre.action_summary.high_priority_pending, 1);
    assert.equal(pre.action_summary.nearest_deadline, "2026-11-24");
    assert.equal(pre.attachment_triage.total, 1);
    assert.equal(pre.attachment_triage.parsed, 1);
    assert.equal(pre.attachment_triage.local_parse_ready, 0);
    assert.equal(pre.thread_resolution, "thread_id");
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 strips quoted reply history while keeping incremental text and pointers", async () => {
  const { stripQuotedHistory } = await import("../src/services/agent-context-bundle.js");

  const cnQuote = stripQuotedHistory("同意按新方案推进，请于 2026-12-05 前提交。\n\n------------------ 原始邮件 ------------------\n发件人: Alice\n历史引用内容");
  assert.equal(cnQuote.quotes_stripped, true);
  assert.equal(cnQuote.text, "同意按新方案推进，请于 2026-12-05 前提交。");

  const enQuote = stripQuotedHistory("Looks good to me.\n\nOn Thu, Nov 20, 2026 at 9:00 AM Alice <alice@example.test> wrote:\n> Old quoted body line 1\n> Old quoted body line 2");
  assert.equal(enQuote.quotes_stripped, true);
  assert.equal(enQuote.text, "Looks good to me.");

  const arrowQuote = stripQuotedHistory("收到，明天核对。\n\n> 第一行引用\n> 第二行引用\n> 第三行引用");
  assert.equal(arrowQuote.quotes_stripped, true);
  assert.equal(arrowQuote.text, "收到，明天核对。");

  // Pure forward with no preamble must not be wiped to empty.
  const pureForward = stripQuotedHistory("-----Original Message-----\nFrom: Alice\nImportant forwarded body");
  assert.equal(pureForward.quotes_stripped, false);
  assert.match(pureForward.text, /Important forwarded body/);

  // End-to-end CLI verification: quoted history does not crowd out incremental text.
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-quote-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);
    const q1 = insertEmail(db, {
      message_id: "<q-1@example.test>",
      subject: "接口联调计划",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T09:00:00+08:00",
      text_body: "请在 2026年11月25日前反馈接口清单。",
      thread_id: "thread-quote-1",
      direction: "inbound",
    });
    const q2 = insertEmail(db, {
      message_id: "<q-2@example.test>",
      subject: "Re: 接口联调计划",
      from_name: "Bob",
      from_addr: "bob@example.test",
      to_addr: "me@example.test",
      cc_addr: "alice@example.test",
      date: "2026-11-20T11:00:00+08:00",
      text_body: "补充：截止日期：2026-11-28，联调环境已就绪。\n\n在 2026年11月20日 09:00，Alice 写道：\n> " + "旧内容".repeat(400),
      thread_id: "thread-quote-1",
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET thread_id = ? WHERE id IN (?, ?)").run("thread-quote-1", q1, q2);
    db.close();

    const res = runCli(home, ["context", "bundle", "--email", String(q2)]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    const second = payload.data.thread_emails.find((e) => e.id === q2);
    assert.equal(second.quotes_stripped, true);
    assert.equal(second.body, "补充：截止日期：2026-11-28，联调环境已就绪。");
    assert.ok(second.original_body_chars > second.body_chars);
    assert.equal(second.read_full_command, `zy-mail query show ${q2} --full --agent-json`);

    // Conflicting deadlines across the thread are flagged deterministically.
    assert.equal(payload.data.preprocessed.deadline_conflict, true);
    assert.equal(payload.data.preprocessed.deadline_signals.length, 2);
    assert.equal(payload.data.preprocessed.deadline_signals.every((s) => s.conflict_candidate), true);
    assert.deepEqual(payload.data.preprocessed.participants.focus_cc, ["alice@example.test"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 bridges missing thread_id siblings by normalized subject and excludes spam/stale", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-bridge-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);

    const b1 = insertEmail(db, {
      message_id: "<bridge-1@example.test>",
      subject: "项目验收方案评审",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-18T09:00:00+08:00",
      text_body: "附上初版验收方案。",
      thread_id: null,
      direction: "inbound",
    });
    const b2 = insertEmail(db, {
      message_id: "<bridge-2@example.test>",
      subject: "Re: 项目验收方案评审",
      from_name: "Me",
      from_addr: "me@example.test",
      to_addr: "alice@example.test",
      date: "2026-11-19T10:00:00+08:00",
      text_body: "已审阅，建议补充压测指标。",
      thread_id: null,
      direction: "outbound",
    });
    const b3 = insertEmail(db, {
      message_id: "<bridge-3@example.test>",
      subject: "回复：Fwd: 项目验收方案评审",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T11:00:00+08:00",
      text_body: "已补充压测指标，请复核。",
      thread_id: "isolated-thread-b3",
      direction: "inbound",
    });
    const spamSibling = insertEmail(db, {
      message_id: "<bridge-spam@example.test>",
      subject: "Re: 项目验收方案评审",
      from_name: "Spammer",
      from_addr: "spam@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T12:00:00+08:00",
      text_body: "SPAM_BRIDGE_EXCLUDED",
      thread_id: null,
      direction: "inbound",
    });
    const staleSibling = insertEmail(db, {
      message_id: "<bridge-stale@example.test>",
      subject: "Re: 项目验收方案评审",
      from_name: "Old",
      from_addr: "old@example.test",
      to_addr: "me@example.test",
      date: "2026-01-01T09:00:00+08:00",
      text_body: "STALE_BRIDGE_EXCLUDED",
      thread_id: null,
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET thread_id = NULL WHERE id IN (?, ?, ?, ?)").run(b1, b2, spamSibling, staleSibling);
    db.prepare("UPDATE emails SET thread_id = 'isolated-thread-b3' WHERE id = ?").run(b3);
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (?, 'spam', 1)").run(spamSibling);
    db.close();

    const res = runCli(home, ["context", "bundle", "--email", String(b3)]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    assert.equal(payload.data.anchor.subject_bridged, true);
    assert.equal(payload.data.anchor.bridged_count, 2);
    assert.deepEqual(payload.data.anchor.bridged_email_ids, [b1, b2]);
    assert.equal(payload.data.preprocessed.thread_resolution, "subject_bridged");
    assert.deepEqual(payload.data.thread_emails.map((e) => e.id), [b1, b2, b3]);
    assert.equal(payload.data.thread_emails[0].match_source, "subject_bridged");
    assert.equal(payload.data.thread_emails[1].match_source, "subject_bridged");
    assert.equal(payload.data.thread_emails[2].match_source, "thread_id");
    assert.equal(JSON.stringify(payload.data).includes("SPAM_BRIDGE_EXCLUDED"), false);
    assert.equal(JSON.stringify(payload.data).includes("STALE_BRIDGE_EXCLUDED"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 guides --local-parse for raw_only parseable attachments and flags unreadable ones", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-att-"));
  const dataDir = join(home, "data");
  const attDir = join(dataDir, "attachments", "email-raw");
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, "contract.pdf"), Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"));
  writeFileSync(join(attDir, "scan.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  writeFileSync(join(attDir, "summary.txt"), "Extracted summary text", "utf8");

  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);
    const e1 = insertEmail(db, {
      message_id: "<att-1@example.test>",
      subject: "合同附件审阅",
      from_name: "Legal",
      from_addr: "legal@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T09:00:00+08:00",
      text_body: "请查收合同与扫描件。",
      thread_id: "thread-att-1",
      direction: "inbound",
    });
    const pdfAttId = Number(db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'r-pdf', 'contract.pdf', 'application/pdf', 28, 'email-raw/contract.pdf', 'pdf')",
    ).run(e1).lastInsertRowid);
    const pngAttId = Number(db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'r-png', 'scan.png', 'image/png', 10, 'email-raw/scan.png', 'image')",
    ).run(e1).lastInsertRowid);
    const txtAttId = Number(db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'r-txt', 'summary.txt', 'text/plain', 22, 'email-raw/summary.txt', 'document')",
    ).run(e1).lastInsertRowid);
    db.close();

    const res = runCli(home, ["context", "bundle", "--email", String(e1)]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    const pdfAtt = payload.data.attachments.find((a) => a.attachment_id === pdfAttId);
    const pngAtt = payload.data.attachments.find((a) => a.attachment_id === pngAttId);
    const txtAtt = payload.data.attachments.find((a) => a.attachment_id === txtAttId);

    assert.equal(pdfAtt.text_state, "raw_only");
    assert.equal(pdfAtt.read_mode, "pdf");
    assert.equal(pdfAtt.readable, true);
    assert.equal(pdfAtt.requires_local_parse, true);
    assert.equal(pdfAtt.read_command, `zy-mail attachment text --id ${pdfAttId} --local-parse --agent-json`);

    assert.equal(pngAtt.text_state, "raw_only");
    assert.equal(pngAtt.read_mode, "ocr_required");
    assert.equal(pngAtt.readable, false);
    assert.equal(pngAtt.requires_local_parse, false);
    assert.equal(pngAtt.read_command, null);

    assert.equal(txtAtt.text_state, "parsed");
    assert.equal(txtAtt.readable, true);
    assert.equal(txtAtt.requires_local_parse, false);
    assert.equal(txtAtt.read_command, `zy-mail attachment text --id ${txtAttId} --agent-json`);

    assert.equal(
      payload.data.budget_summary.next_commands.includes(`zy-mail attachment text --id ${pdfAttId} --local-parse --agent-json`),
      true,
    );
    assert.deepEqual(payload.data.preprocessed.attachment_triage, {
      total: 3,
      parsed: 1,
      local_parse_ready: 1,
      unreadable: 1,
      readable_ids: [pdfAttId, txtAttId],
      local_parse_ids: [pdfAttId],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 enforces --max-bytes budget with prioritized degradation", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-bytes-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);
    const ids = [];
    for (let i = 1; i <= 6; i += 1) {
      const id = insertEmail(db, {
        message_id: `<bytes-${i}@example.test>`,
        subject: i === 1 ? "长线程压测主题" : "Re: 长线程压测主题",
        from_name: `User${i}`,
        from_addr: `user${i}@example.test`,
        to_addr: "me@example.test",
        date: `2026-11-20T0${i}:00:00+08:00`,
        text_body: `第${i}封长邮件正文：` + "数".repeat(2200),
        thread_id: "thread-bytes-heavy",
        direction: i % 2 === 0 ? "outbound" : "inbound",
      });
      ids.push(id);
    }
    db.prepare(`UPDATE emails SET thread_id = 'thread-bytes-heavy' WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
    db.close();

    const focusId = ids[ids.length - 1];
    const res = runCli(home, ["context", "bundle", "--email", String(focusId), "--max-bytes", "4096"]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    const actualUtf8Bytes = Buffer.byteLength(JSON.stringify(payload.data), "utf8");
    assert.ok(actualUtf8Bytes <= 4096, `expected <= 4096 bytes, got ${actualUtf8Bytes}`);
    assert.equal(payload.data.budget_summary.max_bytes, 4096);
    assert.equal(payload.data.budget_summary.actual_bytes, actualUtf8Bytes);
    assert.equal(payload.data.budget_summary.bytes_truncated, true);
    assert.ok(payload.data.budget_summary.degradations.length > 0);
    assert.ok(payload.data.thread_emails.some((e) => e.id === focusId));
    assert.equal(payload.data.focus_email_id, focusId);
    assert.equal(Object.hasOwn(payload.data.focus, "body"), false);

    // Out-of-range --max-bytes fails fast before opening SQLite.
    const invalidRes = runCli(home, ["context", "bundle", "--email", String(focusId), "--max-bytes", "512"]);
    assert.equal(invalidRes.status, 1);
    const invalidPayload = JSON.parse(invalidRes.stdout);
    assert.equal(invalidPayload.code, "CONTEXT_BUNDLE_LIMIT_INVALID");
    assert.equal(invalidPayload.side_effects.local_read, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 avoids false deadline conflicts, preserves single-email forwards, bridges --thread, and enforces 2048B metadata degradation", async () => {
  const { stripQuotedHistory } = await import("../src/services/agent-context-bundle.js");

  // Single-email forward with >= 20-char cover note must keep forwarded content when stripForwarded=false.
  const longPreambleForward = "请帮忙核对下面转发的供应商报价单和交期，明天中午回复确认。\n\n---------- Forwarded message ----------\nFrom: Alice <alice@example.test>\nDate: 2026-11-20\nSubject: 报价\n总价 50 万元，请审批。";
  const preserved = stripQuotedHistory(longPreambleForward, { stripForwarded: false });
  assert.equal(preserved.quotes_stripped, false);
  assert.match(preserved.text, /总价 50 万元/);

  // Outlook horizontal rule with a non-blank spacer line before 发件人:/From: must still strip cleanly.
  const outlookWithSpacer = "同意按此执行。\n\n__________\n[历史邮件分隔]\n发件人: Alice <alice@example.test>\n发送时间: 2026-11-20\n旧历史正文";
  const strippedOutlook = stripQuotedHistory(outlookWithSpacer);
  assert.equal(strippedOutlook.quotes_stripped, true);
  assert.equal(strippedOutlook.text, "同意按此执行。");

  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-edge-"));
  const dataDir = join(home, "data");
  const attDir = join(dataDir, "attachments", "edge");
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, "spec.txt"), "Spec text", "utf8");
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);

    // 1. Single full-date Chinese deadline ("之前", time suffix, yearless action_item deadline) + version number (v2.10提交) must not trigger false conflict.
    const d1 = insertEmail(db, {
      message_id: "<dl-1@example.test>",
      subject: "单截止日期核验",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-04-10T09:00:00+08:00",
      text_body: "请在2026-04-20之前提交，或于2026-04-20 18:00前提交，附 v2.10提交说明。",
      thread_id: "thread-single-dl",
      direction: "inbound",
    });
    const d2 = insertEmail(db, {
      message_id: "<dl-2@example.test>",
      subject: "Re: 单截止日期核验",
      from_name: "Bob",
      from_addr: "bob@example.test",
      to_addr: "me@example.test",
      date: "2026-04-11T09:00:00+08:00",
      text_body: "收到，4月20日之前反馈。",
      thread_id: "thread-single-dl",
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET thread_id = 'thread-single-dl' WHERE id IN (?, ?)").run(d1, d2);
    db.prepare(
      "INSERT INTO action_items (email_id, description, deadline, priority, status, version) VALUES (?, '提交评审稿', '4月20日', 'high', 'pending', 0)",
    ).run(d1);

    // 2. Single-email forward with >= 20-char cover note via CLI.
    const fwdId = insertEmail(db, {
      message_id: "<fwd-1@example.test>",
      subject: "Fwd: 供应商报价核对",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T09:00:00+08:00",
      text_body: longPreambleForward,
      thread_id: "thread-fwd-only",
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET thread_id = 'thread-fwd-only' WHERE id = ?").run(fwdId);

    // 3. --thread subject bridging.
    const tb1 = insertEmail(db, {
      message_id: "<tb-1@example.test>",
      subject: "年度审计材料清单",
      from_name: "Audit",
      from_addr: "audit@example.test",
      to_addr: "me@example.test",
      date: "2026-11-18T09:00:00+08:00",
      text_body: "第一批审计清单。",
      thread_id: null,
      direction: "inbound",
    });
    const tb2 = insertEmail(db, {
      message_id: "<tb-2@example.test>",
      subject: "Re: 年度审计材料清单",
      from_name: "Me",
      from_addr: "me@example.test",
      to_addr: "audit@example.test",
      date: "2026-11-19T10:00:00+08:00",
      text_body: "已补齐。",
      thread_id: "isolated-thread-tb2",
      direction: "outbound",
    });
    db.prepare("UPDATE emails SET thread_id = NULL WHERE id = ?").run(tb1);
    db.prepare("UPDATE emails SET thread_id = 'isolated-thread-tb2' WHERE id = ?").run(tb2);

    // 4. Heavy thread with attachments, action_items, >5 participants, and tight --max-bytes 2048.
    const heavyIds = [];
    for (let i = 1; i <= 6; i += 1) {
      const id = insertEmail(db, {
        message_id: `<heavy-${i}@example.test>`,
        subject: i === 1 ? "极限预算压测" : "Re: 极限预算压测",
        from_name: `Sender${i}`,
        from_addr: `sender${i}@example.test`,
        to_addr: "r1@example.test, r2@example.test, r3@example.test, r4@example.test, r5@example.test, r6@example.test",
        date: `2026-11-20T0${i}:00:00+08:00`,
        text_body: `第${i}封正文：` + "甲".repeat(500),
        thread_id: "thread-heavy-2048",
        direction: i % 2 === 0 ? "outbound" : "inbound",
      });
      heavyIds.push(id);
      db.prepare(
        "INSERT INTO action_items (email_id, description, deadline, priority, status, version) VALUES (?, ?, '2026-11-30', 'high', 'pending', 0)",
      ).run(id, `待办事项 ${i}：核对预算明细`);
      db.prepare(
        "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category, content_summary) VALUES (?, ?, ?, 'text/plain', 9, 'edge/spec.txt', 'document', ?)",
      ).run(id, `r-heavy-${i}`, `spec-${i}.txt`, "附件摘要".repeat(30));
    }
    db.prepare(`UPDATE emails SET thread_id = 'thread-heavy-2048' WHERE id IN (${heavyIds.map(() => "?").join(",")})`).run(...heavyIds);
    db.close();

    // Verify 1: Single full-date Chinese deadline ("之前", time, yearless action deadline) has no false conflict.
    const dlRes = runCli(home, ["context", "bundle", "--email", String(d2)]);
    assert.equal(dlRes.status, 0, dlRes.stderr);
    const dlPayload = JSON.parse(dlRes.stdout);
    assert.equal(dlPayload.data.preprocessed.deadline_conflict, false);
    assert.equal(dlPayload.data.preprocessed.deadline_signals.length, 2);
    assert.deepEqual(dlPayload.data.preprocessed.deadline_signals.find((s) => s.email_id === d1).dates, ["2026-04-20"]);
    assert.deepEqual(dlPayload.data.preprocessed.deadline_signals.find((s) => s.email_id === d2).dates, ["04-20"]);

    // Verify 2: Single-email forward preserved end-to-end.
    const fwdRes = runCli(home, ["context", "bundle", "--email", String(fwdId)]);
    assert.equal(fwdRes.status, 0, fwdRes.stderr);
    const fwdPayload = JSON.parse(fwdRes.stdout);
    assert.equal(fwdPayload.data.thread_emails[0].quotes_stripped, false);
    assert.match(fwdPayload.data.thread_emails[0].body, /总价 50 万元/);

    // Verify 3: --thread subject bridging.
    const tbRes = runCli(home, ["context", "bundle", "--thread", "isolated-thread-tb2"]);
    assert.equal(tbRes.status, 0, tbRes.stderr);
    const tbPayload = JSON.parse(tbRes.stdout);
    assert.equal(tbPayload.data.anchor.kind, "thread");
    assert.equal(tbPayload.data.anchor.subject_bridged, true);
    assert.deepEqual(tbPayload.data.anchor.bridged_email_ids, [tb1]);
    assert.equal(tbPayload.data.preprocessed.thread_resolution, "subject_bridged");

    // Verify 4a: Tight 3500-byte budget triggers Stage 2/3/4 degradations, prunes dropped deadline_signals, and omits budget_exceeded.
    const focusHeavyId = heavyIds[heavyIds.length - 1];
    const tightRes = runCli(home, ["context", "bundle", "--email", String(focusHeavyId), "--max-bytes", "3500"]);
    assert.equal(tightRes.status, 0, tightRes.stderr);
    const tightPayload = JSON.parse(tightRes.stdout);
    const actualUtf8Bytes = Buffer.byteLength(JSON.stringify(tightPayload.data), "utf8");
    assert.equal(tightPayload.data.budget_summary.actual_bytes, actualUtf8Bytes);
    assert.ok(actualUtf8Bytes <= 3500, `expected <= 3500 bytes, got ${actualUtf8Bytes}`);
    assert.equal(Object.hasOwn(tightPayload.data.budget_summary, "budget_exceeded"), false);
    assert.equal(tightPayload.data.budget_summary.bytes_truncated, true);
    assert.ok(tightPayload.data.budget_summary.degradations.includes("folded_attachment_metadata"));
    assert.ok(tightPayload.data.budget_summary.degradations.includes("folded_participants"));
    assert.ok(tightPayload.data.budget_summary.degradations.includes("dropped_history_emails"));
    assert.ok(tightPayload.data.budget_summary.degradations.includes("pruned_dropped_email_metadata"));
    assert.ok(tightPayload.data.budget_summary.degradations.includes("trimmed_focus_body"));
    const keptEmailIds = new Set(tightPayload.data.thread_emails.map((e) => e.id));
    assert.ok(tightPayload.data.preprocessed.deadline_signals.every((s) => keptEmailIds.has(s.email_id)));
    const focusInThread = tightPayload.data.thread_emails.find((e) => e.id === focusHeavyId);
    assert.ok(focusInThread);
    assert.equal(tightPayload.data.focus.body_chars, focusInThread.body_chars);
    assert.equal(tightPayload.data.focus.body_truncated, focusInThread.body_truncated);

    // Verify 4b: When even the minimal skeleton exceeds 2048B, budget_exceeded is explicitly flagged true.
    const floorRes = runCli(home, ["context", "bundle", "--email", String(focusHeavyId), "--max-bytes", "2048"]);
    assert.equal(floorRes.status, 0, floorRes.stderr);
    const floorPayload = JSON.parse(floorRes.stdout);
    const floorBytes = Buffer.byteLength(JSON.stringify(floorPayload.data), "utf8");
    assert.equal(floorPayload.data.budget_summary.actual_bytes, floorBytes);
    assert.ok(floorBytes > 2048);
    assert.equal(floorPayload.data.budget_summary.budget_exceeded, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("zy-mail context bundle v2 Stage 5 trims secondary lists in priority order (unreadable attachments and non-pending actions first)", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-context-bundle-stage5-"));
  const dataDir = join(home, "data");
  const attDir = join(dataDir, "attachments", "s5");
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, "readable-spec.txt"), "Readable spec text", "utf8");
  writeFileSync(join(attDir, "unreadable-scan.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  try {
    const db = createDatabase(join(dataDir, "mail.db"));
    initSchema(db);

    const e1 = insertEmail(db, {
      message_id: "<s5-1@example.test>",
      api_mid: "mid-s5-1",
      subject: "Stage 5 预算优先级测试",
      from_name: "Alice",
      from_addr: "alice@example.test",
      to_addr: "me@example.test",
      date: "2026-11-20T09:00:00+08:00",
      text_body: "请在2026-12-15之前提交预算终稿。",
      thread_id: "thread-s5-single",
      direction: "inbound",
    });
    db.prepare("UPDATE emails SET api_mid = 'mid-s5-1', thread_id = 'thread-s5-single' WHERE id = ?").run(e1);

    // 1 unreadable attachment + 1 readable attachment (unreadable must be dropped first).
    const unreadableAttId = Number(db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'r-s5-png', ?, 'image/png', 10, 's5/unreadable-scan.png', 'image')",
    ).run(e1, `unreadable-scan-${"u".repeat(90)}.png`).lastInsertRowid);
    const readableAttId = Number(db.prepare(
      "INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, category) VALUES (?, 'r-s5-txt', ?, 'text/plain', 18, 's5/readable-spec.txt', 'document')",
    ).run(e1, `readable-spec-${"r".repeat(90)}.txt`).lastInsertRowid);

    // 1 done action item + 1 pending action item (done must be dropped before pending).
    const doneActId = Number(db.prepare(
      "INSERT INTO action_items (email_id, description, deadline, priority, status, version) VALUES (?, ?, '2026-12-10', 'normal', 'done', 0)",
    ).run(e1, `已完成事项：${"完".repeat(140)}`).lastInsertRowid);
    const pendingActId = Number(db.prepare(
      "INSERT INTO action_items (email_id, description, deadline, priority, status, version) VALUES (?, ?, '2026-12-15', 'high', 'pending', 0)",
    ).run(e1, `待办事项：${"待".repeat(80)}`).lastInsertRowid);

    // 1 linked knowledge entry via cited email source.
    const srcId = `ks_${"9".repeat(26)}`;
    db.prepare(`
      INSERT INTO knowledge_sources
        (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
         resource_id, verification, sensitivity, locator_json, provenance_json, created_by, created_at)
      VALUES (?, ?, 'email', ?, 'v1', NULL, 'reference_verified', 'normal', ?, '{}', 'agent:test', '2026-11-20T00:00:00.000Z')
    `).run(srcId, "email:mid-s5-1", `sha256:${"9".repeat(64)}`, JSON.stringify({ api_mid: "mid-s5-1" }));

    const knId = `kn_${"9".repeat(26)}`;
    const krId = `kr_${"9".repeat(26)}`;
    db.transaction(() => {
      db.prepare(`
        INSERT INTO knowledge_entries
          (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id,
           version, index_version, created_at, updated_at)
        VALUES (?, 'personal', 'analysis', NULL, 'active', 'normal', ?, 1, 0, '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')
      `).run(knId, krId);
      db.prepare(`
        INSERT INTO knowledge_revisions
          (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
           document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
        VALUES (?, ?, 1, NULL, 'create', 'Stage 5 关联知识', ?, ?, ?, ?, ?, ?, 'agent:test', '2026-11-20T00:00:00.000Z')
      `).run(
        krId,
        knId,
        "知识结论摘要".repeat(20),
        JSON.stringify({ schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "正文", citation_ids: [] }] }),
        JSON.stringify([{ id: "cit_1", source_version_id: srcId }]),
        JSON.stringify({ kind: "analysis", sensitivity: "normal", status: "active" }),
        `sha256:${"8".repeat(64)}`,
        `sha256:${"7".repeat(64)}`,
      );
    })();
    db.close();

    // Measure full bundle size first, then test progressive Stage 5 budgets.
    const fullRes = runCli(home, ["context", "bundle", "--email", String(e1)]);
    assert.equal(fullRes.status, 0, fullRes.stderr);
    const fullPayload = JSON.parse(fullRes.stdout);
    assert.equal(fullPayload.data.related_knowledge.length, 1);
    assert.equal(fullPayload.data.attachments.length, 2);
    assert.equal(fullPayload.data.action_items.length, 2);

    // Compute deterministic mid-budgets from the actual serialized skeleton so Stage 5 order is verified cleanly.
    const compactAtt = (att) => {
      const { content_summary: _cs, local_path: _lp, file_sha256: _sha, ...rest } = att;
      return rest;
    };
    const readableAtt = fullPayload.data.attachments.find((a) => a.attachment_id === readableAttId);
    const pendingAct = fullPayload.data.action_items.find((a) => a.id === pendingActId);
    const strippedThread = fullPayload.data.thread_emails.map((e) => ({ ...e, body: "", body_chars: 0, body_truncated: true }));

    // Budget sized to hold 1 compact attachment (must drop knowledge + unreadable PNG, keep readable TXT).
    const oneAttSkeletonBytes = Buffer.byteLength(JSON.stringify({
      ...fullPayload.data,
      thread_emails: strippedThread,
      related_knowledge: [],
      attachments: [compactAtt(readableAtt)],
    }), "utf8") + 260;
    const attOrderRes = runCli(home, ["context", "bundle", "--email", String(e1), "--max-bytes", String(Math.max(2048, oneAttSkeletonBytes))]);
    assert.equal(attOrderRes.status, 0, attOrderRes.stderr);
    const attOrderPayload = JSON.parse(attOrderRes.stdout);
    assert.ok(attOrderPayload.data.budget_summary.degradations.includes("trimmed_knowledge"));
    assert.ok(attOrderPayload.data.budget_summary.degradations.includes("trimmed_attachments"));
    assert.deepEqual(attOrderPayload.data.attachments.map((a) => a.attachment_id), [readableAttId]);
    assert.equal(attOrderPayload.data.attachments.some((a) => a.attachment_id === unreadableAttId), false);

    // Budget sized to hold 0 attachments + 1 action item (must drop done, keep pending).
    const oneActSkeletonBytes = Buffer.byteLength(JSON.stringify({
      ...fullPayload.data,
      thread_emails: strippedThread,
      related_knowledge: [],
      attachments: [],
      action_items: [pendingAct],
    }), "utf8") + 280;
    const actOrderRes = runCli(home, ["context", "bundle", "--email", String(e1), "--max-bytes", String(Math.max(2048, oneActSkeletonBytes))]);
    assert.equal(actOrderRes.status, 0, actOrderRes.stderr);
    const actOrderPayload = JSON.parse(actOrderRes.stdout);
    assert.ok(actOrderPayload.data.budget_summary.degradations.includes("trimmed_action_items"));
    assert.deepEqual(actOrderPayload.data.action_items.map((a) => a.id), [pendingActId]);
    assert.equal(actOrderPayload.data.action_items.some((a) => a.id === doneActId), false);

    // Minimum 2048B budget exhausts all 4 Stage 5 categories including deadline_signals.
    const minRes = runCli(home, ["context", "bundle", "--email", String(e1), "--max-bytes", "2048"]);
    assert.equal(minRes.status, 0, minRes.stderr);
    const minPayload = JSON.parse(minRes.stdout);
    assert.ok(minPayload.data.budget_summary.degradations.includes("trimmed_knowledge"));
    assert.ok(minPayload.data.budget_summary.degradations.includes("trimmed_attachments"));
    assert.ok(minPayload.data.budget_summary.degradations.includes("trimmed_action_items"));
    assert.ok(minPayload.data.budget_summary.degradations.includes("trimmed_deadline_signals"));
    assert.deepEqual(minPayload.data.related_knowledge, []);
    assert.deepEqual(minPayload.data.attachments, []);
    assert.deepEqual(minPayload.data.action_items, []);
    assert.deepEqual(minPayload.data.preprocessed.deadline_signals, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
