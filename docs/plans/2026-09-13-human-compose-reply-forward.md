# Human Reply and Forward Compose Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Zy-Mail human reply/forward from the Agent draft approval path into the existing human Compose Session, while adding tokenized contact search and safe recipient carry-over.

**Architecture:** Extend `human_compose_sessions` with an immutable compose intent and server-resolved source binding. A focused `HumanComposeView` handles new/reply/forward modes; `RecipientPicker` and a participant selector handle local contact search and explicit carry-over. The send service reuses Coremail's exact threaded `replyTo` initialization and existing readback/settling logic, without importing draft state or approval semantics.

**Tech Stack:** Node.js ESM, Fastify 5, SQLite migrations, React 19, TypeScript, Vitest/jsdom, Node built-in test runner, Vite, existing `parse5` and Coremail `ApiSession`.

**Spec:** `docs/specs/design/2026-09-13-human-compose-reply-forward-design.md`

## Global Constraints

- Human reply/forward must never call `createMailDraft`, create `mail_draft_revisions`, consume an `approval_token`, or spawn the send CLI.
- The browser sends only `source_email_id`; the server owns `reply_to_api_mid` and the target RFC Message-ID snapshot.
- Coremail thread sends use `ApiSession.sendMail({ ..., replyTo })`; the source target is re-read and identity-checked before delivery.
- To/Cc/Bcc are canonical bare addresses at the transport boundary; contact names are presentation metadata only.
- Reply defaults are sender-only; reply-all and forward participant carry-over are explicit, reviewable, removable actions.
- All state-changing routes preserve LocalSession, local host, same-origin, `x-zymail-ui`, no-store, version checks, and idempotency.
- All new compose UI styling uses existing product tokens and `.btn` variants; no new hard-coded visual system.
- Preserve all existing user changes in the dirty worktree; do not reset, clean, switch branches, stage, or commit.
- Follow TDD: write a focused failing test, run it red, implement the smallest change, run it green, then refactor.

---

### Task 1: Add the intent model and server-side target/recipient seed helpers

**Files:**
- Create: `src/services/human-compose-intent.js`
- Test: `test/human-compose-intent.test.js`
- Modify: `src/services/human-compose-service.js`

**Interfaces:**
- `buildHumanComposeIntent(db, { mode, replyScope, sourceEmailId, senderEmail })` returns `{ mode, replyScope, sourceEmailId, replyToApiMid, replyTargetRfcMessageId, source, initialContent }`.
- `parseStoredRecipientList(value)` returns display strings from a JSON-array DB field or a comma-separated fallback.
- `normalizeHumanComposeMode(value)` and `normalizeReplyScope(value, mode)` reject unsupported combinations with `WorkspaceError`.
- `buildReplySubject(subject)` and `buildForwardSubject(subject)` strip existing reply/forward prefixes before adding exactly one prefix.

- [x] **Step 1: Write failing unit tests.**

  Cover sender-only reply, reply-all exclusion of the configured sender and duplicates, outbound continuation, forward with empty recipients, exact subject prefixes, missing source rows, missing `api_mid`, and unsupported `reply_scope` on forward.

- [x] **Step 2: Run the focused test.**

  Run: `node --test test/human-compose-intent.test.js`

  Expected: FAIL because the intent module and service integration do not exist.

- [x] **Step 3: Implement pure target and seed logic.**

  Read only the source email row and its stored To/Cc lists. Use `displayThreadSubject` and `normalizeRecipientAddress`. For inbound reply-all, seed To from `from_addr` and Cc from original To/Cc; for outbound continuation, seed To/Cc from the original message. Remove the configured sender and all cross-field duplicates while preserving source order.

- [x] **Step 4: Run the focused test.**

  Run: `node --test test/human-compose-intent.test.js`

  Expected: PASS with explicit seed arrays and target snapshot fields.

- [x] **Step 5: Refactor only after green.**

  Keep database access in the intent resolver and pure list/prefix operations independently testable. Do not move any draft logic into the new module.

### Task 2: Extend the Compose Session schema, service, DTO, and routes

**Files:**
- Modify: `src/db/migrations/definitions.js`
- Modify: `test/db-migrations.test.js`
- Modify: `src/services/human-compose-service.js`
- Modify: `src/webui/routes/compose-sessions.js`
- Modify: `src/webui/server.js`
- Modify: `webui/src/workspace/types.ts`
- Modify: `webui/src/workspace/api.ts`
- Modify: `contracts/workspace-api-v1.openapi.json`
- Test: `test/human-compose-intent-migration.test.js`
- Test: `test/compose-session-routes.test.js`

