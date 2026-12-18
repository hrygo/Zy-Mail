# WebUI Read Workspace Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the high-ROI reading loop for the local ZyMail WebUI with reliable attachment metadata, safe previews, full threads, actionable task completion, and trustworthy sync status.

**Architecture:** Keep the existing Fastify + React + polling architecture. Add focused domain services shared by CLI/pipelines and WebUI, keep all ordinary WebUI APIs read-only, and limit state-changing APIs to the existing two sync commands plus the explicitly approved `pending → done` action-item transition.

**Tech Stack:** Node.js >=22.13 ESM, node:sqlite, Fastify 5, React 19, TypeScript, Vite, Vitest/JSDOM, Node native test runner.

## Global Constraints

- WebUI remains a local single-user mail reading workspace bound only to `127.0.0.1`.
- The only WebUI state changes are `fetch`, `fetchSent`, and action-item `pending → done`.
- Do not add mail compose/send/recall, action-item create/edit/skip/reopen, remote attachment extraction, history repair, arbitrary CLI execution, or arbitrary filesystem access.
- Keep Coremail access in existing HTTP/CLI code; ordinary WebUI `GET` requests never fetch remotely or mutate SQLite.
- Preserve the invariant that `rg playwright src/` only matches the browser-authentication entry points already allowed by the project.
- Do not introduce React Router, React Query, SSE, a global state library, a new component framework, or new runtime dependencies.
- Do not expose absolute filesystem paths, session values, cookies, passwords, or environment dumps in API responses or logs.
- All state-changing requests require JSON, `X-ZYMail-UI: 1`, expected loopback Origin when present, and non-cross-site Fetch Metadata.
- Every production behavior change follows RED → GREEN → REFACTOR; preserve the failing and passing commands in the task report.
- Use `rtk` for supported shell commands. Do not push, merge, publish, or modify unrelated files.

---

### Task 1: Share attachment metadata upserts across acquisition pipelines

**Files:**
- Create: `src/services/attachment-store.js`
- Create: `test/attachment-store.test.js`
- Modify: `scripts/pipeline/fetch-unread.js`
- Modify: `scripts/pipeline/fetch-sent.js`
- Modify: `scripts/pipeline/mail-patrol.js`
- Modify: `scripts/pipeline/extract-attachments.js`

**Interfaces:**
- Produces `normalizeAttachmentMetadata(attachment)`.
- Produces `upsertAttachmentMetadata(db, emailId, attachments)` returning `{ inserted, updated, rows }`.
- Each input attachment uses `{ remoteId|remote_id|id, filename, mimeType|mime_type|contentType, size|contentLength, parsedPath|parsed_path, contentSummary|content_summary, category }`.
- Existing non-empty `remote_id`, `parsed_path`, `content_summary`, MIME, size, and category must not be erased by empty recaptures.

- [x] **Step 1: Write the failing attachment-store tests.**

Create a temporary database, call `initSchema(db)`, insert one email, then assert these exact behaviors:

```js
const first = upsertAttachmentMetadata(db, 7, [{
  id: "part-3", filename: "report.pdf", contentType: "application/pdf", contentLength: 42,
}]);
assert.equal(first.inserted, 1);

upsertAttachmentMetadata(db, 7, [{
  id: "part-3-new", filename: "report.pdf", parsedPath: "/tmp/report.pdf",
}]);
const rows = db.prepare("SELECT * FROM attachments WHERE email_id=7").all();
assert.equal(rows.length, 1);
assert.equal(rows[0].remote_id, "part-3-new");
assert.equal(rows[0].mime_type, "application/pdf");

upsertAttachmentMetadata(db, 7, [{ filename: "report.pdf" }]);
assert.equal(db.prepare("SELECT parsed_path FROM attachments WHERE email_id=7").get().parsed_path, "/tmp/report.pdf");
```

- [x] **Step 2: Run the new test and verify RED.**

Run: `rtk node --test test/attachment-store.test.js`  
Expected: FAIL because `src/services/attachment-store.js` does not exist.

- [x] **Step 3: Implement the minimal attachment-store service.**

