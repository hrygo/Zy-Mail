import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const GUARD = resolve(import.meta.dirname, "../.codex/hooks/zy-mail-daily-guard.mjs");
const MARKER = "ZYMAIL_DAILY_GUARD_V1";
const RESUME_MARKER = "ZYMAIL_DAILY_RESUME_V1";
const SESSION = "daily-session-1";
const RUN = "daily-test-run-1";

function cstDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

function envelope(command, code, data, extra = {}) {
  return {
    schema_version: 1, product: "zy-mail", command, cli_version: "1.18.19",
    contract_version: "1.0", status: "ready", code, message: "fixture result",
    retryable: false,
    side_effects: {
      local_read: true, remote_read: false, local_write: command === "daily",
      remote_write: false, external_notification: false, destructive_remote: false,
    },
    data, warnings: [], next_action: null, ...extra,
  };
}

function fixture(t, { empty = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zymail-daily-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const zymailHome = join(root, "zymail");
  const bin = join(root, "bin");
  const guardDir = join(root, "guard");
  const configPath = join(root, "fake-config.json");
  const callsPath = join(root, "fake-calls.jsonl");
  const inputsPath = join(root, "fake-inputs.jsonl");
  const briefingPath = join(zymailHome, "data", "agent-briefing.json");
  for (const dir of [home, bin, join(zymailHome, "data"), guardDir]) mkdirSync(dir, { recursive: true });

  const date = cstDate();
  const cursor = { start_exclusive: 10, end_inclusive: empty ? 10 : 11, committed: true };
  const counts = { total: empty ? 0 : 1, p0: 0, p1: empty ? 0 : 1, p2: 0 };
  const briefing = {
    schema_version: 2, pipeline: "daily", source: "local-db", run_id: RUN,
    generated_at: `${date}T08:00:00+08:00`, meta: { date }, cursor, new_count: counts.total,
    emails: empty ? [] : [{ mail_index: 11, message_id: "fixture-message", level: "P1" }],
  };
  const data = {
    date, report_date: date, pipeline: "daily", phase: "mechanical", run_id: RUN,
    cursor, counts, paths: { briefing: briefingPath },
  };
  const config = {
    runSessionEmpty: empty,
    daily: { exit: 0, envelope: envelope("daily", "DAILY_BRIEFING_READY", data, {
      next_action: { code: "ANALYZE_BRIEFING", briefing_path: briefingPath },
    }) },
    deploy: { exit: 0, envelope: envelope("deploy", "DEPLOY_COMPLETED", {
      ...data, phase: "complete",
    }) },
    timeline: { exit: 0, envelope: envelope("pipeline", "PIPELINE_TIMELINE_READY", {
      run_id: RUN, pipeline: "daily", status: "completed", events: [{ event_name: "deploy_started" }],
    }) },
    verify: { exit: 0, envelope: envelope("pipeline", "PIPELINE_VERIFICATION_READY", {
      ok: true, run_id: RUN, pipeline: "daily", run_status: "completed",
      require_deploy: true, counts, cursor, checks: [{ name: "pipeline_run", status: "ready" }],
    }) },
    "analysis-submit": { exit: 0, envelope: envelope("pipeline", "PIPELINE_ANALYSIS_ACCEPTED", {
      run_id: RUN, analysis_contract: "agent-analysis-v2", analysis_hash: `sha256:${"a".repeat(64)}`,
    }) },
  };
  writeFileSync(briefingPath, JSON.stringify(briefing));
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(bin, "zy-mail"), `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + "\n");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
if (stdin) fs.appendFileSync(process.env.FAKE_INPUTS, JSON.stringify({ args, stdin }) + "\n");
const config = JSON.parse(fs.readFileSync(process.env.FAKE_CONFIG, "utf8"));

function emit(status, code, data, exit) {
  process.stdout.write(JSON.stringify({
    schema_version: 1, product: "zy-mail", command: "pipeline", cli_version: "1.18.19",
    contract_version: "1.0", status, code, message: "fake run session",
    retryable: false,
    side_effects: { local_read: true, remote_read: false, local_write: status === "ready",
      remote_write: false, external_notification: false, destructive_remote: false },
    data, warnings: [], next_action: null,
  }) + "\n");
  process.exitCode = exit;
}

if (args[0] === "pipeline" && args[1] === "run-session") {
  const request = JSON.parse(stdin || "{}");
  const override = (config.runSessionOverrides || {})[request.action + (request.stage ? ":" + request.stage : "")];
  if (override) {
    const output = override.raw === undefined ? JSON.stringify(override.envelope) + "\n" : override.raw;
    process.stdout.write(output);
    process.exitCode = override.exit;
  } else {
    const file = process.env.FAKE_RUN_SESSION;
    const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    const save = () => fs.writeFileSync(file, JSON.stringify(state));
    const fail = (code, exit = 1) => emit("failed", code, {}, exit);
    const view = (stage) => ({
      phase: state.phase,
      stage,
      attempts: stage === "submit" ? state.attempts : stage === "deploy" ? (state.deploy_attempted ? 1 : 0)
        : stage === "verify" ? (state.verification_attempted ? 1 : 0) : 0,
      status: stage === "submit" ? state.analysis_status : stage === "deploy" ? state.deploy_status
        : stage === "verify" ? state.verification_status : null,
    });
    if (request.action === "open") {
      if (state && state.run_id === request.run_id) emit("ready", "PIPELINE_RUN_SESSION_OPENED", {
        run_id: state.run_id, phase: state.phase, run_session_token: state.token, created: false,
      });
      else {
        const fresh = { run_id: request.run_id, phase: config.runSessionEmpty ? "empty" : "opened",
          token: "fake-token-" + request.run_id, attempts: 0, analysis_status: null,
          last_hash: null, deploy_attempted: false, deploy_status: null,
          verification_attempted: false, verification_status: null };
        fs.writeFileSync(file, JSON.stringify(fresh));
        emit("ready", "PIPELINE_RUN_SESSION_OPENED", {
          run_id: fresh.run_id, phase: fresh.phase, run_session_token: fresh.token, created: true,
        });
      }
    } else if (request.action === "state") {
      if (!state) emit("ready", "PIPELINE_RUN_SESSION_READY", { exists: false, run_id: request.run_id, phase: null });
      else if (request.run_session_token && request.run_session_token !== state.token) fail("SOURCE_NOT_AVAILABLE");
      else emit("ready", "PIPELINE_RUN_SESSION_READY", {
        exists: true, run_id: state.run_id, phase: state.phase,
        analysis_attempts: state.attempts, analysis_status: state.analysis_status,
        deploy_attempted: state.deploy_attempted, deploy_status: state.deploy_status,
        verification_attempted: state.verification_attempted, verification_status: state.verification_status,
      });
    } else if (!state) fail("SOURCE_NOT_AVAILABLE");
    else if (request.run_session_token !== state.token) fail("SOURCE_NOT_AVAILABLE");
    else if (request.action === "claim") {
      const stage = request.stage;
      if (stage === "start") {
        if (state.phase === "empty") fail("INVALID_ARGUMENT");
        else if (state.phase !== "opened") fail("IDEMPOTENCY_IN_PROGRESS");
        else { state.phase = "active"; save(); emit("ready", "PIPELINE_RUN_SESSION_CLAIMED", { run_session: view(stage) }); }
      } else if (stage === "submit") {
        if (state.attempts >= 2) { state.phase = "blocked"; save(); fail("INVALID_ARGUMENT"); }
        else if (state.last_hash && state.last_hash === request.input_hash) fail("IDEMPOTENCY_CONFLICT");
        else if (state.phase !== "active") fail("IDEMPOTENCY_IN_PROGRESS");
        else { state.attempts += 1; state.last_hash = request.input_hash; state.analysis_status = "unknown"; save();
          emit("ready", "PIPELINE_RUN_SESSION_CLAIMED", { run_session: view(stage) }); }
      } else if (stage === "deploy") {
        if (state.deploy_attempted) { state.deploy_status = "unknown"; save(); fail("IDEMPOTENCY_IN_PROGRESS"); }
        else if (state.phase !== "ready") fail("INVALID_ARGUMENT");
        else { state.deploy_attempted = true; state.deploy_status = "unknown"; state.phase = "deployed"; save();
          emit("ready", "PIPELINE_RUN_SESSION_CLAIMED", { run_session: view(stage) }); }
      } else if (stage === "verify") {
        if (state.verification_attempted) fail("IDEMPOTENCY_IN_PROGRESS");
        else if (state.phase !== "deployed") fail("INVALID_ARGUMENT");
        else { state.verification_attempted = true; state.verification_status = "unknown"; save();
          emit("ready", "PIPELINE_RUN_SESSION_CLAIMED", { run_session: view(stage) }); }
      } else fail("INVALID_ARGUMENT");
    } else if (request.action === "settle") {
      const stage = request.stage;
      if (stage === "submit") {
        if (state.attempts < 1) fail("INVALID_ARGUMENT");
        else {
          const outcome = request.outcome;
          state.analysis_status = outcome === "ok" ? "ready" : outcome === "rejected" ? "rejected" : "failed";
          if (outcome === "ok") state.phase = "ready";
          else if (outcome === "failed") state.phase = "blocked";
          save(); emit("ready", "PIPELINE_RUN_SESSION_SETTLED", { run_session: view(stage) });
        }
      } else if (stage === "deploy") {
        if (!state.deploy_attempted) fail("INVALID_ARGUMENT");
        else { state.deploy_status = request.outcome === "ok" ? "ready"
            : request.outcome === "sent_unverified" ? "sent_unverified" : "unknown";
          state.phase = "deployed"; save(); emit("ready", "PIPELINE_RUN_SESSION_SETTLED", { run_session: view(stage) }); }
      } else if (stage === "verify") {
        if (!state.verification_attempted) fail("INVALID_ARGUMENT");
        else { state.verification_status = request.outcome === "ok" ? "ready" : "failed";
          state.phase = request.outcome === "ok" ? "verified" : "blocked";
          save(); emit("ready", "PIPELINE_RUN_SESSION_SETTLED", { run_session: view(stage) }); }
      } else fail("INVALID_ARGUMENT");
    } else fail("INVALID_ARGUMENT");
  }
} else {
  const name = args[0] === "daily" || args[0] === "deploy" ? args[0] : args[0] === "pipeline" ? args[1] : "unexpected";
  const response = config[name];
  if (!response) {
    process.stderr.write("unexpected fake zy-mail command: " + JSON.stringify(args));
    process.exitCode = 97;
  } else {
    if (response.descendant_start_delay_ms)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, response.descendant_start_delay_ms);
    if (response.spawn_descendant) {
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
      child.unref();
      fs.writeFileSync(process.env.FAKE_DESCENDANT_PID, String(child.pid));
    }
    const output = response.raw === undefined ? JSON.stringify(response.envelope) + "\n" : response.raw;
    if (response.output_before_wait) fs.writeSync(1, output);
    if (response.wait_ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, response.wait_ms);
    if (!response.output_before_wait) process.stdout.write(output);
    process.exitCode = response.exit;
  }
}
`, { mode: 0o755 });

  const env = {
    HOME: home, ZYMAIL_HOME: zymailHome, ZYMAIL_HOME_DIR: zymailHome,
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    TMPDIR: root, PATH: bin, TZ: "Asia/Shanghai", ZYMAIL_DAILY_GUARD_DIR: guardDir,
    FAKE_CONFIG: configPath, FAKE_CALLS: callsPath, FAKE_INPUTS: inputsPath,
    FAKE_RUN_SESSION: join(root, "fake-run-session.json"),
  };
  return {
    root, config, briefing, briefingPath, env, date,
    saveConfig: () => writeFileSync(configPath, JSON.stringify(config)),
    saveBriefing: () => writeFileSync(briefingPath, JSON.stringify(briefing)),
    calls: () => existsSync(callsPath)
      ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
    inputs: () => existsSync(inputsPath)
      ? readFileSync(inputsPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
    runSession: () => JSON.parse(readFileSync(env.FAKE_RUN_SESSION, "utf8")),
    run: (args, input, timeout = 10_000) => spawnSync(process.execPath, [GUARD, ...args], {
      cwd: root, env, encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input),
      timeout,
    }),
    zyMail: (args, input) => spawnSync(join(bin, "zy-mail"), args, {
      cwd: root, env, encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input), timeout: 10_000,
    }),
  };
}

