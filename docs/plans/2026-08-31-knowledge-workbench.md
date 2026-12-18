# Knowledge Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace six disconnected workspace/file entries with one production-ready “知识工作台” that exposes the existing review, knowledge, resource/evidence, projection/export, audit, search, and local-file compatibility capabilities through task-oriented flows.

**Architecture:** Add a small backend overview query behind the existing protected workspace router, then build a typed frontend workspace layer whose dependency direction is presentational components → page containers → pure state/API modules → existing HTTP contracts. `App` owns only the top-level `knowledge-workbench` view; the workbench owns its internal section and selection state, while legacy initial views map through one compatibility function.

**Tech Stack:** Node.js 22+, Fastify 5, SQLite (`node:sqlite`), React 19, TypeScript 7, Vitest 4, native `node:test`, CSS custom-property design tokens.

**Spec:** `docs/specs/design/2026-08-31-knowledge-workbench-information-architecture-design.md`

## Global Constraints

- The top-level label is exactly `知识工作台`.
- Internal sections are exactly `概览`, `待处理`, `知识库`, `资料与证据`, `发布与导出`, and `审计记录`.
- Existing `FilesPanel` survives as `资料与证据 > 本地资料`; `/api/files` remains read-only and protected.
- Existing Candidate, Knowledge, Resource, Evidence, Search, Projection, Export, Audit, LocalSession, Host, idempotency, optimistic-lock, sensitivity, and capability semantics remain authoritative.
- No file, attachment, mail row, or Obsidian note is moved, rewritten, or deleted.
- New UI code uses typed workspace modules and design tokens; no new visual inline style or raw color/shadow literal is allowed outside token definitions.
- New backend DTO fields use `snake_case`, opaque IDs, stable errors, `request_id`, and no physical paths or content bodies.
- The current worktree contains user-owned changes to `App.tsx`, `App.test.tsx`, `index.css`, Priority Rules, and Jobs Panel. Preserve them, adapt around them, and never stage or revert unrelated hunks.
- Execution is inline in the current session; no subagents are authorized.

---

## File Map

### Backend overview slice

- Modify `contracts/workspace-api-v1.openapi.json` — add the protected overview path and response schema.
- Create `src/workspace/overview.js` — pure aggregation over SQLite and capability inputs.
- Modify `src/webui/routes/workspace.js` — expose `GET /api/workspace/overview` through existing workspace guards.
- Modify `src/webui/server.js` — construct/inject overview service without moving existing domain services.
- Modify `test/workspace-contracts.test.js` — lock the machine contract.
- Create `test/workspace-overview.test.js` — verify counts, capability truth, bounded activity, and no sensitive fields.
- Modify `test/workspace-routes.test.js` — verify Host/session protection and route response.

### Frontend domain and infrastructure

- Create `webui/src/workspace/types.ts` — public DTOs, section IDs, selection, and typed errors.
- Create `webui/src/workspace/api.ts` — React-free protected API client.
- Create `webui/src/workspace/state.ts` — legacy mapping, selection retention, and invalidation rules.
- Create `webui/src/workspace/api.test.ts` and `webui/src/workspace/state.test.ts`.
- Create `webui/src/styles/tokens.css` — missing spacing/control/focus/status tokens only.
- Create `webui/src/styles/workbench.css` — workbench layout consuming tokens exclusively.

### Shared UI and pages

- Create `webui/src/components/workspace/WorkspaceState.tsx`.
- Create `webui/src/components/workspace/WorkspaceBadge.tsx`.
- Create `webui/src/components/workspace/WorkspaceList.tsx`.
- Create `webui/src/components/workspace/WorkspaceDetail.tsx`.
- Create matching colocated tests for shared behaviors.
- Create `webui/src/workspace/KnowledgeWorkbench.tsx` and test.
- Create `webui/src/workspace/WorkbenchOverview.tsx`.
- Create `webui/src/workspace/ReviewWorkspace.tsx`.
- Create `webui/src/workspace/KnowledgeLibrary.tsx`.
- Create `webui/src/workspace/SourcesEvidence.tsx`.
- Create `webui/src/workspace/PublishingCenter.tsx`.
- Create `webui/src/workspace/AuditTrail.tsx`.
- Create focused tests for each page.

