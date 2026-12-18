---
title: Installation Configuration Ownership Design
date: 2026-08-26
status: reference
---

# Installation Configuration Ownership Design

**Date:** 2026-08-26
**Status:** Implemented and verified

## 1. Goal

Zy-Mail installation asks humans and Agents only for values they genuinely own. Product invariants remain fixed, machine-discoverable values are discovered automatically, and external-system evidence is generated only by the responsible Agent after verification.

The resulting installation remains resumable and reports `completion.overall=ready` only when required capabilities and every selected enhancement reach an honest terminal state.

## 2. Root Cause

The current flat `configure --stdin-json` contract mixes four different ownership classes:

1. product-fixed values;
2. machine-discoverable values;
3. user choices;
4. Agent-generated verification evidence.

That makes fixed values such as the product Webmail endpoint appear optional, asks humans for executable paths and automation receipt fields, and provides no durable state for “automation selected but not yet created.” Documentation and tests then reproduce the same incorrect model.

## 3. Ownership Model

### 3.1 Product-fixed values

These values are defined once in code and are not accepted by the public configuration command:

| Value | Fixed result |
|---|---|
| Coremail Webmail URL | private product profile |
| Coremail API base | derived from the fixed Webmail URL |
| Automation timezone | `Asia/Shanghai` |
| Patrol schedule | workdays, 09:00–21:00, every 90 minutes |
| Daily schedule | workdays, 08:00 |
| Credential service name | private product profile |
| Credential account | derived from `user.email` unless an existing advanced legacy configuration explicitly overrides it |

`[webmail].url` remains readable as legacy data but no longer controls runtime behavior. It is not deleted automatically.

### 3.2 Machine-discoverable values

`lark-cli` is resolved without asking the human or installation Agent for a path:

1. an existing legacy `[feishu].cli` value whose basename is `lark-cli`/`lark-cli.exe`;
2. the current process `PATH`;
3. supported platform-standard locations such as `/opt/homebrew/bin/lark-cli` and `/usr/local/bin/lark-cli` on macOS;
4. otherwise the command name `lark-cli`, which completion reports as actionable when unavailable.

New `feishu_cli` input is rejected. Existing safe overrides remain compatible.

### 3.3 User-owned values

Humans may set these through onboarding; Agents may write only user-confirmed values through stdin JSON:

- `name`, `email`;
- `watched_senders`, `watched_keywords`;
- `obsidian_vault_path`, `obsidian_email_dir`;
- `feishu_open_id`, `feishu_mode`, `feishu_chat_id`;
- `automation_enabled`.

`obsidian_email_dir` is explicitly user-configurable. Readiness continues to require that it resolve inside the selected Vault.

### 3.4 Agent-generated evidence

These fields are never requested from a human. The installing Agent writes them only after creating and reading back the external schedules:

- `automation_provider`;
- `automation_patrol_id`;
- `automation_daily_id`;
- `automation_verified_at`.

The fields remain accepted by the Agent stdin boundary because they are its non-secret output, not user input.

## 4. Revised Public Contract

`zy-mail configure --stdin-json` remains atomic, strict, size-bounded and secret-rejecting. It accepts the user-owned fields and Agent-generated receipt fields above.

It rejects:

- `webmail_url`, because the endpoint is fixed;
- `feishu_cli`, because executable discovery belongs to the system;
- all unknown or secret-shaped fields.

`obsidian_email_dir` remains accepted and retains its safe relative-path validation.

The configuration schema records each accepted field's owner (`user` or `agent_receipt`). Tests and Agent documentation consume the same ownership vocabulary.

## 5. Automation Selection and Receipt State

`[automation].enabled` is the durable user selection:

- missing/`false`: automation is `disabled`;
- `true` with incomplete or stale receipt: `needs_action`;
- `true` with complete receipt verified within 30 days: `external_ready`.

Migration behavior:

