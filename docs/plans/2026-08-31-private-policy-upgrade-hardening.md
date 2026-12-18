# Private Policy Upgrade Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the public application and manually distributed private policy separate while making installation, rollback, repository sanitization, and release verification trustworthy.

**Architecture:** Treat policy, runtime, activation, Skill, and service changes as one transaction whose commit and rollback outcomes are explicitly recorded. Exercise the private sidecar only with synthetic data inside disposable release-verification directories, while the public artifact allowlist remains unchanged. Scan every Git-tracked artifact through text rules or a reviewed binary allowlist.

**Tech Stack:** Node.js 22.16+, `node:test`, PowerShell 5.1/pwsh, Git, npm release bundles.

**Spec:** `docs/specs/design/2026-08-31-private-policy-upgrade-hardening-design.md`

## Global Constraints

- GitHub Actions publishes only the six public release artifacts.
- Private package fixtures use reserved domains and disposable temporary directories.
- Existing user configuration, Session, database, attachments, and policy history remain untouched.
- macOS, Linux, and Windows installer entrypoints retain their current CLI contracts.

---

### Task 1: Make rollback results truthful

**Files:**
- Modify: `src/install/engine.js`
- Test: `test/install-engine.test.js`

**Interfaces:**
- Consumes: `runInstall(options)` transaction hooks.
- Produces: `rollback.ok=false` and per-step errors whenever activation, Skill, runtime, policy, or service restoration fails.

- [x] Add regression tests for activation/Skill rollback exceptions and runtime commit failure.
- [x] Run the focused test and confirm both tests fail against the current implementation.
- [x] Record rollback errors and mark each transaction participant finalized only after its operation succeeds.
- [x] Re-run the focused test and confirm it passes.

### Task 2: Close the tracked-binary privacy gap

**Files:**
- Delete: `output/playwright/email-image-lightbox.png`
- Modify: `src/release/sensitive-scan.js`
- Test: `test/sensitive-scan.test.js`

**Interfaces:**
- Consumes: repository root passed to `scanSensitiveContent(root)`.
- Produces: findings for unapproved Git-tracked binary artifacts without exposing file content.

- [x] Add a failing test proving an unapproved tracked-style binary is reported.
- [x] Add an explicit safe-binary allowlist and reject all other binary release/repository artifacts.
- [x] Remove the internal-style operational screenshot.
- [x] Run the focused scanner tests and repository scan.

### Task 3: Verify the real public-plus-private installation path

**Files:**
- Modify: `scripts/verify-release.js`
- Modify: `scripts/verify-windows-release.ps1`
- Test: `test/release-verifier.test.js`
- Test: `test/release-workflow.test.js`

**Interfaces:**
- Consumes: final Unix/Windows user bundles and synthetic private-policy documents.
- Produces: disposable sidecar ZIPs that exercise discovery, manifest exemption, installation, update, and safe status output without entering `dist/public/`.

- [x] Add failing structural tests requiring both release verifiers to create and install a synthetic sidecar.
- [x] Add a reusable Node helper that writes reserved-domain source documents and invokes the existing policy packer.
- [x] Exercise side-by-side installation from the extracted final bundle on Unix and Windows.
- [x] Assert installed policy/profile readiness and absence of recipient values from installer output.
- [x] Run release verifier tests and final bundle verification.

### Task 4: Prepare a publishable version and clean the diff

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `CHANGELOG.md`
- Modify: this plan and its design document.

**Interfaces:**
- Produces: a new semver version not already occupied by a Git tag and a clean `git diff --check` result.

- [x] Bump the backward-compatible security/installer release to `1.9.0`.
- [x] Move the Unreleased notes under a dated `v1.9.0` heading.
- [x] Remove extra blank lines at EOF.
- [x] Run tag/version tests and `git diff --check`.

### Task 5: Complete verification and update the PR

**Files:**
- Verify all modified files and public release artifacts.

**Interfaces:**
- Produces: fresh local verification evidence and an updated remote PR branch.

- [x] Run focused tests after each behavioral change.
- [x] Run `npm run verify`, sensitive scanning, production dependency audit, release build, and isolated release verification.
- [x] Review staged diff for private data and unintended files.
- [x] Commit atomically and push `fix/private-policy-release-hardening`.