### Integration and documentation

- Modify `webui/src/components/Sidebar.tsx` — one workspace entry and tokenized touched styles.
- Modify `webui/src/App.tsx` — preserve Jobs Panel work and render one knowledge workbench.
- Modify `webui/src/App.test.tsx` — preserve user-owned Jobs tests and cover legacy view mapping.
- Delete `webui/src/components/WorkspacePanel.tsx` only after all legacy initial views route through the new shell.
- Modify `webui/src/main.tsx` — import token/workbench styles in a deterministic order.
- Modify `docs/USER_GUIDE.md` and `docs/PRODUCT_GUIDE.md` — explain the unified entry and local-file compatibility view.
- Modify `CHANGELOG.md` only if its current user-owned edits can be preserved without staging unrelated content.

---

### Task 1: Add the protected overview contract and aggregation service

**Files:**
- Modify: `contracts/workspace-api-v1.openapi.json`
- Create: `src/workspace/overview.js`
- Modify: `src/webui/routes/workspace.js`
- Modify: `src/webui/server.js`
- Modify: `test/workspace-contracts.test.js`
- Create: `test/workspace-overview.test.js`
- Modify: `test/workspace-routes.test.js`

**Interfaces:**
- Consumes: `getWorkspaceCapabilities(db) -> Record<string, CapabilityState>` and existing workspace tables.
- Produces: `createWorkspaceOverviewService({ db, capabilities, clock? }).getOverview() -> WorkspaceOverview`.
- Produces: authenticated `GET /api/workspace/overview` with `{ schema_version, counts, attention, capabilities, degraded, recent_activity, snapshot_version, request_id }`.

- [ ] **Step 1: Write the failing service and contract tests**

```js
test("summarizes actionable workspace state without reading content", () => {
  const service = createWorkspaceOverviewService({
    db,
    capabilities: { workspace_catalog: "enabled", workspace_search: "shadow" },
    clock: () => new Date("2026-08-31T09:00:00.000Z"),
  });
  const result = service.getOverview();
  assert.equal(result.counts.pending_review, 1);
  assert.equal(result.capabilities.workspace_search, "shadow");
  assert.ok(result.recent_activity.length <= 8);
  assert.equal(JSON.stringify(result).includes("absolute_path"), false);
  assert.equal(JSON.stringify(result).includes("text_body"), false);
});
```

Add `/api/workspace/overview` to the contract-path assertion and assert the response schema requires every public field.

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-overview.test.js test/workspace-routes.test.js`

Expected: FAIL because the overview module, path, and route do not exist.

- [ ] **Step 3: Implement the minimal pure overview service**

```js
export function createWorkspaceOverviewService({ db, capabilities, activityLimit = 8 } = {}) {
  if (!db?.prepare) throw new TypeError("Workspace overview requires db");
  const scalar = (sql, fallback = 0) => Number(db.prepare(sql).get()?.value ?? fallback);
  return Object.freeze({
    getOverview() {
      return {
        schema_version: 1,
        counts: {
          pending_review: scalar("SELECT COUNT(*) AS value FROM knowledge_candidates WHERE status = 'pending_review'"),
          active_knowledge: scalar("SELECT COUNT(*) AS value FROM knowledge_entries WHERE status = 'active'"),
          unavailable_resources: scalar("SELECT COUNT(*) AS value FROM workspace_resources WHERE availability <> 'available'"),
          pending_exports: scalar("SELECT COUNT(*) AS value FROM workspace_exports WHERE status IN ('pending','needs_action','sent_unverified')"),
        },
        attention: [],
        capabilities: { ...capabilities },
        degraded: [],
        recent_activity: db.prepare("SELECT event_id, event_type, aggregate_type, aggregate_id, actor, created_at FROM workspace_events ORDER BY created_at DESC, event_id DESC LIMIT ?").all(activityLimit),
        snapshot_version: scalar("SELECT value FROM workspace_meta WHERE key = 'workspace_generation'"),
      };
    },
  });
}
```

Use guarded table-existence/column-aware queries where migration fixtures do not include an optional table; return a truthful degraded item rather than a false zero.

- [ ] **Step 4: Add the route through the existing workspace guard**

Extend `workspaceRoutes` with `workspaceOverviewService`. Generate the response `request_id` in the route and set `Cache-Control: no-store` plus `X-Request-Id`; do not add a second authentication hook.

- [ ] **Step 5: Run focused backend tests and confirm GREEN**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-overview.test.js test/workspace-routes.test.js`

