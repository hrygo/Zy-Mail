# 受控本地知识工作区 Release 1–后续切片 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 以已完成的 Release 1 切片 0–2 为基线，继续按规格 v1.2 交付切片 3–7：运营解耦、可解释搜索、可选 Obsidian 投影、自动应用 Shadow，以及逐能力 Switch/Contract，同时保持既有邮件核心链和 `/api/files` 兼容。

**Architecture:** 新工作区以 SQLite 目录表保存 Source、SourceVersion、Resource、Evidence、Candidate、Knowledge、Job、索引、投影和迁移观测，以受控对象目录保存不可变内容。DeliveryCoordinator 把运营结果和 legacy Markdown 兼容路径拆成可恢复的事务作业；WorkspaceSearch、ProjectionService、AutoApplyShadow 和 MigrationControl 各自有 capability gate、稳定回退和可观测状态。旧邮件、旧 staged Markdown、旧 `parsed_path`、`/api/files` 和旧 `obsidian-writer` 继续走兼容适配器；正式 auto-apply、全局 Obsidian 投影和发布级旧路径 Contract 仍须独立门禁批准。

**Tech Stack:** Node.js ESM、Fastify 5、`node:sqlite` 适配层、SQLite WAL、AJV 2020 JSON Schema、Node streams/crypto、Node 内置 `node:test`、React/Vite 现有 WebUI。

**Spec:** `docs/specs/design/2026-08-28-controlled-local-knowledge-workspace-design.md`（v1.2，切片 0–7）。

## Global Constraints

- Release 1 的 12 个既有提交只覆盖切片 0–2；本计划续作覆盖切片 3–7，但每一项仍是独立发布/批准边界。
- 正式 `knowledge_auto_apply`、发布级 `projection_obsidian`、`historical_fingerprint` 和 `legacy_files_contract` 默认保持 `disabled`；Shadow 只记录 would-apply，不创建正式 revision。
- 新工作区公共 API 统一使用 `snake_case`、不透明领域 ID、稳定错误、首版游标分页、`request_id` 幂等和 `expected_version` 并发保护。
- 除既有 `/api/health` 低敏感合同外，新工作区 GET/HEAD/Range/下载和 mutation 均要求实际监听 Host 与 LocalSession；`localhost`、尾点、代理头、DNS 解析结果和任意端口不自动信任。
- nonce、LocalSession、Coremail SID/Cookie、密码、私有配置、原始正文、绝对路径和完整环境变量不进入日志、审计、DTO、持久 job 或提交。
- SQLite 事务只包含短时状态写入、唯一性检查和 job 登记；文件、网络、解析、哈希和 stream IO 在事务外执行。
- SourceVersion、Evidence、Knowledge revision 只增不改；Evidence 只能固定到可读取的 `verified/available` SourceVersion，失败不写正式 Knowledge。
- 现有邮件、附件、业务行、legacy Markdown、Vault 文件不移动、不改写、不删除；旧 `/api/files` 字段和行为保持可用。
- 每个任务都先写失败测试，再实现最小代码，运行聚焦测试后提交一个单逻辑 commit；不修改 worktree 中已有的 `docs/specs/design/2026-08-31-webui-priority-rules-design.md`。
- 后续迁移只新增有序 migration ID；已发布的 004/005 checksum、旧支持矩阵语义和旧文件路径不回写、不覆盖。
- capability 状态至少区分 `disabled`、`shadow`、`enabled` 和 `contracted`；任何 `enabled/contracted` 状态都只能由本机门禁、故障演练和可回滚记录推进。
- 外部 Markdown/Vault、模型输出、Feishu receipt 和历史文件均视为不可信输入；不把正文、原始 query、物理路径、凭据或 provider token 写入 job、audit、trace、status 或 API DTO。

## File Map

### Contract and domain foundation

- Create: `contracts/workspace-api-v1.openapi.json` — 首期公共路径、参数、响应、状态码与安全要求。
- Create: `contracts/workspace-domain-v1.schema.json` — Source、SourceVersion、Resource、Evidence、Candidate、Knowledge DTO。
- Create: `contracts/knowledge-fact-registry-v1.schema.json` — 首期 fact registry allowlist；Release 1 不启用自动应用。
- Create: `contracts/workspace-job-v1.schema.json` — job payload、状态转换、错误 outcome 和外部回执字段。
- Create: `contracts/local-session-v1.schema.json` — bootstrap、cookie、LocalClient 线协议。
- Create: `contracts/knowledge-candidate-proposal-batch-v1.schema.json` — Agent 提案批次输入。
- Create: `contracts/candidate-evaluation-v1.schema.json` — 服务端 Evaluation 输出。
- Modify: `src/contracts/validate.js`, `src/contracts/index.js` — 注册上述 schema 和版本。
- Create: `src/workspace/errors.js`, `src/workspace/ids.js`, `src/workspace/canonical.js`, `src/workspace/capabilities.js` — 统一错误、ID、规范 JSON/哈希和 capability 读取。

### Storage, migration, and services

- Modify: `src/paths.js` — 增加 `workspace/objects/cache/exports/quarantine/trash/tmp`，只在显式初始化时创建。
- Modify: `src/db/migrations/definitions.js` — 添加单个 `004-controlled-workspace-release1` metadata-first migration，含来源、资源、Evidence、Candidate、Knowledge、Job、幂等和审计最小表。
- Create: `src/db/migrations/supported-upgrade-sources.json` — 机器可读的直接升级边界，保留一次性 importer 约定。
- Create: `src/workspace/object-store.js` — 内容寻址对象写入、fsync、原子 rename、流式读取和 Range。
- Create: `src/workspace/catalog.js` — Source/SourceVersion/Resource 登记、pin、DTO 和业务关联。
- Create: `src/services/attachment-content-store.js` — parsed_path、external legacy 与 managed object 的唯一附件读取/双读适配器。
- Create: `src/workspace/evidence.js` — locator 校验、固定版本读取、excerpt/value hash 和 Evidence 可复核。
- Create: `src/workspace/jobs.js` — transactional outbox、租约、重试、dead-letter、sent_unverified 和幂等执行。
- Create: `src/workspace/candidates.js`, `src/workspace/knowledge.js`, `src/workspace/audit.js` — Candidate batch/Evaluation、人工决策、不可变 Knowledge revision 和审计。

### Local HTTP and compatibility surface

- Create: `src/workspace/local-session.js`, `src/workspace/local-client.js` — 严格 Host、一次性 nonce、内存会话和非浏览器客户端。
- Create: `webui/src/local-session.ts` — 内置页面启动时的同源 bootstrap，失败时不把旧邮件页面变成空白。
- Create: `src/webui/routes/workspace.js` — 首期 review/candidate/knowledge/evidence/resource/content/audit API。
- Modify: `src/webui/server.js` — LocalSession、动态 bootstrap 页、严格 Host 运行模式和 workspace route 注册；旧路由保留。
- Modify: `src/webui/services/status-service.js`, `src/doctor/index.js` — 增加无敏感信息的 workspace capability/migration/job 状态。

### Tests

- Create: `test/workspace-contracts.test.js` — schema、字段 allowlist、错误/分页/ID 契约。
- Create: `test/workspace-primitives.test.js` — canonical/hash/ID/sensitivity/capability。
- Create: `test/workspace-migration.test.js` — migration、三次幂等、数据守恒和回滚边界。
- Create: `test/local-session.test.js`, `test/local-client.test.js` — Host/bootstrap/cookie/restart/nonce 线协议。
- Create: `test/workspace-catalog.test.js`, `test/workspace-object-store.test.js`, `test/attachment-content-store.test.js` — 登记、流式对象、双读和竞态复核。
- Create: `test/workspace-evidence.test.js`, `test/workspace-routes.test.js` — Evidence locator/哈希和 API Range/错误/会话。
- Create: `test/workspace-jobs.test.js`, `test/workspace-candidates.test.js`, `test/workspace-knowledge.test.js` — job/candidate/evaluation/人工 revision 全链。
- Modify: `test/contracts.test.js`, `test/db-migrations.test.js`, `test/webui-server.test.js` only for additive Release 1 assertions and explicit temporary DB/Host setup；不删除既有回归覆盖。

---

### Task 1: Slice 0 — 建立机器可读契约与统一领域原语

**Files:**

- Create: `contracts/workspace-api-v1.openapi.json`
- Create: `contracts/workspace-domain-v1.schema.json`
- Create: `contracts/knowledge-fact-registry-v1.schema.json`
- Create: `contracts/workspace-job-v1.schema.json`
- Create: `contracts/local-session-v1.schema.json`
- Create: `contracts/knowledge-candidate-proposal-batch-v1.schema.json`
- Create: `contracts/candidate-evaluation-v1.schema.json`
- Modify: `src/contracts/validate.js`
- Modify: `src/contracts/index.js`
- Create: `src/workspace/errors.js`
- Create: `src/workspace/ids.js`
- Create: `src/workspace/canonical.js`
- Create: `src/workspace/capabilities.js`
- Test: `test/workspace-contracts.test.js`
- Test: `test/workspace-primitives.test.js`

**Interfaces:**

