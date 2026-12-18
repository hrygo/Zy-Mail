# Contact Name Binding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an explicit, local SQLite-backed name-to-email preference so duplicate-name contacts require one user choice once and use that choice by default afterward.

**Architecture:** Extract local contact candidate lookup into a shared service, add a checksum-protected `013-contact-bindings` migration, and keep user bindings separate from synchronized OAB/entities data. Extend `query contacts` with a deterministic resolution result and add a local-only `contacts` command family for bind/list/unbind; Agent rules consume the resolution but `send` continues to receive explicit addresses and enforce its existing approval flow.

**Tech Stack:** Node.js ESM, SQLite via the existing database driver, Node built-in test runner, generated command catalog/reference, Markdown Agent skill.

**Spec:** `docs/specs/design/2026-09-02-contact-name-binding-design.md`

## Global Constraints

- Keep user-confirmed bindings in SQLite; never fall back to `contacts.json` as a preference store.
- First-time duplicate names must return `binding_required` and no default address.
- Explicit email or explicitly selected alternate candidate overrides the binding for one request without changing it.
- Existing `send` approval-token, protected-recipient, thread-reply, and post-send verification gates remain unchanged.
- Binding writes are local-only and must not access Coremail, Feishu, Obsidian, or email sending.
- Preserve existing uncommitted user changes; stage only files belonging to this feature in each commit.

---

### Task 1: Add the binding data model and resolution service

**Files:**
- Create: `src/services/contact-bindings.js`
- Modify: `src/db/migrations/definitions.js`
- Test: `test/contact-bindings.test.js`
- Modify: `test/db-migrations.test.js`

**Interfaces:**
- Produces `normalizeContactName(name)`, `getContactBinding(db, name)`, `listContactBindings(db)`, `upsertContactBinding(db, { displayName, email })`, `deleteContactBinding(db, name)`, and `resolveContact({ name, candidates, binding, explicitEmail })`.
- `resolveContact` returns `{ status: "explicit" | "bound" | "unique" | "ambiguous" | "missing", contact, bindingRequired }`.

- [x] **Step 1: Write failing unit tests**

  Add tests for NFKC/whitespace/case normalization, explicit-email precedence, binding precedence, unique-candidate resolution, duplicate-without-binding refusal, and missing candidates.

- [x] **Step 2: Run the focused test to verify it fails**

  Run: `node --test test/contact-bindings.test.js`

  Expected: FAIL because the service module and migration table do not exist.

- [x] **Step 3: Add migration `013-contact-bindings`**

  Create the `contact_bindings` table and email index exactly as specified. Add the new immutable checksum, definition verification, and `contact_bindings` entry to the required-table doctor check in `src/db/migrations/definitions.js`.

- [x] **Step 4: Implement the service**

  Normalize names with `String(name).normalize("NFKC").trim().replace(/\\s+/gu, " ").toLocaleLowerCase()`, normalize emails by trim/lowercase, use a transaction for upsert, and make delete idempotent. Keep `resolveContact` pure so it never writes when resolving an explicit address or candidate.

- [x] **Step 5: Update migration checksum expectations**

  Add the actual fixed checksum emitted for `013-contact-bindings` to the immutable checksum assertion in `test/db-migrations.test.js`; do not alter any published checksum.

- [x] **Step 6: Run focused tests to verify they pass**

  Run: `node --test test/contact-bindings.test.js test/db-migrations.test.js`

- [x] **Step 7: Commit the slice**

  Run: `git add src/services/contact-bindings.js src/db/migrations/definitions.js src/db/index.js test/contact-bindings.test.js test/db-migrations.test.js && git commit -m "feat: add local contact binding storage"`

### Task 2: Centralize candidate lookup and expose contact resolution in queries

**Files:**
- Create: `src/services/contact-directory.js`
- Modify: `scripts/pipeline/query-emails.js`
- Test: `test/contact-directory.test.js`
- Test: `test/query-emails-contacts.test.js`

**Interfaces:**
- Produces `searchLocalContactCandidates(db, query) -> ContactCandidate[]`, where each candidate has `name`, `email`, `source`, and optional `duty`/`dept`.
- `query contacts` preserves its existing `contacts` array and adds `ambiguous`, `binding_required`, `default_contact`, and `binding` fields.

- [x] **Step 1: Write failing candidate and query tests**

  Seed a temporary database with two `示例联系人` OAB rows and one unrelated contact. Assert candidate deduplication, binding-required output without a binding, bound default output after a binding, and explicit-email precedence without mutation.

- [x] **Step 2: Run focused tests to verify they fail**

  Run: `node --test test/contact-directory.test.js test/query-emails-contacts.test.js`

  Expected: FAIL because the shared lookup and resolution fields are absent.

- [x] **Step 3: Extract local lookup logic**

  Move the existing OAB/entities/from/to parsing into `contact-directory.js` without changing source labels or email deduplication. Keep the existing remote OAB lookup in `query-emails.js`; merge remote candidates through the same shape.

