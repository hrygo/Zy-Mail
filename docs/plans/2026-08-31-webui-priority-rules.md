# WebUI 邮件优先级规则 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 WebUI 中提供可排序、可启停、可保存的邮件优先级规则配置；新规则作用于之后新同步的邮件，保留系统 To 收件人 P0 保护，并把现有 watched.senders / watched.keywords 一次性迁移为 P1 规则。

**Architecture:** 增加独立的本地 JSON 规则存储和纯函数匹配器；分类入口读取规则快照，采集批次显式复用同一快照；Fastify 提供带 revision 的 GET/PUT 接口；React WebUI 通过草稿态面板编辑有序规则。历史邮件不回算，接受分类建议时仅追加新规则。

**Tech Stack:** Node.js 22.16+ ESM、Fastify、原子文件替换工具、React + TypeScript + Vite、node:test、Vitest/jsdom。

**Spec:** [docs/specs/2026-08-31-webui-priority-rules-design.md](/Users/example-user/Documents/Zy-Mail/docs/specs/2026-08-31-webui-priority-rules-design.md)

## Global Constraints

- 规则文件是个人本地配置，路径固定为 ~/.zymail/data/priority-rules.json；不把规则文件路径、密钥、session 或其他私密环境信息返回到 WebUI。
- 规则顺序是语义的一部分：只匹配 enabled=true 的规则，按数组顺序 first match wins。
- 系统 To 保护先于自定义规则；保留现有 routine/broadcast 例外：例外成立时不因 To 自动提升，再继续按自定义规则判断。
- 规则级别只能是 P0、P1、P2。默认新建 sender 规则为 exact email，keyword 规则为 subject + body 的大小写不敏感短语包含；不支持正则。
- 从 config.watched.senders 迁移的 sender 规则使用 contains，从 config.watched.keywords 迁移的 keyword 规则使用 contains，全部 level=P1、source=legacy；sender 规则排在 keyword 规则前。
- 规则文件首次物化时迁移一次；文件存在后以 JSON 为唯一运行时来源，不因 config.toml 后续变化重新拼接规则。
- PUT 或接受建议只更新规则文件，不更新 emails 表，不重新分类历史邮件；WebUI 必须显示“仅影响之后新同步的邮件”的提示。
- 主文件写入使用临时文件 + 现有 replacePath 发布原语；由于 replacePath 在 Unix 上不会自动保留备份，store 必须在发布前安全创建 priority-rules.json.bak，再执行原子替换，并在失败时保留可恢复状态；写入失败、版本冲突、损坏恢复都不能静默覆盖用户草稿或历史邮件。
- 默认分类路径必须可在无规则文件或规则文件损坏时工作：To 保护继续生效，其他邮件安全降级为 P2；WebUI 对不可恢复的损坏显示错误并禁止覆盖保存。
- 保留现有 MailDetail 的单封纠错、覆盖和重置行为；新规则配置不替代数据库里的人工 override。
- 浏览器只用于认证；本功能不得向 pipeline 引入 Playwright。
- 每个实现任务先写/补失败测试，再实现；每个独立任务完成后做最小验证并提交一次。不得顺手升级依赖、重构无关模块或修改历史邮件。
- 计划中的持久化命令保持可移植，使用 git、node、npm 等原生命令；本机执行时遵守仓库的 RTK 路由规则。

## Target Data Contracts

规则对象使用以下字段：

~~~json
{
  "id": "rule-8b6d",
  "enabled": true,
  "type": "sender",
  "pattern": "finance@example.com",
  "match": "exact",
  "level": "P1",
  "source": "user"
}
~~~

规则文件使用以下外层结构：

~~~json
{
  "schema_version": 1,
  "revision": 1,
  "updated_at": "2026-08-31T12:00:00.000Z",
  "rules": []
}
~~~

store 的同步接口约定：