function hook(fx, event, session = SESSION, prompt) {
  const result = fx.run(["hook"], { hook_event_name: event, session_id: session, ...(prompt === undefined ? {} : { prompt }) });
  assert.equal(result.status, 0, `hook failed: ${result.stderr}`);
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

function register(fx, session = SESSION) {
  const result = hook(fx, "UserPromptSubmit", session,
    `Automation: ZyMail 邮件日报\nAutomation ID: zymail\n${MARKER}\n运行日报`);
  assert.equal(hook(fx, "Stop", session).decision, "block", "registration must confirm the Stop hook");
  return result;
}

function resumePrompt(session = SESSION, run = RUN) {
  return `${RESUME_MARKER}\nsession_id: ${session}\nrun_id: ${run}\n我授权在原会话续做此 run，不重跑 daily。`;
}

function submitResume(fx, { session = SESSION, run = RUN, prompt = resumePrompt(session, run), turn = "resume-turn-1" } = {}) {
  const result = fx.run(["hook"], { hook_event_name: "UserPromptSubmit", session_id: session, turn_id: turn, prompt });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function recoverableRun(fx) {
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  fx.config["analysis-submit"] = { exit: 1, envelope: envelope("pipeline", "INVALID_ARGUMENT",
    { failure_stage: "validate", business_write_started: false, retryable_repair: true }, {
      status: "failed",
      side_effects: { local_read: true, local_write: true, remote_read: false, remote_write: false,
        external_notification: false, destructive_remote: false },
      next_action: { code: "FIX_ANALYSIS_INPUT" },
    }) };
  fx.saveConfig();
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "first" } }));
  const path = join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`);
  const state = JSON.parse(readFileSync(path, "utf8"));
  // Simulate the host having blocked on an unreadable state while the CLI still
  // allows the one repair.
  state.phase = "blocked";
  state.block_code = "RUN_SESSION_UNAVAILABLE";
  writeFileSync(path, JSON.stringify(state));
  return { path, state, runSession: fx.runSession() };
}

function setRunSession(fx, change) {
  const path = fx.env.FAKE_RUN_SESSION;
  const state = JSON.parse(readFileSync(path, "utf8"));
  change(state);
  writeFileSync(path, JSON.stringify(state));
}

function acceptAnalysis(fx, session = SESSION) {
  return successful(fx.run(["submit", session], { run_id: RUN, semantic: { summary: "fixture analysis" } }),
    "PIPELINE_ANALYSIS_ACCEPTED");
}

function successful(result, code) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.code, code);
  return output;
}

function rejected(result) {
  assert.notEqual(result.status, null, result.error?.message || "guard did not exit");
  assert.notEqual(result.status, 0, result.stdout);
  assert.ok(result.stdout.trim() || result.stderr.trim(), "failure must report a reason");
}

function exitedWithOutput(result) {
  assert.notEqual(result.status, null, result.error?.message || "guard did not exit");
  assert.ok(result.stdout.trim() || result.stderr.trim(), "command must report its result");
}

function unfinished(stop) {
  if (stop.decision === "block") {
    assert.ok(typeof stop.reason === "string" && stop.reason.trim());
  } else {
    assert.match(stop.systemMessage || "", /未完成|未成功|失败|阻塞|未知|无法|不确定|异常|unverified|unknown|failed|blocked|incomplete|error/i);
  }
}

function terminalFailure(stop) {
  assert.notEqual(stop.decision, "block", "a terminal failure must not cause an endless Stop loop");
  assert.match(stop.systemMessage || "", /未完成|未成功|失败|阻塞|未知|无法|不确定|异常|unverified|unknown|failed|blocked|incomplete|error/i);
}

function allowed(stop) {
  assert.notEqual(stop.decision, "block", stop.reason);
  assert.doesNotMatch(stop.systemMessage || "", /未完成|未成功|失败|阻塞|未知|无法|不确定|异常|unverified|unknown|failed|blocked|incomplete|error/i);
}

function countCalls(fx, name) {
  return fx.calls().filter((args) => args[0] === name || (args[0] === "pipeline" && args[1] === name)).length;
}

test("unmarked and ordinary conversations do not activate the guard", (t) => {
  const fx = fixture(t);
  hook(fx, "UserPromptSubmit", "ordinary", "请查询邮件");
  allowed(hook(fx, "Stop", "ordinary"));
  hook(fx, "UserPromptSubmit", "discuss-marker", `请解释 ${MARKER} 的含义`);
  allowed(hook(fx, "Stop", "discuss-marker"));
  hook(fx, "UserPromptSubmit", "marker-only", `${MARKER}\n运行日报`);
  allowed(hook(fx, "Stop", "marker-only"));
  hook(fx, "UserPromptSubmit", "id-only", "Automation: ZyMail 邮件日报\nAutomation ID: zymail\n运行日报");
  allowed(hook(fx, "Stop", "id-only"));
  hook(fx, "UserPromptSubmit", "different-id", `Automation ID: zymail-extra\n${MARKER}\n运行日报`);
  allowed(hook(fx, "Stop", "different-id"));
  rejected(fx.run(["start", "ordinary"]));
  rejected(fx.run(["deploy", "ordinary"]));
  rejected(fx.run(["verify", "ordinary"]));
  assert.deepEqual(fx.calls(), []);
});

test("an automation bootstraps from its shell thread ID but cannot start before its own Stop hook runs", (t) => {
  const fx = fixture(t);
  fx.env.CODEX_THREAD_ID = SESSION;
  const bootstrap = fx.run(["bootstrap"]);
  assert.equal(bootstrap.status, 0, bootstrap.stderr);
  const registered = JSON.parse(bootstrap.stdout);
  assert.equal(registered.session_id, SESSION);
  assert.equal(registered.phase, "activation_pending");
  const premature = fx.run(["start", SESSION]);
  rejected(premature);
  assert.match(premature.stderr, /no daily was started/i);
  assert.deepEqual(fx.calls(), []);
  const stop = hook(fx, "Stop");
  assert.equal(stop.decision, "block");
  assert.match(stop.reason, /start|继续/);
  assert.equal(JSON.parse(fx.run(["status", SESSION]).stdout).phase, "armed");
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  assert.equal(countCalls(fx, "daily"), 1);
});

test("a directly marked user prompt also requires its own Stop hook handshake", (t) => {
  const fx = fixture(t);
  hook(fx, "UserPromptSubmit", SESSION, `Automation ID: zymail\n${MARKER}\n运行日报`);
  assert.equal(JSON.parse(fx.run(["status", SESSION]).stdout).phase, "activation_pending");
  rejected(fx.run(["start", SESSION]));
  assert.equal(hook(fx, "Stop").decision, "block");
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
});

test("a different session cannot complete the bootstrap Stop handshake", (t) => {
  const fx = fixture(t);
  fx.env.CODEX_THREAD_ID = SESSION;
  assert.equal(fx.run(["bootstrap"]).status, 0);
  allowed(hook(fx, "Stop", "other-session"));
  rejected(fx.run(["start", SESSION]));
  assert.equal(JSON.parse(fx.run(["status", SESSION]).stdout).phase, "activation_pending");
  assert.deepEqual(fx.calls(), []);
});

test("bootstrap rejects missing or invalid host thread identifiers without calling daily", (t) => {
  const fx = fixture(t);
  rejected(fx.run(["bootstrap"]));
  fx.env.CODEX_THREAD_ID = "../outside";
  rejected(fx.run(["bootstrap"]));
  assert.deepEqual(fx.calls(), []);
});

test("bootstrap is idempotent before and after a successful Stop handshake", (t) => {
  const fx = fixture(t);
  fx.env.CODEX_THREAD_ID = SESSION;
  assert.equal(JSON.parse(fx.run(["bootstrap"]).stdout).phase, "activation_pending");
  assert.equal(JSON.parse(fx.run(["bootstrap"]).stdout).phase, "activation_pending");
  assert.equal(hook(fx, "Stop").decision, "block");
  const resumed = JSON.parse(fx.run(["bootstrap"]).stdout);
  assert.equal(resumed.phase, "armed");
  assert.equal(resumed.stop_hook_verified, true);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  assert.equal(countCalls(fx, "daily"), 1);
});

test("bootstrap requires a fresh Stop handshake for an older armed state", (t) => {
  const fx = fixture(t);
  fx.env.CODEX_THREAD_ID = SESSION;
  writeFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), JSON.stringify({
    version: 1, session_id: SESSION, date: fx.date, phase: "armed",
  }));
  const result = JSON.parse(fx.run(["bootstrap"]).stdout);
  assert.equal(result.phase, "activation_pending");
  rejected(fx.run(["start", SESSION]));
  assert.deepEqual(fx.calls(), []);
});

test("bootstrap never resets a session that has already started daily", (t) => {
  const fx = fixture(t);
  fx.env.CODEX_THREAD_ID = SESSION;
  assert.equal(fx.run(["bootstrap"]).status, 0);
  assert.equal(hook(fx, "Stop").decision, "block");
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  rejected(fx.run(["bootstrap"]));
  assert.equal(JSON.parse(fx.run(["status", SESSION]).stdout).phase, "active");
  assert.equal(countCalls(fx, "daily"), 1);
});

test("a nonempty daily briefing blocks Stop until deployment has been verified", (t) => {
  const fx = fixture(t);
  register(fx);
  const start = fx.run(["start", SESSION]);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).code, "DAILY_BRIEFING_READY");
  const stop = hook(fx, "Stop");
  assert.equal(stop.decision, "block");
  assert.ok(typeof stop.reason === "string" && stop.reason.length > 0);
  assert.match(stop.reason, /daily|日报/i);
  assert.match(stop.reason, /不要|禁止|不能|勿|避免|不得|不可|重复|重跑|do not|must not/i);
  assert.deepEqual(fx.calls().filter((args) => args[0] !== "pipeline" || args[1] !== "run-session"),
    [["daily", "--agent-json"]]);
  const runSessions = fx.inputs().map(({ stdin }) => JSON.parse(stdin))
    .filter((request) => request.action === "open" || request.action === "claim");
  assert.deepEqual(runSessions.map((request) => request.action), ["open", "claim"]);
  assert.equal(runSessions[1].stage, "start");
  assert.equal(runSessions[1].run_session_token, JSON.parse(readFileSync(
    join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8")).run_session_token);
});

test("a staged daily run with a ready session goes directly to deployment", (t) => {
  const fx = fixture(t);
  fx.config.daily.envelope.code = "DAILY_OUTPUT_STAGED";
  fx.saveConfig();
  writeFileSync(fx.env.FAKE_RUN_SESSION, JSON.stringify({
    run_id: RUN, phase: "ready", token: "staged-fixture-token", attempts: 1, analysis_status: "ready",
    deploy_attempted: false, verification_attempted: false,
  }));
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_OUTPUT_STAGED");
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  assert.equal(fx.inputs().some(({ stdin }) => JSON.parse(stdin).stage === "start"), false);
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 1);
});

test("submit, deploy and verify carry the same run_session_token through the CLI", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  const token = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8")).run_session_token;
  assert.match(token, /^fake-token-/);
  const request = { run_id: RUN, semantic: { summary: "token passthrough" } };
  successful(fx.run(["submit", SESSION], request), "PIPELINE_ANALYSIS_ACCEPTED");
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");

  const runSessionRequests = fx.inputs().map(({ stdin }) => JSON.parse(stdin))
    .filter((input) => input.action !== undefined);
  const claims = runSessionRequests.filter((input) => input.action === "claim");
  assert.deepEqual(claims.map((input) => input.stage), ["start", "submit", "deploy", "verify"]);
  assert.ok(claims.every((input) => input.run_session_token === token));
  assert.equal(claims.find((input) => input.stage === "submit").input_hash,
    createHash("sha256").update(JSON.stringify(request)).digest("hex"));
  const settles = runSessionRequests.filter((input) => input.action === "settle");
  assert.deepEqual(settles.map((input) => [input.stage, input.outcome]),
    [["submit", "ok"], ["deploy", "ok"], ["verify", "ok"]]);
  assert.ok(settles.every((input) => input.run_session_token === token));
  // The token stays a run-session handle; analysis-submit itself is unchanged.
  const analysisInput = fx.inputs().find(({ args }) => args[1] === "analysis-submit");
  assert.equal(JSON.parse(analysisInput.stdin).run_session_token, undefined);
});

test("a validation-stage rejection is repairable even when the CLI touched the journal", (t) => {
  const fx = fixture(t);
  fx.config["analysis-submit"] = { exit: 1, envelope: envelope("pipeline", "INVALID_ARGUMENT",
    { failure_stage: "validate", business_write_started: false, retryable_repair: true }, {
      status: "failed",
      side_effects: { local_read: true, local_write: true, remote_read: false, remote_write: false,
        external_notification: false, destructive_remote: false },
      next_action: { code: "FIX_ANALYSIS_INPUT" },
    }) };
  fx.saveConfig();
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "first" } }));
  const first = JSON.parse(fx.run(["status", SESSION]).stdout);
  assert.equal(first.phase, "active");
  assert.equal(first.analysis_status, "rejected");
  assert.equal(first.analysis_attempts, 1);
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "second" } }));
  const second = JSON.parse(fx.run(["status", SESSION]).stdout);
  assert.equal(second.analysis_attempts, 2);
  assert.equal(second.phase, "blocked");
  assert.equal(second.block_code, "ANALYSIS_INPUT_REJECTED");
  assert.equal(countCalls(fx, "analysis-submit"), 2);
});

test("a second no-write analysis rejection blocks the same run without deploying", (t) => {
  const fx = fixture(t);
  fx.config["analysis-submit"] = { exit: 1, envelope: envelope("pipeline", "INVALID_ARGUMENT",
    { failure_stage: "validate", business_write_started: false }, {
      status: "failed",
      side_effects: { local_read: false, local_write: false, remote_read: false, remote_write: false,
        external_notification: false, destructive_remote: false },
    }) };
  fx.saveConfig();
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  rejected(fx.run(["submit", SESSION], { run_id: "different-run", semantic: {} }));
  assert.equal(countCalls(fx, "analysis-submit"), 0);
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "first" } }));
  assert.match(hook(fx, "Stop").reason, /INVALID_ARGUMENT/);
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "second" } }));
  const status = JSON.parse(fx.run(["status", SESSION]).stdout);
  assert.equal(status.phase, "blocked");
  assert.equal(status.block_code, "ANALYSIS_INPUT_REJECTED");
  assert.equal(status.analysis_code, "INVALID_ARGUMENT");
  assert.equal(status.analysis_attempts, 2);
  rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "third" } }));
  rejected(fx.run(["deploy", SESSION]));
  assert.equal(countCalls(fx, "analysis-submit"), 2);
  assert.equal(countCalls(fx, "deploy"), 0);
});

for (const [name, receipt] of [
  ["lost", { exit: 0, raw: '{"status":"ready"' }],
  ["wrong-run", { exit: 0, envelope: envelope("pipeline", "PIPELINE_ANALYSIS_ACCEPTED", {
    run_id: "different-run", analysis_contract: "agent-analysis-v2", analysis_hash: `sha256:${"a".repeat(64)}`,
  }) }],
]) {
  test(`a ${name} analysis receipt cannot authorize a resubmission or deploy`, (t) => {
    const fx = fixture(t);
    fx.config["analysis-submit"] = receipt;
    fx.saveConfig();
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: {} }));
    const status = JSON.parse(fx.run(["status", SESSION]).stdout);
    assert.equal(status.phase, "blocked");
    assert.equal(status.analysis_status, "unknown");
    assert.equal(status.block_code, "ANALYSIS_SUBMISSION_UNKNOWN");
    rejected(fx.run(["submit", SESSION], { run_id: RUN, semantic: { summary: "corrected" } }));
    rejected(fx.run(["deploy", SESSION]));
    assert.equal(countCalls(fx, "analysis-submit"), 1);
    assert.equal(countCalls(fx, "deploy"), 0);
  });
}

test("repeated stops follow the CLI run session instead of a local no-progress counter", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  const first = hook(fx, "Stop");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /分析提交|submit/);
  const second = hook(fx, "Stop");
  assert.equal(second.decision, "block", "an unchanged CLI phase must not become a terminal guess");
  assert.match(second.reason, /分析提交|submit/);
  const status = JSON.parse(fx.run(["status", SESSION]).stdout);
  assert.equal(status.block_code, null);
  assert.equal(status.run_session_phase, "active");
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 0);
});

test("stop reads the CLI phase for ready and deployed runs", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  const ready = hook(fx, "Stop");
  assert.equal(ready.decision, "block");
  assert.match(ready.reason, /部署|deploy/);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  const deployed = hook(fx, "Stop");
  assert.equal(deployed.decision, "block");
  assert.match(deployed.reason, /验收|核验|验证|verify/i);
  assert.equal(countCalls(fx, "deploy"), 1);
});

test("stop allows a run the CLI already verified even if this guard never verified it", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  setRunSession(fx, (state) => { state.phase = "verified"; state.verification_status = "ready"; });
  allowed(hook(fx, "Stop"));
  const state = JSON.parse(fx.run(["status", SESSION]).stdout);
  assert.equal(state.phase, "verified");
  assert.equal(state.run_session_phase, "verified");
  assert.equal(countCalls(fx, "deploy"), 0);
  assert.equal(countCalls(fx, "verify"), 0);
});

test("an explicitly requested same-session recovery uses the token and CLI phase", (t) => {
  const fx = fixture(t);
  const original = recoverableRun(fx);
  assert.deepEqual(hook(fx, "UserPromptSubmit", SESSION, "继续日报"), {});
  assert.equal(JSON.parse(fx.run(["status", SESSION]).stdout).phase, "blocked");

  const resumed = submitResume(fx);
  assert.match(resumed.hookSpecificOutput?.additionalContext || "", /续做|恢复/);
  assert.ok(resumed.hookSpecificOutput.additionalContext.includes(
    `zy-mail attachment text --id <id> --run-id ${RUN} --evidence-session <ref> --local-parse --agent-json`));
  assert.match(resumed.hookSpecificOutput.additionalContext, /submit/);
  assert.match(resumed.hookSpecificOutput.additionalContext, /不得重跑 daily 或重发/);
  const state = JSON.parse(readFileSync(original.path, "utf8"));
  assert.equal(state.phase, "active");
  assert.equal(state.run_id, RUN);
  assert.equal(state.recovery_history.length, 1);
  assert.equal(state.recovery_history[0].block_code, "RUN_SESSION_UNAVAILABLE");
  assert.equal(state.recovery_history[0].turn_id, "resume-turn-1");
  rejected(fx.run(["start", SESSION]));
  assert.equal(JSON.parse(fx.run(["check-today"]).stdout).status, "incomplete");
  assert.equal(hook(fx, "Stop").decision, "block");
  fx.config["analysis-submit"] = { exit: 0, envelope: envelope("pipeline", "PIPELINE_ANALYSIS_ACCEPTED", {
    run_id: RUN, analysis_contract: "agent-analysis-v2", analysis_hash: `sha256:${"a".repeat(64)}`,
  }) };
  fx.saveConfig();
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  assert.equal(JSON.parse(fx.run(["check-today"]).stdout).status, "locally_verified");
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 1);
  const replay = submitResume(fx, { turn: "resume-turn-2" });
  assert.equal(replay.decision, "block");
  assert.equal(JSON.parse(readFileSync(original.path, "utf8")).recovery_history.length, 1);
});

test("the global guard lock blocks recovery without changing state", (t) => {
  const fx = fixture(t);
  const { path } = recoverableRun(fx);
  const before = readFileSync(path, "utf8");
  writeFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, ".daily-guard.lock"), "held or stale fixture lock");
  assert.equal(submitResume(fx).decision, "block");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(countCalls(fx, "deploy"), 0);
});

for (const [name, mutate] of [
  ["wrong run", () => ({ run: "different-run" })],
  ["wrong session", () => ({ prompt: resumePrompt("other-session", RUN) })],
  ["missing host turn", () => ({ turn: null })],
  ["reused turn", (fx, state) => { state.last_stop_turn_id = "resume-turn-1"; return {}; }],
  ["missing token", (fx, state) => { delete state.run_session_token; return {}; }],
  ["partial marker", () => ({ prompt: `${RESUME_MARKER}\n继续` })],
  ["different stored session", (fx, state) => { state.session_id = "other-session"; return {}; }],
  ["cross-day", (fx, state) => { state.date = "2000-01-01"; return {}; }],
  ["unverified Stop handshake", (fx, state) => { state.stop_hook_verified = false; return {}; }],
  ["CLI blocked", (fx) => { setRunSession(fx, (state) => { state.phase = "blocked"; }); return {}; }],
  ["CLI verified", (fx) => { setRunSession(fx, (state) => { state.phase = "verified"; state.verification_status = "ready"; }); return {}; }],
  ["CLI not claimed", (fx) => { setRunSession(fx, (state) => { state.phase = "opened"; }); return {}; }],
  ["unknown analysis status", (fx) => { setRunSession(fx, (state) => { state.analysis_status = "unknown"; }); return {}; }],
  ["exhausted repair budget", (fx) => { setRunSession(fx, (state) => { state.attempts = 2; }); return {}; }],
  ["local deploy attempted", (fx, state) => {
    setRunSession(fx, (session) => { session.phase = "ready"; session.analysis_status = "ready"; });
    state.deploy_attempted = true;
    return {};
  }],
  ["local verification attempted", (fx, state) => {
    setRunSession(fx, (session) => { session.phase = "deployed"; session.deploy_attempted = true; session.deploy_status = "ready"; });
    state.verification_attempted = true;
    return {};
  }],
  ["existing recovery history", (fx, state) => { state.recovery_history = [{ block_code: "DAILY_RUN_FAILED" }]; return {}; }],
]) test(`recovery rejects ${name} without changing the blocked state`, (t) => {
  const fx = fixture(t);
  const { path, state } = recoverableRun(fx);
  const options = mutate(fx, state);
  writeFileSync(path, JSON.stringify(state));
  const before = readFileSync(path, "utf8");
  const response = submitResume(fx, options);
  assert.equal(response.decision, "block");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 0);
});

test("a second recovery cannot be requested after the same run is blocked again", (t) => {
  const fx = fixture(t);
  const { path } = recoverableRun(fx);
  assert.ok(submitResume(fx).hookSpecificOutput);
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.phase = "blocked";
  state.block_code = "RUN_SESSION_UNAVAILABLE";
  writeFileSync(path, JSON.stringify(state));
  const before = readFileSync(path, "utf8");
  assert.equal(submitResume(fx, { turn: "resume-turn-2" }).decision, "block");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(countCalls(fx, "daily"), 1);
});

test("a second deploy claim for the same run is refused by the CLI, not by a peer file", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  const token = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8")).run_session_token;
  const claimed = fx.zyMail(["pipeline", "run-session", "--input", "-", "--agent-json"],
    { action: "claim", run_session_token: token, stage: "deploy" });
  assert.equal(claimed.status, 0, claimed.stderr);
  rejected(fx.run(["deploy", SESSION]));
  assert.equal(countCalls(fx, "deploy"), 0);
  assert.equal(JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8")).deploy_attempted, false);
  assert.equal(JSON.parse(readFileSync(fx.env.FAKE_RUN_SESSION, "utf8")).deploy_attempted, true);
});

for (const phase of ["blocked", "verified"]) {
  test(`a previous day's ${phase} unrelated run does not block a new daily`, (t) => {
    const fx = fixture(t);
    const peer = { session_id: "other-session", date: "2000-01-01", run_id: "other-daily-run",
      phase, block_code: phase === "blocked" ? "DAILY_RUN_FAILED" : undefined };
    writeFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, "other-session.json"), JSON.stringify(peer));
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    assert.equal(countCalls(fx, "daily"), 1);
  });
}

