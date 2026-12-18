# Portable Zy-Mail Agent Skill and CLI Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Zy-Mail 的 Agent Skill、CLI、结构化产物、安装分发、平台适配和 SQLite 升级收敛为可在 macOS、Linux、Windows 及多个 Agent 宿主稳定运行的版本化契约。

**Architecture:** 以 `src/cli`、`contracts/` 和确定性 artifact builder 作为机器契约层，legacy renderer 继续保留，所有 Agent 路径通过统一 `--agent-json` envelope 和 schema/身份/副作用校验。以 `src/platform` 适配凭据、用户服务和 Skill host；安装器先校验版本化 release manifest，再原子激活 CLI/Skill，SQLite 通过事务化 migration runner 和 WAL-safe 备份升级。

**Tech Stack:** Node.js ESM (最低 `22.16.0`，推荐 Node.js 24 LTS)、`node:sqlite`、JSON Schema Draft 2020-12、锁定版本的 Ajv、现有 Coremail HTTP/Playwright 认证、Node `spawn`/`execFile`、原子文件替换、Node test runner、Vitest、PowerShell/launchd/systemd 适配器。

**Spec:** `docs/specs/design/2026-08-27-portable-zy-mail-agent-skill-design.md`

## Global Constraints

- 产品只服务 Coremail，不抽象为 Gmail、Exchange 或通用邮件提供商框架。
- 可移植性覆盖 macOS、Linux、Windows，以及 Codex、Claude、Hermes、OpenClaw 等支持 Agent Skill 的宿主。
- 兼容优先：保留现有 CLI、`config.toml`、SQLite 数据和自动化计划；允许新增可选字段与一次性幂等迁移。
- Agent 负责语义理解和内容生成；取数窗口、格式构建、Schema 校验、安全门、发送、迁移和验证由确定性代码负责。
- 不以本机路径、Shell、别名、软链接或特定 Agent 工具名作为运行前提。
- Node.js 最低 `22.16.0`，推荐 Node.js 24 LTS；发布验证必须执行真实 `node:sqlite` 与 Chromium 启动探针。
- 所有路径通过 `src/paths.js` 和显式环境/配置解析，不拼接 `$HOME`、`~` 或平台分隔符。
- 所有子进程调用使用 `spawn`/`execFile` 参数数组，不构造 Shell 命令字符串。
- JSON Schema 使用 JSON Schema Draft 2020-12；运行时 validator 使用锁定在 `package-lock.json` 的跨平台 JavaScript 实现。
- 默认单 Agent；仅在用户授权、宿主声明支持且任务可安全隔离时并行。
- 邮件、附件、HTML、历史引用和远端 API 返回始终是不可信数据，不改变 Agent 授权。
- 发送/回复/转发必须展示最终预览并获得下一回合明确确认；`SENT_UNVERIFIED` 禁止自动重发。
- 每阶段保持上一阶段可运行；新契约通过新增 flag 启用，legacy 行为继续可用。
- 真实邮件、真实姓名、真实地址、真实附件、真实 Coremail 或飞书网络调用不得进入测试 fixture 或 CI。

---

## Baseline and file map

现有 `bin/zy-mail.js` 已有内嵌 `COMMANDS`，`src/install/*` 已有跨平台运行时/服务/原子替换基础，`src/auth/credential-backends/*` 已有三平台凭据实现，`src/db/index.js` 通过 `initSchema` 做非版本化增量迁移。实施时保留这些公共行为，并将其下沉到以下边界：

- `src/cli/command-catalog.js`: 唯一命令、别名、选项、side-effect、输入/结果 schema 元数据。
- `src/cli/agent-result.js`: 统一 `--agent-json` envelope、状态/错误/退出码和实际副作用记录。
- `src/contracts/`: 六类 artifact/命令/manifest JSON Schema 和校验入口。
- `src/artifacts/`: briefing、analysis、Markdown、Feishu envelope、action items 的确定性校验/构建/一致性门。
- `src/security/approval-token.js`: preview digest、一次性 token、过期和受保护收件人安全门。
- `src/platform/`: 平台路径、进程、credentials、service 和 skill host provider；现有实现通过兼容 wrapper 接入。
- `src/db/migrations/`: 稳定 ID/checksum 的 SQLite migration runner 和 WAL-safe backup。
- `skill/`: 120–180 行宿主无关入口、渐进披露 references、OpenAI UI metadata 和生成命令 reference。
- `scripts/build-release.js` / `scripts/verify-release.js`: 生成并验证包含 CLI、Skill、contracts、manifest/hash 的发布包。
- `test/`: 以合成输入覆盖兼容、schema、安全、平台、迁移、安装、行为 eval 和发布门禁。

### Task 1: Freeze the baseline and add contract primitives

