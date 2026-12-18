# Controlled Workspace Acceptance Closure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the Release 1 workspace API, WebUI, security, and upgrade-contract gaps without changing existing mail or user-file behavior.

**Architecture:** Preserve the existing SQLite values and legacy routes, while normalizing the public sensitivity name at the workspace boundary. Expose already-existing services through protected, paginated routes and decision-first UI panels. Capability state—not a hard-coded value—controls optional projection activation, with disabled as the safe default.

**Tech Stack:** Node.js ESM, Fastify 5, SQLite, React 19, TypeScript, Vitest, Node test runner.

**Spec:** `docs/specs/design/2026-08-28-controlled-local-knowledge-workspace-design.md`

## Global Constraints

- Retain all existing mail rows, attachments, Obsidian files, cursors, and legacy `/api/files` behavior unchanged.
- Existing stored `sensitive` values remain readable; public workspace DTOs use `confidential` and omitted sensitivity is rejected.
- Workspace mutations require a local session, strict Host, `Origin`, `Sec-Fetch-Site: same-origin`, `Content-Type: application/json`, and `x-zymail-ui: 1`.
- New optional side effects remain disabled unless their per-instance capability is explicitly enabled through its existing gate.
- Collection APIs clamp requested `page_size` to 200 and bind opaque page tokens to filters, sort, generation, and expiry.

---

### Task 1: Close machine API and security contracts

**Files:**

- Modify: `contracts/workspace-api-v1.openapi.json`, `contracts/workspace-domain-v1.schema.json`, `contracts/workspace-projection-v1.schema.json`
- Modify: `src/webui/routes/workspace.js`, `src/workspace/catalog.js`
- Test: `test/workspace-contracts.test.js`, `test/workspace-routes.test.js`, `test/workspace-catalog.test.js`

**Interfaces:**

- Produces protected resource lifecycle, sensitivity-decision, and export endpoints; collection `degraded` is `null` or a structured object; invalid tokens use `INVALID_PAGE_TOKEN`.

- [x] **Step 1: Write focused failing contract and route tests.**

```js
assert.equal((await app.inject({ method: "GET", url: "/api/workspace/projections?page_size=1&page_token=bad", headers })).json().code, "INVALID_PAGE_TOKEN");
assert.equal((await app.inject({ method: "POST", url: lifecycleUrl, headers: { ...headers, "x-zymail-ui": "0" }, payload })).statusCode, 403);
```

- [x] **Step 2: Run the focused tests and verify RED.**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-routes.test.js test/workspace-catalog.test.js`

- [x] **Step 3: Implement minimal public-contract and route changes.**

```js
const pageSize = Math.min(parsePositiveInteger(value), MAX_PAGE_SIZE);
if (request.headers["x-zymail-ui"] !== "1") return sendCode(reply, "SAME_ORIGIN_REQUIRED", "Workspace mutations require a local UI request", 403);
```

- [x] **Step 4: Run focused tests and verify GREEN.**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-routes.test.js test/workspace-catalog.test.js`

### Task 2: Bind projection activation to capability and complete WebUI entry points

**Files:**

- Modify: `src/webui/server.js`, `src/webui/routes/workspace.js`, `src/workspace/projection.js`
- Modify: `webui/src/App.tsx`, `webui/src/components/Sidebar.tsx`, `webui/src/types.ts`
- Create: `webui/src/components/WorkspacePanel.tsx`
- Test: `test/webui-server.test.js`, `test/workspace-routes.test.js`, `webui/src/App.test.tsx`, `webui/src/components/WorkspacePanel.test.tsx`

**Interfaces:**

- Consumes `getWorkspaceCapabilities(db).projection_obsidian`.
- Produces review, knowledge, evidence, projection/export, and audit views without displacing existing mail/files/actions views.

- [x] **Step 1: Write failing capability and UI navigation tests.**

```tsx
expect(screen.getByRole("button", { name: "审阅" })).toBeInTheDocument();
expect(screen.getByRole("button", { name: "知识" })).toBeInTheDocument();
```

- [x] **Step 2: Run focused tests and verify RED.**

Run: `node --test --test-concurrency=1 test/webui-server.test.js test/workspace-routes.test.js && npm run webui:test -- --run webui/src/App.test.tsx`

- [x] **Step 3: Implement capability-controlled service construction and read-first workspace panels.**

```js
const capabilities = getWorkspaceCapabilities(appDb);
const projectionService = createProjectionService({ db: appDb, vaultRoot, enabled: capabilities.projection_obsidian === "enabled" });
```

- [x] **Step 4: Run focused tests and verify GREEN.**

Run: `node --test --test-concurrency=1 test/webui-server.test.js test/workspace-routes.test.js && npm run webui:test -- --run webui/src/App.test.tsx webui/src/components/WorkspacePanel.test.tsx`

### Task 3: Release compatibility, migration safety, and documentation

**Files:**

- Modify: `CHANGELOG.md`, `package.json`, `docs/INSTALL.md`, `docs/specs/design/2026-08-28-controlled-local-knowledge-workspace-design.md`
- Test: `test/release-install-upgrade.test.js`, `test/release-rollback.test.js`, `test/contracts.test.js`

**Interfaces:**

- Produces a backward-compatible minor release with direct upgrade and rollback evidence; no database rewrite is needed solely to translate legacy `sensitive` data.

- [x] **Step 1: Write failing release/compatibility assertions.**

```js
assert.equal(publicResource.sensitivity, "confidential");
assert.equal(db.prepare("SELECT sensitivity FROM workspace_resources WHERE resource_id = ?").get(id).sensitivity, "sensitive");
```

- [x] **Step 2: Run focused tests and verify RED.**

Run: `node --test --test-concurrency=1 test/release-install-upgrade.test.js test/release-rollback.test.js test/contracts.test.js`

- [x] **Step 3: Document upgrade behavior and bump the compatible release version.**

```markdown
- Existing workspace records remain readable; no mail, attachment, or Obsidian content is moved, rewritten, or deleted during upgrade.
```

- [x] **Step 4: Run focused tests and verify GREEN.**

Run: `node --test --test-concurrency=1 test/release-install-upgrade.test.js test/release-rollback.test.js test/contracts.test.js`

### Task 4: Full validation and release handoff

- [x] **Step 1: Run full verification after the final code change.**

Run: `npm test && npm run check:imports && npm run verify && npm audit --omit=dev && git diff --check`

- [x] **Step 2: Verify release artifacts and direct-upgrade evidence.**

Run: `npm run release:verify && git status --short && git diff --check`

- [x] **Step 3: Commit the verified closure in atomic commits.**

```bash
git commit -m "fix: close controlled workspace acceptance gaps"
git commit -m "docs: document compatible workspace release"
```