for (const previousOutcome of ["explicit failure", "verified completion"]) {
  test(`a ${previousOutcome} receipt recorded on a previous day permits the next daily`, (t) => {
    const fx = fixture(t);
    const previousSession = "previous-session";
    register(fx, previousSession);
    if (previousOutcome === "explicit failure") {
      fx.config.daily.exit = 1;
      fx.config.daily.envelope.status = "failed";
      fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
      fx.saveConfig();
      rejected(fx.run(["start", previousSession]));
    } else {
      successful(fx.run(["start", previousSession]), "DAILY_BRIEFING_READY");
      acceptAnalysis(fx, previousSession);
      successful(fx.run(["deploy", previousSession]), "DEPLOY_COMPLETED");
      successful(fx.run(["verify", previousSession]), "PIPELINE_VERIFICATION_READY");
    }
    const path = join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${previousSession}.json`);
    const state = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(state.phase, previousOutcome === "explicit failure" ? "blocked" : "verified");
    state.date = "2000-01-01";
    writeFileSync(path, JSON.stringify(state));
    fx.config.daily.exit = 0;
    fx.config.daily.envelope.status = "ready";
    fx.config.daily.envelope.code = "DAILY_BRIEFING_READY";
    fx.config.daily.envelope.data.run_id = "next-daily-run";
    fx.briefing.run_id = "next-daily-run";
    fx.saveConfig();
    fx.saveBriefing();
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    assert.equal(countCalls(fx, "daily"), 2);
  });
}

for (const partialFailureReceipt of [false, true]) {
  test(`a real daily timeout remains unknown even ${partialFailureReceipt ? "with" : "without"} a partial failure receipt`, (t) => {
    const fx = fixture(t);
    const preloadPath = join(fx.root, "short-daily-timeout.cjs");
    writeFileSync(preloadPath, `
const cp = require("node:child_process");
const originalSpawnSync = cp.spawnSync;
cp.spawnSync = function(command, args, options) {
  return originalSpawnSync(command, args, command === "zy-mail" && args[0] === "daily"
    ? { ...options, timeout: 5_000 } : options);
};
require("node:module").syncBuiltinESMExports();
`);
    fx.env.NODE_OPTIONS = `--require=${preloadPath}`;
    const pidPath = join(fx.root, "descendant.pid");
    fx.env.FAKE_DESCENDANT_PID = pidPath;
    fx.config.daily.spawn_descendant = true;
    // Exercise slow startup while leaving a scheduling budget under load.
    fx.config.daily.descendant_start_delay_ms = 1_100;
    fx.config.daily.wait_ms = 10_000;
    fx.config.daily.output_before_wait = partialFailureReceipt;
    fx.config.daily.exit = 1;
    fx.config.daily.envelope.status = "failed";
    fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
    fx.saveConfig();
    register(fx);
    register(fx, "other-session");
    const result = fx.run(["start", SESSION], undefined, 30_000);
    assert.ok(existsSync(pidPath), "fake daily must have launched its controlled descendant");
    const pid = Number(readFileSync(pidPath, "utf8"));
    t.after(() => {
      try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    });
    rejected(result);
    assert.match(result.stderr, /ETIMEDOUT/);
    assert.doesNotThrow(() => process.kill(pid, 0), "the fake descendant survives the direct child's timeout");
    const state = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8"));
    assert.equal(state.phase, "daily_unknown");
    assert.equal(state.block_code, "DAILY_RESULT_UNKNOWN");
    assert.equal(existsSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, ".daily-guard.lock")), false);
    const second = fx.run(["start", SESSION]);
    rejected(second);
    assert.doesNotThrow(() => process.kill(pid, 0), "the descendant is still alive after the rejected start");
    assert.equal(countCalls(fx, "daily"), 1);
  });
}

test("a failure-shaped receipt for another product remains unknown and blocks another start", (t) => {
  const fx = fixture(t);
  fx.config.daily.exit = 1;
  fx.config.daily.envelope.product = "other-product";
  fx.config.daily.envelope.status = "failed";
  fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
  fx.saveConfig();
  register(fx);
  rejected(fx.run(["start", SESSION]));
  const state = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8"));
  assert.equal(state.phase, "daily_unknown");
  assert.equal(state.block_code, "DAILY_RESULT_UNKNOWN");
  rejected(fx.run(["start", SESSION]));
  assert.equal(countCalls(fx, "daily"), 1);
});

for (const [name, change] of [
  ["missing schema version", (value) => { delete value.schema_version; }],
  ["missing code", (value) => { delete value.code; }],
  ["invalid CLI version", (value) => { value.cli_version = "not-a-version"; }],
  ["unsupported contract version", (value) => { value.contract_version = "2.0"; }],
  ["invalid effects", (value) => { value.side_effects.local_write = "unknown"; }],
  ["missing result data", (value) => { delete value.data; }],
]) {
  test(`a failure-shaped receipt with ${name} remains unknown`, (t) => {
    const fx = fixture(t);
    fx.config.daily.exit = 1;
    fx.config.daily.envelope.status = "failed";
    fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
    change(fx.config.daily.envelope);
    fx.saveConfig();
    register(fx);
    rejected(fx.run(["start", SESSION]));
    const state = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8"));
    assert.equal(state.phase, "daily_unknown");
    assert.equal(state.block_code, "DAILY_RESULT_UNKNOWN");
    rejected(fx.run(["start", SESSION]));
    assert.equal(countCalls(fx, "daily"), 1);
  });
}

test("a previous day's same-run deployment evidence still blocks deployment", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  const path = join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`);
  const state = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, "other-session.json"), JSON.stringify({
    ...state, session_id: "other-session", date: "2000-01-01", deploy_attempted: true, deploy_status: "unknown",
  }));
  rejected(fx.run(["deploy", SESSION]));
  assert.equal(countCalls(fx, "deploy"), 0);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).deploy_attempted, false);
});

