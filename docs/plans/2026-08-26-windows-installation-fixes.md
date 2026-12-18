# Windows Installation Reliability Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Windows user installer and service lifecycle safe to execute from the final release bundle, including `.cmd` launch, service environment, upgrade restart, and cross-platform recovery guidance.

**Architecture:** Reuse one child-process option helper for Windows `.cmd`/`.bat` shims instead of duplicating platform branches. Bundle both user-facing Node entrypoints in the Windows artifact; keep service registration in the existing Task Scheduler adapter and make its generated PowerShell command carry the configured data directory and logs. Add a small transactional filesystem helper and a user-level installer lock so version links, wrappers, skill copies, and service definitions remain recoverable on Windows. Make GitHub Actions build the final ZIP once and exercise that artifact on a real Windows runner.

**Tech Stack:** Node.js ESM, `node:child_process`, PowerShell Task Scheduler, `fflate`, Node test runner, existing Rolldown release builder.

**Spec:** `docs/specs/installation-experience.md`

## Global Constraints

- Preserve all existing uncommitted user changes and do not modify unrelated WebUI/Makefile work.
- Keep the Node.js floor at `>=22.16.0` and avoid new dependencies.
- Never place passwords, cookies, SID values, or tokens in command arguments or generated service text.
- Windows paths must remain safe for spaces, apostrophes, and non-ASCII user directories.
- Windows CI must use isolated temporary user/data directories and no credentials, cookies, tokens, or interactive 2FA.
- Every behavior change gets a regression test before implementation and the repository's full test command runs after changes.

---

### Task 1: Windows command-shim execution

**Files:**
- Create: `src/install/process.js`
- Modify: `src/install/runtime.js`
- Modify: `scripts/build-release.js`
- Modify: `scripts/install.js`
- Modify: `scripts/verify-release.js`
- Test: `test/install-primitives.test.js`
- Test: `test/install-runtime.test.js`

- [x] Add failing tests proving Windows `.cmd` commands receive shell execution options while native executables do not.
- [x] Add the shared helper and route runtime npm, release npm/Rolldown, installer resume, and release verification through it.
- [x] Run focused tests and confirm the new tests pass.

### Task 2: Final Windows bundle and service lifecycle

**Files:**
- Modify: `src/install/service.js`
- Modify: `scripts/build-release.js`
- Modify: `test/install-service.test.js`
- Modify: `test/release-package.test.js`
- Modify: `test/make-services.test.js`

- [x] Add failing tests for bundled `scripts/install-service.js`, propagated `ZYMAIL_HOME`, log redirection, and replacement of a running Task Scheduler instance.
- [x] Bundle the standalone service entrypoint in the Windows artifact.
- [x] Generate a quoted PowerShell command that sets the data directory, writes service output to `webui.log`, stops/waits for an existing task, and uses a replacement-safe multiple-instance policy.
- [x] Run focused service and release-package tests.

### Task 3: Windows recovery guidance and boundary coverage

**Files:**
- Modify: `src/install/browser.js`
- Modify: `src/doctor/completion.js`
- Modify: `src/doctor/index.js`
- Modify: `scripts/check-node.js`
- Modify: `test/check-node.test.js`
- Modify: `test/install-bootstrap.test.js`

- [x] Add failing tests for platform-appropriate installer commands and Windows version-manager detection.
- [x] Add a small platform-aware command formatter and replace Unix-only recovery strings.
- [x] Verify path/encoding-sensitive generated files without changing the existing public CLI contract.

### Task 4: Transactional Windows replacement

**Files:**
- Create: `src/install/atomic.js`
- Modify: `src/install/service.js`
- Modify: `src/install/runtime.js`
- Modify: `src/install/wrapper.js`
- Modify: `src/install/skill.js`
- Test: `test/install-primitives.test.js`
- Test: `test/install-runtime.test.js`
- Test: `test/install-service.test.js`

- [ ] Add a failing replacement test that simulates a Windows rename failure and proves the previous destination is restored.
- [ ] Route generated service files, CLI wrappers, version links, and Windows Skill copies through the transactional helper.
- [ ] Preserve the prior `previous` link when activation health fails, and add a regression test for that rollback state.
- [ ] Run the focused installer tests.

### Task 5: Installer lock and Task Scheduler lifecycle

**Files:**
- Create: `src/install/lock.js`
- Modify: `src/install/paths.js`
- Modify: `scripts/install.js`
- Modify: `scripts/install-service.js`
- Modify: `src/install/service.js`
- Test: `test/install-lock.test.js`
- Test: `test/install-service.test.js`

- [ ] Add failing tests for stale/live lock ownership, release ownership, service startup wait, and verified Task Scheduler removal.
- [ ] Add a PID/token-based lock with atomic creation, stale-process reclamation, bounded wait, and guaranteed release around installer/service entrypoints.
- [ ] Increase Windows service state polling to the documented 20-second bound and make uninstall stop, wait, verify, and propagate failures.
- [ ] Run focused lock and service tests.

### Task 6: Real Windows artifact smoke test in GitHub Actions

**Files:**
- Create: `scripts/verify-windows-release.ps1`
- Modify: `.github/workflows/ci.yml`
- Test: `test/install-bootstrap.test.js`

- [ ] Add a failing/static contract test for the isolated Windows release smoke script and least-privilege workflow permissions.
- [ ] Build the Windows ZIP once on a clean Linux runner, upload it with short retention, and download it on `windows-latest`.
- [ ] Execute the root `setup.ps1` twice with isolated `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, and `ZYMAIL_HOME`; validate JSON, CLI `.cmd --version`, service registered/enabled/active/healthy, and verified removal.
- [ ] Add job timeouts, concurrency cancellation, dependency audit, and no-secret/no-interactive guarantees.
- [ ] Run the static workflow/script tests locally; GitHub Actions is the actual Windows acceptance environment.

### Task 7: Verification and handoff

- [ ] Run all focused tests for changed areas.
- [ ] Run `npm run test:all`.
- [ ] Run the relevant verification/build command and inspect the final Windows ZIP contents.
- [ ] Review the diff for secrets, unrelated changes, and regressions; report that the GitHub Windows runner covers the automated acceptance boundary while real user credentials/2FA remain intentionally manual.