Use parameterized SQLite statements. Match by non-empty `remote_id` first, then exact filename within the same email. Update fields with `COALESCE(NULLIF(?, ''), existing_column)` semantics; insert only when neither key matches. Wrap the list in `db.transaction()` and return counters plus the final rows.

- [x] **Step 4: Run the service test and verify GREEN.**

Run: `rtk node --test test/attachment-store.test.js`  
Expected: PASS with one row after the filename recapture.

- [x] **Step 5: Connect `fetch-unread` and `fetch-sent`.**

After `insertMany(records)`, resolve each stored email with:

```js
const emailRow = db.prepare("SELECT id FROM emails WHERE message_id=?").get(messageId);
upsertAttachmentMetadata(db, emailRow.id, msg.attachments.map((att) => ({
  remoteId: att.id,
  filename: att.filename,
  mimeType: att.contentType,
  size: att.contentLength,
})));
```

Do not download attachments in these fetch scripts.

- [x] **Step 6: Replace patrol and extract insert-only logic.**

Convert patrol download results and both API/targeted extract results to the same service input. Targeted extraction must update `remote_id`, `parsed_path`, summary, MIME, size, and category even when the filename already exists.

- [x] **Step 7: Run targeted and full regression tests.**

Run: `rtk node --test test/attachment-store.test.js test/db.test.js test/api-session.test.js && rtk npm test`  
Expected: all tests pass and no duplicate attachment row is produced by the new fixture.

- [x] **Step 8: Commit Task 1.**

```bash
rtk git add src/services/attachment-store.js test/attachment-store.test.js scripts/pipeline/fetch-unread.js scripts/pipeline/fetch-sent.js scripts/pipeline/mail-patrol.js scripts/pipeline/extract-attachments.js
rtk git commit -m "fix(attachments): persist shared attachment metadata"
```

---

### Task 2: Close image-proxy origin and tracking-image gaps

**Files:**
- Modify: `src/webui/services/image-proxy.js`
- Modify: `webui/src/email-html.ts`
- Modify: `test/webui-image-proxy.test.js`
- Modify: `webui/src/email-html.test.ts`

**Interfaces:**
- Produces `validateCoremailImageUrl(imageUrl, configuredBase)` returning a same-origin HTTPS `URL` or throwing `INVALID_IMAGE_ORIGIN`.
- `proxyCoremailImage()` uses `redirect: "manual"`, permits only image MIME types, and rejects bodies over `10 * 1024 * 1024` bytes.
- `sanitizeEmailHtml()` removes automatic external image loads while retaining local `/api/` and root-relative image URLs.

- [x] **Step 1: Add failing proxy-security tests.**

Add cases proving:

```js
assert.throws(
  () => validateCoremailImageUrl("https://untrusted.example.invalid/coremail/image", "https://mail.example.invalid"),
  /origin/i,
);
assert.throws(
  () => validateCoremailImageUrl("http://mail.example.invalid/coremail/image", "https://mail.example.invalid"),
  /HTTPS|origin/i,
);
assert.equal(
  validateCoremailImageUrl("/coremail/image", "https://mail.example.invalid").origin,
  "https://mail.example.invalid",
);
```

Mock `fetch` and assert it is called with `redirect: "manual"`; return `text/html` and assert the proxy rejects it.

- [x] **Step 2: Add a failing external-image sanitizer test.**

```ts
const result = sanitizeEmailHtml('<img src="https://tracker.invalid/pixel.gif"><img src="/api/emails/7/attachments/3/image">');
expect(result).not.toContain('src="https://tracker.invalid');
expect(result).toContain('data-blocked-src="https://tracker.invalid/pixel.gif"');
expect(result).toContain('src="/api/emails/7/attachments/3/image"');
```

- [x] **Step 3: Run both test files and verify RED.**

Run: `rtk node --test --experimental-test-module-mocks test/webui-image-proxy.test.js && rtk npm run webui:test -- email-html.test.ts`  
Expected: FAIL because the origin validator and blocked-image behavior are absent.

- [x] **Step 4: Implement exact-origin validation and bounded image responses.**

Resolve relative URLs against the configured base. Require configured base protocol `https:`, candidate protocol `https:`, and exact equality of `candidate.origin === base.origin`. Fetch with `redirect: "manual"`; reject 3xx, non-`image/` content types, declared content length over 10 MiB, and actual buffers over 10 MiB. Only after validation construct the Cookie and Referer headers.

