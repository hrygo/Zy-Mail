# WebUI Thread Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make thread-grouped browsing the default WebUI mail experience while preserving accurate server-side pagination, the existing per-mail view, and the read-first safety boundary.

**Architecture:** Add a dedicated read-only `/api/threads` aggregate over the existing SQLite mail data and extend the complete-thread DTO with summary metadata. On the frontend, keep mail and thread results as separate types, share one mailbox control shell, and split thread list, timeline, and detail responsibilities into focused React components coordinated by `App`.

**Tech Stack:** Node.js `>=22.13`, ESM, built-in `node:sqlite`, Fastify 5, React 19, TypeScript 7, Vite 8, Vitest 4, Node test runner.

## Global Constraints

- Treat non-empty `emails.thread_id` as the only authoritative thread relationship; an email without it is a singleton and must never be grouped by subject in the WebUI.
- Default the browser to `thread` mode, preserve an explicit `mail` mode, and store only `thread|mail` under `localStorage.zymail_list_mode`.
- Keep inbox and sent navigation separate; membership is direction-specific, while each opened thread includes both inbound and outbound messages.
- Compute priority as `P0 > P1 > P2 > unclassified`, and filter a thread by its highest priority.
- Keep the WebUI read-first: do not add send, reply, forward, recall, mark-read, remote extraction, thread repair, or arbitrary CLI execution.
- Thread endpoints may return plain-text bodies and metadata only; rich HTML, attachment content, and action details remain lazy per-mail reads.
- Add no runtime or development dependency and no frontend state, routing, or UI framework.
- Preserve existing HTML sanitization, image proxy, attachment, action-item, Agent-prompt, and sync behavior.
- Do not manually edit `docs/product_guide.html`; no reproducible Markdown-to-HTML generator is registered in this repository.
- Do not bump the package version, release, push, merge, or publish as part of this implementation.
- Follow TDD for every behavior change and commit each task separately with the exact scoped file list.
- Before Task 3 writes UI code, invoke the `frontend-design` skill and implement the already-approved correspondence-ledger direction; do not reopen confirmed product decisions or introduce a second visual concept.

---

## Planned File Structure

### Backend and shared logic

- Modify `src/constants.js`: add a case-preserving deterministic display-subject helper and keep `normalizeSubject()` behavior compatible.
- Modify `src/webui/services/email-query.js`: add `listThreads()`, thread aggregation helpers, participant parsing, and `getThread()` summary metadata.
- Modify `src/webui/routes/mail.js`: validate and expose `GET /api/threads`.
- Modify `test/constants.test.js`: protect subject-prefix behavior.
- Modify `test/webui-email-query.test.js`: verify complete-dataset aggregation and thread summary semantics.
- Modify `test/webui-mail-routes.test.js`: verify the HTTP contract and invalid query rejection.

### Frontend model and list

- Modify `webui/src/types.ts`: add thread summary/page/selection/detail-tab types.
- Create `webui/src/thread-view.ts`: deterministic date, participant, and snippet presentation helpers.
- Create `webui/src/thread-view.test.ts`: pure formatting tests.
- Create `webui/src/components/MailboxListPanel.tsx`: shared mailbox header, mode switch, filters, loading/error/empty states, and pagination.
- Create `webui/src/components/MailboxListPanel.test.tsx`: common control behavior.
- Modify `webui/src/components/MailList.tsx`: during App integration, retain only per-mail row rendering inside the shared panel.
- Create `webui/src/components/ThreadList.tsx`: accessible thread summary rows.
- Create `webui/src/components/ThreadList.test.tsx`: summary, zero-state, selection, and activation tests.

### Frontend thread detail and integration

- Create `webui/src/components/ThreadTimeline.tsx`: date-grouped correspondence rail, expand/collapse, focus, and per-mail actions.
- Create `webui/src/components/ThreadTimeline.test.tsx`: chronological, expansion, focus, and accessibility tests.
- Create `webui/src/components/ThreadDetail.tsx`: thread loading, retry, summary header, Agent handoff, and drill-in/back state.
- Create `webui/src/components/ThreadDetail.test.tsx`: request lifecycle, singleton, retry, and nested-mail tests.
- Modify `webui/src/agent-prompts.ts` and `webui/src/agent-prompts.test.ts`: add a thread-only, locator-only Agent prompt.
- Modify `webui/src/components/MailDetail.tsx` and `webui/src/components/MailDetail.test.tsx`: reuse the timeline, fix the complete count, accept an initial tab, and expose back navigation.
- Modify `webui/src/App.tsx` and `webui/src/App.test.tsx`: coordinate list mode, typed selection, requests, refresh, retry, and page correction.

### Responsive styling and documentation

- Create `webui/src/use-media-query.ts` and `webui/src/use-media-query.test.tsx`: safe viewport matching for automatic compact sidebar behavior.
- Modify `webui/src/index.css`: correspondence-rail styling, visible focus, reduced motion, and three responsive workspace widths.
- Modify `webui/src/App.tsx`, `webui/src/components/Sidebar.tsx`, and `webui/src/components/ThreadDetail.tsx`: apply workspace classes, compact navigation, and narrow-layout return state.
- Modify `docs/USER_GUIDE.md` and `docs/PRODUCT_GUIDE.md`: document the verified user experience.

---

### Task 1: Build authoritative thread aggregation and summary data

**Files:**
- Modify: `src/constants.js`
- Modify: `src/webui/services/email-query.js`
- Modify: `test/constants.test.js`
- Modify: `test/webui-email-query.test.js`

**Interfaces:**
- Produces `displayThreadSubject(subject: unknown): string`, which strips repeated reply/forward prefixes, preserves casing, collapses whitespace, and returns an empty string for empty input.
- Keeps `normalizeSubject(subject)` output unchanged except that it delegates prefix removal to `displayThreadSubject()` before lowercasing.
- Produces `listThreads(db, filters)` returning `{ count, total, page, pageCount, limit, results }`.
- Extends `getThread(db, id)` to return `{ thread_id, count, summary, emails }` while preserving every existing email field.
- `results[].anchor_email_id` is the latest message by `date DESC, id DESC`; `results[].highest_level` is nullable.

- [ ] **Step 1: Add failing subject-display tests.**

Append cases to `test/constants.test.js` that protect both display casing and legacy normalized output:

```js
assert.equal(displayThreadSubject(" Re: 回复：  Project   Update "), "Project Update");
assert.equal(displayThreadSubject(""), "");
assert.equal(normalizeSubject(" Re: 回复：  Project   Update "), "project update");
```

Import `displayThreadSubject` beside `normalizeSubject`.

- [ ] **Step 2: Expand the mail-query fixture with a bidirectional thread and true singletons.**

In `test/webui-email-query.test.js`, insert:

