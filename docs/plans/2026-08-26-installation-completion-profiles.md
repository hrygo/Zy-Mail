# Installation Completion Profiles Implementation Plan

> Historical implementation plan: its flat configuration-field examples are superseded by `docs/specs/design/2026-08-26-installation-config-ownership-design.md`.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give human users and installation Agents one resumable path to an honest final receipt covering the required runtime, online mailbox connectivity, and every enabled enhancement.

**Architecture:** Keep the existing synchronous doctor and installer JSON fields compatible, then add a focused asynchronous completion checker for localhost health, Coremail ping, optional integrations, and external automation receipts. Extend the atomic stdin configuration writer and onboarding wizard so both human and Agent paths can supply the same non-secret enhancement settings, and make the installer run completion verification only after the stable WebUI service is healthy.

**Tech Stack:** Node.js ESM `>=22.13`, built-in `node:test`, built-in filesystem/process/fetch APIs, existing TOML loader, existing Coremail `pingSession`, POSIX shell, PowerShell 5.1+, Markdown documentation tests.

**Spec:** `docs/specs/design/2026-08-26-installation-completion-profiles-design.md`

## Global Constraints

- Preserve `status`, `phase`, `exit_code`, and single-JSON stdout; new fields are additive.
- Installation never reads or changes mail, sends mail/Feishu, deploys Obsidian, or opens a browser in Agent mode.
- Secrets never enter argv, stdin JSON configuration, logs, completion receipts, or chat.
- Missing optional sections are `disabled` and do not block completion.
- Enabled enhancements must be verified or return an actionable non-ready state.
- Keep the user-local runtime, stable wrapper, service health gate, and rollback behavior unchanged.
- Do not modify or stage `docs/product_guide.html`.
- Follow red-green TDD for every behavior change and make atomic commits.

---

### Task 1: Extend the atomic non-secret configuration model

**Files:**
- Modify: `src/setup/config-writer.js`
- Modify: `src/config.js`
- Modify: `config/user.example.toml`
- Modify: `test/configure-cli.test.js`

**Interfaces:**
- Consumes: existing `configureFromObject(input)`, `updateConfigKeys(updates)`, `reloadConfig()`, and the existing flat Agent stdin JSON contract.
- Produces: partial, atomic enhancement updates through `configureFromObject(input)`; `config.automation`; normalized `config.watched`; the original identity fields remain accepted unchanged.

- [ ] **Step 1: Write failing tests for partial enhancement configuration**

Add tests that first create identity config, then call:

```js
configureFromObject({
  watched_senders: ["Alice", "alice@example.com"],
  watched_keywords: ["预算", "架构"],
  obsidian_vault_path: "/tmp/example-vault",
  obsidian_email_dir: "3-Resources/邮件",
  feishu_open_id: "ou_example",
  feishu_cli: "/usr/local/bin/lark-cli",
  feishu_mode: "user",
  feishu_chat_id: "",
  automation_provider: "codex",
  automation_patrol_id: "patrol-1",
  automation_daily_id: "daily-1",
  automation_verified_at: "2026-08-26T12:00:00+08:00",
});
reloadConfig();
assert.deepEqual(config.watched.senders, ["Alice", "alice@example.com"]);
assert.equal(config.obsidian.vaultPath, "/tmp/example-vault");
assert.equal(config.feishu.userId, "ou_example");
assert.equal(config.automation.provider, "codex");
```

Also prove optional-only updates preserve identity and unrelated comments.

- [ ] **Step 2: Run the focused tests and confirm red state**

Run `node --test test/configure-cli.test.js`.

Expected: failures for unsupported enhancement fields and missing `config.automation`.

- [ ] **Step 3: Add strict validation tests**

Cover these exact boundaries:

```js
assert.throws(() => configureFromObject({ watched_senders: "Alice" }), /array/i);
assert.throws(() => configureFromObject({ watched_keywords: ["x".repeat(201)] }), /too long/i);
assert.throws(() => configureFromObject({ watched_senders: Array(101).fill("x") }), /too many/i);
assert.throws(() => configureFromObject({ obsidian_vault_path: "bad\0path" }), /control/i);
assert.throws(() => configureFromObject({ feishu_mode: "admin" }), /user or bot/i);
assert.throws(() => configureFromObject({ automation_verified_at: "yesterday" }), /ISO/i);
assert.throws(() => configureFromObject({ token: "secret" }), /unsupported/i);
```