- [x] **Step 5: Block automatic external images in sanitized HTML.**

For each `img[src]`, retain values beginning with `/`, `#`, or `cid:`. For `http:` or `https:` values, copy the original value to `data-blocked-src`, remove `src`, and add `data-external-image-blocked="true"`. Do not add a load button in this scope.

- [x] **Step 6: Run security tests and verify GREEN.**

Run: `rtk node --test --experimental-test-module-mocks test/webui-image-proxy.test.js && rtk npm run webui:test -- email-html.test.ts`  
Expected: all proxy and sanitizer tests pass.

- [x] **Step 7: Commit Task 2.**

```bash
rtk git add src/webui/services/image-proxy.js webui/src/email-html.ts test/webui-image-proxy.test.js webui/src/email-html.test.ts
rtk git commit -m "fix(webui): harden mail image loading"
```

---

### Task 3: Add local attachment preview/download and binary-aware file browsing

**Files:**
- Create: `src/webui/services/attachment-reader.js`
- Create: `src/webui/routes/attachments.js`
- Create: `test/webui-attachments.test.js`
- Modify: `src/webui/server.js`
- Modify: `src/webui/services/email-query.js`
- Modify: `src/webui/services/file-browser.js`
- Modify: `src/webui/routes/files.js`
- Modify: `test/webui-files.test.js`
- Modify: `test/webui-file-routes.test.js`
- Modify: `webui/src/types.ts`
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/FilesPanel.tsx`
- Create: `webui/src/components/MailDetail.test.tsx`

**Interfaces:**
- Produces `getAttachmentMeta(db, id)`, `readAttachment(db, id, { download })`, and `classifyPreview(filename, mimeType)`.
- Produces `GET /api/attachments/:id/meta`, `/content`, and `/download`.
- Attachment DTO replaces `parsed_path` with `availability: "preview"|"download"|"not_extracted"|"missing"`, `preview_kind`, `content_url`, and `download_url`.
- File entries include `previewKind: "text"|"image"|"pdf"|"none"` and `downloadable: boolean`.

- [x] **Step 1: Write failing attachment-reader and route tests.**

Use a temporary allowed root and SQLite fixture. Assert:

```js
assert.equal(getAttachmentMeta(db, 42).availability, "preview");
assert.equal(getAttachmentMeta(db, 43).availability, "not_extracted");
assert.throws(() => readAttachment(db, 44, { download: false }), { code: "OUTSIDE_ROOT" });
```

With Fastify `inject()`, assert PDF `/content` returns `application/pdf`, download returns `content-disposition` containing a sanitized filename, and missing extraction returns `409 ATTACHMENT_NOT_EXTRACTED` without an absolute path in JSON.

- [x] **Step 2: Extend failing file-browser tests.**

Change the existing PDF expectation: directory listing must include `ignore.pdf` with `previewKind: "pdf"`; `browse()` still returns metadata rather than decoding PDF into JSON. Add an Office file with `previewKind: "none"` and `downloadable: true`.

- [x] **Step 3: Add a failing MailDetail component test.**

Mock `/api/emails/7` with previewable, downloadable, and not-extracted attachments. Assert that the attachment tab renders “预览”, “下载”, and “请使用 Agent 或 zy-mail extract”, and that no absolute path is rendered.

- [x] **Step 4: Run the focused tests and verify RED.**

Run: `rtk node --test test/webui-attachments.test.js test/webui-files.test.js test/webui-file-routes.test.js && rtk npm run webui:test -- MailDetail.test.tsx`  
Expected: FAIL because attachment routes and binary-aware DTOs are absent.

- [x] **Step 5: Implement the attachment reader and routes.**

Resolve `parsed_path` with `realpathSync`; require containment within `paths.attParsed` or `paths.attachments`. Sniff PNG/JPEG/GIF/WebP/BMP/PDF signatures and recognize safe text extensions. Return Buffers from the service; set headers only in routes. HTML/SVG/Office/ZIP/unknown files never receive inline disposition.

- [x] **Step 6: Remove absolute paths from mail DTOs.**

Replace the direct attachment query mapping in `getEmail()` with public DTOs from `getAttachmentMeta`. Keep `parsed_path` server-side only. Ensure image rewrite receives an internal attachment list before the public DTO conversion.

- [x] **Step 7: Extend file browsing without sending binary data through JSON.**

List every ordinary file inside approved roots. Keep `browse()` content reads for text only. Add `GET /api/files/content?root=&path=&download=0|1` that uses the same containment and preview classification; inline only text/image/PDF and force download for other formats.

- [x] **Step 8: Update MailDetail and FilesPanel.**

Use server-provided URLs. Render images with `<img>`, PDF with sandboxed `<iframe>`, text with `<pre>`, and downloads with ordinary anchors. Use a modal/panel close control; do not fetch remote attachments or add system-open commands.

- [x] **Step 9: Run focused tests, WebUI tests, and build.**

Run: `rtk node --test test/webui-attachments.test.js test/webui-files.test.js test/webui-file-routes.test.js test/webui-email-query.test.js && rtk npm run webui:test && rtk npm run webui:build`  
Expected: all pass and the build contains no TypeScript error.

- [x] **Step 10: Commit Task 3.**

```bash
rtk git add src/webui webui/src test/webui-attachments.test.js test/webui-files.test.js test/webui-file-routes.test.js
rtk git commit -m "feat(webui): add safe attachment reading"
```

---

### Task 4: Render complete chronological mail threads

**Files:**
- Modify: `src/webui/services/email-query.js`
- Modify: `test/webui-email-query.test.js`
- Modify: `webui/src/types.ts`
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/MailDetail.test.tsx`