```js
insertEmail([10, "<reply-1>", "Re: Project update", "me@example.com", "Me", "alice@example.com", "2026-08-07T12:00:00+08:00", "Latest outbound answer", "thread-project", "sent", "<p>Latest outbound answer</p>", '["Alice <alice@example.com>"]', 1, "outbound"]);
insertEmail([11, "<single-1>", "Repeated subject", "carol@example.com", "Carol", "me@example.com", "2026-08-07T08:00:00+08:00", "Standalone one", null, "fetch", null, '["me@example.com"]', 0, "inbound"]);
insertEmail([12, "<single-2>", "Repeated subject", "dave@example.com", "Dave", "me@example.com", "2026-08-07T08:30:00+08:00", "Standalone two", null, "fetch", null, '["me@example.com"]', 0, "inbound"]);
db.prepare("UPDATE emails SET cc_list=?, is_read=? WHERE id=?").run('["Reviewer <reviewer@example.com>"]', 0, 7);
db.prepare("UPDATE emails SET is_read=? WHERE id=?").run(1, 8);
db.prepare("UPDATE action_items SET status='done' WHERE email_id=7").run();
db.prepare("INSERT INTO action_items (email_id, description, status, priority) VALUES (8, 'Pending review', 'pending', 'normal')").run();
```

Keep IDs deterministic so pagination and tie-break assertions are readable.

- [ ] **Step 3: Add failing aggregation tests.**

Import `listThreads` and add tests with these exact assertions:

```js
const inbound = listThreads(db, { direction: "inbound", limit: 20 });
const project = inbound.results.find((item) => item.thread_id === "thread-project");

assert.equal(project.anchor_email_id, 10);
assert.equal(project.subject, "Project update");
assert.equal(project.latest_direction, "outbound");
assert.equal(project.latest_snippet, "Latest outbound answer");
assert.equal(project.highest_level, "P0");
assert.equal(project.message_count, 3);
assert.equal(project.inbound_count, 2);
assert.equal(project.outbound_count, 1);
assert.equal(project.unread_count, 2);
assert.equal(project.attachment_count, 1);
assert.equal(project.pending_action_count, 1);
assert.equal(inbound.results.filter((item) => item.subject === "Repeated subject").length, 2);
assert.equal(project.participants.some((item) => item.email === "reviewer@example.com"), true);
```

Also assert:

```js
assert.deepEqual(listThreads(db, { direction: "outbound" }).results.map((item) => item.thread_id), ["thread-project", "thread-proposal"]);
assert.deepEqual(listThreads(db, { direction: "inbound", level: "P0" }).results.map((item) => item.thread_id), ["thread-project"]);
assert.equal(listThreads(db, { direction: "inbound", keyword: "Latest outbound answer" }).total, 1);
assert.equal(listThreads(db, { direction: "inbound", limit: 1, page: 1 }).results.length, 1);
assert.notEqual(listThreads(db, { direction: "inbound", limit: 1, page: 1 }).results[0].anchor_email_id, listThreads(db, { direction: "inbound", limit: 1, page: 2 }).results[0].anchor_email_id);
```

Extend the existing `getThread(db, 7)` test:

```js
assert.deepEqual(result.emails.map((item) => item.id), [7, 8, 10]);
assert.equal(result.summary.subject, "Project update");
assert.equal(result.summary.highest_level, "P0");
assert.equal(result.summary.first_date, "2026-08-07T09:00:00+08:00");
assert.equal(result.summary.latest_date, "2026-08-07T12:00:00+08:00");
assert.equal(result.summary.attachment_count, 1);
assert.equal(result.summary.pending_action_count, 1);
```

Update the existing `getEmail(db, 7)` expectation to `threadMails.map(id) === [8, 10]`; the new outbound fixture is intentionally part of that thread.

- [ ] **Step 4: Run focused backend tests and verify RED.**

Run: `rtk node --test test/constants.test.js test/webui-email-query.test.js`

Expected: FAIL because `displayThreadSubject` and `listThreads` do not exist and `getThread()` has no `summary`.

- [ ] **Step 5: Add the case-preserving subject helper.**

Implement in `src/constants.js`:

```js
export function displayThreadSubject(subject) {
  let value = String(subject || "");
  let previous;
  do {
    previous = value;
    value = value.replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, "");
  } while (value !== previous);
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeSubject(subject) {
  return displayThreadSubject(subject).toLowerCase();
}
```

Do not change the recognized prefix list.

- [ ] **Step 6: Implement complete-dataset thread qualification and paging.**

In `src/webui/services/email-query.js`, import `displayThreadSubject` and define one canonical expression:

```js
const THREAD_KEY_SQL = "CASE WHEN e.thread_id IS NULL OR TRIM(e.thread_id)='' THEN 'email:' || e.id ELSE e.thread_id END";
const LEVEL_RANK_SQL = "CASE c.level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END";
```

Build the `HAVING` clauses and bound values explicitly. The qualified set applies direction to membership, but keyword and maximum priority to the complete thread:

```js
const havingClauses = ["SUM(CASE WHEN direction=? THEN 1 ELSE 0 END) > 0"];
const qualificationParams = [filters.direction || "inbound"];
if (filters.level) {
  havingClauses.push("MAX(level_rank) = ?");
  qualificationParams.push({ P0: 3, P1: 2, P2: 1 }[filters.level]);
}
if (filters.keyword) {
  const searchable = ["subject", "text_body", "from_name", "from_addr", "to_addr", "to_list", "cc_addr", "cc_list"];
  havingClauses.push(`MAX(CASE WHEN (${searchable.map((column) => `${column} LIKE ?`).join(" OR ")}) THEN 1 ELSE 0 END) = 1`);
  qualificationParams.push(...searchable.map(() => `%${filters.keyword}%`));
}
const havingSql = havingClauses.join(" AND ");
```

Reuse the resulting `havingSql` and `qualificationParams` in both the total-count and page CTEs:

```sql
WITH base AS (
  SELECT e.id, e.thread_id, e.subject, e.from_addr, e.from_name,
         e.to_addr, e.cc_addr, e.to_list, e.cc_list, e.date, e.text_body,
         e.direction, e.is_read, c.level,
         CASE WHEN e.thread_id IS NULL OR TRIM(e.thread_id)=''
              THEN 'email:' || e.id ELSE e.thread_id END AS thread_key,
         CASE c.level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END AS level_rank,
         (SELECT COUNT(*) FROM attachments a WHERE a.email_id=e.id) AS attachment_count,
         (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id=e.id AND ai.status='pending') AS pending_action_count
  FROM emails e
  LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id=e.id
), qualified AS (
  SELECT thread_key
  FROM base
  GROUP BY thread_key
  HAVING ${havingSql}
), ranked AS (
  SELECT base.*,
         ROW_NUMBER() OVER (PARTITION BY base.thread_key ORDER BY base.date DESC, base.id DESC) AS recency
  FROM base JOIN qualified USING(thread_key)
), summaries AS (
  SELECT thread_key,
         MAX(CASE WHEN recency=1 THEN id END) AS anchor_email_id,
         MAX(CASE WHEN recency=1 THEN thread_id END) AS thread_id,
         MAX(CASE WHEN recency=1 THEN subject END) AS latest_subject,
         MAX(CASE WHEN recency=1 THEN date END) AS latest_date,
         MAX(CASE WHEN recency=1 THEN direction END) AS latest_direction,
         MAX(CASE WHEN recency=1 THEN from_name END) AS latest_from_name,
         MAX(CASE WHEN recency=1 THEN from_addr END) AS latest_from_addr,
         MAX(CASE WHEN recency=1 THEN text_body END) AS latest_text,
         CASE MAX(level_rank) WHEN 3 THEN 'P0' WHEN 2 THEN 'P1' WHEN 1 THEN 'P2' ELSE NULL END AS highest_level,
         COUNT(*) AS message_count,
         SUM(direction='inbound') AS inbound_count,
         SUM(direction='outbound') AS outbound_count,
         SUM(CASE WHEN COALESCE(is_read, 0)=0 THEN 1 ELSE 0 END) AS unread_count,
         SUM(attachment_count) AS attachment_count,
         SUM(pending_action_count) AS pending_action_count
  FROM ranked GROUP BY thread_key
)
```

