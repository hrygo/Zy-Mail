# 本地游标驱动的巡逻/日报与 Obsidian 回流实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 `zy-mail patrol` 与 `zy-mail daily/mechanical` 改造成只消费本地 SQLite 增量窗口的原子 CLI，并让 Agent、飞书和 Obsidian 成为可追溯、可重试的下游。

**Architecture:** WebUI/显式 fetch 负责把服务端数据同步到 `emails`；两个 CLI 各自从 SQLite 的 `emails.id` 维护独立 checkpoint，运行开始固定 `MAX(emails.id)`，只处理 `(start_index, end_index]` 的 inbound 邮件。CLI 成功写出规范 briefing 后提交 cursor；Agent 读取同一份 briefing 直接报告并可生成结构化卡片/Markdown，飞书发送和 Obsidian 部署不参与窗口判断，也不回滚 CLI cursor。

**Tech Stack:** Node.js ESM、Node built-in `node:sqlite`/项目 SQLite driver、Node `node:test`、现有 `postal-mime`/解析器、Markdown + YAML frontmatter、现有 lark-cli/飞书发送适配器。

**Spec:** `docs/specs/design/2026-08-27-local-pipeline-cursors-and-obsidian-design.md`

## Global Constraints

- `patrol`、`daily` 和 `mechanical` 默认不初始化 `ApiSession`，不调用 Coremail API，不使用 `is_read`、`archived_at` 或 `patrol-state.json` 判定窗口。
- `pipeline_cursors` 首次创建时，`patrol`、`daily` 的 `committed_index` 都必须等于初始化瞬间 `COALESCE(MAX(emails.id), 0)`；已有游标行不得覆盖。
- 窗口严格使用 `emails.id > start_index AND emails.id <= end_index AND direction = 'inbound'`，运行期间新写入的邮件留到下一轮。
- CLI 规范 JSON 必须包含 `schema_version: 2`、`pipeline`、`source: "local-db"`、`run_id`、cursor 区间、`generated_at`、`new_count` 和 `emails`。
- CLI 成功生成空窗口也必须写出合法 JSON；Agent/飞书/Obsidian 失败不得回滚已提交 cursor。
- `api_mid` 继续只作为 Coremail 远程操作标识；发送邮件的线程回复规则不变。
- 脚本不生成语义内容；`obsidian-writer.js` 只部署 Agent 已生成的内容和受保护 marker block。
- 所有新增 Vault 路径必须通过 containment 检查；写文件使用临时文件和同目录原子改名；marker 外的用户内容必须保留。
- 公开命令、配置和文档使用可移植的 `node`、`npm`、`git`、`zy-mail` 命令，不写入本机 `rtk` wrapper、凭据或 token。
- 每个任务先写失败测试，再写最小实现；任务完成前运行该任务的定向测试并提交一个原子 commit。

---

## 文件与职责映射

实现按以下边界落地，避免把游标、briefing 组装、CLI 路由和 Vault 写入继续混在脚本中：

| 文件 | 职责 |
| --- | --- |
| `src/db/index.js` | 创建 cursor/run 表、迁移兼容列和首次基线 seed |
| `src/services/pipeline-cursor.js` | 读取 cursor、创建窗口 run、提交/失败/恢复 run |
| `src/services/local-briefing.js` | 从本地窗口查询邮件、附件、线程、发件人和回复信号；构建 patrol/daily payload |
| `src/briefing.js` | 为现有 daily builder 增加 `mail_index`、`db_id`、`api_mid` 等可追溯字段 |
| `scripts/pipeline/mail-patrol.js` | 时间守卫 + 本地 patrol run + briefing 原子输出；移除 API/下载/已读逻辑 |
| `scripts/pipeline/run-all.js` | 本地 daily mechanical、显式 `--fetch` 兼容路径、deploy run 关联和下游状态 |
| `bin/zy-mail.js` | 修改 patrol/daily/mechanical 默认路由和帮助文本 |
| `src/config.js`、`src/paths.js`、`src/setup/config-writer.js`、`src/doctor/completion.js` | `daily_notes_dir`、entity update 产物路径与配置/Vault 校验 |
| `scripts/pipeline/obsidian-writer.js` | 摘要、MOC、Daily Note、实体 marker 的安全幂等部署 |
| `scripts/pipeline/feishu-card.js`、`scripts/pipeline/send-feishu.js` | 优先消费 Agent 卡片 envelope；发送时只提交内层 V2 card，保留明确的旧 Markdown fallback |
| `skill/SKILL.md`、`skill/references/*.md`、`skill/assets/email-digest-*.md`、`templates/email-digest*.md` | CLI→Agent→可选飞书/Obsidian 编排契约与 Markdown 模板 |
| `config/user.example.toml`、`docs/ARCHITECTURE.md`、`docs/USER_GUIDE.md` | 公开配置、运行边界和迁移说明 |
| `test/pipeline-cursor.test.js` | schema seed、窗口、并发冲突和失败恢复 |
| `test/local-briefing.test.js` | 本地行映射、分类、附件/线程上下文和 envelope |
| `test/helpers/pipeline-fixtures.js` | 内存 DB、邮件插入和 cursor 测试公共 fixture |
| `test/helpers/cli-fixtures.js` | 临时 `ZYMAIL_HOME`、子进程 CLI 和 JSON 读取 fixture |
| `test/pipeline-local-cli.test.js` | patrol/daily CLI 不回源、游标增量和显式 fetch 行为 |
| `test/obsidian-writer.test.js` | Vault containment、marker 幂等、Daily Note 和 entity 更新 |
| `test/feishu-pipeline.test.js` | Agent card 优先级、run_id 校验和 Feishu 可选性 |
| `test/local-pipeline-docs.test.js` | CLI/配置/公开文档契约 |

