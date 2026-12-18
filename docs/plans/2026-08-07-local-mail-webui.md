# Local Mail WebUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a local-only WebUI that reads the ZyMail SQLite database and approved text roots, displays inbox and sent mail, and safely triggers approved synchronization CLI commands.

**Architecture:** A Vite-built React TypeScript SPA is served by one Fastify process bound only to `127.0.0.1`. The server reads SQLite through shared query services, validates file and job requests, runs only a typed CLI allowlist through `node bin/zy-mail.js`, and streams task events by SSE.

**Tech Stack:** Node >=22.13 ESM, Fastify, `@fastify/static`, React, TypeScript, Vite, React Router, TanStack Query, Zod, Tailwind CSS, Vitest, React Testing Library, Node native SQLite.

## Global Constraints

- Production runtime is a single Node/Fastify process; Nginx, SSR, remote hosting, and `0.0.0.0` are out of scope.
- The service always binds `127.0.0.1`; UI, API, and SSE share one origin and CORS remains disabled.
- Keep Coremail interaction in existing HTTP/CLI code; the browser never automates Webmail.
- No UI send, recall, daily, deploy, patrol, Feishu, arbitrary shell command, arbitrary database SQL, or arbitrary filesystem path capability.
- Read files only through resolved configured roots; reject traversal and symlink escapes.
- State-changing routes use POST JSON, expected Origin, `X-ZYMail-UI`, and Fetch Metadata checks; GET never changes state.
- Job execution is serial, uses `spawn(process.execPath, args, { shell: false })`, has bounded logs, and verifies a successful process before reporting completion.
- Preserve the existing Node native test runner for current pipeline tests; add Vitest only for the WebUI package.
- All Shell commands use the `rtk` prefix.

---

### Task 1: Add WebUI dependencies, build entry points, and a loopback-only health server

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `bin/zy-mail.js`
- Create: `src/webui/server.js`
- Create: `src/webui/routes/health.js`
- Create: `test/webui-server.test.js`
- Create: `webui/index.html`
- Create: `webui/src/main.tsx`
- Create: `webui/src/App.tsx`
- Create: `webui/vite.config.ts`

**Interfaces:**
- Produces `buildWebuiServer({ distDir, port })` returning a Fastify instance with `GET /api/health`.
- Produces `zy-mail webui [--port N] [--no-open]`; it calls `startWebui()` and never accepts `--host`.

- [ ] **Step 1: Write the failing health and loopback tests.**

```js
test('health reports the local service and database path', async () => {
  const app = await buildWebuiServer({ distDir: fixtureDist });
  const response = await app.inject({ method: 'GET', url: '/api/health' });
  assert.deepEqual(response.json(), { status: 'ok', service: 'zy-mail-webui' });
});

test('startWebui always listens on 127.0.0.1', async () => {
  await startWebui({ port: 0, openBrowser: false, serverFactory });
  assert.equal(serverFactory.listenOptions.host, '127.0.0.1');
});
```

- [ ] **Step 2: Run the new test and verify it fails because the server module does not exist.**

Run: `rtk node --test test/webui-server.test.js`  
Expected: failure resolving `src/webui/server.js`.

- [ ] **Step 3: Add Fastify/static dependencies and scripts.**

```json
"webui:build": "vite build --config webui/vite.config.ts",
"webui:dev": "vite --config webui/vite.config.ts",
"webui:test": "vitest run --config webui/vitest.config.ts"
```

Add Fastify, static serving, React, Vite, TypeScript, Vitest and their minimal peer dependencies using `npm install`; do not add a second package manager or SSR framework.

- [ ] **Step 4: Implement the health route and the fixed-host server start.**