Use `ORDER BY latest_date DESC, anchor_email_id DESC LIMIT ? OFFSET ?`. Clamp `limit` to `1..500` and `page` to at least 1, matching `listEmails()`.

- [ ] **Step 7: Hydrate participants for only the paged thread keys.**

Query `from_name`, `from_addr`, `to_addr`, `cc_addr`, `to_list`, and `cc_list` for the current result keys. Parse JSON arrays, JSON strings, and comma/semicolon strings without throwing. Normalize addresses to lowercase for deduplication and preserve the first non-empty display name:

```js
function participantKey(contact) {
  return contact.email ? `email:${contact.email.toLowerCase()}` : `name:${contact.name.toLowerCase()}`;
}

function parseAddressValue(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    if (typeof parsed === "string") return [parsed];
  } catch {}
  return String(value).split(/[,;]/).map((item) => item.trim()).filter(Boolean);
}

function parseContactText(value) {
  const text = String(value || "").trim();
  const match = text.match(/^\s*(?:"?([^"<]+?)"?\s*)?<([^>]+)>\s*$/);
  const email = (match?.[2] || (text.includes("@") ? text : "")).trim().toLowerCase();
  const name = (match?.[1] || (email ? email.split("@")[0] : text)).trim();
  return name || email ? { name, email } : null;
}
```

For the paged keys, run `SELECT ... FROM emails e WHERE ${THREAD_KEY_SQL} IN (${keys.map(() => "?").join(",")})`, parse every sender/to/cc value through `parseContactText`, then group by the derived `thread_key` before deduplication.

Return the complete deduplicated `participants` array and `participant_count`; do not return the internal `thread_key`.

- [ ] **Step 8: Map deterministic subjects/snippets and add `getThread()` summary.**

Map the latest row as follows:

```js
subject: displayThreadSubject(row.latest_subject) || "无主题会话",
latest_snippet: String(row.latest_text || "").replace(/\s+/g, " ").trim().slice(0, 160),
```

For `getThread()`, include `e.to_addr` and `e.cc_addr` beside the existing `to_list` and `cc_list`, then reuse one `summarizeThreadEmails(db, emails)` helper so list and detail use the same priority, participant, attachment, and pending-action semantics. Keep the existing `action_count` per message unchanged because it represents all action-item records on that mail.

- [ ] **Step 9: Run backend tests and verify GREEN.**

Run: `rtk node --test test/constants.test.js test/webui-email-query.test.js`

Expected: PASS with the new aggregation, singleton, filtering, pagination, and summary assertions.

- [ ] **Step 10: Commit Task 1.**

```bash
rtk git add src/constants.js src/webui/services/email-query.js test/constants.test.js test/webui-email-query.test.js
rtk git commit -m "feat(webui): aggregate mailbox threads"
```

---

### Task 2: Expose and validate the thread-list HTTP API

**Files:**
- Modify: `src/webui/routes/mail.js`
- Modify: `test/webui-mail-routes.test.js`

**Interfaces:**
- Consumes `listThreads(db, filters)` from Task 1.
- Produces `GET /api/threads` with optional `direction`, `level`, `keyword`, `page`, and `limit` query parameters.
- Invalid enum or numeric values return `{ code: "INVALID_QUERY", message: "Invalid thread query" }` with HTTP 400.

- [ ] **Step 1: Replace the route test's live database dependency with an in-memory fixture.**

Use the pattern already established by `test/webui-action-items.test.js`:

```js
beforeEach(async () => {
  db = createDatabase(":memory:");
  initSchema(db);
  db.prepare(`INSERT INTO emails
    (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction)
    VALUES (7, '<route-7>', 'Route thread', 'alice@example.com', 'Alice', 'me@example.com',
            '2026-08-10T09:00:00+08:00', 'route body', 'route-thread', 'inbound')`).run();
  app = await buildWebuiServer({ db });
});
```

Close both app and database in `afterEach`.

- [ ] **Step 2: Add failing success and validation route tests.**

```js
const ok = await app.inject({ method: "GET", url: "/api/threads?direction=inbound&page=1&limit=30" });
assert.equal(ok.statusCode, 200);
assert.equal(ok.json().results[0].anchor_email_id, 7);
assert.equal(ok.json().results[0].message_count, 1);

for (const url of [
  "/api/threads?direction=sideways",
  "/api/threads?level=P9",
  "/api/threads?page=0",
  "/api/threads?limit=abc",
]) {
  const response = await app.inject({ method: "GET", url });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "INVALID_QUERY");
}
```

- [ ] **Step 3: Run the route test and verify RED.**

Run: `rtk node --test test/webui-mail-routes.test.js`

Expected: FAIL because `/api/threads` is not registered.

- [ ] **Step 4: Implement strict query parsing and register the route.**

Add to `src/webui/routes/mail.js`:

```js
function parseThreadQuery(query) {
  const direction = query.direction || "inbound";
  const level = query.level || null;
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? 30 : Number(query.limit);
  if (!["inbound", "outbound"].includes(direction)) return null;
  if (level !== null && !["P0", "P1", "P2"].includes(level)) return null;
  if (!Number.isSafeInteger(page) || page < 1) return null;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) return null;
  return { direction, level, keyword: String(query.keyword || "").trim(), page, limit };
}
```

Register before `/:id` routes:

```js
app.get("/api/threads", (request, reply) => {
  const filters = parseThreadQuery(request.query);
  if (!filters) return reply.code(400).send({ code: "INVALID_QUERY", message: "Invalid thread query" });
  return listThreads(db, filters);
});
```

- [ ] **Step 5: Run service and route tests.**

Run: `rtk node --test test/webui-email-query.test.js test/webui-mail-routes.test.js`

Expected: PASS.

- [ ] **Step 6: Commit Task 2.**

```bash
rtk git add src/webui/routes/mail.js test/webui-mail-routes.test.js
rtk git commit -m "feat(webui): expose thread list API"
```

---

### Task 3: Build the typed mailbox list shell and thread rows

**Files:**
- Modify: `webui/src/types.ts`
- Create: `webui/src/thread-view.ts`
- Create: `webui/src/thread-view.test.ts`
- Create: `webui/src/components/MailboxListPanel.tsx`
- Create: `webui/src/components/MailboxListPanel.test.tsx`
- Create: `webui/src/components/ThreadList.tsx`
- Create: `webui/src/components/ThreadList.test.tsx`
- Modify: `webui/src/index.css`

**Interfaces:**
- Produces `ListMode = "thread" | "mail"`.
- Produces `ThreadSummary`, `ThreadPage`, `ThreadSummaryData`, and `MailDetailTab = "body" | "actions" | "attachments" | "thread"`.
- `MailboxListPanel` owns common controls/states and renders passed rows as children.
- `ThreadList` consumes `threads: ThreadSummary[]`, `selectedAnchorId?: number`, and `onSelect(thread)`.