---

### Task 1: 增加 SQLite pipeline cursor/run 状态机

**Files:**
- Modify: `src/db/index.js` 的 `initSchema()` 和 schema migration 段
- Create: `src/services/pipeline-cursor.js`
- Create: `test/pipeline-cursor.test.js`
- Create: `test/helpers/pipeline-fixtures.js`

**Interfaces:**
- `readPipelineCursor(db, pipeline) -> { pipeline, committed_index, last_run_id, last_success_at, updated_at }`
- `beginPipelineRun(db, pipeline, { runId?, now? } = {}) -> { runId, pipeline, startIndex, endIndex, inputCount, status: "staging" }`
- `loadPipelineWindow(db, { startIndex, endIndex }) -> object[]`
- `commitPipelineRun(db, run, { briefingPath, now? }) -> { ...run, status: "ready" }`
- `failPipelineRun(db, runId, error, { now? } = {}) -> { runId, status: "failed" }`
- `markPipelineRunCompleted(db, runId, { now? } = {}) -> { runId, status: "completed" }`
- `recoverStalePipelineRuns(db, { olderThanMs, now? }) -> number`

**数据库规则：**

```sql
CREATE TABLE IF NOT EXISTS pipeline_cursors (
  pipeline TEXT PRIMARY KEY CHECK (pipeline IN ('patrol', 'daily')),
  committed_index INTEGER NOT NULL,
  last_run_id TEXT,
  last_success_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pipeline_runs (
  run_id TEXT PRIMARY KEY,
  pipeline TEXT NOT NULL CHECK (pipeline IN ('patrol', 'daily')),
  start_index INTEGER NOT NULL,
  end_index INTEGER NOT NULL,
  input_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('staging', 'ready', 'completed', 'failed')),
  briefing_path TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_runs_active
  ON pipeline_runs(pipeline) WHERE status = 'staging';
```

- [ ] **Step 1: Write the failing tests**

先在 `test/helpers/pipeline-fixtures.js` 提供以下可复用 fixture，后续任务直接导入，不在每个测试文件重复造 SQL：

```js
import { createDatabase } from "../../src/db/driver.js";
import { initSchema } from "../../src/db/index.js";

export function createTestDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

export function insertEmail(db, values = {}) {
  const row = {
    message_id: values.message_id || `mail-${Date.now()}-${Math.random()}`,
    subject: values.subject || "subject",
    from_addr: values.from_addr || "sender@example.com",
    to_list: values.to_list ?? JSON.stringify(["me@example.com"]),
    cc_list: values.cc_list ?? JSON.stringify([]),
    text_body: values.text_body || "body",
    direction: values.direction || "inbound",
    is_read: values.is_read ?? 0,
    archived_at: values.archived_at ?? null,
    source: values.source || "webui",
  };
  return Number(db.prepare(`INSERT INTO emails
    (message_id, subject, from_addr, to_list, cc_list, text_body,
     direction, is_read, archived_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.message_id, row.subject, row.from_addr, row.to_list, row.cc_list,
    row.text_body, row.direction, row.is_read, row.archived_at, row.source,
  ).lastInsertRowid);
}
```

```js
test("new cursor rows start at the current max email id", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "baseline", subject: "already local" });
  db.exec("DROP TABLE pipeline_cursors");
  initSchema(db);
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 1);
  assert.equal(readPipelineCursor(db, "daily").committed_index, 1);
  db.close();
});

test("cursor seed does not overwrite an existing progress row", () => {
  const db = createTestDb();
  db.prepare("UPDATE pipeline_cursors SET committed_index = 7 WHERE pipeline = 'patrol'").run();
  insertEmail(db, { message_id: "new-mail", subject: "new" });
  initSchema(db);
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 7);
  db.close();
});

test("window ignores read, archived, source and outbound flags", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "a", subject: "A", direction: "inbound" });
  insertEmail(db, { message_id: "b", subject: "B", direction: "inbound", is_read: 1, archived_at: "2026-08-27T09:00:00+08:00", source: "patrol" });
  insertEmail(db, { message_id: "c", subject: "C", direction: "outbound", source: "sent" });
  const rows = loadPipelineWindow(db, { startIndex: 0, endIndex: 3 });
  assert.deepEqual(rows.map((row) => row.message_id), ["a", "b"]);
  db.close();
});

test("commit conflict leaves cursor unchanged and failure is retryable", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "patrol", { runId: "run-a", now: "2026-08-27T09:00:00+08:00" });
  db.prepare("UPDATE pipeline_cursors SET committed_index = committed_index + 1 WHERE pipeline = 'patrol'").run();
  assert.throws(() => commitPipelineRun(db, run, { briefingPath: "/tmp/briefing.json" }), /cursor conflict/);
  assert.equal(readPipelineCursor(db, "patrol").last_run_id, null);
  failPipelineRun(db, run.runId, "conflict", { now: "2026-08-27T09:01:00+08:00" });
  assert.equal(db.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?").get(run.runId).status, "failed");
  db.close();
});