**Interfaces:**
- `POST /api/compose-sessions` accepts optional `mode`, `reply_scope`, and `source_email_id`.
- `PATCH /api/compose-sessions/:compose_id` continues to accept content fields only.
- `HumanComposeSession.intent` exposes safe mode, scope, and source participants but never raw `api_mid` or filesystem paths.
- `HumanComposeCreateInput` adds `mode`, `reply_scope`, and `source_email_id`; `HumanComposeUpdateInput` does not.

- [x] **Step 1: Add failing migration and route tests.**

  Assert migration 023 adds the six intent columns and checks, reply session creation seeds subject/recipients, forward creation has empty recipients, returned DTO hides `reply_to_api_mid`, and PATCH rejects `mode`, `reply_scope`, `source_email_id`, and raw `reply_to_api_mid`.

- [x] **Step 2: Run the focused tests.**

  Run: `node --test test/human-compose-intent-migration.test.js test/compose-session-routes.test.js`

  Expected: FAIL because migration 023 and the intent-aware create path do not exist.

- [x] **Step 3: Implement additive migration and fixed checksum.**

  Add `compose_mode`, `reply_scope`, `source_email_id`, `reply_to_api_mid`, `reply_target_rfc_message_id`, and `target_snapshot_json` with SQLite checks. Append the definition after migration 022, update the fixed checksum map and migration regression expectations, and make verification report every missing column.

- [x] **Step 4: Implement service create and safe DTO.**

  Extend the allow-list for create only, resolve the source row through `buildHumanComposeIntent`, persist the locked internal target and safe snapshot, seed content, and add `intent` to `sessionDto`. Include mode, scope, subject, display participants, date, and attachment count; omit Coremail IDs and paths.

- [x] **Step 5: Extend TypeScript API contracts and OpenAPI.**

  Keep existing string recipient arrays backward compatible. Add typed intent/source/candidate fields and serialize only the new create fields. Add a paginated `GET /api/contacts` contract placeholder only after its route is implemented in Task 3.

- [x] **Step 6: Run focused migration and route tests.**

  Run: `node --test test/human-compose-intent.test.js test/human-compose-intent-migration.test.js test/compose-session-routes.test.js test/db-migrations.test.js`

  Expected: PASS with old new-mail session tests unchanged.

### Task 3: Add local contact search and participant selection contracts

**Files:**
- Create: `src/webui/routes/contacts.js`
- Modify: `src/webui/server.js`
- Modify: `src/services/contact-directory.js`
- Modify: `webui/src/workspace/types.ts`
- Modify: `webui/src/workspace/api.ts`
- Test: `test/contact-routes.test.js`

**Interfaces:**
- `GET /api/contacts?query=<text>&limit=<1..20>` returns `{ schema_version: 1, candidates, total, request_id }`.
- Candidate shape is `{ name, email, source, duty?, dept? }`.
- `WorkspaceApi.contacts(query, signal?)` preserves `credentials: same-origin` and `cache: no-store`.

- [x] **Step 1: Write failing route tests.**

  Cover local-session and host checks, unknown query fields, control-character/length validation, limit clamping, OAB/history/entity result merging, deduplication, and no request to Coremail.

- [x] **Step 2: Run the route test.**

  Run: `node --test test/contact-routes.test.js`

  Expected: FAIL because the route is not registered.

- [x] **Step 3: Implement the read-only route.**

  Use the existing local contact search service, require the same local session boundary as Compose routes, bound query and result size, return a stable no-store envelope, and avoid exposing unrelated email bodies.

- [x] **Step 4: Implement the client method and contract types.**

  Add `ContactCandidate` and `ContactSearchResponse`, serialize `query` and `limit`, and parse the existing error envelope through `WorkspaceApiError`.

- [x] **Step 5: Run focused contact and route tests.**

  Run: `node --test test/contact-routes.test.js test/compose-session-routes.test.js`

  Expected: PASS.

### Task 4: Move human send service onto the bound reply/forward transport

**Files:**
- Modify: `src/services/human-compose-send-service.js`
- Modify: `src/services/send-verification.js` only if a shared helper is required
- Test: `test/human-compose-send.test.js`
- Test: `test/human-compose-send-routes.test.js`

**Interfaces:**
- `send({ composeId, expectedVersion, requestId, force })` remains the public service method; it derives `replyTo` and target identity only from the persisted session.
- `verify({ composeId, sendId })` reuses the persisted target binding and never calls `sendMail`.

- [x] **Step 1: Write failing send tests.**

  Cover reply/forward `sendMail` options with exact `replyTo`, target `readMessage` before deliver, target identity mismatch blocking, `verifySentDelivery` receiving `replyTo` and `targetMessage`, accepted-send settling of the exact original email, sent-unverified reverify, idempotent replay, and no draft service calls.

