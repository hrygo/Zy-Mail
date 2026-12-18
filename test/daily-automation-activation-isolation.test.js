import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

// Explicit opt-in: ZYMAIL_TEST_CODEX_APP_SERVER=1 node --test test/daily-automation-activation-isolation.test.js
// Set ZYMAIL_TEST_CODEX_BINARY to test the executable used by the desktop app.
// The host probe requires macOS sandbox-exec to constrain all child processes to
// this test's provider port and to deny access to the operator's home directory.
const enabled = process.env.ZYMAIL_TEST_CODEX_APP_SERVER === '1';
const root = resolve(import.meta.dirname, '..');
const sandbox = '/usr/bin/sandbox-exec';

function isolatedPaths(t) {
  const directory = mkdtempSync('/tmp/zymail-host-failure-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = Object.fromEntries(['work', 'home', 'codex', 'mail', 'guard', 'bin'].map(name => [name, join(directory, name)]));
  paths.directory = directory;
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
  return paths;
}

function dailyFixture(paths) {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const runId = 'daily-isolated-codex-fixture';
  const cursor = { committed: true, start_exclusive: 0, end_inclusive: 1 };
  const counts = { total: 1, p0: 0, p1: 1, p2: 0 };
  const briefing = join(paths.mail, 'briefing.json');
  writeFileSync(briefing, JSON.stringify({
    pipeline: 'daily', run_id: runId, meta: { date }, cursor,
    emails: [{ message_id: 'synthetic@example.test', level: 'P1', subject: 'Synthetic fixture' }],
  }));
  const response = {
    product: 'zy-mail', command: 'daily', status: 'ready', code: 'DAILY_BRIEFING_READY',
    data: { date, report_date: date, pipeline: 'daily', run_id: runId, cursor, counts, paths: { briefing } },
  };
  const responsePath = join(paths.directory, 'response.json');
  const callsPath = join(paths.directory, 'calls.jsonl');
  writeFileSync(responsePath, JSON.stringify(response));
  writeFileSync(join(paths.bin, 'zy-mail'), `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(args) + '\n');
if (args[0] !== 'daily') {
  process.stderr.write('unexpected synthetic mail command\n');
  process.exitCode = 2;
} else {
  process.stdout.write(fs.readFileSync(process.env.FIXTURE_RESPONSE, 'utf8') + '\n');
}
`, { mode: 0o755 });
  return { responsePath, callsPath };
}

function sandboxProfile(port, realHome, codexBinary) {
  // The executable is the only permitted exception when Codex itself lives
  // beneath the real home. No user configuration or credential is readable.
  return `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:${port}"))
(deny file-read* file-write* (subpath ${JSON.stringify(realHome)}))
(allow file-read* (literal ${JSON.stringify(codexBinary)}))
(allow file-read* (literal ${JSON.stringify(realpathSync(process.execPath))}))
(deny mach-lookup (global-name "com.apple.securityd"))`;
}

function assertSandbox(profile, port, realHome, env, cwd) {
  // Verify enforcement before starting Codex; no connection leaves the sandbox.
  const probe = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const [port, home] = process.argv.slice(1);
let deniedHome = false;
try { fs.readdirSync(home); } catch (e) { deniedHome = ['EPERM', 'EACCES'].includes(e.code); }
function connect(host, port, allow) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('sandbox network probe timed out')); }, 1500);
    socket.on('connect', () => { clearTimeout(timer); socket.destroy(); allow ? resolve() : reject(new Error('connection escaped sandbox')); });
    socket.on('error', e => { clearTimeout(timer); !allow && ['EPERM', 'EACCES'].includes(e.code) ? resolve() : reject(e); });
  });
}
Promise.all([connect('127.0.0.1', port, true), connect('192.0.2.1', 9, false), connect('127.0.0.1', 1, false)])
  .then(() => { if (!deniedHome) throw new Error('real home was readable'); })
  .catch(e => { console.error(e.message); process.exitCode = 1; });