**Interfaces:**
- `getThread(db, id)` returns `{ thread_id, count, emails }` including the selected email.
- Each thread email includes `direction`, `to_list`, `cc_list`, `text_body`, `attachment_count`, and `action_count` in addition to existing fields.
- MailDetail fetches `/api/emails/:id/thread` only when the thread tab becomes active or `id` changes while that tab is active.

- [x] **Step 1: Expand the failing backend thread test.**

Assert the current and peer IDs are `[7, 8]`, `count === 2`, and each row has direction, body, attachment count, and action count. Add a singleton fixture and assert `count === 1`.

- [x] **Step 2: Add failing thread UI tests.**

Click “会话线程”, assert the component requests `/api/emails/7/thread`, renders both chronological messages, marks the current message, displays “收件/发件”, and expands the current body by default. For a singleton response assert “单封邮件，无其他往来”.

- [x] **Step 3: Run thread tests and verify RED.**

Run: `rtk node --test test/webui-email-query.test.js && rtk npm run webui:test -- MailDetail.test.tsx`  
Expected: FAIL because the existing summary DTO lacks the required fields and the UI does not call the thread endpoint.

- [x] **Step 4: Implement the expanded thread query.**

Use correlated count subqueries for attachments and action items; order by `e.date ASC, e.id ASC`. Parse `to_list`/`cc_list` only in the frontend contact display helper, not in SQL.

- [x] **Step 5: Implement lazy thread loading and collapsible cards.**

Keep `threadData`, `threadLoading`, `threadError`, and `expandedThreadIds` local to MailDetail. Reset them when `id` changes. Do not copy all peer bodies into the initial email detail response.

- [x] **Step 6: Run focused tests and build.**

Run: `rtk node --test test/webui-email-query.test.js test/webui-mail-routes.test.js && rtk npm run webui:test && rtk npm run webui:build`  
Expected: all pass.

- [x] **Step 7: Commit Task 4.**

```bash
rtk git add src/webui/services/email-query.js test/webui-email-query.test.js webui/src/types.ts webui/src/components/MailDetail.tsx webui/src/components/MailDetail.test.tsx
rtk git commit -m "feat(webui): show complete mail threads"
```

---

### Task 5: Add global action items and approved completion flow

