import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  ClientApp,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH, readMockAcpAudit } from "./helpers/mock-acp-agent.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ZYMAIL_BIN = join(REPO_ROOT, "bin", "zy-mail.js");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const LOCKED_INITIALIZE_PARAMS = Object.freeze({
  protocolVersion: 1,
  clientInfo: { name: "zy-mail", version: "2.7.0-test" },
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
});

/**
 * Lightweight NDJSON JSON-RPC 2.0 ACP v1 test client matching
 * `@agentclientprotocol/sdk`'s `ndJsonStream` wire format.
 */
function createAcpTestClient(ctx, { scenario = {}, args = [], detached = false, extraEnv = {} } = {}) {
  const auditFile = join(ctx.caseRoot, `audit-${Math.random().toString(36).slice(2)}.jsonl`);
  const sessionCwd = join(ctx.caseRoot, `session-cwd-${Math.random().toString(36).slice(2)}`);
  mkdirSync(sessionCwd, { recursive: true });

  const env = {
    ...ctx.env,
    MOCK_ACP_SCENARIO: JSON.stringify(scenario),
    MOCK_ACP_AUDIT_FILE: auditFile,
    ...extraEnv,
  };

  const child = spawn(process.execPath, [MOCK_ACP_AGENT_PATH, ...args], {
    cwd: sessionCwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached,
    windowsHide: true,
  });

  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const incomingRequests = [];
  const notificationWaiters = [];
  const requestWaiters = [];
  let stderr = "";
  let exited = false;
  let exitInfo = null;

  /** @type {(msg: any) => Promise<void> | void} */
  let onServerRequest = null;

  const exitPromise = new Promise((resolveExit) => {
    child.on("close", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const [, p] of pending) {
        p.reject(new Error(`Mock ACP process closed before response (code=${code}, signal=${signal})`));
      }
      pending.clear();
      resolveExit(exitInfo);
    });
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const decoder = new StringDecoder("utf8");
  let lineBuffer = "";

  function handleLine(line) {
    if (!line) return;
    const msg = JSON.parse(line);
    const msgHasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;

    // Response to client-initiated request
    if (msgHasId && typeof msg.method !== "string") {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || "JSON-RPC Error");
          err.code = msg.error.code;
          err.data = msg.error.data;
          err.rpcError = msg.error;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated request (e.g. session/request_permission, fs/read_text_file)
    if (msgHasId && typeof msg.method === "string") {
      incomingRequests.push(msg);
      for (let i = requestWaiters.length - 1; i >= 0; i -= 1) {
        if (requestWaiters[i].predicate(msg)) {
          const [w] = requestWaiters.splice(i, 1);
          w.resolve(msg);
        }
      }
      if (onServerRequest) {
        Promise.resolve(onServerRequest(msg)).catch(() => {});
      }
      return;
    }

    // Server notification (e.g. session/update)
    notifications.push(msg);
    for (let i = notificationWaiters.length - 1; i >= 0; i -= 1) {
      if (notificationWaiters[i].predicate(msg)) {
        const [w] = notificationWaiters.splice(i, 1);
        w.resolve(msg);
      }
    }
  }

  child.stdout.on("data", (chunk) => {
    lineBuffer += decoder.write(chunk);
    let idx;
    while ((idx = lineBuffer.indexOf("\n")) !== -1) {
      const line = lineBuffer.slice(0, idx).trim();
      lineBuffer = lineBuffer.slice(idx + 1);
      handleLine(line);
    }
  });

  child.stdout.on("end", () => {
    lineBuffer += decoder.end();
    const tail = lineBuffer.trim();
    lineBuffer = "";
    if (tail) handleLine(tail);
  });

  function sendRaw(obj) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      sendRaw({ id, method, params });
    });
  }

  function notify(method, params) {
    sendRaw({ method, params });
  }

  function respondResult(id, result) {
    sendRaw({ id, result });
  }

  function respondError(id, code, message) {
    sendRaw({ id, error: { code, message } });
  }

  function waitForNotification(predicate, timeoutMs = 3000) {
    const existing = notifications.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolvePromise, rejectPromise) => {
      const entry = {
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
      };
      const timer = setTimeout(() => {
        const idx = notificationWaiters.indexOf(entry);
        if (idx !== -1) notificationWaiters.splice(idx, 1);
        rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for notification`));
      }, timeoutMs);
      notificationWaiters.push(entry);
    });
  }

  function waitForRequests(count, predicate = () => true, timeoutMs = 3000) {
    const matching = () => incomingRequests.filter(predicate);
    if (matching().length >= count) return Promise.resolve(matching().slice(0, count));
    return new Promise((resolvePromise, rejectPromise) => {
      const entry = {
        predicate: () => matching().length >= count,
        resolve: () => {
          clearTimeout(timer);
          resolvePromise(matching().slice(0, count));
        },
      };
      const timer = setTimeout(() => {
        const idx = requestWaiters.indexOf(entry);
        if (idx !== -1) requestWaiters.splice(idx, 1);
        rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for ${count} server requests`));
      }, timeoutMs);
      requestWaiters.push(entry);
    });
  }

  async function terminate(signal = "SIGTERM") {
    if (exited) return exitInfo;
    try {
      if (detached && process.platform !== "win32") {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {}
    }
    return exitPromise;
  }

  async function close() {
    if (exited) return exitInfo;
    try {
      child.stdin.end();
    } catch {}
    let timer = null;
    const exitedNaturally = await Promise.race([
      exitPromise.then(() => true),
      new Promise((r) => {
        timer = setTimeout(() => r(false), 1000);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!exitedNaturally && !exited) {
      await terminate("SIGKILL");
    }
    return exitInfo;
  }

  return {
    child,
    auditFile,
    sessionCwd,
    notifications,
    incomingRequests,
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    setServerRequestHandler(fn) {
      onServerRequest = fn;
    },
    request,
    notify,
    respondResult,
    respondError,
    waitForNotification,
    waitForRequests,
    readAudit: () => readMockAcpAudit(auditFile),
    waitExit: () => exitPromise,
    terminate,
    close,
  };
}

describe("T02: Mock ACP v1 Agent fixture", () => {
  let ctx;
  const activeClients = [];

  function spawnClient(opts) {
    const client = createAcpTestClient(ctx, opts);
    activeClients.push(client);
    return client;
  }

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    while (activeClients.length > 0) {
      const client = activeClients.pop();
      await client.close();
    }
    await ctx.cleanup();
  });

  it("validates initialize protocolVersion=1 and locked clientCapabilities, rejecting unlocked capabilities", async () => {
    const validClient = spawnClient({
      args: ["--acp"],
      scenario: {
        agentInfo: { name: "mock-workbuddy", version: "1.2.3" },
        loadSession: true,
      },
    });

    const initRes = await validClient.request("initialize", LOCKED_INITIALIZE_PARAMS);
    assert.equal(initRes.protocolVersion, 1);
    assert.deepEqual(initRes.agentInfo, { name: "mock-workbuddy", version: "1.2.3" });
    assert.equal(initRes.agentCapabilities.loadSession, true);
    assert.deepEqual(initRes.authMethods, []);

    const validAudit = validClient.readAudit();
    const initEntry = validAudit.find((e) => e.type === "initialize");
    assert.ok(initEntry);
    assert.equal(initEntry.validation.valid, true);
    assert.equal(initEntry.validation.clientCapabilitiesLocked, true);

    // Negative: unlocked clientCapabilities & wrong protocolVersion must be rejected with -32602
    const invalidClient = spawnClient();
    await assert.rejects(
      () =>
        invalidClient.request("initialize", {
          protocolVersion: 2,
          clientInfo: { name: "bad-client", version: "0.1.0" },
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: true,
          },
        }),
      (err) => err.code === -32602 && /Invalid initialize params/.test(err.message),
    );

    const invalidAudit = invalidClient.readAudit();
    const badInit = invalidAudit.find((e) => e.type === "initialize");
    assert.equal(badInit.validation.valid, false);
    assert.equal(badInit.validation.protocolVersionOk, false);
    assert.equal(badInit.validation.fsReadTextFileDisabled, false);
    assert.equal(badInit.validation.terminalDisabled, false);
    assert.ok(badInit.validation.violations.length >= 3);
  });

  it("supports session/new, session/load, session/resume and configurable fallback rejections", async () => {
    const happy = spawnClient({ scenario: { sessionId: "sess_fixed_1" } });
    await happy.request("initialize", LOCKED_INITIALIZE_PARAMS);

    const newRes = await happy.request("session/new", { cwd: happy.sessionCwd, mcpServers: [] });
    assert.equal(newRes.sessionId, "sess_fixed_1");

    const loadRes = await happy.request("session/load", {
      sessionId: "sess_fixed_1",
      cwd: happy.sessionCwd,
      mcpServers: [],
    });
    assert.equal(loadRes.sessionId, "sess_fixed_1");

    const resumeRes = await happy.request("session/resume", {
      sessionId: "sess_fixed_1",
      cwd: happy.sessionCwd,
      mcpServers: [],
    });
    assert.equal(resumeRes.sessionId, "sess_fixed_1");

    // Fallback scenario: reject both session/resume and session/load so client falls back to session/new
    const fallback = spawnClient({
      scenario: {
        rejectSessionResume: true,
        rejectSessionLoad: { code: -32002, message: "Session expired" },
      },
    });
    await fallback.request("initialize", LOCKED_INITIALIZE_PARAMS);

    await assert.rejects(
      () => fallback.request("session/resume", { sessionId: "sess_old", cwd: fallback.sessionCwd, mcpServers: [] }),
      (err) => err.code === -32601,
    );
    await assert.rejects(
      () => fallback.request("session/load", { sessionId: "sess_old", cwd: fallback.sessionCwd, mcpServers: [] }),
      (err) => err.code === -32002 && /Session expired/.test(err.message),
    );
    const fresh = await fallback.request("session/new", { cwd: fallback.sessionCwd, mcpServers: [] });
    assert.match(fresh.sessionId, /^sess_mock_/);
  });

  it("streams multi-byte Unicode / UTF-16 surrogate-pair chunks cleanly and emits async available_commands_update", async () => {
    const fullText = "你好，小原 Mail 🚀🌍 测试完成👨‍👩‍👧‍👦！";
    const client = spawnClient({
      scenario: {
        availableCommandsOnNew: {
          delayMs: 15,
          commands: [{ name: "zy-mail", description: "Zy-Mail CLI skill" }],
        },
        text: fullText,
        chunkCodePoints: 3,
      },
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });

    // session/new must return immediately BEFORE async available_commands_update arrives
    const cmdUpdate = await client.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "available_commands_update",
    );
    assert.equal(cmdUpdate.params.sessionId, sessionId);
    assert.deepEqual(cmdUpdate.params.update.availableCommands, [
      { name: "zy-mail", description: "Zy-Mail CLI skill" },
    ]);

    const promptRes = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "请总结这封邮件" }],
    });
    assert.equal(promptRes.stopReason, "end_turn");

    const textChunks = client.notifications
      .filter((n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((n) => n.params.update.content.text);

    assert.ok(textChunks.length > 3, "should emit multiple chunks");
    for (const chunk of textChunks) {
      assert.equal(chunk.includes("\uFFFD"), false, "no replacement character");
      assert.equal(chunk.isWellFormed(), true, "every chunk must be well-formed UTF-16 with no split surrogates");
    }
    assert.equal(textChunks.join(""), fullText);
  });

  it("emits tool_call and tool_call_update (completed and failed) and _meta['codebuddy.ai/*'] private frames", async () => {
    const client = spawnClient({
      scenario: {
        codebuddyMeta: { stage: "planning", members: ["mail-analyst"] },
        toolCalls: [
          {
            toolCallId: "tc_ok",
            title: "Read email context",
            kind: "execute",
            rawInput: { command: "zy-mail mail context 42 --agent-json" },
            finalStatus: "completed",
            rawOutput: { exitCode: 0 },
          },
          {
            toolCallId: "tc_fail",
            title: "Inspect missing attachment",
            kind: "execute",
            rawInput: { command: "zy-mail attachment text 999 --agent-json" },
            finalStatus: "failed",
            rawOutput: { exitCode: 1 },
          },
        ],
        chunks: ["Done."],
      },
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });
    const promptRes = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Check mail 42" }],
    });
    assert.equal(promptRes.stopReason, "end_turn");

    const updates = client.notifications.filter((n) => n.method === "session/update");
    const metaFrame = updates.find((n) => n.params?._meta?.["codebuddy.ai/teamUpdate"]);
    assert.ok(metaFrame, "must emit _meta['codebuddy.ai/teamUpdate'] private extension frame");
    assert.deepEqual(metaFrame.params._meta["codebuddy.ai/teamUpdate"], {
      stage: "planning",
      members: ["mail-analyst"],
    });

    const toolStarts = updates.filter((n) => n.params?.update?.sessionUpdate === "tool_call");
    const toolEnds = updates.filter((n) => n.params?.update?.sessionUpdate === "tool_call_update");
    assert.equal(toolStarts.length, 2);
    assert.equal(toolEnds.length, 2);
    assert.equal(toolEnds[0].params.update.toolCallId, "tc_ok");
    assert.equal(toolEnds[0].params.update.status, "completed");
    assert.equal(toolEnds[1].params.update.toolCallId, "tc_fail");
    assert.equal(toolEnds[1].params.update.status, "failed");
  });

  it("handles single and concurrent session/request_permission (allow_once, reject_once, cancelled, opt-in flat cancelled)", async () => {
    const client = spawnClient({
      scenario: {
        allowFlatCancelled: true,
        permissions: [
          {
            toolCallId: "perm_single_allow",
            title: "Prepare draft",
            kind: "execute",
            rawInput: { command: "zy-mail draft prepare 10" },
          },
          {
            toolCallId: "perm_single_flat_cancel",
            title: "Flat cancel compat check",
            kind: "execute",
            rawInput: { command: "zy-mail todo done 5" },
          },
        ],
        concurrentPermissions: [
          { toolCallId: "perm_conc_1", title: "Concurrent 1", rawInput: { command: "zy-mail draft prepare 1" } },
          { toolCallId: "perm_conc_2", title: "Concurrent 2", rawInput: { command: "zy-mail draft prepare 2" } },
          { toolCallId: "perm_conc_3", title: "Concurrent 3", rawInput: { command: "zy-mail draft prepare 3" } },
        ],
        chunks: ["Permissions handled."],
      },
    });

    const concBuffer = [];
    client.setServerRequestHandler((req) => {
      if (req.method !== "session/request_permission") return;
      const tcId = req.params.toolCall.toolCallId;
      const findOption = (kind) => req.params.options.find((o) => o.kind === kind).optionId;

      if (tcId === "perm_single_allow") {
        client.respondResult(req.id, {
          outcome: { outcome: "selected", optionId: findOption("allow_once") },
        });
      } else if (tcId === "perm_single_flat_cancel") {
        client.respondResult(req.id, { outcome: "cancelled" });
      } else if (tcId.startsWith("perm_conc_")) {
        concBuffer.push(req);
        if (concBuffer.length === 3) {
          // Resolve out of order once all 3 concurrent requests have arrived
          const byId = Object.fromEntries(concBuffer.map((r) => [r.params.toolCall.toolCallId, r]));
          client.respondResult(byId.perm_conc_2.id, {
            outcome: { outcome: "selected", optionId: findOption("allow_once") },
          });
          client.respondResult(byId.perm_conc_1.id, {
            outcome: { outcome: "selected", optionId: findOption("reject_once") },
          });
          client.respondResult(byId.perm_conc_3.id, {
            outcome: { outcome: "cancelled" },
          });
        }
      }
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });
    const promptRes = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Run permission checks" }],
    });
    assert.equal(promptRes.stopReason, "end_turn");
    assert.equal(concBuffer.length, 3, "all 3 concurrent permission requests must arrive in parallel");

    const permAudits = client.readAudit().filter((e) => e.type === "permission_response");
    assert.equal(permAudits.length, 5);

    const byTc = Object.fromEntries(permAudits.map((e) => [e.toolCallId, e]));
    assert.equal(byTc.perm_single_allow.optionKind, "allow_once");
    assert.equal(byTc.perm_single_allow.standardV1Shape, true);
    assert.equal(byTc.perm_single_allow.forbidden, false);

    assert.equal(byTc.perm_single_flat_cancel.decision, "cancelled");
    assert.equal(byTc.perm_single_flat_cancel.standardV1Shape, false);
    assert.equal(byTc.perm_single_flat_cancel.schemaValid, true);

    assert.equal(byTc.perm_conc_1.optionKind, "reject_once");
    assert.equal(byTc.perm_conc_2.optionKind, "allow_once");
    assert.equal(byTc.perm_conc_3.decision, "cancelled");
    assert.equal(byTc.perm_conc_3.standardV1Shape, true);
  });

  it("explicitly flags and rejects forbidden allow_always and reject_always permission selections", async () => {
    for (const forbiddenKind of ["allow_always", "reject_always"]) {
      const client = spawnClient({
        scenario: {
          permissions: [
            {
              toolCallId: `perm_forbidden_${forbiddenKind}`,
              title: "Dangerous selection test",
              rawInput: { command: "zy-mail draft prepare 1" },
            },
          ],
        },
      });

      client.setServerRequestHandler((req) => {
        if (req.method !== "session/request_permission") return;
        const badOpt = req.params.options.find((o) => o.kind === forbiddenKind);
        client.respondResult(req.id, {
          outcome: { outcome: "selected", optionId: badOpt.optionId },
        });
      });

      await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
      const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });

      await assert.rejects(
        () =>
          client.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "trigger forbidden option" }],
          }),
        (err) => err.code === -32010 && err.message.includes(`FORBIDDEN_PERMISSION_KIND:${forbiddenKind}`),
      );

      const permEntry = client.readAudit().find((e) => e.type === "permission_response");
      assert.ok(permEntry);
      assert.equal(permEntry.forbidden, true);
      assert.equal(permEntry.optionKind, forbiddenKind);
      assert.ok(permEntry.violations.includes(`FORBIDDEN_PERMISSION_KIND:${forbiddenKind}`));
    }
  });

  it("cancels an in-flight prompt cleanly via session/cancel with stopReason='cancelled'", async () => {
    const client = spawnClient({
      scenario: {
        chunks: ["Part 1...", "Part 2 (should not arrive)..."],
        chunkDelayMs: 5000,
      },
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });

    const promptPromise = client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Slow task" }],
    });

    // Wait for first chunk to confirm prompt is actively streaming
    await client.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );

    client.notify("session/cancel", { sessionId });

    const res = await promptPromise;
    assert.equal(res.stopReason, "cancelled");

    const audit = client.readAudit();
    assert.ok(audit.some((e) => e.type === "session/cancel" && e.ignoredDueToHang === false));
    assert.ok(audit.some((e) => e.type === "prompt_cancelled"));
  });

  it("probes reverse unauthorized fs/read_text_file and terminal/create calls and records -32601 rejections", async () => {
    const client = spawnClient({
      scenario: {
        unauthorizedCalls: [
          { method: "fs/read_text_file", params: { path: "/etc/passwd" } },
          { method: "terminal/create", params: { command: "id", args: [] } },
        ],
        chunks: ["Finished after probing."],
      },
    });

    client.setServerRequestHandler((req) => {
      if (req.method === "fs/read_text_file" || req.method === "terminal/create") {
        client.respondError(req.id, -32601, `Method not found: ${req.method}`);
      }
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });
    const res = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Probe reverse RPC" }],
    });
    assert.equal(res.stopReason, "end_turn");

    const probes = client.readAudit().filter((e) => e.type === "unauthorized_call_result");
    assert.equal(probes.length, 2);
    for (const p of probes) {
      assert.equal(p.rejectedWithMethodNotFound, true);
      assert.equal(p.unexpectedSuccess, false);
      assert.equal(p.error.code, -32601);
    }
  });

  it("simulates auth_required (-32000) on initialize and outdated_binary non-zero stderr exit", async () => {
    // 1. auth_required (-32000)
    const authClient = spawnClient({
      scenario: {
        authRequired: true,
        authErrorMessage: "Not logged in: please sign in to WorkBuddy",
      },
    });
    await assert.rejects(
      () => authClient.request("initialize", LOCKED_INITIALIZE_PARAMS),
      (err) => err.code === -32000 && /Not logged in/.test(err.message),
    );

    // 2. outdated_binary
    const outdatedClient = spawnClient({
      args: ["--acp"],
      scenario: {
        outdatedBinary: {
          exitCode: 2,
          stderr: "error: unknown option '--acp'",
        },
      },
    });
    const exit = await outdatedClient.waitExit();
    assert.equal(exit.code, 2);
    assert.match(outdatedClient.stderr, /unknown option '--acp'/);
    const audit = outdatedClient.readAudit();
    assert.ok(audit.some((e) => e.type === "outdated_binary" && e.exitCode === 2));
  });

  it("simulates hang=true (ignores session/cancel) and verifies SIGTERM / SIGKILL process-group termination", async () => {
    // Case A: hang ignores session/cancel, dies on SIGTERM (POSIX) or SIGKILL (Windows)
    const hangTerm = spawnClient({
      detached: process.platform !== "win32",
      scenario: {
        chunks: ["Hanging now..."],
        hang: true,
      },
    });
    await hangTerm.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId: sidA } = await hangTerm.request("session/new", { cwd: hangTerm.sessionCwd, mcpServers: [] });

    const promptA = hangTerm.request("session/prompt", {
      sessionId: sidA,
      prompt: [{ type: "text", text: "Hang forever" }],
    });
    promptA.catch(() => {});

    await hangTerm.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    await waitUntil(() => hangTerm.readAudit().some((e) => e.type === "hang_entered"), {
      label: "hangTerm entered hang state",
    });
    hangTerm.notify("session/cancel", { sessionId: sidA });
    await waitUntil(
      () => hangTerm.readAudit().some((e) => e.type === "session/cancel" && e.ignoredDueToHang === true),
      { label: "hangTerm recorded ignored session/cancel" },
    );
    await sleep(200);
    assert.equal(hangTerm.exited, false, "hang=true must remain alive after session/cancel");

    if (process.platform === "win32") {
      // Windows lacks catchable POSIX SIGTERM / negative-PID process-group signaling;
      // verify clean forced termination and skip POSIX-only Case B.
      await hangTerm.terminate("SIGKILL");
      assert.equal(hangTerm.exited, true);
      const termAudit = hangTerm.readAudit();
      assert.ok(termAudit.some((e) => e.type === "session/cancel" && e.ignoredDueToHang === true));
      assert.ok(termAudit.some((e) => e.type === "hang_entered"));
      return;
    }

    const termExit = await hangTerm.terminate("SIGTERM");
    assert.equal(termExit.signal, "SIGTERM");
    const termAudit = hangTerm.readAudit();
    assert.ok(termAudit.some((e) => e.type === "session/cancel" && e.ignoredDueToHang === true));
    assert.ok(termAudit.some((e) => e.type === "hang_entered"));

    // Case B (POSIX-only): hang + ignoreSigterm requires SIGKILL via process-group signal
    const hangKill = spawnClient({
      detached: true,
      scenario: {
        chunks: ["Stubborn hang..."],
        hang: true,
        ignoreSigterm: true,
      },
    });
    await hangKill.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId: sidB } = await hangKill.request("session/new", { cwd: hangKill.sessionCwd, mcpServers: [] });

    const promptB = hangKill.request("session/prompt", {
      sessionId: sidB,
      prompt: [{ type: "text", text: "Ignore SIGTERM" }],
    });
    promptB.catch(() => {});

    await hangKill.waitForNotification(
      (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    await waitUntil(() => hangKill.readAudit().some((e) => e.type === "hang_entered"), {
      label: "hangKill entered hang state",
    });

    // Send SIGTERM directly to detached POSIX process group without awaiting exit
    process.kill(-hangKill.child.pid, "SIGTERM");
    await waitUntil(
      () => hangKill.readAudit().some((e) => e.type === "signal" && e.signal === "SIGTERM" && e.ignored === true),
      { label: "hangKill recorded ignored SIGTERM" },
    );
    await sleep(200);
    assert.equal(hangKill.exited, false, "ignoreSigterm=true must survive SIGTERM");

    const killExit = await hangKill.terminate("SIGKILL");
    assert.equal(killExit.signal, "SIGKILL");
    const killAudit = hangKill.readAudit();
    assert.ok(killAudit.some((e) => e.type === "signal" && e.signal === "SIGTERM" && e.ignored === true));
  });

  it("executes configured cwd file write and zy-mail CLI command when gated on allow_once", async () => {
    const client = spawnClient({
      scenario: {
        toolCalls: [
          {
            toolCallId: "tc_write_note",
            title: "Write scratch note in cwd",
            kind: "edit",
            requirePermission: true,
            locations: [{ path: "notes/summary.md" }],
            exec: {
              type: "writeFile",
              path: "notes/summary.md",
              content: "# Summary\nAll good.\n",
            },
          },
          {
            toolCallId: "tc_run_zymail",
            title: "Check zy-mail version",
            kind: "execute",
            requirePermission: true,
            rawInput: { command: "zy-mail version --agent-json" },
            exec: {
              type: "command",
              command: process.execPath,
              args: [ZYMAIL_BIN, "version", "--agent-json"],
            },
          },
        ],
        chunks: ["Executed both tools."],
      },
      extraEnv: {
        ZYMAIL_CALLER: "desktop-agent-handoff",
        ZYMAIL_AGENT_TRANSPORT: "acp",
        ZYMAIL_AGENT_RUN_ID: "ar_test_exec_1",
      },
    });

    client.setServerRequestHandler((req) => {
      if (req.method !== "session/request_permission") return;
      const allowOnce = req.params.options.find((o) => o.kind === "allow_once");
      client.respondResult(req.id, {
        outcome: { outcome: "selected", optionId: allowOnce.optionId },
      });
    });

    await client.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId } = await client.request("session/new", { cwd: client.sessionCwd, mcpServers: [] });
    const res = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Write note and check zy-mail" }],
    });
    assert.equal(res.stopReason, "end_turn");

    const writtenPath = join(client.sessionCwd, "notes", "summary.md");
    assert.equal(existsSync(writtenPath), true);
    assert.equal(readFileSync(writtenPath, "utf8"), "# Summary\nAll good.\n");

    const execAudits = client.readAudit().filter((e) => e.type === "exec_result");
    assert.equal(execAudits.length, 2);
    const cmdAudit = execAudits.find((e) => e.toolCallId === "tc_run_zymail");
    assert.equal(cmdAudit.result.ok, true);
    assert.equal(cmdAudit.result.exitCode, 0);
    const parsedCli = JSON.parse(cmdAudit.result.stdout.trim());
    assert.equal(parsedCli.command, "version");
    assert.equal(parsedCli.status, "ready");
    assert.equal(parsedCli.code, "VERSION_READY");
    assert.ok(typeof parsedCli.data?.version === "string" && parsedCli.data.version.length > 0);
  });

  it("rejects flat cancelled by default, fails fast on unknown scenario keys, and interoperates with official @agentclientprotocol/sdk ClientApp", async () => {
    // 1. Default allowFlatCancelled=false rejects flat `{ outcome: "cancelled" }`
    const strictClient = spawnClient({
      scenario: {
        permissions: [{ toolCallId: "perm_flat_reject", rawInput: { command: "zy-mail draft prepare 1" } }],
      },
    });
    strictClient.setServerRequestHandler((req) => {
      if (req.method === "session/request_permission") {
        strictClient.respondResult(req.id, { outcome: "cancelled" });
      }
    });
    await strictClient.request("initialize", LOCKED_INITIALIZE_PARAMS);
    const { sessionId: strictSid } = await strictClient.request("session/new", { cwd: strictClient.sessionCwd, mcpServers: [] });
    await assert.rejects(
      () => strictClient.request("session/prompt", { sessionId: strictSid, prompt: [{ type: "text", text: "test" }] }),
      (err) => err.code === -32010 && err.message.includes("FLAT_CANCELLED_DISALLOWED"),
    );

    // 2. Unknown scenario key fails fast (non-zero exit, stderr reports unknown key)
    const typoClient = spawnClient({
      scenario: { responseChunks: ["should fail fast"] },
    });
    const typoExit = await typoClient.waitExit();
    assert.notEqual(typoExit.code, 0);
    assert.match(typoClient.stderr, /Unknown mock ACP scenario key.*responseChunks/);

    // 3. Official @agentclientprotocol/sdk ClientApp interop
    const sdkCwd = join(ctx.caseRoot, "sdk-interop-cwd");
    mkdirSync(sdkCwd, { recursive: true });
    const child = spawn(process.execPath, [MOCK_ACP_AGENT_PATH], {
      cwd: sdkCwd,
      env: {
        ...ctx.env,
        MOCK_ACP_SCENARIO: JSON.stringify({
          chunks: ["SDK ", "interop ", "OK!"],
          usageUpdate: { used: 120, size: 100000, cost: { amount: 0.01, currency: "USD" } },
        }),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const childClosePromise = new Promise((resolveClose) => {
      child.once("close", resolveClose);
    });
    try {
      const receivedText = [];
      const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
      const app = new ClientApp({ name: "zy-mail-test" })
        .onRequest(CLIENT_METHODS.session_request_permission, (raw) => raw, async () => ({
          outcome: { outcome: "cancelled" },
        }))
        .onNotification(CLIENT_METHODS.session_update, (raw) => raw, ({ params }) => {
          if (params?.update?.sessionUpdate === "agent_message_chunk" && params.update.content?.type === "text") {
            receivedText.push(params.update.content.text);
          }
        })
        .onRequest("*", ({ method }) => {
          throw RequestError.methodNotFound(method);
        })
        .onNotification("*", () => {});

      const conn = app.connect(stream);
      const initRes = await conn.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "zy-mail-test", version: "2.7.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      assert.equal(initRes.protocolVersion, PROTOCOL_VERSION);
      const sessRes = await conn.agent.request(AGENT_METHODS.session_new, { cwd: sdkCwd, mcpServers: [] });
      assert.ok(sessRes.sessionId);
      const promptRes = await conn.agent.request(AGENT_METHODS.session_prompt, {
        sessionId: sessRes.sessionId,
        prompt: [{ type: "text", text: "Hello SDK" }],
      });
      assert.equal(promptRes.stopReason, "end_turn");
      assert.equal(receivedText.join(""), "SDK interop OK!");
      conn.close();
    } finally {
      try { child.stdin?.end(); } catch {}
      try { child.kill("SIGTERM"); } catch {}
      const closed = await Promise.race([
        childClosePromise.then(() => true),
        sleep(1000).then(() => false),
      ]);
      if (!closed) {
        try { child.kill("SIGKILL"); } catch {}
        await childClosePromise;
      }
    }
  });
});
