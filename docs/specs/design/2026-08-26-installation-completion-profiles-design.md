---
title: Installation Completion Profiles Design
date: 2026-08-26
status: reference
---

# Installation Completion Profiles Design

**Date:** 2026-08-26
**Status:** Implemented; configuration field ownership superseded by `../2026-08-26-installation-config-ownership-design.md`
**Supersedes:** The readiness and documentation portions of `../docs/specs/installation-experience.md`; the user-local runtime, rollback, packaging, and secret boundaries remain unchanged.

> Historical boundary: Sections 7 and 8 describe the earlier flat configuration contract. The configuration-ownership design is authoritative for fixed, discovered, user-owned, and Agent-generated values.

## 1. Goal

Every human user and installation Agent can take Zy-Mail from an extracted user package to an honest, usable terminal state:

1. the required local runtime is ready;
2. the Coremail session is verified online without reading or changing mail;
3. every enhancement the user enables is configured and checked;
4. every enhancement the user leaves off is reported as a valid disabled terminal state;
5. the final receipt states exactly what is ready, disabled, externally managed, or still actionable.

The primary installation documentation uses positive, outcome-first language. Safety boundaries and recovery guidance remain explicit, but follow the successful path instead of leading it.

## 2. Design Principles

- Preserve the existing `status`, `phase`, `exit_code`, and single-JSON stdout contract.
- Extend existing JSON objects additively; existing Agents can continue reading the fields they already use.
- A copied file, registered service, or present Session file is intermediate evidence, not completion.
- Installation does not fetch mail, change read state, send mail, deploy notes, or send notifications.
- Passwords, verification codes, cookies, SID values, tokens, and complete environment dumps never enter argv, config JSON, logs, or chat.
- User-local versioned runtime, stable wrapper, service health gate, and rollback behavior remain unchanged.
- Optional means selectable, not undocumented. `disabled` is a valid terminal state; a selected but unhealthy enhancement is `needs_action`.
- Current user data and unrelated worktree changes are preserved.

## 3. Completion Model

### 3.1 Layers

Zy-Mail exposes three completion layers:

| Layer | Meaning | Required for complete installation |
|---|---|---:|
| `baseline` | Runtime, CLI, Chromium, Skill, configuration, credential backend, local Session shape, SQLite data directory, WebUI assets, stable service and localhost health | Yes |
| `mailbox` | A read-only Coremail session ping succeeds with the persisted Session | Yes |
| `enhancements` | Classification preferences, Obsidian, Feishu, and external Agent automation | Only when enabled |

The existing top-level `status=ready` means `baseline=ready`, `mailbox=ready`, and every enabled enhancement is `ready` or `external_ready`. Disabled enhancements do not block readiness.

### 3.2 Enhancement states

Each enhancement reports:

- `ready`: selected and locally verified;
- `external_ready`: selected, configured by an external system, and accompanied by a recorded verification receipt;
- `disabled`: not enabled; no action is required;
- `needs_action`: enabled but incomplete or unhealthy;
- `unknown`: evidence is temporarily unavailable; completion is not claimed.

### 3.3 Additive result shape

Human-readable output renders the same model as a checklist. JSON results add a `completion` object:

```json
{
  "status": "ready",
  "phase": "verification",
  "exit_code": 0,
  "completion": {
    "overall": "ready",
    "baseline": { "status": "ready" },
    "mailbox": { "status": "ready", "checked_online": true },
    "enhancements": [
      { "id": "classification", "status": "ready" },
      { "id": "obsidian", "status": "disabled" },
      { "id": "feishu", "status": "disabled" },
      { "id": "automation", "status": "external_ready" }
    ]
  }
}
```

Exit codes keep their meanings:

- `0`: complete terminal state;
- `10`: installed and recoverable required or non-automation user action remains; the sole non-blocking automation handoff keeps `status=needs_user_action` but returns `0`;
- `20`–`23`: mechanical, service, or final verification failure as currently defined.

## 4. Required Installation Flow

### 4.1 Human flow

The human runs one platform command. The shared installer:

1. validates Node.js/npm and the release checksum;
2. installs the user-local runtime, Chromium, CLI wrapper, PATH entry, and Agent Skill;
3. runs the interactive identity, credential, and browser authentication flow for missing items;
4. activates the stable runtime and verifies the WebUI service through `/api/health`;
5. performs a read-only Coremail online Session ping;
6. offers the enhancement checklist and configures the selected items;
7. prints a final completion receipt.

An interrupted step is resumed by running the same installer command. A user who keeps all enhancements disabled still reaches a complete, explicitly described terminal state.

### 4.2 Agent flow

The Agent runs the existing JSON entry point. It:

1. completes every mechanical step allowed by the installer contract;
2. asks the user only for missing non-secret choices and values;
3. writes approved non-secret values through stdin JSON;
4. yields control for password entry, third-party authentication, or Coremail 2FA;
5. resumes by rerunning the same installer command;
6. configures external automation through the host Agent product when selected;
7. declares completion only from a fresh result with `status=ready`, `exit_code=0`, and `completion.overall=ready`.

## 5. Online Mailbox Verification

### 5.1 Command

`zy-mail doctor --online [--json]` extends the existing read-only doctor report. It loads the persisted Session and calls the existing lightweight Coremail ping. It does not list, fetch, read, mark, analyze, or send mail and does not open a browser.

### 5.2 Result handling

- Successful ping: `mailbox.status=ready`.
- Explicit authentication rejection: `mailbox.status=needs_action`, with `zy-mail login` as the recovery action.
- Network/DNS/timeout failure: `mailbox.status=unknown`, with a retry action; it is never mislabeled as an authentication failure.
- Missing Session: the existing onboarding authentication phase remains authoritative.

The installer registers and health-checks the local service before returning an online or enhancement action. This leaves the local WebUI available while the user completes a recoverable external step.

## 6. Enhancement Profiles

### 6.1 Classification preferences

Classification enhancement is enabled when at least one watched sender or keyword is configured. Readiness requires normalized non-empty string arrays with placeholder values removed. Empty arrays mean the standard P0/P2 behavior remains active and the preference enhancement is disabled.

Human onboarding offers watched senders and keywords as optional comma-separated inputs. Agents can write them through the non-secret configuration interface.

### 6.2 Obsidian

Obsidian is enabled by `obsidian.vault_path`. Readiness requires:

- the expanded vault path exists and is a directory;
- the current user can read and write the vault;
- configured output directories resolve inside the vault.

Doctor remains read-only and does not create the vault. The completion action tells the user how to select an existing vault and rerun verification. Actual note deployment is not triggered during installation.

### 6.3 Feishu

Feishu is enabled by `user.feishu_open_id`. Readiness requires:

- a non-empty user identifier;
- a resolvable executable whose basename is exactly `lark-cli` or `lark-cli.exe`;
- a successful bounded, read-only authentication status command;
- `feishu.as` is either `user` or `bot`; `chat_id` remains an optional bot group target, with direct delivery to the configured user when it is empty.

Installation never sends a test message automatically. The guide provides an optional, explicitly approved test-card step after local readiness.

### 6.4 External Agent automation

Agent scheduling remains external by architecture. It is enabled when the automation receipt contains:

- provider name;
- patrol schedule identifier;
- daily schedule identifier;
- last verification timestamp.

The installing Agent creates or verifies two schedules using the host product's supported automation mechanism, lists them back, and records the non-secret receipt only after verification. Doctor reports `external_ready` and makes the evidence boundary explicit; it does not pretend to query every possible scheduler.

Receipts older than 30 days report `needs_action` with an action to list and re-verify both schedules. This prevents a permanent green status from a one-time setup claim.

Canonical schedules:

- patrol: workdays, 09:00–21:00 Asia/Shanghai, every 90 minutes;
- daily: workdays, 08:00 Asia/Shanghai.

The public guide supplies canonical Agent prompts that invoke the Zy-Mail Skill instead of embedding pipeline internals.

## 7. Non-Secret Configuration Contract

`zy-mail configure --stdin-json` remains strict, size-bounded, atomic, and secret-rejecting. It additively accepts:

- `name`, `email`, `webmail_url`;
- `watched_senders`, `watched_keywords`;
- `obsidian_vault_path`, `obsidian_email_dir`;
- `feishu_open_id`, `feishu_cli`, `feishu_mode`, `feishu_chat_id`;
- `automation_provider`, `automation_patrol_id`, `automation_daily_id`, `automation_verified_at`.

Arrays and strings have explicit length/count limits. Paths reject NUL/control characters and must remain user-supplied; the Agent does not guess them. HTTPS remains mandatory for Webmail. Secret-shaped and unknown fields remain rejected.

Configured external tools are never passed to a shell. The completion checker resolves only the allowlisted `lark-cli` executable name, supplies a fixed argument array, and enforces a timeout.

Empty optional values disable the corresponding enhancement without deleting unrelated configuration.

## 8. Doctor and Onboarding Responsibilities

### 8.1 Doctor

The existing local checks remain synchronous and backward compatible. A new completion layer owns asynchronous checks for the localhost WebUI health endpoint, Coremail Session ping, and external tools. CLI invocation itself proves the active wrapper can start; the completion layer additionally checks the registered Skill entry and the running WebUI. Both human and JSON formatters consume the same structured result.

