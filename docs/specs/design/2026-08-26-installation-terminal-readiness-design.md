---
title: Installation Terminal Readiness Design
date: 2026-08-26
status: reference
---

# Installation Terminal Readiness Design

**Date:** 2026-08-26
**Status:** Implemented and verified
**Builds on:** `../2026-08-26-installation-config-ownership-design.md`

## 1. Goal

The distributed Zy-Mail installer must lead a human or an Agent to an honest terminal state on a new machine. The mandatory result includes the CLI, distributed Skill, a launchable Playwright Chromium runtime, completed Coremail login/2FA with a persisted online Session, and a persistent healthy WebUI operating-system service. Optional enhancements remain guided and independently reportable.

## 2. Runtime compatibility contract

`node:sqlite` is shipped by Node.js, not as a separately versioned npm dependency. Zy-Mail uses the `DatabaseSync` `timeout` option, which is available from Node.js 22.16.0. Therefore:

- the hard minimum is Node.js `22.16.0`;
- the best-fit recommendation for end users is the latest patched Node.js 24 LTS;
- newer tested even-numbered lines may run Zy-Mail, but a Current release is not the default recommendation;
- versions below the hard minimum stop before package installation;
- the preflight also imports `node:sqlite`, creates an in-memory database, runs a transaction, and reads its result so a misleading version string cannot produce a ready result.

The same absolute `process.execPath` that passes preflight is embedded in the stable CLI wrapper. The WebUI service invokes that wrapper, so interactive CLI and background service use the same verified Node runtime.

## 3. Playwright readiness

Chromium readiness means a real headless launch and clean close from the installed version directory. An executable-path existence check is insufficient.

The installer first probes launch, installs the bundled Chromium when the browser is absent, then probes again. A remaining failure becomes a recoverable browser action with a stable code. Linux system-library failures point to Playwright's official `install-deps chromium` workflow; the installer never runs `sudo` itself. Human and Agent modes receive the same factual cause and retry entry. Password and 2FA remain visible human actions, and online Session verification remains mandatory after persistence.

## 4. WebUI system-service readiness

A detached child process is not a system service and can never satisfy installation readiness.

The supported managers are launchd on macOS, user systemd on Linux, and Task Scheduler on Windows. Installation must verify four facts:

1. the service definition is registered;
2. persistence is enabled for the user session or boot lifecycle;
3. the service is currently active;
4. `/api/health` returns the expected healthy response.

If Linux has no usable user systemd manager, installation reports a service prerequisite action and remains incomplete. It does not substitute a crontab or an untracked detached process. Manager-command failure and health failure retain distinct stable error codes.

## 5. Human and Agent boundary

The Agent performs all non-secret, non-interactive installation work. When Chromium OS prerequisites, a password, 2FA, or OS service prerequisites require a person, the result contains a precise phase, code, command, and retry entry. Human mode executes only safe interactive resumptions automatically.

The final result separates mandatory and optional truth:

- `core_ready=true` only when CLI, Skill, SQLite runtime, Chromium launch, local configuration, online mailbox Session, and persistent WebUI service all pass;
- `enhancements_ready=true` only when every user-selected enhancement passes;
- an unselected enhancement is `disabled`, not failed;
- a selected incomplete enhancement is `needs_action` without falsifying the mandatory result.

## 6. Optional enhancements

### 6.1 Classification and Obsidian

Onboarding continues to accept user-confirmed watched senders, keywords, Vault path, and the non-fixed `obsidian_email_dir`. Completion verifies that the Vault is readable/writable and every configured output directory remains inside it.

### 6.2 lark-cli

Zy-Mail does not install `lark-cli`, guess a distribution source, or ask for an executable path. If Feishu is selected and the CLI is absent, the result tells the human or Agent to install it from the organization's approved source, verify `lark-cli --version`, run `lark-cli auth login`, and repeat completion verification. Missing CLI and missing authentication use different action codes. This optional state does not block `core_ready`.

### 6.3 Agent automation

Human onboarding records only the user's selection. It then tells the user to ask the local Agent to complete Zy-Mail patrol and daily automation. The Agent uses the canonical schedules, reads both schedules back, records their IDs and verification time, and reruns online completion. Until that receipt exists, automation is selected and `needs_action`; it is never described as enabled and verified.

## 7. Additional audit corrections

- Human recovery routing includes Node, browser, authentication, service, and enhancement phases.
- Doctor recovery commands use the supported installer/onboarding entry points rather than obsolete `zy-mail setup` or source-build commands.
- Shell PATH integration covers the selected shell's login file and a portable profile without duplicating managed blocks.
- The distributed Skill contains no configurable Webmail endpoint or fixed `feishu.cli` example.
- Release verification proves the installed CLI and Skill, SQLite smoke probe, Chromium launch boundary, WebUI health, and structured readiness contract. Platform CI tests manager read-back logic; release verification does not mutate the developer's real system services.

## 8. Protected artifact

`docs/product_guide.html` is outside this change. Its existing user modifications are preserved byte-for-byte. Documentation build steps that regenerate it are not run during this implementation.

## 9. Acceptance criteria

The work is complete when focused regression tests and the full repository verification establish:

1. Node below 22.16.0 is rejected and latest Node 24 LTS is the user recommendation;
2. the SQLite functional probe is mandatory;
3. Chromium must actually launch;
4. missing Playwright system dependencies produce actionable human/Agent guidance;
5. a detached process cannot satisfy the WebUI service contract;
6. every supported service manager is registered, persistent, active, and healthy before readiness;
7. mandatory readiness and selected optional enhancements are reported separately;
8. missing lark-cli and Agent automation have specific completion actions;
9. human and Agent documentation both reach the same terminal checks;
10. `docs/product_guide.html` has the same SHA-256 digest before and after the work.

## 10. Verification record

Verified on 2026-08-26:

- the full repository gate passed with 551 Node tests and 148 WebUI tests;
- the WebUI production build and static documentation build passed;
- the distributed release bundle installed into an isolated home and passed the installed `node:sqlite` probe, real headless Chromium launch, Skill presence check, foreground WebUI health check, and structured Agent readiness contract;
- the Zy-Mail Skill passed `quick_validate.py`;
- launchd, user systemd, and Task Scheduler registration/read-back behavior is covered by isolated adapter tests; release verification intentionally does not mutate the developer's real operating-system service;
- `docs/product_guide.html` retained its pre-existing SHA-256 digest `7bac000ac9f830c34a3ba9251e06d5be8e4b37c194d88e932b2741813cdd19e4`.
