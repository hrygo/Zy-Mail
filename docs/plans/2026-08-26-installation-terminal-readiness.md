# Installation Terminal Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the distributed human and Agent installers reach an honest mandatory ready state and provide executable guidance for every selected optional enhancement.

**Architecture:** A shared preflight validates the exact Node/SQLite runtime, the browser installer validates a real Chromium launch, and each OS service adapter must read back persistent active state plus health. Completion reports mandatory and enhancement truth separately while keeping secrets and 2FA at the human boundary.

**Tech Stack:** Node.js ESM, built-in `node:sqlite`, Playwright, node:test, POSIX shell, PowerShell, launchd, systemd user services, Windows Task Scheduler, Markdown.

**Spec:** `docs/specs/design/2026-08-26-installation-terminal-readiness-design.md`

## Global Constraints

- Hard minimum Node.js is `22.16.0`; recommend the latest patched Node.js 24 LTS.
- Do not install Node, system packages, or `lark-cli` silently and never run `sudo`.
- `core_ready` requires CLI, Skill, SQLite probe, Chromium launch, online Session, and persistent healthy WebUI service.
- Preserve user data, legacy-compatible configuration, and all unrelated worktree changes.
- Do not modify or regenerate `docs/product_guide.html`.

---

### Task 1: Node and SQLite preflight

**Files:**
- Modify: `scripts/check-node.js`
- Modify: `install.sh`
- Modify: `scripts/setup.ps1`
- Modify: `src/doctor/index.js`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `.github/workflows/ci.yml`
- Test: `test/check-node.test.js`
- Test: `test/install-bootstrap.test.js`

**Interfaces:**
- Produces: `classify({ maj, min, patch })`, `probeSqliteRuntime()`, and structured preflight guidance.
- Consumes: the exact installer `process.execPath` later embedded by `writeCliWrapper()`.

- [ ] **Step 1: Write failing boundary and probe tests**

```js
assert.equal(classify({ maj: 22, min: 15, patch: 9 }).tier, "required");
assert.equal(classify({ maj: 22, min: 16, patch: 0 }).tier, "supported");
assert.equal(classify({ maj: 24, min: 19, patch: 0 }).tier, "recommended");
assert.equal(probeSqliteRuntime().ok, true);
```

- [ ] **Step 2: Run the focused tests and confirm RED**

Run: `node --test test/check-node.test.js test/install-bootstrap.test.js`

Expected: failures show the old 22.13/Node 26 classification and missing SQLite probe.

- [ ] **Step 3: Implement the shared compatibility contract**

```js
export const MIN_NODE = Object.freeze([22, 16, 0]);
export const RECOMMENDED_NODE_MAJOR = 24;
export function probeSqliteRuntime() {
  const db = new DatabaseSync(":memory:", { timeout: 100 });
  db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT); BEGIN; INSERT INTO probe(value) VALUES ('ok'); COMMIT;");
  const row = db.prepare("SELECT value FROM probe WHERE id = 1").get();
  db.close();
  return { ok: row?.value === "ok" };
}
```

Update every bootstrap message, package engine, CI minimum lane, and Doctor action from 22.13 to 22.16.0. Recommend `24` through detected version managers.

- [ ] **Step 4: Run focused tests and commit the runtime slice**

Run: `node --test test/check-node.test.js test/install-bootstrap.test.js test/db.test.js`

Commit: `fix(install): enforce the node sqlite runtime contract`

### Task 2: Real Playwright provisioning

**Files:**
- Modify: `src/install/browser.js`
- Modify: `src/install/engine.js`
- Modify: `scripts/install.js`
- Modify: `Makefile`
- Test: `test/install-browser.test.js`
- Test: `test/install-engine.test.js`

**Interfaces:**
- Produces: launch probe results with `BROWSER_READY`, `PLAYWRIGHT_SYSTEM_DEPS_REQUIRED`, or `PLAYWRIGHT_BROWSER_INSTALL_REQUIRED`.
- Consumes: installed `versionDir`, absolute Node path, and stable installer result schema.

- [ ] **Step 1: Write failing launch and recovery tests**