test("deployment followed by a successful verification allows Stop and verifies at most once", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  const result = successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  assert.equal(result.data.run_id, RUN);
  assert.equal(result.data.require_deploy, true);
  allowed(hook(fx, "Stop"));
  exitedWithOutput(fx.run(["verify", SESSION]));
  allowed(hook(fx, "Stop"));

  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 1);
  assert.equal(countCalls(fx, "verify"), 1);
  const verifyCall = fx.calls().find((args) => args[0] === "pipeline" && args[1] === "verify");
  assert.deepEqual(verifyCall, ["pipeline", "verify", "--run-id", RUN, "--require-deploy", "--agent-json"]);
  assert.deepEqual(fx.calls().find((args) => args[0] === "deploy"), ["deploy", "--agent-json"]);
});

test("verification cannot be started before deployment has been attempted", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  rejected(fx.run(["verify", SESSION]));
  unfinished(hook(fx, "Stop"));
  assert.equal(countCalls(fx, "verify"), 0);
  assert.equal(countCalls(fx, "deploy"), 0);
});

test("an already-deployed daily receipt may be verified without invoking deploy again", (t) => {
  const fx = fixture(t);
  fx.config.daily.envelope.code = "DEPLOY_ALREADY_DONE";
  fx.config.daily.envelope.data.phase = "complete";
  fx.config.daily.envelope.next_action = null;
  fx.saveConfig();
  register(fx);
  successful(fx.run(["start", SESSION]), "DEPLOY_ALREADY_DONE");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  allowed(hook(fx, "Stop"));
  assert.equal(countCalls(fx, "deploy"), 0);
  assert.equal(countCalls(fx, "verify"), 1);
});

