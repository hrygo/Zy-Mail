import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { paths } from "../src/paths.js";
import { getSystemStatus } from "../src/webui/services/status-service.js";
import { createRunStore } from "../src/adapters/sidecar/services/agent-runtime/run-store.js";
import { createPrincipal } from "../src/knowledge/policy.js";
import { createWriteService } from "../src/knowledge/write.js";
import { randomBytes } from "node:crypto";
import { AGENT_TEST_PROCESS_ROOT } from "./helpers/agent-test-env.js";

function isolatedServerOptions() {
  return {
    zymailHome: join(AGENT_TEST_PROCESS_ROOT, "zymail"),
    agentTmpRoot: join(AGENT_TEST_PROCESS_ROOT, "tmp"),
  };
}

describe("WebUI Status & Privacy Boundaries (Subproject D)", () => {
  it("GET /api/health maintains backward compatible contract", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const app = await buildWebuiServer({ db, backgroundSync: false, ...isolatedServerOptions() });

    try {
      const res = await app.inject({ method: "GET", url: "/api/health" });
      assert.equal(res.statusCode, 200);
      const json = res.json();
      assert.equal(json.status, "ok");
      assert.equal(json.service, "zy-mail-webui");
      assert.ok("dataVersion" in json);
      assert.ok("sync" in json);
      assert.equal("sessionState" in json, false);
      assert.equal("systemOverall" in json, false);

      const uiRes = await app.inject({ method: "GET", url: "/api/health", headers: { "x-zymail-ui": "1" } });
      assert.equal(uiRes.statusCode, 200);
      const { sessionState, systemOverall, ...baseHealth } = uiRes.json();
      assert.ok(["healthy", "unknown", "stale", "failed", "needs_action"].includes(sessionState));
      assert.ok(["healthy", "unknown", "stale", "failed", "needs_action"].includes(systemOverall));
      assert.equal(systemOverall, getSystemStatus({ db, probeSearch: false }).overall);
      assert.deepEqual(baseHealth, json);

      // Verify /api/health with x-zymail-ui: 1 skips SQLite temp FTS virtual-table probe DDL
      const execCalls = [];
      const origExec = db.exec.bind(db);
      db.exec = (sql, ...rest) => {
        execCalls.push(String(sql));
        return origExec(sql, ...rest);
      };
      try {
        const uiRes2 = await app.inject({ method: "GET", url: "/api/health", headers: { "x-zymail-ui": "1" } });
        assert.equal(uiRes2.statusCode, 200);
        assert.equal(execCalls.some((sql) => sql.includes("zymail_fts_probe")), false);
      } finally {
        db.exec = origExec;
      }
    } finally {
      await app.close();
      db.close();
    }
  });

  it("GET /api/status returns structured components and data flow disclosure table", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const app = await buildWebuiServer({ db, backgroundSync: false, ...isolatedServerOptions() });

    try {
      const res = await app.inject({ method: "GET", url: "/api/status" });
      assert.equal(res.statusCode, 200);
      const json = res.json();

      assert.ok(["healthy", "unknown", "stale", "failed", "needs_action"].includes(json.overall));
      assert.ok(Array.isArray(json.components));
      assert.ok(Array.isArray(json.data_flows));

      const expectedIds = [
        "service.local",
        "coremail.session",
        "sync.inbound",
        "sync.outbound",
        "pipeline.daily",
        "search.index",
        "integration.feishu",
        "integration.obsidian",
        "automation.agent",
        "knowledge.store",
        "knowledge.index",
        "workspace.operations",
      ];

      for (const id of expectedIds) {
        const found = json.components.find((c) => c.id === id);
        assert.ok(found, `Expected component ${id} in /api/status`);
      assert.ok(["healthy", "unknown", "not_started", "stale", "failed", "needs_action", "disabled"].includes(found.state));
        assert.ok(typeof found.message === "string");
      }
      const search = json.components.find((component) => component.id === "search.index");
      assert.equal(search.state, "stale");
      assert.match(search.message, /LIKE/);
      // Epoch 2 reports the knowledge store, the index agreement and the one
      // operation ledger. The candidate/auto-apply/projection/jobs/migration
      // components described state machines that no longer exist.
      const knowledgeStore = json.components.find((component) => component.id === "knowledge.store");
      assert.equal(knowledgeStore.state, "healthy");
      assert.equal(knowledgeStore.details.epoch, 2);
      const knowledgeIndex = json.components.find((component) => component.id === "knowledge.index");
      assert.equal(knowledgeIndex.state, "healthy");
      assert.equal(knowledgeIndex.action, null);

      // Check data flow table
      const categories = json.data_flows.map((df) => df.category);
      assert.ok(categories.includes("邮件头"));
      assert.ok(categories.includes("纯文本正文"));
      assert.ok(categories.includes("附件二进制"));
      assert.ok(categories.includes("用户纠错与处置"));
    } finally {
      await app.close();
      db.close();
    }
  });

  it("reports the knowledge index stale when an entry was indexed by another tokenizer", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    try {
      // An install that has been upgraded: the entry data is current, the terms
      // were built by the previous tokenizer. Recall cannot be trusted until it
      // is rebuilt, and the status has to say so instead of reading the entries
      // and calling the index healthy.
      const writes = createWriteService({ db, randomBytes, clock: () => new Date("2026-08-31T00:00:00.000Z") });
      writes.execute({
        principal: createPrincipal({
          principal_id: "agent-writer",
          kind: "agent",
          scopes: ["personal"],
          capabilities: ["knowledge_read", "knowledge_write"],
          clearance: "sensitive",
        }),
        commands: [{
          request_id: "req_status0001",
          scope_id: "personal",
          action: "create",
          title: "部署窗口",
          claim: "发布只在工作日进行",
          document: {
            schema_version: 1,
            blocks: [{ id: "bk_1", kind: "paragraph", text: "发布流程说明", citation_ids: [] }],
          },
          citations: [],
          kind: "rule",
          sensitivity: "normal",
          capture_context: { mode: "explicit_agent" },
        }],
      });
      db.prepare("UPDATE knowledge_entries SET index_version = index_version + 1").run();

      const status = getSystemStatus({ db, now: () => new Date("2026-08-31T00:00:00.000Z") });
      const knowledgeIndex = status.components.find((component) => component.id === "knowledge.index");
      assert.equal(knowledgeIndex.state, "stale");
      assert.match(knowledgeIndex.message, /不一致/);
      assert.equal(knowledgeIndex.action, "rebuild_knowledge_index");
      assert.equal(knowledgeIndex.details.mismatched_entries, 1);
    } finally {
      db.close();
    }
  });

  it("marks overdue sync state as stale and reads date-keyed daily deploy state", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    db.prepare(`
      INSERT INTO webui_sync_state
        (kind, last_attempt_at, last_success_at, next_run_at, consecutive_failures)
      VALUES ('inbound', '2026-08-25T08:00:00+08:00', '2026-08-25T08:00:00+08:00',
              '2026-08-25T08:02:00+08:00', 0)
    `).run();

    const tempRoot = mkdtempSync(join(tmpdir(), "zymail-status-"));
    const deployStatePath = join(tempRoot, "deploy-state.json");
    writeFileSync(deployStatePath, JSON.stringify({
      "2026-08-25": { status: "done", completed_at: "2026-08-25T08:05:00+08:00" },
    }));

    try {
      const status = getSystemStatus({
        db,
        deployStatePath,
        now: () => new Date("2026-08-25T09:00:00+08:00"),
      });
      const inbound = status.components.find((component) => component.id === "sync.inbound");
      assert.equal(inbound.state, "stale");
      assert.equal(inbound.next_expected_at, "2026-08-25T08:02:00+08:00");

      const daily = status.components.find((component) => component.id === "pipeline.daily");
      assert.equal(daily.state, "healthy");
      assert.equal(daily.last_success_at, "2026-08-25T08:05:00+08:00");
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("requires a successful heartbeat before calling stored session credentials active", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const tempRoot = mkdtempSync(join(tmpdir(), "zymail-session-status-"));
    const sessionPath = join(tempRoot, "api-session.json");
    writeFileSync(sessionPath, JSON.stringify({ sid: "stored", cookieString: "Coremail.sid=stored" }));

    try {
      const now = () => new Date("2026-08-25T09:00:30+08:00");
      const unverified = getSystemStatus({ db, sessionPath, now });
      const unverifiedSession = unverified.components.find((component) => component.id === "coremail.session");
      assert.equal(unverifiedSession.state, "unknown");
      assert.match(unverifiedSession.message, /尚无可验证心跳/);

      db.prepare(`
        INSERT INTO webui_sync_state
          (kind, last_attempt_at, last_success_at, next_run_at, consecutive_failures)
        VALUES ('session', '2026-08-25T09:00:00+08:00', '2026-08-25T09:00:00+08:00',
                '2026-08-25T09:01:00+08:00', 0)
      `).run();
      const verified = getSystemStatus({ db, sessionPath, now });
      const verifiedSession = verified.components.find((component) => component.id === "coremail.session");
      assert.equal(verifiedSession.state, "healthy");
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("separates connection failures from rejected Coremail sessions in component status", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const tempRoot = mkdtempSync(join(tmpdir(), "zymail-session-status-"));
    const sessionPath = join(tempRoot, "api-session.json");
    writeFileSync(sessionPath, JSON.stringify({ sid: "stored", cookieString: "Coremail.sid=stored" }));
    t.after(() => {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    const now = () => new Date("2026-08-25T09:00:30+08:00");
    const component = () => getSystemStatus({ db, sessionPath, now }).components
      .find((item) => item.id === "coremail.session");
    db.prepare(`
      INSERT INTO webui_sync_state
        (kind, last_attempt_at, last_success_at, consecutive_failures)
      VALUES ('session', '2026-08-25T09:00:00+08:00', '2026-08-25T08:59:00+08:00', 1)
    `).run();
    const setError = db.prepare("UPDATE webui_sync_state SET last_error = ? WHERE kind = 'session'");
    for (const error of ["network-error", "fetch failed"]) {
      setError.run(error);
      assert.equal(component().state, "failed");
      assert.equal(component().action, null);
    }

    for (const error of ["refresh-failed", "FA_INVALID_SESSION"]) {
      setError.run(error);
      assert.equal(component().state, "needs_action");
      assert.equal(component().action, "login");
    }
  });

  it("treats freshly saved session or newer inbound sync as healthy even when an older session row failed or lagged", async () => {
    const { persistAndVerifySession } = await import("../src/auth/session-verification.js");
    const db = createDatabase(":memory:");
    initSchema(db);
    const tempRoot = mkdtempSync(join(tmpdir(), "zymail-session-fresh-"));
    const sessionPath = join(tempRoot, "api-session.json");

    try {
      // Simulate an old failed session row at 08:00
      db.prepare(`
        INSERT INTO webui_sync_state
          (kind, last_attempt_at, last_success_at, next_run_at, consecutive_failures, last_error)
        VALUES ('session', '2026-08-25T08:00:00+08:00', '2026-08-25T07:00:00+08:00',
                '2026-08-25T08:01:00+08:00', 3, 'FA_INVALID_SESSION')
      `).run();

      // User runs `zy-mail login` at 09:00 -> savedAt is newer than 08:00
      writeFileSync(sessionPath, JSON.stringify({
        sid: "fresh-sid",
        cookieString: "Coremail.sid=fresh-sid",
        savedAt: "2026-08-25T09:00:00+08:00",
      }));

      // Even 15 minutes later (past any 5m heartbeat grace window) with no scheduler tick, session stays healthy
      const afterLogin = getSystemStatus({
        db,
        sessionPath,
        now: () => new Date("2026-08-25T09:15:00+08:00"),
      });
      const sessionComp = afterLogin.components.find((c) => c.id === "coremail.session");
      assert.equal(sessionComp.state, "healthy");
      assert.equal(sessionComp.action, null);

      // persistAndVerifySession also clears consecutive_failures in webui_sync_state when DB is provided
      let publishedSession = null;
      const publishedAt = "2026-08-25T09:21:00+08:00";
      await persistAndVerifySession(
        { sid: "verified-sid", cookieString: "Coremail.sid=verified-sid" },
        {
          db,
          now: () => publishedAt,
          createCandidate: (session) => {
            const candidate = { ...session, savedAt: "2026-08-25T09:20:00+08:00" };
            return {
              read: () => candidate,
              publish() { publishedSession = candidate; },
              dispose() {},
            };
          },
          pingSessionImpl: async () => {
            assert.equal(publishedSession, null);
            // A probe of the previous active session finished while the new candidate was staged.
            db.prepare("UPDATE webui_sync_state SET last_attempt_at = ? WHERE kind = 'session'")
              .run("2026-08-25T09:20:30+08:00");
            return { ok: true };
          },
        },
      );
      assert.equal(publishedSession?.sid, "verified-sid");
      const row = db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();
      assert.equal(row.consecutive_failures, 0);
      assert.equal(row.last_error, null);
      assert.equal(row.last_success_at, publishedAt);
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("exposes knowledge counts and the operation ledger without source paths or content", () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    try {
      const status = getSystemStatus({ db, now: () => new Date("2026-08-31T00:00:00.000Z") });
      const store = status.components.find((component) => component.id === "knowledge.store");
      assert.ok(store?.details);
      assert.equal(store.details.schema_state, "v2");
      assert.equal(store.details.epoch, 2);
      assert.equal(typeof store.details.counts.entries, "object");
      assert.equal(typeof store.details.counts.revisions, "number");
      assert.equal(typeof store.details.counts.sources, "number");
      assert.equal(typeof store.details.counts.resources, "number");

      const index = status.components.find((component) => component.id === "knowledge.index");
      assert.equal(typeof index.details.tokenizer_version, "number");
      assert.equal(typeof index.details.mismatched_entries, "number");
      assert.equal(typeof index.details.unindexed_entries, "number");
      assert.equal(typeof index.details.total_entries, "number");

      const operations = status.components.find((component) => component.id === "workspace.operations");
      assert.equal(typeof operations.details.status_counts, "object");
      assert.ok(Array.isArray(operations.details.kind_status_counts));
      assert.equal("oldest_open_at" in operations.details, true);
      assert.doesNotMatch(JSON.stringify({ store, index, operations }), /absolute_path|relative_path|query|nonce|cookie|body/i);
    } finally {
      db.close();
    }
  });

  it("keeps overall healthy when daily report is from an earlier day and prefers daily_reports / pipeline_runs", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const tempRoot = mkdtempSync(join(tmpdir(), "zymail-daily-status-"));
    const sessionPath = join(tempRoot, "api-session.json");
    const deployStatePath = join(tempRoot, "deploy-state.json");
    const now = () => new Date("2026-12-31T04:00:00.000Z");

    writeFileSync(sessionPath, JSON.stringify({
      sid: "ok-sid",
      cookieString: "Coremail.sid=ok-sid",
      savedAt: "2026-12-31T03:59:00.000Z",
    }));
    // Stale legacy deploy-state.json from over a month ago
    writeFileSync(deployStatePath, JSON.stringify({
      "2026-11-24": { status: "done", completed_at: "2026-11-24T04:30:42.131Z" },
    }));
    db.prepare(`
      INSERT INTO webui_sync_state (kind, last_attempt_at, last_success_at, next_run_at, consecutive_failures)
      VALUES
        ('session', '2026-12-31T03:59:00.000Z', '2026-12-31T03:59:00.000Z', '2026-12-31T04:00:00.000Z', 0),
        ('inbound', '2026-12-31T03:59:00.000Z', '2026-12-31T03:59:00.000Z', '2026-12-31T04:01:00.000Z', 0),
        ('outbound', '2026-12-31T03:59:00.000Z', '2026-12-31T03:59:00.000Z', '2026-12-31T04:04:00.000Z', 0)
    `).run();
    // Mark search index disabled so we assert overall === "healthy" without building FTS
    db.prepare(`
      INSERT INTO webui_meta (key, value) VALUES ('search_index_status', 'disabled')
      ON CONFLICT(key) DO UPDATE SET value = 'disabled'
    `).run();
    db.prepare(`
      INSERT INTO pipeline_runs (run_id, pipeline, start_index, end_index, input_count, status, created_at, completed_at)
      VALUES ('daily-wf-2026-12-28-abc', 'daily', 0, 5, 5, 'completed', '2026-12-28T00:59:52.791Z', '2026-12-28T01:13:29.295Z')
    `).run();

    try {
      const status = getSystemStatus({ db, sessionPath, deployStatePath, now, probeSearch: false });
      const daily = status.components.find((c) => c.id === "pipeline.daily");
      assert.equal(daily.state, "healthy");
      assert.equal(daily.last_success_at, "2026-12-28T01:13:29.295Z");
      assert.match(daily.message, /2026-12-28/);
      assert.match(daily.message, /外部 Agent/);
      // Never polluted by non-today daily report
      assert.equal(status.overall, "healthy");

      // Even a newer failed daily run does not make overall "failed"
      db.prepare(`
        INSERT INTO pipeline_runs (run_id, pipeline, start_index, end_index, input_count, status, created_at, completed_at)
        VALUES ('daily-wf-2026-12-31-fail', 'daily', 5, 6, 1, 'failed', '2026-12-31T01:00:00.000Z', '2026-12-31T01:01:00.000Z')
      `).run();
      const afterFail = getSystemStatus({ db, sessionPath, deployStatePath, now, probeSearch: false });
      assert.equal(afterFail.components.find((c) => c.id === "pipeline.daily").state, "failed");
      assert.equal(afterFail.overall, "healthy");

      // A newer daily_reports row takes precedence over pipeline_runs and legacy deploy-state.json
      db.prepare(`
        INSERT INTO daily_reports (
          run_id, report_date, batch_seq, source_kind, report_version, report_hash,
          title, summary, counts_json, payload_json, delivery_status, generated_at, delivered_at, created_at, updated_at
        ) VALUES (
          'daily-wf-2026-12-31-ok', '2026-12-31', 1, 'daily_workflow', 1, 'hash1',
          '今日日报', '摘要', '{}', '{}', 'delivered', '2026-12-31T02:00:00.000Z', '2026-12-31T02:05:00.000Z',
          '2026-12-31T02:00:00.000Z', '2026-12-31T02:05:00.000Z'
        )
      `).run();
      const afterReport = getSystemStatus({ db, sessionPath, deployStatePath, now, probeSearch: false });
      const dailyAfterReport = afterReport.components.find((c) => c.id === "pipeline.daily");
      assert.equal(dailyAfterReport.state, "healthy");
      assert.equal(dailyAfterReport.last_success_at, "2026-12-31T02:05:00.000Z");
      assert.match(dailyAfterReport.message, /2026-12-31 日报部署完成/);
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("exposes snake_case agent_runtime summary and maps automation.agent within closed 7-state union", async () => {
    const ALLOWED_STATES = new Set(["healthy", "unknown", "not_started", "stale", "failed", "needs_action", "disabled"]);
    const db = createDatabase(":memory:");
    initSchema(db);
    const app = await buildWebuiServer({ db, backgroundSync: false, ...isolatedServerOptions() });
    try {
      // 1. No enabled providers -> not_started
      const res = await app.inject({ method: "GET", url: "/api/status" });
      assert.equal(res.statusCode, 200);
      const json = res.json();
      assert.deepEqual(json.agent_runtime, {
        default_provider_id: null,
        enabled_providers: [],
        active_runs: 0,
        warm_workers: 0,
        totals_by_status: {
          running: 0,
          waiting_permission: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
        },
        last_error_code: null,
      });
      const initialAgent = json.components.find((c) => c.id === "automation.agent");
      assert.equal(initialAgent.state, "not_started");
      assert.ok(ALLOWED_STATES.has(initialAgent.state));

      // 2. Enabled provider healthy -> healthy (and does not degrade overall)
      const healthyStatus = getSystemStatus({
        db,
        probeSearch: false,
        agentRuntimeSummary: {
          default_provider_id: "workbuddy",
          enabled_providers: ["workbuddy"],
          active_runs: 1,
          warm_workers: 2,
          totals_by_status: {
            running: 1,
            waiting_permission: 0,
            completed: 3,
            failed: 0,
            cancelled: 0,
          },
          last_error_code: null,
        },
        agentRuntimeProviders: [
          {
            providerId: "workbuddy",
            health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current" },
          },
        ],
      });
      const healthyComp = healthyStatus.components.find((c) => c.id === "automation.agent");
      assert.equal(healthyComp.state, "healthy");
      assert.equal(healthyStatus.agent_runtime.warm_workers, 2);
      assert.ok(ALLOWED_STATES.has(healthyComp.state));

      // 3. Enabled provider with health issue -> needs_action
      const authIssueStatus = getSystemStatus({
        db,
        probeSearch: false,
        agentRuntimeSummary: {
          default_provider_id: "workbuddy",
          enabled_providers: ["workbuddy"],
          active_runs: 0,
          warm_workers: 0,
          totals_by_status: { running: 0, waiting_permission: 0, completed: 0, failed: 1, cancelled: 0 },
          last_error_code: "AGENT_AUTH_REQUIRED",
        },
        agentRuntimeProviders: [
          {
            providerId: "workbuddy",
            health: { runtime: "acp_ready", auth: "auth_required", cli: "ready", skill: "current" },
          },
        ],
      });
      assert.equal(authIssueStatus.components.find((c) => c.id === "automation.agent").state, "needs_action");

      // 4. Storage initialization error -> failed
      const initErrStatus = getSystemStatus({
        db,
        probeSearch: false,
        agentRuntimeInitError: "AGENT_RUNTIME_STORAGE_ERROR",
      });
      const failedComp = initErrStatus.components.find((c) => c.id === "automation.agent");
      assert.equal(failedComp.state, "failed");
      assert.ok(ALLOWED_STATES.has(failedComp.state));

      // 5. Fallback query reads enabled agent_connections from DB with warm_workers: 0
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO agent_connections (
          provider_id, enabled, is_default, preferred_transport, custom_binary_path, created_at, updated_at
        ) VALUES ('workbuddy', 1, 1, 'acp', NULL, ?, ?)
      `).run(nowIso, nowIso);
      const fallbackStatus = getSystemStatus({ db, probeSearch: false });
      assert.equal(fallbackStatus.agent_runtime.default_provider_id, "workbuddy");
      assert.deepEqual(fallbackStatus.agent_runtime.enabled_providers, ["workbuddy"]);
      assert.equal(fallbackStatus.agent_runtime.warm_workers, 0);
      assert.equal(fallbackStatus.components.find((c) => c.id === "automation.agent").state, "healthy");

      // 6. Sanitizer strips unknown fields / raw error messages
      const sanitizedStatus = getSystemStatus({
        db,
        probeSearch: false,
        agentRuntimeSummary: {
          default_provider_id: "invalid-provider",
          enabled_providers: ["codex", "unknown"],
          active_runs: -5,
          warm_workers: 1,
          totals_by_status: { running: 1, completed: 2, secret: 99 },
          last_error_code: "raw error text with /Users/alice",
          user_prompt: "SHOULD_NOT_APPEAR",
        },
      });
      assert.deepEqual(sanitizedStatus.agent_runtime, {
        default_provider_id: null,
        enabled_providers: ["codex"],
        active_runs: 0,
        warm_workers: 1,
        totals_by_status: {
          running: 1,
          waiting_permission: 0,
          completed: 2,
          failed: 0,
          cancelled: 0,
        },
        last_error_code: null,
      });
      assert.equal(JSON.stringify(sanitizedStatus).includes("SHOULD_NOT_APPEAR"), false);
      assert.equal(JSON.stringify(sanitizedStatus).includes("/Users/alice"), false);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("keeps GET /api/today/work-summary session_needs_action false when coremail.session is healthy and automation.agent is needs_action, and clears last_error_code on newer completed run (R2-M01)", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const nowIso = new Date().toISOString();
    const failIso = new Date(Date.now() - 120_000).toISOString();
    const okIso = new Date(Date.now() - 60_000).toISOString();
    mkdirSync(dirname(paths.session), { recursive: true });
    writeFileSync(paths.session, JSON.stringify({
      sid: "healthy-r2-m01-sid",
      cookieString: "Coremail.sid=healthy-r2-m01-sid",
      savedAt: nowIso,
    }), "utf8");
    db.prepare(`
      INSERT INTO webui_sync_state (kind, last_attempt_at, last_success_at, next_run_at, consecutive_failures)
      VALUES ('session', ?, ?, ?, 0)
    `).run(nowIso, nowIso, nowIso);

    // Enable workbuddy and record a failed run with recoverable error AGENT_AUTH_REQUIRED
    db.prepare(`
      INSERT INTO agent_connections (
        provider_id, enabled, is_default, preferred_transport, custom_binary_path, created_at, updated_at
      ) VALUES ('workbuddy', 1, 1, 'acp', NULL, ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO agent_runs (
        run_id, client_request_id, request_fingerprint, provider_id, transport,
        session_cwd_key, source_kind, title, status,
        error_code, latest_turn_index, created_at, updated_at, completed_at
      ) VALUES (
        'ar_r2_m01_fail', 'crq_r2_m01_fail', 'fp_r2_m01_fail', 'workbuddy', 'acp',
        'r2_m01_fail', 'email', 'Failed run', 'failed',
        'AGENT_AUTH_REQUIRED', 1, ?, ?, ?
      )
    `).run(failIso, failIso, failIso);

    const app = await buildWebuiServer({ db, backgroundSync: false, ...isolatedServerOptions() });
    try {
      // Confirm coremail.session is healthy while automation.agent is needs_action
      const preStatus = getSystemStatus({ db, probeSearch: false });
      assert.equal(preStatus.components.find((c) => c.id === "coremail.session")?.state, "healthy");
      assert.equal(preStatus.components.find((c) => c.id === "automation.agent")?.state, "needs_action");
      assert.equal(preStatus.agent_runtime.last_error_code, "AGENT_AUTH_REQUIRED");

      // GET /api/today/work-summary must NOT confuse automation.agent needs_action with session_needs_action
      const workSummaryRes = await app.inject({ method: "GET", url: "/api/today/work-summary" });
      assert.equal(workSummaryRes.statusCode, 200);
      const workSummary = workSummaryRes.json();
      assert.equal(workSummary.session_needs_action, false);
      assert.equal(workSummary.session_message, null);

      // Live provider health snapshots confirming all enabled providers are healthy return automation.agent to healthy
      const recoveredBySnapshot = getSystemStatus({
        db,
        probeSearch: false,
        agentRuntimeSummary: preStatus.agent_runtime,
        agentRuntimeProviders: [
          {
            providerId: "workbuddy",
            health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current" },
          },
        ],
      });
      assert.equal(recoveredBySnapshot.components.find((c) => c.id === "automation.agent")?.state, "healthy");

      // A newer settled run with status = 'completed' clears last_error_code to null in both status-service fallback and RunStore
      db.prepare(`
        INSERT INTO agent_runs (
          run_id, client_request_id, request_fingerprint, provider_id, transport,
          session_cwd_key, source_kind, title, status,
          error_code, latest_turn_index, created_at, updated_at, completed_at
        ) VALUES (
          'ar_r2_m01_ok', 'crq_r2_m01_ok', 'fp_r2_m01_ok', 'workbuddy', 'acp',
          'r2_m01_ok', 'email', 'Recovered run', 'completed',
          NULL, 1, ?, ?, ?
        )
      `).run(okIso, okIso, okIso);

      const afterCompleted = getSystemStatus({ db, probeSearch: false });
      assert.equal(afterCompleted.agent_runtime.last_error_code, null);
      assert.equal(afterCompleted.components.find((c) => c.id === "automation.agent")?.state, "healthy");

      const storeSummary = createRunStore({
        db,
        zymailHome: join(AGENT_TEST_PROCESS_ROOT, "zymail"),
        attachmentRoot: join(AGENT_TEST_PROCESS_ROOT, "zymail", "data", "attachments"),
      }).getStatusTotals();
      assert.equal(storeSummary.last_error_code, null);
    } finally {
      rmSync(paths.session, { force: true });
      await app.close();
      db.close();
    }
  });

  it("includes live agent_runtime summary and automation.agent state on GET /api/today matching GET /api/status (R3-N03)", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const fakeAgentRuntimeManager = {
      getSanitizedStatusSummary() {
        return {
          default_provider_id: "workbuddy",
          enabled_providers: ["workbuddy"],
          active_runs: 2,
          warm_workers: 2,
          totals_by_status: {
            running: 1,
            waiting_permission: 1,
            completed: 3,
            failed: 0,
            cancelled: 0,
          },
          last_error_code: null,
        };
      },
      listProviders({ refresh = false } = {}) {
        assert.equal(refresh, false);
        return {
          providers: [
            {
              providerId: "workbuddy",
              health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current" },
            },
          ],
        };
      },
      async close() {},
    };

    const app = await buildWebuiServer({
      db,
      backgroundSync: false,
      agentRuntimeManager: fakeAgentRuntimeManager,
      ...isolatedServerOptions(),
    });
    try {
      const [statusRes, todayRes] = await Promise.all([
        app.inject({ method: "GET", url: "/api/status" }),
        app.inject({ method: "GET", url: "/api/today" }),
      ]);
      assert.equal(statusRes.statusCode, 200);
      assert.equal(todayRes.statusCode, 200);

      const statusBody = statusRes.json();
      const todayBody = todayRes.json();
      const statusAgentComp = statusBody.components.find((c) => c.id === "automation.agent");
      const todayAgentComp = todayBody.system_status?.components?.find((c) => c.id === "automation.agent");

      const expectedTotals = {
        running: 1,
        waiting_permission: 1,
        completed: 3,
        failed: 0,
        cancelled: 0,
      };
      assert.equal(statusBody.agent_runtime.active_runs, 2);
      assert.equal(todayBody.system_status?.agent_runtime?.active_runs, 2);
      assert.equal(statusBody.agent_runtime.warm_workers, 2);
      assert.equal(todayBody.system_status?.agent_runtime?.warm_workers, 2);
      assert.deepEqual(statusBody.agent_runtime.totals_by_status, expectedTotals);
      assert.deepEqual(todayBody.system_status?.agent_runtime?.totals_by_status, expectedTotals);
      assert.deepEqual(todayBody.system_status?.agent_runtime, statusBody.agent_runtime);
      assert.equal(statusAgentComp?.state, "healthy");
      assert.equal(todayAgentComp?.id, statusAgentComp?.id);
      assert.equal(todayAgentComp?.state, statusAgentComp?.state);
      assert.equal(todayAgentComp?.message, statusAgentComp?.message);
      assert.equal(todayAgentComp?.action, statusAgentComp?.action);
      assert.equal(typeof todayAgentComp?.last_success_at, "string");
    } finally {
      await app.close();
      db.close();
    }
  });
});