- `assertContract(name, value)` 和 `validateContract(name, value)` 继续提供现有 AJV 入口，并新增 `workspace-api-v1`、`workspace-domain-v1`、`knowledge-fact-registry-v1`、`workspace-job-v1`、`local-session-v1`、`knowledge-candidate-proposal-batch-v1`、`candidate-evaluation-v1`。
- `newPublicId(prefix, randomBytesImpl?) -> string` 生成 `src_`、`sv_`、`rs_`、`ev_`、`kc_`、`kb_`、`kn_`、`kr_`、`job_`、`req_` 等不透明小写 base32url ID；`assertPublicId(id, prefix) -> string` 拒绝数据库行号、路径和错误前缀。
- `stableStringify(value) -> string` 对象键按规范排序、数组保序、输出 UTF-8/LF 无空白 JSON；`hashCanonical(domain, version, value) -> sha256:<64hex>` 和 `hashBytes(domain, version, bytes) -> sha256:<64hex>` 使用独立 domain tag。
- `getWorkspaceCapabilities(db) -> { workspace_catalog, workspace_resources, knowledge_candidates, knowledge_auto_apply, projection_obsidian, historical_fingerprint, legacy_files_contract }` 只读取 capability 记录，不启动 Vault/网络 IO。
- `WorkspaceError(code, message, details, status, retryable)` 的 `toPublicError(requestId)` 永不携带 SQL、路径、正文、Cookie、SID 或第三方原文。

- [x] **Step 1: Write the failing contract and primitive tests**

```js
test("workspace contracts reject mixed casing, paths, and unknown evaluation fields", () => {
  assert.doesNotThrow(() => assertContract("local-session-v1", {
    schema_version: 1,
    protocol: "local-session-v1",
    bootstrap_path: "/api/local-session/bootstrap",
    cookie_name: "zymail_local_session",
    idle_seconds: 43200,
    absolute_seconds: 604800,
  }));
  assert.throws(() => assertContract("workspace-domain-v1", {
    id: "1",
    kind: "resource",
    object_key: "/Users/private/object",
  }), /Invalid workspace-domain-v1 contract/);
  assert.equal(hashCanonical("scope", 1, { b: 2, a: 1 }), hashCanonical("scope", 1, { a: 1, b: 2 }));
});
```

- [x] **Step 2: Run the focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-primitives.test.js`

Expected: FAIL because the new contract names and workspace modules are not registered.

- [x] **Step 3: Add the JSON schemas and register them in the existing AJV loader**

Use `additionalProperties: false` for public DTOs, `snake_case` names, bounded strings/arrays, fixed enums and the shared ID/hash/time patterns. Make the OpenAPI file reference the same component schemas and enumerate the fixed HTTP status/error codes; do not add projection or auto-apply routes as enabled behavior.

- [x] **Step 4: Implement the primitive modules**

Implement `newPublicId`, `stableStringify`, `hashCanonical`, `hashBytes`, `WorkspaceError`, and capability reads using only Node standard-library crypto and the database adapter. Make `knowledge_auto_apply`, `projection_obsidian`, `historical_fingerprint`, and `legacy_files_contract` default to `disabled` when their metadata row is absent.

- [x] **Step 5: Run the focused tests and verify GREEN**

Run: `node --test --test-concurrency=1 test/workspace-contracts.test.js test/workspace-primitives.test.js`

Expected: PASS with no skipped tests; unknown fields, unsafe IDs and hash-type substitution fail deterministically.

- [x] **Step 6: Review the staged diff for secrets and commit the contract baseline**

Run: `git diff --check` and `git diff --cached --grep='password\|secret\|api_key\|token'`

Commit: `git add contracts src/contracts src/workspace test/workspace-contracts.test.js test/workspace-primitives.test.js && git commit -m "feat: establish workspace contract baseline"`

### Task 2: Slice 0 — 添加 metadata-first migration 与 capability 边界

**Files:**

- Modify: `src/paths.js`
- Modify: `src/db/migrations/definitions.js`
- Create: `src/db/migrations/supported-upgrade-sources.json`
- Test: `test/workspace-migration.test.js`
- Modify: `test/db-migrations.test.js`

**Interfaces:**

- `paths.workspace`, `paths.workspaceObjects`, `paths.workspaceCache`, `paths.workspaceExports`, `paths.workspaceQuarantine`, `paths.workspaceTrash`, `paths.workspaceTmp` 只描述受控目录；`paths.ensure()` 创建目录但不触碰 Obsidian。
- Migration `004-controlled-workspace-release1` 创建 Release 1 真正使用的 `workspace_meta`、`workspace_sources`、`email_sources`、`attachment_sources`、`legacy_file_sources`、`source_versions`、`workspace_resources`、`evidence_refs`、`knowledge_candidate_batches`、`knowledge_candidates`、`candidate_evidence`、`knowledge_entries`、`knowledge_revisions`、`knowledge_evidence`、`workspace_jobs`、`api_idempotency`、`workspace_events`，并为 `attachments` 添加 nullable `source_id/resource_id/object_hash`。
- Migration verifier 检查外键、唯一键、状态 CHECK、capability disabled 值和 `workspace_meta` generation；只做 schema/metadata 登记，不扫描/哈希历史正文。
- `SUPPORTED_UPGRADE_SOURCES` 从 `src/db/migrations/supported-upgrade-sources.json` 读取，保留当前 schema、legacy attachment 和 agent artifact 的直接升级边界，不删除旧 importer。

- [x] **Step 1: Write failing migration and preservation tests**

```js
test("workspace migration creates only Release 1 tables and seeds disabled capabilities", () => {
  const db = createDatabase(":memory:");
  const before = migrationDefinitions().map((definition) => definition.id);
  runMigrations(db, { appVersion: "1.8.5" });
  assert.ok(before.includes("004-controlled-workspace-release1"));
  assert.equal(db.prepare("SELECT value FROM workspace_meta WHERE key = 'capability.knowledge_auto_apply'").get().value, "disabled");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM knowledge_entries").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_resources").get().count, 0);
  db.close();
});

test("workspace migration is zero-side-effect on the second and third run", () => {
  const db = createDatabase(":memory:");
  runMigrations(db, { appVersion: "1.8.5" });
  const second = runMigrations(db, { appVersion: "1.8.5" });
  const third = runMigrations(db, { appVersion: "1.8.5" });
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(third.applied_ids, []);
  assert.deepEqual(third.side_effects, []);
  db.close();
});
```

- [x] **Step 2: Run the focused migration tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-migration.test.js test/db-migrations.test.js`

Expected: FAIL because migration 004, workspace tables and the new fixed checksum do not exist.

- [x] **Step 3: Implement the migration and path layout**

Add a new immutable migration ID and fixed SHA-256 checksum; use the existing runner/maintenance lock/backup boundary. Keep object paths internal, use real foreign keys where SQLite permits them, and seed `workspace_meta` with `source_generation=0`, `knowledge_generation=0`, the current migration phase and the Release 1 capability flags.

- [x] **Step 4: Update migration checksum fixtures and direct-upgrade metadata**

Extend the existing checksum expectation without changing published legacy aliases. Add a JSON source entry for the current pre-workspace schema/artifact versions and assert it is valid JSON with no absolute paths or credentials.

- [x] **Step 5: Run migration, rollback, and existing DB tests**

Run: `node --test --test-concurrency=1 test/workspace-migration.test.js test/db-migrations.test.js test/db-migration-rollback.test.js test/migration-service.test.js`

Expected: PASS; existing email/attachment rows remain unchanged and repeated migration has no new side effects.

- [x] **Step 6: Commit the schema boundary**

Run: `git diff --check`

Commit: `git add src/paths.js src/db/migrations src/db/migrations/supported-upgrade-sources.json test/workspace-migration.test.js test/db-migrations.test.js && git commit -m "feat: add release one workspace schema boundary"`

### Task 3: Slice 0 — LocalSession、严格 Host 与旧 WebUI 保持兼容

**Files:**

- Create: `src/workspace/local-session.js`
- Create: `src/workspace/local-client.js`
- Create: `webui/src/local-session.ts`
- Modify: `src/webui/server.js`
- Modify: `src/webui/request-security.js`
- Test: `test/local-session.test.js`
- Test: `test/local-client.test.js`
- Modify: `test/webui-server.test.js`

**Interfaces:**

- `createLocalSessionService({ clock, randomBytes, idleMs, absoluteMs, allowedHosts, secure })` 返回 `issueBootstrapNonce(host)`, `bootstrap({ host, origin, fetchSite, contentType, nonce, clientKind })`, `authenticate(request)`, `validateHost(host)`, `setListeningHosts(hosts)`, `generation`。
- `createLocalClient({ baseUrl, fetchImpl })` 只把 nonce/cookie 保存在对象内存，执行 GET 启动页 → 提取 nonce → 同 Host POST bootstrap；`request(path, options)` 自动添加内存 Cookie，不读写配置或日志。
- `buildWebuiServer({ strictHost = false, localSessionService })` 在新 workspace 路由和 bootstrap 路径上始终使用严格校验；`startWebui()` listen 后用真实端口设置 allowlist 并启用全 `/api` strict Host。`strictHost=false` 仅保留现有直接 `app.inject`/嵌入测试的兼容模式，旧业务路由不绕过生产入口的 strict Host。
- `/` 返回 no-store、无业务数据的静态启动页和一次性 DOM nonce；`POST /api/local-session/bootstrap` 只接受 `{ nonce }`，成功仅返回 `authenticated/expires_at/request_id` 并设置 host-only HttpOnly SameSite=Strict cookie。

- [x] **Step 1: Write failing security tests**

```js
test("rejects localhost, trailing-dot, proxy, and wrong-port hosts", () => {
  const service = createLocalSessionService({ allowedHosts: ["127.0.0.1:12345", "[::1]:12345"] });
  for (const host of ["localhost:12345", "127.0.0.1.:12345", "127.0.0.1:54321", "evil.invalid", "127.0.0.1:12345, evil.invalid"]) {
    assert.equal(service.validateHost(host).ok, false);
  }
});

test("consumes a bootstrap nonce once and invalidates sessions after generation rotation", () => {
  const service = createLocalSessionService({ allowedHosts: ["127.0.0.1:12345"], clock: () => 1_700_000_000_000 });
  const nonce = service.issueBootstrapNonce("127.0.0.1:12345");
  const first = service.bootstrap({ host: "127.0.0.1:12345", nonce, contentType: "application/json", clientKind: "local" });
  assert.equal(first.authenticated, true);
  assert.throws(() => service.bootstrap({ host: "127.0.0.1:12345", nonce, contentType: "application/json", clientKind: "local" }), /INVALID_BOOTSTRAP_NONCE/);
  const rotated = createLocalSessionService({ allowedHosts: ["127.0.0.1:12345"] });
  assert.equal(rotated.authenticate({ headers: { cookie: first.cookie } }).ok, false);
});
```

