# WebUI Local Todo Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make WebUI action-item completion local-only while keeping Feishu task completion available to explicit CLI flows.

**Architecture:** The shared action-item service keeps its optional external completion callback for callers that explicitly request synchronization. The WebUI route will opt out of that callback, so its transaction only changes the local SQLite action item; the frontend copy will describe this boundary accurately.

**Tech Stack:** Node.js ESM, Fastify, SQLite, React/TypeScript, Node built-in test runner, Vite.

**Spec:** Approved bounded design in the user request: WebUI completes local todos only; Feishu remains optional and explicit.

## Global Constraints

- Preserve local SQLite as the source of truth for action-item status.
- Do not change the explicit CLI Feishu completion behavior.
- Do not add dependencies, alter the database schema, or perform remote writes during verification.
- Keep same-origin mutation protection and optimistic locking unchanged.

---

### Task 1: Add regression tests for local-only WebUI completion

**Files:**
- Modify: `test/action-item-service.test.js`
- Modify: `test/webui-action-items.test.js`

**Interfaces:**
- Consumes: existing `completeActionItem` options and WebUI completion endpoint.
- Produces: assertions that an explicitly local-only completion does not invoke an external callback and returns no Feishu failure warning.

- [x] **Step 1: Write the failing service test**

  Add a linked pending item, pass `syncLinkedTask: false`, count callback invocations, and assert local `done`, `feishu: "not_attempted"`, and `warning: null`.

- [x] **Step 2: Run the focused service test and verify it fails**

  Run: `node --test test/action-item-service.test.js`

- [x] **Step 3: Update the WebUI route test**

  Remove the injected failing Feishu callback and assert the linked item completes with `feishu: "not_attempted"`, no warning, and local status `done`.

### Task 2: Implement the WebUI local-only boundary

**Files:**
- Modify: `src/services/action-item-service.js:248-331`
- Modify: `src/webui/routes/action-items.js:1-136`
- Modify: `src/webui/server.js:54-63,295`

**Interfaces:**
- Consumes: `completeActionItem(db, id, { completeLinkedTask, version, actor, syncLinkedTask })`.
- Produces: WebUI completion responses with `feishu: "not_attempted"` for linked items and no external process invocation.

- [x] **Step 1: Add the minimal `syncLinkedTask` option**

  Default it to `true` so existing explicit callers retain current behavior. When false, return after the local transaction with `feishu: "not_attempted"` and no warning.

- [x] **Step 2: Remove the WebUI default Feishu callback**

  Delete the route-local `lark-cli` helper and pass `syncLinkedTask: false` from the completion route. Remove the now-unused callback plumbing from `buildWebuiServer` registration.

- [x] **Step 3: Run the focused tests**

  Run: `node --test test/action-item-service.test.js test/webui-action-items.test.js`

### Task 3: Align WebUI copy and verify the complete change

**Files:**
- Modify: `webui/src/components/ActionItemsPanel.tsx:162-166`
- Modify: `webui/src/components/ActionItemsPanel.test.tsx`
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`

**Interfaces:**
- Consumes: the existing `feishu_linked` display field.
- Produces: confirmation text that states WebUI completion is local-only.

- [x] **Step 1: Update the confirmation message**

  Keep the linked indicator, but say that completing in WebUI only updates the local action item and Feishu is handled separately when explicitly requested.

- [x] **Step 2: Run focused Node and WebUI tests**

  Run: `node --test test/action-item-service.test.js test/webui-action-items.test.js`
  Run: `npm run webui:test`

- [x] **Step 3: Build the WebUI**

  Run: `npm run webui:build`

- [x] **Step 4: Run the project verification gate**

  Run: `npm run verify`

- [x] **Step 5: Review the diff and working tree**

  Run: `git diff --check`
  Run: `git status --short`