- load({ materialize, strict }) 返回完整快照。materialize=true 且文件不存在时，从 legacy config 生成并原子写入；strict=true 时不可恢复损坏抛出带 code 的错误，strict=false 时返回安全空规则快照并带 degraded 标记。
- replace({ revision, rules, now }) 校验调用方 revision 与当前 revision 一致后整体替换，并把 revision 加一。
- append(rule, { now }) 按语义去重后追加；若已存在等价规则，返回现有规则而不重复追加；成功变更时 revision 加一。
- matcher 不读文件、不读 config、不访问数据库；它只接收邮件字段和规则数组，便于纯单元测试。
- API 的 PUT body 是 { revision, rules }；成功响应返回最新快照，409 响应明确返回 conflict，不泄露本地路径。

## File Map

新增：

- src/services/priority-rule-matcher.js — 规则规范化、校验和纯匹配。
- src/services/priority-rule-store.js — JSON 读取、legacy 迁移、revision、备份和原子写入。
- src/webui/routes/priority-rules.js — GET/PUT WebUI 路由。
- webui/src/components/PriorityRulesPanel.tsx — 规则编辑面板。
- test/priority-rule-matcher.test.js — matcher 单元测试。
- test/priority-rule-store.test.js — store、迁移和并发测试。
- test/classification-service.test.js — 接受分类建议时的规则追加测试。
- test/webui-priority-rules.test.js — API 路由测试。
- webui/src/components/PriorityRulesPanel.test.tsx — 面板交互测试。

修改：

- src/paths.js — 增加 priorityRules 路径。
- src/constants.js — 保持 To 保护和 routine 逻辑，接入规则快照。
- src/services/mail-capture-store.js — 入库前复用批次规则快照。
- scripts/pipeline/fetch-unread.js、scripts/pipeline/backfill-read.js — 采集入口显式读取一次规则快照。
- src/services/classification-service.js — 接受建议时追加 JSON 规则。
- src/webui/server.js — 注入 store 并注册路由。
- webui/src/types.ts、webui/src/components/Sidebar.tsx、webui/src/App.tsx — 类型、导航和视图接线。
- test/constants.test.js、test/mail-capture-store.test.js、test/webui-audit-feedback.test.js、webui/src/App.test.tsx — 回归和集成覆盖。

不修改：

- src/webui/services/email-query.js、MailList.tsx、MailDetail.tsx 的现有展示和单封纠错路径。
- fetch-sent.js 中显式的 outbound P2 入库语义。
- 已有 emails 表数据、历史分类、config.toml 现有字段删除逻辑。

---

## Task 1: Build the pure priority-rule matcher

**Files:**

- Create src/services/priority-rule-matcher.js.
- Create test/priority-rule-matcher.test.js.

**Interfaces and behavior:**

- Export PRIORITY_LEVELS = ['P0', 'P1', 'P2'] and the rule type/match/source constants used by callers.
- Export normalizePriorityRule(rule, options) to trim strings, normalize enum fields, preserve a supplied id, and create a deterministic test id through options.idFactory when the id is absent.
- Export validatePriorityRules(rules, options) to return normalized rules or throw an error with a stable validation code. Reject non-array input, blank patterns, unknown type/match/level/source, duplicate ids, and non-boolean enabled values.
- Export findMatchingPriorityRule({ from, subject, text }, rules). Return the first enabled rule object that matches, otherwise null.
- Sender exact compares the normalized mailbox address from from, case-insensitively; sender contains preserves the legacy full-string contains behavior, case-insensitively.
- Keyword contains scans subject + one space + body, case-insensitively; matching is literal phrase contains and never constructs a RegExp.
- Do not encode To/P0 or routine logic in this module.

**Steps:**

- [x] Write failing node:test cases for: disabled rules being skipped; first enabled sender rule winning; exact sender matching display-name input; exact sender not matching a substring; legacy sender contains matching display-name input; keyword matching subject; keyword matching body; case-insensitive keyword matching; P0/P1/P2 being returned unchanged; invalid enum, blank pattern, duplicate id, and non-boolean enabled being rejected.
- [x] Implement normalization and validation with no filesystem, config, database, or network imports.
- [x] Implement mailbox extraction for forms such as finance@example.com and Finance Team <finance@example.com>, while keeping contains matching on the original normalized from string.
- [x] Run node --test test/priority-rule-matcher.test.js and confirm all matcher cases pass.
- [x] Inspect the diff for accidental regex use, global mutable state, and an exported function that depends on process configuration.
- [x] Commit with git add src/services/priority-rule-matcher.js test/priority-rule-matcher.test.js && git commit -m "feat: add priority rule matcher".