Expected: all focused tests pass with zero failures.

- [ ] **Step 6: Commit only clean backend/contract files**

```bash
git add contracts/workspace-api-v1.openapi.json src/workspace/overview.js src/webui/routes/workspace.js src/webui/server.js test/workspace-contracts.test.js test/workspace-overview.test.js test/workspace-routes.test.js
git commit -m "feat: add knowledge workbench overview"
```

### Task 2: Create the typed frontend API and pure navigation state

**Files:**
- Create: `webui/src/workspace/types.ts`
- Create: `webui/src/workspace/api.ts`
- Create: `webui/src/workspace/api.test.ts`
- Create: `webui/src/workspace/state.ts`
- Create: `webui/src/workspace/state.test.ts`

**Interfaces:**
- Produces: `WorkspaceSection = "overview" | "review" | "knowledge" | "sources" | "publishing" | "audit"`.
- Produces: `resolveWorkspaceEntry(view) -> { app_view: "knowledge-workbench", section, source_view? }`.
- Produces: `createWorkspaceApi(fetchImpl)` with `overview`, `collection`, `candidate`, `decideCandidate`, `knowledge`, `revisions`, `resource`, `evidence`, `search`, `projections`, `exports`, and `audit` methods.

- [ ] **Step 1: Write RED tests for legacy mapping and HTTP semantics**

```ts
expect(resolveWorkspaceEntry("workspace-review")).toEqual({ app_view: "knowledge-workbench", section: "review" });
expect(resolveWorkspaceEntry("files")).toEqual({ app_view: "knowledge-workbench", section: "sources", source_view: "local-files" });

await api.decideCandidate("kc_abcdefghijklmnopqrstuvwxyz", {
  decision: "accept",
  expected_version: 3,
  request_id: "req_abcdefghijklmnopqrstuvwxyz",
});
expect(fetchMock).toHaveBeenCalledWith(
  "/api/workspace/candidates/kc_abcdefghijklmnopqrstuvwxyz/decision",
  expect.objectContaining({ method: "POST", credentials: "same-origin", cache: "no-store" }),
);
```

- [ ] **Step 2: Run focused Vitest and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/api.test.ts webui/src/workspace/state.test.ts`

Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement DTOs and React-free client**

```ts
export class WorkspaceApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly requestId: string | null,
    readonly retryable: boolean,
    readonly details?: unknown,
  ) { super(message); }
}

export function createWorkspaceApi(fetchImpl: typeof fetch = fetch) {
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetchImpl(path, { ...init, credentials: "same-origin", cache: "no-store" });
    const body = await response.json();
    if (!response.ok) throw new WorkspaceApiError(body.code, body.message, response.status, body.request_id ?? null, Boolean(body.retryable), body.details);
    return body as T;
  };
  return Object.freeze({
    overview: (signal?: AbortSignal) => request<WorkspaceOverview>("/api/workspace/overview", { signal }),
    // Each remaining method uses the exact existing contract path and DTO.
  });
}
```

Request IDs are created with `crypto.getRandomValues` and the project public-ID alphabet; never use timestamps or array indexes.

- [ ] **Step 4: Implement pure selection/invalidation rules**

Keep the mapping exhaustive and return the current selection only when its type/version remains present in the refreshed collection.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/api.test.ts webui/src/workspace/state.test.ts`

