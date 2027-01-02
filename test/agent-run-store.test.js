import "./helpers/agent-test-env.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { createDatabase } from "../src/db/driver.js";
import {
  SCHEMA_V2_TABLE_COUNT,
  createSchemaV2,
  verifySchemaV2,
} from "../src/db/schema-v2.js";
import {
  AGENT_HANDOFF_RUNTIME_SQL,
  agentHandoffRuntimeMigration,
  verifyAgentHandoffRuntime,
} from "../src/db/migrations/agent-handoff-runtime.js";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import {
  runV2Migrations,
  targetSchemaIdentity,
  v2MigrationDefinitions,
  v2MigrationState,
} from "../src/upgrade/v2.js";
import {
  ENDPOINT_CREATE_MESSAGE,
  ENDPOINT_CREATE_RUN,
  PROVIDER_PRIORITY,
  RunStore,
  computeRequestFingerprint,
  createRunStore,
  decodeRunCursor,
  encodeRunCursor,
} from "../src/adapters/sidecar/services/agent-runtime/run-store.js";

function seedEmail(db, { subject = "Test Email", threadId = null, messageId = null } = {}) {
  const res = db.prepare(`
    INSERT INTO emails (message_id, subject, from_addr, to_addr, date, text_body, thread_id)
    VALUES (?, ?, 'alice@example.com', 'bob@example.com', '2027-01-01T08:00:00.000Z', 'Hello', ?)
  `).run(messageId ?? `msg_${Math.random().toString(36).slice(2)}@example.com`, subject, threadId);
  return Number(res.lastInsertRowid);
}

function seedAttachment(db, emailId, filename = "report.pdf") {
  const res = db.prepare(`
    INSERT INTO attachments (email_id, filename, mime_type, size)
    VALUES (?, ?, 'application/pdf', 1024)
  `).run(emailId, filename);
  return Number(res.lastInsertRowid);
}

function seedDraft(db, draftId, status = "draft") {
  const ts = "2027-01-01T08:00:00.000Z";
  db.prepare(`
    INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
    VALUES (?, 1, ?, ?, ?)
  `).run(draftId, status, ts, ts);
}

function seedTodo(db, emailId, description = "Follow up") {
  const res = db.prepare(`
    INSERT INTO action_items (email_id, description, status)
    VALUES (?, ?, 'pending')
  `).run(emailId, description);
  return Number(res.lastInsertRowid);
}

