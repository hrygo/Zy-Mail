# Human Compose with Unified Design Tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved ISS-040 human Compose capability as a first-class human-writing lane, using the product's existing design-token and button system throughout the new WebUI surface.

**Architecture:** Keep human Compose Sessions independent from `mail_drafts` and approval tokens. Persist editable content in `human_compose_sessions`, opaque staged files in `human_compose_attachments`, durable send attempts in `human_compose_send_attempts` plus append-only events, and the latest send identity for refresh-safe re-verification. The WebUI routes will enforce the existing local-session/same-origin boundary. A dedicated send service will validate the saved version, recipient policy, and sanitized body, then reuse `ApiSession.sendMail` (without `replyTo`), `send-attachments`, `verifySentDelivery`, and `persistObservedSentMessage`. The React editor will expose a `compose` view with autosave, optimistic version handling, opaque attachment IDs, and direct-send status states; its layout will use `tokens.css`, existing `.btn` variants, and a focused compose stylesheet with no component-local visual constants.

**Implementation status:** Complete. ISS-040A and ISS-040B are resolved after the project gates passed; the browser smoke step was not run because no real Coremail delivery is performed by verification.

**Tech Stack:** Node.js ESM, Fastify 5, SQLite migrations, `parse5`, React 19, TypeScript, Vitest/jsdom, Node built-in test runner, Vite.

**Spec:** Approved ISS-040 parent design and split issues ISS-040A/ISS-040B in `issues/2026-09-12/040-compose-new-mail-feature.md`, `040a-human-compose-session.md`, and `040b-human-compose-send.md`.

## Global Constraints

- Human Compose must never call `createMailDraft`, create `mail_draft_revisions`, consume an `approval_token`, or spawn the send CLI.
- New-message sends must call `ApiSession.sendMail` without `replyTo`; existing reply/forward behavior and tests remain unchanged.
- Every state-changing route keeps local host/session, same-origin, `x-zymail-ui`, and no-store protections; binary attachment upload gets an equivalent guard without weakening the JSON guard for other routes.
- Server validation is authoritative: reject malformed recipients, cross-field duplicates, control characters, empty subject/body at send time, invalid versions, and over-limit attachments.
- Persist sanitized HTML and derive plain text with `htmlToText`; never persist or return local filesystem paths, credentials, session IDs, approval tokens, or internal resource IDs.
- Reuse existing 25 MB attachment limits, staging, verification, and persistence semantics; after Coremail acceptance, failures remain `sent_unverified` and never become an automatic resend.
- Use `var(--space-*)`, `var(--font-*)`, `var(--radius-*)`, `var(--border-*)`, `var(--text-*)`, status tokens, existing `.btn` classes, and token-backed layout values for all new compose UI styling. Add a token only when a value is a genuine product-level compose primitive.
- Preserve the user's existing `Sidebar.tsx` count-removal changes and all unrelated dirty worktree changes. Do not reset, clean, switch branches, stage, or commit.
- Follow TDD: add a focused failing test before each implementation slice, then run the narrow test before expanding verification.

---

### Task 1: Add the human Compose schema and server-side HTML contract

**Files:**
- Modify: `src/db/migrations/definitions.js:382-402,2585-2618`
- Add: `src/services/human-compose-html.js`
- Add: `test/human-compose-migration.test.js`
- Add: `test/human-compose-html.test.js`

**Interfaces:**
- Produces migrations `021-human-compose-sessions` and `022-human-compose-send-identity` with `human_compose_sessions`, `human_compose_attachments`, `human_compose_send_attempts`, and `human_compose_events`.
- Produces `sanitizeHumanComposeHtml(html: string): string`, an allow-list sanitizer using the existing `parse5` dependency.
- Stores body HTML, normalized recipient JSON, optimistic `version`, send state, opaque attachment metadata, and append-only event history; immutable event triggers reject updates/deletes.