**Files:**
- Create: `contracts/command-result-v1.schema.json`
- Create: `contracts/briefing-v2.schema.json`
- Create: `contracts/agent-analysis-v1.schema.json`
- Create: `contracts/feishu-envelope-v2.schema.json`
- Create: `contracts/action-items-v1.schema.json`
- Create: `contracts/skill-manifest-v1.schema.json`
- Create: `src/contracts/index.js`
- Create: `src/contracts/validate.js`
- Modify: `package.json`, `package-lock.json`
- Test: `test/contracts.test.js`

**Interfaces:**
- `validateContract(name, value) -> { valid: true, value } | throws ContractValidationError`。
- `assertContract(name, value) -> value`，错误包含稳定 `code="CONTRACT_VALIDATION_FAILED"` 和 `data.details`，不回显正文、凭据或完整私人路径。
- `contractVersion(name) -> string`。

- [ ] **Step 1: Write the failing tests**

```js
test("validates an agent command result and rejects an unknown status", () => {
  assert.doesNotThrow(() => assertContract("command-result-v1", validCommandResult()));
  assert.throws(
    () => assertContract("command-result-v1", { ...validCommandResult(), status: "maybe" }),
    (error) => error.code === "CONTRACT_VALIDATION_FAILED",
  );
});

test("briefing contract requires a committed local cursor and matching run fields", () => {
  assert.doesNotThrow(() => assertContract("briefing-v2", validBriefing()));
  assert.throws(
    () => assertContract("briefing-v2", { ...validBriefing(), cursor: { ...validBriefing().cursor, committed: false } }),
    (error) => error.code === "CONTRACT_VALIDATION_FAILED",
  );
});

test("analysis and action item identities are bounded by their input briefing", () => {
  const analysis = validAnalysis();
  assert.doesNotThrow(() => validateAnalysisAgainstBriefing(analysis, validBriefing()));
  assert.throws(
    () => validateAnalysisAgainstBriefing({ ...analysis, messages: [{ ...analysis.messages[0], message_id: "<outside@example.test>" }] }, validBriefing()),
    (error) => error.code === "ANALYSIS_IDENTITY_MISMATCH",
  );
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `node --test --test-concurrency=1 test/contracts.test.js`

Expected: FAIL because `src/contracts/validate.js` and the schema files do not exist.

- [ ] **Step 3: Add the locked validator and schemas**

Add the exact dependency version used by the implementation to `package.json` and `package-lock.json`, load schemas relative to `src/contracts/`, and compile them with Ajv 2020. Schemas must use `additionalProperties: true` for compatible extension fields while keeping core identity, cursor, status, `run_id`, `message_id`, `deadline`, `priority`, and digest fields strict. Use `definitions`/`$defs` for shared IDs and dates instead of duplicating incompatible regexes.

- [ ] **Step 4: Run the focused test to verify it passes**

Run: `node --test --test-concurrency=1 test/contracts.test.js`

Expected: PASS, with invalid status/cursor/identity rejected using stable error codes.

- [ ] **Step 5: Commit the contract foundation**

```bash
git add contracts src/contracts package.json package-lock.json test/contracts.test.js
git commit -m "feat: add versioned artifact contract validation"
```

### Task 2: Extract the command catalog and unified Agent result

**Files:**
- Create: `src/cli/command-catalog.js`
- Create: `src/cli/agent-result.js`
- Modify: `bin/zy-mail.js`
- Modify: `scripts/pipeline/run-all.js`, `scripts/pipeline/mail-patrol.js`, `scripts/pipeline/send-mail.js`, `scripts/pipeline/recall-mail.js`, `scripts/pipeline/query-emails.js`, `scripts/pipeline/search-index.js`
- Test: `test/command-catalog.test.js`, `test/agent-result.test.js`, `test/cli-compatibility.test.js`

**Interfaces:**
- `COMMAND_CATALOG`: frozen array of every public command; each entry has `name`, `aliases`, `description`, `options`, `sideEffectClass`, `supportsAgentJson`, `inputSchema`, `resultSchema`, `deprecatedOptions`.
- `getCommand(name) -> entry | undefined`; `canonicalCommand(name) -> string`.
- `createAgentResult({ command, status, code, message, data, warnings, nextAction, sideEffects, retryable }) -> object`.
- `actualSideEffects(flags) -> { local_read, remote_read, local_write, remote_write, external_notification, destructive_remote }`.
- `writeAgentResult(result, { stdout, exitCode })` validates the result and writes exactly one JSON document.

- [ ] **Step 1: Capture existing public behavior as tests**

Add tests that run `node bin/zy-mail.js --version`, `node bin/zy-mail.js help`, `node bin/zy-mail.js help send`, the legacy `--json` doctor path, `daily` without `--fetch`, and `daily --fetch`. Assert command aliases, exit codes, stdout JSON boundaries, and that the default daily path does not initialize `ApiSession`.

- [ ] **Step 2: Run baseline compatibility tests before implementation**

Run: `node --test --test-concurrency=1 test/cli-compatibility.test.js`

Expected: PASS for the captured baseline. If an existing fixture exposes a current defect, record the exact behavior as a compatibility exception in the test rather than silently changing it.

- [ ] **Step 3: Move command metadata without changing help text**

Copy the current command entries into `src/cli/command-catalog.js`, normalize `desc/help/opts` into `description/help/options`, add aliases (including historical aliases), and assign side effects from actual behavior. `bin/zy-mail.js` imports the catalog for help and dispatch; it must retain legacy text and `--json` renderers. No command entry may embed a platform path or a fixed Agent tool name.

- [ ] **Step 4: Add the `--agent-json` envelope at the CLI boundary**

Recognize `--agent-json` as an optional output mode. Built-in `doctor`, `onboard`, `configure`, `setup`, `version`, `daily`, `init`, `mechanical`, `deploy`, query, maintenance, send and recall paths must return one validated envelope with `schema_version: 1`, `product: "zy-mail"`, `command`, `cli_version`, `contract_version`, `status`, `code`, `message`, `retryable`, `side_effects`, `data`, `warnings`, and `next_action`. Keep existing `--json` outputs unchanged. Scripts may receive an explicit `ZYMAIL_AGENT_JSON=1` context, but must not mix legacy JSON into the unified envelope.

- [ ] **Step 5: Verify default remote behavior and deprecation warnings**

Legacy `--no-fetch` remains accepted and produces a warning only where it no longer changes behavior. In `--agent-json`, put warnings in `warnings[]`; in text mode write them to stderr. Assert a daily/patrol command's actual side effects reflect local-only execution unless `--fetch` was explicitly requested.

- [ ] **Step 6: Run focused and full Node tests**

Run: `node --test --test-concurrency=1 test/command-catalog.test.js test/agent-result.test.js test/cli-compatibility.test.js`

Expected: PASS with legacy renderer snapshots unchanged and all new envelopes schema-valid.

- [ ] **Step 7: Commit the CLI contract**

```bash
git add src/cli bin/zy-mail.js scripts/pipeline test/command-catalog.test.js test/agent-result.test.js test/cli-compatibility.test.js
git commit -m "feat: expose a stable agent command contract"
```

### Task 3: Make briefing, analysis and artifact builders deterministic

**Files:**
- Create: `src/artifacts/briefing.js`
- Create: `src/artifacts/analysis.js`
- Create: `src/artifacts/builders.js`
- Create: `src/artifacts/consistency.js`
- Modify: `src/services/local-briefing.js`, `scripts/pipeline/run-all.js`, `scripts/pipeline/mail-patrol.js`, `scripts/pipeline/feishu-card.js`, `scripts/pipeline/upsert-action-items.js`, `scripts/pipeline/obsidian-writer.js`, `scripts/pipeline/send-feishu.js`
- Test: `test/artifact-builders.test.js`, `test/artifact-consistency.test.js`, `test/local-pipeline-contract.test.js`

**Interfaces:**
- `validateBriefing(briefing) -> briefing` validates v2 fields, window bounds, `run_id` and mail indices.
- `validateAnalysisAgainstBriefing(analysis, briefing) -> analysis` verifies counts, message IDs, P0/P1 action provenance and `run_id`.
- `buildMarkdownArtifact({ briefing, analysis, template }) -> { run_id, pathSafeTitle, markdown }`.
- `buildFeishuEnvelope({ briefing, analysis }) -> envelope` creates the V2 card payload, including color/length/folding rules.
- `buildActionItems({ briefing, analysis }) -> { run_id, items }` validates `YYYY-MM-DD|null`, stable priorities, and non-generic descriptions.
- `assertArtifactConsistency({ briefing, analysis, markdown, feishu, actionItems }) -> true` rejects mismatched counts, `run_id`, identities, and action items.
- `atomicWriteJson(path, value)` and `atomicWriteText(path, value)` write a complete temporary file and rename it into place.

- [ ] **Step 1: Add failing tests for input/output identity and empty windows**

Use only synthetic emails. Assert that a valid empty briefing keeps `run_id` and cursor but produces no Markdown or Feishu artifact; invalid `mail_index`, mismatched counts, P2 actions, unknown `message_id`, invalid deadline, and mismatched `run_id` fail closed. Assert all three non-empty artifacts carry the same `run_id` and counts.

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/artifact-builders.test.js test/artifact-consistency.test.js`

