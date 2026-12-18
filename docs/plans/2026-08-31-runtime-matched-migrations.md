# Runtime-Matched Migration Upgrades Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ensure a Zy-Mail upgrade never activates or reuses a runtime whose migration registry cannot understand the user's database.

**Architecture:** The installer will treat the staged package as the source of truth. It will persist a package identity marker for each installed version, refuse unsafe same-version reuse, and run the candidate package's own migration CLI before writing the stable wrapper or activating the runtime. If authentication/configuration is incomplete, it performs only the candidate dry-run and resumes the real migration after prerequisites are satisfied. Existing fail-closed migration behavior remains unchanged for unknown IDs and checksum conflicts.

**Tech Stack:** Node.js 22+, `node:sqlite`, synchronous child-process probes, npm tarball installs, Node test runner, release manifest and SHA-256 checks.

**Spec:** `docs/INSTALL.md` and the migration/runtime invariants in `docs/DEVELOPMENT.md`.

## Global Constraints

- Do not edit `schema_migrations` by hand and do not use `--repair` as an incident workaround.
- Keep `~/.zymail/` user data and remote mailbox state outside installer runtime changes.
- Candidate migration checks must be read-only before activation; actual pending migrations may run only through the candidate runtime's normal migration path after prerequisites pass.
- Preserve unrelated existing worktree changes, including the priority-rules WebUI edits.
- Release version and changelog must identify the fix; do not republish divergent contents under the same semantic version.

---

### Task 1: Add failing upgrade regression tests

**Files:**
- Modify: `test/install-engine.test.js`
- Modify: `test/install-runtime.test.js`
- Modify: `test/migration-service.test.js`

**Interfaces:**
- The installer migration hook receives `{ paths, version, versionDir, entryPath, nodePath, dryRun }`.
- A same-version runtime is reusable only when its persisted package identity matches the requested package.

- [x] **Step 1: Assert candidate migration ordering and context**

Update the installer ordering test so migration preflight occurs before wrapper writing, onboarding, and activation, and assert that `versionDir` and `dryRun` are passed to the hook.

- [x] **Step 2: Add the same-version identity regression**

Create an installed `1.5.4` runtime with a stale or missing identity marker and assert that installing a different package invokes the installer instead of returning `reused: true`.

- [x] **Step 3: Add candidate-process migration probe coverage**

Use a temporary candidate `scripts/pipeline/migrate.js` fixture that returns a valid Agent JSON result. Assert that the probe invokes the candidate script with `--dry-run` or `--repair`, sets `ZYMAIL_HOME`, and maps candidate `UNKNOWN_MIGRATION` output to an unactivated actionable result.

- [x] **Step 4: Run focused tests and confirm RED**

Run:

```bash
npm run test:node -- --test-name-pattern='installer|runtime installation|migration preflight'
```

Expected: the new ordering, identity, and candidate-probe assertions fail against the current implementation.

### Task 2: Make the installer use the candidate runtime

**Files:**
- Modify: `src/install/migration.js`
- Modify: `scripts/install.js`
- Modify: `src/install/engine.js`

**Interfaces:**
- `runMigrationPreflight({ dbPath, versionDir, nodePath, zymailHome, dryRun })` runs `versionDir/node_modules/zymail/scripts/pipeline/migrate.js` with `ZYMAIL_AGENT_JSON=1` and returns `{ status, code, message, report, state, next_actions }`.
- `runInstall()` performs the candidate dry-run before `writeWrapperImpl` and before every activation path; the real candidate migration runs only after the prerequisite checks pass.

- [x] **Step 1: Implement strict candidate migration invocation**

Resolve the candidate migration script from `versionDir`, execute it with the verified Node executable and isolated JSON output, parse `data.report`/`data.state`, and fail closed if the script is missing, exits non-zero, or returns malformed output. Keep error messages redacted and bounded.

- [x] **Step 2: Reorder the install state machine**