for (const failure of ["failed", "unknown"]) {
  test(`a ${failure} daily result cannot start another daily or deploy`, (t) => {
    const fx = fixture(t);
    if (failure === "failed") {
      fx.config.daily.exit = 1;
      fx.config.daily.envelope.status = "failed";
      fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
    } else {
      fx.config.daily.raw = '{"status":"ready"';
    }
    fx.saveConfig();
    register(fx);
    rejected(fx.run(["start", SESSION]));
    rejected(fx.run(["start", SESSION]));
    rejected(fx.run(["deploy", SESSION]));
    terminalFailure(hook(fx, "Stop"));
    assert.equal(countCalls(fx, "daily"), 1);
    assert.equal(countCalls(fx, "deploy"), 0);
  });
}

test("an unknown deploy outcome cannot be resent but can be verified read-only", (t) => {
  const fx = fixture(t);
  fx.config["analysis-submit"] = { exit: 0, envelope: envelope("pipeline", "PIPELINE_ANALYSIS_ACCEPTED", {
    run_id: RUN, analysis_contract: "agent-analysis-v2", analysis_hash: `sha256:${"a".repeat(64)}`,
  }) };
  fx.config.deploy.raw = '{"status":"ready"';
  fx.saveConfig();
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  successful(fx.run(["submit", SESSION], { run_id: RUN, semantic: {} }), "PIPELINE_ANALYSIS_ACCEPTED");
  rejected(fx.run(["deploy", SESSION]));
  rejected(fx.run(["deploy", SESSION]));
  const pending = hook(fx, "Stop");
  assert.equal(pending.decision, "block");
  assert.match(pending.reason, /verify|验收|核验|验证/i);
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  allowed(hook(fx, "Stop"));
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 1);
  assert.equal(countCalls(fx, "verify"), 1);
});

