---
title: Private Policy Upgrade Hardening Design
date: 2026-08-31
status: reference
---

# Private Policy Upgrade Hardening Design

## Goal

Keep the public application and the manually distributed private policy package separate while making fresh installs, upgrades, recovery, and CI deterministic on macOS, Linux, and Windows. GitHub Actions continues to publish only the public artifact set.

## Invariants

- Private policy data is never copied into source, public release archives, checksums, CI artifacts, logs, or test fixtures.
- A private sidecar may sit next to an extracted public installer under `packages/`, but only the single package selected by discovery is exempted from the public manifest's extra-file check. Hash, missing-file, path-safety, and all other checks stay strict.
- Policy/profile publication and runtime activation form one installation transaction. A failed runtime, service, or final readiness check restores the previous policy pointer/profile and runtime.
- Once a new service has started, a later failure must restore and re-verify the previous service, not merely roll back filesystem links.
- Service recovery operations remain possible when the active private profile is missing or corrupt. The installer stores only the resolved service identity in a user-local, mode-restricted receipt.
- Windows installation persists the CLI directory in the user PATH and verifies it; tests and CI do not pre-seed PATH in a way that masks this behavior.
- Legacy policy discovery includes the historical global npm installation root.
- Unix and Windows bootstrap scripts choose the exact package implied by `package.json`; wildcard package selection is forbidden.

## User experience

Fresh public-only installs still finish core setup and clearly report that private policy activation is pending. Placing one private package in `packages/` before installation activates it automatically. Existing users keep their current policy when upgrading without a sidecar. Any failed upgrade returns to the prior runnable version and prior policy, including the service process. Recovery commands work even if policy files were accidentally deleted.

## CI boundary

Windows release smoke writes a synthetic, non-sensitive profile only into its isolated user state directory. It is not placed in the release tree and cannot become a published artifact. The public artifact allowlist remains unchanged.