test("stale staging runs are failed without advancing their pipeline cursor", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", { runId: "stale-run", now: "2026-08-27T08:00:00+08:00" });
  assert.equal(recoverStalePipelineRuns(db, {
    olderThanMs: 60_000,
    now: "2026-08-27T09:00:00+08:00",
  }), 1);
  assert.equal(db.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?").get(run.runId).status, "failed");
  assert.equal(readPipelineCursor(db, "daily").committed_index, run.startIndex);
  db.close();
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/pipeline-cursor.test.js`

Expected: FAIL because the tables and exported cursor functions do not exist yet.

- [ ] **Step 3: Implement the schema and state machine**

In `initSchema()` create the two tables/indexes after `emails` exists, then seed missing rows without replacing existing rows:

```js
const seedIndex = Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM emails").get().max_id || 0);
const seed = db.prepare(`
  INSERT INTO pipeline_cursors (pipeline, committed_index, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(pipeline) DO NOTHING
`);
const updatedAt = new Date().toISOString();
db.transaction(() => {
  seed.run("patrol", seedIndex, updatedAt);
  seed.run("daily", seedIndex, updatedAt);
})();
```

In `pipeline-cursor.js`:

1. Validate `pipeline` against `patrol`/`daily` and reject unknown values before SQL.
2. `beginPipelineRun()` must read the current cursor and `MAX(id)` in one transaction, count the inbound rows in `(startIndex, endIndex]`, insert `status='staging'`, and let the unique active index reject a concurrent run for the same pipeline.
3. `loadPipelineWindow()` must use only `id`, `direction='inbound'` and the inclusive/exclusive bounds; never add `is_read`, `archived_at` or `source` predicates.
4. `commitPipelineRun()` must transactionally update the cursor with `WHERE pipeline = ? AND committed_index = startIndex`, require exactly one changed row, then mark that run `ready` and store `briefing_path`.
5. `failPipelineRun()` must only transition `staging` to `failed`; it must not change `pipeline_cursors`.
6. `recoverStalePipelineRuns()` must mark stale `staging` rows `failed` with a recovery error so a later run can retry the unchanged window.

- [ ] **Step 4: Run the focused tests and verify they pass**

Run: `node --test --test-concurrency=1 test/pipeline-cursor.test.js`

Expected: PASS, including initial baseline equal to the pre-existing maximum email id and no overwrite of existing progress.

- [ ] **Step 5: Commit the cursor layer**

```bash
git add src/db/index.js src/services/pipeline-cursor.js test/helpers/pipeline-fixtures.js test/pipeline-cursor.test.js
git commit -m "feat: add local pipeline cursor state"
```

---

### Task 2: Build the local DB briefing adapter

**Files:**
- Create: `src/services/local-briefing.js`
- Modify: `src/briefing.js` output entries
- Create: `test/local-briefing.test.js`
- Keep and verify: `src/services/daily-pending.js` archive helper; it no longer supplies daily input

**Interfaces:**
- `loadLocalInboundEmails(db, { startIndex, endIndex }) -> LocalEmail[]`
- `loadLocalReplySignals(db, { endIndex, sinceDate }) -> OutboundEmail[]`
- `buildPatrolBriefing({ emails, run, generatedAt? }) -> object`
- `buildDailyBriefing({ emails, sentEmails, attAnalysis, date, run, generatedAt? }) -> object`
- `buildCanonicalEnvelope({ pipeline, run, payload, generatedAt? }) -> object`

**LocalEmail shape passed to the existing builders:**

```js
{
  id, db_id: id, mail_index: id, message_id, api_mid,
  subject, from, from_addr, from_name, to, cc, to_list, cc_list,
  date, text, html_body, is_read, source, direction,
  in_reply_to, references_hdr, thread_id, thread_source,
  attachments: [{ filename, mimeType, size, category, parsedPath, contentSummary }],
  level, sender_history, thread_peers
}
```

`test/local-briefing.test.js` imports `createTestDb` and `insertEmail` from `test/helpers/pipeline-fixtures.js`, and imports the five public functions listed above from `src/services/local-briefing.js`.

- [ ] **Step 1: Write failing tests for local row mapping and envelope**

```js
test("local loader returns full recipients and attachment summaries", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, {
    message_id: "local-1",
    subject: "P0 mail",
    from_addr: "sender@example.com",
    to_list: JSON.stringify(["me@example.com", "team@example.com"]),
    cc_list: JSON.stringify(["copy@example.com"]),
    text_body: "Please respond by 2026-08-30",
    direction: "inbound",
  });
  db.prepare(`INSERT INTO attachments(email_id, filename, mime_type, size, content_summary, category)
    VALUES (?, ?, ?, ?, ?, ?)`).run(emailId, "plan.pdf", "application/pdf", 42, "预算摘要", "budget");
  const [mail] = loadLocalInboundEmails(db, { startIndex: 0, endIndex: emailId });
  assert.deepEqual(mail.to_list, ["me@example.com", "team@example.com"]);
  assert.deepEqual(mail.cc_list, ["copy@example.com"]);
  assert.equal(mail.attachments[0].contentSummary, "预算摘要");
  assert.equal(mail.mail_index, emailId);
  db.close();
});

test("daily and patrol envelopes share cursor metadata and local source", () => {
  const run = { runId: "daily-run", startIndex: 10, endIndex: 12 };
  const envelope = buildCanonicalEnvelope({
    pipeline: "daily",
    run,
    payload: { emails: [{ message_id: "m" }], dates: [] },
    generatedAt: "2026-08-27T08:00:00+08:00",
  });
  assert.deepEqual(envelope.cursor, { start_exclusive: 10, end_inclusive: 12, committed: false });
  assert.equal(envelope.schema_version, 2);
  assert.equal(envelope.source, "local-db");
  assert.equal(envelope.run_id, "daily-run");
});