for (const failure of ["failed", "unknown"]) {
  test(`a ${failure} verification cannot be retried or be reported as complete`, (t) => {
    const fx = fixture(t);
    if (failure === "failed") {
      fx.config.verify.exit = 1;
      fx.config.verify.envelope.status = "failed";
      fx.config.verify.envelope.code = "PIPELINE_VERIFICATION_FAILED";
      fx.config.verify.envelope.data.ok = false;
      fx.config.verify.envelope.data.checks = [{ name: "deploy_state", status: "failed" }];
    } else {
      fx.config.verify.raw = '{"status":"ready"';
    }
    fx.saveConfig();
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    acceptAnalysis(fx);
    successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
    rejected(fx.run(["verify", SESSION]));
    rejected(fx.run(["verify", SESSION]));
    rejected(fx.run(["deploy", SESSION]));
    terminalFailure(hook(fx, "Stop"));
    assert.equal(countCalls(fx, "daily"), 1);
    assert.equal(countCalls(fx, "deploy"), 1);
    assert.equal(countCalls(fx, "verify"), 1);
  });
}

test("a completed run in one session does not authorize another session", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  register(fx, "other-session");
  assert.equal(hook(fx, "Stop", "other-session").decision, "block");
  allowed(hook(fx, "Stop", SESSION));
  assert.equal(countCalls(fx, "daily"), 1);
});