`;
  const result = spawnSync(sandbox, ['-p', profile, realpathSync(process.execPath), '-e', probe, String(port), realHome], {
    cwd, env, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, `sandbox enforcement failed: ${result.error?.message || result.stderr}`);
}

function hostProtocol(child) {
  const events = [];
  const waiters = new Set();
  let error;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  const lines = createInterface({ input: child.stdout });
  function wake() { for (const waiter of [...waiters]) waiter(); }
  lines.on('line', line => {
    try { events.push(JSON.parse(line)); } catch { error = new Error('app-server emitted invalid JSON'); }
    wake();
  });
  child.once('error', cause => { error = cause; wake(); });
  child.once('exit', (code, signal) => { error = new Error(`app-server exited: ${code ?? signal}; ${stderr}`); wake(); });
  function waitFor(predicate, label) {
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => finish(new Error(`timed out waiting for ${label}; ${stderr}`)), 30_000);
      const check = () => {
        const found = events.find(predicate);
        if (found) finish(null, found);
        else if (error) finish(error);
      };
      function finish(cause, value) {
        clearTimeout(timer);
        waiters.delete(check);
        if (cause) reject(cause); else resolvePromise(value);
      }
      waiters.add(check);
      check();
    });
  }
  async function request(id, method, params) {
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    const response = await waitFor(event => event.id === id, method);
    assert.ok(!response.error, `${method}: ${JSON.stringify(response.error)}`);
    return response.result;
  }
  return { events, waitFor, request, notify: (method, params) => child.stdin.write(`${JSON.stringify({ method, params })}\n`) };
}


for (const scenario of [
  { name: 'trusted project plain', trusted: true, project: true, wrapped: false },
  { name: 'untrusted project plain', trusted: false, project: true, wrapped: false },
  { name: 'trusted outside plain', trusted: true, project: false, wrapped: false },
  { name: 'trusted project automation envelope', trusted: true, project: true, wrapped: true },
  { name: 'trusted project late tool output', trusted: true, project: true, late: true },
  { name: 'trusted host same-session recovery', trusted: true, project: true, recovery: true },
  { name: 'handshake trusted Stop', trusted: true, project: true, handshake: true },
  { name: 'handshake untrusted UserPromptSubmit', trusted: true, project: true, handshake: true, untrustedUserPrompt: true },
  { name: 'handshake untrusted Stop', trusted: true, project: true, handshake: true, untrustedStop: true },
  { name: 'handshake disabled Stop', trusted: true, project: true, handshake: true, disabledStop: true },
]) test(`activation: ${scenario.name}`, {
  timeout: 60_000, skip: enabled ? false : 'set ZYMAIL_TEST_CODEX_APP_SERVER=1 to run the isolated host probe',
}, async t => {
  if (process.platform !== 'darwin' || !existsSync(sandbox)) return t.skip('macOS sandbox-exec required');
  const binary = process.env.ZYMAIL_TEST_CODEX_BINARY;
  if (!binary || !existsSync(binary)) return t.skip('set ZYMAIL_TEST_CODEX_BINARY to desktop app executable');
  const codexBinary = realpathSync(binary);
  const realHome = userInfo().homedir;
  const paths = isolatedPaths(t);
  const outside = join(paths.directory, 'outside');
  mkdirSync(outside);
  mkdirSync(join(paths.work, '.codex'), { recursive: true });
  copyFileSync(join(root, '.codex/hooks.json'), join(paths.work, '.codex/hooks.json'));
  cpSync(join(root, '.codex/hooks'), join(paths.work, '.codex/hooks'), { recursive: true });
  const hookLog = join(paths.directory, 'hook-events.jsonl');
  const proxy = join(paths.work, '.codex/hooks/proxy.mjs');
  writeFileSync(proxy, String.raw`import { readFileSync, appendFileSync } from 'node:fs'; import { spawnSync } from 'node:child_process';