```js
const result = await ensureChromiumRuntime({
  probeBrowser: async () => ({ ok: false, reason: "system-deps", detail: "lib missing" }),
  installBrowser: async () => ({ ok: true }),
});
assert.equal(result.status, "needs_user_action");
assert.equal(result.code, "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED");
```

- [ ] **Step 2: Run the focused tests and confirm RED**

Run: `node --test test/install-browser.test.js test/install-engine.test.js`

Expected: the existing file-only readiness and throwing failure contract do not satisfy the new assertions.

- [ ] **Step 3: Implement launch-probe provisioning and installer routing**

The probe imports Playwright from the installed runtime, executes `chromium.launch({ headless: true })`, then closes it. A missing binary triggers the bundled `playwright install chromium`; a Linux shared-library error returns the official `npx playwright install-deps chromium` guidance without executing it. Human resume routing recognizes browser actions; Agent JSON carries the same phase and code.

```js
const browser = await chromium.launch({ headless: true });
await browser.close();
return { ok: true, code: "BROWSER_READY" };
```

- [ ] **Step 4: Run focused tests and commit the browser slice**

Run: `node --test test/install-browser.test.js test/install-engine.test.js test/install-bootstrap.test.js`

Commit: `fix(install): verify a real playwright chromium launch`

### Task 3: Persistent WebUI service verification

**Files:**
- Modify: `src/install/service.js`
- Modify: `src/install/engine.js`
- Modify: `scripts/install-service.js`
- Test: `test/install-service.test.js`
- Test: `test/install-engine.test.js`

**Interfaces:**
- Produces: `{ ok, code, manager, registered, enabled, active, healthy }`.
- Consumes: stable CLI wrapper and WebUI health probe.

- [ ] **Step 1: Write failing manager-state tests**

```js
assert.equal(result.registered, true);
assert.equal(result.enabled, true);
assert.equal(result.active, true);
assert.equal(result.healthy, true);
assert.notEqual(result.manager, "background");
```

Add cases where systemd `is-enabled` or `is-active`, launchd `print`, and Task Scheduler read-back fail.

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `node --test test/install-service.test.js test/install-engine.test.js`

Expected: the background fallback and missing state read-back make the tests fail.

- [ ] **Step 3: Implement strict service-manager read-back**

After registration, query the native manager, then health. Remove `startDetached()` as a successful fallback. A missing Linux user systemd bus returns `SERVICE_MANAGER_REQUIRED`; registration/state failure returns `SERVICE_REGISTRATION_FAILED`; health failure returns `SERVICE_HEALTH_FAILED`.

```js
return {
  ok: registered && enabled && active && healthy,
  code: registered && enabled && active ? (healthy ? "OK" : "SERVICE_HEALTH_FAILED") : "SERVICE_REGISTRATION_FAILED",
  manager,
  registered,
  enabled,
  active,
  healthy,
};
```

- [ ] **Step 4: Run focused tests and commit the service slice**

Run: `node --test test/install-service.test.js test/install-engine.test.js`

Commit: `fix(install): require a persistent healthy webui service`

### Task 4: Completion state and actionable enhancements

**Files:**
- Modify: `src/doctor/completion.js`
- Modify: `src/doctor/index.js`
- Modify: `scripts/install.js`
- Modify: `src/install/path-integration.js`
- Test: `test/doctor-completion.test.js`
- Test: `test/doctor.test.js`
- Test: `test/install-user-environment.test.js`

**Interfaces:**
- Produces: `core_ready`, `enhancements_ready`, specific lark/automation action codes, and supported recovery commands.
- Consumes: local Doctor, online mailbox ping, selected enhancement configuration, and service health.

- [ ] **Step 1: Write failing completion and PATH tests**

```js
assert.equal(report.core_ready, true);
assert.equal(report.enhancements_ready, false);
assert.equal(report.next_actions.some((item) => item.code === "INSTALL_LARK_CLI"), true);
assert.equal(report.next_actions.some((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT"), true);
```

Add a shell-profile case proving the managed PATH block reaches both zsh login and portable profile behavior without duplication.

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `node --test test/doctor-completion.test.js test/doctor.test.js test/install-user-environment.test.js`

- [ ] **Step 3: Implement terminal-state separation and exact actions**

