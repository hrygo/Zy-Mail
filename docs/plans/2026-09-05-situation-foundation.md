# Situation Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a local, versioned Situation domain that lets a human or external Agent persist and safely update work requiring attention across one or more emails and threads.

**Architecture:** A new additive SQLite migration owns Situation tables, immutable history, and audit-event compatibility. A focused domain service owns validation, status transitions, links, optimistic versioning, idempotency, and read-only list/get/history operations. It deliberately has no CLI, HTTP route, or WebUI in this plan so the durable contract is proven before adapters are added.

**Tech Stack:** Node ESM, built-in `node:test`, SQLite through the existing driver, existing Workspace IDs, idempotency store, and audit service.

**Spec:** `docs/specs/design/2026-09-05-mail-office-knowledge-proposal.md`; `docs/specs/design/2026-09-05-agent-data-plane-design.md`

## Global Constraints

- This is a single-user local application; do not add accounts, ACLs, tokens, remote services, or external Agent runtime code.
- All tests use in-memory SQLite or a temporary test database; never open the user database, access Coremail, send mail, or modify cursor/read state.
- Preserve every existing migration ID, checksum, table, trigger, and row. Add one ordered migration after `013-contact-bindings` and give it a new immutable checksum.
- Situation priority uses the existing `P0`, `P1`, `P2` vocabulary; `P1` is the default.
- Situation status is exactly `active`, `waiting`, `snoozed`, `completed`, or `ignored`.
- `waiting` requires a nonblank `waiting_on`; `snoozed` requires an ISO-8601 timestamp with an explicit `Z` or numeric offset in `next_follow_up_at`; a supplied `deadline_at` uses the same timestamp rule.
- A thread may be linked to more than one Situation. Only a duplicate `(situation_id, thread_id)` or `(situation_id, email_id)` link is rejected; no subject- or similarity-based automatic merging is allowed.
- Every mutable service operation requires a public `req_` request ID and actor. Updates additionally require `expected_version`; replay returns the original response and a reused request ID with different input is rejected.
- Reading a Situation, history, or list must not alter Situation state, status history, mail rows, action items, or pipeline cursors.

---

## File map

| File | Responsibility |
|---|---|
| `src/db/migrations/definitions.js` | Add the Situation schema migration, immutable history triggers, permitted audit event types, and verification. |
| `src/db/migrations/supported-upgrade-sources.json` | Advance the declared Workspace schema boundary without changing supported source compatibility. |
| `test/workspace-migration.test.js` | Prove migration ordering, data preservation, table/trigger creation, and old audit-event preservation. |
| `test/workspace-control-integration.test.js` | Prove the public migration summary reports the new Workspace schema boundary. |
| `src/workspace/situations.js` | Implement the deterministic Situation domain service. |
| `test/workspace-situations.test.js` | Test domain state, validation, idempotency, optimistic concurrency, linking, and side-effect boundaries. |

### Task 1: Add the additive Situation schema migration

**Files:**
- Modify: `src/db/migrations/definitions.js`
- Modify: `src/db/migrations/supported-upgrade-sources.json`
- Modify: `test/workspace-migration.test.js`
- Modify: `test/workspace-control-integration.test.js`

**Interfaces:**
- Consumes: existing ordered `migrationDefinitions()`, `runMigrations()`, `emails(id)`, `workspace_events`, and `schema_migrations` behavior.
- Produces: migration `014-agent-situations` with tables `situations`, `situation_emails`, `situation_threads`, and `situation_status_history`.

- [ ] **Step 1: Write the failing migration tests**

```js
test("Situation migration preserves old Workspace rows and creates immutable Situation history", () => {
  const db = createDatabase(":memory:");
  const before = migrationDefinitions().filter((definition) => definition.id !== "014-agent-situations");
  runMigrations(db, { definitions: before, appVersion: "2.0.0" });
  db.prepare("INSERT INTO workspace_events (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at) VALUES (?, 'source_registered', 'source', ?, ?, '{}', 'system', ?)")
    .run("evt_aaaaaaaaaaaaaaaaaaaaaaaaaa", "src_aaaaaaaaaaaaaaaaaaaaaaaaaa", `sha256:${"a".repeat(64)}`, "2026-09-05T00:00:00.000Z");

  const result = runMigrations(db, { appVersion: "2.0.0" });
  assert.deepEqual(result.applied_ids, ["014-agent-situations"]);
  for (const table of ["situations", "situation_emails", "situation_threads", "situation_status_history"]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).count, 1);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_events WHERE event_id = ?").get("evt_aaaaaaaaaaaaaaaaaaaaaaaaaa").count, 1);
  db.prepare("INSERT INTO situations (situation_id, version, title, description, priority, status, created_at, updated_at) VALUES ('sit_aaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'test', '', 'P1', 'active', ?, ?)")
    .run("2026-09-05T00:00:00.000Z", "2026-09-05T00:00:00.000Z");
  db.prepare("INSERT INTO situation_status_history (history_id, situation_id, version, previous_status, next_status, actor, created_at) VALUES ('sih_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'sit_aaaaaaaaaaaaaaaaaaaaaaaaaa', 1, NULL, 'active', 'system', ?)")
    .run("2026-09-05T00:00:00.000Z");
  assert.throws(() => db.prepare("UPDATE situation_status_history SET actor = 'changed' WHERE history_id = 'sih_aaaaaaaaaaaaaaaaaaaaaaaaaa'").run());
  db.close();
});
```

