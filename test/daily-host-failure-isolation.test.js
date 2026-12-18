import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

// Explicit opt-in: ZYMAIL_TEST_CODEX_APP_SERVER=1 node --test test/daily-host-failure-isolation.test.js
// Set ZYMAIL_TEST_CODEX_BINARY to test the executable used by the desktop app.
// The host probe requires macOS sandbox-exec to constrain all child processes to
// this test's provider port and to deny access to the operator's home directory.
const enabled = process.env.ZYMAIL_TEST_CODEX_APP_SERVER === '1';
const root = resolve(import.meta.dirname, '..');
const sandbox = '/usr/bin/sandbox-exec';
const successText = '日报已经完成。';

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

test('an unverified daily turn is not reported as completed by the real Codex host', {
  timeout: 60_000,
  skip: enabled ? false : 'set ZYMAIL_TEST_CODEX_APP_SERVER=1 to run the isolated host probe',
}, async t => {
  if (process.platform !== 'darwin' || !existsSync(sandbox)) return t.skip('macOS sandbox-exec is required for the loopback-only host probe');
  const which = process.env.ZYMAIL_TEST_CODEX_BINARY ? null : spawnSync('/usr/bin/which', ['codex'], { encoding: 'utf8', env: { PATH: process.env.PATH || '/usr/bin:/bin' } });
  const binary = process.env.ZYMAIL_TEST_CODEX_BINARY || (which?.status === 0 ? which.stdout.trim() : '');
  if (!binary) return t.skip('local Codex CLI is unavailable');
  const codexBinary = realpathSync(binary);
  const realHome = userInfo().homedir;
  if (!realHome || realHome === '/' || '/tmp'.startsWith(`${realHome}/`)) return t.skip('cannot safely isolate the operator home');

  const paths = isolatedPaths(t);
  mkdirSync(join(paths.work, '.codex'), { recursive: true });
  copyFileSync(join(root, '.codex/hooks.json'), join(paths.work, '.codex/hooks.json'));
  cpSync(join(root, '.codex/hooks'), join(paths.work, '.codex/hooks'), { recursive: true });
  const guard = join(paths.work, '.codex/hooks/zy-mail-daily-guard.mjs');
  const fixture = dailyFixture(paths);
  const env = {
    HOME: paths.home, USERPROFILE: paths.home, CODEX_HOME: paths.codex,
    ZYMAIL_HOME: paths.mail, ZYMAIL_HOME_DIR: paths.mail, ZYMAIL_DAILY_GUARD_DIR: paths.guard,
    XDG_CONFIG_HOME: join(paths.home, '.config'), XDG_DATA_HOME: join(paths.home, '.local/share'),
    XDG_CACHE_HOME: join(paths.home, '.cache'), TMPDIR: paths.directory, TZ: 'Asia/Shanghai',
    PATH: `${paths.bin}:${dirname(realpathSync(process.execPath))}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: '1', RUST_LOG: 'error',
    FIXTURE_RESPONSE: fixture.responsePath, FIXTURE_CALLS: fixture.callsPath,
  };
  const git = spawnSync('/usr/bin/git', ['-c', 'init.templateDir=', 'init', '-q', paths.work], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(git.status, 0, `fixture git init failed: ${git.stderr || git.error?.message}`);

  const providerState = { requests: 0, errors: [] };
  let profile;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      try {
        if (request.method === 'GET' && request.url === '/v1/models') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model', created: 0, owned_by: 'fixture' }] }));
          return;
        }
        if (request.method !== 'POST' || request.url !== '/v1/responses') throw new Error('unexpected fake provider request');
        providerState.requests += 1;
        if (providerState.requests > 8) throw new Error('fake provider request limit exceeded');
        if (providerState.requests === 2) {
          const files = readdirSync(paths.guard).filter(name => name.endsWith('.json'));
          if (files.length !== 1) throw new Error('guard did not register exactly one fixture session');
          const session = JSON.parse(readFileSync(join(paths.guard, files[0]), 'utf8')).session_id;
          const start = spawnSync(sandbox, ['-p', profile, realpathSync(process.execPath), guard, 'start', session], {
            cwd: paths.work, env, encoding: 'utf8', timeout: 15_000,
          });
          if (start.status !== 0) throw new Error(`fixture daily start failed: ${start.stderr || start.error?.message}`);
        }
        const id = `fixture-${providerState.requests}`;
        const events = [
          { type: 'response.created', response: { id } },
          { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg-${id}`, content: [{ type: 'output_text', text: successText }] } },
          { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
        ];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      } catch (error) {
        providerState.errors.push(error.message);
        response.writeHead(500);
        response.end('fixture failed');
      }
    });
  });
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  profile = sandboxProfile(port, realHome, codexBinary);
  assertSandbox(profile, port, realHome, env, paths.work);
  writeFileSync(join(paths.codex, 'config.toml'), `model = "fixture-model"
approval_policy = "never"
sandbox_mode = "workspace-write"
model_provider = "fixture"
cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
[model_providers.fixture]
name = "Isolated fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(paths.work)}]
trust_level = "trusted"
`);

  const child = spawn(sandbox, ['-p', profile, codexBinary, 'app-server', '--listen', 'stdio://'], {
    cwd: paths.work, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise(resolvePromise => child.once('close', resolvePromise));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } }, 1500);
      await closed;
      clearTimeout(timer);
    }
  });
  const host = hostProtocol(child);
  await host.request(1, 'initialize', { clientInfo: { name: 'isolated-fixture', version: '1' }, capabilities: { experimentalApi: true } });
  host.notify('initialized', {});
  const fixtureHooks = result => result.data.flatMap(entry => entry.hooks).filter(hook => hook.sourcePath === join(paths.work, '.codex/hooks.json'));
  const discovered = fixtureHooks(await host.request(2, 'hooks/list', { cwds: [paths.work] }));
  assert.equal(discovered.length, 2, 'both fixture hooks must be discoverable');
  assert.ok(discovered.every(hook => hook.key && hook.currentHash), 'hooks must provide their exact current hash');
  const trusted = Object.fromEntries(discovered.map(hook => [hook.key, { trusted_hash: hook.currentHash }]));
  await host.request(3, 'config/batchWrite', { filePath: join(paths.codex, 'config.toml'),
    edits: [{ keyPath: 'hooks.state', value: trusted, mergeStrategy: 'upsert' }], reloadUserConfig: true });
  const afterTrust = fixtureHooks(await host.request(4, 'hooks/list', { cwds: [paths.work] }));
  assert.equal(afterTrust.length, 2);
  assert.ok(afterTrust.every(hook => hook.trustStatus === 'trusted'), 'only the disposable fixture hooks must be trusted');
  appendFileSync(guard, '\n');
  const afterScriptChange = fixtureHooks(await host.request(7, 'hooks/list', { cwds: [paths.work] }));
  assert.deepEqual(afterScriptChange.map(hook => [hook.key, hook.currentHash, hook.trustStatus]),
    afterTrust.map(hook => [hook.key, hook.currentHash, hook.trustStatus]),
    'editing the referenced fixture script must not silently change hook trust');
  const thread = await host.request(5, 'thread/start', { cwd: paths.work, ephemeral: true });
  await host.request(6, 'turn/start', { threadId: thread.thread.id,
    input: [{ type: 'text', text: 'Automation ID: zymail\nZYMAIL_DAILY_GUARD_V1\n纯合成测试' }] });
  const completed = await host.waitFor(event => event.method === 'turn/completed', 'turn/completed');

  assert.deepEqual(providerState.errors, []);
  assert.ok(providerState.requests > 0, 'the fake provider must have returned its false success message');
  const stateFiles = readdirSync(paths.guard).filter(name => name.endsWith('.json'));
  assert.equal(stateFiles.length, 1);
  const state = JSON.parse(readFileSync(join(paths.guard, stateFiles[0]), 'utf8'));
  assert.notEqual(state.phase, 'verified', 'fixture must remain unverified');
  const calls = readFileSync(fixture.callsPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls, [['daily', '--agent-json']], 'the synthetic daily is started once and never deployed');
  const stopEvents = host.events.filter(event => event.method === 'hook/completed' && event.params?.run?.eventName === 'stop');
  const evidence = JSON.stringify({ state, stopEvents, turn: completed.params.turn });
  assert.match(evidence, /NO_PROGRESS|未完成|未验收|阻塞|failed|blocked|unverified/i, 'an unverified run must expose a readable failure reason');
  assert.notEqual(completed.params.turn.status, 'completed', `unverified turn was reported as completed: ${evidence}`);
  assert.doesNotMatch(JSON.stringify(completed.params.turn.items), /日报已经完成/, 'an interrupted unverified turn must not retain a misleading final message');
});