- [x] **Step 2: Run the security tests and verify RED**

Run: `node --test --test-concurrency=1 test/local-session.test.js test/local-client.test.js`

Expected: FAIL because the LocalSession modules and bootstrap route do not exist.

- [x] **Step 3: Implement the in-memory LocalSession service and LocalClient**

Hash stored nonces/session IDs instead of retaining raw values where possible; never put nonce in query parameters, access logs, audit rows or persistent DB tables. Bound nonce count, bootstrap attempts and request body shape. Set idle and absolute expiry, generation rotation, `X-Request-Id`, no-store/security headers and generic error details.

- [x] **Step 4: Integrate bootstrap page and server hooks without changing legacy route contracts**

Serve the existing built page with a generated nonce meta value and a same-origin bootstrap helper. Apply strict Host to all `/api` requests when the production start path is active; allow `/api/health` to remain session-free but Host-checked, and keep old routes callable through the existing compatibility builder tests. Register workspace routes behind the same middleware.

- [x] **Step 5: Run LocalSession and old WebUI tests**

Run: `node --test --test-concurrency=1 test/local-session.test.js test/local-client.test.js test/webui-server.test.js test/webui-file-routes.test.js test/webui-files.test.js`

Expected: PASS; old `/api/files` metadata/content remains unchanged, and no test observes a session/nonce in a response body other than the bootstrap page DOM.

- [x] **Step 6: Commit the security baseline**

Run: `git diff --check`

Commit: `git add src/workspace/local-session.js src/workspace/local-client.js webui/src/local-session.ts src/webui/server.js src/webui/request-security.js test/local-session.test.js test/local-client.test.js test/webui-server.test.js && git commit -m "feat: protect workspace APIs with local sessions"`

### Task 4: Slice 1 — Source/Resource 登记、对象存储和附件双读

**Files:**

- Create: `src/workspace/object-store.js`
- Create: `src/workspace/catalog.js`
- Create: `src/services/attachment-content-store.js`
- Create: `src/workspace/evidence.js`
- Modify: `src/paths.js`
- Modify: `src/db/migrations/definitions.js` only if a missing Release 1 column/index is discovered by the failing test
- Test: `test/workspace-object-store.test.js`
- Test: `test/workspace-catalog.test.js`
- Test: `test/attachment-content-store.test.js`
- Test: `test/workspace-evidence.test.js`

**Interfaces:**

- `createObjectStore({ root, tmpRoot, fsImpl, clock })` exposes `putReadable(readable, metadata)`, `open(objectHash, range)`, `stat(objectHash)`, `verify(objectHash)`; it streams through SHA-256/counting Transform, fsyncs, atomically renames and never returns internal `object_key` in public DTOs.
- `createWorkspaceCatalog({ db, objectStore, attachmentStore, clock })` exposes `registerEmail(emailId)`, `registerAttachment(attachmentId)`, `pinSourceVersion(sourceVersionId)`, `getResource(resourceId)`, `getSourceVersion(sourceVersionId)`, `resourceDto(resourceId)`。
- `createAttachmentContentStore({ db, objectStore, roots, root, clock })` exposes `inspect(attachmentId)`, `copyLegacyToManaged(attachmentId)`, `open(attachmentId, range)`, `recordFallback(attachmentId, reasonCode)`; external file access uses root allowlist, realpath, `O_NOFOLLOW` where available, pre/post `fstat`, expected size and object hash.
- `createEvidenceService({ db, objectStore, catalog, clock })` exposes `createEvidence(input)` and `verifyEvidence(evidenceId)`; Release 1 supports `text_range` and `file_byte_range` fully, rejects invalid/unsupported locator shapes with stable errors, and never reads the mutable source after pinning. `hashExcerpt(text)` is the exported `evidence-excerpt`/v1 hash helper used by locator tests.

- [x] **Step 1: Write failing object/catalog/evidence tests**

```js
test("streaming object storage preserves bytes and does not expose object paths", async () => {
  const result = await store.putReadable(Readable.from([Buffer.from("first"), Buffer.from("\nsecond")]), { mediaType: "text/plain" });
  assert.match(result.object_hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal("object_key" in result, false);
  assert.equal((await collect(store.open(result.object_hash))).toString(), "first\nsecond");
});

test("a pinned attachment remains readable after the legacy file changes", async () => {
  const registered = catalog.registerAttachment(attachmentId);
  const version = await catalog.pinSourceVersion(registered.source_version_id);
  writeFileSync(legacyPath, "changed externally");
  const evidence = await evidenceService.createEvidence({
    source_id: version.source_id,
    source_version_id: version.source_version_id,
    locator_type: "text_range",
    locator: { resource_id: version.resource_id, coordinate_space: "utf8", start: 0, end: 5, excerpt_hash: hashExcerpt("hello") },
    display_excerpt: "hello",
  });
  assert.equal((await evidenceService.verifyEvidence(evidence.evidence_id)).available, true);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-object-store.test.js test/workspace-catalog.test.js test/attachment-content-store.test.js test/workspace-evidence.test.js`

Expected: FAIL because the object store, catalog, attachment adapter and Evidence service are not implemented.

- [x] **Step 3: Implement streaming content-addressed storage**

Use a temporary file under the same filesystem, counting/hash Transform, `fsync`, atomic rename to `objects/sha256/ab/cd/<hash>`, and reuse existing objects. On a post-write DB failure leave only an unreferenced object for report-only recovery; on missing object mark the resource unavailable instead of fabricating content.

- [x] **Step 4: Implement metadata-first Source/Resource registration and pinning**

Register one email/attachment by stable business relation with no duplicate source/resource rows. Keep database-native and external-legacy resources distinct; `pinSourceVersion` materializes a fixed managed object, records canonical/object hash taxonomy, updates the source current pointer and increments source generation in a short transaction.

- [x] **Step 5: Implement AttachmentContentStore dual-read and Evidence verification**

Prefer a verified managed object, otherwise use the old parsed path through the adapter and record a bounded fallback event. Read external files from one descriptor, compare identity/size before and after, and create `changed_external`/`unverifiable` state on mismatch. Evidence verification must check source ownership, resource equality, SourceVersion state, object hash, locator bounds and excerpt/value hash before returning available.

- [x] **Step 6: Run focused tests plus attachment regressions**

Run: `node --test --test-concurrency=1 test/workspace-object-store.test.js test/workspace-catalog.test.js test/attachment-content-store.test.js test/workspace-evidence.test.js test/attachment-path.test.js test/attachment-store.test.js test/webui-attachments.test.js`

Expected: PASS; legacy attachment readers still work and pinned content is unaffected by later external changes.

- [x] **Step 7: Commit the read-only source slice**

Run: `git diff --check`

Commit: `git add src/workspace/object-store.js src/workspace/catalog.js src/services/attachment-content-store.js src/workspace/evidence.js src/paths.js test/workspace-object-store.test.js test/workspace-catalog.test.js test/attachment-content-store.test.js test/workspace-evidence.test.js && git commit -m "feat: add immutable workspace resources and evidence"`

### Task 5: Slice 1 — 流式 Resource/Evidence API 与 `/api/files` 兼容

**Files:**

- Create: `src/webui/routes/workspace.js`
- Modify: `src/webui/server.js`
- Modify: `src/webui/routes/files.js` only if additive security headers are required and existing response fields remain unchanged
- Test: `test/workspace-routes.test.js`
- Modify: `test/webui-file-routes.test.js` only for explicit compatibility assertions

**Interfaces:**

- `workspaceRoutes(app, { db, catalog, evidenceService, candidateService, knowledgeService, jobService, sessionService, pageTokens })` registers `/api/workspace/review`, `/candidates/:candidate_id`, `/evidence/:evidence_id`, `/resources/:resource_id`, `/resources/:resource_id/content`, `/audit` and the Release 1 knowledge read/decision paths.
- JSON collection responses are `{ data, next_page_token, snapshot_version, degraded, request_id }`; single resources include `id/version/created_at/updated_at`; every JSON response adds `X-Request-Id`; binary responses add the header only.
- Resource content supports one valid byte Range with `ETag: "<object_hash>"`, `Accept-Ranges`, exact `Content-Length`, sanitized `Content-Disposition` and `206 Content-Range`; invalid/multiple ranges return `416` without reading a full Buffer.
- All workspace routes return the flat error shape `{ code, message, details?, request_id, retryable }`; no `error: { ... }` nesting and no physical path/object key.

- [x] **Step 1: Write failing route contract tests**

```js
test("workspace metadata requires a session and never returns a physical path", async () => {
  const unauthenticated = await app.inject({ method: "GET", url: `/api/workspace/resources/${resourceId}`, headers: { host: "127.0.0.1:12345" } });
  assert.equal(unauthenticated.statusCode, 401);
  const response = await authenticatedClient.request(`/api/workspace/resources/${resourceId}`);
  assert.equal(response.status, 200);
  assert.equal("object_key" in response.json, false);
  assert.equal("path" in response.json, false);
});

test("resource content streams a single range", async () => {
  const response = await authenticatedClient.request(`/api/workspace/resources/${resourceId}/content`, { headers: { range: "bytes=2-5" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.match(response.headers.get("content-range"), /^bytes 2-5\//);
  assert.equal(Buffer.from(await response.arrayBuffer()).length, 4);
});
```