test("missing DB classification falls back to shared rules without losing user override", () => {
  const db = createTestDb();
  const id = insertEmail(db, { message_id: "classified", to_list: JSON.stringify(["me@example.com"]), direction: "inbound" });
  const rows = loadLocalInboundEmails(db, { startIndex: 0, endIndex: id });
  assert.equal(rows[0].level, "P0");
  db.prepare("INSERT INTO classifications(email_id, level, classified_by) VALUES (?, 'P2', 'user')").run(id);
  assert.equal(loadLocalInboundEmails(db, { startIndex: 0, endIndex: id })[0].level, "P2");
  db.close();
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/local-briefing.test.js`

Expected: FAIL because the local loader and canonical envelope exports do not exist.

- [ ] **Step 3: Implement local-only query and builder composition**

Implement `loadLocalInboundEmails()` with `emails LEFT JOIN LEVEL_SUBQUERY` plus per-email attachment rows. Parse `to_list`/`cc_list` as arrays, falling back to legacy `to_addr`/`cc_addr` only when JSON is absent. Include attachment `content_summary` and `parsed_path`; never download or parse a remote attachment.

Implement `loadLocalReplySignals()` as a local query with `direction='outbound'`, `id <= endIndex` and the existing date cutoff. It is only reply evidence for the already selected inbound rows and cannot expand the input window.

Use the existing `classify()`/`buildAnalysisHints()` rules when the effective DB classification is missing. Preserve a user classification from `LEVEL_SUBQUERY`. Extend `buildBriefing()` entries additively:

```js
return {
  db_id: e.db_id ?? e.id ?? null,
  mail_index: e.mail_index ?? e.id ?? null,
  api_mid: e.api_mid ?? null,
  subject: e.subject || "(无主题)",
  // existing fields remain unchanged
};
```

`buildCanonicalEnvelope()` must set `committed: false` while the JSON is staged; the CLI changes it to `true` in the final output only after `commitPipelineRun()` succeeds. Preserve the current daily `dates`, `threads`, `contacts`, attachment and reply fields. Patrol output must contain `thread_peers`, `sender_history`, `deadlines`, `analysis_hints`, full recipient arrays and local attachment summaries.

- [ ] **Step 4: Run the focused tests and verify they pass**

Run: `node --test --test-concurrency=1 test/local-briefing.test.js`

Expected: PASS with complete local recipients, deterministic DB IDs, effective classification and no remote session import.

- [ ] **Step 5: Commit the briefing adapter**

```bash
git add src/services/local-briefing.js src/briefing.js test/local-briefing.test.js
git commit -m "feat: build briefings from local mail windows"
```

---

### Task 3: Convert patrol CLI to an atomic local window

**Files:**
- Modify: `scripts/pipeline/mail-patrol.js`
- Create: `test/helpers/cli-fixtures.js`
- Create: `test/pipeline-local-cli.test.js`

**Interfaces:**
- CLI entry remains `node scripts/pipeline/mail-patrol.js` and output remains `paths.patrolBrief`.
- The script calls `beginPipelineRun(db, "patrol")`, `loadLocalInboundEmails(db, run)`, `buildPatrolBriefing(...)`, `commitPipelineRun(...)`.

`test/helpers/cli-fixtures.js` exports `createCliFixture()`, `runNodeCli(home, args)`, `readJson(path)`, `resetCursorToCurrentMax(db)`, `insertInbound(db, values)`, `queryCursor(home, pipeline)` and `cleanupFixture(fixture)`. The helper creates a temporary home/data directory, opens `data/mail.db`, calls `initSchema()`, and always closes the DB before spawning a child process.

其核心实现固定使用当前项目的 SQLite driver，不注入网络 mock：

```js
export function runNodeCli(home, args) {
  return spawnSync(process.execPath, args, {
    cwd: projectRoot,
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
}

export function resetCursorToCurrentMax(db) {
  const max = db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM emails").get().max_id;
  db.prepare("UPDATE pipeline_cursors SET committed_index = ?").run(max);
}
```

- [ ] **Step 1: Write failing CLI tests**

```js
test("patrol consumes only rows after its local cursor and does not call API", () => {
  const fixture = createCliFixture();
  insertInbound(fixture.db, { message_id: "baseline" });
  resetCursorToCurrentMax(fixture.db);
  insertInbound(fixture.db, { message_id: "new-1", subject: "new" });
  fixture.db.close();
  const result = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(result.status, 0);
  const output = readJson(join(fixture.data, "patrol-briefing.json"));
  assert.equal(output.source, "local-db");
  assert.equal(output.pipeline, "patrol");
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["new-1"]);
  assert.equal(output.cursor.committed, true);
  assert.equal(output.emails[0].mail_index > output.cursor.start_exclusive, true);
  assert.doesNotMatch(result.stdout + result.stderr, /ApiSession|getInboxFids|readMessage/);
  cleanupFixture(fixture);
});

test("patrol advances its cursor independently and reports an empty window", () => {
  const fixture = createCliFixture();
  const baselineId = insertInbound(fixture.db, { message_id: "baseline" });
  resetCursorToCurrentMax(fixture.db);
  fixture.db.close();
  const first = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(first.status, 0);
  const empty = readJson(join(fixture.data, "patrol-briefing.json"));
  assert.equal(empty.new_count, 0);
  const cursor = queryCursor(fixture.home, "patrol");
  assert.equal(cursor.committed_index, baselineId);
  cleanupFixture(fixture);
});
```

`resetCursorToCurrentMax(db)` is intentionally explicit in the test fixture: it runs `DELETE FROM pipeline_cursors` followed by two `INSERT ... SELECT COALESCE(MAX(id), 0) ... ON CONFLICT DO NOTHING` statements, then the test inserts the post-baseline message. This proves the approved baseline rule without making the test depend on production startup ordering.

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/pipeline-local-cli.test.js`

Expected: FAIL because patrol still imports `ApiSession` and reads `patrol-state.json`.

- [ ] **Step 3: Replace API patrol with local mechanical processing**

Keep the existing workday 09:00–21:00 CST guard. After the guard:

1. Open/init the local DB and recover stale pipeline runs.
2. Start a `patrol` run; use its fixed `startIndex`/`endIndex`.
3. Load the local window and build the patrol payload from stored body, classification, thread, sender and attachment summaries.
4. Write a temporary JSON file in the same directory, validate it, and atomically rename it to `paths.patrolBrief`.
5. Commit the run/cursor transaction and rewrite the final envelope with `cursor.committed: true` using the same atomic file helper. If commit fails, mark the run failed and leave the cursor unchanged.
6. Print `run_id`, `start_index`, `end_index`, `new_count` and output path. Do not initialize `ApiSession`; do not import `auth/api-session.js`, `patrol-runtime.js`, image proxy, attachment downloader or parser modules.

Keep exit code `0` for a valid empty local window so scheduled callers can treat an empty result as a successful CLI result. Preserve `patrol-state.json` only as an ignored legacy file; do not read or write it.

- [ ] **Step 4: Run the focused tests and verify they pass**

Run: `node --test --test-concurrency=1 test/pipeline-local-cli.test.js`

Expected: PASS; patrol produces a versioned local envelope, does not call the server, and only advances its own cursor.

- [ ] **Step 5: Commit the local patrol CLI**

```bash
git add scripts/pipeline/mail-patrol.js test/helpers/cli-fixtures.js test/pipeline-local-cli.test.js
git commit -m "feat: make patrol consume local cursor windows"
```

---

### Task 4: Convert daily/mechanical CLI and default routing

**Files:**
- Modify: `scripts/pipeline/run-all.js`
- Modify: `bin/zy-mail.js`
- Extend: `test/pipeline-local-cli.test.js`
- Extend: `test/pipeline-deploy.test.js`

**Interfaces:**
- `zy-mail daily` and `zy-mail mechanical` call the local daily window by default.
- `zy-mail daily --fetch` remains an explicit compatibility/preparation path; after it finishes, daily selection still comes from the local cursor window.
- `zy-mail deploy` consumes the staged briefing snapshot and Agent output without opening a session or fetching mail.

The extended `test/pipeline-local-cli.test.js` imports `createTestDb`/`insertEmail` from `test/helpers/pipeline-fixtures.js`, the CLI helpers from `test/helpers/cli-fixtures.js`, and `beginPipelineRun`/`commitPipelineRun`/`readPipelineCursor`/`loadPipelineWindow` from `src/services/pipeline-cursor.js`.

At the top of the test file define `const projectRoot = resolve(import.meta.dirname, "..");`; import `assert`, `readFileSync`, `resolve`, `join` and `test` from the Node standard library, plus the fixture and service functions named above.

- [ ] **Step 1: Write failing routing and increment tests**

```js
test("daily default does not append --fetch and consumes only its own cursor window", () => {
  const source = readFileSync(resolve(projectRoot, "bin/zy-mail.js"), "utf8");
  assert.match(source, /case ["']daily["']/);
  assert.doesNotMatch(source, /const fetchFlag = args\.includes\("--no-fetch"\) \? \[\] : \["--fetch"\]/);

  const fixture = createCliFixture();
  resetCursorToCurrentMax(fixture.db);
  insertInbound(fixture.db, { message_id: "daily-1", subject: "new daily" });
  fixture.db.close();
  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-27"]);
  assert.equal(result.status, 0, result.stderr);
  const output = readJson(join(fixture.data, "agent-briefing.json"));
  assert.equal(output.pipeline, "daily");
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["daily-1"]);
  assert.equal(output.source, "local-db");
  cleanupFixture(fixture);
});

test("daily and patrol cursors do not consume each other", () => {
  const db = createTestDb();
  insertInbound(db, { message_id: "mail-1", subject: "one" });
  const patrolRun = beginPipelineRun(db, "patrol", { runId: "p-1" });
  commitPipelineRun(db, patrolRun, { briefingPath: "memory://p-1" });
  assert.equal(readPipelineCursor(db, "daily").committed_index, 0);
  assert.equal(loadPipelineWindow(db, {
    startIndex: readPipelineCursor(db, "daily").committed_index,
    endIndex: 1,
  }).length, 1);
  db.close();
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/pipeline-local-cli.test.js test/pipeline-deploy.test.js`

Expected: FAIL because daily still calls the durable unarchived queue path and the CLI routing adds `--fetch` by default.

- [ ] **Step 3: Make daily mechanical local and keep fetch explicit**

In `run-all.js`:

1. Parse `--fetch` as an explicit preparation step only. When present, retain the existing fetch/fetch-sent/extract commands; when absent, do not import or initialize an API session through this script.
2. Before building the daily briefing, call `beginPipelineRun(db, "daily")` and select exactly that run’s `(startIndex, endIndex]` window through `loadLocalInboundEmails()`.
3. Query outbound reply signals locally with `id <= endIndex`; do not let sent rows enter `briefing.emails`.
4. Remove `loadPendingInbound()` from Phase 1 and remove the “unarchived patrol row” warning as an input decision. `archiveBriefingEmails()` remains a deploy housekeeping action for the snapshot IDs only.
5. Build `agent-briefing.json` as the canonical envelope, atomically write it, commit the daily cursor, then update `cursor.committed` to `true`. Store the immutable briefing snapshot with `run_id`, cursor range and `emails` for later deploy.
6. If `--mechanical` is present, stop after the local CLI result. If no Agent Markdown is staged, print the briefing path and return without deploying.
7. In `--deploy`, read the snapshot’s `run_id`, validate the matching `pipeline_runs` row and do not create a new daily run. After successful downstream work, call `markPipelineRunCompleted()`; downstream failures leave the run `ready` and preserve staged output.
8. Accept one legacy snapshot that has no `schema_version` only when it contains a valid `emails` array; never use a legacy snapshot to advance a cursor. New CLI output is always schema version 2.

In `bin/zy-mail.js`, make `daily` pass `--mechanical` without an automatic `--fetch`; preserve `--no-fetch` as an accepted no-op compatibility flag and document `--fetch` as explicit. Update help text for `patrol`, `daily`, `mechanical` and `deploy` to describe local DB/cursor behavior.

- [ ] **Step 4: Run focused and existing deploy tests**

Run: `node --test --test-concurrency=1 test/pipeline-local-cli.test.js test/pipeline-deploy.test.js test/daily-pending.test.js`

Expected: PASS; staged deploy still archives only snapshot-bound message IDs, while daily input is cursor-bound rather than archive-bound.

- [ ] **Step 5: Commit the local daily pipeline**

```bash
git add scripts/pipeline/run-all.js bin/zy-mail.js test/pipeline-local-cli.test.js test/pipeline-deploy.test.js
git commit -m "feat: make daily consume local cursor windows"
```

---

### Task 5: Add safe Obsidian MOC, Daily Note and entity deployment

**Files:**
- Modify: `src/config.js`
- Modify: `src/paths.js`
- Modify: `src/setup/config-writer.js`
- Modify: `src/doctor/completion.js`
- Modify: `scripts/pipeline/obsidian-writer.js`
- Create: `test/obsidian-writer.test.js`
- Modify: `config/user.example.toml`

**Interfaces:**
- `config.obsidian.dailyNotesDir -> string | null`
- `paths.entityUpdates -> absolute path under ZYMAIL_HOME/data`
- Writer accepts existing `--from-dir`/`--analysis` flags and additionally consumes optional `entity-updates.json` from the Agent output directory.
- Protected marker constants:
  - `<!-- zy-mail:email-index:start -->` / `<!-- zy-mail:email-index:end -->`
  - `<!-- zy-mail:mail-summary:start -->` / `<!-- zy-mail:mail-summary:end -->`
  - `<!-- zy-mail:entity-update:start -->` / `<!-- zy-mail:entity-update:end -->`

`test/obsidian-writer.test.js` defines `createWriterFixture(options)`, `writeDigest(outputDir, { filename, content })`, `writeEntityUpdates(outputDir, rows)`, `runWriter(fixture)`, `loadConfigInChildProcess(home)` and `cleanup(fixture)`. Each fixture creates `vault/3-Resources/邮件`, writes an isolated `config.toml`, and runs the writer in a child process with `ZYMAIL_HOME` set.

- [ ] **Step 1: Write failing writer/config tests**

```js
test("configured daily notes directory is resolved under the vault", () => {
  const fixture = createWriterFixture({ dailyNotesDir: "1-Daily" });
  const config = loadConfigInChildProcess(fixture.home);
  assert.equal(config.obsidian.dailyNotesDir, join(fixture.vault, "1-Daily"));
  cleanup(fixture);
});

test("writer updates protected markers idempotently and preserves user content", () => {
  const fixture = createWriterFixture();
  writeDigest(fixture.output, {
    filename: "20260827-项目进展.md",
    content: `---\ntype: email-digest\nsource: local-db\nrun_id: daily-run-1\nindex_start: 10\nindex_end: 12\nemail_ids: [11, 12]\n---\n# 摘要\n`,
  });
  writeFileSync(join(fixture.vault, "3-Resources/邮件/MOC-邮件索引.md"), "# 我的标题\n\n用户内容\n");
  runWriter(fixture);
  runWriter(fixture);
  const moc = readFileSync(join(fixture.vault, "3-Resources/邮件/MOC-邮件索引.md"), "utf8");
  assert.equal((moc.match(/daily-run-1/g) || []).length, 1);
  assert.match(moc, /用户内容/);
  cleanup(fixture);
});

