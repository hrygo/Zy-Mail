import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { newPublicId } from "../src/workspace/ids.js";

// ISS-048 W4: the CLI and the WebUI both confirm one draft through the same delivery service but
// carry different credential names (handle vs token). These two tests pin each side's *published*
// credential contract to what the running implementation actually accepts, so a divergence like
// the one that broke `draft send` for agents (declared field rejected by the parser) fails here.

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");
const CONTRACT_PATH = resolve(ROOT, "contracts/workspace-api-v1.openapi.json");
const HOST = "127.0.0.1:12345";
const ORIGIN = `http://${HOST}`;

// ── CLI path ─────────────────────────────────────────────

function runCli(home, args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
  });
  assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("the published draft send contract is satisfiable through the real CLI parser", async () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-send-contract-"));
  try {
    const requestPath = join(home, "request.json");
    writeFileSync(requestPath, JSON.stringify({
      request_id: newPublicId("req"),
      actor: "external_agent",
      to: ["alice@example.test"],
      cc: [],
      bcc: [],
      subject: "契约一致性",
      html_body: "<p>contract</p>",
    }), "utf8");

    const created = runCli(home, ["draft", "create", "--input", requestPath]);
    assert.equal(created.code, "DRAFT_CREATED");
    const draftId = created.data.draft_id;

    const preview = runCli(home, ["draft", "preview", draftId, "--actor", "external_agent"], {
      ZYMAIL_POLICY_TEST: "1",
    });
    assert.equal(preview.code, "DRAFT_APPROVAL_REQUIRED");
    const approvalRequestId = preview.data.approval_request_id;
    assert.match(approvalRequestId, /^req_/);
    const schema = runCli(home, ["schema", "draft", "send"]).data.input_schema;
    const payload = { draft_id: draftId, actor: "external_agent", approval_request_id: approvalRequestId, request_id: newPublicId("req") };
    assert.deepEqual(schema.required.sort(), Object.keys(payload).sort());
    for (const field of Object.keys(payload)) assert.ok(field in schema.properties);
    assert.equal(schema.properties.approval_handle, undefined);
    assert.equal(schema.properties.approval_token, undefined);
    const sent = runCli(home, [
      "draft", "send", payload.draft_id, "--actor", payload.actor,
      "--approval-request", payload.approval_request_id, "--request-id", payload.request_id,
    ], { ZYMAIL_POLICY_TEST: "1" });
    // Pending approval clears parsing but stops before transport, even with all
    // fields the published send contract declares. The HTTP-route test covers
    // the UI-approved happy path with an injected synthetic transport.
    assert.equal(sent.code, "DRAFT_DELIVERY_APPROVAL_REQUIRED", JSON.stringify(sent));
    assert.equal(sent.side_effects.remote_write, false);
    const events = runCli(home, ["draft", "events", draftId]).data.events.map(event => event.event_type);
    assert.equal(events.includes("approval_confirmed"), false);
    assert.equal(sent.side_effects.destructive_remote, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── WebUI path ───────────────────────────────────────────

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "zy-mail-send-contract-"));
  const distDir = join(root, "dist");
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>ZyMail</body></html>");
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({ ...options, db, distDir, localSessionHosts: [HOST] });
  t.after(async () => {
    await app.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { app };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: {
      host: HOST,
      origin: ORIGIN,
      "content-type": "application/json",
      "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin",
    },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function requestHeaders(cookie) {
  return {
    host: HOST,
    cookie,
    origin: ORIGIN,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
  };
}

test("the WebUI send route accepts the credential fields its published contract declares", async (t) => {
  const contract = JSON.parse(await readFile(CONTRACT_PATH, "utf8"));
  const declared = contract.components.schemas.MailDraftSendRequest;
  assert.deepEqual(Object.keys(declared.properties).sort(), ["approval_token", "force"]);
  assert.deepEqual(declared.required, ["approval_token"]);

  const draftId = newPublicId("dr");
  const token = `zat_v1_${"b".repeat(32)}`;
  const calls = [];
  const { app } = await fixture(t, {
    mailDraftDeliveryService: {
      confirmAndSend(input) {
        calls.push(input);
        return { draft_id: draftId, revision_id: newPublicId("dv"), status: "sent" };
      },
    },
  });
  const cookie = await sessionCookie(app);

  for (const field of Object.keys(declared.properties)) {
    const payload = { approval_token: token, ...(field === "force" ? { force: true } : {}) };
    const response = await app.inject({
      method: "POST",
      url: `/api/mail-drafts/${draftId}/send`,
      headers: requestHeaders(cookie),
      payload,
    });
    assert.equal(response.statusCode, 200, `${field}: ${response.body}`);
  }
  // Every declared field reaches the delivery service under its own name.
  assert.deepEqual(calls.at(-1), { draft_id: draftId, actor: "local_user", approval_token: token, force: true });

  // The CLI-only credential name stays a contract violation on this path: the two surfaces carry
  // different credentials by design (WebUI never handles a handle), and neither bends to the other.
  const unsupported = await app.inject({
    method: "POST",
    url: `/api/mail-drafts/${draftId}/send`,
    headers: requestHeaders(cookie),
    payload: { approval_handle: token },
  });
  assert.equal(unsupported.statusCode, 400);
  assert.equal(unsupported.json().code, "DRAFT_INPUT_INVALID");
});