- [x] **Step 1: Write failing migration and sanitizer tests.**

  Assert the new migration creates all tables/indexes/triggers, a session row can store only the defined state values, event rows are immutable, and sanitizer removes script/event-handler/unsafe URL/style content while retaining supported formatting and links.

- [x] **Step 2: Run the focused tests and verify they fail.**

  Run: `node --test test/human-compose-migration.test.js test/human-compose-html.test.js`

- [x] **Step 3: Implement migrations `021-human-compose-sessions` and `022-human-compose-send-identity`.**

  Add a fixed immutable checksum entry, append the migration after `020-action-item-audit-durability`, verify required schema objects, and keep all SQL additive/idempotent. Use public ID-shaped text keys (`hc_`, `ha_`, `hs_`, `he_`) without exposing storage paths.

- [x] **Step 4: Implement the `parse5` allow-list sanitizer.**

  Preserve only the finite compose tags and safe attributes needed by the toolbar; unwrap harmless unknown elements, drop blocked elements/comments and unsafe URLs, filter inline CSS to formatting properties, and export the function for service tests.

- [x] **Step 5: Run the focused tests plus migration regression tests.**

  Run: `node --test test/human-compose-migration.test.js test/human-compose-html.test.js test/db-migrations.test.js test/mail-draft-migration.test.js`

---

### Task 2: Implement the independent Compose Session service and routes

**Files:**
- Add: `src/services/human-compose-service.js`
- Add: `src/webui/routes/compose-sessions.js`
- Modify: `src/webui/server.js:7-16,54-90,126-138,287-306`
- Add: `test/human-compose-service.test.js`
- Add: `test/compose-session-routes.test.js`

**Interfaces:**
- Service methods: `createSession`, `getSession`, `listSessions`, `updateSession`, `addAttachment`, `removeAttachment`, `discardSession`, `claimSend`, `finishSend`, `getSendAttempt`, and `attachmentSources`.
- Routes: `GET/POST /api/compose-sessions`, `GET/PATCH /api/compose-sessions/:compose_id`, `POST /api/compose-sessions/:compose_id/attachments`, `POST /api/compose-sessions/:compose_id/attachments/:attachment_id/remove`, and `POST /api/compose-sessions/:compose_id/discard`.
- All public DTOs include `schema_version`, `from`, version/state/content metadata, and opaque attachment IDs only.

- [x] **Step 1: Write failing service tests.**

  Cover blank-session creation, recipient normalization and duplicate rejection, sanitized body persistence, optimistic version conflict, autosave-safe failed state, attachment byte/hash staging, opaque DTOs, discard cleanup, and the guarantee that no `mail_drafts` row is written.

- [x] **Step 2: Run the focused service tests and verify they fail.**

  Run: `node --test test/human-compose-service.test.js`

- [x] **Step 3: Implement normalized session persistence.**

  Use `newPublicId`, `WorkspaceError`, `createIdempotencyStore`, `normalizeRecipientAddress`, `sanitizeHumanComposeHtml`, and `htmlToText`. Permit blank recipients/body while editing, require valid recipients/subject/non-empty text only at send validation, and make every content mutation increment `version` atomically.

- [x] **Step 4: Implement local attachment staging.**

  Accept raw `application/octet-stream` bytes with URL-encoded filename/media type metadata and request/version IDs, enforce the existing 25 MB per-file and aggregate limit, hash bytes, store under a private `paths.data` subdirectory, and return only metadata plus `attachment_id`.

- [x] **Step 5: Write failing route security and CRUD tests.**

  Assert all reads require a valid local host/session, JSON mutations require the existing same-origin headers, binary uploads use the equivalent local guard, unknown fields and unsupported agent/thread fields are rejected, and CRUD responses are `no-store`.

- [x] **Step 6: Implement and register the Fastify route module.**

  Add the binary body parser/body limit, route-local session guard for non-strict test servers, safe error mapping, and service injection points so tests never contact Coremail. Register it alongside, but not inside, `mailDraftRoutes`.