- [ ] **Step 1: Add the thread TypeScript contracts.**

Append to `webui/src/types.ts`:

```ts
export type ListMode = "thread" | "mail";
export type MailDetailTab = "body" | "actions" | "attachments" | "thread";

export type ThreadParticipant = { name: string; email: string };

export type ThreadSummary = {
  thread_id: string | null;
  anchor_email_id: number;
  subject: string;
  latest_date: string;
  latest_direction: "inbound" | "outbound";
  latest_from_name?: string;
  latest_from_addr?: string;
  latest_snippet: string;
  highest_level?: "P0" | "P1" | "P2" | null;
  participants: ThreadParticipant[];
  participant_count: number;
  message_count: number;
  inbound_count: number;
  outbound_count: number;
  unread_count: number;
  attachment_count: number;
  pending_action_count: number;
};

export type ThreadPage = {
  count: number;
  total: number;
  page: number;
  pageCount: number;
  limit: number;
  results: ThreadSummary[];
};

export type ThreadSummaryData = {
  thread_id: string | null;
  subject: string;
  highest_level?: "P0" | "P1" | "P2" | null;
  participants: ThreadParticipant[];
  participant_count: number;
  first_date: string;
  latest_date: string;
  attachment_count: number;
  pending_action_count: number;
};
```

Extend `ThreadData` with `summary: ThreadSummaryData` and keep `summary?` temporarily optional only while existing tests are migrated in this task.

- [ ] **Step 2: Write failing pure presentation-helper tests.**

Create `webui/src/thread-view.test.ts`:

```ts
import { expect, test } from "vitest";
import { formatThreadDate, formatThreadTimestamp, participantSummary } from "./thread-view";

test("formats stored mail dates without shifting their declared calendar day", () => {
  expect(formatThreadDate("2026-08-10T23:30:00+08:00")).toBe("8月10日");
  expect(formatThreadTimestamp("2026-08-10T23:30:00+08:00")).toBe("8月10日 23:30");
  expect(formatThreadTimestamp("not-a-date")).toBe("not-a-date");
});

test("summarizes participants and preserves the full count", () => {
  expect(participantSummary([{ name: "张三", email: "a@example.com" }, { name: "李四", email: "b@example.com" }], 5)).toBe("张三、李四等 5 人");
  expect(participantSummary([], 0)).toBe("暂无参与人");
});
```

- [ ] **Step 3: Implement deterministic thread presentation helpers.**

Create `webui/src/thread-view.ts` using a stored-string parser instead of `new Date()` for display:

```ts
const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/;

export function formatThreadDate(value?: string): string {
  const match = String(value || "").match(DATE_PARTS);
  return match ? `${Number(match[2])}月${Number(match[3])}日` : String(value || "日期未知");
}

export function formatThreadTimestamp(value?: string): string {
  const match = String(value || "").match(DATE_PARTS);
  if (!match) return String(value || "时间未知");
  return `${Number(match[2])}月${Number(match[3])}日${match[4] ? ` ${match[4]}:${match[5]}` : ""}`;
}

export function participantSummary(participants: Array<{ name?: string; email?: string }>, count: number): string {
  const names = participants.slice(0, 2).map((item) => item.name || item.email).filter(Boolean);
  if (!names.length) return "暂无参与人";
  return count > names.length ? `${names.join("、")}等 ${count} 人` : names.join("、");
}
```

- [ ] **Step 4: Write failing shared-panel tests.**

Create `MailboxListPanel.test.tsx` with the repository's `createRoot`/`act` pattern. Render the panel with `mode="thread"`, `error="无法加载会话"`, non-empty search, and callbacks. Assert:

```ts
expect(container.textContent).toContain("会话");
expect(container.textContent).toContain("逐封");
expect(container.textContent).toContain("共 3 个会话");
expect(container.textContent).toContain("重新加载");
expect(container.textContent).toContain("清除搜索和筛选");
```

Click the “逐封” label, “重新加载”, and “清除搜索和筛选”; assert the respective spies receive `"mail"` or are called once. Assert the mode controls are native `input[type="radio"]`, share one name, and the active option is checked.

- [ ] **Step 5: Implement `MailboxListPanel`.**

Use this prop boundary:

```ts
type MailboxListPanelProps = {
  folder: "inbound" | "outbound";
  mode: ListMode;
  onModeChange: (mode: ListMode) => void;
  levelFilter: string;
  onLevelChange: (level: string) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  page: number;
  pageCount: number;
  total: number;
  limit: number;
  onPageChange: (page: number) => void;
  onLimitChange: (limit: number) => void;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onClearFilters: () => void;
  hasRows: boolean;
  children: React.ReactNode;
};
```

Use `<fieldset className="mailbox-mode-switch"><legend className="sr-only">邮件列表模式</legend>…</fieldset>` with two native radio inputs and clickable labels, and unit copy `个会话` for thread mode / `封邮件` for mail mode. Native radios provide Tab and arrow-key behavior without custom key handling. Loading with existing rows shows a compact `role="status"`; first load shows three fixed-height skeleton rows. Error and true empty state must be separate branches.

- [ ] **Step 6: Write failing thread-row tests.**

Create `ThreadList.test.tsx` with a two-row fixture. Assert the first row contains:

```text
预算评审与调整方案
6 封
4 收 · 2 发
张三、李四等 5 人
最新收到
2 未读
3 附件
1 待办
```

Assert a zero-count row omits unread/attachment/action badges. Click the first row and assert `onSelect` receives its exact `ThreadSummary`. Assert the selected row has `aria-current="true"` and every row is a native button.

- [ ] **Step 7: Implement `ThreadList`.**

Use:

```ts
interface ThreadListProps {
  threads: ThreadSummary[];
  selectedAnchorId?: number;
  onSelect: (thread: ThreadSummary) => void;
}
```

Render the four information layers from the approved spec as a `<ul role="list">`, with one `<li>` containing a native button per thread. Use `participantSummary()` and `formatThreadTimestamp()`. Display `${inbound_count} 收 · ${outbound_count} 发`, `最新收到` for inbound, and `最新发出` for outbound. Use `PriorityBadge`, but do not render a placeholder badge for an unclassified thread.

- [ ] **Step 8: Add focused baseline styles.**

Add class rules to `index.css` for `.sr-only`, `.mailbox-panel`, `.mailbox-mode-switch`, `.mailbox-list-scroll`, `.thread-row`, `.thread-row--selected`, `.thread-row__subject`, `.thread-row__snippet`, and `.thread-row__signals`. Keep the approved colors and add `:focus-visible` without `transform` on selection/hover. The radio inputs remain in the accessibility tree; use the standard visually-hidden technique rather than `display:none`.

- [ ] **Step 9: Run focused frontend tests and build.**

Run: `rtk npm run webui:test -- thread-view.test.ts MailboxListPanel.test.tsx ThreadList.test.tsx && rtk npm run webui:build`

Expected: PASS; TypeScript/Vite build succeeds with the new contracts and components.

- [ ] **Step 10: Commit Task 3.**