## Task 2: Add the local rule store, migration, and atomic persistence

**Files:**

- Modify src/paths.js.
- Create src/services/priority-rule-store.js.
- Create test/priority-rule-store.test.js.
- Reuse src/install/atomic.js replacePath; do not duplicate atomic replacement logic.

**Interfaces and behavior:**

- Add paths.priorityRules = resolve(ZYMAIL_HOME, 'data', 'priority-rules.json'); paths.ensure() already creates the data directory and must not create a new directory.
- Export createPriorityRuleStore({ pathsValue, configValue, filePath, clock, fsOps, idFactory }) for isolated tests, plus a default priorityRuleStore for production imports.
- Read and write synchronously because classify is synchronous. Lazy-load the file; module import must not write to ~/.zymail.
- Use the matcher validator as the single rule-shape validator. Store-level validation also checks schema_version=1, integer revision >=1, ISO timestamp shape, and rules array.
- On a missing primary file, migrate configValue.watched.senders then configValue.watched.keywords. Normalize each legacy value, remove exact semantic duplicates while retaining first occurrence, assign stable legacy ids, set match=contains, level=P1, source=legacy, set revision=1, and publish the result.
- On a valid primary file, return it without consulting watched config.
- On an invalid primary file, validate priority-rules.json.bak. If the backup is valid, return the backup snapshot with recovered=true and do not destroy the invalid primary. If both are invalid, strict=true throws PRIORITY_RULES_INVALID; strict=false returns rules=[] with degraded=true and performs no write.
- replace checks expected revision before changing anything. A mismatch throws PRIORITY_RULES_CONFLICT with current revision. Successful writes use a uniquely named sibling temporary file, mode 0600, create/update priority-rules.json.bak from the current valid primary before publication, call replacePath(temp, primary, { backupPath }) as the platform-safe publication primitive, then invalidate the in-process cache. The Unix path must keep the .bak after publication; the Windows path must not lose recoverability if replacePath moves the old destination temporarily.
- append creates a user rule with source=user if called by the suggestion adapter, preserves explicit level/type/match otherwise, appends after existing rules, and is idempotent by type + normalized match + normalized pattern. It must not modify config.toml.
- Expose enough metadata for routes to distinguish degraded/recovered state without returning file paths.

**Steps:**

- [x] Add the priorityRules path and write store tests using a fresh temporary directory and injected paths/config/fs/clock; tests must never use the real user data directory.
- [x] Write failing tests for missing-file migration order and semantics, stable second load, config changes after materialization not changing JSON, revision increment, optimistic conflict, append deduplication, atomic backup creation, valid-backup recovery, and both-invalid safe fallback.
- [x] Implement the store factory, stable legacy id generation, schema validation, lazy cache, and safe fallback.
- [x] Implement atomic publication through replacePath and ensure temporary files are removed on failed publication when the injected filesystem supports cleanup.
- [x] Run node --test test/priority-rule-store.test.js and then the matcher and store tests together.
- [x] Check that tests assert no write on both-invalid fallback and no absolute path appears in a snapshot object.
- [x] Commit with git add src/paths.js src/services/priority-rule-store.js test/priority-rule-store.test.js && git commit -m "feat: add priority rule store".

## Task 3: Integrate ordered rules into classification and inbound capture

**Files:**

- Modify src/constants.js.
- Modify src/services/mail-capture-store.js.
- Modify scripts/pipeline/fetch-unread.js.
- Modify scripts/pipeline/backfill-read.js.
- Modify test/constants.test.js.
- Modify test/mail-capture-store.test.js.

