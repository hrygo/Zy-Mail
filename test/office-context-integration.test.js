import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { insertKnowledgeEntry } from "./helpers/knowledge-v2-fixtures.js";
import { createAuditService } from "../src/workspace/audit.js";
import { createContextPackService } from "../src/workspace/context-pack.js";
import { createContextService } from "../src/workspace/contexts.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createSituationService } from "../src/workspace/situations.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { buildDigest } from "../scripts/pipeline/digest-summary.js";

const HOST = "127.0.0.1:12345";

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce, "expected bootstrap nonce");
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function mutationHeaders(cookie) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
  };
}

test("Context HTTP, Context Pack, audit, and office review share one local state without content leakage", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-office-context-integration-"));
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>");
  const db = createDatabase(":memory:");
  initSchema(db);
  const audit = createAuditService({ db });
  const situations = createSituationService({ db, audit });
  const app = await buildWebuiServer({ db, distDir, workspaceAuditService: audit, workspaceSituationService: situations, localSessionHosts: [HOST] });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const emailId = Number(db.prepare(`INSERT INTO emails (message_id, subject, thread_id, direction, date)
    VALUES (?, ?, ?, ?, ?)`).run(
    "<office-context-integration@example.test>",
    "预算确认",
    "thread-office-context-integration",
    "inbound",
    "2026-09-05T09:00:00+08:00",
  ).lastInsertRowid);
  const situation = situations.create({
    request_id: newPublicId("req"),
    actor: "integration_test",
    title: "确认预算边界",
    description: "追踪预算确认",
    priority: "P1",
    status: "active",
    email_ids: [emailId],
    thread_ids: ["thread-office-context-integration"],
  }).situation;

  const cookie = await sessionCookie(app);
  const headers = mutationHeaders(cookie);
  // Seeded rather than authored over HTTP. This case is about Context, Context
  // Pack, audit and office review sharing one local state without leaking
  // content; the knowledge entry is only a link target and a leak candidate.
  // Authoring one used to be a side effect of that setup, via the Direct
  // Analysis route. That route is retired, and the V2 write route needs the V2
  // schema, which this V1 fixture deliberately is not -- so the dependency is
  // gone and the entry is planted directly instead.
  const knowledgeId = newPublicId("kn");
  const revisionId = newPublicId("kr");
  const createdAt = "2026-09-05T09:30:00+08:00";
  insertKnowledgeEntry(db, {
    entry_id: knowledgeId,
    revision_id: revisionId,
    kind: "rule",
    title: "预算分析",
    claim: "integration-only analysis body must never enter the Context Pack summary",
    texts: ["integration-only analysis body must never enter the Context Pack summary"],
    created_by: "integration_test",
    created_at: createdAt,
    updated_at: createdAt,
  });

  const created = await app.inject({
    method: "POST",
    url: "/api/workspace/contexts",
    headers,
    payload: {
      request_id: newPublicId("req"),
      kind: "project",
      title: "年度预算",
      summary: "收拢预算确认事项和分析",
    },
  });
  assert.equal(created.statusCode, 201);
  const createdBody = created.json();
  const contextId = createdBody.context.context_id;
  assert.match(createdBody.audit_event_id, /^evt_[a-z2-7]{26}$/);

  const linkedSituation = await app.inject({
    method: "POST",
    url: `/api/workspace/contexts/${contextId}/links`,
    headers,
    payload: {
      request_id: newPublicId("req"),
      expected_version: 1,
      target: { type: "situation", id: situation.situation_id },
    },
  });
  assert.equal(linkedSituation.statusCode, 200);
  const linkedKnowledge = await app.inject({
    method: "POST",
    url: `/api/workspace/contexts/${contextId}/links`,
    headers,
    payload: {
      request_id: newPublicId("req"),
      expected_version: 2,
      target: { type: "knowledge", id: knowledgeId },
    },
  });
  assert.equal(linkedKnowledge.statusCode, 200);

  const detail = await app.inject({ method: "GET", url: `/api/workspace/contexts/${contextId}`, headers: { host: HOST, cookie } });
  assert.equal(detail.statusCode, 200);
  const detailBody = detail.json();
  assert.deepEqual(detailBody.linked_situations.map((item) => item.situation_id), [situation.situation_id]);
  assert.deepEqual(detailBody.linked_knowledge.map((item) => item.entry_id), [knowledgeId]);
  assert.deepEqual(detailBody.derived_mail_thread_evidence, {
    email_ids: [emailId],
    thread_ids: ["thread-office-context-integration"],
    email_count: 1,
    thread_count: 1,
  });
  assert.equal(JSON.stringify(detailBody).includes("integration-only analysis body"), false);

  const pack = createContextPackService({
    db,
    contextService: createContextService({ db, audit }),
    agentContextService: { readEmail() { throw new Error("unexpected mail read"); }, readThread() { throw new Error("unexpected thread read"); } },
    situationService: { get() { throw new Error("unexpected Situation expansion"); } },
    readService: { read() { throw new Error("unexpected Knowledge expansion"); } },
  }).getContextPack({ context_id: contextId });
  assert.equal(pack.context.context.context_id, contextId);
  assert.equal(pack.context.linked_situations_returned_count, 1);
  assert.equal(pack.context.linked_knowledge_returned_count, 1);
  assert.equal(pack.context.derived_mail_thread_evidence.email_returned_count, 1);
  assert.equal(pack.side_effects.local_write, false);
  assert.equal(pack.side_effects.remote_read, false);
  assert.equal(JSON.stringify(pack).includes("integration-only analysis body"), false);

  const digest = buildDigest(db, {
    period: "custom",
    since: "2000-01-01",
    until: "2100-01-01",
    now: "2026-09-05T12:00:00.000Z",
  });
  assert.equal(digest.office_review.available, true);
  assert.equal(digest.office_review.contexts.created >= 1, true);
  assert.equal(digest.office_review.situations.linked, 1);
  assert.equal(digest.office_review.knowledge.entries_created >= 1, true);

  // The HTTP audit browse belonged to the retired workspace state machines and
  // no longer has a route. The audit trail itself is retained, so the claim is
  // made where it still lives: the same recorded event is readable back, and it
  // is the one the context create returned.
  const contextEvents = audit.list({ aggregateType: "context", aggregateId: contextId, limit: 200 });
  assert.equal(contextEvents.some((event) => event.event_id === createdBody.audit_event_id && event.aggregate_type === "context"), true);
});