- [x] **Step 7: Run focused route and existing WebUI route tests.**

  Run: `node --test test/human-compose-service.test.js test/compose-session-routes.test.js test/mail-draft-routes.test.js test/webui-server.test.js`

---

### Task 3: Implement the controlled direct-send service

**Files:**
- Add: `src/services/human-compose-send-service.js`
- Modify: `src/webui/routes/compose-sessions.js`
- Modify: `src/webui/server.js:54-90,126-138,292-303`
- Add: `test/human-compose-send.test.js`
- Add: `test/human-compose-send-routes.test.js`

**Interfaces:**
- Service methods: `send({ composeId, expectedVersion, requestId, force })`, `verify({ composeId, sendId })`, and `getSendAttempt({ composeId, sendId })`.
- Routes: `POST /api/compose-sessions/:compose_id/send`, `GET /api/compose-sessions/:compose_id/send/:send_id`, and `POST /api/compose-sessions/:compose_id/send/:send_id/verify`.
- Public outcomes are `sent_verified`, `sent_unverified`, `failed_before_accept`, `blocked`, and `send_in_progress`; responses include `server_accepted`, sent identifiers, verification summary, and the updated session.

- [x] **Step 1: Write failing direct-send tests.**

  Use injected fake `sessionFactory`, policy, clock, and verification functions to cover: no `replyTo`, successful send/readback/persistence, same-request replay, request hash conflict, version conflict, protected recipient block/explicit force path, invalid recipient/body, staged attachment handoff, session-init failure, sent-unverified readback, and no second `sendMail` call while sending.

- [x] **Step 2: Run the focused send tests and verify they fail.**

  Run: `node --test test/human-compose-send.test.js`

- [x] **Step 3: Implement atomic claim and idempotency.**

  Validate the saved session before claiming, use `createIdempotencyStore` with an operation scoped to `compose_id`, insert one `human_compose_send_attempts` row per `compose_id + request_id`, atomically transition to `sending`, and return `send_in_progress` for an active attempt instead of creating another delivery.

- [x] **Step 4: Implement transport, verification, and durable receipt.**

  Call `session.init()` then `session.sendMail({ to, cc, bcc, subject, html, attachments })` without reply fields; stage with `stageAttachmentSources`; call `verifySentDelivery` read-only; persist an observed sent message; reuse attachment materialization when the upload manifest is complete; and map accepted-but-incomplete work to `sent_unverified` with retained materials.

- [x] **Step 5: Implement read-only re-verification.**

  Reuse the saved sent identity and current sanitized body with a fresh injected API session, call only read/verification paths, update the existing attempt/session, and never invoke `sendMail` again.

- [x] **Step 6: Register send routes and run the focused send/route tests.**

  Run: `node --test test/human-compose-send.test.js test/human-compose-send-routes.test.js test/send-verification.test.js test/api-session-send.test.js`

---

### Task 4: Add the tokenized WebUI Compose experience

**Files:**
- Modify: `webui/src/styles/tokens.css`
- Add: `webui/src/styles/compose.css`
- Add: `webui/src/components/ComposeMailView.tsx`
- Add: `webui/src/components/ComposeMailView.test.tsx`
- Modify: `webui/src/workspace/types.ts`
- Modify: `webui/src/workspace/api.ts`
- Modify: `webui/src/main.tsx`

**Interfaces:**
- TypeScript contracts for `HumanComposeSession`, `HumanComposeAttachment`, `HumanComposeSendResult`, `HumanComposeStatus`, and their create/update/send inputs.
- `createWorkspaceApi` methods for session list/create/load/update, binary attachment upload/remove, send, attempt read, verify, and discard.
- `ComposeMailView({ composeId?, api? })` renders recipient chips, subject, limited rich-text toolbar/editor, read-only sender identity, staged attachments, autosave/recovery/version-conflict UI, protected-recipient confirmation, and direct-send progress.

