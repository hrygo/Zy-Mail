# Installation Session Close Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make interactive Coremail authentication close its browser only after the Session has been persisted, read back, and accepted by a lightweight Coremail API check, while making interrupted installer recovery continue from the actual current state.

**Architecture:** Keep Playwright limited to `src/auth/login.js` for human authentication. Add a small verification boundary that saves the extracted Session, reads the file back, compares only the required Session fields, and calls the existing read-only `pingSession`. The installer will always reload configuration and rerun readiness checks after its interactive child exits, regardless of that child’s exit code; terminal copy will distinguish authentication completion from WebUI service readiness.

**Tech Stack:** Node.js ESM, `node:test`, Playwright Coremail browser session, existing `pingSession`, existing installer readiness contract.

**Spec:** `docs/specs/design/2026-08-26-installation-terminal-readiness-design.md` plus the approved 2026-08-27 session-close and recovery UX decision.

## Global Constraints

- Browser authentication is the only Playwright entry point; mail data operations remain HTTP API-only.
- A Session is not successful until `sid` and `cookieString` are persisted, read back, and accepted by Coremail API `S_OK`.
- Never log a full `sid`, Cookie, password, auth payload, or other credential-bearing value.
- The browser must not be treated as safely closable before the verification boundary succeeds.
- A failed or interrupted interactive action remains recoverable and must not be reported as a ready WebUI.
- Preserve the existing install lock, service readiness contract, and user changes outside this scope.
- Use `node:test` focused tests before the full repository test command.

---

### Task 1: Add a verified Session persistence boundary

**Files:**
- Create: `src/auth/session-verification.js`
- Modify: `src/auth/login-state.js`
- Test: `test/session-verification.test.js`
- Test: `test/login-state.test.js`

**Interfaces:**
- Produces `persistAndVerifySession(session, options)` returning the read-back Session or throwing a safe coded error.
- Produces `waitForLoginState(page, options)` returning the last detected login state or throwing `AUTH_BROWSER_CLOSED`.
- Consumes `saveSession`, `loadSession`, `pingSession`, and the existing `detectLoginState` contract.

- [ ] **Step 1: Write failing tests for persistence, read-back, API verification, and browser-close detection.**

  Add tests that pass injected `saveSessionImpl`, `loadSessionImpl`, and `pingSessionImpl` functions. Assert that a successful result returns the persisted fields; a mismatched read-back throws without exposing token values; and an API rejection throws `AUTH_SESSION_API_VERIFY_FAILED`. Add a fake page whose `isClosed()` becomes true and assert `waitForLoginState` throws `AUTH_BROWSER_CLOSED`.

- [ ] **Step 2: Run the focused tests and confirm they fail for the missing interfaces.**

  Run:

  ```bash
  node --test test/session-verification.test.js test/login-state.test.js
  ```

  Expected: the new verification tests fail because the exported verification helpers do not yet exist.

- [ ] **Step 3: Implement the minimal verification helpers.**

  `persistAndVerifySession` must reject missing `sid` or `cookieString`, call `saveSessionImpl`, read the Session back, compare `sid` and `cookieString`, then require `pingSessionImpl(readBack).ok === true`. Error messages must contain only stable user-safe guidance and error codes; attach detailed causes only as non-printed properties if needed.

  `waitForLoginState` must poll `detectLoginState(page)` at a bounded interval, return when one of the requested states is reached, and throw `AUTH_BROWSER_CLOSED` when `page.isClosed()` reports closure. It must never return `authenticated` merely because a terminal confirmation string was entered.

- [ ] **Step 4: Run the focused tests and confirm they pass.**

  Run:

  ```bash
  node --test test/session-verification.test.js test/login-state.test.js
  ```

- [ ] **Step 5: Commit the verified boundary.**

  ```bash
  git add src/auth/session-verification.js src/auth/login-state.js test/session-verification.test.js test/login-state.test.js
  git commit -m "fix: verify Coremail session before closing browser"
  ```

### Task 2: Gate interactive login completion and improve authentication copy

**Files:**
- Modify: `src/auth/login.js`
- Test: `test/login-flow.test.js`

**Interfaces:**
- Consumes `detectLoginState`, `waitForLoginState`, `persistAndVerifySession`, and the existing browser-lock contract.
- Produces an interactive login that returns only after Session persistence and API verification succeed; its CLI exits promptly after closing the authenticated browser.

- [ ] **Step 1: Write failing tests for login completion messaging and safe error mapping.**

  Add pure exported helpers for the terminal text/error mapping and test that authentication success includes “Session 已验证保存” and API verification, while browser closure, incomplete 2FA, persistence failure, and API rejection each produce a distinct actionable message without token text.