test("today status lists each guarded session without assuming unobserved runs succeeded", (t) => {
  const fx = fixture(t);
  let result = fx.run(["status-today"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { date: fx.date, sessions: [] });
  register(fx);
  register(fx, "other-session");
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  result = fx.run(["status-today"]);
  assert.equal(result.status, 0, result.stderr);
  const states = JSON.parse(result.stdout).sessions;
  assert.equal(states.length, 2);
  assert.equal(states.find((state) => state.session_id === SESSION).phase, "active");
  assert.equal(states.find((state) => state.session_id === "other-session").phase, "armed");
});

test("today completion check fails closed when no guarded run was observed", (t) => {
  const fx = fixture(t);
  const result = fx.run(["check-today"]);
  assert.notEqual(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    date: fx.date, scope: "guarded_sessions_local_verification", ok: false,
    status: "unobserved", sessions: [],
  });
});

test("today completion check remains incomplete for armed and active sessions", (t) => {
  const fx = fixture(t);
  register(fx);
  for (const start of [false, true]) {
    if (start) successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    const result = fx.run(["check-today"]);
    assert.notEqual(result.status, 0);
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, "incomplete");
  }
});

test("today completion check accepts only locally verified or confirmed empty sessions", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  let result = fx.run(["check-today"]);
  assert.equal(result.status, 0, result.stderr);
  let verdict = JSON.parse(result.stdout);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.status, "locally_verified");
  assert.equal(verdict.scope, "guarded_sessions_local_verification");
  register(fx, "other-session");
  result = fx.run(["check-today"]);
  assert.notEqual(result.status, 0);
  verdict = JSON.parse(result.stdout);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.status, "incomplete");
});