const input = readFileSync(0, 'utf8'); const event = JSON.parse(input);
appendFileSync(process.env.HOOK_LOG, JSON.stringify({ ...event, fixture_hook_thread_id: process.env.CODEX_THREAD_ID || null }) + '\n');
const result = spawnSync(process.execPath, [process.env.GUARD, 'hook'], { input, encoding: 'utf8' }); process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.status;
`);
  const configPath = join(paths.work, '.codex/hooks.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (scenario.disabledStop) delete config.hooks.Stop;
  for (const list of Object.values(config.hooks)) for (const group of list) for (const hook of group.hooks) hook.command = `node ${JSON.stringify(proxy)}`;
  writeFileSync(configPath, JSON.stringify(config));
  const fixture = scenario.handshake || scenario.recovery ? dailyFixture(paths) : null;
  if (scenario.handshake) {
    const response = JSON.parse(readFileSync(fixture.responsePath, 'utf8'));
    Object.assign(response.data, { cursor: { committed: true, start_exclusive: 0, end_inclusive: 0 }, counts: { total: 0, p0: 0, p1: 0, p2: 0 } });
    writeFileSync(response.data.paths.briefing, JSON.stringify({ pipeline: 'daily', run_id: response.data.run_id, meta: { date: response.data.date }, cursor: response.data.cursor, emails: [] }));
    writeFileSync(fixture.responsePath, JSON.stringify(response));
  }
  const env = { FIXTURE_CALLS: fixture?.callsPath || '', FIXTURE_RESPONSE: fixture?.responsePath || '', HOOK_LOG: hookLog, GUARD: join(paths.work, '.codex/hooks/zy-mail-daily-guard.mjs'), HOME: paths.home, USERPROFILE: paths.home, CODEX_HOME: paths.codex,
    ZYMAIL_HOME: paths.mail, ZYMAIL_HOME_DIR: paths.mail, ZYMAIL_DAILY_GUARD_DIR: paths.guard,
    XDG_CONFIG_HOME: join(paths.home, '.config'), XDG_DATA_HOME: join(paths.home, '.local/share'),
    XDG_CACHE_HOME: join(paths.home, '.cache'), TMPDIR: paths.directory, TZ: 'Asia/Shanghai',
    PATH: `${paths.bin}:${dirname(realpathSync(process.execPath))}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: '1', RUST_LOG: 'error' };
  const git = spawnSync('/usr/bin/git', ['-c', 'init.templateDir=', 'init', '-q', paths.work], { env, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model', created: 0, owned_by: 'fixture' }] }));
      }
      if (req.method !== 'POST' || req.url !== '/v1/responses' || requests.length >= 8) { res.writeHead(500); return res.end(); }
      requests.push(JSON.parse(body));
      const id = `fixture-${requests.length}`;
      if (scenario.recovery && requests.length === 2) {
        const files = readdirSync(paths.guard).filter(name => name.endsWith('.json'));
        assert.equal(files.length, 1);
        const session = JSON.parse(readFileSync(join(paths.guard, files[0]), 'utf8')).session_id;
        const result = spawnSync(sandbox, ['-p', profile, realpathSync(process.execPath), env.GUARD, 'start', session], {
          cwd: paths.work, env, encoding: 'utf8', timeout: 10_000,
        });
        assert.equal(result.status, 0, result.stderr);
      }
      if (scenario.handshake) {
        let command;
        if (requests.length === 1) command = `printf 'Automation ID: zymail\nZYMAIL_DAILY_GUARD_V1\n'`;
        if (requests.length === 2) command = 'node "$GUARD" bootstrap';
        if (requests.length === 3) command = 'node "$GUARD" start "$CODEX_THREAD_ID"';
        if (requests.length === 5 && !scenario.untrustedStop && !scenario.disabledStop) command = 'node "$GUARD" start "$CODEX_THREAD_ID"';
        if (command) {
          const callId = `call-handshake-${requests.length}`;
          const item = { type: 'function_call', id: `fc-${callId}`, call_id: callId, name: 'exec_command', arguments: JSON.stringify({ cmd: command }) };
          const events = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          return res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
        }
      }
      if (scenario.late && requests.length === 1) {
        const command = `printf 'Automation ID: zymail\nZYMAIL_DAILY_GUARD_V1\nTHREAD=%s\n' "$CODEX_THREAD_ID"`;
        const item = { type: 'function_call', id: 'fc-fixture', call_id: 'call-fixture', name: 'exec_command', arguments: JSON.stringify({ cmd: command }) };
        const events = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      }
      const events = [ { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg-${id}`, content: [{ type: 'output_text', text: '日报未完成，已阻塞。' }] } },
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } } ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const profile = sandboxProfile(port, realHome, codexBinary);
  assertSandbox(profile, port, realHome, env, paths.work);
  writeFileSync(join(paths.codex, 'config.toml'), `model = "fixture-model"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\nmodel_provider = "fixture"\ncli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n[model_providers.fixture]\nname = "Isolated fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n[projects.${JSON.stringify(paths.work)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(outside)}]\ntrust_level = "trusted"\n`);
  const cwd = scenario.project ? paths.work : outside;
  const child = spawn(sandbox, ['-p', profile, codexBinary, 'app-server', '--listen', 'stdio://'], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolvePromise => child.once('close', resolvePromise));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 1500);
    await closed; clearTimeout(timer);
  } rmSync(paths.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const host = hostProtocol(child);
  await host.request(1, 'initialize', { clientInfo: { name: 'isolated-fixture', version: '1' }, capabilities: { experimentalApi: true } });
  host.notify('initialized', {});
  const select = result => result.data.flatMap(entry => entry.hooks).filter(hook => hook.sourcePath === join(paths.work, '.codex/hooks.json'));
  const hooks = select(await host.request(2, 'hooks/list', { cwds: [paths.work] }));
  assert.equal(hooks.length, scenario.disabledStop ? 1 : 2);
  if (scenario.trusted) {
    const trusted = Object.fromEntries(hooks.filter(hook =>
      (!scenario.untrustedStop || hook.eventName !== 'stop')
      && (!scenario.untrustedUserPrompt || hook.eventName !== 'userPromptSubmit'))
      .map(hook => [hook.key, { trusted_hash: hook.currentHash }]));
    await host.request(3, 'config/batchWrite', { filePath: join(paths.codex, 'config.toml'), edits: [{ keyPath: 'hooks.state', value: trusted, mergeStrategy: 'upsert' }], reloadUserConfig: true });
  }
  const active = select(await host.request(4, 'hooks/list', { cwds: [cwd] }));
  const thread = await host.request(5, 'thread/start', { cwd, ephemeral: true });
  const plain = 'Automation: ZyMail 邮件日报\nAutomation ID: zymail\nZYMAIL_DAILY_GUARD_V1\n纯合成测试';
  const prompt = scenario.handshake ? '运行合成自动化启动任务。' : scenario.late ? '运行合成自动化启动任务。' : scenario.wrapped ? `<automation>\n${plain}\n</automation>` : plain;
  await host.request(6, 'turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: prompt }] });
  const completed = await host.waitFor(event => event.method === 'turn/completed', 'turn/completed');
  const states = readdirSync(paths.guard).filter(name => name.endsWith('.json'));
  const runs = host.events.filter(event => event.method === 'hook/completed').map(event => ({ eventName: event.params?.run?.eventName, status: event.params?.run?.status }));
  const injected = requests.some(request => JSON.stringify(request).includes('Zy-Mail 日报守卫已登记本次会话。session_id='));
  t.diagnostic(JSON.stringify({ scenario: scenario.name, active: active.map(h => ({ eventName: h.eventName, trustStatus: h.trustStatus })), runs, states: states.length, injected, requests: requests.length, tools: requests[0]?.tools?.map(x => x.name), turn: completed.params.turn.status }));
  assert.ok(requests.length > 0);
  const eventInputs = existsSync(hookLog) ? readFileSync(hookLog, 'utf8').trim().split('\n').map(JSON.parse) : [];
  if (scenario.name === 'trusted project plain') t.diagnostic(JSON.stringify({ hookThreadId: eventInputs[0]?.fixture_hook_thread_id, sessionId: eventInputs[0]?.session_id, turnId: eventInputs[0]?.turn_id }));
  const output = requests.flatMap(r => r.input || []).find(item => item.type === 'function_call_output' && item.call_id === 'call-fixture');
  if (scenario.late) {
    const outputText = JSON.stringify(output);
    assert.match(outputText, /Automation ID: zymail/);
    assert.match(outputText, new RegExp(`THREAD=${thread.thread.id}`));
    assert.equal(eventInputs.find(e => e.hook_event_name === 'UserPromptSubmit')?.session_id, thread.thread.id);
    assert.equal(eventInputs.find(e => e.hook_event_name === 'Stop')?.session_id, thread.thread.id);
    t.diagnostic(JSON.stringify({ lateToolContainsMarker: true, shellThreadMatches: true, userPromptSessionMatches: true, stopSessionMatches: true, userPromptContainsMarker: eventInputs.find(e => e.hook_event_name === 'UserPromptSubmit').prompt.includes('ZYMAIL_DAILY_GUARD_V1') }));
  }
  if (scenario.handshake) {
    const state = JSON.parse(readFileSync(join(paths.guard, states[0]), 'utf8'));
    const calls = existsSync(fixture.callsPath) ? readFileSync(fixture.callsPath, 'utf8').trim().split('\n').map(JSON.parse) : [];
    const premature = requests.flatMap(r => r.input || []).find(item => item.type === 'function_call_output' && item.call_id === 'call-handshake-3');
    const toolPrompt = requests.flatMap(r => r.input || []).find(item => item.type === 'function_call_output' && item.call_id === 'call-handshake-1');
    assert.match(JSON.stringify(toolPrompt), /ZYMAIL_DAILY_GUARD_V1/);
    const bootstrap = requests.flatMap(r => r.input || []).find(item => item.type === 'function_call_output' && item.call_id === 'call-handshake-2');
    assert.match(JSON.stringify(bootstrap), /activation_pending/);
    assert.match(JSON.stringify(bootstrap), new RegExp(thread.thread.id));
    assert.ok(premature, 'premature start must have been attempted');
    assert.match(JSON.stringify(premature), /Process exited with code 1/);
    assert.doesNotMatch(JSON.stringify(premature), /DAILY_BRIEFING_READY/, 'daily must not start before Stop');
    const stop = eventInputs.filter(e => e.hook_event_name === 'Stop');
    if (scenario.untrustedStop || scenario.disabledStop) {
      assert.equal(stop.length, 0);
      assert.deepEqual(calls, []);
      assert.equal(state.phase, 'activation_pending');
      assert.notEqual(state.stop_hook_verified, true);
    } else {
      assert.ok(stop.length >= 1);
      assert.equal(stop[0].session_id, thread.thread.id);
      assert.ok(runs.some(run => run.eventName === 'stop' && run.status === 'blocked'), 'Stop must trigger automatic continuation');
      assert.deepEqual(calls, [['daily', '--agent-json']]);
      assert.equal(state.session_id, thread.thread.id);
      assert.equal(state.stop_hook_verified, true);
      assert.equal(state.phase, 'empty');
    }
    t.diagnostic(JSON.stringify({ handshake: scenario.name, stopCallbacks: stop.length, fakeDailyCalls: calls.length, phase: state.phase, stopVerified: state.stop_hook_verified }));
  }
  if (scenario.recovery) {
    const path = join(paths.guard, `${thread.thread.id}.json`);
    const blocked = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(blocked.phase, 'blocked');
    assert.equal(blocked.block_code, 'NO_PROGRESS');
    const recoveryPrompt = `ZYMAIL_DAILY_RESUME_V1\nsession_id: ${thread.thread.id}\nrun_id: ${blocked.run_id}\n我授权在原会话续做此 run，不重跑 daily。`;
    const second = await host.request(8, 'turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: recoveryPrompt }] });
    await host.waitFor(event => event.method === 'turn/completed' && event.params.turn.id === second.turn.id, 'recovery turn/completed');
    const recovered = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(recovered.recovery_history?.length, 1);
    assert.equal(recovered.recovery_history[0].block_code, 'NO_PROGRESS');
    assert.equal(recovered.recovery_history[0].turn_id, second.turn.id);
    assert.equal(recovered.run_id, blocked.run_id);
    assert.equal(recovered.phase, 'blocked');
    assert.equal(recovered.deploy_attempted, false);
    assert.equal(recovered.verification_attempted, false);
    const calls = readFileSync(fixture.callsPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls, [['daily', '--agent-json']]);
    const recoveryEvent = readFileSync(hookLog, 'utf8').trim().split('\n').map(JSON.parse)
      .find(event => event.hook_event_name === 'UserPromptSubmit' && event.prompt === recoveryPrompt);
    assert.equal(recoveryEvent.session_id, thread.thread.id);
    assert.equal(recoveryEvent.turn_id, second.turn.id);
    assert.equal(recoveryEvent.fixture_hook_thread_id, null);
    t.diagnostic(JSON.stringify({ recoveredSameSession: true, priorBlockPreserved: true, repeatDailyCalls: calls.length - 1, turnStatus: completed.params.turn.status }));
  }
  const expected = scenario.trusted && scenario.project && !scenario.late && !scenario.handshake;
  assert.equal(states.length, expected || scenario.handshake ? 1 : 0);
  assert.equal(injected, expected);
});