- [x] **Step 2: Run the focused test.**

  Run: `node --test test/human-compose-send.test.js`

  Expected: FAIL because the current service always sends a new message and passes `replyTo: null` to verification.

- [x] **Step 3: Implement pre-send target validation.**

  After the session/version/policy checks and before staging or deliver, read the locked `reply_to_api_mid`. Require a target message and compare its RFC Message-ID with the stored snapshot when present. Map failures to safe Compose errors and do not claim a send attempt for an invalid target.

- [x] **Step 4: Implement mode-aware transport and verification.**

  Add `replyTo` only for `reply` and `forward`, call `verifyDelivery` with the target, pass `markReplyTarget: true`, and preserve new-mail behavior exactly. Reuse existing attachment staging and Coremail `ApiSession.sendMail` rather than copying draft delivery code.

- [x] **Step 5: Implement safe re-verification.**

  For a sent-unverified reply/forward, re-read the persisted target, pass it to `verifyDelivery`, persist observed sent content, and settle only after accepted verification. Never call `sendMail` from `verify`.

- [x] **Step 6: Run focused send and regression tests.**

  Run: `node --test test/human-compose-send.test.js test/human-compose-send-routes.test.js test/mail-draft-delivery.test.js test/send-verification.test.js test/api-session-send.test.js`

  Expected: PASS, including unchanged Agent draft reply/forward tests.

### Task 5: Build the shared tokenized recipient picker and unified Compose UX

**Files:**
- Create: `webui/src/components/RecipientPicker.tsx`
- Create: `webui/src/components/ComposeParticipantPicker.tsx`
- Modify: `webui/src/components/ComposeMailView.tsx`
- Modify: `webui/src/styles/compose.css`
- Modify: `webui/src/styles/tokens.css`
- Modify: `webui/src/workspace/types.ts`
- Test: `webui/src/components/RecipientPicker.test.tsx`
- Test: `webui/src/components/ComposeMailView.test.tsx`
- Test: `webui/src/compose-tokens.test.ts`

**Interfaces:**
- `RecipientPicker({ field, values, disabled, searchContacts, onAdd, onRemove })` owns input parsing, debounce, candidate popover, keyboard navigation, and ARIA state.
- `ComposeParticipantPicker({ source, selected, disabled, onAdd })` returns explicit `{ email, field }` additions.
- `ComposeMailView({ composeId?, intent?, api?, onViewSent? })` creates the requested human session and renders all three modes.

- [x] **Step 1: Write failing component tests.**

  Cover contact search after a debounce, keyboard selection, manual address fallback, duplicate prevention, invalid input, ARIA attributes, reply-all auto Cc visibility, forward participant multi-select, context summary, and the absence of `createMailDraft`, `approval_token`, and raw reply targets in client payloads.

- [x] **Step 2: Run focused WebUI tests.**

  Run: `npm run webui:test -- webui/src/components/RecipientPicker.test.tsx webui/src/components/ComposeMailView.test.tsx webui/src/compose-tokens.test.ts`

  Expected: FAIL because the picker, participant selector, and intent props do not exist.

- [x] **Step 3: Implement `RecipientPicker` and participant selection.**

  Reuse the current normalization and delimiter rules, add a 200ms abortable search, show local candidate metadata, maintain active option by keyboard, and keep manual email entry available when no candidate matches. Use controlled chip values and never put contact source text into the transport array.

- [x] **Step 4: Extend `ComposeMailView` to create/load intent sessions.**

  Add `intent` props and per-intent recovery keys. For targeted sessions do not restore an unrelated latest new-mail session. Render source context, reply scope state, participant carry-over, inherited reference summary, and mode-specific copy while retaining autosave/version conflict/send-unverified behavior.

- [x] **Step 5: Add token-backed CSS.**

  Use existing spacing, typography, borders, colors, radii, focus ring, status and button tokens. Add only `--compose-recipient-popover-max-height`, `--compose-context-*`, and `--compose-source-chip-*` if existing semantic tokens cannot express them. Add responsive full-width candidate list and reduced-motion behavior.

- [x] **Step 6: Run focused component tests, typecheck, and build.**

  Run: `npm run webui:test -- webui/src/components/RecipientPicker.test.tsx webui/src/components/ComposeMailView.test.tsx webui/src/compose-tokens.test.ts`
  Run: `npm run typecheck`
  Run: `npm run webui:build`

  Expected: PASS with no new hard-coded compose colors, radii, or shadow values.