New config creation without `name` and `email` must still fail; an existing config permits optional-only updates.

- [ ] **Step 4: Implement section-aware TOML updates**

Add these focused helpers in `config-writer.js`:

```js
function tomlValue(value) {
  if (Array.isArray(value)) return `[${value.map((item) => `"${escapeTomlString(item)}"`).join(", ")}]`;
  return `"${escapeTomlString(value)}"`;
}

function setSectionKey(content, section, key, value) {
  const lines = content.split("\n");
  const header = `[${section}]`;
  let start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) {
    if (lines.at(-1)?.trim()) lines.push("");
    lines.push(header, `${key} = ${tomlValue(value)}`);
    return `${lines.join("\n").trimEnd()}\n`;
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s*\[[^#]/.test(lines[index])) { end = index; break; }
  }
  const pattern = new RegExp(`^\\s*#?\\s*${key}\\s*=`);
  const existing = lines.slice(start + 1, end).findIndex((line) => pattern.test(line));
  const rendered = `${key} = ${tomlValue(value)}`;
  if (existing >= 0) lines[start + 1 + existing] = rendered;
  else lines.splice(end, 0, rendered);
  return lines.join("\n");
}

const CONFIGURE_SCHEMA = Object.freeze({
  name: { section: "user", key: "name", type: "string" },
  email: { section: "user", key: "email", type: "email" },
  webmail_url: { section: "webmail", key: "url", type: "https" },
  watched_senders: { section: "watched", key: "senders", type: "string-array" },
  watched_keywords: { section: "watched", key: "keywords", type: "string-array" },
  obsidian_vault_path: { section: "obsidian", key: "vault_path", type: "path" },
  obsidian_email_dir: { section: "obsidian", key: "email_dir", type: "relative-path" },
  feishu_open_id: { section: "user", key: "feishu_open_id", type: "string" },
  feishu_cli: { section: "feishu", key: "cli", type: "path-or-command" },
  feishu_mode: { section: "feishu", key: "as", type: "feishu-mode" },
  feishu_chat_id: { section: "feishu", key: "chat_id", type: "string" },
  automation_provider: { section: "automation", key: "provider", type: "string" },
  automation_patrol_id: { section: "automation", key: "patrol_schedule_id", type: "string" },
  automation_daily_id: { section: "automation", key: "daily_schedule_id", type: "string" },
  automation_verified_at: { section: "automation", key: "verified_at", type: "iso-date" },
});
```

Keep the input cap in `bin/zy-mail.js`; cap arrays at 100 elements, each value at 200 characters, general strings at 2,048 characters, and email at 320 characters. Reject control characters in paths and `..` in `obsidian_email_dir`.

- [ ] **Step 5: Expose normalized config getters**

In `src/config.js`, add:

```js
get automation() {
  const value = raw.automation || {};
  if (!value.provider) return null;
  return {
    provider: value.provider,
    patrolScheduleId: value.patrol_schedule_id || "",
    dailyScheduleId: value.daily_schedule_id || "",
    verifiedAt: value.verified_at || "",
  };
}
```

Change the fresh template watched arrays to `[]`. For migration, return empty watched arrays only when both arrays exactly equal the old template defaults; do not remove any user-added rule.

- [ ] **Step 6: Run focused tests and commit**

Run `node --test test/configure-cli.test.js test/doctor-onboard.test.js` and expect all tests to pass.

Commit:

```bash
git add src/setup/config-writer.js src/config.js config/user.example.toml test/configure-cli.test.js
git commit -m "feat: configure installation enhancements safely"
```

---

### Task 2: Add the asynchronous completion checker

**Files:**
- Create: `src/doctor/completion.js`
- Create: `test/doctor-completion.test.js`
- Modify: `src/doctor/index.js`
- Modify: `bin/zy-mail.js`
- Modify: `test/doctor-onboard.test.js`

**Interfaces:**
- Consumes: `runDoctorChecks()`, `pingSession(session, options)`, `config`, `paths`, localhost `/api/health`, and `lark-cli auth status --verify --json`.
- Produces: `runCompletionChecks(options): Promise<CompletionReport>` and `formatCompletionReport(report): string`; CLI `zy-mail doctor --online [--json]`.

- [ ] **Step 1: Write failing pure-state tests**

Define tests against the planned API with injected adapters:

```js
const report = await runCompletionChecks({
  localReport: { status: "ready", checks: [] },
  session: { sid: "sid", cookieString: "cookie" },
  pingImpl: async () => ({ ok: true, reason: "ok" }),
  webuiHealthImpl: async () => ({ ok: true }),
  skillReadyImpl: () => true,
  configImpl: { watched: { senders: [], keywords: [] }, obsidian: null, feishu: null, automation: null },
});
assert.equal(report.overall, "ready");
assert.equal(report.mailbox.status, "ready");
assert.deepEqual(report.enhancements.map((item) => item.status), ["disabled", "disabled", "disabled", "disabled"]);
```

Add separate cases for explicit auth rejection (`needs_action` + `zy-mail login`), request error (`unknown` + retry), unhealthy WebUI, and missing Skill.

- [ ] **Step 2: Run the new test and confirm red state**

Run `node --test test/doctor-completion.test.js`.

Expected: module-not-found failure for `src/doctor/completion.js`.

- [ ] **Step 3: Write failing enhancement checks**

Cover:

- watched rule present → classification `ready`;
- missing Obsidian directory or failed `R_OK | W_OK` → `needs_action`;
- Obsidian output path escaping the vault → `needs_action`;
- Feishu CLI missing → `needs_action`;
- Feishu CLI basename other than `lark-cli`/`lark-cli.exe` → `needs_action` without process execution;
- `lark-cli auth status --verify --json` exit `0` → `ready`, non-zero → `needs_action`;
- complete automation receipt within 30 days → `external_ready`;
- missing schedule ID or receipt older than 30 days → `needs_action`.

- [ ] **Step 4: Implement `runCompletionChecks`**

Use this stable return shape:

```js
{
  overall: "ready" | "needs_action" | "unknown",
  baseline: { status, checks },
  mailbox: { status, checked_online: true, message, action },
  enhancements: [{ id, status, message, action }],
  next_actions: [{ code, command, interactive, secret }],
}
```

Map `pingSession` results explicitly: `api-rejected` is authentication action, `request-error`/`invalid-response` are retryable unknown, and `missing-session` is authentication action. Redact all process errors before returning them.

Resolve only an executable whose basename is `lark-cli` or `lark-cli.exe`. Use `spawnSync(cli, ["auth", "status", "--verify", "--json"], { encoding: "utf8", timeout: 10_000, shell: false })` only for enabled Feishu. Never execute any other configured executable or pass a configured string through a shell.

- [ ] **Step 5: Wire `doctor --online` without changing default doctor**

Update the CLI branch so:

```js
const local = runDoctorChecks();
const report = args.includes("--online")
  ? await runCompletionChecks({ localReport: local })
  : local;