- an existing receipt with `provider` and no `enabled` key implies enabled;
- an explicit `enabled=false` disables local completion requirements;
- disabling external automation is completed by the installation Agent only after it disables or removes both schedules and verifies the result; onboarding does not silently disable live external schedules.

Human onboarding asks only whether a previously disabled automation enhancement should be selected. It does not ask for provider, schedule IDs or verification time. Once selected, the final receipt directs the user to an installation Agent until the external schedules are verified.

## 6. Human Journey

The required identity stage asks for name and email only. The fixed Webmail endpoint is stated as an achieved product fact, not rendered as an input.

The enhancement stage behaves as follows:

- classification: ask for optional watched senders and keywords;
- Obsidian: ask for existing Vault path and user-selected relative email directory;
- Feishu: ask for open ID, user/bot mode and optional bot chat ID; discover `lark-cli` automatically;
- automation: ask whether to select it only when currently disabled; external creation, verification and disabling are delegated to the installation Agent.

Every prompt maps to a real user decision.

## 7. Agent Journey

The Agent:

1. receives user-owned values only when the user supplies or confirms them;
2. never asks for Webmail URL, executable paths, schedule syntax, schedule IDs or timestamps as though they were equivalent user preferences;
3. uses the fixed canonical schedules from the installation contract;
4. creates or updates schedules through the host scheduler;
5. lists them back and verifies enabled state, timezone, cadence and prompt;
6. writes `automation_enabled=true` and the generated receipt fields;
7. declares completion only after a fresh installer result reports `completion.overall=ready`.

When the user requests automation disablement, the Agent disables/removes both external schedules, verifies their terminal state, then writes `automation_enabled=false` and clears the receipt fields.

## 8. Template and Documentation Boundaries

The default user template leads with fields the user owns. Fixed, derived and generated fields are omitted from the ordinary editing path.

Advanced legacy settings remain documented separately where compatibility requires them, but they are not presented as installation questions.

Primary installation documentation includes an ownership table. The Agent guide separates “user-confirmed input” from “Agent-generated receipt.” Historical specs are marked superseded where their field lists conflict with this design.

The tracked `docs/product_guide.html` contains a stale `make setup` instruction. Its current unrelated user modifications must be preserved; implementation changes only that exact instruction and does not regenerate or replace the file.

## 9. Compatibility

- Existing identity, watched, Obsidian and Feishu settings remain valid.
- Existing `obsidian.email_dir` remains user-controlled.
- Existing safe `feishu.cli` remains a legacy discovery hint, but new public writes are rejected.
- Existing automation receipts imply enabled when `enabled` is absent.
- Existing `[webmail].url` text is preserved but ignored by runtime behavior.
- No database migration is required.

## 10. Security and Side Effects

- Installation does not read, fetch, mark or send mail.
- Automation IDs and timestamps are non-secret evidence, but are written only after external verification.
- Configured executable strings are never passed through a shell.
- Only allowlisted `lark-cli` basenames may execute, with fixed argument arrays and timeouts.
- No user data or unrelated worktree change is overwritten.

## 11. Verification

Regression tests must prove:

1. `webmail_url` and new `feishu_cli` writes are rejected;
2. runtime always uses the fixed Webmail endpoint even when legacy config disagrees;
3. `obsidian_email_dir` remains configurable and must remain inside the Vault;
4. onboarding never asks for Webmail URL, `lark-cli`, automation provider, IDs or timestamp;
5. onboarding still asks for the Obsidian email directory;
6. automation selection without a receipt blocks completion;
7. a fresh verified receipt produces `external_ready`;
8. legacy receipts remain enabled;
9. docs distinguish user input from generated evidence and contain no stale public `make setup` path;
10. the full verification, security audit, distribution build and isolated release verifier pass.

## 12. Acceptance Criteria

The correction is complete when every exposed installation value has exactly one owner, every prompt represents a real user decision, fixed/discovered/generated values cannot be mistaken for optional user configuration, existing compatible data is preserved, and both human and Agent installations still reach an honest final receipt.
