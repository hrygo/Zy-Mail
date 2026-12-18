# Run-Scoped Deployment Consistency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent stale same-day deployment state and malformed Agent analysis from being reported as a successful deployment, while preserving safe Feishu delivery semantics.

**Architecture:** Resolve and validate the current daily run before idempotency checks. Treat `deploy-state`, manifest, Markdown, action items, and Feishu envelope as one run-scoped identity set; only return `DEPLOY_ALREADY_DONE` after all required local completion evidence matches the current run. Keep the existing strict contracts and fail closed before any external side effect.

**Tech Stack:** Node.js ESM, `node:test`, AJV contracts, SQLite pipeline metadata, existing `run-all.js` deploy orchestrator.

**Spec:** [docs/specs/2026-09-09-run-scoped-deployment-consistency-design.md](../specs/design/2026-09-09-run-scoped-deployment-consistency-design.md)

## Global Constraints

- Preserve `agent-analysis-v1` and `action-items-v1` field names and enum values; do not silently accept `proposed` or `due_date`.
- Do not send, retry, or read back Feishu during unit and integration tests; use fixture-local fake executables only.
- Legacy date-keyed deploy state remains readable, but missing or mismatched `run_id` is stale and cannot produce `DEPLOY_ALREADY_DONE`.
- All failure paths preserve staged input and do not write `deploy-state.status=done`.

---

### Task 1: Add a run-scoped deployment-state decision helper

**Files:**
- Create: `src/services/deploy-state.js`
- Test: `test/deploy-state.test.js`

**Interfaces:**
- Produces `deploymentStateForRun({ state, date, runId, pipelineRunStatus, artifactReady })` returning `{ decision: "already_done" | "stale" | "not_done", reason }`.
- The helper is pure and does not read or write files, so deploy behavior can be tested without a real HOME or external provider.

- [x] **Step 1: Write the failing tests**

  Add cases for:

  ```js
  assert.deepEqual(
    deploymentStateForRun({
      state: { "2026-09-09": { status: "done", run_id: "old-run" } },
      date: "2026-09-09",
      runId: "new-run",
      pipelineRunStatus: "completed",
      artifactReady: true,
    }),
    { decision: "stale", reason: "run_id_mismatch" },
  );
  ```

  Also cover missing `run_id`, matching run with incomplete artifacts, matching run with a non-completed DB status, and matching run with completed status plus complete artifacts.

- [x] **Step 2: Run the focused test and verify it fails**

  Run: `node --test test/deploy-state.test.js`

  Expected: FAIL because `src/services/deploy-state.js` and `deploymentStateForRun` do not exist.

- [x] **Step 3: Implement the minimal pure decision function**

  Return `already_done` only when the date entry is `done`, its `run_id` exactly equals `runId`, `pipelineRunStatus === "completed"`, and `artifactReady === true`. Return `stale` for a done entry whose run identity or completion evidence does not match; otherwise return `not_done`.

- [x] **Step 4: Run the focused test and verify it passes**

  Run: `node --test test/deploy-state.test.js`

  Expected: all cases PASS.

- [x] **Step 5: Commit**

  ```bash
  git add src/services/deploy-state.js test/deploy-state.test.js
  git commit -m "fix: make deployment idempotency run-scoped"
  ```

### Task 2: Move deploy idempotency behind current-run preflight

**Files:**
- Modify: `scripts/pipeline/run-all.js`
- Test: `test/pipeline-deploy.test.js`

**Interfaces:**
- Consumes `deploymentStateForRun` from Task 1.
- Keeps the public `DEPLOY_ALREADY_DONE` result, adding `DEPLOY_STATE_STALE` only as diagnostic context when a stale entry is bypassed.

- [x] **Step 1: Write the failing regression test**

  Extend the deploy fixture with a current committed briefing/snapshot and valid current analysis, then write an old same-date `deploy-state.json` whose `run_id` differs. Assert that the CLI does not return `DEPLOY_ALREADY_DONE`, does not mark the current pipeline run complete before deployment, and reaches current-run artifact validation.

- [x] **Step 2: Run the regression test and verify it fails**

  Run: `node --test test/pipeline-deploy.test.js`

  Expected: FAIL because the current implementation returns `DEPLOY_ALREADY_DONE` before reading the current snapshot and validating the run.

- [x] **Step 3: Resolve current run and artifact readiness before idempotency**

  In `run-all.js`, load the current snapshot/briefing context and current DB pipeline run before checking date state. Use the helper to classify the existing state. A stale entry must be logged and bypassed; only `already_done` may return `DEPLOY_ALREADY_DONE`.

  Ensure an invalid current analysis reaches `build-artifacts.js` and returns a structured failure rather than being hidden by stale date state. Keep old state untouched until a later successful deployment writes the current run id.

- [x] **Step 4: Run focused deploy tests and verify they pass**

  Run: `node --test test/pipeline-deploy.test.js`

  Expected: existing deploy cases plus the stale same-day case PASS.