- [ ] **Step 2: Run the focused login-flow test and confirm it fails.**

  ```bash
  node --test test/login-flow.test.js
  ```

- [ ] **Step 3: Implement the login gate.**

  After navigation and credential submission, use state detection rather than URL-only `sid` detection. Poll for authenticated or 2FA state; after 2FA, allow automatic DOM/inbox detection and retain `done` only as a compatibility fallback. After `done`, re-check the page and reject unless the state is `authenticated`.

  Replace the current best-effort save with `persistAndVerifySession`. Print, in order, that the user must keep the browser open, that Session persistence is being verified, that the Session was read back and API-verified, and only then that the authentication browser is closing. Keep the existing signal and lock cleanup behavior, and close the standalone CLI browser immediately after successful login instead of waiting ten minutes.

- [ ] **Step 4: Run the focused login tests and confirm they pass.**

  ```bash
  node --test test/login-flow.test.js test/session-verification.test.js test/login-state.test.js
  ```

- [ ] **Step 5: Commit the authentication UX slice.**

  ```bash
  git add src/auth/login.js test/login-flow.test.js
  git commit -m "fix: make interactive login completion explicit"
  ```

### Task 3: Make installer recovery state-aware and stop onboarding after interrupted auth

**Files:**
- Modify: `scripts/install.js`
- Modify: `src/onboard/index.js`
- Create: `src/install/human-flow.js`
- Test: `test/install-human-flow.test.js`

**Interfaces:**
- Produces `humanResumeArgs(result)`, `humanResultLines(result)`, and `webuiUrlFromResult(result)` for deterministic human-mode output.
- Consumes the existing install result schema and preserves Agent JSON output unchanged.

- [ ] **Step 1: Write failing tests for resume behavior and copy.**

  Assert that authentication results map to `zy-mail login`, a child exit failure still triggers a fresh readiness check in the installer, and human output explicitly says that WebUI service registration is not complete while authentication is incomplete. Assert that a ready result exposes the verified WebUI URL.

- [ ] **Step 2: Run the focused installer-flow test and confirm it fails.**

  ```bash
  node --test test/install-human-flow.test.js
  ```

- [ ] **Step 3: Implement state-aware recovery.**

  Extract human-only formatting helpers. After the interactive child returns, always call `reloadConfig()` and rerun `runInstall(installOptions)` so a successful standalone `zy-mail login` can continue to service registration and a failed login is reported from current checks. Do not recurse into another automatic prompt in the same invocation.

  In `runOnboard`, stop the core onboarding path after a declined or failed browser login; do not continue asking optional enhancement questions while mandatory authentication is incomplete. Print the exact recovery command and explain that `zy-mail login` alone authenticates the mailbox, while the installer is still responsible for WebUI service registration and health verification.

- [ ] **Step 4: Run focused installer and onboarding tests.**

  ```bash
  node --test test/install-human-flow.test.js test/install-engine.test.js test/install-docs.test.js
  ```

- [ ] **Step 5: Commit the recovery slice.**

  ```bash
  git add scripts/install.js src/onboard/index.js src/install/human-flow.js test/install-human-flow.test.js
  git commit -m "fix: resume installation from current authentication state"
  ```

### Task 4: Update the human-facing recovery documentation and verify the complete change

**Files:**
- Modify: `docs/QUICK_START.md`
- Modify: `docs/INSTALL.md`
- Modify: `README.md`

- [ ] **Step 1: Write the documented terminal sequence.**

  Document that users must keep the authentication browser open until the terminal prints the verified-save/API-check success line; closing it earlier is an interrupted login, not a completed install. Document the two recovery cases: rerun the installer to finish service setup, or run `zy-mail login` and then rerun the installer so WebUI service registration and `/api/health` are checked.

- [ ] **Step 2: Run documentation tests and import checks without regenerating protected artifacts.**

  ```bash
  node --test test/install-docs.test.js
  npm run check:imports
  ```

  Do not run the documentation generator in this change because `docs/product_guide.html` is a protected user artifact.

- [ ] **Step 3: Run the full repository verification command.**

  ```bash
  npm test
  ```

  Record the actual test counts and failures from the fresh run; do not claim completion from a partial command.

- [ ] **Step 4: Review the final diff for secrets and scope.**

  ```bash
  git diff --check
  git diff --stat
  git diff --cached | rg -i "password|secret|api_key|token|cookie" || true
  git status --short
  ```

  Confirm that no credential values, generated product-guide changes, or unrelated refactors are present.

- [ ] **Step 5: Commit documentation and final verified changes.**

  ```bash
  git add README.md docs/QUICK_START.md docs/INSTALL.md
  git commit -m "docs: clarify session verification and install recovery"
  ```