**Interfaces and behavior:**

- Extend classify({ to, cc, from, subject, text, priorityRules }) without breaking existing callers. If priorityRules is omitted, lazily obtain a safe snapshot from priorityRuleStore; if supplied, use that exact array.
- Extend classifyEmail(email, { priorityRules } = {}) and pass the same snapshot to classify after existing to_list/cc_list normalization.
- Keep existing routine/broadcast detection unchanged. For a non-routine email addressed to the configured user in To, return P0 before custom rules. A CC-only mail must not receive this guard.
- For emails not returned by that guard, call findMatchingPriorityRule and return its configured level; otherwise return P2. Remove runtime dependence on WATCHED_SENDERS/KEYWORDS for the classification decision while keeping those exports for compatibility with callers that import them.
- Extend persistCapturedMessages with an optional options object containing priorityRules. Capture one safe snapshot at the start when the caller did not provide one, and pass that same array to every inbound classify call in the batch. Do not classify outbound messages differently from the existing explicit outbound behavior.
- fetch-unread and backfill-read must load one snapshot before mapping a batch and pass it into each classify call. No code path in this task updates already persisted level values.
- Do not change sender statistics, exact-once persistence, thread ids, or read-state behavior.

**Steps:**

- [x] Add tests proving: an injected exact sender rule beats the old watched list; a configured keyword can return P0/P1/P2; first enabled rule wins; To P0 still wins over a matching custom rule; routine exception remains unchanged; CC-only does not trigger To P0; classifyEmail passes the full to_list/cc_list data.
- [x] Add a capture-store test that supplies one rule snapshot to a multi-message batch, changes no global state, and verifies each inbound row uses that snapshot; retain exact-once and outbound regression assertions.
- [x] Implement optional priorityRules arguments and default lazy snapshot loading. Keep the classifier synchronous and avoid one file read per message.
- [x] Update fetch-unread and backfill-read to load the snapshot once per invocation/batch boundary and thread it through classify calls.
- [x] Run node --test test/constants.test.js test/mail-capture-store.test.js plus the new matcher/store tests.
- [x] Review the diff to confirm no migration or UPDATE statement touches historical emails and no Playwright import is introduced.
- [x] Commit with git add src/constants.js src/services/mail-capture-store.js scripts/pipeline/fetch-unread.js scripts/pipeline/backfill-read.js test/constants.test.js test/mail-capture-store.test.js && git commit -m "feat: apply priority rules to inbound classification".

## Task 4: Route accepted suggestions into user priority rules

**Files:**

- Modify src/services/classification-service.js.
- Modify test/webui-audit-feedback.test.js.
- Create test/classification-service.test.js for the accepted-suggestion adapter and failure ordering.

**Interfaces and behavior:**

- Export appendPriorityRuleFromSuggestion(suggestion, { store = priorityRuleStore } = {}) from classification-service.js. A watched_sender suggestion becomes { type:'sender', match:'exact', level:'P1', source:'user' }; a keyword suggestion becomes { type:'keyword', match:'contains', level:'P1', source:'user' }.
- Preserve acceptClassificationSuggestion(db, id, options) compatibility. A supplied legacy configAppender remains a test/compatibility injection; when it is absent, the production path appends to priorityRuleStore rather than modifying config.toml.
- Mark a suggestion accepted only after the rule append succeeds. A duplicate semantic rule is considered a successful idempotent append. If append fails, leave the suggestion pending and return the existing failure.
- Keep rejection, reset, multiple overrides, and existing suggestion status transitions unchanged.

**Steps:**

- [x] Write failing tests in test/classification-service.test.js and regression assertions in test/webui-audit-feedback.test.js for sender acceptance producing an exact P1 user rule, keyword acceptance producing a contains P1 user rule, duplicate acceptance not creating a second rule, successful acceptance changing status, and append failure leaving status pending.
- [x] Implement the adapter and store injection without changing the database schema or existing override/reset flow.
- [x] Run node --test test/classification-service.test.js test/webui-audit-feedback.test.js.
- [x] Verify no accepted suggestion writes watched.senders or watched.keywords by default.
- [x] Commit with git add src/services/classification-service.js test/webui-audit-feedback.test.js && git commit -m "feat: persist accepted suggestions as priority rules".

