# 升级能力判定与 Agent 辅助迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 让 Zy-Mail 按真实持久化状态选择直接升级或保留旧版并生成 Agent 迁移交接包，同时提供确定性的迁移、校验、切换与回滚工具。

**Architecture:** 版本号只决定“是否有新版本”，不决定“能否迁移”。目标运行时先对源数据库做只读能力探测：目标 V2 迁移链可读取时直接升级；旧 schema 或未知 schema 仍在完整性与兼容边界内时，安装目标运行时到独立版本目录、保持旧运行时和旧数据继续活动，并生成不可变快照、迁移手册和 Agent 提示词。迁移只在快照副本上进行；最终停写、复核源数据未变化、事务式替换目标库、验证健康后才切换运行时。

**Tech Stack:** Node.js 22+、SQLite `node:sqlite`、现有 `src/migration-v2/*` 迁移内核、现有安装事务与 CLI command-result-v1。

**Spec:** 用户在当前会话中确认的升级原则；实现以 `docs/UPGRADE.md` 的终态契约同步记录。

## Global Constraints

- 跨版本不自动等于桥接；只有目标运行时无法安全迁移当前真实持久化状态时才走辅助迁移。
- 数据版本比目标更新、数据库损坏或迁移证据不一致时必须拒绝，不尝试猜测。
- 辅助迁移期间旧版本和旧数据库必须保持可用；新版本只安装到独立版本目录，不切换活动指针或服务。
- 源数据只读；所有转换写入隔离快照或目标暂存库；附件只复制，不移动。
- 不可映射记录不得丢弃，必须进入 quarantine 或保留在快照中并在报告中列明。
- 最终切换前必须短暂停写并确认活动源与排练源一致；不一致则保留旧版并要求重新生成快照与排练。
- Agent 只做编排和映射决策，数据库写入由确定性 CLI 完成；禁止 Agent 直接改源库。
- 迁移失败、验证失败或服务启动失败时自动恢复旧数据库和旧运行时。
- 不新增通用测试调度器、迁移测试 DSL 或批量测试基础设施。

## Review Focus

- 活动库在安装后继续被旧版写入：必须拒绝使用过期排练结果并保留旧版。
- 目标库包含未知或损坏 schema：必须进入备用路线，不能误判为直接升级。
- 迁移中途进程退出：重启后必须能从持久化状态恢复或保守保留旧版。
- 附件或资源哈希不一致：必须阻止切换，原文件保持不变。
- 服务切换失败：运行时指针、活动库、维护标记和旧服务必须恢复到迁移前状态。

---

### Task 1: 能力判定与版本解耦

**Files:**
- Modify: `src/upgrade/policy.js`
- Modify: `src/upgrade/source.js`
- Create: `src/upgrade/capability.js`
- Test: `test/upgrade-capability.test.js`

**Interfaces:**
- Produces: `probeUpgradeCapability({ dbPath, targetSchema, runtimeVersion, targetVersion }) -> { route: "direct" | "assisted_migration" | "blocked", source_epoch, source_version, reason, schema_hash }`
- Produces: `evaluateUpgradeSource(...)` continues returning `{ ok, route, code }`, but no longer rejects solely because source minor is outside a version window.
- Consumes: `inspectSourceSchema(db)`, `v2MigrationState(db)`, `compareVersions`.

- [x] Write failing tests proving: a valid older V2 database is `direct`; a valid V1 database is `assisted_migration`; a database newer than target or failing `integrity_check` is `blocked`; source `1.18.0 -> 1.20.0` is not inherently unsupported.
- [x] Run `node --test test/upgrade-capability.test.js test/upgrade-policy.test.js`; expect the new capability import and cross-minor assertions to fail.
- [x] Implement `probeUpgradeCapability` as a read-only probe. It opens SQLite read-only, sets `PRAGMA query_only = ON`, checks `integrity_check`, rejects `user_version > targetSchema.epoch`, validates V2 through the target migration definitions, and treats non-corrupt V1 as assisted.
- [x] Remove the minor-window branch from `evaluateUpgradeSource`; retain same/newer schema, downgrade, build and migration-route checks.
- [x] Update `detectUpgradeSource` so a reviewed V2 schema is accepted independent of historical catalog version; use runtime/ledger evidence only for reporting, not as the compatibility gate.
- [x] Run the two test files and expect PASS.

### Task 2: 更新入口取消 bridge 语义

**Files:**
- Modify: `src/update/check.js`
- Modify: `src/update/service.js`
- Modify: `src/update/apply.js`
- Modify: `src/update/webui-apply.js`
- Modify: `webui/src/components/SoftwareUpdateModal.tsx`
- Test: `test/online-update-check.test.js`
- Test: `test/online-update-apply.test.js`
- Test: `webui/src/components/SoftwareUpdateModal.test.tsx`

**Interfaces:**
- Consumes: candidate status contract `up_to_date | available | check_failed`.
- Produces: every newer signed release is `available`; compatibility is decided by installer preflight.
- Produces: `prepareRelease()` sets `archiveOldData` when target installer decides assisted migration is necessary; it no longer throws `UPDATE_BRIDGE_REQUIRED` from version comparison alone.

- [x] Change tests to assert an older installed version still yields `available` and can start application; remove the user-visible bridge instruction expectation.
- [x] Run the focused tests and expect `bridge_required` / `UPDATE_BRIDGE_REQUIRED` assertions to fail.
- [x] Make `candidateStatus` return `available` for every valid newer candidate.
- [x] Remove `bridge_required` rejection paths in apply/WebUI while retaining tolerant reading of old cached `bridge_required` as `available` for migration compatibility.
- [x] Update modal copy to describe capability preflight rather than a bridge release.
- [x] Run `node --test test/online-update-check.test.js test/online-update-apply.test.js` and `npm run test:webui -- --run webui/src/components/SoftwareUpdateModal.test.tsx`.