- [x] **Step 5: Commit**

  ```bash
  git add scripts/pipeline/run-all.js test/pipeline-deploy.test.js
  git commit -m "fix: validate current daily run before deploy dedupe"
  ```

### Task 3: Harden current-run artifact and Feishu gating

**Files:**
- Modify: `src/services/daily-verification.js`
- Modify: `src/services/pipeline-artifacts.js`
- Modify: `scripts/pipeline/build-artifacts.js`
- Test: `test/daily-verification.test.js`
- Test: `test/pipeline-manifest-deploy.test.js`

**Interfaces:**
- Reuses existing `readArtifactManifest`, `validateAnalysisAgainstBriefing`, `buildActionItems`, and `assertContract` APIs.
- Verification remains read-only and reports per-check failures; artifact builders remain atomic.

- [ ] **Step 1: Write failing consistency tests**

  Add cases asserting that an old manifest, old action-items artifact, or missing Feishu card cannot satisfy a current run. Add a malformed analysis fixture with `action_state: "proposed"` and an action using `due_date`; assert artifact build fails before any output is replaced.

- [ ] **Step 2: Run focused verification/build tests and verify they fail**

  Run: `node --test test/daily-verification.test.js test/pipeline-manifest-deploy.test.js`

  Expected: the new cases fail against the current permissive/stale fixture path or expose the existing non-specific error.

- [x] **Step 3: Enforce identity and failure preservation**

  Make the consistency checks compare current `run_id`, cursor, counts, and message identities across briefing, analysis, manifest, action items, and Feishu envelope. Ensure missing Feishu is a failed check when the current manifest requires it, and ensure no sender path is reachable without a validated current envelope.

  Improve error details so contract failures include the failing field path while preserving the strict schema. Do not add compatibility aliases for invalid Agent fields.

- [x] **Step 4: Run focused tests and verify they pass**

  Run: `node --test test/daily-verification.test.js test/pipeline-manifest-deploy.test.js test/contracts.test.js`

  Expected: all focused contract and consistency cases PASS.

- [x] **Step 5: Commit**

  ```bash
  git add src/services/daily-verification.js src/services/pipeline-artifacts.js scripts/pipeline/build-artifacts.js test/daily-verification.test.js test/pipeline-manifest-deploy.test.js
  git commit -m "fix: reject stale daily artifacts before delivery"
  ```

### Task 4: Add end-to-end no-send regression coverage

**Files:**
- Modify: `test/pipeline-agent-json.test.js`
- Modify: `test/pipeline-deploy.test.js`
- Modify: `test/daily-verification.test.js`

**Interfaces:**
- Uses existing fixture-local fake `lark-cli` and subprocess helpers.
- Does not contact the user's configured Feishu or mutate `~/.zymail`.

- [x] **Step 1: Write the failing end-to-end test**

  Create a fixture with an old same-date deploy state, a current malformed analysis, and a recording fake Feishu command. Assert the command returns a failed result, the fake Feishu call count remains zero, no current `feishu-card.json` is claimed, and the current DB run is not completed.

- [x] **Step 2: Run the test and verify it fails**

  Run: `node --test test/pipeline-agent-json.test.js test/pipeline-deploy.test.js`

  Expected: FAIL because stale state currently short-circuits the deploy before the malformed analysis is reported.

- [x] **Step 3: Implement any remaining orchestration wiring**

  Propagate stale-state diagnostics into the Agent JSON result without treating them as success. Ensure provider invocation is limited to a validated current card and that all failed runs preserve recovery inputs.

- [x] **Step 4: Run the focused end-to-end tests and verify they pass**

  Run: `node --test test/pipeline-agent-json.test.js test/pipeline-deploy.test.js test/daily-verification.test.js`

  Expected: all cases PASS and the fake provider records zero sends for the malformed current run.

- [x] **Step 5: Commit**

  ```bash
  git add test/pipeline-agent-json.test.js test/pipeline-deploy.test.js test/daily-verification.test.js
  git commit -m "test: prevent stale deploy from sending wrong daily artifacts"
  ```

### Task 5: Full verification and delivery handoff

**Files:**
- Modify: `CHANGELOG.md` only if the repository release convention requires a user-facing entry for this patch.

- [x] **Step 1: Run import and focused verification checks**

  Run: `npm run check:imports` and `node --test test/deploy-state.test.js test/pipeline-deploy.test.js test/pipeline-agent-json.test.js test/daily-verification.test.js test/pipeline-manifest-deploy.test.js test/contracts.test.js`.

- [x] **Step 2: Run the complete project test suite**

  Run: `npm run test:all`.

- [x] **Step 3: Run project verification**

  Run: `npm run verify`.

- [x] **Step 4: Inspect the final diff and working tree**

  Run: `git diff --check`, `git diff --stat`, and `git status --short`.

- [x] **Step 5: Commit any documentation-only release note if required**

  The repository release convention does not require a changelog entry for this non-release fix; `CHANGELOG.md` remains untouched.