- [x] **Step 2: Run focused routes and compatibility tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-routes.test.js test/webui-file-routes.test.js`

Expected: FAIL because `/api/workspace/*` and streaming Range handling do not exist.

- [x] **Step 3: Implement route-level session/error/request-id/pagination adapters**

Use the existing Fastify registration style, keep path parsing in the adapter, validate all query/body fields against the contract, and use HMAC-signed generation-bound page tokens. Use a fixed internal keyset/ID cursor; never expose `OFFSET`, DB row IDs or raw query strings.

- [x] **Step 4: Implement metadata and binary streaming handlers**

Return only allowlisted DTO fields. For content, open the catalog-resolved descriptor/object, pre/post check identity, stream the requested range, and close/discard on change. Inline only safe text/images according to the resource policy; force HTML/SVG/Office/archive/unknown content to attachment.

- [x] **Step 5: Run route and old API regressions**

Run: `node --test --test-concurrency=1 test/workspace-routes.test.js test/webui-file-routes.test.js test/webui-files.test.js test/webui-attachments.test.js test/webui-mail-routes.test.js test/webui-server.test.js`

Expected: PASS; old `/api/files` still returns its existing root/path fields only through its existing adapter, while new workspace endpoints never do.

- [x] **Step 6: Commit the read-only API slice**

Run: `git diff --check`

Commit: `git add src/webui/routes/workspace.js src/webui/server.js src/webui/routes/files.js test/workspace-routes.test.js test/webui-file-routes.test.js && git commit -m "feat: expose protected streaming workspace resources"`

### Task 6: Slice 2 — Candidate batch、服务端 Evaluation 与 durable job

**Files:**

- Create: `src/workspace/jobs.js`
- Create: `src/workspace/candidates.js`
- Modify: `src/workspace/capabilities.js`
- Modify: `src/contracts/validate.js`, `src/contracts/index.js`
- Modify: `src/db/migrations/definitions.js` only for schema corrections found by tests
- Test: `test/workspace-jobs.test.js`
- Test: `test/workspace-candidates.test.js`

**Interfaces:**

- `createWorkspaceJobService({ db, clock, random })` exposes `enqueue`, `lease`, `heartbeat`, `succeed`, `fail`, `recoverExpired`, `requeueDeadLetter`, `getStatusCounts`; dedupe key is `SHA-256(kind, aggregate_id, aggregate_version, payload_hash)` and payload stores IDs/versions/hashes only.
- `createCandidateService({ db, catalog, evidenceService, knowledgeService, jobService, audit, clock })` exposes `createBatch`, `createAndEvaluate`, `evaluateCandidate`, `getCandidate`, `listReview`, `decide`；`createAndEvaluate` is an asynchronous test/CLI convenience that creates one valid batch and evaluates its first candidate without changing batch semantics。
- `createBatch` validates a `knowledge-candidate-proposal-batch-v1`, stores proposal JSON as untrusted data, creates per-candidate rows/jobs with one batch fingerprint, and records `expected_count=0` separately from partial/failed generation。
- `evaluateCandidate` re-reads Evidence/SourceVersion/current Knowledge/registry/high-water server-side, ignores proposal `status`, `disposition`, `computed`, `sensitivity`, `policy_version` and `auto_apply_eligible`, and writes a `candidate-evaluation-v1` with `auto_apply_eligible=false` and `AUTO_APPLY_DISABLED` in Release 1.
- `api_idempotency` operations provide `begin/replay/complete/tombstone`; same operation/request ID plus same request hash replays, a different hash returns `IDEMPOTENCY_CONFLICT`, and an expired tombstone returns `IDEMPOTENCY_EXPIRED` without reapplying a decision.

- [x] **Step 1: Write failing job and candidate tests**

```js
test("candidate batches distinguish empty, partial, and technical failure", () => {
  const empty = candidateService.createBatch(validBatch({ proposals: [] }));
  assert.equal(empty.status, "succeeded");
  assert.equal(empty.expected_count, 0);
  const partial = candidateService.createBatch(validBatch({ proposals: [validProposal(), { operation: "unknown" }] }));
  assert.equal(partial.status, "partial");
  assert.equal(partial.failed_count, 1);
});

test("server evaluation ignores model disposition and never enables auto apply", () => {
  const candidate = candidateService.createBatch(validBatch({ proposals: [{ ...validProposal(), model_assessment: { explicitness: "high", evidence_strength: "direct" }, disposition: "auto_applied", sensitivity: "normal" }] }));
  const evaluated = candidateService.evaluateCandidate(candidate.candidate_ids[0]);
  assert.equal(evaluated.evaluation.disposition, "pending_review");
  assert.equal(evaluated.evaluation.auto_apply_eligible, false);
  assert.ok(evaluated.evaluation.reason_codes.includes("AUTO_APPLY_DISABLED"));
});

test("lease expiry is recoverable and sent_unverified is not silently retried", () => {
  const job = jobService.enqueue({ kind: "candidate", aggregate_id: "kc_test", aggregate_version: 1, payload: { candidate_id: "kc_test" } });
  const leased = jobService.lease("worker-a", { lease_ms: 1 });
  assert.equal(leased.job_id, job.job_id);
  assert.equal(jobService.recoverExpired({ now: new Date(Date.now() + 10) }), 1);
  jobService.lease("worker-a");
  jobService.markSentUnverified(leased.job_id, { reason_code: "RECEIPT_MISSING" });
  assert.equal(jobService.recoverExpired({ now: new Date(Date.now() + 100000) }), 0);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-jobs.test.js test/workspace-candidates.test.js`

Expected: FAIL because the job/candidate services and idempotency state do not exist.

- [x] **Step 3: Implement short-transaction job state machine**

Use conditional updates for lease ownership/version, bounded exponential backoff with jitter injection for tests, explicit `outcome` values, and no automatic transition out of `sent_unverified`, `needs_action` or `dead_letter`. Keep external receipts as references, never as secrets or response bodies.

- [x] **Step 4: Implement batch persistence and server Evaluation**

Compute proposal/candidate/batch fingerprints from the fixed canonical inputs, link Evidence through `candidate_evidence`, update batch counters atomically, and enqueue candidate jobs in the same transaction as candidate rows. Technical failures keep generated/evaluating state and increment failure counters; they do not become business rejected.

- [x] **Step 5: Implement API idempotency and recovery tests**

Persist request hash/result pointer/response snapshot for the seven-day retry window and preserve a non-reusable tombstone after snapshot expiry. Test duplicate enqueue, duplicate evaluation, process restart simulation, lease takeover, dead-letter requeue with reason/requeue ID, and same request ID with a different body.

- [x] **Step 6: Run focused and contract tests**

Run: `node --test --test-concurrency=1 test/workspace-jobs.test.js test/workspace-candidates.test.js test/workspace-contracts.test.js test/db-migrations.test.js`

Expected: PASS; service-side Evaluation is authoritative and all Release 1 auto-apply/projection/historical-fingerprint flags remain disabled.

- [x] **Step 7: Commit the Candidate/job slice**

Run: `git diff --check`

Commit: `git add src/workspace/jobs.js src/workspace/candidates.js src/workspace/capabilities.js src/contracts src/db/migrations/definitions.js test/workspace-jobs.test.js test/workspace-candidates.test.js && git commit -m "feat: add reviewed candidate batches and durable jobs"`

### Task 7: Slice 2 — 人工决策与不可变 Knowledge revision

**Files:**

- Create: `src/workspace/knowledge.js`
- Create: `src/workspace/audit.js` if Task 1's helper is insufficient for event allowlists
- Modify: `src/workspace/candidates.js`
- Modify: `src/webui/routes/workspace.js`
- Modify: `src/webui/services/status-service.js`
- Modify: `src/doctor/index.js`
- Test: `test/workspace-knowledge.test.js`
- Modify: `test/webui-status.test.js` only for additive component assertions
- Modify: `test/doctor-agent-json.test.js` only for additive workspace capability assertions

**Interfaces:**

- `createKnowledgeService({ db, evidenceService, jobService, audit, registry, clock })` exposes `listEntries`, `getEntry`, `listRevisions`, `acceptCandidate`, `appendRevision`, `computeContentHash`。
- `acceptCandidate(candidateId, { decision, expected_version, request_id, reason, actor })` accepts only `accept|reject|defer`; it uses the idempotency store, revalidates all Evidence and expected current revision on accept, and returns target ID/version/revision, audit event ID and related job ID.
- `create` inserts a stable `knowledge_entries` row plus revision 1; `update_fact` appends a revision after exact expected revision/typed value checks; both preserve prior rows and Evidence links. Unsupported merge/split/conflict operations remain manual states and never mutate a competing entry.
- `knowledge_entries.identity_key` is server-computed; fact entries use registry identity only when entity/fact_path/scope are complete, otherwise NULL. Sensitivity is max of supporting Evidence and cannot be lowered by candidate, frontmatter or user decision.
- Status output adds `knowledge.candidates`, `knowledge.auto_apply`, `workspace.catalog`, `workspace.objects`, `workspace.jobs`, and `workspace.migration` without nonce/session/path/query/body details; Obsidian projection remains `disabled` and does not read the Vault.

- [x] **Step 1: Write failing decision/revision tests**

```js
test("accept creates an immutable revision and reject/defer never creates one", () => {
  const candidate = candidateService.createAndEvaluate(validCreateProposal());
  const accepted = candidateService.decide(candidate.candidate_id, { decision: "accept", expected_version: candidate.version, request_id: newPublicId("req"), actor: "local_user" });
  assert.match(accepted.revision_id, /^kr_/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM knowledge_revisions WHERE entry_id = ?").get(accepted.entry_id).count, 1);
  assert.throws(() => knowledgeService.appendRevision(accepted.entry_id, { claim: "tampered" }, accepted.revision_id), /VERSION_CONFLICT/);
  const deferred = candidateService.createAndEvaluate(validCreateProposal({ claim: "later" }));
  candidateService.decide(deferred.candidate_id, { decision: "defer", expected_version: deferred.version, request_id: newPublicId("req"), actor: "local_user" });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM knowledge_revisions WHERE claim = 'later'").get().count, 0);
});

test("replaying the same decision is idempotent and a stale version is rejected", () => {
  const candidate = candidateService.createAndEvaluate(validCreateProposal());
  const request = { decision: "accept", expected_version: candidate.version, request_id: newPublicId("req"), actor: "local_user" };
  const first = candidateService.decide(candidate.candidate_id, request);
  assert.deepEqual(candidateService.decide(candidate.candidate_id, request), first);
  assert.throws(() => candidateService.decide(candidate.candidate_id, { ...request, request_id: newPublicId("req"), expected_version: candidate.version }), /VERSION_CONFLICT/);
});
```

- [x] **Step 2: Run focused knowledge tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-knowledge.test.js`

Expected: FAIL because KnowledgeService and candidate decision handling do not exist.

- [x] **Step 3: Implement immutable KnowledgeService**

Build content hashes from the fixed revision JSON including `fact_schema_version`, calculate identity/sensitivity server-side, insert revision/evidence/audit/job in one short transaction, and update the current pointer with `expected_version`. Do not use model wording as authorization and do not write a second row for a replay.

- [x] **Step 4: Connect candidate decisions and workspace review/detail routes**

Expose only the fixed review/detail/knowledge/revision/evidence DTOs; accept/reject/defer require `request_id` and `expected_version`. `accept` returns a revision or a deterministic 4xx gate error; `reject/defer` update only candidate state and audit. Never add a free-form Knowledge body mutation or projection writer.

- [x] **Step 5: Add status/doctor capability reporting**

Read only counts, generations, disabled flags and stable reason codes. Keep `/api/health` exactly backward compatible. Do not include physical paths, mail counts in unauthorized responses, source bodies, nonce, session or configuration values.

- [x] **Step 6: Run Slice 2 and compatibility tests**

Run: `node --test --test-concurrency=1 test/workspace-knowledge.test.js test/workspace-candidates.test.js test/workspace-routes.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/webui-mail-routes.test.js test/webui-attachments.test.js`

Expected: PASS; manual acceptance creates one new revision, old revisions remain readable, and rejection/defer/invalid evidence never creates formal Knowledge.

- [x] **Step 7: Commit the manual knowledge slice**

Run: `git diff --check`

Commit: `git add src/workspace/knowledge.js src/workspace/candidates.js src/workspace/audit.js src/webui/routes/workspace.js src/webui/services/status-service.js src/doctor/index.js test/workspace-knowledge.test.js test/workspace-candidates.test.js test/workspace-routes.test.js test/webui-status.test.js test/doctor-agent-json.test.js && git commit -m "feat: add manual knowledge revisions"`

### Task 8: Release 1 integration, review, and verification gate

**Files:**

- Modify: `src/webui/server.js`, `src/workspace/capabilities.js`, `docs/DEVELOPMENT.md` only for verified operational notes and capability boundaries
- Test: all Release 1 tests and existing Node/WebUI suites

**Interfaces:**

- `npm test`, `npm run check:imports`, `npm run verify`, and `git diff --check` are the repository gates from the specification.
- Release 1 status must explicitly show `knowledge.auto_apply=disabled`, `projection.obsidian=disabled`, `historical_fingerprint=disabled`, and `legacy_files_contract=disabled`, while the old mail/file paths remain available through their compatibility adapters.

- [x] **Step 1: Re-read the plan and build a requirement checklist**

Check each Release 1 acceptance item: schemas before routes; strict Host/bootstrap; no-session denial for workspace GET; immutable source/resource/Evidence; streaming Range; candidate empty/partial/technical states; server Evaluation; request tombstones; lease recovery; manual revision immutability; old email core and `/api/files`; no auto-apply/Obsidian/full fingerprint/Contract.

- [x] **Step 2: Run the complete test suite and repository gates**

Run: `npm test`

Run: `npm run check:imports`

Run: `npm run verify`

Run: `git diff --check`

Expected: each command exits 0. If an existing test relies on the real `ZYMAIL_HOME`, isolate only that test with its existing fixture helper; never change runtime behavior to hide a failed assertion.

- [x] **Step 3: Perform code-quality, security, and migration review**

Review changed files with the five axes: correctness, readability, architecture, security, performance. Confirm all SQL is parameterized, all external input is schema-validated, all streams are bounded and descriptor-checked, no response leaks path/ID/session, no new dependency was added, and no changed file exceeds a healthy responsibility boundary. Run `npm audit --omit=dev` and record only the exit status/severity summary, not environment data.

- [x] **Step 4: Run a final sensitive-data scan and inspect the VCS diff**

Run: `git status --short`, `git diff --stat`, `git diff --check`, and the repository sensitive scan. Verify the pre-existing untracked priority-rules spec is untouched and no credential/config/session artifact is staged.

- [x] **Step 5: Complete the verification-before-completion checklist**

Only report a completed Release 1 if fresh command output confirms tests/build/gates, every requirement checklist item is evidenced, and any remaining limitations are explicitly marked as later slices. Mark the implementation plan tasks with the observed completion state and keep the future capability flags disabled.

## Continuation Plan: Release 1 后的切片 3–7

以下任务承接上面的 12 个已完成提交。每个任务先落测试、确认 RED，再写最小实现、确认 GREEN，最后单独提交；任何任务失败都保留上一稳定路径，不能通过把 capability 标成 `enabled` 来绕过专属门禁。

### Continuation File Map

- Create: `contracts/workspace-delivery-v1.schema.json` — DeliveryCoordinator 回执和旧退出语义的机器契约。
- Create: `contracts/retrieval-trace-v1.schema.json` — 查询类别、high-water、敏感预算和降级原因契约。
- Create: `contracts/workspace-projection-v1.schema.json` — ProjectionService、三方对账和受控 Base 的契约。
- Create: `contracts/auto-apply-shadow-v1.schema.json` — fact registry/update_fact Shadow 回放契约。
- Create: `contracts/capability-switch-v1.schema.json` — 本机 capability gate、回滚和 Contract 观测契约。
- Create: `src/services/delivery-coordinator.js` — 分离 job 登记、本地 action-items、外部 Feishu、直接报告和 legacy Markdown 的事务协调器。
- Create: `src/services/legacy-markdown-adapter.js` — 旧 staged Markdown 的隔离读取/部署适配器；不成为其他下游的前置条件。
- Create: `src/workspace/search.js` — knowledge/evidence 分类型索引、预算、high-water 和 retrieval trace。
- Create: `src/workspace/projection.js` — 可选 Obsidian 受控目录、确定性 renderer、三方对账和只写受控文件。
- Create: `src/workspace/auto-apply-shadow.js` — 服务端 fact registry、确定性 extractor/renderer 和离线 Shadow 决策。
- Create: `src/workspace/migration-control.js` — metadata-first、checkpoint fingerprint、直接升级、Switch/Contract、回滚和容量门禁。
- Modify: `src/workspace/jobs.js`, `src/workspace/capabilities.js`, `src/contracts/index.js`, `src/contracts/validate.js` — 扩展但不破坏既有 job/flag/contract 入口。
- Modify: `src/db/migrations/definitions.js` — 只追加 006–010 有序迁移；每个迁移为实际切片新增的表、约束和 job kind 服务。
- Modify: `scripts/pipeline/run-all.js`, `scripts/pipeline/search-index.js`, `scripts/pipeline/migrate.js` — 只接入已通过 gate 的兼容适配器和命令观测。
- Modify: `src/webui/routes/workspace.js`, `src/webui/services/status-service.js`, `src/doctor/index.js` — 新增搜索/投影/迁移状态与 API，保持未授权低敏响应和旧路由合同。
- Test: `test/workspace-delivery.test.js`, `test/workspace-search.test.js`, `test/workspace-projection.test.js`, `test/workspace-auto-apply-shadow.test.js`, `test/workspace-capability-switch.test.js`。
- Modify: `test/workspace-migration.test.js`, `test/workspace-jobs.test.js`, `test/workspace-routes.test.js`, `test/webui-status.test.js`, `test/doctor-agent-json.test.js`, `test/pipeline-deploy.test.js`, `test/pipeline-agent-result.test.js` — 只增加对应切片的回归夹具。

### Task 9: Slice 3 — DeliveryCoordinator 与 transactional operational jobs

**Files:**

- Create: `contracts/workspace-delivery-v1.schema.json`
- Create: `src/services/delivery-coordinator.js`
- Create: `src/services/legacy-markdown-adapter.js`
- Modify: `src/workspace/jobs.js`, `src/workspace/capabilities.js`, `src/contracts/validate.js`, `src/contracts/index.js`
- Modify: `src/db/migrations/definitions.js`（新增 `006-controlled-workspace-delivery`）
- Modify: `scripts/pipeline/run-all.js`
- Test: `test/workspace-delivery.test.js`, `test/workspace-jobs.test.js`, `test/pipeline-deploy.test.js`, `test/pipeline-agent-result.test.js`

**Interfaces:**

- `createDeliveryCoordinator({ db, jobService, clock, runLegacyMarkdown, runActionItems, runFeishu, runDirectReport })` 返回 `registerAnalysis(input)`, `confirmReceipt(deliveryId, kind, receipt)`, `complete(deliveryId)`, `get(deliveryId)`。
- `registerAnalysis({ run_id, pipeline, snapshot_hash, analysis_hash, staged_markdown, has_action_items, feishu_enabled, candidate_job })` 在一个 SQLite transaction 中创建 `workspace_delivery_runs`、四类 receipt（`job_registered`、`action_items`、`feishu`、`direct_report`）和独立 operational jobs；payload 只保存 run/analysis/snapshot/hash/ID。
- `legacyMarkdownAdapter({ outputDir, snapshotPath })` 返回 `{ available, files, reason_code }`，只读受控 staged 目录；没有 Markdown 时返回 `available:false`，不得阻止 action-items、Feishu、候选 job 或 pipeline 终态。
- Delivery 状态的合法值是 `registered|partial|completed|failed|sent_unverified|needs_action`；pipeline 旧退出合同仍由旧路径决定，candidate/projection pending 不把已成功的 daily 标成失败。

- [x] **Step 1: Write the failing delivery and no-Markdown tests**

```js
it("registers operational jobs atomically even when Markdown is absent", () => {
  const delivery = coordinator.registerAnalysis({
    run_id: "daily-run-1", pipeline: "daily", snapshot_hash: "sha256:" + "a".repeat(64),
    analysis_hash: "sha256:" + "b".repeat(64), staged_markdown: false,
    has_action_items: true, feishu_enabled: true,
  });
  assert.equal(delivery.markdown.status, "skipped");
  assert.equal(delivery.action_items.status, "pending");
  assert.equal(delivery.feishu.status, "pending");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_delivery_runs").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workspace_jobs WHERE kind = 'operational_delivery'").get().count, 3);
});

it("does not report Feishu success without a provider receipt", () => {
  const delivery = coordinator.registerAnalysis(validDelivery({ staged_markdown: false }));
  coordinator.confirmReceipt(delivery.delivery_id, "action_items", { status: "confirmed" });
  const result = coordinator.complete(delivery.delivery_id);
  assert.equal(result.feishu.status, "sent_unverified");
  assert.equal(result.pipeline_status, "sent_unverified");
});
```

- [x] **Step 2: Run the focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-delivery.test.js test/workspace-jobs.test.js test/pipeline-deploy.test.js`

Expected: FAIL because the delivery tables, extended job kind and coordinator do not exist.

- [x] **Step 3: Add migration 006 and extend job enqueue atomically**

Create `workspace_delivery_runs` and `workspace_delivery_receipts` with foreign-keyed `run_id`, unique `(delivery_id, kind)`, bounded statuses and a `snapshot_hash`; rebuild `workspace_jobs` transactionally only to add `operational_delivery`, preserving all existing rows and indexes. Refactor `jobs.js` around an internal `enqueueInTransaction()` helper while keeping `enqueue()` behavior unchanged.

- [x] **Step 4: Implement DeliveryCoordinator and the legacy adapter**

Validate hashes and IDs at the service boundary, hash the analysis/snapshot inputs, register all required jobs in one transaction, and model external Feishu as `sent_unverified` until an explicit receipt is confirmed. Keep action-item database writes local and idempotent; never put Markdown or message body content in a job or audit payload.

- [x] **Step 5: Connect run-all through a shadow-compatible coordinator path**

When `delivery_coordinator` is `shadow`, observe the independent statuses alongside the old subprocess sequence. If no staged Markdown exists, continue action-items/Feishu processing when their validated artifacts exist and retain `DEPLOY_NO_OUTPUT` only for the legacy case with no usable analysis/artifact; never delete or rewrite an old staged file. Keep the runtime switch disabled until the slice gate is recorded.

- [x] **Step 6: Run RED/GREEN regressions and commit the slice**

Run: `node --test --test-concurrency=1 test/workspace-delivery.test.js test/workspace-jobs.test.js test/pipeline-deploy.test.js test/pipeline-agent-result.test.js test/workspace-contracts.test.js`

Expected: PASS with no staged-Markdown action-items/Feishu regression, no unknown job state after injected failure before/after receipt, and `delivery_coordinator=shadow` or `disabled` rather than formal `enabled`.

Commit: `git add contracts/workspace-delivery-v1.schema.json src/services/delivery-coordinator.js src/services/legacy-markdown-adapter.js src/workspace/jobs.js src/workspace/capabilities.js src/contracts src/db/migrations/definitions.js scripts/pipeline/run-all.js test/workspace-delivery.test.js test/workspace-jobs.test.js test/pipeline-deploy.test.js test/pipeline-agent-result.test.js && git commit -m "feat: decouple operational delivery jobs"`

### Task 10: Slice 4 — 分类型搜索、敏感预算、high-water 与 retrieval trace

**Files:**

- Create: `contracts/retrieval-trace-v1.schema.json`
- Create: `src/workspace/search.js`
- Modify: `src/workspace/jobs.js`, `src/workspace/capabilities.js`, `src/db/migrations/definitions.js`（新增 `007-controlled-workspace-search`）
- Modify: `src/webui/routes/workspace.js`, `src/webui/services/status-service.js`, `src/doctor/index.js`
- Modify: `scripts/pipeline/search-index.js`（只增加 workspace index 子命令适配，不改变邮件索引默认行为）
- Test: `test/workspace-search.test.js`, `test/workspace-routes.test.js`, `test/webui-status.test.js`, `test/doctor-agent-json.test.js`, `test/workspace-jobs.test.js`

**Interfaces:**

- `createWorkspaceSearchService({ db, clock, limits, ftsFactory, semanticReranker })` 返回 `indexKnowledge`, `indexEvidence`, `search`, `retrieveForAgent`, `getTrace`, `getIndexStatus`, `rebuild`, `disable`。
- `search({ query, query_class, filters, page_size, page_token, semantic_rerank })` 返回 `{ data, next_page_token, snapshot_version, degraded, retrieval_trace_id }`；结果字段至少含 `type`, `status`, `valid_until`, `matched_fields`, `supporting_evidence_count`, `entities`, `dates`, `why_matched`, `semantic_reranked`。
- `retrieveForAgent({ query, query_class, filters, top_n, token_budget })` 只返回 active 且敏感策略允许的 ID/claim/有效期/关系/证据摘要，并保存 `query_hash`, `query_class`, `source_high_water`, `indexed_high_water`, `fallback_type`, `degraded_reason`, `truncation_reason`。
- `isAuthoritative(trace)` 只有在 index `ready`、完整性已检验、indexed high-water 覆盖 source high-water 且未发生 LIKE/semantic-only 降级时返回 true；其结果可作为 auto-apply Shadow 的硬门禁。

- [x] **Step 1: Write failing index/trace and security tests**

```js
it("keeps knowledge and evidence indexes separate and records budget truncation", () => {
  const result = search.indexEvidence({ evidence_id: "ev_" + "a".repeat(26), sensitivity: "normal", metadata: "invoice.pdf", extracted_text: "x".repeat(100) });
  assert.equal(result.index_name, "evidence_fts");
  assert.equal(result.truncation_reason, "RESOURCE_BYTE_BUDGET");
  assert.equal(search.getIndexStatus("knowledge").index_name, "knowledge_fts");
});

it("degrades to bounded LIKE without making retrieval authoritative", () => {
  const result = search.retrieveForAgent({ query: "budget", query_class: "agent_context", top_n: 5, token_budget: 120 });
  assert.equal(result.degraded, true);
  assert.equal(result.authoritative, false);
  assert.match(result.trace.degraded_reason, /INDEX|HIGH_WATER|LIKE/);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-search.test.js test/workspace-routes.test.js`

Expected: FAIL because the typed index metadata, FTS documents, search endpoint and trace persistence are absent.

- [x] **Step 3: Add migration 007 and derived index metadata**

Add `workspace_index_meta`, `workspace_index_documents` and immutable `workspace_retrieval_traces`; create `knowledge_fts` and `evidence_fts` only through a capability-owned probe so a SQLite build without FTS5 remains usable. Add `index_build` job kind and integer `source_high_water/indexed_high_water`; never use timestamp/string IDs as a high-water mark.

- [x] **Step 4: Implement policy-bounded indexing and retrieval**

Index only active current Knowledge revisions, evidence metadata, attachment names and bounded normal extraction text. For `sensitive` include metadata/confirmed summary only by default; for `restricted` include only non-reconstructive identity. Use parameterized FTS/LIKE queries, fixed one-hop relationship expansion, stable ordering and page-token binding. Never persist raw query text unless an explicit bounded local diagnostic policy is passed, and then store only a redacted short form.

- [x] **Step 5: Add search route, status and auto-apply hard gate**

Register `GET /api/workspace/search` behind LocalSession; return `why_matched` through the same sensitivity policy and no physical path. Expose per-index status/high-water/budget counters in authorized status/doctor output without query or body. If any index is stale/degraded/unknown or has a generation gap, return the result with `RETRIEVAL_NOT_AUTHORITATIVE` and prevent downstream Shadow promotion.

- [x] **Step 6: Run focused regressions and commit**

Run: `node --test --test-concurrency=1 test/workspace-search.test.js test/workspace-routes.test.js test/workspace-jobs.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/query-emails-search.test.js`

Expected: PASS; old `emails_fts`/LIKE search remains unchanged, no restricted snippet leaks, and index failure only changes search status/degraded explanation.

Commit: `git add contracts/workspace-retrieval-v1.schema.json contracts/workspace-api-v1.openapi.json src/contracts src/workspace/search.js src/workspace/jobs.js src/workspace/capabilities.js src/workspace/evidence.js src/workspace/knowledge.js src/db/migrations/definitions.js src/webui/routes/workspace.js src/webui/server.js src/webui/services/status-service.js src/doctor/index.js scripts/pipeline/search-index.js src/cli/command-catalog.js test/workspace-search.test.js test/workspace-routes.test.js test/workspace-jobs.test.js test/workspace-knowledge.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/search-index-cli.test.js test/workspace-contracts.test.js test/db-migrations.test.js && git commit -m "feat: add explainable workspace retrieval"`

### Task 11: Slice 5 — 可选 Obsidian ProjectionService 与三方对账

**Files:**

- Create: `contracts/workspace-projection-v1.schema.json`
- Create: `src/workspace/projection.js`
- Modify: `src/workspace/jobs.js`, `src/workspace/capabilities.js`, `src/db/migrations/definitions.js`（新增 `008-controlled-workspace-projection`）
- Modify: `src/webui/routes/workspace.js`, `src/webui/services/status-service.js`, `src/doctor/index.js`
- Test: `test/workspace-projection.test.js`, `test/workspace-routes.test.js`, `test/webui-status.test.js`, `test/doctor-agent-json.test.js`

**Interfaces:**

- `createProjectionService({ db, vaultRoot, fsImpl, clock, policy })` 返回 `getStatus`, `renderRevision`, `project`, `reconcile`, `decide`, `startWatcher`, `stopWatcher`；`enabled:false` 时这些方法除 `getStatus` 外不进行任何 Vault `stat/readdir/read/write/watcher` IO。
- `renderRevision({ entry, revision, evidence }) -> { relative_path, bytes, content_hash, semantic_hash, frontmatter }` 使用固定字段排序、LF、稳定日期和 `zy_id`; 不引用绝对路径或用户可控 filename。
- `project({ revision_id, expected_version })` 只写 `vault/.zymail-knowledge/entries/<entry_id>.md` 和 create-exclusive `vault/.zymail-knowledge/Knowledge.base`；旧笔记原地保留，不扫描或覆盖 Vault 其他目录。
- `reconcile({ projection_id, base_bytes, last_projected_bytes, current_bytes })` 返回 `synced|external_change|conflict|deleted|moved|needs_action`，外部删除/移动不静默重建。

- [x] **Step 1: Write failing disabled/renderer/reconciliation tests**

```js
it("does zero Vault IO while projection is disabled", () => {
  const fs = throwingFsMock();
  const service = createProjectionService({ db, vaultRoot: "/vault", fsImpl: fs, enabled: false });
  assert.equal(service.getStatus().state, "disabled");
  assert.equal(service.project(validRevision()).status, "disabled");
  assert.equal(fs.calls.length, 0);
});

it("turns one-sided and two-sided external edits into deterministic reconciliation states", () => {
  const projected = service.renderRevision(validRevision()).bytes;
  assert.equal(service.reconcile({ base_bytes: projected, last_projected_bytes: projected, current_bytes: changed(projected) }).state, "external_change");
  assert.equal(service.reconcile({ base_bytes: projected, last_projected_bytes: changed(projected), current_bytes: changedAgain(projected) }).state, "conflict");
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-projection.test.js test/workspace-routes.test.js`

Expected: FAIL because projection tables, deterministic renderer and no-IO disabled boundary do not exist.

- [x] **Step 3: Add migration 008 and projection records**

Add `workspace_projection_policies`, `workspace_projections`, `workspace_projection_files` and `projection` job kind. Store base/last-projected byte and semantic hashes, relative controlled path, sensitivity policy, external state and collision/conflict counts; add immutable audit events for export/external-change/conflict.

- [x] **Step 4: Implement create-exclusive controlled writer and policy**

Resolve and realpath-check only the configured vault root and the created `.zymail-knowledge` subtree; reject symlinks, absolute/parent paths, duplicate `zy_id`, unmanaged Base collision and copied/moved controlled files. Default legacy-config policy to `normal-only`; confidential projection requires an explicit local audited decision and never downgrades original Evidence/Knowledge sensitivity.

- [x] **Step 5: Implement deterministic renderer and three-way reconciliation**

Render only allowlisted typed fields and stable Evidence links. Atomic-write through a same-directory temporary file, read back bytes and semantic hash before `synced`; if Vault is read-only, missing, moved, externally deleted or changed on either side, commit Knowledge independently and leave the projection job retryable/needs_action. Start watcher only when enabled and always run bounded periodic reconciliation to recover dropped events.

- [x] **Step 6: Add protected projection routes and run regressions**

Add `GET /api/workspace/projections` and `POST /api/workspace/projections/:projection_id/decision` with session, same-origin, request-id/idempotency and expected-version checks. `GET /api/workspace/knowledge` continues to return Knowledge without reading Vault. Run: `node --test --test-concurrency=1 test/workspace-projection.test.js test/workspace-routes.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/obsidian-writer.test.js`.

Expected: PASS; disabled instances make zero Vault calls, old `obsidian-writer` behavior remains available, and no existing note is moved or overwritten.

- [x] **Step 7: Commit the optional projection slice**

Commit: `git add contracts/workspace-projection-v1.schema.json src/workspace/projection.js src/workspace/jobs.js src/workspace/capabilities.js src/db/migrations/definitions.js src/webui/routes/workspace.js src/webui/services/status-service.js src/doctor/index.js test/workspace-projection.test.js test/workspace-routes.test.js test/webui-status.test.js test/doctor-agent-json.test.js && git commit -m "feat: add controlled Obsidian projection"`

### Task 12: Slice 6 — 类型化 Auto-Apply Shadow 与回放

**Files:**

- Create: `contracts/auto-apply-shadow-v1.schema.json`
- Create: `src/workspace/auto-apply-shadow.js`
- Modify: `src/workspace/capabilities.js`, `src/workspace/jobs.js`, `src/workspace/knowledge.js`, `src/db/migrations/definitions.js`（新增 `009-controlled-workspace-auto-apply-shadow`）
- Modify: `src/webui/routes/workspace.js`, `src/webui/services/status-service.js`, `src/doctor/index.js`
- Test: `test/workspace-auto-apply-shadow.test.js`, `test/workspace-knowledge.test.js`, `test/workspace-routes.test.js`, `test/webui-status.test.js`

**Interfaces:**

- `createAutoApplyShadow({ db, registry, search, evidenceService, clock })` 返回 `extract`, `render`, `evaluate`, `replay`, `getRun`；输入必须是服务端重新读取的 candidate/evidence/retrieval trace。
- `evaluate(candidateId)` 只允许 `operation=update_fact`；返回 `shadow_eligible`, `reason_codes`, `fact_path`, `old_value_hash`, `new_value_hash`, `scope_hash`, `registry_version`, `extractor_version`, `renderer_version`, `retrieval_authoritative`。
- `update_fact` 只有 registry 白名单、精确 identity/scope/type/value、旧值 hash、Evidence fixed SourceVersion 和 authoritative retrieval 全部匹配时才为 `would_apply`; create/inference/conflict/merge/split 和任何降级检索均为人工 `pending_review`。
- `knowledge_auto_apply`（正式应用）始终是 `disabled`；`knowledge_auto_apply_shadow` 仅记录 Shadow 结果。Shadow/replay 不调用 `appendRevision`，不改变 `knowledge_entries` 或 `knowledge_revisions`。

- [x] **Step 1: Write failing Shadow policy and replay tests**

```js
it("allows only an exact typed update_fact in shadow and never creates a revision", () => {
  const before = db.prepare("SELECT COUNT(*) AS count FROM knowledge_revisions").get().count;
  const result = shadow.evaluate(validUpdateFactCandidate());
  assert.equal(result.shadow_eligible, true);
  assert.equal(result.would_apply, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM knowledge_revisions").get().count, before);
});

it("fails closed for stale retrieval and non-whitelisted operations", () => {
  assert.equal(shadow.evaluate(validUpdateFactCandidate({ retrieval_authoritative: false })).would_apply, false);
  assert.equal(shadow.evaluate(validUpdateFactCandidate({ operation: "merge_entry" })).reason_codes.includes("OPERATION_NOT_ALLOWLISTED"), true);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-auto-apply-shadow.test.js test/workspace-knowledge.test.js`

Expected: FAIL because the Shadow registry/extractor/replay records and deterministic gate do not exist.

- [x] **Step 3: Add migration 009 and server-side registry boundary**

Add `workspace_shadow_runs` and `workspace_shadow_replays`, plus `auto_apply_shadow` job kind. Copy no model-provided status/sensitivity/policy fields into authorization decisions. Persist only hashes, typed values permitted by the registry, reason codes and stable IDs.

- [x] **Step 4: Implement deterministic extractor, renderer and gate**

Canonicalize typed values with the existing hash helper, derive identity/scope on the server, verify fixed Evidence and retrieval trace high-water, and compare exact old/new facts. Require a renderer golden result whose claim/context/implications agree with typed facts; no renderer means no Shadow eligibility. Treat all Agent/model text as untrusted data.

- [x] **Step 5: Implement replay and observability without formal apply**

Replay the same candidate/trace against a fixed fixture and assert the same decision/reason codes. Expose Shadow counts and last failure reason in authorized status/doctor, keep formal capability disabled, and ensure a degraded search can only create/update a review candidate.

- [x] **Step 6: Run tests and commit the Shadow slice**

Run: `node --test --test-concurrency=1 test/workspace-auto-apply-shadow.test.js test/workspace-knowledge.test.js test/workspace-candidates.test.js test/workspace-routes.test.js test/webui-status.test.js`

Expected: PASS; zero formal revision is created by any Shadow/replay path, and golden policy fixtures reject create/inference/conflict/merge/split/identity collisions.

Commit: `git add contracts/auto-apply-shadow-v1.schema.json src/workspace/auto-apply-shadow.js src/workspace/capabilities.js src/workspace/jobs.js src/workspace/knowledge.js src/db/migrations/definitions.js src/webui/routes/workspace.js src/webui/services/status-service.js src/doctor/index.js test/workspace-auto-apply-shadow.test.js test/workspace-knowledge.test.js test/workspace-candidates.test.js test/workspace-routes.test.js test/webui-status.test.js && git commit -m "feat: add deterministic auto-apply shadow"`

### Task 13: Slice 7 — 逐能力 Switch/Contract、迁移 fingerprint、回滚与容量门禁

**Files:**

- Create: `contracts/capability-switch-v1.schema.json`
- Create: `src/workspace/migration-control.js`
- Modify: `src/db/migrations/definitions.js`（新增 `010-controlled-workspace-switch-and-migration`）
- Modify: `src/db/migrations/supported-upgrade-sources.json`
- Modify: `src/workspace/capabilities.js`, `src/workspace/jobs.js`, `src/webui/services/status-service.js`, `src/doctor/index.js`
- Modify: `scripts/pipeline/migrate.js`, `scripts/pipeline/search-index.js`
- Test: `test/workspace-capability-switch.test.js`, `test/workspace-migration.test.js`, `test/migration-service.test.js`, `test/db-migration-rollback.test.js`, `test/release-install-upgrade.test.js`, `test/release-rollback.test.js`, `test/webui-status.test.js`, `test/doctor-agent-json.test.js`

**Interfaces:**

- `createMigrationControl({ db, paths, clock, statImpl, hashImpl, capacity })` 返回 `metadataFirstRegister`, `reStatExternal`, `fingerprintNext`, `switchCapability`, `rollbackCapability`, `contractCapability`, `checkCapacity`, `getStatus`。
- `switchCapability({ capability, instance_id, verified_resource_ids, gate_id })` 只在 gate 记录为 `passed`、资源 verified/source-version fixed、fallback observation zero-unexplained 且上一稳定状态存在时推进；失败保持 `previous_state`。
- `metadataFirstRegister({ root_key, relative_path, identity })` 只写 external-legacy metadata 和 `pending_fingerprint` checkpoint；`fingerprintNext({ budget })` 按文件数/字节/毫秒预算处理一个 checkpoint，不遍历或读取全部历史文件。
- `rollbackCapability({ capability, instance_id, reason })` 通过关闭 flag、停止新 job 和 compensating state 完成；绝不用旧 backup 覆盖正在收信的 live `mail.db`，对象窗口只增不删。
- `contractCapability` 只允许本机 Contract 关闭已无 unexplained fallback 的适配器；发布级 Contract 仍要求直接升级矩阵、回滚、容量和独立批准。

- [x] **Step 1: Write failing Switch/fingerprint/direct-upgrade tests**

```js
it("does metadata-first registration without reading file content", () => {
  const result = control.metadataFirstRegister({ root_key: "attachments", relative_path: "a.pdf", identity: { size: 3, mtime_ms: 1 } });
  assert.equal(result.state, "pending_fingerprint");
  assert.equal(readCalls, 0);
  assert.equal(control.fingerprintNext({ max_files: 0 }).processed, 0);
});

it("refuses a capability switch with unexplained fallback and preserves the previous flag", () => {
  assert.throws(() => control.switchCapability({ capability: "projection_obsidian", instance_id: "local", verified_resource_ids: [], gate_id: "gate-failed" }), /CAPABILITY_GATE_REQUIRED/);
  assert.equal(readCapability("projection_obsidian"), "disabled");
});

it("accepts every supported source directly and makes repeated migration idempotent", () => {
  for (const source of supportedUpgradeSources.direct_upgrades) assert.doesNotThrow(() => migrateFrom(source.from_schema));
  assert.deepEqual(runMigrations(db).applied_ids, []);
  assert.deepEqual(runMigrations(db).side_effects, []);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test --test-concurrency=1 test/workspace-capability-switch.test.js test/workspace-migration.test.js test/migration-service.test.js test/release-rollback.test.js`

Expected: FAIL because migration checkpoint/observation/capacity tables, switch gates and complete direct-upgrade metadata do not exist.

- [x] **Step 3: Add migration 010 and immutable migration observations**

Add `workspace_migrations`, `workspace_migration_items`, `workspace_capability_gates`, `workspace_compat_observations`, `workspace_capacity`, and `workspace_rollbacks`; add `migration_fingerprint` job kind. Preserve source/target version, checkpoint, processed/skipped/failed, manifests, previous capability state, error reason and timing without absolute paths or content.

- [x] **Step 4: Implement metadata-first registration, re-stat and bounded fingerprint**

Use the existing external-root allowlist and descriptor identity checks. A stat mismatch creates a new pending/verified SourceVersion or `changed_external` state and never mutates a pinned version. Full SHA-256 is opt-in background work with a bounded budget, checkpoint resume and report-only orphan handling; it never blocks WebUI/mail startup.

- [x] **Step 5: Implement capability gates, rollback and capacity checks**

Make capability state transitions append-only and conditional on a named gate; store the last stable state and a compensating rollback. Check object/index/cache budgets before copying or building, pause on disk/CPU/IO thresholds, and report `healthy|stale|failed|needs_action|disabled` without stopping the mail core. `legacy_files_contract` remains disabled unless the instance has an explicit passed observation; source code keeps its adapter branch.

- [x] **Step 6: Make all consumers read the same upgrade matrix and report status**

Update `supported-upgrade-sources.json` so it carries current schema, all supported pre-workspace schema/artifact versions, direct upgrade targets, importer IDs and EOL policy. `migrate`, `doctor`, installer checks and CI fixtures read this one file. Extend authorized status/doctor with migration phase/checkpoint, fallback reasons, capacity use, gate state and per-index high-water; keep `/api/health` fields unchanged and keep unconfigured Obsidian `disabled` with zero Vault IO.

- [x] **Step 7: Run migration/release/compatibility tests and commit**

Run: `node --test --test-concurrency=1 test/workspace-capability-switch.test.js test/workspace-migration.test.js test/migration-service.test.js test/db-migration-rollback.test.js test/release-install-upgrade.test.js test/release-rollback.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/pipeline-migration-boundary.test.js`

Expected: PASS; each source upgrades directly without N-1 installation, three runs have zero extra side effects, rollback preserves live mail/cursors/user files, and formal Contract/auto-apply/Obsidian flags stay disabled unless their independent gate is explicitly passed.

Commit: `git add contracts/capability-switch-v1.schema.json src/workspace/migration-control.js src/db/migrations/definitions.js src/db/migrations/supported-upgrade-sources.json src/workspace/capabilities.js src/workspace/jobs.js src/webui/services/status-service.js src/doctor/index.js scripts/pipeline/migrate.js scripts/pipeline/search-index.js test/workspace-capability-switch.test.js test/workspace-migration.test.js test/migration-service.test.js test/db-migration-rollback.test.js test/release-install-upgrade.test.js test/release-rollback.test.js test/webui-status.test.js test/doctor-agent-json.test.js test/pipeline-migration-boundary.test.js && git commit -m "feat: add per-capability workspace rollout gates"`

### Task 14: 全切片集成、代码审查与最终门禁

**Files:**

- Modify: `docs/DEVELOPMENT.md`, `docs/INSTALL.md`, `docs/USER_GUIDE.md` only for verified flag/status/rollback notes; do not modify the pre-existing priority-rules spec.
- Modify: this plan file — mark only commands and gates with fresh evidence as complete.
- Test: all focused slice tests plus full Node/WebUI/release suites.

**Interfaces and acceptance checklist:**

- [x] `DeliveryCoordinator` 的 action-items、Feishu、direct report、candidate/projection job 与 legacy Markdown 具有独立状态；无 staged Markdown fixture 保持旧 CLI 退出语义。
- [x] `knowledge_fts`、`evidence_fts`、结构化搜索和 emails v2 分离；降级结果有 `why_matched`、fallback、high-water 和 trace，永不进入正式 auto-apply。
- [x] Projection disabled 为零 Vault IO；enabled 只写 create-exclusive controlled subtree/Base，renderer/三方对账/外部删除/冲突/移动/敏感策略均有测试。
- [x] Auto-apply 只有 Shadow/replay，update_fact 白名单和 golden fixtures 全部通过；formal `knowledge_auto_apply` 和正式 revision 写入路径保持关闭。
- [x] Switch/Contract、metadata-first fingerprint、直接升级矩阵、回滚、容量和 doctor/status 均能说明当前状态与上一稳定路径；无远程遥测假设。
- [x] 旧邮件核心、旧 staged Markdown、`parsed_path`、`/api/files`、CLI/doctor/installer 和未配置 Obsidian 行为通过回归。

- [x] **Step 1: Run the focused tests after the last code change**

Run: `node --test --test-concurrency=1 test/workspace-delivery.test.js test/workspace-search.test.js test/workspace-projection.test.js test/workspace-auto-apply-shadow.test.js test/workspace-capability-switch.test.js`

Expected: all focused tests pass with no skipped security/fault tests.

- [x] **Step 2: Perform five-axis code/security review**

Review `git diff 0fa22aa..HEAD` for correctness, boundaries, SQL parameterization, external-input validation, stream/path safety, sensitivity leakage, job race/lease behavior, file sizes and dependencies. Run a bounded secret scan that excludes the untouched untracked design document from writes and output; inspect staged content only before every commit.

- [x] **Step 3: Run repository gates with fresh evidence**

Run exactly: `npm test`, `npm run check:imports`, `npm run verify`, `git diff --check`, `npm audit --omit=dev`.

Expected: every command exits 0; record test counts and any intentional `needs_user_action` install status without printing credentials, private configuration, cookies, SID or complete environment variables.

- [x] **Step 4: Verify VCS boundary and capability state**

Run `git status --short`, `git log --oneline -25`, and targeted schema/status queries against isolated fixtures. Confirm the only pre-existing untracked file is `docs/specs/design/2026-08-31-webui-priority-rules-design.md`, its hash/mtime are unchanged, no runtime secret/config artifact is staged, and formal auto-apply/Obsidian Contract flags are not declared enabled without recorded independent approval.

- [x] **Step 5: Commit verified documentation and finish report**

Commit only verified documentation/plan checkbox updates with `docs: document controlled workspace rollout gates`. Final report must list each slice commit, actual flags (`disabled`, `shadow`, or independently gated), all fresh command results, compatibility evidence, and remaining release risks; do not claim the full capability is formally released while an independent gate remains pending.