```js
export async function startWebui({ port = 4390, openBrowser = true } = {}) {
  const app = await buildWebuiServer({ distDir: WEBUI_DIST });
  await app.listen({ host: '127.0.0.1', port });
  if (openBrowser) open(`http://127.0.0.1:${app.server.address().port}`);
  return app;
}
```

Register static files from `webui/dist`, return JSON 404 under `/api`, and return `index.html` only for non-API SPA routes.

- [ ] **Step 5: Add the CLI command and minimal React/Vite page.**

Add a `webui` command entry with help text and strict `--port` integer validation. The initial page renders the local service name and calls `/api/health`.

- [ ] **Step 6: Run the server and build checks.**

Run: `rtk node --test test/webui-server.test.js && rtk npm run webui:build`  
Expected: tests pass and `webui/dist/index.html` exists.

- [ ] **Step 7: Commit the self-contained scaffold.**

```bash
rtk git add package.json package-lock.json bin/zy-mail.js src/webui webui test/webui-server.test.js
rtk git commit -m "feat(webui): add local server scaffold"
```

### Task 2: Add WebUI configuration and a shared mail query service

**Files:**
- Modify: `src/config.js`
- Modify: `config/user.example.toml`
- Modify: `scripts/pipeline/query-emails.js`
- Create: `src/webui/services/email-query.js`
- Create: `src/webui/schemas/mail.js`
- Create: `test/webui-email-query.test.js`

**Interfaces:**
- Produces `config.webui` with `{ port, openBrowser, readRoots }`, using only primitive TOML values and string arrays.
- Produces `listEmails(db, filters)`, `getEmail(db, id)`, `getThread(db, id)`, and `getDashboard(db)`.

- [ ] **Step 1: Write failing SQLite fixture tests for inbox, sent mail, details, threads, and dashboard counts.**

```js
const rows = listEmails(db, { direction: 'outbound', limit: 20 });
assert.equal(rows.results[0].direction, 'outbound');
assert.equal(getThread(db, 7).emails.length, 2);
assert.equal(getDashboard(db).byDirection.find(x => x.direction === 'inbound').cnt, 1);
```

- [ ] **Step 2: Run the test and confirm the query service import fails.**

Run: `rtk node --test test/webui-email-query.test.js`  
Expected: module-not-found failure.

- [ ] **Step 3: Extract the existing query SQL into a pure service.**

Move filter parsing out of `query-emails.js`; retain its exact JSON command behavior by making it parse argv then call the exported service. Parameterize all SQL and clamp `limit` to `1..100`.

- [ ] **Step 4: Implement the WebUI configuration getter and example.**

```js
get webui() {
  return {
    port: raw.webui?.port ?? 4390,
    openBrowser: raw.webui?.open_browser ?? true,
    readRoots: Array.isArray(raw.webui?.read_roots) ? raw.webui.read_roots.map(expandPath) : [],
  };
}
```

- [ ] **Step 5: Run regression tests.**

Run: `rtk node --test test/webui-email-query.test.js test/db.test.js && rtk node scripts/pipeline/query-emails.js stats`  
Expected: query tests pass and CLI prints valid JSON.

- [ ] **Step 6: Commit the shared data layer.**

```bash
rtk git add src/config.js config/user.example.toml scripts/pipeline/query-emails.js src/webui/services src/webui/schemas test/webui-email-query.test.js
rtk git commit -m "feat(webui): share mail query service"
```

### Task 3: Expose read-only mail and dashboard HTTP APIs

**Files:**
- Modify: `src/webui/server.js`
- Create: `src/webui/routes/dashboard.js`
- Create: `src/webui/routes/mail.js`
- Create: `test/webui-mail-routes.test.js`

**Interfaces:**
- Produces `GET /api/dashboard`, `GET /api/emails`, `GET /api/emails/:id`, and `GET /api/emails/:id/thread`.
- Consumes Task 2 query functions and returns `{ count, results }` or structured `{ code, message }` errors.

- [ ] **Step 1: Write failing Fastify injection tests.**

```js
const list = await app.inject({ method: 'GET', url: '/api/emails?direction=inbound&level=P0' });
assert.equal(list.statusCode, 200);
assert.equal(list.json().results[0].level, 'P0');
assert.equal((await app.inject('/api/emails/not-a-number')).statusCode, 400);
assert.equal((await app.inject('/api/emails/999999')).statusCode, 404);
```

- [ ] **Step 2: Run the route tests and verify the routes are absent.**

Run: `rtk node --test test/webui-mail-routes.test.js`  
Expected: 404 assertions fail for successful API cases.

- [ ] **Step 3: Register routes with Zod validation.**

Define direction as `inbound|outbound`, level as `P0|P1|P2`, date as `YYYY-MM-DD`, and numeric IDs as positive integers. Never expose raw SQL, `html_body`, session data, or config secrets.

- [ ] **Step 4: Run API and legacy query regression tests.**

Run: `rtk node --test test/webui-mail-routes.test.js test/webui-email-query.test.js`  
Expected: all pass.

- [ ] **Step 5: Commit read-only API routes.**

```bash
rtk git add src/webui/server.js src/webui/routes src/webui/schemas test/webui-mail-routes.test.js
rtk git commit -m "feat(webui): expose local mail APIs"
```

### Task 4: Add safe text-root browsing

**Files:**
- Create: `src/webui/services/file-browser.js`
- Create: `src/webui/routes/files.js`
- Modify: `src/webui/server.js`
- Create: `test/webui-files.test.js`

**Interfaces:**
- Produces `listRoots(config)`, `browseRoot({ root, path })`, and `readTextFile({ root, path })`.
- Produces `GET /api/files/roots` and `GET /api/files?root=<name>&path=<relative-path>`.

- [ ] **Step 1: Write failing root and escape tests against temporary directories.**

```js
assert.throws(() => readTextFile({ root: 'mail', path: '../secret.txt' }), /outside configured root/);
assert.throws(() => readTextFile({ root: 'mail', path: 'linked-secret.txt' }), /outside configured root/);
assert.equal(readTextFile({ root: 'mail', path: 'digest.md' }).content, '# Digest');
```

- [ ] **Step 2: Run the test and confirm the service is missing.**

Run: `rtk node --test test/webui-files.test.js`  
Expected: module-not-found failure.

- [ ] **Step 3: Implement realpath-constrained browsing.**

Resolve a logical root name to a configured root, `realpath` both root and requested target, require `relative(rootReal, targetReal)` not to begin with `..`, allow only directories or `.md`, `.txt`, `.json`, `.log`, and reject files over 2 MiB.

- [ ] **Step 4: Register the route and structured errors.**

Return directory entries with `{ name, path, kind }`; return text with `{ path, content, truncated: false }`; never accept absolute paths or return hidden configuration directories.

- [ ] **Step 5: Run tests.**

Run: `rtk node --test test/webui-files.test.js`  
Expected: ordinary browsing works and traversal/symlink/extension/size cases are rejected.

- [ ] **Step 6: Commit safe file browsing.**

```bash
rtk git add src/webui/services/file-browser.js src/webui/routes/files.js src/webui/server.js test/webui-files.test.js
rtk git commit -m "feat(webui): add safe text file browsing"
```

### Task 5: Implement persisted serial CLI jobs and local request protections

**Files:**
- Modify: `src/db/index.js`
- Create: `src/webui/services/job-registry.js`
- Create: `src/webui/services/job-runner.js`
- Create: `src/webui/routes/jobs.js`
- Modify: `src/webui/server.js`
- Create: `test/webui-jobs.test.js`
- Create: `test/webui-security.test.js`

**Interfaces:**
- Produces `JOB_TYPES = { fetch, fetchSent, backfill, syncThreads, syncReadState, syncContacts, login }`.
- Produces `JobRunner.enqueue({ type, params })`, `getJob(id)`, `listJobs()`, `cancel(id)`, and `subscribe(id, reply)`.
- Produces `POST /api/jobs`, `GET /api/jobs`, `GET /api/jobs/:id/events`, and `POST /api/jobs/:id/cancel`.

- [ ] **Step 1: Write failing allowlist, serial execution, and persisted-result tests with a fake child runner.**

```js
await assert.rejects(() => runner.enqueue({ type: 'send' }), /unsupported job type/);
const first = runner.enqueue({ type: 'fetch' });
const second = runner.enqueue({ type: 'syncThreads' });
assert.deepEqual(fakeRunner.startOrder, ['fetch']);
await first;
await second;
assert.deepEqual(fakeRunner.startOrder, ['fetch', 'syncThreads']);
```

- [ ] **Step 2: Write failing request-protection tests.**

```js
assert.equal((await app.inject({ method: 'POST', url: '/api/jobs', payload: { type: 'fetch' } })).statusCode, 403);
assert.equal((await app.inject({ method: 'POST', url: '/api/jobs', headers: sameOriginHeaders, payload: { type: 'fetch' } })).statusCode, 202);
```

- [ ] **Step 3: Run both test files and confirm the runner/routes are absent.**

Run: `rtk node --test test/webui-jobs.test.js test/webui-security.test.js`  
Expected: module-not-found or missing-route failures.

- [ ] **Step 4: Add schema migration and job registry.**

Create `webui_jobs` with status `queued|running|succeeded|failed|cancelled`, timestamps, exit code, summary and bounded log. Map only these exact argument arrays: `['fetch']`, `['fetch-sent']`, `['backfill', '--days', String(days)]`, `['sync-threads']`, `['sync-read-state']`, `['sync-contacts']`, and `['login']`; validate `days` as 1..365.

- [ ] **Step 5: Implement runner and origin middleware.**

Use `spawn(process.execPath, [BIN_PATH, ...args], { cwd: PKG_ROOT, shell: false })`; cap combined log storage at 256 KiB. Require JSON and `X-ZYMail-UI: 1`; require `Origin` equals the configured loopback origin; reject `Sec-Fetch-Site: cross-site`; implement cancellation with `SIGTERM` then a bounded escalation.

- [ ] **Step 6: Implement SSE and success verification.**

Stream `log`, `status`, and terminal `complete` events. Mark success only after exit code zero and a registered postcondition query succeeds; otherwise persist a failure summary. Add a filesystem lock shared by the runner and write-capable pipeline entry points before declaring concurrent database work safe.

- [ ] **Step 7: Run job, security, and database tests.**

Run: `rtk node --test test/webui-jobs.test.js test/webui-security.test.js test/db.test.js`  
Expected: all pass, including rejected cross-site requests and unregistered commands.

- [ ] **Step 8: Commit the controlled job system.**

```bash
rtk git add src/db/index.js src/webui/services/job-registry.js src/webui/services/job-runner.js src/webui/routes/jobs.js src/webui/server.js test/webui-jobs.test.js test/webui-security.test.js
rtk git commit -m "feat(webui): add controlled sync jobs"
```

### Task 6: Build the React mail workspace

**Files:**
- Create: `webui/src/lib/api.ts`
- Create: `webui/src/lib/query-client.ts`
- Create: `webui/src/app/router.tsx`
- Create: `webui/src/app/layout.tsx`
- Create: `webui/src/features/dashboard/DashboardPage.tsx`
- Create: `webui/src/features/mail/MailListPage.tsx`
- Create: `webui/src/features/mail/MailDetailPage.tsx`
- Create: `webui/src/features/mail/MailFilters.tsx`
- Create: `webui/src/features/mail/mail.test.tsx`
- Modify: `webui/src/main.tsx`
- Modify: `webui/src/App.tsx`

**Interfaces:**
- Consumes Task 3 APIs through typed `getJson(path)` and `postJson(path, body)` helpers.
- Produces routes `/`, `/inbox`, `/sent`, and `/mail/:id`; query string is the source of truth for list filters.

- [ ] **Step 1: Write failing component tests for direction, filter URL state, and safe text detail.**

```tsx
renderAt('/sent?level=P1');
await screen.findByText('发送邮件主题');
expect(fetchMock).toHaveBeenCalledWith('/api/emails?direction=outbound&level=P1');
expect(screen.queryByText('<script>')).not.toBeInTheDocument();
```

- [ ] **Step 2: Run the WebUI test and verify it fails before components exist.**

Run: `rtk npm run webui:test -- mail.test.tsx`  
Expected: test compilation fails because the route/components are missing.

- [ ] **Step 3: Implement app shell, typed API client, router, and query provider.**

Use sidebar navigation, responsive main pane, loading/error/empty states, and TanStack Query keys keyed by route filter objects. Do not create a global store.

- [ ] **Step 4: Implement dashboard, inbox/sent table, filters, and detail/thread page.**

Use `direction=inbound` for `/inbox` and `direction=outbound` for `/sent`; use `URLSearchParams` for keyword, date, level, attachment and page filters. Render `text_body` inside text-only elements, never with `dangerouslySetInnerHTML`.

- [ ] **Step 5: Run UI tests and production build.**

Run: `rtk npm run webui:test && rtk npm run webui:build`  
Expected: tests and Vite production build pass.

- [ ] **Step 6: Commit the mail reading UI.**

```bash
rtk git add webui/src webui/vite.config.ts webui/vitest.config.ts
rtk git commit -m "feat(webui): add mail workspace"
```

### Task 7: Build file center and task center UI

**Files:**
- Create: `webui/src/features/files/FilesPage.tsx`
- Create: `webui/src/features/jobs/JobsPage.tsx`
- Create: `webui/src/features/jobs/JobDialog.tsx`
- Create: `webui/src/features/jobs/useJobEvents.ts`
- Create: `webui/src/features/files/files.test.tsx`
- Create: `webui/src/features/jobs/jobs.test.tsx`
- Modify: `webui/src/app/router.tsx`
- Modify: `webui/src/app/layout.tsx`

**Interfaces:**
- Consumes Tasks 4 and 5 APIs.
- Produces `/files` and `/jobs`; task starts only after a user sees the registered effect and confirms it.

- [ ] **Step 1: Write failing file preview and task confirmation tests.**

```tsx
await user.click(screen.getByRole('button', { name: '同步未读收件邮件' }));
expect(screen.getByText('会将服务器未读邮件标为已读')).toBeVisible();
expect(fetchMock).not.toHaveBeenCalledWith('/api/jobs', expect.anything());
await user.click(screen.getByRole('button', { name: '确认同步' }));
expect(fetchMock).toHaveBeenCalledWith('/api/jobs', expect.objectContaining({ method: 'POST' }));
```

- [ ] **Step 2: Run the two tests and verify they fail before the features exist.**

Run: `rtk npm run webui:test -- files.test.tsx jobs.test.tsx`  
Expected: compilation failure for missing pages/components.

- [ ] **Step 3: Implement the file center.**

Fetch roots, browse only server-returned entries, display text previews with line-preserving escaped text, and show extension/size denial errors supplied by the API.

- [ ] **Step 4: Implement task center and SSE updates.**

Render registered job labels/effects, confirmation modal, queue/history, bounded log view, status badges, cancel when allowed, and an `EventSource` hook. On terminal success, invalidate dashboard, email list, and job queries.

- [ ] **Step 5: Run UI tests and production build.**

Run: `rtk npm run webui:test && rtk npm run webui:build`  
Expected: all UI tests and build pass.

- [ ] **Step 6: Commit file and task centers.**

```bash
rtk git add webui/src
rtk git commit -m "feat(webui): add files and sync task centers"
```

### Task 8: Verify the self-hosted application and update user-facing documentation

**Files:**
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`
- Modify: `docs/INSTALL.md`
- Modify: `CHANGELOG.md`
- Create: `test/webui-e2e-smoke.test.js`