## Task 5: Expose GET/PUT priority-rule APIs with optimistic concurrency

**Files:**

- Create src/webui/routes/priority-rules.js.
- Modify src/webui/server.js.
- Create test/webui-priority-rules.test.js.

**Interfaces and behavior:**

- Export buildPriorityRuleRoutes({ store = priorityRuleStore }) and register GET /api/priority-rules and PUT /api/priority-rules.
- GET calls store.load({ materialize:true, strict:true }) and returns schema_version, revision, updated_at, rules, plus recovered/degraded metadata only when relevant. It never returns filePath.
- PUT requires request-security.requireSameOriginMutation, accepts JSON { revision, rules }, validates the whole draft, and calls store.replace({ revision, rules }). It returns the new snapshot.
- Return 400 for malformed bodies or rule validation failures, 409 for PRIORITY_RULES_CONFLICT, and 500 for PRIORITY_RULES_INVALID or unexpected store failures. Keep error bodies stable and free of filesystem details.
- BuildWebuiServer gains an optional priorityRuleStore injection and registers the route alongside other API routes. Existing callers that omit it use the production store.
- PUT must not call classify, alter SQLite, trigger fetch, or enqueue analysis.

**Steps:**

- [x] Add failing inject tests for GET migration, PUT success and revision increment, missing mutation header, wrong content type, invalid rules, stale revision 409, and invalid-store 500 with no path leakage.
- [x] Implement the route with the existing same-origin mutation guard and a small response sanitizer.
- [x] Inject a fake or temporary store into buildWebuiServer in tests; keep existing health, mail, and audit route tests unchanged.
- [x] Run node --test test/webui-priority-rules.test.js test/webui-server.test.js test/webui-mail-routes.test.js test/webui-audit-feedback.test.js.
- [x] Confirm a successful PUT changes only the rule JSON fixture in the test and never the database mail level.
- [x] Commit with git add src/webui/routes/priority-rules.js src/webui/server.js test/webui-priority-rules.test.js && git commit -m "feat: add priority rules webui api".

## Task 6: Build the draft-first PriorityRulesPanel

**Files:**

- Modify webui/src/types.ts.
- Create webui/src/components/PriorityRulesPanel.tsx.
- Create webui/src/components/PriorityRulesPanel.test.tsx.

**Interfaces and behavior:**

- Add TypeScript types matching the server contract: PriorityLevel, PriorityRuleType, PriorityRuleMatch, PriorityRuleSource, PriorityRule, and PriorityRulesSnapshot.
- The panel fetches GET /api/priority-rules on mount, keeps the server snapshot and a separate draftRules array, and never mutates the fetched array in place.
- Render ordered rows with drag handle and accessible move-up/move-down controls. Each row supports enabled toggle, type, pattern, match, level, and delete. New sender rows default to exact; new keyword rows default to contains. No regex control is rendered.
- Display a visible legacy badge for source=legacy, preserve migrated contains semantics in the loaded draft, and show the future-only notice at all times.
- Add/edit actions operate only on draft state. Save sends the original snapshot revision and complete draft rules. Cancel restores the server snapshot. Disable Save while loading, saving, or when the store is unavailable.
- On 409, keep the draft, display a conflict message with a reload action, and do not silently overwrite newer server rules. On 500/invalid GET, display an error state and do not issue a PUT.
- Use existing WebUI visual primitives/styles where available; do not add a new UI dependency or expose local filesystem paths.

**Steps:**