Expected: all focused tests pass.

- [ ] **Step 6: Commit the isolated frontend foundation**

```bash
git add webui/src/workspace/types.ts webui/src/workspace/api.ts webui/src/workspace/api.test.ts webui/src/workspace/state.ts webui/src/workspace/state.test.ts
git commit -m "feat: add typed knowledge workspace client"
```

### Task 3: Add unified design tokens and shared workspace primitives

**Files:**
- Create: `webui/src/styles/tokens.css`
- Create: `webui/src/styles/workbench.css`
- Create: `webui/src/components/workspace/WorkspaceState.tsx`
- Create: `webui/src/components/workspace/WorkspaceBadge.tsx`
- Create: `webui/src/components/workspace/WorkspaceList.tsx`
- Create: `webui/src/components/workspace/WorkspaceDetail.tsx`
- Create: `webui/src/components/workspace/WorkspacePrimitives.test.tsx`

**Interfaces:**
- Produces: shared visual primitives driven only by typed props and semantic tokens.
- Consumes: existing global color/type/radius/shadow tokens from `index.css`; defines only missing global space/control/focus/status tokens.

- [ ] **Step 1: Write RED component/accessibility tests**

```tsx
root.render(<WorkspaceState kind="degraded" title="搜索暂时降级" detail="当前使用受限检索" requestId="req_abcdefghijklmnopqrstuvwxyz" />);
expect(container.querySelector('[role="status"]')?.textContent).toContain("搜索暂时降级");

root.render(<WorkspaceList ariaLabel="待处理" items={items} selectedId="kc_a" onSelect={onSelect} renderItem={renderItem} />);
expect(container.querySelector('[aria-selected="true"]')).not.toBeNull();
```

- [ ] **Step 2: Run focused test and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/components/workspace/WorkspacePrimitives.test.tsx`

- [ ] **Step 3: Define missing tokens and pure components**

```css
:root {
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --control-sm: 30px;
  --control-md: 36px;
  --focus-ring: 0 0 0 3px var(--color-blue-100);
  --status-info-bg: var(--color-blue-50);
  --status-warning-bg: var(--color-amber-50);
  --status-danger-bg: var(--color-rose-50);
  --status-success-bg: var(--color-emerald-50);
}
```

All workbench CSS consumes variables; JSX contains no visual inline style.

- [ ] **Step 4: Add and run a token-literal guard**

The test reads `workbench.css` and new workspace TSX files, rejects `#[0-9a-fA-F]{3,8}`, `rgba?\(`, `box-shadow:\s*(?!var\()`, and `style={{`.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/components/workspace/WorkspacePrimitives.test.tsx`

- [ ] **Step 6: Commit isolated token/primitives files**

```bash
git add webui/src/styles/tokens.css webui/src/styles/workbench.css webui/src/components/workspace
git commit -m "feat: add workbench design primitives"
```

### Task 4: Build the unified workbench shell and sidebar integration

**Files:**
- Create: `webui/src/workspace/KnowledgeWorkbench.tsx`
- Create: `webui/src/workspace/KnowledgeWorkbench.test.tsx`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/main.tsx`

**Interfaces:**
- Consumes: `initialSection`, optional `initialSourceView`, and typed workspace API.
- Produces: one accessible internal tablist and section panel.
- Preserves: current uncommitted Jobs Panel integration and tests.

- [ ] **Step 1: Write RED shell and integration tests**

```tsx
expect(screen.getByRole("button", { name: "知识工作台" })).toBeInTheDocument();
expect(screen.queryByRole("button", { name: "审阅" })).toBeNull();
expect(screen.queryByRole("button", { name: "本地文件" })).toBeNull();

root.render(<App initialView="workspace-audit" />);
expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("审计记录");
```

Also keep `opens tasks and logs as a workspace page instead of an overlay` unchanged and passing.

- [ ] **Step 2: Run focused integration tests and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/KnowledgeWorkbench.test.tsx webui/src/App.test.tsx`