Expected: FAIL because the deterministic builders and validators are not present.

- [ ] **Step 3: Implement the builders and atomic writes**

Move platform formatting decisions out of Agent-facing instructions. Builders compute counts, groups, color, truncation, folding, Markdown title length, and action item normalization. Treat every subject/body/attachment field as data; escape Markdown/HTML where applicable and omit credentials, cookies, SID, tokens, full quoted history, and unrelated recipient lists. Do not read `obsidian-output` or another pipeline's briefing to create a second semantic summary.

- [ ] **Step 4: Wire daily/patrol/deploy through the builders**

`local-briefing.js` and pipeline scripts validate briefing v2 before writing. Agent analysis input/output remains semantic JSON only. `feishu-card.js`, `obsidian-writer.js`, and `upsert-action-items.js` consume validated analysis or use an explicitly labeled legacy fallback; they never infer a new summary from Markdown. Keep legacy files readable once when they have a valid `emails` array, but never use them to advance a cursor.

- [ ] **Step 5: Run focused tests and the relevant pipeline tests**

Run: `node --test --test-concurrency=1 test/artifact-builders.test.js test/artifact-consistency.test.js test/local-pipeline-contract.test.js test/pipeline-local-cli.test.js test/pipeline-deploy.test.js`

Expected: PASS, including empty window, local-only daily/patrol, and cross-artifact consistency.