**Files:**
- Create: `src/services/action-item-service.js`
- Create: `src/webui/request-security.js`
- Create: `src/webui/routes/action-items.js`
- Create: `test/action-item-service.test.js`
- Create: `test/webui-action-items.test.js`
- Modify: `scripts/pipeline/todo-manager.js`
- Modify: `src/webui/routes/jobs.js`
- Modify: `src/webui/server.js`
- Modify: `src/webui/services/email-query.js`
- Modify: `webui/src/types.ts`
- Create: `webui/src/components/ActionItemsPanel.tsx`
- Create: `webui/src/components/ActionItemsPanel.test.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/Sidebar.tsx`

**Interfaces:**
- Produces `listActionItems(db, filters)` with `status`, `priority`, and source-mail fields.
- Produces `completeActionItem(db, id, { completeLinkedTask })` returning `{ actionItem, feishu, warning }`.
- Produces `requireSameOriginMutation(request, reply)` shared by sync and action-item routes.
- Produces `GET /api/action-items` and `POST /api/action-items/:id/complete`.

- [x] **Step 1: Write failing domain-service tests.**

Assert pending becomes done, done is idempotent without calling `completeLinkedTask` twice, skipped throws `INVALID_TRANSITION`, missing throws `NOT_FOUND`, unlinked returns `feishu: "not_linked"`, linked success returns `"completed"`, and linked failure keeps local status done while returning `"failed"` plus a warning.

- [x] **Step 2: Write failing API security and filtering tests.**

Assert default GET returns only pending, `status=all&priority=high` filters correctly, absolute/internal fields are absent, POST without `X-ZYMail-UI` returns 403, cross-site Origin returns 403, skipped completion returns 409, and linked failure returns 200 with a warning.

- [x] **Step 3: Write failing ActionItemsPanel tests.**

Assert pending/high items sort first, filters change the GET URL, source-mail click calls `onSelectMailById`, completion opens confirmation, linked confirmation mentions Feishu, successful completion refreshes the list, and warning text is visible on Feishu failure.

- [x] **Step 4: Run all Task 5 tests and verify RED.**

Run: `rtk node --test test/action-item-service.test.js test/webui-action-items.test.js && rtk npm run webui:test -- ActionItemsPanel.test.tsx`  
Expected: FAIL because services, routes, and components are absent.

- [x] **Step 5: Implement the shared same-origin guard.**

Move the existing header/Origin/Fetch-Metadata logic from `jobs.js` into `request-security.js`. Return the existing `{ code: "FORBIDDEN", message }` response and keep the current jobs tests green.

- [x] **Step 6: Implement action-item list and completion services.**

Sort with `CASE priority WHEN 'high' THEN 0 ELSE 1 END`, then missing deadlines last, deadline ascending, created time descending. In `completeActionItem`, validate and update SQLite in a transaction; call the injected external completion only after commit. Never implement skip/edit/reopen.

- [x] **Step 7: Refactor CLI todo completion to the shared service.**

Keep current CLI output and exit behavior. Inject the existing lark-cli completion function as `completeLinkedTask`; print a warning if it fails, matching the service result instead of duplicating SQL.

- [x] **Step 8: Implement routes and React panel.**

Register routes in the server. Add a Sidebar “行动项” view and render `ActionItemsPanel` in App. Reuse ConfirmModal; only render the complete button for pending items. After completion, refresh action items and currently selected email detail.

- [x] **Step 9: Run focused and regression tests.**

Run: `rtk node --test test/action-item-service.test.js test/webui-action-items.test.js test/webui-jobs.test.js && rtk npm run webui:test && rtk npm test && rtk npm run webui:build`  
Expected: all pass and the existing `zy-mail todo done` contract remains intact.

- [x] **Step 10: Commit Task 5.**

```bash
rtk git add src/services/action-item-service.js src/webui/request-security.js src/webui/routes/action-items.js src/webui/routes/jobs.js src/webui/server.js src/webui/services/email-query.js scripts/pipeline/todo-manager.js webui/src test/action-item-service.test.js test/webui-action-items.test.js
rtk git commit -m "feat(webui): complete mail action items"
```

---

### Task 6: Persist sync status and refresh only at terminal completion