test("today completion check distinguishes a confirmed empty window", (t) => {
  const fx = fixture(t, { empty: true });
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  const result = fx.run(["check-today"]);
  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.status, "empty");
});

test("today completion check exposes an accepted but unverified external delivery", (t) => {
  const fx = fixture(t);
  fx.config.deploy.envelope.status = "sent_unverified";
  fx.saveConfig();
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  const deploySettle = fx.inputs().map(({ stdin }) => JSON.parse(stdin))
    .find((input) => input.action === "settle" && input.stage === "deploy");
  assert.equal(deploySettle?.outcome, "sent_unverified");
  assert.equal(fx.runSession().deploy_status, "sent_unverified");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  const result = fx.run(["check-today"]);
  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.scope, "guarded_sessions_local_verification");
  assert.equal(verdict.status, "locally_verified");
  assert.equal(verdict.sessions[0].deploy_status, "sent_unverified");
});

test("today completion check identifies a blocked daily without retrying it", (t) => {
  const fx = fixture(t);
  fx.config.daily.envelope.status = "failed";
  fx.config.daily.envelope.code = "DAILY_RUN_FAILED";
  fx.saveConfig();
  register(fx);
  rejected(fx.run(["start", SESSION]));
  const result = fx.run(["check-today"]);
  assert.notEqual(result.status, 0);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.status, "blocked");
  assert.equal(verdict.sessions[0].block_code, "DAILY_RUN_FAILED");
  assert.equal(countCalls(fx, "daily"), 1);
});

test("an empty receipt whose run session cannot be opened cannot establish completion", (t) => {
  const fx = fixture(t, { empty: true });
  fx.config.runSessionOverrides = { open: { exit: 1, envelope: envelope("pipeline", "SOURCE_NOT_AVAILABLE", {}, {
    status: "failed",
    side_effects: { local_read: false, local_write: false, remote_read: false, remote_write: false,
      external_notification: false, destructive_remote: false },
  }) } };
  fx.saveConfig();
  register(fx);
  rejected(fx.run(["start", SESSION]));
  const state = JSON.parse(readFileSync(join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`), "utf8"));
  assert.equal(state.phase, "blocked");
  assert.equal(state.block_code, "SOURCE_NOT_AVAILABLE");
  terminalFailure(hook(fx, "Stop"));
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 0);
});

test("today completion check rejects a verified label without the matching verification receipt state", (t) => {
  const fx = fixture(t);
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  acceptAnalysis(fx);
  successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
  successful(fx.run(["verify", SESSION]), "PIPELINE_VERIFICATION_READY");
  const path = join(fx.env.ZYMAIL_DAILY_GUARD_DIR, `${SESSION}.json`);
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.verification_status = "unknown";
  writeFileSync(path, JSON.stringify(state));
  const result = fx.run(["check-today"]);
  assert.notEqual(result.status, 0);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.status, "blocked");
  assert.equal(verdict.check_code, "DAILY_STATE_INCONSISTENT");
});

for (const [name, change] of [
  ["ok flag", (data) => { data.ok = false; }],
  ["run ID", (data) => { data.run_id = "another-run"; }],
  ["pipeline", (data) => { data.pipeline = "patrol"; }],
  ["deployment requirement", (data) => { data.require_deploy = false; }],
  ["run status", (data) => { data.run_status = "ready"; }],
  ["empty checks", (data) => { data.checks = []; }],
  ["failed check", (data) => { data.checks = [{ name: "deploy_state", status: "failed" }]; }],
  ["count", (data) => { data.counts = { ...data.counts, total: 2 }; }],
  ["cursor", (data) => { data.cursor = { ...data.cursor, end_inclusive: 12 }; }],
]) {
  test(`verification rejects a mismatched ${name}`, (t) => {
    const fx = fixture(t);
    change(fx.config.verify.envelope.data);
    fx.saveConfig();
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    acceptAnalysis(fx);
    successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
    rejected(fx.run(["verify", SESSION]));
    unfinished(hook(fx, "Stop"));
    assert.equal(countCalls(fx, "verify"), 1);
  });
}

for (const [name, change] of [
  ["status", (value) => { value.status = "failed"; }],
  ["code", (value) => { value.code = "PIPELINE_TIMELINE_READY"; }],
]) {
  test(`verification rejects an incorrect envelope ${name}`, (t) => {
    const fx = fixture(t);
    change(fx.config.verify.envelope);
    fx.saveConfig();
    register(fx);
    successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
    acceptAnalysis(fx);
    successful(fx.run(["deploy", SESSION]), "DEPLOY_COMPLETED");
    rejected(fx.run(["verify", SESSION]));
    unfinished(hook(fx, "Stop"));
    assert.equal(countCalls(fx, "verify"), 1);
  });
}

test("a receipt for a different report date cannot establish completion", (t) => {
  const fx = fixture(t);
  fx.config.daily.envelope.data.date = "2020-01-01";
  fx.config.daily.envelope.data.report_date = "2020-01-01";
  fx.briefing.meta.date = "2020-01-01";
  fx.saveConfig();
  fx.saveBriefing();
  register(fx);
  exitedWithOutput(fx.run(["start", SESSION]));
  exitedWithOutput(fx.run(["deploy", SESSION]));
  exitedWithOutput(fx.run(["verify", SESSION]));
  unfinished(hook(fx, "Stop"));
});

test("an empty window can finish only after its matching briefing is checked", (t) => {
  const fx = fixture(t, { empty: true });
  register(fx);
  successful(fx.run(["start", SESSION]), "DAILY_BRIEFING_READY");
  allowed(hook(fx, "Stop"));
  assert.equal(countCalls(fx, "daily"), 1);
  assert.equal(countCalls(fx, "deploy"), 0);
});