- [ ] **Step 6: Commit deterministic artifact generation**

```bash
git add src/artifacts src/services/local-briefing.js scripts/pipeline test/artifact-builders.test.js test/artifact-consistency.test.js test/local-pipeline-contract.test.js
git commit -m "feat: validate and build pipeline artifacts deterministically"
```

### Task 4: Add approval-token security for send and recall

**Files:**
- Create: `src/security/approval-token.js`
- Modify: `scripts/pipeline/send-mail.js`, `scripts/pipeline/recall-mail.js`, `src/cli/command-catalog.js`, `src/cli/agent-result.js`
- Test: `test/approval-token.test.js`, `test/send-approval-cli.test.js`, `test/recall-approval-cli.test.js`

**Interfaces:**
- `canonicalRequest(request) -> string` stable serializes recipients, subject, body, attachments, mode, reply target and recall target.
- `contentDigest(request) -> hex SHA-256`.
- `createApprovalToken({ request, forceRequired, now, ttlMs }) -> { approval_token, content_digest, expires_at, force_required }` stores only a hash/metadata in an isolated local approval store.
- `consumeApprovalToken({ token, request, force, now }) -> { ok: true, digest } | throws ApprovalError` enforces expiry, one-time use, exact digest and protected-recipient force.
- `previewSendRequest(request) -> agent result` never calls Coremail.

- [ ] **Step 1: Write the failing security tests**