- [x] **Step 1: Write failing component/API/token tests.**

  Assert request payloads never contain `approval_token` or reply targets, binary upload uses opaque IDs, chips parse comma/semicolon/newline input and show duplicate/invalid states, sanitized body is rendered, autosave shows saving/saved/error, version conflicts offer keep-local/load-server, send disables during progress, and new CSS references product tokens plus existing `.btn` variants.

- [x] **Step 2: Run the focused WebUI tests and verify they fail.**

  Run: `npm run webui:test -- webui/src/components/ComposeMailView.test.tsx webui/src/workspace/api.test.ts webui/src/radius-tokens.test.ts`

- [x] **Step 3: Add types and API methods.**

  Keep input/output types explicit, generate `req_` IDs in the client, serialize only the allowed fields, parse binary responses through the existing error envelope, and preserve `credentials: "same-origin"`/`cache: "no-store"`.

- [x] **Step 4: Add only genuine compose tokens and tokenized CSS.**

  Add compose editor minimum height/content max width/active navigation border width only if no existing token fits. Build the layout with token variables, status tokens, focus ring, reduced-motion handling, responsive fields, and existing button classes; do not introduce a parallel button or color system.

- [x] **Step 5: Implement `ComposeMailView`.**

  Recover the last editable `compose_id` from local storage, create a session when needed, debounce explicit versioned saves, keep the editor locked while sending, upload files before send, surface protected-recipient confirmation and `sent_unverified` language, and keep the local path out of all rendered state.

- [x] **Step 6: Run focused component tests, typecheck, and build.**

  Run: `npm run webui:test -- webui/src/components/ComposeMailView.test.tsx webui/src/workspace/api.test.ts`
  Run: `npm run typecheck`
  Run: `npm run webui:build`

---

### Task 5: Wire navigation and perform end-to-end verification

**Files:**
- Modify: `webui/src/workspace/state.ts`
- Modify: `webui/src/components/Sidebar.tsx`
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/components/Sidebar.test.tsx` (add only if the repository has a sidebar test target)
- Modify: `issues/2026-09-12/040a-human-compose-session.md`
- Modify: `issues/2026-09-12/040b-human-compose-send.md`

**Interfaces:**
- Adds `compose` to `PrimaryAppView`, a first-level `写邮件` navigation action, and a single-content App branch rendering `ComposeMailView`.
- Keeps `MailDraftsPanel` isolated as the Agent approval console.

- [x] **Step 1: Write failing navigation tests.**

  Assert `App({ initialView: "compose" })` renders the independent compose surface, the sidebar action changes to compose, and the mail-drafts view still renders `MailDraftsPanel` without importing or calling Compose APIs.

- [x] **Step 2: Implement the minimal navigation wiring.**

  Preserve existing Sidebar user edits, add only the new prop/button and App/state branch, and use the compose surface's tokenized classes.

- [x] **Step 3: Run focused navigation tests and the full WebUI suite.**

  Run: `npm run webui:test -- webui/src/App.test.tsx webui/src/components/ComposeMailView.test.tsx`
  Run: `npm run webui:test`

- [ ] **Step 4: Run a local browser smoke check.** Skipped: verification did not start a live UI or perform a real Coremail delivery; component tests and production build passed.

  Read `scripts/with_server.py --help`, start the existing local WebUI harness, inspect the compose route with Playwright, and verify the editor, chip fields, tokenized layout, focus states, responsive behavior, attachment staging, autosave copy, and send-lock state without sending a real message.

- [x] **Step 5: Run the project gates and inspect the diff.**

  Run: `npm run typecheck`
  Run: `npm run webui:test`
  Run: `npm run webui:build`
  Run: `npm run test:node`
  Run: `git diff --check`
  Run: `git status --short`

- [x] **Step 6: Update issue status only after all acceptance gates pass.**

  Mark ISS-040A and ISS-040B resolved with implementation/test evidence, leave the parent ISS-040 as the product decision record, and do not claim a real Coremail send was performed during verification.