- [x] **Step 4: Integrate binding resolution**

  After all candidates are merged, load the normalized-name binding and call `resolveContact`. Return the old list plus deterministic resolution metadata; never select the first candidate when the result is ambiguous.

- [x] **Step 5: Run focused tests to verify they pass**

  Run: `node --test test/contact-directory.test.js test/query-emails-contacts.test.js`

- [x] **Step 6: Commit the slice**

  Run: `git add src/services/contact-directory.js scripts/pipeline/query-emails.js test/contact-directory.test.js test/query-emails-contacts.test.js && git commit -m "feat: make contact queries binding-aware"`

### Task 3: Add the local `contacts` binding CLI

**Files:**
- Create: `scripts/pipeline/contact-bindings.js`
- Modify: `src/cli/command-catalog.js`
- Modify: `bin/zy-mail.js`
- Modify: `skill/references/command-reference.md` (generated output only through the repository generator)
- Test: `test/contact-bindings-cli.test.js`

**Interfaces:**
- Adds `zy-mail contacts bind --name <name> --email <address>`.
- Adds `zy-mail contacts bindings`.
- Adds `zy-mail contacts unbind --name <name>`.
- All three commands support `--agent-json` and return the existing `command-result-v1` envelope.

- [x] **Step 1: Write failing CLI tests**

  Run the CLI against a temporary `ZYMAIL_HOME`; assert bind succeeds only for a candidate email, replacement reports `replaced: true`, list returns the binding, unbind is idempotent, invalid/mismatched inputs return stable error codes, and no remote-read or remote-write side effect is reported.

- [x] **Step 2: Run the focused CLI tests to verify they fail**

  Run: `node --test test/contact-bindings-cli.test.js`

  Expected: FAIL because the command is absent from the catalog and router.

- [x] **Step 3: Implement the command script**

  Initialize the normal local DB, validate arguments, load candidates through `searchLocalContactCandidates`, reject an email not present for the exact name, and call the binding service. Keep output bounded to the binding operation and never print credentials or session data.

- [x] **Step 4: Register the command and regenerate references**

  Add the command metadata to `src/cli/command-catalog.js`, run `node scripts/generate-command-reference.js`, and verify the generated reference contains the three subcommands and local-only side effects.

- [x] **Step 5: Run focused CLI and catalog tests**

  Run: `node --test test/contact-bindings-cli.test.js test/cli-compatibility.test.js test/command-catalog.test.js`

- [x] **Step 6: Commit the slice**

  Run: `git add scripts/pipeline/contact-bindings.js src/cli/command-catalog.js skill/references/command-reference.md test/contact-bindings-cli.test.js && git commit -m "feat: add contact binding commands"`

### Task 4: Update Agent routing and user documentation

**Files:**
- Modify: `skill/SKILL.md`
- Modify: `skill/references/query.md`
- Modify: `skill/references/send-and-reply.md`
- Modify: `docs/USER_GUIDE.md` only in a non-conflicting contact section, preserving the user's existing edits
- Test: `test/skill-routing.test.js`

**Interfaces:**
- Agent behavior treats `binding_required` as a hard pause, uses `default_contact` by default, and treats explicit addresses/alternate selections as one-request overrides.

- [x] **Step 1: Add failing routing assertions**

  Extend the skill-routing test to require the exact `binding_required`, `default_contact`, `contacts bind`, `contacts bindings`, and `contacts unbind` guidance.

- [x] **Step 2: Run the focused routing test to verify it fails**

  Run: `node --test test/skill-routing.test.js`

  Expected: FAIL because the new rules are not present.

- [x] **Step 3: Update skill and guide text**

  State that the first duplicate-name lookup requires explicit user choice, that binding is local and user-confirmed, that a direct email wins for one request without rebinding, and that final send previews still show the resolved address. Add the CLI examples from the spec.

- [x] **Step 4: Run the focused routing test to verify it passes**

  Run: `node --test test/skill-routing.test.js`

- [x] **Step 5: Commit the documentation slice**

  Run: `git add skill/SKILL.md skill/references/query.md skill/references/send-and-reply.md docs/USER_GUIDE.md test/skill-routing.test.js && git commit -m "docs: document contact binding safety rules"`

### Task 5: Full verification and delivery review

**Files:**
- Review only: all feature files and generated references

- [x] **Step 1: Run the complete Node suite**

  Run: `npm run test:node`

- [x] **Step 2: Run the complete WebUI suite**

  Run: `npm run test:webui`

- [x] **Step 3: Run repository verification**

  Run: `npm run verify`

- [x] **Step 4: Inspect the final diff and status**

  Run: `git diff HEAD~4..HEAD --check` and `git status --short`; confirm only intended feature files were added to feature commits and the pre-existing user edits remain unstaged/uncommitted.

- [x] **Step 5: Report the verified result**

  Include the exact test commands and outcomes, the binding workflow, files changed, intentional non-changes, and any remaining concern such as the absence of a WebUI editor in this release.

## DIDN'T TOUCH

- Coremail API/session code and `scripts/pipeline/send-mail.js`.
- Existing `contacts.json` generation semantics and historical email records.
- WebUI contact rendering and all unrelated user-modified documentation.