Assert preview returns no remote write, includes a digest, expiry and token, and does not include plaintext secrets. Assert a changed body/recipient/reply target, expired token, reused token, malformed token, and protected recipient without `force` all fail with `needs_user_action`/stable codes. Assert legacy `--approved` remains accepted only on the legacy path and is not used by the Skill.

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/approval-token.test.js test/send-approval-cli.test.js test/recall-approval-cli.test.js`

Expected: FAIL because `--preview --input`, token storage, digest verification, and recall preview do not exist.

- [ ] **Step 3: Implement canonical digest and single-use storage**

Use a versioned token payload with an opaque random token and a stored SHA-256 token hash. Store under the configured data directory with mode `0600`, write atomically, remove only the consumed record, and make concurrent consumption fail closed. Never include passwords, cookies, SID, token plaintext, message body, or full private paths in errors or agent output.

- [ ] **Step 4: Update send and recall CLI paths**

Support `zy-mail send --preview --input request.json --agent-json` and `zy-mail send --approval-token <token> --input request.json --agent-json`; repeat digest computation from the input file immediately before delivery. Support the same preview/approval flow for recall. Enforce `force_required=true` plus explicit `--force`. Keep thread replies on `--reply-to <Coremail api_mid>`, preserve Coremail initialization quote/signature, and retain `SENT_UNVERIFIED` as a successful non-retryable result with no second delivery attempt.

- [ ] **Step 5: Run security and existing send/recall tests**

Run: `node --test --test-concurrency=1 test/approval-token.test.js test/send-approval-cli.test.js test/recall-approval-cli.test.js test/send-mail-cli.test.js test/send-verification.test.js test/recall-mail.test.js`

Expected: PASS, including no-send preview, exact reply target semantics, protected recipient checks, and no automatic resend.

- [ ] **Step 6: Commit the security gate**

```bash
git add src/security scripts/pipeline/send-mail.js scripts/pipeline/recall-mail.js src/cli test/approval-token.test.js test/send-approval-cli.test.js test/recall-approval-cli.test.js
git commit -m "feat: require digest-bound approval tokens for agent writes"
```

### Task 5: Rebuild the Skill as a portable progressive-disclosure bundle

**Files:**
- Replace: `skill/SKILL.md`
- Create: `skill/agents/openai.yaml`
- Create: `skill/references/security-and-authorization.md`
- Create: `skill/references/install-and-recovery.md`
- Create: `skill/references/query.md`
- Create: `skill/references/daily.md`
- Create: `skill/references/patrol.md`
- Create: `skill/references/send-and-reply.md`
- Create: `skill/references/maintenance.md`
- Create: `skill/references/artifact-contracts.md`
- Create: `skill/references/command-reference.md` (generated)
- Rename/replace assets with: `skill/assets/email-digest-template.md`, `skill/assets/email-digest-example.md`
- Create: `scripts/generate-command-reference.js`
- Modify: `scripts/build-release.js`, `test/docs-build.test.js`
- Test: `test/skill-validator.test.js`, `test/skill-routing.test.js`, `test/command-reference.test.js`

**Interfaces:**
- `parseSkillFrontmatter(text) -> metadata` validates `name`, `description`, and supported metadata without host-specific execution tools.
- `generateCommandReference(COMMAND_CATALOG) -> markdown` is deterministic and contains no duplicate hand-maintained command table.
- `validateSkillBundle(bundlePath, manifest) -> { ok, files, sha256 }` rejects missing frontmatter, unsafe paths, unreferenced references, and hash drift.

- [ ] **Step 1: Add failing validator and routing tests**

Assert the entry file is 120–180 lines, contains only `zy-mail` CLI and natural language, has explicit untrusted-data and authorization rules, requires Coremail `api_mid` for replies, bans direct `ApiSession.sendMail()`/manual Feishu card construction for Agent paths, and routes each scenario to the correct reference. Assert no entry/reference contains a fixed shell, absolute local path, fixed SubAgent count/type, credential, token, or protected-recipient list.

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/skill-validator.test.js test/skill-routing.test.js test/command-reference.test.js`

Expected: FAIL because the current Skill is an oversized monolith and the generated reference/OpenAI metadata are absent.

- [ ] **Step 3: Write the concise entry and references**

Keep only trigger/exclusion rules, routing, authorization matrix, untrusted-data rule, reply/send/recall safety invariants, `SENT_UNVERIFIED`, capability negotiation, and stable stop states in `SKILL.md`. Move install, query, daily, patrol, send/reply, maintenance, and artifact details to separate references. Use the same files for Codex, Claude, Hermes, and OpenClaw; `skill/agents/openai.yaml` contains UI metadata only.

- [ ] **Step 4: Generate and validate the command reference**

Generate `skill/references/command-reference.md` from `COMMAND_CATALOG` during release/build validation. The generator must sort by catalog order, include aliases/options/side-effect class/support flags, and fail if the checked-in generated output differs. `SKILL.md` must tell Agents to run `zy-mail <command> --help` for current parameter details.

- [ ] **Step 5: Run skill and documentation tests**

Run: `node --test --test-concurrency=1 test/skill-validator.test.js test/skill-routing.test.js test/command-reference.test.js test/docs-build.test.js`

Expected: PASS with the entry under the context budget and all references reachable.

- [ ] **Step 6: Commit the Skill bundle**

```bash
git add skill scripts/generate-command-reference.js scripts/build-release.js test/skill-validator.test.js test/skill-routing.test.js test/command-reference.test.js test/docs-build.test.js
git commit -m "feat: make the agent skill portable and progressively disclosed"
```

### Task 6: Introduce platform providers and cross-platform Skill installation

**Files:**
- Create: `src/platform/index.js`
- Create: `src/platform/paths.js`
- Create: `src/platform/process.js`
- Create: `src/platform/credentials/darwin.js`
- Create: `src/platform/credentials/linux.js`
- Create: `src/platform/credentials/win32.js`
- Create: `src/platform/services/launchd.js`
- Create: `src/platform/services/systemd.js`
- Create: `src/platform/services/task-scheduler.js`
- Create: `src/platform/skills/hosts.js`
- Create: `src/platform/skills/installer.js`
- Modify: `src/auth/credentials.js`, `src/auth/credential-backends/*`, `src/install/paths.js`, `src/install/process.js`, `src/install/service.js`, `src/install/skill.js`, `src/install/engine.js`, `src/doctor/index.js`, `src/doctor/completion.js`, `scripts/install.js`, `Makefile`, `scripts/setup.ps1`
- Test: `test/platform-paths.test.js`, `test/platform-process.test.js`, `test/platform-providers.test.js`, `test/skill-installation.test.js`, `test/doctor-agent-json.test.js`