Every non-ready check includes a concrete action. Optional checks no longer use `action: null` when selected but unhealthy.

### 8.2 Onboarding

Onboarding becomes a positive four-stage journey:

1. identity and Webmail;
2. secure credentials;
3. Coremail browser authentication;
4. productivity enhancements.

`zy-mail onboard --if-needed` completes missing required stages and offers enhancement configuration. `zy-mail onboard --enhancements` revisits only stage four. It never turns disabled enhancements into blockers without the user's selection.

## 9. Documentation Information Architecture

### 9.1 Human installation guide

`../docs/INSTALL.md` uses this order:

1. completion outcome;
2. one-command installation;
3. required configuration journey;
4. enhancement choice table;
5. final receipt and verification;
6. upgrade/repair;
7. safety and troubleshooting appendix.

### 9.2 Agent installation guide

`../docs/AGENT_INSTALL.md` uses this order:

1. completion objective;
2. deterministic state machine;
3. non-secret input schema;
4. interactive handoff and resume;
5. enhancement completion;
6. final receipt;
7. safety and side-effect boundaries.

Normative prohibitions remain in the safety section, but the successful flow is the dominant narrative.

### 9.3 Supporting documents

- `../README.md` presents the terminal outcome before commands.
- `../docs/USER_GUIDE.md` contains complete configuration and verification recipes.
- `../AGENTS.md` and `../skill/SKILL.md` use the same completion vocabulary and Agent contract.
- `config/user.example.toml` contains neutral empty defaults instead of organization-specific placeholder classifications.

## 10. Error and Recovery Semantics

- Required local configuration missing: `needs_user_action`, existing onboarding phases.
- Mailbox authentication rejected: `needs_user_action`, authentication phase.
- Mailbox temporarily unreachable: recoverable verification action, no browser launch and no destructive cleanup.
- Enabled enhancement invalid: local service stays installed; result names the enhancement and the exact next action.
- Service health failure: existing version rollback behavior remains authoritative.
- External automation not selected: `disabled`.
- External automation selected without a verified receipt: `needs_action`.

## 11. Verification Strategy

### 11.1 Unit and contract tests

- Red/green tests for every new non-secret configuration field and limit.
- Doctor completion tests for ready, disabled, selected-unhealthy, authentication failure, and transient network states.
- Installer engine tests proving service readiness is preserved while online/enhancement action remains.
- Agent stdout remains exactly one JSON document.
- Secret redaction and rejection tests cover nested and string-embedded values.

### 11.2 Documentation tests

Static tests require the human and Agent guides to contain:

- outcome-first opening;
- required journey;
- enhancement matrix;
- mailbox online verification;
- explicit disabled terminal state;
- final completion receipt;
- safety/recovery sections after the main success path.

Tests also prevent documentation from claiming that patrol/daily schedules are installed by the WebUI service.

### 11.3 Release acceptance

The isolated release verifier continues to exercise checksum, offline package installation, Agent JSON, CLI, WebUI health, and rollback. It additionally verifies the additive completion schema using injected/local deterministic checks; it does not contact a real mailbox or third-party service.

## 12. Compatibility and Migration

- Existing user-local runtime and configuration remain valid.
- Existing Agent parsers can ignore the additive `completion` field.
- Existing optional configuration automatically maps to enabled enhancements.
- Missing optional sections map to `disabled` and do not block readiness.
- Existing configs with placeholder watched values are normalized as disabled until the user supplies real preferences.
- No database migration is required.

## 13. Out of Scope

- Silently installing or upgrading Node.js, npm, OS package managers, or `lark-cli`.
- Requesting sudo or changing system-wide npm prefixes.
- Handling secrets through Agent JSON or chat.
- Sending test mail, reading mail, marking mail read, deploying Obsidian, or sending Feishu during installation.
- Building a universal API for every external Agent scheduler.
- Changing mail analysis, WebUI product behavior, or pipeline semantics.

## 14. Acceptance Criteria

The work is complete when:

1. a fresh human user can follow one positive guide from prerequisites through the final receipt;
2. an Agent can complete every mechanical and non-secret step, pause safely for interactive work, resume, and produce the same receipt;
3. local readiness, online mailbox readiness, and selected enhancement readiness are distinguishable;
4. enabled Obsidian and Feishu configurations have real local checks and recovery actions;
5. external automation has canonical schedules, prompts, and a verified receipt boundary;
6. disabled enhancements are explicit successful terminal states;
7. primary docs no longer imply that WebUI service installation creates Agent schedules;
8. the complete test, build, documentation, security, and isolated release gates pass;
9. `docs/product_guide.html` user changes remain untouched.