describe("Schema Epoch 2 v2-006-agent-handoff-runtime & RunStore", () => {
  let ctx;
  let store;

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
    store = createRunStore({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
    });
  });

  afterEach(async () => {
    store.clearMarkdownFlushes();
    await ctx.cleanup();
  });

  describe("Schema Epoch 2 migration", () => {
    it("registers v2-006 with immutable checksum, keeps 51 baseline tables + 8 incremental tables", () => {
      const expectedChecksum = `sha256:${createHash("sha256").update(AGENT_HANDOFF_RUNTIME_SQL).digest("hex")}`;
      assert.match(agentHandoffRuntimeMigration.checksum, /^sha256:[a-f0-9]{64}$/);
      assert.equal(agentHandoffRuntimeMigration.checksum, expectedChecksum);
      assert.equal(SCHEMA_V2_TABLE_COUNT, 51);

      const schemaCheck = verifySchemaV2(ctx.db);
      assert.equal(schemaCheck.ok, true, `verifySchemaV2 problems: ${schemaCheck.problems.join("; ")}`);
      assert.equal(schemaCheck.tables, 51);
      assert.equal(schemaCheck.incremental_tables.length, 8);
      for (const tableName of [
        "agent_connections",
        "agent_runs",
        "agent_run_turns",
        "agent_run_events",
        "agent_run_artifacts",
      ]) {
        assert.ok(schemaCheck.incremental_tables.includes(tableName), `missing ${tableName} in incremental_tables`);
      }

      const verifyRuntime = verifyAgentHandoffRuntime(ctx.db);
      assert.equal(verifyRuntime.ok, true);
      assert.deepEqual(verifyRuntime.missingTables, []);
      assert.deepEqual(verifyRuntime.missingColumns, []);
      assert.deepEqual(verifyRuntime.missingIndexes, []);

      assert.equal(v2MigrationState(ctx.db).status, "current");
      assert.equal(targetSchemaIdentity().migration_head, "v2-006-agent-handoff-runtime");
      assert.equal(generateSupportedUpgradeSources().current_schema, "v2-006-agent-handoff-runtime");
    });

    it("upgrades a simulated v2-005 database to v2-006 cleanly", () => {
      const db = createDatabase(":memory:");
      try {
        createSchemaV2(db, { appVersion: "2.6.0" });
        const defsUpTo005 = v2MigrationDefinitions().slice(0, -1);
        assert.equal(defsUpTo005.at(-1).id, "v2-005-priority-rule-history");
        runV2Migrations(db, { definitions: defsUpTo005, appVersion: "2.6.0" });

        const beforeState = v2MigrationState(db);
        assert.equal(beforeState.status, "pending");
        assert.deepEqual(beforeState.pending_ids, ["v2-006-agent-handoff-runtime"]);

        const report = runV2Migrations(db, { appVersion: "2.7.0" });
        assert.deepEqual(report.applied_ids, ["v2-006-agent-handoff-runtime"]);
        assert.equal(v2MigrationState(db).status, "current");

        const check = verifySchemaV2(db);
        assert.equal(check.ok, true);
        assert.equal(check.tables, 51);
        assert.equal(check.incremental_tables.length, 8);
        assert.equal(verifyAgentHandoffRuntime(db).ok, true);
      } finally {
        db.close();
      }
    });

    it("enforces DDL CHECK constraints and ON DELETE SET NULL foreign keys", () => {
      const ts = "2027-01-01T10:00:00.000Z";
      // agent_connections: is_default = 1 requires enabled = 1
      assert.throws(() => {
        ctx.db.prepare(`
          INSERT INTO agent_connections (provider_id, enabled, is_default, preferred_transport, created_at, updated_at)
          VALUES ('workbuddy', 0, 1, 'acp', ?, ?)
        `).run(ts, ts);
      });

      // agent_runs: completed_at symmetry CHECK (running with completed_at != NULL)
      assert.throws(() => {
        ctx.db.prepare(`
          INSERT INTO agent_runs (
            run_id, client_request_id, request_fingerprint, provider_id, transport,
            session_cwd_key, source_kind, status, created_at, updated_at, completed_at
          ) VALUES (
            'ar_bad1', 'req_bad1', 'fp', 'workbuddy', 'acp',
            'cwd1', 'email', 'running', ?, ?, ?
          )
        `).run(ts, ts, ts);
      });

      // agent_runs: completed with completed_at IS NULL
      assert.throws(() => {
        ctx.db.prepare(`
          INSERT INTO agent_runs (
            run_id, client_request_id, request_fingerprint, provider_id, transport,
            session_cwd_key, source_kind, status, created_at, updated_at, completed_at
          ) VALUES (
            'ar_bad2', 'req_bad2', 'fp', 'workbuddy', 'acp',
            'cwd2', 'email', 'completed', ?, ?, NULL
          )
        `).run(ts, ts);
      });

      // agent_runs: invalid email_ids_json (object instead of array)
      assert.throws(() => {
        ctx.db.prepare(`
          INSERT INTO agent_runs (
            run_id, client_request_id, request_fingerprint, provider_id, transport,
            session_cwd_key, source_kind, email_ids_json, status, created_at, updated_at, completed_at
          ) VALUES (
            'ar_bad3', 'req_bad3', 'fp', 'workbuddy', 'acp',
            'cwd3', 'daily_schedule', '{}', 'running', ?, ?, NULL
          )
        `).run(ts, ts);
      });

      // ON DELETE SET NULL on emails & attachments preserves agent_runs
      const emailId = seedEmail(ctx.db, { subject: "Will Delete" });
      const attachmentId = seedAttachment(ctx.db, emailId, "doc.pdf");
      const { run } = store.createRunWithInitialTurn({
        clientRequestId: "req_fk_test",
        requestFingerprint: "a".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_fk",
        sourceKind: "attachment",
        emailId,
        attachmentId,
        title: "FK test",
        prompt: "Inspect attachment",
      });
      ctx.db.prepare("DELETE FROM emails WHERE id = ?").run(emailId);
      const afterDelete = store.getRun(run.runId);
      assert.ok(afterDelete);
      assert.equal(afterDelete.emailId, null);
      assert.equal(afterDelete.attachmentId, null);
    });
  });

  describe("Connections CRUD, 3-state customBinaryPath, and P0->P4 disconnect fallback", () => {
    it("handles upsertConnection 3-state customBinaryPath and setAsDefault rules", () => {
      assert.deepEqual(store.listConnections(), []);
      assert.equal(store.getDefaultProviderId(), null);

      // First enabled provider automatically becomes default
      const c1 = store.upsertConnection({
        providerId: "claude",
        enabled: true,
        preferredTransport: "headless",
        customBinaryPath: "/usr/local/bin/claude",
      });
      assert.equal(c1.providerId, "claude");
      assert.equal(c1.enabled, true);
      assert.equal(c1.isDefault, true);
      assert.equal(c1.preferredTransport, "headless");
      assert.equal(c1.customBinaryPath, "/usr/local/bin/claude");

      // State (a): omitted customBinaryPath preserves existing value; omitted setAsDefault preserves default
      const c1Revalidated = store.upsertConnection({
        providerId: "claude",
        enabled: true,
        preferredTransport: "acp",
        hasCustomBinaryPath: false,
      });
      assert.equal(c1Revalidated.customBinaryPath, "/usr/local/bin/claude");
      assert.equal(c1Revalidated.isDefault, true);
      assert.equal(c1Revalidated.preferredTransport, "acp");

      // State (b): null or "" clears customBinaryPath to null
      const c1Cleared = store.upsertConnection({
        providerId: "claude",
        enabled: true,
        preferredTransport: "acp",
        customBinaryPath: "",
        hasCustomBinaryPath: true,
      });
      assert.equal(c1Cleared.customBinaryPath, null);
      assert.equal(c1Cleared.isDefault, true);

      // State (c): non-empty updates customBinaryPath, and explicit null clears again
      const c1Updated = store.upsertConnection({
        providerId: "claude",
        enabled: true,
        preferredTransport: "acp",
        customBinaryPath: "/opt/bin/claude",
      });
      assert.equal(c1Updated.customBinaryPath, "/opt/bin/claude");
      const c1Null = store.upsertConnection({
        providerId: "claude",
        enabled: true,
        preferredTransport: "acp",
        customBinaryPath: null,
      });
      assert.equal(c1Null.customBinaryPath, null);

      // Adding second provider without setAsDefault keeps claude as default
      const c2 = store.upsertConnection({
        providerId: "workbuddy",
        enabled: true,
        preferredTransport: "acp",
      });
      assert.equal(c2.isDefault, false);
      assert.equal(store.getDefaultProviderId(), "claude");

      // Explicit setAsDefault switches default atomically
      const c2Default = store.upsertConnection({
        providerId: "workbuddy",
        enabled: true,
        setAsDefault: true,
        preferredTransport: "acp",
      });
      assert.equal(c2Default.isDefault, true);
      assert.equal(store.getConnection("claude").isDefault, false);
      assert.equal(store.getDefaultProviderId(), "workbuddy");

      // listConnections returns in PROVIDER_PRIORITY order
      assert.deepEqual(
        store.listConnections().map((c) => c.providerId),
        ["workbuddy", "claude"],
      );
    });

    it("enforces setDefaultProvider and P0->P4 disconnect fallback strictly over DB enabled=1", () => {
      assert.throws(
        () => store.setDefaultProvider("unknown"),
        (err) => err.code === "AGENT_PROVIDER_NOT_FOUND" && err.status === 404,
      );
      assert.throws(
        () => store.setDefaultProvider("codex"),
        (err) => err.code === "PROVIDER_NOT_ENABLED" && err.status === 409,
      );

      // Idempotent disconnect on valid unpersisted provider
      const unpersisted = store.disconnectProvider("opencode");
      assert.deepEqual(unpersisted, {
        ok: true,
        providerId: "opencode",
        wasPersisted: false,
        wasDefault: false,
        defaultProviderId: null,
      });

      // Unknown provider disconnect returns 404
      assert.throws(
        () => store.disconnectProvider("nonexistent"),
        (err) => err.code === "AGENT_PROVIDER_NOT_FOUND" && err.status === 404,
      );

      // Enable opencode (P4), antigravity (P3), codex (P1), workbuddy (P0)
      store.upsertConnection({ providerId: "opencode", enabled: true });
      store.upsertConnection({ providerId: "antigravity", enabled: true });
      store.upsertConnection({ providerId: "codex", enabled: true });
      store.upsertConnection({ providerId: "workbuddy", enabled: true, setAsDefault: true });
      assert.equal(store.getDefaultProviderId(), "workbuddy");

      // Disconnect workbuddy (P0 default) -> falls back to codex (P1)
      const d1 = store.disconnectProvider("workbuddy");
      assert.equal(d1.ok, true);
      assert.equal(d1.wasDefault, true);
      assert.equal(d1.defaultProviderId, "codex");
      assert.equal(store.getConnection("workbuddy").enabled, false);
      assert.equal(store.getConnection("workbuddy").isDefault, false);

      // Disconnect codex (P1 default) -> skips claude (not enabled), falls back to antigravity (P3)
      const d2 = store.disconnectProvider("codex");
      assert.equal(d2.defaultProviderId, "antigravity");

      // Switch default to opencode, then disconnect opencode -> falls back to antigravity
      store.setDefaultProvider("opencode");
      assert.equal(store.getDefaultProviderId(), "opencode");
      const d3 = store.disconnectProvider("opencode");
      assert.equal(d3.defaultProviderId, "antigravity");

      // Disconnect last enabled provider -> defaultProviderId becomes null
      const d4 = store.disconnectProvider("antigravity");
      assert.equal(d4.defaultProviderId, null);
      assert.equal(store.getDefaultProviderId(), null);
      assert.deepEqual(PROVIDER_PRIORITY, ["workbuddy", "codex", "claude", "antigravity", "opencode"]);
    });
  });

  describe("Canonical fingerprint & cross-endpoint idempotency", () => {
    it("computes deterministic 6-tuple fingerprint independent of meta key order and detects cross-endpoint conflicts", () => {
      const fp1 = computeRequestFingerprint({
        endpointRouteTemplate: ENDPOINT_CREATE_RUN,
        providerId: "workbuddy",
        sourceKind: "daily_schedule",
        meta: { title: "Daily", emailIds: [3, 1], emailId: undefined },
        prompt: "Summarize today",
      });
      const fp2 = computeRequestFingerprint({
        endpointRouteTemplate: ENDPOINT_CREATE_RUN,
        providerId: "workbuddy",
        sourceKind: "daily_schedule",
        meta: { emailIds: [3, 1], threadId: null, attachmentId: null, title: "Daily" },
        prompt: "Summarize today",
      });
      assert.match(fp1, /^[a-f0-9]{64}$/);
      assert.equal(fp1, fp2);

      // Preserves raw emailIds order (different order -> different fingerprint)
      const fpReordered = computeRequestFingerprint({
        endpointRouteTemplate: ENDPOINT_CREATE_RUN,
        providerId: "workbuddy",
        sourceKind: "daily_schedule",
        meta: { title: "Daily", emailIds: [1, 3] },
        prompt: "Summarize today",
      });
      assert.notEqual(fp1, fpReordered);

      // Miss before creation
      assert.equal(
        store.lookupIdempotentTurn({
          clientRequestId: "cid_1",
          requestFingerprint: fp1,
          endpointRouteTemplate: ENDPOINT_CREATE_RUN,
        }).kind,
        "miss",
      );

      const { run } = store.createRunWithInitialTurn({
        clientRequestId: "cid_1",
        requestFingerprint: fp1,
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_idem_1",
        sourceKind: "daily_schedule",
        emailIds: [1, 3],
        title: "Daily",
        prompt: "Summarize today",
      });

      // Exact hit replays live state (including post-completion updates)
      store.completeTurnAndRun(run.runId, 1, { stopReason: "end_turn", assistantMarkdown: "Done!" });
      const hit = store.lookupIdempotentTurn({
        clientRequestId: "cid_1",
        requestFingerprint: fp1,
        endpointRouteTemplate: ENDPOINT_CREATE_RUN,
      });
      assert.equal(hit.kind, "hit");
      assert.equal(hit.run.status, "completed");
      assert.equal(hit.turn.assistantMarkdown, "Done!");
      assert.equal(hit.sessionReset, false);

      // Different fingerprint -> conflict
      const conflictPrompt = store.lookupIdempotentTurn({
        clientRequestId: "cid_1",
        requestFingerprint: fpReordered,
        endpointRouteTemplate: ENDPOINT_CREATE_RUN,
      });
      assert.equal(conflictPrompt.kind, "conflict");

      // Reusing turn-1 clientRequestId on POST /messages -> conflict
      const msgFp = computeRequestFingerprint({
        endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
        runId: run.runId,
        prompt: "Summarize today",
      });
      assert.notEqual(msgFp, fp1);
      const crossEndpoint = store.lookupIdempotentTurn({
        clientRequestId: "cid_1",
        requestFingerprint: msgFp,
        endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
        runId: run.runId,
      });
      assert.equal(crossEndpoint.kind, "conflict");

      // Follow-up turn with sessionReset: true replays sessionReset accurately
      const fpTurn2 = computeRequestFingerprint({
        endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
        runId: run.runId,
        prompt: "Follow up",
      });
      store.createFollowUpTurn({
        runId: run.runId,
        clientRequestId: "cid_2",
        requestFingerprint: fpTurn2,
        prompt: "Follow up",
        sessionReset: true,
      });

      const hit2 = store.lookupIdempotentTurn({
        clientRequestId: "cid_2",
        requestFingerprint: fpTurn2,
        endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
        runId: run.runId,
      });
      assert.equal(hit2.kind, "hit");
      assert.equal(hit2.turn.turnIndex, 2);
      assert.equal(hit2.sessionReset, true);

      // Reusing cid_2 on POST /api/agent-runs -> conflict (turn_index !== 1 + different fp)
      assert.equal(
        store.lookupIdempotentTurn({
          clientRequestId: "cid_2",
          requestFingerprint: fpTurn2,
          endpointRouteTemplate: ENDPOINT_CREATE_RUN,
        }).kind,
        "conflict",
      );

      // Reusing cid_2 on another runId -> conflict
      assert.equal(
        store.lookupIdempotentTurn({
          clientRequestId: "cid_2",
          requestFingerprint: fpTurn2,
          endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
          runId: "ar_other",
        }).kind,
        "conflict",
      );
    });
  });

  describe("Multi-turn reopen, permission transitions, markdown flush, and cancel transaction", () => {
    it("transitions across running -> waiting_permission -> completed -> reopened -> failed -> reopened -> cancelled", () => {
      const emailId = seedEmail(ctx.db, { subject: "Lifecycle Mail" });
      const { run, turn, events } = store.createRunWithInitialTurn({
        clientRequestId: "cid_life_1",
        requestFingerprint: "b".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_life",
        skillReady: true,
        sourceKind: "email",
        emailId,
        title: "Lifecycle Mail",
        prompt: "Analyze email",
      });
      assert.equal(run.status, "running");
      assert.equal(run.completedAt, null);
      assert.equal(run.skillReady, true);
      assert.equal(turn.turnIndex, 1);
      assert.equal(turn.sessionReset, false);
      assert.deepEqual(events.map((e) => [e.seq, e.eventType]), [[1, "run_started"], [2, "turn_started"]]);

      // Follow-up while active throws 409 RUN_BUSY
      assert.throws(
        () => store.createFollowUpTurn({
          runId: run.runId,
          clientRequestId: "cid_busy",
          requestFingerprint: "c".repeat(64),
          prompt: "Too early",
        }),
        (err) => err.code === "RUN_BUSY" && err.status === 409,
      );

      // ACP session & skill updates
      store.setRunAcpSessionId(run.runId, "acp_sess_123");
      store.setRunSkillReady(run.runId, false);
      const internal = store.getRunInternal(run.runId);
      assert.equal(internal.acpSessionId, "acp_sess_123");
      assert.equal(internal.skillReady, false);

      // Permission wait -> running
      store.setWaitingPermission(run.runId, 1);
      assert.equal(store.getRun(run.runId).status, "waiting_permission");
      assert.equal(store.getTurn(run.runId, 1).status, "waiting_permission");
      assert.equal(store.getRun(run.runId).completedAt, null);

      store.setRunningFromPermission(run.runId, 1);
      assert.equal(store.getRun(run.runId).status, "running");
      assert.equal(store.getTurn(run.runId, 1).status, "running");

      // Throttled markdown flush + explicit flush
      store.scheduleMarkdownFlush(run.runId, 1, "Part 1", 60_000);
      store.scheduleMarkdownFlush(run.runId, 1, "Part 1 + Part 2", 60_000);
      assert.equal(store.flushMarkdown(run.runId, 1), true);
      assert.equal(store.getTurn(run.runId, 1).assistantMarkdown, "Part 1 + Part 2");
      assert.equal(store.flushMarkdown(run.runId, 1), false);

      // Complete turn 1
      const comp = store.completeTurnAndRun(run.runId, 1, {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        assistantMarkdown: "Final answer turn 1",
      });
      assert.equal(comp.run.status, "completed");
      assert.ok(comp.run.completedAt);
      assert.equal(comp.turn.status, "completed");
      assert.deepEqual(comp.turn.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150 });
      assert.deepEqual(comp.events.map((e) => e.eventType), ["turn_completed", "run_completed"]);

      // Reopen for turn 2 -> fail
      const t2 = store.createFollowUpTurn({
        runId: run.runId,
        clientRequestId: "cid_life_2",
        requestFingerprint: "d".repeat(64),
        prompt: "Turn 2 prompt",
        sessionReset: true,
      });
      assert.equal(t2.run.status, "running");
      assert.equal(t2.run.completedAt, null);
      assert.equal(t2.run.latestTurnIndex, 2);
      assert.equal(t2.turn.turnIndex, 2);
      assert.equal(t2.turn.sessionReset, true);

      const failed = store.failTurnAndRun(run.runId, 2, {
        errorCode: "AGENT_TURN_TIMEOUT",
        errorMessage: "Timed out after 180s",
        retryable: true,
        assistantMarkdown: "Partial before timeout",
      });
      assert.equal(failed.run.status, "failed");
      assert.equal(failed.run.errorCode, "AGENT_TURN_TIMEOUT");
      assert.ok(failed.run.completedAt);
      assert.equal(failed.turn.status, "failed");
      assert.equal(failed.event.eventType, "run_failed");

      // Reopen for turn 3 -> clears error -> waiting_permission -> cancel atomically
      const t3 = store.createFollowUpTurn({
        runId: run.runId,
        clientRequestId: "cid_life_3",
        requestFingerprint: "e".repeat(64),
        prompt: "Retry turn 3",
      });
      assert.equal(t3.run.errorCode, null);
      assert.equal(t3.run.errorMessage, null);
      assert.equal(t3.run.latestTurnIndex, 3);

      store.setWaitingPermission(run.runId, 3);
      store.scheduleMarkdownFlush(run.runId, 3, "Buffered turn 3 text", 60_000);
      const cancelled = store.cancelTurnAndRun(run.runId, 3, { cancelledBy: "user" });
      assert.equal(cancelled.alreadyTerminal, false);
      assert.equal(cancelled.run.status, "cancelled");
      assert.ok(cancelled.run.completedAt);
      assert.equal(cancelled.turn.status, "cancelled");
      assert.equal(cancelled.turn.assistantMarkdown, "Buffered turn 3 text");
      assert.ok(cancelled.turn.completedAt);
      assert.equal(cancelled.event.eventType, "run_cancelled");

      // Second cancel on terminal run is idempotent
      const seqBefore = store.getLatestEventSeq(run.runId);
      const cancelledAgain = store.cancelTurnAndRun(run.runId, 3);
      assert.equal(cancelledAgain.alreadyTerminal, true);
      assert.equal(cancelledAgain.event, null);
      assert.equal(cancelledAgain.run.status, "cancelled");
      assert.equal(store.getLatestEventSeq(run.runId), seqBefore);

      // completeTurnAndRun and failTurnAndRun MUST NOT overwrite an already-terminal run/turn
      const lateComplete = store.completeTurnAndRun(run.runId, 3, {
        stopReason: "end_turn",
        assistantMarkdown: "should not overwrite",
      });
      assert.equal(lateComplete.alreadyTerminal, true);
      assert.deepEqual(lateComplete.events, []);
      assert.equal(store.getRun(run.runId).status, "cancelled");
      assert.equal(store.getTurn(run.runId, 3).assistantMarkdown, "Buffered turn 3 text");

      const lateFail = store.failTurnAndRun(run.runId, 3, {
        errorCode: "LATE_ERR",
        errorMessage: "should not overwrite",
      });
      assert.equal(lateFail.alreadyTerminal, true);
      assert.equal(lateFail.event, null);
      assert.equal(store.getRun(run.runId).status, "cancelled");
      assert.equal(store.getLatestEventSeq(run.runId), seqBefore);
    });
  });

  describe("syncArtifacts symmetric diff and read-time stale pruning", () => {
    it("computes artifactsAdded & artifactsRemoved and prunes cancelled/deleted artifacts on read", () => {
      const emailId = seedEmail(ctx.db, { subject: "Artifact Mail" });
      seedDraft(ctx.db, "dr_1", "draft");
      seedDraft(ctx.db, "dr_2", "awaiting_confirmation");
      const todo1 = seedTodo(ctx.db, emailId, "Todo 1");
      const todo2 = seedTodo(ctx.db, emailId, "Todo 2");

      const { run } = store.createRunWithInitialTurn({
        clientRequestId: "cid_art_1",
        requestFingerprint: "f".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_art",
        sourceKind: "email",
        emailId,
        prompt: "Create drafts and todos",
      });

      const ts = "2027-01-01T10:00:00.000Z";
      const insertArt = ctx.db.prepare(`
        INSERT INTO agent_run_artifacts (run_id, artifact_kind, artifact_id, created_at)
        VALUES (?, ?, ?, ?)
      `);
      insertArt.run(run.runId, "draft", "dr_1", ts);
      insertArt.run(run.runId, "draft", "dr_2", ts);
      insertArt.run(run.runId, "todo", String(todo1), ts);
      insertArt.run(run.runId, "todo", String(todo2), ts);
      // Also test non-numeric garbage todo id doesn't falsely match numeric action_items
      insertArt.run(run.runId, "todo", `${todo1}abc`, ts);

      const sync1 = store.syncArtifacts(run.runId);
      assert.deepEqual(sync1.artifacts, { draftIds: ["dr_1", "dr_2"], todoIds: [todo1, todo2] });
      assert.deepEqual(sync1.artifactsAdded, { draftIds: ["dr_1", "dr_2"], todoIds: [todo1, todo2] });
      assert.deepEqual(sync1.artifactsRemoved, { draftIds: [], todoIds: [] });

      // Cancel dr_2 and delete todo2 -> symmetric diff reports artifactsRemoved
      ctx.db.prepare("UPDATE mail_drafts SET status = 'cancelled' WHERE draft_id = 'dr_2'").run();
      ctx.db.prepare("DELETE FROM action_items WHERE id = ?").run(todo2);

      const sync2 = store.syncArtifacts(run.runId);
      assert.deepEqual(sync2.artifacts, { draftIds: ["dr_1"], todoIds: [todo1] });
      assert.deepEqual(sync2.artifactsAdded, { draftIds: [], todoIds: [] });
      assert.deepEqual(sync2.artifactsRemoved, { draftIds: ["dr_2"], todoIds: [todo2] });

      // Cancel dr_1 AFTER sync without calling syncArtifacts -> read-time validation prunes in memory
      // while staying strictly read-only (does NOT mutate agent_runs on GET).
      ctx.db.prepare("UPDATE mail_drafts SET status = 'cancelled' WHERE draft_id = 'dr_1'").run();
      const readRun = store.getRun(run.runId);
      assert.deepEqual(readRun.artifacts, { draftIds: [], todoIds: [todo1] });

      // Persisted artifacts_json in DB remains untouched until explicit syncArtifacts()
      const rawBeforeSync = ctx.db.prepare("SELECT artifacts_json FROM agent_runs WHERE run_id = ?").get(run.runId);
      assert.deepEqual(JSON.parse(rawBeforeSync.artifacts_json), { draftIds: ["dr_1"], todoIds: [todo1] });

      // Explicit syncArtifacts persists the pruned set
      const sync3 = store.syncArtifacts(run.runId);
      assert.deepEqual(sync3.artifacts, { draftIds: [], todoIds: [todo1] });
      const rawAfterSync = ctx.db.prepare("SELECT artifacts_json FROM agent_runs WHERE run_id = ?").get(run.runId);
      assert.deepEqual(JSON.parse(rawAfterSync.artifacts_json), { draftIds: [], todoIds: [todo1] });
    });
  });

  describe("listRuns compound AND filters, threadIdNull, cursor pagination, and getRunDetail", () => {
    it("isolates compound filters including threadIdNull=1 and paginates deterministically", () => {
      const email1 = seedEmail(ctx.db, { subject: "Orphan Mail", threadId: null });
      const email2 = seedEmail(ctx.db, { subject: "Threaded Mail", threadId: "thr_abc" });
      const att1 = seedAttachment(ctx.db, email1, "a.pdf");

      const base = Date.parse("2027-01-01T12:00:00.000Z");
      const r1 = store.createRunWithInitialTurn({
        runId: "ar_01",
        clientRequestId: "cid_list_1",
        requestFingerprint: "1".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_1",
        sourceKind: "email",
        emailId: email1,
        prompt: "p1",
        now: new Date(base + 1000),
      }).run;
      const r2 = store.createRunWithInitialTurn({
        runId: "ar_02",
        clientRequestId: "cid_list_2",
        requestFingerprint: "2".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_2",
        sourceKind: "thread",
        emailId: email1,
        threadId: null,
        prompt: "p2",
        now: new Date(base + 2000),
      }).run;
      const r3 = store.createRunWithInitialTurn({
        runId: "ar_03",
        clientRequestId: "cid_list_3",
        requestFingerprint: "3".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_3",
        sourceKind: "attachment",
        emailId: email1,
        attachmentId: att1,
        prompt: "p3",
        // Tie timestamp with r4 to verify run_id DESC tie-breaker
        now: new Date(base + 3000),
      }).run;
      const r4 = store.createRunWithInitialTurn({
        runId: "ar_04",
        clientRequestId: "cid_list_4",
        requestFingerprint: "4".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_4",
        sourceKind: "thread",
        emailId: email2,
        threadId: "thr_abc",
        prompt: "p4",
        now: new Date(base + 3000),
      }).run;
      const r5 = store.createRunWithInitialTurn({
        runId: "ar_05",
        clientRequestId: "cid_list_5",
        requestFingerprint: "5".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_5",
        sourceKind: "daily_schedule",
        emailIds: [email1, email2],
        prompt: "p5",
        now: new Date(base + 5000),
      }).run;

      // Compound filter: sourceKind=thread & emailId=email1 & threadIdNull=true
      const orphanThread = store.listRuns({ sourceKind: "thread", emailId: email1, threadIdNull: true });
      assert.deepEqual(orphanThread.items.map((i) => i.runId), [r2.runId]);

      // Compound filter: sourceKind=thread & threadId="thr_abc"
      const namedThread = store.listRuns({ sourceKind: "thread", threadId: "thr_abc" });
      assert.deepEqual(namedThread.items.map((i) => i.runId), [r4.runId]);

      // Compound filter: sourceKind=attachment & attachmentId=att1
      const attRuns = store.listRuns({ sourceKind: "attachment", attachmentId: att1 });
      assert.deepEqual(attRuns.items.map((i) => i.runId), [r3.runId]);

      // Mutually exclusive threadId + threadIdNull -> 400 INVALID_AGENT_REQUEST
      assert.throws(
        () => store.listRuns({ threadId: "thr_abc", threadIdNull: true }),
        (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
      );

      // Cursor pagination across all 5 runs with limit=2 (verifies created_at DESC, run_id DESC)
      const p1 = store.listRuns({ limit: 2 });
      assert.deepEqual(p1.items.map((i) => i.runId), [r5.runId, r4.runId]);
      assert.ok(p1.nextCursor);

      const p2 = store.listRuns({ limit: 2, cursor: p1.nextCursor });
      assert.deepEqual(p2.items.map((i) => i.runId), [r3.runId, r2.runId]);
      assert.ok(p2.nextCursor);

      const p3 = store.listRuns({ limit: 2, cursor: p2.nextCursor });
      assert.deepEqual(p3.items.map((i) => i.runId), [r1.runId]);
      assert.equal(p3.nextCursor, null);

      // Valid cursor round-trip
      const validCursor = encodeRunCursor({ createdAt: r4.createdAt, runId: r4.runId });
      assert.deepEqual(decodeRunCursor(validCursor), { c: r4.createdAt, id: r4.runId });

      // Invalid cursors rejected with 400 INVALID_AGENT_REQUEST
      const badCursors = [
        "not-valid-json",
        `${validCursor}=`,
        Buffer.from(JSON.stringify({ c: "2027-01-01", id: "ar_01" })).toString("base64url"),
        Buffer.from(JSON.stringify({ c: "2027-01-01T12:00:00.000Z", id: "bad_prefix" })).toString("base64url"),
        Buffer.from(JSON.stringify({ c: "2027-01-01T12:00:00.000Z", id: "ar_01", extra: 1 })).toString("base64url"),
        Buffer.from("[]").toString("base64url"),
      ];
      for (const bad of badCursors) {
        assert.throws(
          () => store.listRuns({ cursor: bad }),
          (err) => err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
          `expected invalid cursor to throw: ${bad}`,
        );
      }

      // getRunDetail & getEventsAfter bounded pagination
      store.appendEvent(r1.runId, 1, "tool_call", {
        callId: "c1",
        title: "Read email",
        commandDisplay: "zy-mail mail context",
        level: "L1",
      });
      store.appendEvent(r1.runId, 1, "tool_result", {
        callId: "c1",
        ok: true,
        durationMs: 12,
        summary: "ok",
      });
      const detailPage1 = store.getRunDetail(r1.runId, { afterSeq: 0, eventLimit: 2 });
      assert.equal(detailPage1.events.length, 2);
      assert.equal(detailPage1.eventsHasMore, true);
      assert.deepEqual(detailPage1.events.map((e) => e.seq), [1, 2]);

      const detailPage2 = store.getRunDetail(r1.runId, { afterSeq: 2, eventLimit: 10 });
      assert.equal(detailPage2.events.length, 2);
      assert.equal(detailPage2.eventsHasMore, false);
      assert.deepEqual(detailPage2.events.map((e) => e.seq), [3, 4]);

      const bounded = store.getEventsAfter(r1.runId, 1, 3);
      assert.deepEqual(bounded.map((e) => e.seq), [2, 3]);
    });
  });

  describe("hasPermissionRequestEvent, recoverInterruptedRuns, pruneExpiredRuns, and getStatusTotals", () => {
    it("queries persisted permission_request events directly from SQLite", () => {
      const { run } = store.createRunWithInitialTurn({
        clientRequestId: "cid_perm_1",
        requestFingerprint: "a".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_perm",
        sourceKind: "daily_schedule",
        prompt: "Test perm",
      });
      assert.equal(store.hasPermissionRequestEvent(run.runId, "perm_abc"), false);

      store.appendEvent(run.runId, 1, "permission_request", {
        reqId: "perm_abc",
        runId: run.runId,
        turnIndex: 1,
        scopeKey: "zy-mail:draft:prepare",
        title: "Prepare draft",
        commandDisplay: "zy-mail draft prepare",
        createdAt: "2027-01-01T10:00:00.000Z",
        expiresAt: "2027-01-01T10:02:00.000Z",
      });

      assert.equal(store.hasPermissionRequestEvent(run.runId, "perm_abc"), true);
      assert.equal(store.hasPermissionRequestEvent(run.runId, "perm_missing"), false);
      assert.equal(store.hasPermissionRequestEvent("ar_other", "perm_abc"), false);
    });

    it("recovers running and waiting_permission runs on startup without touching completed runs", () => {
      const rRunning = store.createRunWithInitialTurn({
        clientRequestId: "cid_rec_1",
        requestFingerprint: "a".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_rec_1",
        sourceKind: "daily_schedule",
        prompt: "running",
      }).run;
      const rWaiting = store.createRunWithInitialTurn({
        clientRequestId: "cid_rec_2",
        requestFingerprint: "b".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_rec_2",
        sourceKind: "daily_schedule",
        prompt: "waiting",
      }).run;
      store.setWaitingPermission(rWaiting.runId, 1);

      const rCompleted = store.createRunWithInitialTurn({
        clientRequestId: "cid_rec_3",
        requestFingerprint: "c".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_rec_3",
        sourceKind: "daily_schedule",
        prompt: "completed",
      }).run;
      store.completeTurnAndRun(rCompleted.runId, 1, { stopReason: "end_turn" });

      const recovery = store.recoverInterruptedRuns({ now: "2027-01-02T00:00:00.000Z" });
      assert.equal(recovery.recoveredRunCount, 2);
      assert.equal(recovery.recoveredTurnCount, 2);
      assert.deepEqual(new Set(recovery.recoveredRunIds), new Set([rRunning.runId, rWaiting.runId]));

      for (const id of [rRunning.runId, rWaiting.runId]) {
        const recovered = store.getRun(id);
        assert.equal(recovered.status, "failed");
        assert.equal(recovered.errorCode, "SIDECAR_RESTARTED");
        assert.equal(recovered.completedAt, "2027-01-02T00:00:00.000Z");
        const turn = store.getTurn(id, 1);
        assert.equal(turn.status, "failed");
        assert.equal(turn.errorCode, "SIDECAR_RESTARTED");
        assert.equal(turn.completedAt, "2027-01-02T00:00:00.000Z");
      }

      assert.equal(store.getRun(rCompleted.runId).status, "completed");
    });

    it("prunes expired and excess terminal runs while NEVER deleting active runs, and computes status totals", () => {
      store.upsertConnection({ providerId: "claude", enabled: true });
      store.upsertConnection({ providerId: "workbuddy", enabled: true, setAsDefault: true });

      // Active run created 60 days ago — MUST NEVER BE PRUNED
      const oldActive = store.createRunWithInitialTurn({
        runId: "ar_active_old",
        clientRequestId: "cid_p_active",
        requestFingerprint: "a".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_active_old",
        sourceKind: "daily_schedule",
        prompt: "still running",
        now: "2026-11-01T00:00:00.000Z",
      }).run;

      // Terminal run expired (>30 days before now = 2027-01-15)
      const expired = store.createRunWithInitialTurn({
        runId: "ar_expired",
        clientRequestId: "cid_p_exp",
        requestFingerprint: "b".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_expired",
        sourceKind: "daily_schedule",
        prompt: "old terminal",
        now: "2026-12-01T00:00:00.000Z",
      }).run;
      store.completeTurnAndRun(expired.runId, 1, { now: "2026-12-01T00:05:00.000Z" });

      // Three recent terminal runs; with maxTerminal = 2, the oldest of the 3 is pruned
      const tRecent1 = store.createRunWithInitialTurn({
        runId: "ar_recent_1",
        clientRequestId: "cid_p_r1",
        requestFingerprint: "c".repeat(64),
        providerId: "claude",
        transport: "headless",
        sessionCwdKey: "cwd_r1",
        sourceKind: "daily_schedule",
        prompt: "r1",
        now: "2027-01-10T00:00:00.000Z",
      }).run;
      store.completeTurnAndRun(tRecent1.runId, 1, { now: "2027-01-10T00:05:00.000Z" });

      const tRecent2 = store.createRunWithInitialTurn({
        runId: "ar_recent_2",
        clientRequestId: "cid_p_r2",
        requestFingerprint: "d".repeat(64),
        providerId: "claude",
        transport: "headless",
        sessionCwdKey: "cwd_r2",
        sourceKind: "daily_schedule",
        prompt: "r2",
        now: "2027-01-12T00:00:00.000Z",
      }).run;
      store.failTurnAndRun(tRecent2.runId, 1, {
        errorCode: "AGENT_TURN_TIMEOUT",
        errorMessage: "timeout",
        now: "2027-01-12T00:05:00.000Z",
      });

      const tRecent3 = store.createRunWithInitialTurn({
        runId: "ar_recent_3",
        clientRequestId: "cid_p_r3",
        requestFingerprint: "e".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_r3",
        sourceKind: "daily_schedule",
        prompt: "r3",
        now: "2027-01-14T00:00:00.000Z",
      }).run;
      store.cancelTurnAndRun(tRecent3.runId, 1, { now: "2027-01-14T00:05:00.000Z" });

      const pruned = store.pruneExpiredRuns({
        now: "2027-01-15T00:00:00.000Z",
        retentionDays: 30,
        maxTerminal: 2,
      });

      assert.deepEqual(pruned.deletedRunIds, ["ar_expired", "ar_recent_1"]);
      assert.deepEqual(pruned.deletedSessionCwdKeys, ["cwd_expired", "cwd_r1"]);

      // Active run is untouched, expired & oldest excess terminal runs are cascaded
      assert.ok(store.getRun(oldActive.runId));
      assert.equal(store.getRun(expired.runId), null);
      assert.equal(store.getRun(tRecent1.runId), null);
      assert.deepEqual(store.getTurns(expired.runId), []);
      assert.ok(store.getRun(tRecent2.runId));
      assert.ok(store.getRun(tRecent3.runId));

      const totals = store.getStatusTotals();
      assert.deepEqual(totals, {
        totals_by_status: {
          running: 1,
          waiting_permission: 0,
          completed: 0,
          failed: 1,
          cancelled: 1,
        },
        active_runs: 1,
        last_error_code: "AGENT_TURN_TIMEOUT",
        default_provider_id: "workbuddy",
        enabled_providers: ["workbuddy", "claude"],
      });
    });
  });

  it("constructs RunStore cleanly with explicit context only", () => {
    assert.ok(store instanceof RunStore);
    assert.equal(store.zymailHome, ctx.zymailHome);
    assert.equal(store.attachmentRoot, ctx.attachmentRoot);
    assert.throws(() => new RunStore({}), TypeError);
  });

  it("retries mutating transactions transparently on transient SQLITE_BUSY_SNAPSHOT (R4-M14)", () => {
    const emailId = seedEmail(ctx.db, { subject: "R4-M14 busy retry" });
    const origTransaction = ctx.db.transaction.bind(ctx.db);
    const makeBusyError = () => {
      const err = new Error("database snapshot is no longer available");
      err.code = "ERR_SQLITE_ERROR";
      err.errcode = 517;
      return err;
    };

    // Case 1: Fails once with SQLITE_BUSY_SNAPSHOT (517), succeeds on retry
    let attempts1 = 0;
    ctx.db.transaction = (fn) => {
      const wrapped = origTransaction(fn);
      return (...args) => {
        attempts1 += 1;
        if (attempts1 === 1) throw makeBusyError();
        return wrapped(...args);
      };
    };
    try {
      const created = store.createRunWithInitialTurn({
        runId: "ar_r4_m14_ok",
        clientRequestId: "cid_r4_m14_ok",
        requestFingerprint: "a".repeat(64),
        providerId: "workbuddy",
        transport: "acp",
        sessionCwdKey: "cwd_r4_m14_ok",
        sourceKind: "email",
        prompt: "Retry test",
        meta: { emailId },
      });
      assert.equal(attempts1, 2);
      assert.equal(created.run.runId, "ar_r4_m14_ok");
    } finally {
      ctx.db.transaction = origTransaction;
    }

    // Case 2: Exhausts retries (1 initial + 5 backoffs = 6 attempts) and rethrows
    let attempts2 = 0;
    ctx.db.transaction = () => () => {
      attempts2 += 1;
      throw makeBusyError();
    };
    try {
      assert.throws(
        () => store.createRunWithInitialTurn({
          runId: "ar_r4_m14_fail",
          clientRequestId: "cid_r4_m14_fail",
          requestFingerprint: "b".repeat(64),
          providerId: "workbuddy",
          transport: "acp",
          sessionCwdKey: "cwd_r4_m14_fail",
          sourceKind: "email",
          prompt: "Exhaust retries",
        }),
        (err) => err?.code === "ERR_SQLITE_ERROR" && err?.errcode === 517,
      );
      assert.equal(attempts2, 6);
    } finally {
      ctx.db.transaction = origTransaction;
    }

    // Case 3: Non-busy error fails immediately without retrying
    let attempts3 = 0;
    ctx.db.transaction = () => () => {
      attempts3 += 1;
      const err = new Error("UNIQUE constraint failed");
      err.code = "ERR_SQLITE_ERROR";
      err.errcode = 19;
      throw err;
    };
    try {
      assert.throws(
        () => store.createRunWithInitialTurn({
          runId: "ar_r4_m14_nonbusy",
          clientRequestId: "cid_r4_m14_nonbusy",
          requestFingerprint: "c".repeat(64),
          providerId: "workbuddy",
          transport: "acp",
          sessionCwdKey: "cwd_r4_m14_nonbusy",
          sourceKind: "email",
          prompt: "Non-busy error",
        }),
        (err) => err?.errcode === 19,
      );
      assert.equal(attempts3, 1);
    } finally {
      ctx.db.transaction = origTransaction;
    }
  });
});