```bash
rtk git add webui/src/types.ts webui/src/thread-view.ts webui/src/thread-view.test.ts webui/src/components/MailboxListPanel.tsx webui/src/components/MailboxListPanel.test.tsx webui/src/components/ThreadList.tsx webui/src/components/ThreadList.test.tsx webui/src/index.css
rtk git commit -m "feat(webui): add thread mailbox list"
```

---

### Task 4: Build the reusable correspondence timeline and thread detail

**Files:**
- Modify: `webui/src/types.ts`
- Create: `webui/src/components/ThreadTimeline.tsx`
- Create: `webui/src/components/ThreadTimeline.test.tsx`
- Create: `webui/src/components/ThreadDetail.tsx`
- Create: `webui/src/components/ThreadDetail.test.tsx`
- Modify: `webui/src/agent-prompts.ts`
- Modify: `webui/src/agent-prompts.test.ts`
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/MailDetail.test.tsx`
- Modify: `webui/src/index.css`

**Interfaces:**
- `ThreadTimeline({ data, focusId, onOpenMail })` owns expansion and focus but performs no fetch.
- `onOpenMail(id, tab)` uses `MailDetailTab` and never changes data outside React state.
- `ThreadDetail({ anchorEmailId, version?, onBackToList? })` loads `/api/emails/:id/thread`, offers retry, and can temporarily render `MailDetail` while preserving its own thread state.
- `MailDetail` accepts `initialTab?: MailDetailTab`, `onBack?: () => void`, and `backLabel?: string`.
- Produces `buildThreadAgentPrompt(anchorEmailId, summary)` with no mail body, attachment content, or filesystem path.

- [ ] **Step 1: Make `ThreadData.summary` required and add per-message navigation types.**

After all fixtures in this task include summaries, change:

```ts
export type ThreadData = {
  thread_id?: string | null;
  count: number;
  summary: ThreadSummaryData;
  emails: ThreadMail[];
};
```

Add `to_addr?: string` and `cc_addr?: string` to `ThreadMail`; Task 1 explicitly exposes both from the backend. Update every existing `/thread` mock in `MailDetail.test.tsx` and `MailDetailAgentPrompts.test.tsx` to include a real summary. Use this shape for every singleton mock:

```ts
summary: {
  thread_id: "single",
  subject: "Only",
  highest_level: "P1",
  participants: [{ name: "Alice", email: "alice@example.com" }],
  participant_count: 1,
  first_date: "2026-08-09",
  latest_date: "2026-08-09",
  attachment_count: 0,
  pending_action_count: 0,
},
```

Multi-message fixtures must use their actual first/latest dates and aggregate counts rather than copying this singleton.

- [ ] **Step 2: Write failing timeline interaction tests.**

Create a three-message `ThreadData` spanning two dates. Stub `HTMLElement.prototype.scrollIntoView`. Render with `focusId=3` and assert:

```ts
expect(container.textContent).toContain("8月9日");
expect(container.textContent).toContain("8月10日");
expect(container.textContent).toContain("最新");
expect(container.textContent).toContain("Third full body");
expect(container.querySelector('[aria-expanded="true"]')?.textContent).toContain("Carol");
expect(container.querySelector("#thread-message-body-1")?.hasAttribute("hidden")).toBe(true);
expect(container.querySelector("#thread-message-body-3")?.hasAttribute("hidden")).toBe(false);
expect(scrollIntoView).toHaveBeenCalled();
```

Click “全部展开” and assert all three `aria-expanded` values are true. Click “全部收起” and assert all are false. Expand one message, click “附件 2”, and assert `onOpenMail(2, "attachments")`.

- [ ] **Step 3: Implement the timeline as non-nested controls.**

Create `ThreadTimeline.tsx` with this prop boundary:

```ts
type ThreadTimelineProps = {
  data: ThreadData;
  focusId: number;
  onOpenMail: (id: number, tab: MailDetailTab) => void;
};
```

Use an `expandedIds` set initialized to `new Set([focusId])`. Reset it when `data.thread_id` or `focusId` changes. Keep a `Map<number, HTMLDivElement>` for message refs and call:

```ts
const reduceMotion = typeof window.matchMedia === "function"
  && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
messageRefs.current.get(focusId)?.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
```

Group consecutive emails by the raw `YYYY-MM-DD` prefix, render a semantic `<ol>`, and make only the header a disclosure button. Always render the controlled body panel with stable `id="thread-message-body-${id}"` and `hidden={!expanded}`; render a separate whitespace-normalized, 120-character summary only while collapsed. Put “查看完整邮件 / 附件 N / 行动项 N” outside the disclosure button so controls are never nested. Use `aria-expanded` and `aria-controls` on the header.

- [ ] **Step 4: Add a failing locator-only Agent prompt test.**

In `webui/src/agent-prompts.test.ts`:

```ts
const prompt = buildThreadAgentPrompt(812, {
  thread_id: "thread-budget",
  subject: "预算评审与调整方案",
});
expect(prompt).toContain("zy-mail query thread 812");
expect(prompt).toContain(JSON.stringify("thread-budget"));
expect(prompt).toContain("完整会话的背景、演进、分歧和未决事项");
expect(prompt).not.toContain("SECRET_BODY");
expect(prompt).toContain("不得发送邮件");
```

- [ ] **Step 5: Implement `buildThreadAgentPrompt`.**

Use a narrow input type:

```ts
export function buildThreadAgentPrompt(
  anchorEmailId: number,
  summary: { thread_id?: string | null; subject?: string },
): string {
  const id = positiveId(anchorEmailId, "会话");
  const locator = [
    "目标会话：",
    `- 锚点邮件数据库 ID：${id}`,
    jsonLine("Thread-ID", summary.thread_id),
    jsonLine("主题", summary.subject),
  ].filter((line): line is string => Boolean(line)).join("\n");
  return [
    "使用 zy-mail skill 分析本机邮件库中的指定完整会话。",
    locator,
    `先执行 \`zy-mail query thread ${id}\`，再按需执行 \`zy-mail query show ${id}\` 和 \`zy-mail query related ${id}\`。`,
    TASKS.thread,
    EMAIL_SAFETY,
  ].join("\n\n");
}
```

- [ ] **Step 6: Write failing `ThreadDetail` lifecycle tests.**

Cover four cases in `ThreadDetail.test.tsx`:

1. Successful load renders summary, participants, “分析完整会话”, and focuses the anchor.
2. A 500 response renders the server message and “重新加载线程”; clicking retry issues a second request.
3. A singleton renders “当前仅有一封邮件” and still shows “查看完整邮件”.
4. Clicking “附件 2” renders `MailDetail` with the attachments tab active; clicking “返回会话” restores the already-loaded timeline without another thread request.

Use separate mock responses for `/api/emails/812/thread` and `/api/emails/812`.

- [ ] **Step 7: Implement `ThreadDetail` with abort plus generation protection.**

Use:

```ts
interface ThreadDetailProps {
  anchorEmailId: number;
  version?: number;
  onBackToList?: () => void;
}
```

Maintain `data`, `loading`, `error`, `retryVersion`, and `openedMail: { id: number; tab: MailDetailTab } | null`. On every anchor/version/retry change, abort the previous request, increment a generation ref, check `response.ok`, and ignore stale completions. Keep the loaded thread/timeline mounted in a wrapper whose `hidden` state follows `openedMail !== null`; this preserves its expansion set and scroll position. When `openedMail` is non-null, render alongside the hidden timeline:

```tsx
<MailDetail
  id={openedMail.id}
  initialTab={openedMail.tab}
  onBack={() => setOpenedMail(null)}
  backLabel="返回会话"