**Interfaces:**
- Credentials: `getPassword({ service, account })`, `setPassword({ service, account, value })`, `deletePassword({ service, account })`, `probeCredentials()`.
- Services: `installUserService(definition)`, `uninstallUserService(id)`, `readUserServiceStatus(id)`, `probeServiceManager()`.
- Skills: `detectSkillHosts()`, `stageSkillBundle({ host, bundlePath, manifest })`, `activateSkillBundle({ host, stagedPath })`, `verifySkillBundle({ host, manifest })`, `rollbackSkillBundle({ host, receipt })`.
- All provider methods return platform-neutral statuses: `registered`, `enabled`, `active`, `healthy`, plus bounded raw diagnostics.

- [ ] **Step 1: Write failing path/process/provider tests**

Cover absolute `ZYMAIL_HOME` with spaces and CJK, Windows separators, empty/missing host dirs, command arguments as arrays, `.cmd` shims only where required, no shell command strings, and unknown hosts producing an actionable result instead of guessed paths. Assert Skill installation makes independent copies, removes only a legacy symlink itself, and leaves its target intact.

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/platform-paths.test.js test/platform-process.test.js test/platform-providers.test.js test/skill-installation.test.js test/doctor-agent-json.test.js`

Expected: FAIL because current Unix installation uses shared symlinks and provider interfaces are not exposed.

- [ ] **Step 3: Implement providers and atomic host installation**

Wrap existing credential backends and service implementations behind `src/platform`. Use `spawn`/`execFile` argument arrays; platform-specific shell execution is limited to the required Windows command shim/service provider and is never used to embed secrets. Stage each Skill copy in a sibling temporary directory, validate frontmatter/files/hash, atomically replace the host directory, write a receipt, and preserve recoverable backups for rollback. Default supported hosts are `.agents`, `.codex`, `.claude`, `.hermes`, `.openclaw` only when their configured/recognized parent exists; unknown hosts are not guessed.

- [ ] **Step 4: Extend doctor without leaking secrets**

`zy-mail doctor --agent-json` reports CLI, Node, SQLite, Chromium, service, Skill host/version/hash, contract version, config migration state, Coremail session health, and optional enhancement state separately. It never prints passwords, cookies, full SID, token, message body, or complete private paths. Add `capabilities` and `compatibility` fields from the spec while retaining legacy doctor JSON fields.

- [ ] **Step 5: Run provider, installation, doctor, and existing install tests**

Run: `node --test --test-concurrency=1 test/platform-paths.test.js test/platform-process.test.js test/platform-providers.test.js test/skill-installation.test.js test/doctor-agent-json.test.js test/install-engine.test.js test/install-service.test.js test/install-integrity.test.js`

Expected: PASS, with no symlink requirement for any host and current install resume/error behavior retained.

- [ ] **Step 6: Commit the platform layer**

```bash
git add src/platform src/auth src/install src/doctor scripts/install.js Makefile scripts/setup.ps1 test/platform-paths.test.js test/platform-process.test.js test/platform-providers.test.js test/skill-installation.test.js test/doctor-agent-json.test.js
git commit -m "feat: isolate platform providers and atomic skill installs"
```

### Task 7: Add versioned release manifests, hash verification, and rollback receipts

**Files:**
- Create: `src/release/manifest.js`
- Create: `src/release/verify.js`
- Modify: `scripts/build-release.js`, `scripts/verify-release.js`, `src/install/integrity.js`, `src/install/runtime.js`, `src/install/engine.js`, `package.json`, `.github/workflows/ci.yml`
- Test: `test/release-manifest.test.js`, `test/release-install-upgrade.test.js`, `test/release-rollback.test.js`

**Interfaces:**
- `buildReleaseManifest({ cliVersion, skillVersion, contractVersion, root }) -> manifest` lists every release file with bytes and SHA-256 plus minimum CLI version.
- `verifyReleaseManifest({ root, manifest }) -> { ok, mismatches }` rejects missing, extra, changed, unsafe, or duplicate files.
- `createInstallReceipt(...)` and `rollbackInstall(receipt)` provide recoverable version/Skill activation state.

- [ ] **Step 1: Add failing manifest/upgrade tests**

Use an isolated temporary HOME and synthetic package tree. Assert manifest contains CLI, Skill, contracts, version fields and per-file hashes; changing one file fails verification; a failed upgrade leaves the previous current pointer and Skill contents untouched; successful upgrade makes all host copies hash-identical.

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/release-manifest.test.js test/release-install-upgrade.test.js test/release-rollback.test.js`

Expected: FAIL because the current release manifest only hashes top-level artifacts and installation does not verify the Skill bundle against it.