test("entity update outside configured person/system directories fails closed", () => {
  const fixture = createWriterFixture({ personDir: "2-Areas/People" });
  writeEntityUpdates(fixture.output, [{ target: "../../private.md", type: "person", run_id: "run-1", summary: "bad" }]);
  const result = runWriter(fixture);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(fixture.vault, "private.md")), false);
  cleanup(fixture);
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/obsidian-writer.test.js`

Expected: FAIL because `dailyNotesDir`, marker updates and entity validation do not exist.

- [ ] **Step 3: Implement configuration and marker-safe writing**

Add `dailyNotesDir` to `config.obsidian` as a vault-relative resolved path; an empty/missing value must be `null`. Add `paths.entityUpdates` and leave it under `paths.data`.

In `obsidian-writer.js`:

1. Parse frontmatter and require `source: local-db`, `run_id`, `index_start`, `index_end` and `email_ids` for new-format digests; allow legacy files only for the existing email-file placement path.
2. Resolve every destination with `resolve()` and reject it unless `relative(root, destination)` is neither absolute nor prefixed with `..`.
3. Write each email digest with a same-directory temporary file and `renameSync`; never write Daily Notes when `dailyNotesDir` is null.
4. Build a deterministic MOC marker block keyed by `run_id`; replace an existing block for the same run and sort entries by `index_end`, then filename. Keep all bytes outside the marker block unchanged.
5. For `dailyNotesDir`, target `YYYY-MM-DD.md`; replace only the mail-summary marker block with the day’s count, P0/P1/P2 totals, digest links and `run_id`/index range backlinks.
6. Read `entity-updates.json`, allow only explicit targets under configured `personDir` or `systemDir`, require an existing file or an explicit `create: true`, and replace only the entity marker block. Never infer a target from an email name and never copy attachment source text into the Vault.
7. Make repeated deployment of a `run_id` replace, not append, all generated blocks. Fail before any target write if one update has an invalid path or malformed marker contract.

- [ ] **Step 4: Run focused writer tests and deploy tests**

Run: `node --test --test-concurrency=1 test/obsidian-writer.test.js test/pipeline-deploy.test.js`

Expected: PASS; marker blocks are idempotent, user text survives, path traversal is rejected, and deployment errors preserve staged files.

- [ ] **Step 5: Commit Obsidian integration**

```bash
git add src/config.js src/paths.js src/setup/config-writer.js src/doctor/completion.js scripts/pipeline/obsidian-writer.js config/user.example.toml test/obsidian-writer.test.js
git commit -m "feat: add safe Obsidian mail index integration"
```

---

### Task 6: Make Agent analysis the single source for direct report and Feishu

**Files:**
- Modify: `scripts/pipeline/feishu-card.js`
- Modify: `scripts/pipeline/send-feishu.js`
- Modify: `scripts/pipeline/run-all.js` Feishu deploy branch
- Create: `test/feishu-pipeline.test.js`
- Modify: `skill/SKILL.md`
- Modify: `skill/references/patrol-analysis.md`
- Modify: `skill/references/daily-analysis.md`
- Modify: `skill/references/feishu-card.md`
- Modify: `skill/assets/email-digest-template.md`
- Modify: `skill/assets/email-digest-example.md`
- Modify: `templates/email-digest.md`
- Modify: `templates/email-digest-example.md`

**Interfaces:**
- Agent reads exactly one of `patrol-briefing.json` or `agent-briefing.json` and emits a structured analysis containing `run_id`, `pipeline`, counts, conclusions, action items and optional card path.
- Patrol Agent output: `$ZYMAIL_HOME/data/patrol-card.json`, then optional `zy-mail send-feishu --card ...`.
- Daily Agent output: Markdown in `obsidian-output/`, `action-items.json`, and optional `$ZYMAIL_HOME/data/feishu-card.json`; `deploy` sends the existing card without re-summarizing.
- `feishu-card.js` must first accept/validate an Agent-produced card envelope; `send-feishu.js` unwraps its `card` field before transport. Its old Markdown parser remains a clearly documented fallback only when no Agent card exists.

`test/feishu-pipeline.test.js` defines `createDeployFixture()`, `writeJson(path, value)`, `runDeployWithFakeFeishu(fixture)`, `createMechanicalFixtureWithoutFeishu()` and `cleanup(fixture)`. The fake sender records the exact card JSON passed to `send-feishu.js`; it never contacts a real Feishu endpoint.

- [ ] **Step 1: Write contract tests for shared analysis identity**

```js
test("Feishu deploy prefers the Agent card for the same run", () => {
  const fixture = createDeployFixture();
  writeJson(join(fixture.data, "agent-briefing.json"), {
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: "daily-run-1",
    cursor: { start_exclusive: 10, end_inclusive: 12, committed: true },
    new_count: 2,
    emails: [],
  });
  writeJson(join(fixture.data, "feishu-card.json"), {
    schema_version: 2,
    pipeline: "daily",
    run_id: "daily-run-1",
    card: { schema: "2.0", header: { title: { content: "同一轮日报" } }, elements: [] },
  });
  const result = runDeployWithFakeFeishu(fixture);
  assert.equal(result.status, 0);
  assert.match(result.sentCard, /同一轮日报/);
  assert.doesNotMatch(result.stdout, /generated legacy card/);
  cleanup(fixture);
});