/>
```

Do not conditionally return one branch in place of the other: retaining `data` alone does not preserve child component state after unmount. Restoring from a nested mail must reveal the same mounted timeline and must not refetch the thread.

- [ ] **Step 8: Replace the embedded timeline markup in `MailDetail`.**

Change `MailDetailProps` to:

```ts
interface MailDetailProps {
  id: number;
  initialTab?: MailDetailTab;
  onBack?: () => void;
  backLabel?: string;
  onSelectMailById?: (id: number, tab?: MailDetailTab) => void;
}
```

Initialize and reset `activeTab` from `initialTab || "body"` when either `id` or `initialTab` changes. Add `threadRetryVersion`; include it in the lazy thread-fetch effect and increment it from the retry button. In that fetch, parse the JSON once, throw `new Error(result.message || "无法加载会话线程")` when `response.ok` is false, and keep the existing stale-request guard. Replace the current thread-card map with:

```tsx
{threadData && (
  <ThreadTimeline
    data={threadData}
    focusId={id}
    onOpenMail={(mailId, tab) => onSelectMailById?.(mailId, tab)}
  />
)}
```

Change the tab label to `会话线程 (${threadData?.count ?? threadMails.length + 1})`. Add a real retry button for `threadError`. If `onBack` exists, render a leading button using `backLabel`.

- [ ] **Step 9: Add the approved correspondence-rail styles.**

Add `.thread-detail`, `.thread-summary`, `.thread-toolbar`, `.thread-timeline`, `.thread-date-divider`, `.thread-message`, `.thread-message__node--inbound`, `.thread-message__node--outbound`, `.thread-message__body`, and `.thread-message__actions`. The rail is a 2px `#e2e8f0` line; inbound node is `#2563eb`, outbound node is `#059669`, and direction always includes text.

Use one 160ms opacity/grid-row transition. Under `@media (prefers-reduced-motion: reduce)`, set transition to none and scroll behavior to auto.

- [ ] **Step 10: Run detail, prompt, and regression tests.**

Run: `rtk npm run webui:test -- ThreadTimeline.test.tsx ThreadDetail.test.tsx MailDetail.test.tsx MailDetailAgentPrompts.test.tsx agent-prompts.test.ts`

Expected: PASS, including existing HTML image and Agent prompt regressions.

- [ ] **Step 11: Build the production frontend.**

Run: `rtk npm run webui:build`

Expected: Vite build succeeds with no TypeScript errors or unresolved cycles.

- [ ] **Step 12: Commit Task 4.**

```bash
rtk git add webui/src/types.ts webui/src/components/ThreadTimeline.tsx webui/src/components/ThreadTimeline.test.tsx webui/src/components/ThreadDetail.tsx webui/src/components/ThreadDetail.test.tsx webui/src/agent-prompts.ts webui/src/agent-prompts.test.ts webui/src/components/MailDetail.tsx webui/src/components/MailDetail.test.tsx webui/src/index.css
rtk git commit -m "feat(webui): add thread correspondence timeline"
```

---

### Task 5: Integrate default thread mode into the WebUI workspace

**Files:**
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/types.ts`
- Modify: `webui/src/components/MailList.tsx`

**Interfaces:**
- Produces `WorkspaceSelection = { kind: "thread"; anchorEmailId: number } | { kind: "mail"; emailId: number; initialTab?: MailDetailTab; returnToThreadId?: string | null } | null`.
- `App` fetches exactly one of `/api/threads` or `/api/emails` for the active mode.
- Sync terminal refresh uses the latest folder, filters, page, limit, and list mode from a ref.
- Thread selection renders `ThreadDetail`; per-mail/action selection renders `MailDetail`.
- `MailList` becomes a row renderer with `selectedId?: number` and no duplicated header, filters, or pagination.

- [ ] **Step 1: Normalize App test storage and response helpers.**

In `afterEach`, add `localStorage.clear()` and `vi.useRealTimers()`. Add helpers:

```ts
const threadResult = {
  count: 1, total: 1, page: 1, pageCount: 1, limit: 100,
  results: [{
    thread_id: "thread-1", anchor_email_id: 1, subject: "Test thread",
    latest_date: "2026-08-10T10:00:00+08:00", latest_direction: "inbound",
    latest_from_name: "Alice", latest_snippet: "Latest", highest_level: "P0",
    participants: [{ name: "Alice", email: "alice@example.com" }], participant_count: 1,
    message_count: 2, inbound_count: 2, outbound_count: 0,
    unread_count: 1, attachment_count: 0, pending_action_count: 0,
  }],
};
```

Return `threadResult` for `/api/threads?…` in tests that exercise the default mode. Tests that specifically exercise old per-mail selection must set `localStorage.setItem("zymail_list_mode", "mail")` before render.

- [ ] **Step 2: Add failing default-mode and persistence tests.**

Assert initial render requests `/api/threads?direction=inbound&page=1&limit=100` and not `/api/emails?…`. Click “逐封”, assert:

```ts
expect(localStorage.getItem("zymail_list_mode")).toBe("mail");
expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/emails?direction=inbound"))).toBe(true);
```

Unmount/remount and assert “逐封” remains active. Put an invalid value in storage and assert the next mount requests `/api/threads`.

- [ ] **Step 3: Add failing selection, filter, retry, and page-correction tests.**

Cover:

- Clicking “Test thread” requests `/api/emails/1/thread` and renders `ThreadDetail`.
- Switching mode, direction, level, search, or limit clears selection and resets page to 1.
- A failed list response preserves previously rendered rows, shows “重新加载”, and retry issues the same current URL.
- A response with `pageCount: 2` while App is on page 3 calls `setPage(2)` and the next request uses `page=2`.
- A slower thread-list response cannot overwrite a newer outbound/mail-mode response.

Use this local helper for the race assertions, resolving the older request last:

```ts
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
```

For the selection case, return this complete detail contract rather than a partial mock:

```ts
{
  thread_id: "thread-1",
  count: 2,
  summary: {
    thread_id: "thread-1", subject: "Test thread", highest_level: "P0",
    participants: [{ name: "Alice", email: "alice@example.com" }], participant_count: 1,
    first_date: "2026-08-09T09:00:00+08:00", latest_date: "2026-08-10T10:00:00+08:00",
    attachment_count: 0, pending_action_count: 0,
  },
  emails: [
    { id: 2, subject: "Test thread", direction: "inbound", from_name: "Alice", date: "2026-08-09T09:00:00+08:00", text_body: "First", attachment_count: 0, action_count: 0 },
    { id: 1, subject: "Re: Test thread", direction: "inbound", from_name: "Alice", date: "2026-08-10T10:00:00+08:00", text_body: "Latest", attachment_count: 0, action_count: 0 },
  ],
}
```

- [ ] **Step 4: Run App tests and verify RED.**

Run: `rtk npm run webui:test -- App.test.tsx`

Expected: FAIL because App only knows `/api/emails`, `Mail[]`, and `selected: Mail | null`.

- [ ] **Step 5: Add the typed list and selection state.**

In `types.ts`:

```ts
export type WorkspaceSelection =
  | { kind: "thread"; anchorEmailId: number }
  | { kind: "mail"; emailId: number; initialTab?: MailDetailTab; returnToThreadId?: string | null }
  | null;