- [ ] **Step 3: Implement one canonical App view and compatibility mapping**

`AppView` accepts legacy values only at the public `initialView` boundary. Internal state normalizes them once:

```ts
const initialEntry = resolveWorkspaceEntry(initialView);
const [view, setView] = useState<AppView>(initialEntry.app_view);
const [workspaceEntry, setWorkspaceEntry] = useState(initialEntry);
```

Sidebar invokes `onNavigateWorkspace()` with no domain-view argument. Preserve the existing `jobs` route and `JobsPanel` rendering.

- [ ] **Step 4: Import token/workbench CSS deterministically**

Import `styles/tokens.css` before `index.css`, and `styles/workbench.css` after it so tokens exist before component rules without duplicating global resets.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/KnowledgeWorkbench.test.tsx webui/src/App.test.tsx`

- [ ] **Step 6: Stage only owned integration hunks**

Inspect `git diff` and use interactive staging for `App.tsx`/`App.test.tsx` if the user-owned Jobs changes are still uncommitted. Never stage the deletion/addition of Jobs or Priority Rules files as part of this task.

### Task 5: Implement overview and read-only knowledge surfaces

**Files:**
- Create: `webui/src/workspace/WorkbenchOverview.tsx`
- Create: `webui/src/workspace/KnowledgeLibrary.tsx`
- Create: `webui/src/workspace/SourcesEvidence.tsx`
- Create: `webui/src/workspace/PublishingCenter.tsx`
- Create: `webui/src/workspace/AuditTrail.tsx`
- Create: focused test files for each component.

**Interfaces:**
- Consumes: only `WorkspaceApi`, selection callbacks, and typed DTOs.
- Produces: meaningful lists/details for every existing read capability.

- [ ] **Step 1: Write RED tests for each task surface**

Cover: overview attention/capability truth; knowledge current revision and history; resource/evidence metadata and safe content link; projection/export distinct statuses; audit event links; real empty versus degraded.

```tsx
expect(container.textContent).toContain("为什么命中");
expect(container.textContent).toContain("证据 2 条");
expect(container.querySelector('[data-workspace-state="degraded"]')).not.toBeNull();
```

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/WorkbenchOverview.test.tsx webui/src/workspace/KnowledgeLibrary.test.tsx webui/src/workspace/SourcesEvidence.test.tsx webui/src/workspace/PublishingCenter.test.tsx webui/src/workspace/AuditTrail.test.tsx`

- [ ] **Step 3: Implement progressive list/detail loading**

Each page loads its collection first, uses AbortController for detail changes, renders `degraded` independently of `data.length`, and preserves valid selection after refresh. Knowledge search uses `/api/workspace/search`; mail search remains in the mailbox.

- [ ] **Step 4: Embed FilesPanel only under local files**

```tsx
{sourceView === "local-files" ? (
  <FilesPanel />
) : sourceView === "evidence" ? (
  <EvidenceBrowser api={api} selection={selection} onSelectionChange={onSelectionChange} />
) : (
  <ResourceBrowser api={api} selection={selection} onSelectionChange={onSelectionChange} />
)}
```

Mark the local-files view as compatibility/read-only; do not convert its root/path values into new workspace IDs on the client.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run the same focused Vitest command; expect zero failures.

- [ ] **Step 6: Commit clean page files**

```bash
git add webui/src/workspace/WorkbenchOverview* webui/src/workspace/KnowledgeLibrary* webui/src/workspace/SourcesEvidence* webui/src/workspace/PublishingCenter* webui/src/workspace/AuditTrail*
git commit -m "feat: add knowledge workbench reading surfaces"
```

### Task 6: Implement the candidate decision loop and exact invalidation

**Files:**
- Create: `webui/src/workspace/ReviewWorkspace.tsx`
- Create: `webui/src/workspace/ReviewWorkspace.test.tsx`
- Modify: `webui/src/workspace/KnowledgeWorkbench.tsx`
- Modify: `webui/src/workspace/state.ts`