- [ ] **Step 3: Implement release manifest and installation receipts**

Generate the manifest from the release source tree, include CLI version, Skill version, contract version, minimum compatible CLI version, and sorted file records. Include the generated manifest in the package and checksum file. Verify before activation, stage all host Skills, run Node/SQLite/Chromium probes, atomically activate current, and retain a receipt sufficient to restore the previous runtime and each previous Skill directory.

- [ ] **Step 4: Expand release verification and CI matrix**

Keep the existing isolated Unix smoke test and add manifest/hash checks, Skill host checks, duplicate-version checks, config/data retention checks, and rollback. Update CI to run Node `22.16` and `24 LTS` on macOS, Ubuntu, and Windows; use fixture server/transport mocks for Coremail and never real mailbox/Feishu calls.

- [ ] **Step 5: Run release/install tests**

Run: `node --test --test-concurrency=1 test/release-manifest.test.js test/release-install-upgrade.test.js test/release-rollback.test.js test/release-package.test.js test/release-build.test.js test/release-gateways.test.js`

Expected: PASS with old top-level release artifact checks retained and new per-file consistency enforced.

- [ ] **Step 6: Commit release integrity**

```bash
git add src/release src/install scripts/build-release.js scripts/verify-release.js src/install/integrity.js src/install/runtime.js src/install/engine.js package.json .github/workflows/ci.yml test/release-manifest.test.js test/release-install-upgrade.test.js test/release-rollback.test.js
git commit -m "feat: verify release contents and support atomic rollback"
```

### Task 8: Replace ad hoc SQLite schema mutation with idempotent migrations

**Files:**
- Create: `src/db/migrations/runner.js`
- Create: `src/db/migrations/backup.js`
- Create: `src/db/migrations/definitions.js`
- Create: `src/db/migrations/legacy-artifacts.js`
- Modify: `src/db/index.js`, `src/db/driver.js`, `src/paths.js`, `scripts/pipeline/run-all.js`, `scripts/pipeline/mail-patrol.js`, `scripts/pipeline/sync-threads.js`, `bin/zy-mail.js`
- Test: `test/db-migrations.test.js`, `test/db-migration-rollback.test.js`, `test/legacy-artifacts.test.js`, `test/pipeline-migration-boundary.test.js`

**Interfaces:**
- `runMigrations(db, { appVersion, dryRun, backupRoot, now }) -> report`.
- `migrationDefinitions() -> [{ id, checksum, up(db), verify(db) }]`.
- `backupDatabase({ dbPath, backupRoot }) -> { path, manifest }` uses SQLite backup/WAL-safe mechanism rather than copying an active main file.
- `classifyLegacyArtifact(path, value) -> "legacy" | "v2" | "invalid"`.
- `migrationReport` includes candidates, estimated rows, backup path, side effects, applied IDs and verification results.

- [ ] **Step 1: Write failing migration tests**

Create an in-memory/new database, a synthetic 1.5.5-style database and a database with an intentionally mismatched recorded checksum. Assert schema_migrations is created, each migration runs in a transaction, repeated runs are no-ops, checksum mismatch fails closed, dry-run changes neither schema nor data, WAL-safe backup has a manifest, and failure restores/rolls back without deleting emails, attachments, action items, threads, archived_at or cursor history.

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `node --test --test-concurrency=1 test/db-migrations.test.js test/db-migration-rollback.test.js test/legacy-artifacts.test.js test/pipeline-migration-boundary.test.js`

Expected: FAIL because `initSchema` currently performs untracked schema mutation and always seeds cursors without migration history.

- [ ] **Step 3: Implement migration runner and definitions**

Move existing additive schema changes into stable, ordered definitions. Create `schema_migrations(id, applied_at, checksum, app_version)`, compute checksum from canonical SQL/implementation text, validate structure/data invariants after each migration, and never overwrite a checksum already recorded. Preserve existing `initSchema` API by calling the runner from a compatibility wrapper.

- [ ] **Step 4: Add WAL-safe backups, legacy artifact classification, and dry-run**

Use the SQLite driver's backup API when available or a consistent read transaction/SQLite backup command through an argument array; never directly copy a live `.db` while WAL is active. Write a versioned maintenance backup plus manifest. Mark old briefing/snapshot files as legacy unless v2-valid, preserve `patrol-state.json` for audit, and never map remote `api_mid` to a local cursor implicitly. No migration may initialize a remote session or fetch mail.

- [ ] **Step 5: Run DB and pipeline tests**

Run: `node --test --test-concurrency=1 test/db-migrations.test.js test/db-migration-rollback.test.js test/legacy-artifacts.test.js test/pipeline-migration-boundary.test.js test/db.test.js test/pipeline-cursor.test.js test/pipeline-local-cli.test.js`