- [x] Write failing Vitest/jsdom tests for loading and future-only notice, rendering migrated legacy badge/contains value, adding sender and keyword defaults, toggling/deleting/reordering without mutating the server snapshot, save payload revision, cancel, 409 conflict retention, and invalid-store read-only behavior.
- [x] Implement the panel with typed fetch helpers, stable client-side ids for unsaved rows, immutable array updates, and native drag events plus buttons.
- [x] Keep network error messages actionable and in Chinese; avoid displaying raw server error or local path strings.
- [x] Run npm run webui:test -- --run webui/src/components/PriorityRulesPanel.test.tsx and the existing App tests.
- [x] Commit with git add webui/src/types.ts webui/src/components/PriorityRulesPanel.tsx webui/src/components/PriorityRulesPanel.test.tsx && git commit -m "feat: add priority rules editor".

## Task 7: Add navigation and mount the rules panel in WebUI

**Files:**

- Modify webui/src/components/Sidebar.tsx.
- Modify webui/src/App.tsx.
- Modify webui/src/App.test.tsx.

**Interfaces and behavior:**

- Extend the existing view union with priority-rules and add onNavigatePriorityRules to SidebarProps.
- Add a sidebar item labeled 优先级规则 in the existing settings/navigation area, preserving current mail, files, actions, jobs, and today routes.
- App passes the new callback to Sidebar and renders PriorityRulesPanel in the same workspace shell as the other single-pane views. The default mail view and deep-link behavior remain unchanged.
- Keep MailList and MailDetail unchanged; their per-mail priority badges and correction menu remain the source of historical/manual display behavior.

**Steps:**

- [x] Add failing App tests for the new sidebar item, navigation callback, panel mounting, and returning to mail without losing existing fetch behavior.
- [x] Implement the view union, callback wiring, and render branch.
- [x] Run npm run webui:test -- --run webui/src/App.test.tsx webui/src/components/PriorityRulesPanel.test.tsx.
- [x] Run npm run webui:build and inspect that the generated bundle has no TypeScript or Vite errors.
- [x] Commit with git add webui/src/components/Sidebar.tsx webui/src/App.tsx webui/src/App.test.tsx && git commit -m "feat: add priority rules navigation".

## Task 8: Perform integrated verification and close the feature

**Files:**

- Modify docs/specs/2026-08-31-webui-priority-rules-design.md to record implementation status and the verified commands after all checks pass.
- No source file changes are permitted in this task unless a failing verification exposes a defect in the preceding tasks; any such fix must be committed separately with a focused message.

**Steps:**

- [x] Run node --test test/priority-rule-matcher.test.js test/priority-rule-store.test.js test/classification-service.test.js test/webui-priority-rules.test.js.
- [x] Run npm run test:node.
- [x] Run npm run webui:test.
- [x] Run npm run webui:build.
- [x] Run npm run test:all.
- [x] Run git diff --check and inspect git status --short.
- [x] Review git diff 350bba0..HEAD for scope: rule store, matcher, classifier capture, accepted suggestions, API, panel, navigation, and tests only; verify no emails table rewrite, no config.toml rewrite path, no Playwright dependency, and no credential output.
- [x] If all checks pass, update the design spec with the actual implementation status and verification date, then run git diff --check again.
- [x] Commit the status note separately with git add docs/specs/2026-08-31-webui-priority-rules-design.md && git commit -m "docs: mark priority rules feature verified".
   - [x] Report the exact test commands and any remaining limitation; do not claim historical reclassification or production deployment.

## Definition of Done

- The WebUI has a visible 优先级规则 entry and a draft-first editor with add/edit/toggle/delete/reorder/save/cancel.
- GET/PUT use revision-based optimistic concurrency, same-origin mutation protection, atomic backup-backed persistence, and sanitized errors.
- Missing config is migrated once; sender and keyword legacy rules are P1, sender legacy match remains contains, and user-created sender defaults to exact.
- Classification preserves the existing non-routine To P0 guard and routine exception, then applies enabled custom rules in order; keyword matching covers subject and body case-insensitively without regex.
- New inbound sync and capture paths reuse one rules snapshot per batch; historical emails are not changed.
- Accepted sender/keyword suggestions append idempotent user rules and only then change suggestion status.
- Node tests, WebUI tests, WebUI build, full test suite, and diff checks pass.