**Interfaces:**
- Consumes: review collection, candidate details, evidence/resource details, optional target knowledge, and Shadow result.
- Produces: `accept|reject|defer` mutations with request ID and expected version.

- [ ] **Step 1: Write RED decision-flow tests**

```tsx
await user.click(screen.getByRole("button", { name: "接受并形成知识" }));
expect(fetchMock).toHaveBeenCalledWith(
  "/api/workspace/candidates/kc_abcdefghijklmnopqrstuvwxyz/decision",
  expect.objectContaining({ method: "POST" }),
);
expect(JSON.parse(fetchMock.mock.calls.at(-1)?.[1]?.body as string)).toMatchObject({
  decision: "accept",
  expected_version: 2,
});
```

Add tests for reason, duplicate-submit prevention, 409 preserved context, session expiry, evidence unavailable, and Shadow explanation without a force-apply button.

- [ ] **Step 2: Run focused test and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/workspace/ReviewWorkspace.test.tsx webui/src/workspace/state.test.ts`

- [ ] **Step 3: Implement the desktop three-column and narrow drill-down flow**

Use the shared list/detail/state primitives. Load evidence only when expanded. On success, invalidate overview + review + affected knowledge; on 409, retain selection and decision reason until the user refreshes.

- [ ] **Step 4: Run focused tests and confirm GREEN**

Run the same focused command; expect zero failures.

- [ ] **Step 5: Commit the isolated review files**

```bash
git add webui/src/workspace/ReviewWorkspace.tsx webui/src/workspace/ReviewWorkspace.test.tsx webui/src/workspace/KnowledgeWorkbench.tsx webui/src/workspace/state.ts webui/src/workspace/state.test.ts
git commit -m "feat: add auditable knowledge review flow"
```

### Task 7: Complete responsive integration, compatibility removal, docs, and verification

**Files:**
- Modify: `webui/src/styles/workbench.css`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/App.test.tsx`
- Delete: `webui/src/components/WorkspacePanel.tsx`
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`
- Modify: `CHANGELOG.md` only under the ownership constraint.

**Interfaces:**
- Produces: complete wide/mid/narrow workbench behavior with no old top-level workspace buttons.
- Preserves: Jobs Panel, Priority Rules, mail, today, actions, files API, and existing user-owned changes.

- [ ] **Step 1: Add RED responsive/focus/compatibility tests**

Verify narrow list → detail → back, selected-tab semantics, focus restoration, `files` legacy initial mapping, and absence of old top-level labels.

- [ ] **Step 2: Run focused integration suite and confirm RED**

Run: `npx vitest run --config webui/vitest.config.ts webui/src/App.test.tsx webui/src/workspace/*.test.tsx webui/src/components/workspace/*.test.tsx`

- [ ] **Step 3: Finish responsive CSS using tokens only**

Use the existing `1100px` product breakpoint where compatible with the current shell; component styles use classes/data attributes and semantic tokens. Do not append workbench rules to the user-modified `index.css`.

- [ ] **Step 4: Remove WorkspacePanel and update documentation**

Search for all imports/references first; delete only after no supported path relies on it. Document “资料与证据 > 本地资料” and the fact that `/api/files` remains a compatibility capability.

- [ ] **Step 5: Run the complete verification gate**

Run, in order:

```bash
npm run webui:test
npm run webui:build
npm test
npm run check:imports
npm run verify
git diff --check
```

Expected: every command exits 0; test output reports zero failures and no skipped workspace tests.

- [ ] **Step 6: Perform runtime browser verification**

Start the local WebUI using the repository command, open it through the controlled local entry, and verify desktop/narrow navigation, overview, search, candidate details, local files, projection/export, audit, console, and network requests. Do not inspect cookies, nonce, credentials, or local storage secrets.

- [ ] **Step 7: Review ownership and final diff**

Confirm Jobs Panel, Priority Rules, package metadata, generated product guide, and any other pre-existing changes are preserved. Stage only attributable workbench hunks; if clean separation is not possible, leave overlapping files uncommitted and report them explicitly rather than claiming a clean worktree.
