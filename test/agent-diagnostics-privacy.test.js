import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildWebuiServer } from "../src/adapters/sidecar/server.js";
import {
  CLI_WRAPPER_MARKER,
} from "../src/adapters/sidecar/services/agent-runtime/constants.js";
import { createDiscoveryService } from "../src/adapters/sidecar/services/agent-runtime/discovery.js";
import { createAgentRuntimeManager } from "../src/adapters/sidecar/services/agent-runtime/index.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH } from "./helpers/mock-acp-agent.js";
import { writeMockAgentLauncher } from "./helpers/mock-agent-launcher.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");
const ALLOWED_STATUS_STATES = new Set([
  "healthy",
  "unknown",
  "not_started",
  "stale",
  "failed",
  "needs_action",
  "disabled",
]);

function sleep(ms) {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function assertNoHomePathLeak(serialized, homePath) {
  const haystack = process.platform === "win32" ? serialized.toLowerCase() : serialized;
  const variants = [
    ["raw", homePath],
    ["json-escaped", JSON.stringify(homePath).slice(1, -1)],
    ["forward-slash", homePath.replaceAll("\\", "/")],
  ];
  for (const [kind, variant] of variants) {
    const needle = process.platform === "win32" ? variant.toLowerCase() : variant;
    assert.equal(haystack.includes(needle), false, `Expected output not to leak ${kind} home path`);
  }
}

function writeReadyCliWrapperFixture(ctx, appVersion = "2.7.0", platform = process.platform) {
  const entryPath = join(REPO_ROOT, "bin", "zy-mail.js");
  const wrapperPath = platform === "win32"
    ? join(ctx.env?.APPDATA || join(ctx.home, "AppData", "Roaming"), "npm", "zy-mail.cmd")
    : join(ctx.home, ".local", "bin", "zy-mail");
  mkdirSync(dirname(wrapperPath), { recursive: true });
  if (platform === "win32") {
    writeFileSync(
      wrapperPath,
      `@echo off\r\nrem ${CLI_WRAPPER_MARKER}\r\n"${process.execPath}" "${entryPath}" %*\r\n`,
      "utf8",
    );
  } else {
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\n# ${CLI_WRAPPER_MARKER}\nexec '${process.execPath}' '${entryPath}' "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(wrapperPath, 0o755);
  }
  writeFileSync(
    join(ctx.zymailHome, "cli-wrapper.json"),
    JSON.stringify({
      schemaVersion: 1,
      appVersion,
      wrapperPath,
      nodePath: process.execPath,
      entryPath,
      appExecutablePath: process.execPath,
      installedAtEpochSeconds: Math.floor(Date.now() / 1000),
    }, null, 2),
    "utf8",
  );
}

describe("T12: /api/status agent_runtime privacy, redaction & closed 7-state contract", () => {
  let ctx;
  let app = null;
  let manager = null;

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
    if (manager) {
      await manager.close();
      manager = null;
    }
    await ctx.cleanup();
  });

  it("exposes sanitized snake_case agent_runtime with zero prompts, bodies, tokens, or home paths", async () => {
    const localApiToken = "SECRET_LOCAL_TOKEN_999";
    const secretPrompt = "SECRET_USER_PROMPT_PAYLOAD";
    const secretMarkdown = "SECRET_ASSISTANT_MARKDOWN_PAYLOAD";
    const secretEmailBody = "SECRET_EMAIL_BODY_PAYLOAD";

    const binDir = join(ctx.caseRoot, "bins");
    const scenarioPath = join(ctx.caseRoot, "wb.scenario.json");
    writeFileSync(scenarioPath, JSON.stringify({ chunks: [secretMarkdown] }), "utf8");
    writeMockAgentLauncher(binDir, "codebuddy-acp-server", {
      scriptPath: MOCK_ACP_AGENT_PATH,
      extraArgs: ["--scenario-file", scenarioPath],
    });

    const envClean = { ...ctx.env, PATH: binDir };
    writeReadyCliWrapperFixture(ctx, "2.7.0", process.platform);

    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envClean,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "EmptyApplications"),
    });
    manager = createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envClean,
      home: ctx.home,
      discovery,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      tmpRoot: ctx.caseRoot,
      timers: { handshakeTimeoutMs: 10_000, processKillGraceMs: 1000 },
    });
    manager.init();

    app = await buildWebuiServer({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envClean,
      backgroundSync: false,
      localApiToken,
      agentRuntimeManager: manager,
    });

    const headers = {
      host: "127.0.0.1:12345",
      "x-coremail-local-token": localApiToken,
    };

    // Before connecting any provider -> not_started
    const beforeRes = await app.inject({ method: "GET", url: "/api/status", headers });
    assert.equal(beforeRes.statusCode, 200);
    const beforeJson = beforeRes.json();
    const beforeComp = beforeJson.components.find((c) => c.id === "automation.agent");
    assert.equal(beforeComp.state, "not_started");
    assert.ok(ALLOWED_STATUS_STATES.has(beforeComp.state));

    // Connect WorkBuddy, insert mail with secret body, execute a turn with secret prompt/response
    await manager.connectProvider("workbuddy");
    ctx.db.prepare(`
      INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body)
      VALUES (1, '<priv-1@example.com>', 'Privacy Mail', 'alice@example.com', 'bob@example.com', ?, ?)
    `).run(new Date().toISOString(), secretEmailBody);

    const created = await manager.createRun({
      clientRequestId: "crq_priv_1",
      providerId: "workbuddy",
      sourceKind: "email",
      prompt: secretPrompt,
      meta: { emailId: 1 },
    });
    await waitUntil(
      () => manager.store.getRun(created.run.runId)?.status === "completed",
      { label: "privacy run completed" },
    );

    // Verify the mock actually emitted the secret assistant markdown before asserting /api/status redacts it.
    const detail = manager.getRunDetail(created.run.runId);
    assert.ok(detail.turns[0].assistantMarkdown.includes(secretMarkdown));

    const afterRes = await app.inject({ method: "GET", url: "/api/status", headers });
    assert.equal(afterRes.statusCode, 200);
    const afterJson = afterRes.json();

    assert.deepEqual(Object.keys(afterJson.agent_runtime).sort(), [
      "active_runs",
      "default_provider_id",
      "enabled_providers",
      "last_error_code",
      "totals_by_status",
      "warm_workers",
    ]);
    assert.equal(afterJson.agent_runtime.default_provider_id, "workbuddy");
    assert.deepEqual(afterJson.agent_runtime.enabled_providers, ["workbuddy"]);
    assert.equal(afterJson.agent_runtime.active_runs, 0);
    assert.equal(afterJson.agent_runtime.totals_by_status.completed, 1);
    assert.equal(afterJson.agent_runtime.last_error_code, null);

    const healthyComp = afterJson.components.find((c) => c.id === "automation.agent");
    assert.equal(healthyComp.state, "healthy");
    assert.ok(ALLOWED_STATUS_STATES.has(healthyComp.state));

    const serialized = JSON.stringify(afterJson);
    assert.equal(serialized.includes(secretPrompt), false);
    assert.equal(serialized.includes(secretMarkdown), false);
    assert.equal(serialized.includes(secretEmailBody), false);
    assert.equal(serialized.includes(localApiToken), false);
    assertNoHomePathLeak(serialized, ctx.home);

    // Flipping auth_required immediately maps automation.agent to needs_action
    discovery.markAuthRequired("workbuddy");
    const needsActionRes = await app.inject({ method: "GET", url: "/api/status", headers });
    assert.equal(needsActionRes.statusCode, 200);
    const needsActionComp = needsActionRes.json().components.find((c) => c.id === "automation.agent");
    assert.equal(needsActionComp.state, "needs_action");
    assert.ok(ALLOWED_STATUS_STATES.has(needsActionComp.state));
  });

  it("maps runtime storage failure to failed state while staying inside the 7-state closed set", async () => {
    const localApiToken = "SECRET_ERR_TOKEN_111";
    const failingManager = {
      getSanitizedStatusSummary() {
        const err = new Error(`SQLITE_CANTOPEN ${ctx.home}/data/mail.db`);
        err.code = "AGENT_RUNTIME_STORAGE_ERROR";
        throw err;
      },
      listProviders() {
        return { providers: [] };
      },
      async close() {},
    };

    app = await buildWebuiServer({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      backgroundSync: false,
      localApiToken,
      agentRuntimeManager: failingManager,
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/status",
      headers: {
        host: "127.0.0.1:12345",
        "x-coremail-local-token": localApiToken,
      },
    });
    assert.equal(res.statusCode, 200);
    const json = res.json();
    const agentComp = json.components.find((c) => c.id === "automation.agent");
    assert.equal(agentComp.state, "failed");
    assert.ok(ALLOWED_STATUS_STATES.has(agentComp.state));
    assertNoHomePathLeak(JSON.stringify(json), ctx.home);
    assert.equal(JSON.stringify(json).includes(localApiToken), false);
  });
});