Missing lark uses `INSTALL_LARK_CLI`; missing auth uses `AUTHENTICATE_LARK_CLI`; selected automation without a receipt uses `HANDOFF_AUTOMATION_TO_AGENT` with the canonical natural-language request. Replace obsolete `zy-mail setup` and source-build Doctor actions with `./install.sh`, `zy-mail onboard --if-needed`, or `zy-mail login` as appropriate.

```js
report.core_ready = baseline.status === "ready" && mailbox.status === "ready";
report.enhancements_ready = enhancements.every((item) => item.status !== "needs_action" && item.status !== "unknown");
nextActions.push(action("HANDOFF_AUTOMATION_TO_AGENT", AUTOMATION_HANDOFF, { interactive: true }));
```

- [ ] **Step 4: Run focused tests and commit the completion slice**

Run: `node --test test/doctor-completion.test.js test/doctor.test.js test/install-user-environment.test.js test/install-bootstrap.test.js`

Commit: `fix(install): report core and enhancement readiness separately`

### Task 5: Human, Agent, Skill, and release contract

**Files:**
- Modify: `docs/INSTALL.md`
- Modify: `docs/AGENT_INSTALL.md`
- Modify: `docs/DEVELOPMENT.md`
- Modify: `docs/specs/installation-experience.md`
- Modify: `skill/SKILL.md`
- Modify: `scripts/verify-release.js`
- Modify: `CHANGELOG.md`
- Test: installation documentation and release tests under `test/`

**Interfaces:**
- Produces: one positive terminal journey for humans and one structured resumable journey for Agents.
- Consumes: stable codes and state fields from Tasks 1–4.

- [ ] **Step 1: Write failing documentation contract tests**

```js
assert.doesNotMatch(skillText, /^\s*url\s*=.*webmail/m);
assert.doesNotMatch(skillText, /^\s*cli\s*=.*lark-cli/m);
assert.match(installText, /Node\.js 24 LTS/);
assert.match(agentText, /HANDOFF_AUTOMATION_TO_AGENT/);
```

- [ ] **Step 2: Run focused documentation tests and confirm RED**

Run: `node --test test/install-docs.test.js test/install-configuration-contract.test.js test/install-release-contract.test.js`

- [ ] **Step 3: Rewrite the supported installation narratives**

Document the Node 24 LTS recommendation and 22.16.0 minimum, browser prerequisite recovery, human 2FA handoff, strict WebUI service completion, optional lark guidance, Agent automation read-back/receipt, and final `doctor --online` acceptance. Extend release verification without registering a real service on the developer machine.

```js
assert.equal(installedSqliteProbe.ok, true);
assert.equal(installedBrowserProbe.ok, true);
assert.equal(agentResult.schema_version, 1);
assert.ok(["ready", "needs_user_action"].includes(agentResult.status));
```

- [ ] **Step 4: Run focused tests and commit the documentation/release slice**

Run: `node --test test/install-docs.test.js test/install-configuration-contract.test.js test/install-release-contract.test.js test/release-build.test.js`

Commit: `docs: close the human and agent installation journeys`

### Task 6: Full verification and protected-file audit

**Files:**
- Verify only: `docs/product_guide.html`
- Verify: all files changed in Tasks 1–5

**Interfaces:**
- Consumes: all preceding implementation and tests.
- Produces: fresh completion evidence and an unchanged protected-file digest.

- [ ] **Step 1: Run project verification**

Run: `npm run verify`

- [ ] **Step 2: Build and verify the distributed release**

Run: `npm run release:build`

Run: `npm run release:verify`

- [ ] **Step 3: Audit prohibited configuration and Playwright boundaries**

Run: `rg -n "webmail_url|feishu_cli|playwright" src scripts skill docs/INSTALL.md docs/AGENT_INSTALL.md`

Confirm only supported compatibility/error references and the approved Playwright entry points remain.

- [ ] **Step 4: Verify the protected file and final diff**

Run: `shasum -a 256 docs/product_guide.html`

Expected: `7bac000ac9f830c34a3ba9251e06d5be8e4b37c194d88e932b2741813cdd19e4`.

Run: `git diff --check`

Run: `git status --short`

Confirm `docs/product_guide.html` remains only the user's pre-existing modification and is absent from every implementation commit.