**Files:**
- Modify: `src/db/index.js`
- Modify: `src/webui/routes/jobs.js`
- Modify: `test/webui-jobs.test.js`
- Modify: `webui/src/types.ts`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/JobModal.tsx`
- Modify: `webui/src/App.test.tsx`

**Interfaces:**
- Adds `webui_jobs(id, type, status, started_at, finished_at, exit_code, log, error)`.
- `createJobManager({ db, spawnProcess, now })` persists state, retains the most recent 50 jobs, caps logs at 64 KiB, and marks inherited `running` rows `interrupted` at initialization.
- `GET /api/jobs` returns `{ current, history }`; POST returns `{ job }` with stable numeric ID.
- App polls every two seconds while its launched job remains running and refreshes mail/dashboard once on terminal status.

- [x] **Step 1: Add failing schema and job-manager tests.**

Assert `initSchema()` creates `webui_jobs`; seed a running row then create a manager and assert it becomes interrupted. Start a fake process and assert running/succeeded/failed state is persisted. Emit more than 64 KiB and assert stored log length is at most 65,536. Insert 55 terminal jobs and assert only 50 remain after pruning.

- [x] **Step 2: Add failing App polling tests.**

Use fake timers. Start sync, return a running job, then return succeeded on the next `/api/jobs` poll. Assert no dashboard/mail refresh happens before terminal state and exactly one refresh happens after success. Assert duplicate sync buttons are disabled while running.

- [x] **Step 3: Run focused tests and verify RED.**

Run: `rtk node --test test/webui-jobs.test.js test/db.test.js && rtk npm run webui:test -- App.test.tsx`  
Expected: FAIL because state is in-memory and App uses a fixed three-second refresh.

- [x] **Step 4: Add the idempotent database schema.**

Create `webui_jobs` with a status CHECK for `running|succeeded|failed|interrupted`, indexes for status and start time, and no migration that deletes existing mail `runs` data.

- [x] **Step 5: Persist job transitions and bounded logs.**

Insert before spawn, append stdout/stderr to the stored tail, update the same row on error/close, and expose the current running row plus recent history. If spawn fails, ensure the row becomes failed. Prune oldest terminal rows after completion.

- [x] **Step 6: Replace fixed refresh with terminal polling.**

Remove `setTimeout(refreshDashboardAndMails, 3000)`. Store the launched job ID in App; poll `/api/jobs` at two seconds until matching terminal status. Refresh dashboard, list, and selected detail once, then clear the active job. JobModal consumes the same response and displays interrupted distinctly.

- [x] **Step 7: Run focused, full, and build verification.**

Run: `rtk node --test test/webui-jobs.test.js test/db.test.js && rtk npm run webui:test && rtk npm test && rtk npm run webui:build`  
Expected: all pass.

- [x] **Step 8: Commit Task 6.**

```bash
rtk git add src/db/index.js src/webui/routes/jobs.js test/webui-jobs.test.js webui/src/types.ts webui/src/App.tsx webui/src/components/JobModal.tsx webui/src/App.test.tsx
rtk git commit -m "feat(webui): persist sync task status"
```

---

### Task 7: Update documentation and run the complete acceptance suite

**Files:**
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/plans/2026-08-09-webui-read-workspace-completion.md` only to check completed boxes and record exact evidence; do not rewrite requirements.

**Interfaces:**
- Documents WebUI as read-first with three explicit write actions: fetch, fetch-sent, and action-item completion.
- Documents preview/download formats, unextracted attachment behavior, complete threads, action-item transition limits, external-image blocking, and persisted sync results.

- [x] **Step 1: Update user-facing documentation in Simplified Chinese.**

In the WebUI sections, state exactly:

- 图片、PDF、Markdown、文本、JSON 和日志可预览。
- Office、ZIP、HTML、SVG 和未知文件只下载，不在页面执行。
- 尚未提取的附件需要通过 Agent 或 `zy-mail extract` 获取。
- 行动项只能从 pending 完成，不能在 WebUI 新建、编辑、跳过或重开。
- 同步收件会标记服务器邮件已读；邮件和统计只在同步终态后刷新。
- 外部邮件图片默认阻止自动加载。

Add an `Unreleased` CHANGELOG entry in the established user-facing Chinese style; do not alter historical version entries or bump package version.

- [x] **Step 2: Run static scope checks.**

Run:

```bash
rtk rg -n "dangerouslySetInnerHTML|shell:\s*true|listen\(.*0\.0\.0\.0" src/webui webui/src
rtk rg -n "playwright" src/
rtk rg -n "parsed_path" webui/src src/webui/routes src/webui/services/email-query.js
```

Expected: no unsafe WebUI execution/listening hits; Playwright only appears in the project-approved browser-authentication files; `parsed_path` does not appear in public DTO construction or frontend code.

- [x] **Step 3: Run the full automated acceptance suite.**

Run:

```bash
rtk npm test
rtk npm run webui:test
rtk npm run webui:build
rtk git diff --check
```

Expected: zero failed tests, successful Vite build, and no whitespace errors.

- [x] **Step 4: Verify read-only local data quality without changing the live database.**

Open `paths.db` with `new DatabaseSync(paths.db, { readOnly: true })` and report only aggregate counts: emails with `has_attachment=1` but no attachment rows, attachment rows missing `remote_id`, multi-message threads, and pending actions. Do not claim historical missing metadata is repaired unless a separate authorized backfill was run.

- [x] **Step 5: Review final diff scope.**

Run: `rtk git status --short && rtk git diff 2bd38b3...HEAD --stat && rtk git log --oneline 2bd38b3..HEAD`  
Expected: only the approved design, plan, implementation, tests, and user-facing docs appear; no generated `webui/dist`, live data, config, session, or unrelated files are tracked.

- [x] **Step 6: Commit Task 7.**

```bash
rtk git add docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md CHANGELOG.md docs/plans/2026-08-09-webui-read-workspace-completion.md
rtk git commit -m "docs(webui): document completed read workspace"
```

## Completion evidence (2026-08-09)

| Task | Commit | RED evidence | GREEN evidence |
| --- | --- | --- | --- |
| 1 | `4d3852d` | `rtk node --test test/attachment-store.test.js` failed with `ERR_MODULE_NOT_FOUND` before the service existed. | Targeted attachment/API tests passed (42/42); full Node suite at that checkpoint passed (173/173). |
| 2 | `1188ebc` | Proxy security cases failed for the missing validator/non-image response; sanitizer external-image case failed before the block was added. | Proxy tests 7/7, sanitizer tests 3/3; WebUI suite at that checkpoint passed (7 tests). |
| 3 | `bbee60e` | Attachment reader/route tests failed before routes existed; MailDetail test first hit the test-environment `localStorage` gap, then failed on missing preview/download/not-extracted UI after stubbing it. | Focused Node tests 15/15, WebUI suite at that checkpoint passed (8 tests), full Node suite 179/179, Vite build succeeded. |
| 4 | `494604a` | Thread backend fields and lazy/singleton UI assertions failed before implementation. | Backend thread tests 7/7, WebUI suite at that checkpoint passed (10 tests), Vite build succeeded. |
| 5 | `0ca1c51` | Service import/route/component tests failed before action-item completion existed. | Focused action/job tests 7/7, WebUI suite at that checkpoint passed (11 tests), full Node suite 186/186, Vite build succeeded. |
| 6 | `631d1c6` | Focused schema/job tests failed with missing `webui_jobs`; old-parent App test in a temporary worktree failed the terminal-refresh assertion (received one dashboard request, expected two). | Focused Node/db 28/28, App tests 3/3, full Node suite 187/187, WebUI suite 12/12, Vite build succeeded. |
| 7 | docs commit below | Documentation/static/live checks were run after the implementation commits. | `rtk npm test` 187/187; `rtk npm run webui:test` 5 files/12 tests; `rtk npm run webui:build` succeeded; `rtk git diff --check` clean. |

The live-data check used a read-only SQLite connection and observed 104 emails flagged with attachments but without rows, 611 attachment rows without `remote_id`, 96 multi-message threads (218 messages), and 40 pending actions. These are observations only; no live repair or backfill was run.

## Final Worker Report

The implementer must return:

1. Task-by-task commit hashes and RED/GREEN commands.
2. Exact final test/build totals and exit status.
3. Aggregate live-data observations, clearly labeled as read-only and not repaired.
4. Remaining risks or unimplemented acceptance items.
5. Confirmation that no push, PR, merge, release, or live data mutation occurred.