Run candidate dry-run preflight immediately after browser/runtime staging. Remove the preflight bypasses in the browser/onboarding early-return paths, and pass `dryRun` explicitly so a resumed install repeats the candidate check.

- [x] **Step 3: Keep actual migration on the candidate path**

For the normal ready path, invoke the candidate migration runner with its normal apply mode before service verification. Surface its report in the install result and never fall back to the installer bundle's migration definitions.

- [x] **Step 4: Run focused tests and confirm GREEN**

Run the focused installer, runtime, and migration tests again and verify that all pass.

### Task 3: Prevent stale same-version runtime reuse

**Files:**
- Modify: `src/install/runtime.js`
- Modify: `test/install-runtime.test.js`

**Interfaces:**
- `installRuntime()` writes `.runtime-identity.json` containing `schema_version`, `version`, `package_sha256`, and `entry_sha256` after candidate verification.
- Reuse requires a valid identity marker, matching package digest, matching entry digest, and the existing CLI version check.

- [x] **Step 1: Hash the requested package and existing identity**

Compute the SHA-256 package identity before reuse, parse the marker defensively, and treat missing, malformed, or mismatched identity as a cache miss.

- [x] **Step 2: Write the marker atomically with the staged runtime**

Write the marker only after npm installation, release verification, and CLI verification succeed; keep the existing staging rollback behavior intact.

- [x] **Step 3: Run runtime tests and verify stale contents are replaced**

Run `node --test --test-concurrency=1 test/install-runtime.test.js` and verify both marker creation and stale same-version replacement.

### Task 4: Ship the guard with an unambiguous release

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `CHANGELOG.md`
- Modify: `docs/INSTALL.md`
- Modify: `docs/DEVELOPMENT.md`
- Modify: `test/release-package.test.js`

**Interfaces:**
- The fix ships as a new patch version rather than another divergent `1.8.5` artifact.
- Release verification proves the installer and candidate migration script are present in the user/npm artifacts.

- [x] **Step 1: Bump the package and lockfile to `1.8.6`**

Update only the root/package-lock version fields and the user-facing version entries required by the repository's release convention.

- [x] **Step 2: Document the upgrade invariant**

State that the installer validates the staged runtime's migration registry and package identity before activation, and that users should rerun the official installer without editing database metadata.

- [x] **Step 3: Add release artifact assertions**

Assert that the migration script and installer guard are included in the generated artifacts and that release metadata remains internally consistent.

- [x] **Step 4: Run release-focused tests**

Run the repository's install/release test subset and inspect the generated diff for unrelated files or secrets.

### Task 5: Full verification and local recovery handoff

**Files:**
- No additional source files unless a focused test exposes a defect.

- [x] **Step 1: Run the full repository test command**

Run `npm test` and record the Node and WebUI suite results.

- [x] **Step 2: Run static/release gates**

Run `npm run check:imports`, `npm run verify`, and the release manifest/package checks required by the repository.

- [x] **Step 3: Re-check the affected local database read-only**

Use the runtime that contains `004-controlled-workspace-release1` and run `migrate --dry-run`; do not alter the current database during verification.

- [x] **Step 4: Review the final diff**

Confirm the fix is limited to runtime identity, candidate migration preflight, tests, release metadata, and documentation; leave the existing priority-rules edits untouched.

## Execution record

- Focused installer/runtime/migration/release tests: 37 passed; the wider boundary subset passed 43 tests.
- Review fix: candidate success now requires both migration report and migration state; completion verification never falls back to the installer bundle's registry.
- Full repository verification: Node 879 passed, WebUI 169 passed, all 9 release gates passed for `1.8.6`; sensitive scan found no findings and the production dependency audit found 0 vulnerabilities.
- Local recovery: matching workspace runtime completed migration `005-controlled-workspace-integrity`; subsequent read-only state is `current` with no unknown, pending, or checksum-mismatch IDs.
- Daily recovery: run `daily-1788143713097-80418-e8129970` completed with 15 emails (P0/P1/P2 = 3/3/9); deployment returned `sent_unverified` because Feishu had no readback evidence.