test("missing Feishu config never blocks direct analysis artifact", () => {
  const fixture = createMechanicalFixtureWithoutFeishu();
  const result = runMechanical(fixture);
  assert.equal(result.status, 0);
  assert.equal(existsSync(join(fixture.data, "agent-briefing.json")), true);
  cleanup(fixture);
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test --test-concurrency=1 test/feishu-pipeline.test.js`

Expected: FAIL because deploy currently regenerates a card from Markdown whenever Feishu is configured.

- [ ] **Step 3: Implement single-analysis handoff**

In `feishu-card.js`, add validation for `schema_version`, `pipeline`, `run_id` and the card payload. When the Agent card exists, do not scan Markdown or call calendar/DB enrichment to produce a second semantic summary. If it does not exist, retain the legacy Markdown renderer and label the output as fallback.

In `run-all.js`, require an Agent card’s `run_id` to match the staged briefing snapshot before sending. A mismatch fails closed and preserves staged output. A configured Feishu sender failure is logged as downstream failure, leaves `pipeline_runs.status='ready'`, and never changes the cursor.

Update the Skill SOPs:

1. Run local CLI first.
2. Read only the resulting canonical JSON for the current run.
3. Produce one structured analysis and use it for the direct report, patrol card or daily card.
4. Treat Feishu as optional; direct report remains mandatory even when Feishu is absent or send fails.
5. Include `run_id`, `start_exclusive`, `end_inclusive`, `mail_index`, counts, action items and local cache freshness in the report.

- [ ] **Step 4: Run focused Feishu/Skill contract tests**

Run: `node --test --test-concurrency=1 test/feishu-pipeline.test.js`

Expected: PASS; the same `run_id`/counts/conclusions feed direct report and Feishu, and unconfigured/failed Feishu does not remove the local result.

- [ ] **Step 5: Commit the downstream contract**

```bash
git add scripts/pipeline/feishu-card.js scripts/pipeline/send-feishu.js scripts/pipeline/run-all.js skill/SKILL.md skill/references/patrol-analysis.md skill/references/daily-analysis.md skill/references/feishu-card.md skill/assets/email-digest-template.md skill/assets/email-digest-example.md templates/email-digest.md templates/email-digest-example.md test/feishu-pipeline.test.js
git commit -m "feat: make Agent output the Feishu source"
```

---

### Task 7: Synchronize public documentation and migration behavior

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/USER_GUIDE.md`
- Modify: `CHANGELOG.md`
- Create: `test/local-pipeline-docs.test.js`

- [ ] **Step 1: Write failing documentation contract assertions**

```js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const projectRoot = resolve(import.meta.dirname, "..");
const read = (relativePath) => readFileSync(resolve(projectRoot, relativePath), "utf8");

test("public docs describe local cursor semantics", () => {
  const architecture = read("docs/ARCHITECTURE.md");
  const guide = read("docs/USER_GUIDE.md");
  assert.match(architecture, /pipeline_cursors/);
  assert.match(architecture, /MAX\(emails\.id\)/);
  assert.match(guide, /daily_notes_dir/);
  assert.doesNotMatch(guide, /日报默认.*未读/);
});
```

- [ ] **Step 2: Run the focused documentation test and verify it fails**

Run: `node --test --test-concurrency=1 test/local-pipeline-docs.test.js`

Expected: FAIL until the public docs are synchronized.

- [ ] **Step 3: Update the public behavior contract**

Document the following exact behavior:

- WebUI/explicit fetch is the server-facing ingestion layer; patrol/daily/mechanical read only local SQLite by default.
- `pipeline_cursors` is initialized to the migration-time current `MAX(emails.id)` for both pipelines; historical local mail requires explicit backfill/replay.
- `is_read`, `archived_at`, source and remote `api_mid` do not determine a window.
- `patrol` and `daily` have separate cursors and output `schema_version: 2` envelopes.
- Agent direct reporting is required; Feishu and Obsidian are optional downstream steps.
- `daily_notes_dir` is empty/off by default; all Vault writes use protected marker blocks.
- `--fetch` is explicit and is never silently added by `zy-mail daily`.

Add a changelog entry describing the cursor baseline migration and the fact that existing local historical messages are not automatically replayed after the new table is created.

- [ ] **Step 4: Run documentation and import checks**

Run: `node --test --test-concurrency=1 test/local-pipeline-docs.test.js`

Expected: PASS.

- [ ] **Step 5: Commit documentation**

```bash
git add docs/ARCHITECTURE.md docs/USER_GUIDE.md CHANGELOG.md test/local-pipeline-docs.test.js
git commit -m "docs: document local cursor pipeline behavior"
```

---

### Task 8: Full TDD verification, review and release gate

**Files:**
- Modify only files identified by test failures or review findings; do not bundle unrelated cleanup.
- Review: all commits since `875fdd8` and the approved spec.

- [ ] **Step 1: Run the complete Node test suite**

Run: `npm run test:node`

Expected: PASS with no tests relying on a live Coremail session, user Vault, or Feishu credentials.

- [ ] **Step 2: Run import, release and repository verification**

Run:

```bash
npm run check:imports
npm run verify
npm test
```

Expected: all commands exit `0`; `npm test` includes both Node and WebUI suites.

- [ ] **Step 3: Perform targeted static assertions**

Run:

```bash
rg -n "ApiSession|getInboxFids|readMessage|downloadAttachment|patrol-state|is_read|archived_at" scripts/pipeline/mail-patrol.js scripts/pipeline/run-all.js
rg -n "pipeline_cursors|pipeline_runs|MAX\(id\)|start_exclusive|end_inclusive|source: \"local-db\"" src scripts test skill docs
```

Expected: the first command finds no server/API/window-state usage in the default local CLI paths (explicit `--fetch` compatibility code is isolated and documented); the second command finds the implemented contract in code/tests/docs.

- [ ] **Step 4: Run the code review checklist**

Review each changed file for:

- cursor race: conditional commit and unique active run;
- cursor seed: current max on new rows, no overwrite of existing rows;
- window: correct exclusive/inclusive bounds and inbound-only filter;
- recovery: failed file/DB/Vault/Feishu operations do not silently advance or re-consume a window;
- output: `run_id`, index range, DB IDs and `api_mid` remain traceable;
- security: no path traversal, command injection, credential leakage or untrusted-content execution;
- compatibility: explicit fetch, old briefing readers and deploy snapshot tests remain understandable;
- Obsidian: marker-outside content preserved and repeated run idempotent.

- [ ] **Step 5: Commit only review fixes and verify again**

For each review fix, run its focused test, stage only the exact paths shown by `git status --short`, and use a message naming the verified defect, for example:

```bash
git add src/services/pipeline-cursor.js test/pipeline-cursor.test.js
git commit -m "fix: reject stale pipeline cursor commits"
```

Rerun `npm test`, `npm run check:imports` and `npm run verify` after the final fix. Report the exact commands and outcomes; do not claim completion from exit codes alone without inspecting the relevant test output.
