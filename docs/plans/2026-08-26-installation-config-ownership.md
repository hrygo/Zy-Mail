# Installation Configuration Ownership Implementation Plan

**Status:** Completed and verified on 2026-08-26.

> **For Codex:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task with verification checkpoints.

**Goal:** Make every installation value have one explicit owner so human and Agent installation both reach an honest, low-friction terminal state.

**Architecture:** Introduce a single product profile for fixed installation facts, keep public configuration schema ownership metadata beside validation, and make runtime/onboarding/completion consume those contracts. Preserve compatible legacy text while preventing fixed or discoverable values from being written through the public installer.

**Tech Stack:** Node.js ESM, `node:test`, TOML text configuration, existing doctor/onboard/install tooling.

---

### Task 1: Lock the public configuration ownership contract

**Files:**
- Create: `src/product-profile.js`
- Modify: `src/setup/config-writer.js`
- Modify: `test/configure-cli.test.js`

- [x] Add failing tests proving `webmail_url` and `feishu_cli` are rejected, `obsidian_email_dir` remains accepted, booleans serialize correctly, and every accepted field has `user` or `agent_receipt` ownership.
- [x] Add the fixed product profile for Webmail, credential service, timezone, and canonical schedules.
- [x] Remove fixed/discovered fields from the public schema; add `automation_enabled` and ownership metadata.
- [x] Preserve strict unknown/secret rejection, atomic writes, backups, and safe relative-path validation.
- [x] Run `node --test test/configure-cli.test.js` and commit the contract.

### Task 2: Enforce fixed runtime facts and automatic lark-cli discovery

**Files:**
- Create: `src/integrations/lark-cli.js`
- Modify: `src/config.js`
- Modify: `src/doctor/completion.js`
- Modify: `test/constants.test.js`
- Modify: `test/doctor-completion.test.js`

- [x] Add failing tests proving legacy `[webmail].url` cannot change runtime behavior, credentials still honor safe legacy account override, and lark-cli discovery follows the approved order.
- [x] Make Webmail and API base derive only from the product profile while leaving legacy TOML untouched.
- [x] Centralize allowlisted lark-cli discovery: safe legacy hint, `PATH`, macOS standard locations, then command-name fallback.
- [x] Reuse discovery in runtime and completion without shell execution.
- [x] Run focused config/completion tests and commit runtime ownership.

### Task 3: Model automation selection separately from Agent evidence

**Files:**
- Modify: `src/config.js`
- Modify: `src/doctor/completion.js`
- Modify: `test/doctor-completion.test.js`

- [x] Add failing tests for disabled, selected-incomplete, selected-stale, selected-fresh, explicit opt-out, and legacy receipt migration states.
- [x] Expose durable `automation.enabled` with legacy receipt compatibility.
- [x] Make completion return `disabled`, `needs_action`, or `external_ready` exactly as specified.
- [x] Keep receipt fields accepted only as `agent_receipt` data and avoid inventing verification timestamps.
- [x] Run completion tests and commit automation state semantics.

### Task 4: Remove non-decisions from human onboarding

**Files:**
- Modify: `src/onboard/index.js`
- Modify: `test/doctor-onboard.test.js`

- [x] Add failing prompt-contract tests: no Webmail URL, lark-cli path, provider, schedule IDs, or timestamp prompts; keep the Obsidian email-directory prompt.
- [x] Ask only for name/email in identity and state the fixed endpoint as a fact.
- [x] Ask only user-owned Feishu choices and rely on CLI auto-discovery.
- [x] Offer automation selection only while disabled; never silently disable an existing live automation.
- [x] Make summary and next action clearly distinguish selection from verified receipt.
- [x] Run onboarding tests and commit the human journey.

### Task 5: Align Agent installation, templates, CLI help, and primary docs

**Files:**
- Modify: `docs/AGENT_INSTALL.md`
- Modify: `docs/INSTALL.md`
- Modify: `docs/USER_GUIDE.md`
- Modify: `config/user.example.toml`
- Modify: `bin/zy-mail.js`
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `skill/SKILL.md`
- Modify: `CHANGELOG.md`
- Modify: conflicting historical specs under `docs/specs/`
- Modify exactly one stale instruction in `docs/product_guide.html`
- Modify: `test/install-docs.test.js`
- Modify: `test/docs-build.test.js`

- [x] Add failing documentation tests for the ownership table, user-input/Agent-receipt split, fixed endpoint, configurable `obsidian_email_dir`, and absence of public `make setup` guidance.
- [x] Rewrite installation guidance in positive terminal-state language for human and Agent closed loops, including enable/disable automation workflows.
- [x] Simplify the ordinary config template to user-owned fields; document legacy compatibility separately.
- [x] Remove rejected fields from public help/examples and mark conflicting historical designs superseded.
- [x] Change only the exact stale `make setup` line in the already-dirty generated guide and stage only that hunk.
- [x] Run focused documentation/build tests and commit the documentation contract.

### Task 6: Verify distribution and release behavior

**Files:**
- Modify only files required by verification failures within this design.

- [x] Run focused configuration, onboarding, completion, install, and documentation tests.
- [x] Run `npm run verify`.
- [x] Run `npm audit --audit-level=high` and the repository signature audit.
- [x] Run `make dist` and `npm run release:verify` against the built artifact.
- [x] Review the complete diff for scope, secrets, ownership consistency, and preservation of unrelated `docs/product_guide.html` edits.
- [x] Commit any verified corrections and report exact evidence and remaining user-owned worktree changes.

## Completion Evidence

- Focused configuration, onboarding, completion, lark-cli, installation-documentation, and documentation-build tests passed.
- `npm run verify` passed.
- `npm audit --audit-level=high` reported 0 vulnerabilities.
- `npm audit signatures` verified registry signatures for 240 packages and attestations for 57 packages.
- `make dist` passed and produced the release artifacts.
- `npm run release:verify` returned `ok=true` in an isolated environment and cleaned that environment.