- [ ] **Step 2: Run the migration test and confirm RED**

Run: `node --test test/workspace-migration.test.js`

Expected: FAIL because migration `014-agent-situations` and its tables/triggers do not exist.

- [ ] **Step 3: Implement the additive migration**

Add an immutable checksum and an ordered definition after `013-contact-bindings`. The migration must create:

```sql
CREATE TABLE situations (
  situation_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK(version >= 1),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL CHECK(priority IN ('P0','P1','P2')),
  status TEXT NOT NULL CHECK(status IN ('active','waiting','snoozed','completed','ignored')),
  deadline_at TEXT,
  next_follow_up_at TEXT,
  waiting_on TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(status <> 'waiting' OR (waiting_on IS NOT NULL AND length(trim(waiting_on)) > 0)),
  CHECK(status <> 'snoozed' OR next_follow_up_at IS NOT NULL)
);
CREATE TABLE situation_emails (
  situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
  email_id INTEGER NOT NULL REFERENCES emails(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (situation_id, email_id)
);
CREATE TABLE situation_threads (
  situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (situation_id, thread_id)
);
CREATE TABLE situation_status_history (
  history_id TEXT PRIMARY KEY,
  situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  previous_status TEXT,
  next_status TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
```

Add indexes for active/list ordering and reverse email/thread lookup. Add `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort mutations to `situation_status_history`. Preserve `workspace_events` rows while extending its allowed `event_type` set with `situation_created` and `situation_updated`, then restore its immutable triggers. Its verifier must reject a missing table, index, or immutable trigger. Change only `current_schema` and `workspace_schema` in `supported-upgrade-sources.json` to `014-agent-situations`; retain every existing direct-upgrade and artifact compatibility record. Update the migration-summary assertion in `test/workspace-control-integration.test.js` to the same value.

- [ ] **Step 4: Run migration regression tests and confirm GREEN**

Run: `node --test test/workspace-migration.test.js test/db-migrations.test.js`

Expected: PASS, including historical migration preservation and the new table/trigger assertions.

- [ ] **Step 5: Commit the migration increment**

```bash
git add src/db/migrations/definitions.js src/db/migrations/supported-upgrade-sources.json test/workspace-migration.test.js test/workspace-control-integration.test.js
git commit -m "feat: add versioned Situation schema"
```

### Task 2: Create and read Situations through one deterministic service

**Files:**
- Create: `src/workspace/situations.js`
- Create: `test/workspace-situations.test.js`

**Interfaces:**
- Consumes: schema from Task 1; `createIdempotencyStore({db, clock})`; `createAuditService({db, clock})`; `assertPublicId` and `newPublicId` from `src/workspace/ids.js`.
- Produces: `createSituationService({ db, audit, idempotencyStore?, clock? })`, exposing `create(input)`, `get(situationId)`, `list(filters?)`, and `listHistory(situationId)`.

- [ ] **Step 1: Write failing service tests for creation, safe readback, and idempotency**

```js
const requestId = newPublicId("req");
const created = await service.create({
  request_id: requestId,
  actor: "external_agent",
  title: "确认预算方案",
  description: "等待财务确认后回复邮件。",
  email_ids: [email.id],
  thread_ids: ["thread-budget"],
});
assert.equal(created.situation.priority, "P1");
assert.equal(created.situation.status, "active");
assert.equal((await service.create({ ...sameInput, request_id: requestId })).situation.situation_id, created.situation.situation_id);
assert.throws(() => service.get("not-a-situation"), { code: "SITUATION_ID_INVALID" });
```

Also record the row counts for `emails`, `action_items`, `pipeline_cursors`, and `situation_status_history` before `get()`/`list()`/`listHistory()` and assert the read calls do not change them.

- [ ] **Step 2: Run the focused service test and confirm RED**

Run: `node --test test/workspace-situations.test.js`

Expected: FAIL because `src/workspace/situations.js` does not exist.

- [ ] **Step 3: Implement creation and readback**

Define `createSituationService` with these public DTO rules:

```js
create({
  request_id, actor, title, description = "", priority = "P1", status = "active",
  deadline_at = null, next_follow_up_at = null, waiting_on = null,
  email_ids = [], thread_ids = [], reason = null,
})
```

Validate bounded trimmed strings, unique positive integer `email_ids`, nonempty unique `thread_ids`, valid `P0/P1/P2` priorities, and referenced email existence. Require `waiting_on` for `waiting` and an explicitly-offset `next_follow_up_at` for `snoozed`. Start an idempotency operation named `situation_create` using a canonical request hash. In one transaction, insert the Situation, links, first history row with `previous_status: null`, the audit event, and the completed idempotency response. Return the persisted Situation DTO, links, history event, `request_id`, version, and audit event ID.

`get`, `list`, and `listHistory` return persisted DTOs sorted deterministically, validate `sit_` IDs, and never write. List filters may be `status`, `priority`, and cursor-style `after`; reject invalid filters instead of silently widening queries.

- [ ] **Step 4: Run focused tests and confirm GREEN**

Run: `node --test test/workspace-situations.test.js`

Expected: PASS for create/read/idempotency, invalid input, missing email, duplicate input-link rejection, and zero write side effects from reads.

- [ ] **Step 5: Commit the create/read increment**

```bash
git add src/workspace/situations.js test/workspace-situations.test.js
git commit -m "feat: create and read local Situations"
```

### Task 3: Add versioned updates, status history, and explicit links

**Files:**
- Modify: `src/workspace/situations.js`
- Modify: `test/workspace-situations.test.js`

**Interfaces:**
- Consumes: Task 2 service and schema.
- Produces: `update(situationId, input)`, `attachEmail(situationId, input)`, and `attachThread(situationId, input)` methods on the same service.

- [ ] **Step 1: Write failing transition, concurrency, and link tests**

```js
const changed = await service.update(created.situation.situation_id, {
  request_id: newPublicId("req"), actor: "local_user", expected_version: 1,
  status: "waiting", waiting_on: "财务负责人", reason: "等待预算确认",
});
assert.equal(changed.situation.version, 2);
assert.equal(changed.situation.status, "waiting");
await assert.rejects(
  () => service.update(created.situation.situation_id, {
    request_id: newPublicId("req"), actor: "external_agent", expected_version: 1, title: "过期更新",
  }),
  (error) => error.code === "VERSION_CONFLICT",
);
await service.attachThread(created.situation.situation_id, {
  request_id: newPublicId("req"), actor: "external_agent", expected_version: 2, thread_id: "thread-followup",
});
```

Cover: waiting/snoozed requirements, completed/ignored leaving a deterministic history entry, request replay versus request-hash conflict, duplicate link rejection, a second Situation using the same thread, and direct SQL update/delete rejection for history rows.

- [ ] **Step 2: Run the focused service test and confirm RED**

Run: `node --test test/workspace-situations.test.js`

Expected: FAIL because update and explicit link methods do not exist.

- [ ] **Step 3: Implement versioned mutation methods**

Use this update shape:

```js
update(situationId, {
  request_id, actor, expected_version,
  title, description, priority, status,
  deadline_at, next_follow_up_at, waiting_on, reason = null,
})
```

Only supplied fields change. Validate the resulting full state before writing. Use a `situation_update` idempotency operation whose hash includes the Situation ID and expected version. In one transaction, verify the current version, update the row with `version = version + 1`, insert exactly one history record only when status changes, record `situation_updated`, and complete the idempotency response. `attachEmail` and `attachThread` have their own idempotency operation names, require the current `expected_version`, increment the Situation version, insert one explicit link, and record audit history. A duplicate link is a stable conflict; it must not turn into an implicit success. Neither method may make a semantic conclusion, change mail data, or derive a new Situation from a thread.

- [ ] **Step 4: Run focused and migration regression tests and confirm GREEN**

Run: `node --test test/workspace-situations.test.js test/workspace-migration.test.js`

Expected: PASS for state transitions, stale versions, replay, conflict, multi-Situation thread links, immutable history, and schema preservation.

- [ ] **Step 5: Commit the mutation increment**

```bash
git add src/workspace/situations.js test/workspace-situations.test.js
git commit -m "feat: version Situation updates and links"
```

## Completion checks

- [ ] `node --test test/workspace-migration.test.js test/db-migrations.test.js test/workspace-situations.test.js` passes.
- [ ] `node --check src/workspace/situations.js` passes.
- [ ] `git diff --check` passes.
- [ ] No CLI, HTTP, WebUI, Coremail, user database, cursor, action-item, or mail-row behavior changes in this foundation plan.
- [ ] The following plan owns the adapters: `agent situation` CLI, `/api/situations`, deterministic `/api/today?as_of&timezone`, and WebUI Today interaction.