```

In `App.tsx`, initialize mode safely:

```ts
function initialListMode(): ListMode {
  const stored = typeof localStorage === "undefined" ? null : localStorage.getItem("zymail_list_mode");
  return stored === "mail" || stored === "thread" ? stored : "thread";
}
```

Maintain separate `mails: Mail[]` and `threads: ThreadSummary[]`, plus `selection: WorkspaceSelection`, `listLoading`, and `listError`.

- [ ] **Step 6: Replace `fetchMails` with mode-aware `fetchMailbox`.**

Include `listMode` in `viewRef`. Use one request-generation ref plus one AbortController:

```ts
const endpoint = snapshot.listMode === "thread" ? "/api/threads" : "/api/emails";
let url = `${endpoint}?direction=${snapshot.folder}&page=${snapshot.page}&limit=${snapshot.limit}`;
```

Check `response.ok`, surface `result.message || "无法加载邮件列表"`, update only the active result array, and preserve existing rows on sync/retry refresh failure. Give `fetchMailbox(snapshot, { preserveRows })` an explicit boolean: use `false` after mode, direction, level, search, page, or limit changes, and `true` for sync-terminal refresh and the Retry button. When `preserveRows` is false, clear only the active mode's rows before the request. If `result.pageCount < snapshot.page`, set the page to `Math.max(1, result.pageCount)` without committing the out-of-range rows.

The mode setter must persist exactly `thread|mail`, reset page and selection, and invalidate both list and detail requests.

- [ ] **Step 7: Refactor `MailList` into a row-only component.**

Replace common controls and pagination with:

```ts
interface MailListProps {
  folder: "inbound" | "outbound";
  mails: Mail[];
  selectedId?: number;
  onSelect: (mail: Mail) => void;
}
```

Render the existing mail cards as `<ul className="mailbox-list-scroll" role="list">`, with one `<li>` per email containing a native `<button type="button">`. Do not replace the button role with `listitem`; preserve both list and button semantics. Preserve subject, direction-specific contact, date, attachment, action count, and selected visual state.

- [ ] **Step 8: Render the shared shell and typed detail.**

Render:

```tsx
<MailboxListPanel /* common state and callbacks */>
  {listMode === "thread" ? (
    <ThreadList
      threads={threads}
      selectedAnchorId={selection?.kind === "thread" ? selection.anchorEmailId : undefined}
      onSelect={(thread) => setSelection({ kind: "thread", anchorEmailId: thread.anchor_email_id })}
    />
  ) : (
    <MailList
      folder={folder}
      mails={mails}
      selectedId={selection?.kind === "mail" ? selection.emailId : undefined}
      onSelect={(mail) => setSelection({ kind: "mail", emailId: mail.id, initialTab: "body" })}
    />
  )}
</MailboxListPanel>
```

Render `ThreadDetail` for a thread selection and `MailDetail` for a mail selection, passing `initialTab={selection.initialTab || "body"}`. Wire `MailDetail.onSelectMailById` to create `{ kind: "mail", emailId, initialTab: tab || "body" }`, so the shared timeline can open a peer's body, attachments, or actions directly. Action-item source navigation always creates a body-tab mail selection and must preserve the existing deferred-response protection.

Wire `MailboxListPanel.onClearFilters` to set `searchQuery=""`, `levelFilter="all"`, `page=1`, and `selection=null` in one event. Changing list mode keeps those filter values but resets page and selection.

- [ ] **Step 9: Generalize sync terminal refresh.**

Rename `refreshDashboardAndMails` to `refreshDashboardAndMailbox`. Ensure the job poll reads `viewRef.current` at terminal time, so a mode or folder change during a running job refreshes the currently visible endpoint once. Update existing App test URL filters from hard-coded `/api/emails?` to the expected active endpoint.

- [ ] **Step 10: Run App and complete frontend tests.**

Run: `rtk npm run webui:test -- App.test.tsx ThreadList.test.tsx ThreadDetail.test.tsx MailDetail.test.tsx`

Expected: PASS.

- [ ] **Step 11: Build and run backend route regressions.**

Run: `rtk npm run webui:build && rtk node --test test/webui-email-query.test.js test/webui-mail-routes.test.js test/webui-jobs.test.js test/webui-action-items.test.js`

Expected: PASS.

- [ ] **Step 12: Commit Task 5.**

```bash
rtk git add webui/src/App.tsx webui/src/App.test.tsx webui/src/types.ts webui/src/components/MailList.tsx
rtk git commit -m "feat(webui): make thread browsing the default"
```

---

### Task 6: Complete responsive, accessible, and reduced-motion UX

**Files:**
- Create: `webui/src/use-media-query.ts`
- Create: `webui/src/use-media-query.test.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/components/ThreadDetail.tsx`
- Modify: `webui/src/index.css`

**Interfaces:**
- Produces `useMediaQuery(query: string): boolean`, safe when `matchMedia` is absent.
- At `<=1100px`, sidebar content is compact and the list width is 320px.
- At `<=760px`, the sidebar remains 56px and exactly one of list/detail occupies the second column.
- Direct mail details expose “返回列表”; nested thread mail details expose “返回会话”.

- [ ] **Step 1: Write failing media-query hook tests.**

Create a tiny probe component in `use-media-query.test.tsx`. Stub `window.matchMedia` with an object that records the `change` listener. Assert initial false, dispatch `{ matches: true }`, and assert the probe updates to true. Delete `matchMedia`, remount, and assert false without throwing.

- [ ] **Step 2: Implement `useMediaQuery`.**

```ts
import * as React from "react";

export function useMediaQuery(query: string): boolean {
  const getMatch = () => typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(query).matches
    : false;
  const [matches, setMatches] = React.useState(getMatch);
  React.useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}
```

- [ ] **Step 3: Add failing narrow-workspace and back-navigation tests.**

In `App.test.tsx`, stub `(max-width: 1100px)` as matching. Select a thread and assert the list pane gains `workspace-pane--hidden-narrow`, the detail pane remains visible, and “返回会话列表” clears selection. In mail mode, select a mail and assert “返回邮件列表” clears selection.

In `ThreadTimeline.test.tsx`, assert direction is available as text even when CSS is absent and each disclosure has a visible focusable button.

- [ ] **Step 4: Move workspace layout from inline grid values to stable classes.**

Use `useMediaQuery("(max-width: 1100px)")` to derive `effectiveSidebarCollapsed = isSidebarCollapsed || compactViewport`. Add:

```tsx
<div className={`workspace-grid ${effectiveSidebarCollapsed ? "workspace-grid--sidebar-collapsed" : ""} ${view !== "mail" ? "workspace-grid--single-content" : ""}`}>
  <div className="workspace-sidebar">...</div>
  <div className={`mailbox-pane ${selection ? "workspace-pane--hidden-narrow" : ""}`}>...</div>
  <div className={`detail-pane ${selection ? "" : "workspace-pane--hidden-narrow"}`}>...</div>