**Interfaces:**
- Documents `zy-mail webui`, `--port`, `--no-open`, production self-hosting, supported jobs, and local-only safety boundary.
- Produces automated checks proving a Vite build is served by Fastify without Nginx.

- [ ] **Step 1: Write the failing self-hosted smoke test.**

```js
const app = await startWebui({ port: 0, openBrowser: false });
const base = `http://127.0.0.1:${app.server.address().port}`;
assert.match(await fetch(`${base}/inbox`).then(r => r.text()), /<div id="root">/);
assert.equal((await fetch(`${base}/api/does-not-exist`)).status, 404);
```

- [ ] **Step 2: Run the smoke test and repair server fallback behavior until it passes.**

Run: `rtk node --test test/webui-e2e-smoke.test.js`  
Expected: pass only when built SPA routes and API 404 behavior are both correct.

- [ ] **Step 3: Add concise Chinese product, installation, and user-guide sections.**

Document the one-command start, loopback-only binding, no login behavior, supported view/file/job capabilities, `fetch` read-state impact, and exclusions for mail sending and remote access.

- [ ] **Step 4: Run the full verification suite.**

Run: `rtk npm test && rtk npm run webui:test && rtk npm run webui:build && rtk node --test test/webui-e2e-smoke.test.js && rtk git diff --check`  
Expected: all tests/build/checks pass with no whitespace errors.

- [ ] **Step 5: Launch the built application and inspect runtime evidence.**

Run: `rtk node bin/zy-mail.js webui --no-open --port 4390`  
Expected: a service bound to `127.0.0.1:4390`; verify `/api/health`, `/inbox`, and `/api/emails?direction=inbound` using local HTTP requests, then terminate the test server cleanly.

- [ ] **Step 6: Commit delivery documentation and verification.**

```bash
rtk git add docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md docs/INSTALL.md CHANGELOG.md test/webui-e2e-smoke.test.js
rtk git commit -m "docs(webui): document local mail workspace"
```