### Task 6: Rewire every human reply/forward entry and update issue records

**Files:**
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/ThreadDetail.tsx`
- Modify: `webui/src/components/ThreadTimeline.tsx`
- Modify: `webui/src/components/TodayPanel.tsx`
- Modify: `webui/src/components/TodayWorkDetail.tsx`
- Modify: `webui/src/components/TodayWorkList.tsx` only if required by callback typing
- Modify: `webui/src/App.test.tsx`
- Modify: `webui/src/components/MailDetail.test.tsx`
- Modify: `webui/src/components/ThreadDetail.test.tsx`
- Modify: `webui/src/components/TodayWorkDetail.test.tsx`
- Modify: `webui/src/components/TodayReplyComposer.test.tsx` only to remove obsolete human-path assertions
- Create: `issues/2026-09-12/040c-human-compose-reply-forward.md`
- Modify: `issues/2026-09-12/040-compose-new-mail-feature.md`
- Modify: `issues/2026-09-11/033-no-reply-entry-in-reader-view.md`
- Modify: `issues/INDEX.md`

**Interfaces:**
- App exposes one `openHumanCompose({ mode, sourceEmailId, replyScope? })` callback to Today, mail detail, thread detail, and timeline actions.
- `MailDetail` and `ThreadDetail` no longer use `TodayReplyComposer` for human reply/forward.
- `MailDraftsPanel` remains independent and continues to use Agent draft APIs only.

- [x] **Step 1: Write failing navigation tests.**

  Assert every existing reply/forward action invokes the human Compose launch callback, targeted Compose creates a `reply` or `forward` session, and no UI path calls `createMailDraft` or renders approval copy.

- [x] **Step 2: Run focused navigation tests.**

  Run: `npm run webui:test -- webui/src/App.test.tsx webui/src/components/MailDetail.test.tsx webui/src/components/ThreadDetail.test.tsx webui/src/components/TodayWorkDetail.test.tsx`

  Expected: FAIL while existing components still mount `TodayReplyComposer`.

- [x] **Step 3: Implement one App-level launch state.**

  Add a discriminated compose launch state and stable key. New mail uses `mode=new`; targeted entries preserve source ID and scope. Pass the launch to `ComposeMailView` and keep mail list/thread selection intact for the back path.

- [x] **Step 4: Rewire detail, timeline, and Today callbacks.**

  Replace old draft callbacks and inline composer mounting with the App-level human launch callback. Preserve read/triage refresh behavior after the human send result and keep Agent prompt actions unchanged.

- [x] **Step 5: Add ISS-040C and amend historical records.**

  Record implementation scope, tests, and the fact that no real Coremail delivery was performed. Mark the old ISS-033 draft orchestration as superseded by 040C without deleting its historical symptom and entry tests. Keep 040A/B resolution language accurate for the existing human new-mail foundation.

- [x] **Step 6: Run focused navigation and complete WebUI suite.**

  Run: `npm run webui:test -- webui/src/App.test.tsx webui/src/components/MailDetail.test.tsx webui/src/components/ThreadDetail.test.tsx webui/src/components/TodayWorkDetail.test.tsx`
  Run: `npm run webui:test`

  Expected: PASS with no remaining production import/use of `TodayReplyComposer` for human reply/forward.

### Task 7: Full verification and diff review

**Files:**
- No new production files; inspect all touched files and issue records.

- [x] **Step 1: Run the complete project gates after the final code change.**

  Run: `npm run typecheck`
  Run: `npm run webui:test`
  Run: `npm run webui:build`
  Run: `npm run test:node`
  Run: `git diff --check`

- [x] **Step 2: Verify the no-draft invariant.**

  Run: `rg -n "createMailDraft|previewMailDraft|approval_token|TodayReplyComposer" src webui/src` and inspect every remaining match. Expected remaining matches are Agent draft code/tests and the retired compatibility test only; no human Compose production path may reference them.

- [x] **Step 3: Verify target and token invariants.**

  Run: `rg -n "reply_to_api_mid|reply_target_rfc_message_id|api_mid|#[0-9a-fA-F]{3,8}|rgba?\(|border-radius|box-shadow" src/services/human-compose* src/webui/routes/compose-sessions.js webui/src/components/ComposeMailView.tsx webui/src/components/RecipientPicker.tsx webui/src/styles/compose.css` and manually classify each match as server-internal target handling or existing token-backed code.

- [x] **Step 4: Inspect the final worktree.**

  Run: `git status --short`

  Confirm existing user changes remain present, no generated build output or credentials were added, and no real Coremail send was attempted. Report any browser smoke gap explicitly.