```

`doctor --json` remains the original local contract. `doctor --online --json` prints the completion report and exits `0` only for `overall=ready`.

- [ ] **Step 6: Run focused tests and commit**

Run `node --test test/doctor-completion.test.js test/doctor-onboard.test.js test/session-health.test.js`.

Commit:

```bash
git add src/doctor/completion.js src/doctor/index.js bin/zy-mail.js test/doctor-completion.test.js test/doctor-onboard.test.js
git commit -m "feat: verify complete installation readiness"
```

---

### Task 3: Integrate completion checks into the shared installer

**Files:**
- Modify: `src/install/engine.js`
- Modify: `scripts/install.js`
- Modify: `test/install-engine.test.js`
- Modify: `test/install-bootstrap.test.js`
- Modify: `scripts/verify-release.js`
- Modify: `test/release-package.test.js`

**Interfaces:**
- Consumes: `runCompletionChecks()`, healthy `installWebuiService()` result, existing onboarding status, existing activation/rollback flow.
- Produces: `runInstall({ completionStatusImpl })` results with additive `completion`; service remains healthy when a mailbox/enhancement action remains.

- [ ] **Step 1: Write failing installer sequencing tests**

Add a ready case proving the call sequence:

```js
["runtime", "browser", "wrapper", "onboard", "activate", "service", "path", "skill", "completion"]
```

and assert `result.completion.overall === "ready"`.

Add a selected-enhancement failure case where service health succeeds and completion returns `needs_action`; assert:

```js
assert.equal(result.status, "needs_user_action");
assert.equal(result.phase, "enhancements");
assert.equal(result.service.ok, true);
assert.equal(result.exit_code, 10);
```

- [ ] **Step 2: Run focused installer tests and confirm red state**

Run `node --test test/install-engine.test.js`.

Expected: no completion adapter invocation and no completion result.

- [ ] **Step 3: Add completion adapter after service activation**

Extend `runInstall` with:

```js
completionStatusImpl = async () => ({
  overall: "ready",
  baseline: { status: "ready" },
  mailbox: { status: "ready" },
  enhancements: [],
  next_actions: [],
}),
```

Call it only after service, PATH, and Skill succeed. Return `ready` when `completion.overall === "ready"`; return `needs_user_action` with healthy service and `completion.next_actions` otherwise; return verification exit `23` only when the checker throws or returns an invalid shape.

- [ ] **Step 4: Wire human resume actions**

In `scripts/install.js`, inject `runCompletionChecks`. Keep Agent mode non-interactive. Human mode performs at most one targeted handoff per installer invocation:

- baseline configuration/credentials → `zy-mail onboard --if-needed`;
- mailbox authentication → `zy-mail login`;
- enhancements → `zy-mail onboard --enhancements`;
- transient network unknown → print the retry action without opening a browser.

Rerun `runInstall` once after the interactive command and print the final receipt; never loop indefinitely.

- [ ] **Step 5: Extend isolated release expectations**

The release verifier's empty isolated HOME still terminates at `needs_user_action` before online contact. Add deterministic unit coverage for the completion result rather than contacting Coremail. Assert the JSON remains one object and includes either a valid `completion` object or the earlier onboarding phase.

- [ ] **Step 6: Run focused tests and commit**

Run `node --test test/install-engine.test.js test/install-bootstrap.test.js test/release-package.test.js`.

Commit:

```bash
git add src/install/engine.js scripts/install.js scripts/verify-release.js test/install-engine.test.js test/install-bootstrap.test.js test/release-package.test.js
git commit -m "feat: gate installer completion on operational readiness"
```

---

### Task 4: Add the human enhancement journey

**Files:**
- Modify: `src/onboard/index.js`
- Modify: `bin/zy-mail.js`
- Modify: `test/doctor-onboard.test.js`
- Modify: `test/configure-cli.test.js`

**Interfaces:**
- Consumes: enhanced `configureFromObject`, existing `ask`/`askSecret`, existing required three-stage onboarding.
- Produces: `runOnboard({ enhancementsOnly: true })`, public `zy-mail onboard --enhancements`, and positive four-stage human output.

- [ ] **Step 1: Write failing CLI and prompt-flow tests**

Test CLI help includes `--enhancements`. Extract the enhancement prompt into an injected-answer helper so tests do not need a TTY:

```js
const updates = await collectEnhancementConfig({
  askImpl: async (question) => answers.get(question),
  currentConfig: configFixture,
});
assert.deepEqual(updates.watched_senders, ["Alice", "Bob"]);
assert.equal(updates.obsidian_vault_path, "/tmp/vault");
```

Test declining each enhancement returns `{}` and leaves it disabled.

- [ ] **Step 2: Run focused tests and confirm red state**

Run `node --test test/doctor-onboard.test.js test/configure-cli.test.js`.

Expected: missing `collectEnhancementConfig`/flag failures.

- [ ] **Step 3: Implement the fourth onboarding stage**

Add `collectEnhancementConfig` with these prompts:

1. classification preferences: optional comma-separated watched senders/keywords;
2. Obsidian: optional existing vault path and email directory;
3. Feishu: optional open ID, CLI path/command, user/bot mode, optional group chat ID;
4. external automation: explain that the installing Agent records verified schedule IDs; human users can keep it disabled and revisit later.

Normalize comma-separated values with trim/dedup and delegate all validation/writes to `configureFromObject`.

- [ ] **Step 4: Add `--enhancements` routing and positive summary**

`enhancementsOnly` skips identity, secret, and browser stages. Normal interactive onboarding completes required stages, then offers enhancements. End with a checklist that says enabled items are ready/actionable and non-selected items are disabled successfully.

- [ ] **Step 5: Run focused tests and commit**

Run `node --test test/doctor-onboard.test.js test/configure-cli.test.js test/login-state.test.js`.

Commit:

```bash
git add src/onboard/index.js bin/zy-mail.js test/doctor-onboard.test.js test/configure-cli.test.js
git commit -m "feat: guide users through optional integrations"
```

---

### Task 5: Rewrite the installation documentation around final outcomes

**Files:**
- Modify: `docs/INSTALL.md`
- Modify: `docs/AGENT_INSTALL.md`
- Modify: `docs/USER_GUIDE.md`
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `skill/SKILL.md`
- Modify: `test/install-docs.test.js`

**Interfaces:**
- Consumes: completion JSON and commands delivered in Tasks 1–4.
- Produces: one positive human journey, one deterministic Agent journey, complete enhancement recipes, and consistent public terminology.

- [ ] **Step 1: Replace the old documentation tests with outcome tests**

Require these ordered headings in `INSTALL.md`:

```text
完成后你将获得
一条命令完成安装
完成必需配置
选择增强能力
查看最终验收单
升级与恢复
安全与排错
```

Require `AGENT_INSTALL.md` to place completion objective/state machine before the safety boundary, document every stdin field, use `doctor --online --json`, and require `completion.overall=ready`.

Add a negative assertion that primary docs do not say the WebUI service installs patrol/daily Agent schedules.

- [ ] **Step 2: Run the documentation tests and confirm red state**

Run `node --test test/install-docs.test.js`.

Expected: missing headings and completion terminology.

- [ ] **Step 3: Rewrite `INSTALL.md` as the canonical human journey**

Lead with the terminal receipt. Include Node/npm verification and platform recovery routes, Linux Secret Service prerequisites, one installer command per platform, the required journey, an enhancement matrix with enable/verify/disable/resume commands, `zy-mail doctor --online`, and a recovery appendix after the success path.

- [ ] **Step 4: Rewrite `AGENT_INSTALL.md` as a state machine**

Document mechanical install → non-secret configuration → interactive handoff → online verification → enhancements → external automation → final receipt. Include all stdin keys/limits, canonical schedules and Skill-level prompts, scheduler verification and receipt recording, exit codes, resumption, then safety boundaries.

- [ ] **Step 5: Align supporting docs**

Change `USER_GUIDE.md` from configuration snippets to enable/verify/disable recipes. Correct the automation statement: schedules are created by an external Agent scheduler, while the WebUI service only maintains Session and incremental local cache sync. Update README, AGENTS, and Skill terminology without duplicating implementation internals.

- [ ] **Step 6: Build docs, run tests, and commit**

Run:

```bash
node --test test/install-docs.test.js test/make-services.test.js
npm run docs:build
```

Commit:

```bash
git add docs/INSTALL.md docs/AGENT_INSTALL.md docs/USER_GUIDE.md README.md AGENTS.md skill/SKILL.md test/install-docs.test.js scripts/build-docs.js
git commit -m "docs: guide installations to a complete terminal state"
```

---

### Task 6: Curate release notes and run final gates

**Files:**
- Modify: `CHANGELOG.md`
- Modify: tests or implementation files only for defects revealed by verification

**Interfaces:**
- Consumes: all earlier tasks and the existing release gateway.
- Produces: a verified feature branch ready to merge without touching unrelated user changes.

- [ ] **Step 1: Add a user-impact changelog entry**

Record that installation distinguishes local, online mailbox, and enabled enhancement readiness; humans and Agents receive the same resumable final receipt; primary docs use outcome-first guidance.

- [ ] **Step 2: Run focused installation tests**

Run:

```bash
node --test test/configure-cli.test.js test/doctor-completion.test.js test/doctor-onboard.test.js test/install-engine.test.js test/install-bootstrap.test.js test/install-docs.test.js test/release-package.test.js
```

- [ ] **Step 3: Run the complete verification gate**

Run `npm run verify` and require Node tests, WebUI tests, production build, and documentation build to pass.

- [ ] **Step 4: Run security and supply-chain checks**

Run:

```bash
npm audit --audit-level=high
npm audit signatures
```

- [ ] **Step 5: Build and verify real release artifacts**

Run:

```bash
make dist
node scripts/verify-release.js
```

- [ ] **Step 6: Perform final scope and secret review**

Run:

```bash
git diff --check main...HEAD
git status --short
```

Confirm `docs/product_guide.html` remains an unstaged pre-existing user modification and is absent from every feature commit.

- [ ] **Step 7: Commit release notes and any verified corrections**

```bash
git add CHANGELOG.md
git commit -m "docs: record complete installation delivery"
```