### Task 3: 辅助迁移交接包

**Files:**
- Create: `src/migration-v2/handoff.js`
- Modify: `src/install/upgrade-coordinator.js`
- Modify: `src/install/engine.js`
- Modify: `src/upgrade/input.js`
- Test: `test/upgrade-install-coordinator.test.js`

**Interfaces:**
- Produces: `prepareMigrationHandoff({ paths, source, build, policy, versionDir, jobId, adapters }) -> { status, phase, migration_handoff, service }`
- Produces handoff JSON at `$ZYMAIL_HOME/data/migration/handoffs/<handoff_id>/handoff.json` with `schema_version`, `handoff_id`, `source_version`, `target_version`, `source_runtime`, `target_runtime`, `backup_path`, `backup_manifest_path`, `source_fingerprint`, `guide_path`, `prompt`, and `handoff_hash`.
- Produces `MIGRATION_GUIDE.md` beside the JSON.
- Consumes existing `captureUpgradeSnapshot`, `restoreOriginalInstallService`, WAL-safe `captureBackup`.

- [x] Write a failing integration test asserting assisted install: does not change `current`; keeps the old database bytes and service active; stages the target runtime; emits a valid checksummed handoff and guide; source backup passes `integrity_check`.
- [x] Run the test and expect missing handoff implementation.
- [x] Add `assisted_migration` to upgrade input route handling; allow `archive-and-install` as a compatibility alias but never require a version window.
- [x] Implement `prepareMigrationHandoff`: create the managed job, stop old service, probe writers, capture a verified snapshot, restore the old service, then publish the handoff atomically. Delete no source or old runtime asset.
- [x] In `runInstall` branch assisted sources before the full cutover coordinator; commit only the staged runtime directory, roll back target policy changes, preserve old Skill/wrapper/service, and return `status: needs_user_action`, `phase: migration_handoff`.
- [x] Run `node --test test/upgrade-install-coordinator.test.js`.

### Task 4: 面向 Agent 的迁移命令

**Files:**
- Create: `scripts/pipeline/migration.js`
- Create: `src/migration-v2/command.js`
- Modify: `scripts/knowledge-v2/migrate.js`
- Modify: `src/migration-v2/plan.js`
- Modify: `src/cli/command-catalog.js`
- Modify: `src/cli/command-schemas.js`
- Test: `test/migration-command.test.js`

**Interfaces:**
- Produces commands:
  - `zy-mail migration inspect --handoff <path>`
  - `zy-mail migration prepare --handoff <path>`
  - `zy-mail migration refresh --handoff <path>`
  - `zy-mail migration apply --handoff <path> --state <path> --confirm <acceptance_hash>`
  - `zy-mail migration status --handoff <path>`
- Produces `prepare` result with `work_dir`, `state_path`, `acceptance_hash`, `source_fingerprint`, `counts`, and `next_action`.
- Produces `apply` result with old/target versions, restored-on-failure flag, verification, service and handoff status.
- Consumes low-level `scripts/knowledge-v2/migrate.js` stages and existing `activateMigration`, `acceptActivation`, `enableWrites`.

- [x] Write failing tests for: `inspect` is read-only; `prepare` chains the existing stages without inventing a second converter; source change after preparation returns `MIGRATION_SOURCE_CHANGED`; `apply` rejects a wrong confirmation; failed service start restores old runtime and database.
- [x] Run `node --test test/migration-command.test.js` and expect the command to be unknown/fail.
- [x] Extend `planMigration` with optional `root_paths` and `config_path` overrides so a verified backup can be analyzed in place without duplicating attachment trees.
- [x] Implement the high-level command as orchestration over the existing low-level stages. `prepare` runs `plan → backup → export → transform → import → index → verify → rehearse`; it stores a checksummed preparation receipt and never writes the live source.
- [x] Implement final apply: stop old service, compare live source fingerprint to the rehearsed source, invoke `activate → accept → enable-writes`, switch the runtime pointer, start target service and verify health. On any failure, restore the handoff database snapshot and old runtime pointer, restart the old service, and keep the handoff pending.
- [x] Implement `refresh` as stop → fresh WAL-safe snapshot → verify → restart old service → publish updated handoff. It invalidates prior preparation receipts.
- [x] Register the `migration` command and subcommand schemas; regenerate `skill/references/command-reference.md`.
- [x] Run `node --test test/migration-command.test.js test/migration-service.test.js test/cli-strict-input.test.js` and `npm run validate:skill`.

### Task 5: 文档、文案与回归

**Files:**
- Modify: `docs/UPGRADE.md`
- Modify: `docs/INSTALL.md`
- Modify: `.agents/skills/zymail-release/SKILL.md`
- Modify: `CHANGELOG.md`
- Test: `test/install-docs.test.js`

**Interfaces:**
- Documents only four user states: 可更新、需交接迁移、迁移已验证、数据版本更高或损坏。
- Documents `bridge` solely as a maintainer diagnostic, never as the normal user route.

- [x] Update docs in final-state language with the capability decision tree, safety rules, Agent workflow, refresh-before-apply rule and recovery behavior.
- [x] Remove assertions that out-of-window versions must be rejected by version policy; replace them with capability-probe and handoff assertions.
- [x] Run `node --test test/install-docs.test.js test/upgrade-policy.test.js test/upgrade-capability.test.js`.
- [x] Run `npm run check:imports`, `node scripts/generate-upgrade-policy.js`, `npm run verify:upgrade-window`, and `npm run ci`.