</div>
```

In `Sidebar.tsx`, give the root nav `className="workspace-sidebar-nav" aria-label="主导航"`; give the collapse toggle `aria-expanded={!isCollapsed}` through the existing `isCollapsed` prop. Pass `effectiveSidebarCollapsed` from App instead of the raw user toggle state.

For files/actions, wrap the existing content in `.workspace-single-pane`; do not render mailbox/detail wrappers. The `workspace-grid--single-content` modifier keeps those views at sidebar + one content pane and prevents mail-only hiding behavior.

- [ ] **Step 5: Add explicit list-return controls.**

Pass `onBackToList={() => setSelection(null)}` to `ThreadDetail`; its list-return control is labeled “返回会话列表” and uses class `.narrow-back`. For a direct `MailDetail`, render a sibling `.narrow-back` button labeled “返回邮件列表” in the App detail pane, rather than passing `MailDetail.onBack`. Preserve the always-visible `MailDetail.onBack` button labeled “返回会话” only for the nested detail rendered inside `ThreadDetail`.

Set `.narrow-back { display: none; }` by default and reveal it only inside the `max-width: 760px` media query.

- [ ] **Step 6: Implement responsive and focus CSS.**

Add:

```css
.workspace-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 190px 360px minmax(0, 1fr);
  gap: 10px;
  overflow: hidden;
}
.workspace-grid--sidebar-collapsed {
  grid-template-columns: 56px 360px minmax(0, 1fr);
}
.workspace-grid--single-content {
  grid-template-columns: 190px minmax(0, 1fr);
}
.workspace-grid--single-content.workspace-grid--sidebar-collapsed {
  grid-template-columns: 56px minmax(0, 1fr);
}

@media (max-width: 1100px) {
  .workspace-grid,
  .workspace-grid--sidebar-collapsed {
    grid-template-columns: 56px 320px minmax(0, 1fr);
  }
  .workspace-grid--single-content,
  .workspace-grid--single-content.workspace-grid--sidebar-collapsed {
    grid-template-columns: 56px minmax(0, 1fr);
  }
}

@media (max-width: 760px) {
  .workspace-grid,
  .workspace-grid--sidebar-collapsed {
    grid-template-columns: 56px minmax(0, 1fr);
  }
  .mailbox-pane,
  .detail-pane { grid-column: 2; min-width: 0; }
  .workspace-pane--hidden-narrow { display: none; }
  .narrow-back { display: inline-flex; min-height: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    scroll-behavior: auto !important;
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
```

Add scoped `:focus-visible` rules for sidebar, mode, list row, timeline disclosure, toolbar, and back controls. Keep compact desktop controls at least 36px high and narrow-layout primary controls at least 44px.

- [ ] **Step 7: Run responsive/accessibility-focused tests.**

Run: `rtk npm run webui:test -- use-media-query.test.tsx App.test.tsx ThreadList.test.tsx ThreadTimeline.test.tsx ThreadDetail.test.tsx MailDetail.test.tsx`

Expected: PASS.

- [ ] **Step 8: Run the complete frontend suite and build.**

Run: `rtk npm run webui:test && rtk npm run webui:build`

Expected: all Vitest files pass and production assets build successfully.

- [ ] **Step 9: Commit Task 6.**

```bash
rtk git add webui/src/use-media-query.ts webui/src/use-media-query.test.tsx webui/src/App.tsx webui/src/App.test.tsx webui/src/components/Sidebar.tsx webui/src/components/ThreadDetail.tsx webui/src/index.css
rtk git commit -m "feat(webui): polish thread workspace UX"
```

---

### Task 7: Update user documentation and perform full acceptance

**Files:**
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`

**Interfaces:**
- Documents only behavior verified in Tasks 1–6.
- Leaves `docs/product_guide.html`, package versions, release notes, tags, remotes, and services unchanged.

- [ ] **Step 1: Update the user guide's WebUI section.**

In `docs/USER_GUIDE.md` under “本地 WebUI”, document:

- 会话 mode is the first-use default and “逐封” remains available.
- Inbox/sent stay separate, but opened threads contain both directions.
- Row meaning: highest priority, participants, total/inbound/outbound counts, unread, attachment, pending action items, latest direction/snippet.
- Clicking opens the latest mail in the chronological correspondence rail.
- “全部展开 / 全部收起 / 定位最新”, per-mail detail drill-in, and return behavior.
- All thread views remain read-only and “分析完整会话” only copies a local Agent locator prompt.

- [ ] **Step 2: Update the product guide's local-workspace description.**

In `docs/PRODUCT_GUIDE.md`, replace claims that imply only a per-mail list with user-facing language: one thread per row, accurate full-dataset paging, latest-progress-first opening, full bidirectional context, and a retained per-mail fallback. Keep the existing read-first and controlled-mutation statements unchanged.

- [ ] **Step 3: Check documentation scope and formatting.**

Run:

```bash
rtk git diff --check -- docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md
rtk git diff --name-only
```

Expected: first command exits 0; second command lists only `docs/USER_GUIDE.md` and `docs/PRODUCT_GUIDE.md`.

- [ ] **Step 4: Run every automated verification gate.**

Run:

```bash
rtk npm test
rtk npm run webui:test
rtk npm run webui:build
rtk git diff --check
```

Expected: all Node tests pass, all Vitest tests pass, the Vite build succeeds, and diff check is clean.

- [ ] **Step 5: Inspect the production diff for scope.**

Run:

```bash
rtk git status --short
rtk git diff --stat main...HEAD
rtk git diff --name-only main...HEAD
rtk git diff --name-only
```

Expected: committed changes contain only the files named by this plan plus the design/plan documents; the final working-tree command lists only the two documentation files not yet committed. No session, database, generated screenshot, browser profile, package-lock, version, or service file appears.

- [ ] **Step 6: Perform read-only real-browser acceptance.**

At execution time, read the `playwright` skill before browser automation. Start the current checkout without opening another browser automatically:

```bash
rtk node bin/zy-mail.js webui --no-open --port 12346
```

Using only `GET` requests and UI navigation, verify at 1440×900 and 760×900:

1. Default thread list, mode persistence, inbox/sent switch, search, priority, page size, and no duplicate row for one thread.
2. Highest priority and aggregate counts against a read-only `zy-mail query thread <anchor-id>` result.
3. Latest message focus, expand/collapse, date dividers, “定位最新”, full-mail/attachment/action drill-in, and return state.
4. Keyboard Tab/Enter/Space focus behavior and visible focus ring.
5. Reduced-motion emulation removes smooth scrolling/expansion motion.
6. Narrow layout shows exactly one mail list/detail pane and no page-level horizontal scrollbar.

Store screenshots in a temporary directory outside the repository, inspect them, and delete or leave them untracked outside the checkout. Do not click sync, completion, external links, send, or any control with a write side effect.

- [ ] **Step 7: Commit Task 7.**

```bash
rtk git add docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md
rtk git commit -m "docs(webui): document thread workspace"
```

- [ ] **Step 8: Run final clean-tree evidence checks.**

Run:

```bash
rtk git status --short --branch
rtk git log -10 --oneline --decorate
```

Expected: branch `feat/webui-thread-workspace` is clean and shows the design, plan, and seven implementation commits. Do not push or merge without explicit user approval.