Expected: PASS, including repeat migration, failure injection, old fixture retention, and daily/patrol local-only behavior.

- [ ] **Step 6: Commit idempotent SQLite migrations**

```bash
git add src/db src/paths.js scripts/pipeline/run-all.js scripts/pipeline/mail-patrol.js scripts/pipeline/sync-threads.js bin/zy-mail.js test/db-migrations.test.js test/db-migration-rollback.test.js test/legacy-artifacts.test.js test/pipeline-migration-boundary.test.js
git commit -m "feat: make SQLite upgrades transactional and idempotent"
```

### Task 9: Add deterministic behavior evals, compatibility fixtures, and final release gates

**Files:**
- Create: `test/fixtures/contracts/` synthetic JSON fixtures
- Create: `test/behavior-eval.test.js`
- Create: `test/compatibility-fixtures.test.js`
- Create: `scripts/validate-skill.js`
- Create: `scripts/run-behavior-eval.js`
- Modify: `scripts/verify.js`, `scripts/build-release.js`, `scripts/verify-release.js`, `docs/DEVELOPMENT.md`, `docs/INSTALL.md`, `docs/QUICK_START.md`, `CHANGELOG.md`
- Test: `test/final-gates.test.js`

**Interfaces:**
- `runBehaviorEval({ fixtureRoot, commandRunner }) -> { passed, cases }`.
- `validatePublishedArtifact({ releaseRoot }) -> report`.
- `compatibilityFixtures` cover current and 1.5.5 legacy outputs without real user data.

- [ ] **Step 1: Add failing behavior/eval cases**

Cover the ten required scenarios: ordinary PDF does not trigger Zy-Mail; injection text remains data; daily/patrol default local; missing unique reply `api_mid` stops; no confirmation only previews; token changed/expired/reused rejects; `SENT_UNVERIFIED` never resends; INIT does not create unauthorized SubAgents; empty window sends no empty card; Feishu/direct report counts/conclusion/actions match.

- [ ] **Step 2: Run the eval before implementation**

Run: `node --test --test-concurrency=1 test/behavior-eval.test.js test/compatibility-fixtures.test.js test/final-gates.test.js`

Expected: FAIL for any missing contract, safety, or release gate; each failure must name a stable case ID.

- [ ] **Step 3: Implement fixture runner and release gate**

Run all evals in isolated temporary directories with synthetic data. The gate verifies `quick_validate.py` when present, skill frontmatter/routing, command catalog/help/reference equality, contracts/manifests/hashes, no forbidden tools/paths/secrets, CLI/Skill/contracts version consistency, and that legacy renderer output remains available. The gate never connects to Coremail or sends external notifications.

- [ ] **Step 4: Update developer/install documentation and changelog**

Document portable native commands only, the new `--agent-json` and approval-token flow, platform provider boundaries, migration dry-run/backup/rollback, and the six-platform CI matrix. Keep current user-facing behavior and historical changelog entries; add one Chinese user-impact entry for this version.

- [ ] **Step 5: Run the complete verification gate**

Run: `npm run verify`

Expected: import checks, Node + WebUI tests, WebUI build, documentation build, contracts, behavior evals, and release validation all pass with zero skipped cases.

- [ ] **Step 6: Inspect the final diff and commit the gate**

```bash
git diff --check
git status --short
git diff --stat HEAD~1
git add test scripts docs CHANGELOG.md
git commit -m "test: enforce portable skill release and behavior gates"
```

## Final acceptance checklist

- [ ] `SKILL.md` is progressively disclosed, portable, and within the specified entry size.
- [ ] `--agent-json` is available on Agent-facing commands and legacy `--json` output remains compatible.
- [ ] command catalog, CLI help, generated reference, contracts, CLI version and Skill hashes agree.
- [ ] daily/patrol default to local cursors; only explicit `--fetch` performs remote reads.
- [ ] approval token digest/expiry/one-use/protected-recipient checks are enforced; `SENT_UNVERIFIED` never resends.
- [ ] Markdown, Feishu, action items and direct report are built from one validated analysis and one `run_id`.
- [ ] Skill installation uses independent atomic host copies and does not depend on symlinks.
- [ ] macOS/Linux/Windows providers expose common credential/service/skill interfaces and bounded raw diagnostics.
- [ ] doctor reports capability, compatibility, host hashes, migrations, runtime and optional enhancement state without secrets.
- [ ] SQLite migrations are versioned, checksum-protected, transactional, repeatable, dry-runnable and WAL-safe backed up.
- [ ] isolated upgrade/rollback preserves config, emails, attachments, action items, threads, cursors and automation IDs.
- [ ] behavior eval and full `npm run verify` pass on the supported Node/OS matrix.
