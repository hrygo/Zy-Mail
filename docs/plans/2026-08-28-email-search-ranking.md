# 邮件搜索五级排序 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 WebUI 逐封邮件、WebUI 会话和 `zy-mail query search` 都能搜索发件人、主题、正文、附件名称及 500 字附件摘要，并严格按该顺序排序。

**Architecture:** 将现有外部内容 FTS 改为“每封邮件一条派生搜索文档”的普通 FTS5 表，由邮件与附件触发器同步。共享查询计划生成五个列限定的候选分支及严格优先级，FTS 不可用时生成语义一致的 LIKE 候选集合；三个消费者只负责组合业务筛选、分页与最终排序。

**Tech Stack:** Node.js >=22.16.0、ESM JavaScript、`node:sqlite`、SQLite FTS5 trigram、Node Test Runner、React WebUI 后端查询服务。

**Spec:** `docs/specs/design/2026-08-28-email-search-ranking-design.md`

## Global Constraints

- 搜索字段顺序固定为：发件人、主题、正文、附件名称、已解析附件摘要。
- 附件摘要只使用现有 `attachments.content_summary`，最多 500 字；不得新增或持久化附件全文。
- 通用关键词不再隐式搜索收件人或抄送人；显式 `--to` 过滤保持不变。
- 搜索索引是可删除、可重建的派生数据；`emails` 与 `attachments` 始终是事实来源。
- 1～2 字符关键词、索引未就绪、索引禁用或 FTS 执行失败时必须使用参数化 LIKE。
- 禁止新增运行时依赖，禁止修改附件解析、下载、Coremail API 或邮件抓取管道。
- 所有持久化文档中的命令使用原生 `node`、`npm`、`make` 和 `git`，不得写入本机 RTK wrapper。

## File Structure

- `src/db/index.js`：定义 v2 FTS 搜索文档、同步触发器、重建和完整性检查。
- `src/services/search-query.js`：把关键词转换为 FTS/LIKE 候选 CTE、严格字段等级和排序表达式。
- `src/webui/services/email-query.js`：把共享搜索计划接入逐封邮件和完整会话聚合。
- `scripts/pipeline/query-emails.js`：让 CLI 使用共享候选集合与排序。
- `test/webui-fts-search.test.js`：覆盖索引同步、五级逐封排序、会话排序和 LIKE 降级。
- `test/query-emails-search.test.js`：覆盖 CLI 附件命中与五级顺序。
- `docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`CHANGELOG.md`：记录字段顺序、500 字边界和索引升级操作。

---

### Task 1: 建立包含附件摘要的 v2 邮件级 FTS 文档

**Files:**

- Modify: `src/db/index.js:34-348`
- Test: `test/webui-fts-search.test.js:27-199`

**Interfaces:**

- Consumes: `emails.id/from_name/from_addr/subject/text_body` 与 `attachments.email_id/filename/content_summary`。
- Produces: 保持现有导出签名 `createSearchIndexSchema(db) -> boolean`、`rebuildEmailsFts(db) -> boolean`、`isSearchIndexSchemaCurrent(db) -> boolean`、`checkSearchIndexIntegrity(db) -> object`；将 `SEARCH_INDEX_VERSION` 改为字符串 `"2"`。
- Produces: 普通 FTS5 表 `emails_fts(sender, subject, body, attachment_names, attachment_summaries)`，其 `rowid` 等于 `emails.id`。

- [ ] **Step 1: 写出索引文档和附件触发器的失败测试**

在 `test/webui-fts-search.test.js` 的 describe 块中加入以下测试。测试先创建两封邮件，再建立索引；随后验证附件增删改和跨邮件移动都会刷新聚合字段。

```js
it("stores one v2 search document per email and refreshes attachment aggregates", (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const firstId = Number(db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
    VALUES ('第一封', '张三', 'zhangsan@example.com', '2026-08-28T09:00:00+08:00', '正文一', 'inbound')
  `).run().lastInsertRowid);
  const secondId = Number(db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
    VALUES ('第二封', '李四', 'lisi@example.com', '2026-08-28T10:00:00+08:00', '正文二', 'inbound')
  `).run().lastInsertRowid);

  if (!prepareReadySearchIndex(db, t)) {
    db.close();
    return;
  }

  assert.deepEqual(
    { ...db.prepare("SELECT sender, subject, body, attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
    {
      sender: "张三 zhangsan@example.com",
      subject: "第一封",
      body: "正文一",
      attachment_names: "",
      attachment_summaries: "",
    },
  );

  const attachmentId = Number(db.prepare(`
    INSERT INTO attachments(email_id, filename, content_summary)
    VALUES (?, '预算说明.pdf', '预算审批摘要')
  `).run(firstId).lastInsertRowid);
  assert.deepEqual(
    { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
    { attachment_names: "预算说明.pdf", attachment_summaries: "预算审批摘要" },
  );

  db.prepare("UPDATE attachments SET filename = '预算终稿.pdf', content_summary = '预算终稿摘要' WHERE id = ?")
    .run(attachmentId);
  assert.deepEqual(
    { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
    { attachment_names: "预算终稿.pdf", attachment_summaries: "预算终稿摘要" },
  );

  db.prepare("UPDATE attachments SET email_id = ? WHERE id = ?").run(secondId, attachmentId);
  assert.deepEqual(
    { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(firstId) },
    { attachment_names: "", attachment_summaries: "" },
  );
  assert.deepEqual(
    { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(secondId) },
    { attachment_names: "预算终稿.pdf", attachment_summaries: "预算终稿摘要" },
  );

  db.prepare("DELETE FROM attachments WHERE id = ?").run(attachmentId);
  assert.deepEqual(
    { ...db.prepare("SELECT attachment_names, attachment_summaries FROM emails_fts WHERE rowid = ?").get(secondId) },
    { attachment_names: "", attachment_summaries: "" },
  );
  assert.equal(checkSearchIndexIntegrity(db).ok, true);
  db.close();
});
```

同时把现有首个同步测试读取的 FTS 列从 `text_body` 改为 `body`，并断言 `sender`。保留其中邮件 UPDATE、DELETE 的断言，用来证明邮件触发器没有回归。

- [ ] **Step 2: 运行聚焦测试并确认 RED**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js
```

Expected: FAIL，错误包含 `no such column: sender` 或 `no such column: attachment_names`；如果当前 SQLite 无 trigram，测试只允许按既有逻辑 skip，不能把实现错误改成 skip。

- [ ] **Step 3: 实现 v2 搜索文档 SQL 与结构识别**

在 `src/db/index.js` 将索引版本和列定义替换为：

```js
export const SEARCH_INDEX_VERSION = "2";

const SEARCH_INDEX_COLUMNS = [
  "sender",
  "subject",
  "body",
  "attachment_names",
  "attachment_summaries",
];
const SEARCH_INDEX_COLUMN_SQL = SEARCH_INDEX_COLUMNS.join(", ");

function searchDocumentSelect(whereSql = "") {
  return `
    SELECT
      e.id,
      TRIM(COALESCE(e.from_name, '') || ' ' || COALESCE(e.from_addr, '')) AS sender,
      COALESCE(e.subject, '') AS subject,
      COALESCE(e.text_body, '') AS body,
      COALESCE((
        SELECT group_concat(value, CHAR(10))
        FROM (
          SELECT NULLIF(TRIM(a.filename), '') AS value
          FROM attachments a
          WHERE a.email_id = e.id AND NULLIF(TRIM(a.filename), '') IS NOT NULL
          ORDER BY a.id
        )
      ), '') AS attachment_names,
      COALESCE((
        SELECT group_concat(value, CHAR(10))
        FROM (
          SELECT NULLIF(TRIM(a.content_summary), '') AS value
          FROM attachments a
          WHERE a.email_id = e.id AND NULLIF(TRIM(a.content_summary), '') IS NOT NULL
          ORDER BY a.id
        )
      ), '') AS attachment_summaries
    FROM emails e
    ${whereSql}
  `;
}
```

把 `isSearchIndexSchemaCurrent()` 改为同时检查列名、普通内容表和 trigram：

```js
export function isSearchIndexSchemaCurrent(db) {
  const sql = searchIndexTableSql(db);
  if (!/using\s+fts5/i.test(sql) || !/tokenize\s*=\s*['"]trigram['"]/i.test(sql)) return false;
  if (/content\s*=/i.test(sql)) return false;
  try {
    const columns = db.prepare("PRAGMA table_info(emails_fts)").all().map((row) => row.name);
    return columns.length === SEARCH_INDEX_COLUMNS.length
      && columns.every((column, index) => column === SEARCH_INDEX_COLUMNS[index]);
  } catch {
    return false;
  }
}
```

- [ ] **Step 4: 创建邮件与附件同步触发器**

在 `createSearchIndexSchema()` 中创建普通 FTS 表，并通过 `searchDocumentSelect()` 插入完整邮件文档。触发器名固定如下，便于 drop 与测试精确定位：

```js
const insertNewEmailSearchDocument = searchDocumentSelect("WHERE e.id = new.id");
const insertOldAttachmentEmailSearchDocument = searchDocumentSelect("WHERE e.id = old.email_id");
const insertNewAttachmentEmailSearchDocument = searchDocumentSelect("WHERE e.id = new.email_id");

db.exec(`
  DROP TRIGGER IF EXISTS emails_fts_ai;
  DROP TRIGGER IF EXISTS emails_fts_ad;
  DROP TRIGGER IF EXISTS emails_fts_au;
  DROP TRIGGER IF EXISTS attachments_fts_ai;
  DROP TRIGGER IF EXISTS attachments_fts_ad;
  DROP TRIGGER IF EXISTS attachments_fts_au;
  DROP TABLE IF EXISTS emails_fts;

  CREATE VIRTUAL TABLE emails_fts USING fts5(
    ${SEARCH_INDEX_COLUMN_SQL},
    tokenize='trigram'
  );

  CREATE TRIGGER emails_fts_ai AFTER INSERT ON emails BEGIN
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertNewEmailSearchDocument};
  END;

  CREATE TRIGGER emails_fts_ad AFTER DELETE ON emails BEGIN
    DELETE FROM emails_fts WHERE rowid = old.id;
  END;

  CREATE TRIGGER emails_fts_au
  AFTER UPDATE OF from_name, from_addr, subject, text_body ON emails
  BEGIN
    DELETE FROM emails_fts WHERE rowid = old.id;
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertNewEmailSearchDocument};
  END;

  CREATE TRIGGER attachments_fts_ai AFTER INSERT ON attachments BEGIN
    DELETE FROM emails_fts WHERE rowid = new.email_id;
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertNewAttachmentEmailSearchDocument};
  END;

  CREATE TRIGGER attachments_fts_ad AFTER DELETE ON attachments BEGIN
    DELETE FROM emails_fts WHERE rowid = old.email_id;
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertOldAttachmentEmailSearchDocument};
  END;

  CREATE TRIGGER attachments_fts_au
  AFTER UPDATE OF email_id, filename, content_summary ON attachments
  BEGIN
    DELETE FROM emails_fts WHERE rowid = old.email_id;
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertOldAttachmentEmailSearchDocument};
    DELETE FROM emails_fts WHERE rowid = new.email_id;
    INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
    ${insertNewAttachmentEmailSearchDocument};
  END;
`);
```

保留删除旧 `emails_ai/emails_ad/emails_au` 触发器的兼容清理。`dropSearchIndexSchema()` 必须删除上面六个 v2 触发器后再删除表。

- [ ] **Step 5: 改写重建逻辑并运行 GREEN**

把外部内容表专用的 `'rebuild'` 命令替换为显式重建：

```js
export function rebuildEmailsFts(db) {
  try {
    if (!isSearchIndexSchemaCurrent(db)) return false;
    db.exec("DELETE FROM emails_fts");
    db.exec(`
      INSERT INTO emails_fts(rowid, ${SEARCH_INDEX_COLUMN_SQL})
      ${searchDocumentSelect()}
    `);
    return true;
  } catch {
    return false;
  }
}
```

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js
```

Expected: PASS，且没有新增 skip。现有“legacy index 未 ready 时走 LIKE”“disable 不删除邮件”“完整性检测”测试继续通过。

- [ ] **Step 6: 提交索引结构增量**

```bash
git add src/db/index.js test/webui-fts-search.test.js
git diff --staged --check
git commit -m "feat: index attachment summaries with email search documents"
```

---

### Task 2: 生成严格五级候选集合并接入逐封邮件列表

**Files:**

- Modify: `src/services/search-query.js:1-66`
- Modify: `src/webui/services/email-query.js:130-286`
- Test: `test/webui-fts-search.test.js:27-199`

**Interfaces:**

- Consumes: Task 1 的 v2 `emails_fts` 五列结构与 `isSearchIndexReady(db)`。
- Produces: `buildKeywordSearchPlan(db, keyword, options)` 返回 `{ mode, ctes, params, predicate, join, leftJoin, orderBy, prioritySql, scoreSql }`。
- Produces: `ctes` 定义 `email_search_candidates`、`email_search_ranked`、`email_search_matches`；`email_search_matches` 每个 `email_id` 恰好一行。
- Preserves: `normalizeSearchKeyword(value)` 与 `MAX_SEARCH_KEYWORD_LENGTH=200`。

- [ ] **Step 1: 写出逐封邮件五级排序和去重的失败测试**

在 `test/webui-fts-search.test.js` 加入：

```js
it("orders sender, subject, body, attachment name and attachment summary strictly", (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  if (!prepareReadySearchIndex(db, t)) {
    db.close();
    return;
  }

  const insertEmail = ({ subject, fromName, body, date }) => Number(db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
    VALUES (?, ?, 'sender@example.com', ?, ?, 'inbound')
  `).run(subject, fromName, date, body).lastInsertRowid);

  const summaryId = insertEmail({ subject: "摘要命中", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T13:00:00+08:00" });
  const filenameId = insertEmail({ subject: "附件命中", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T12:00:00+08:00" });
  const bodyId = insertEmail({ subject: "正文命中", fromName: "普通发件人", body: "rankneedle 位于正文", date: "2026-08-28T11:00:00+08:00" });
  const subjectId = insertEmail({ subject: "rankneedle 位于主题", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T10:00:00+08:00" });
  const senderId = insertEmail({ subject: "发件人命中", fromName: "rankneedle 发件人", body: "普通正文", date: "2026-08-28T09:00:00+08:00" });
  db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'rankneedle 位于摘要')").run(summaryId);
  db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'rankneedle-附件.pdf', '普通摘要')").run(filenameId);

  const expected = [senderId, subjectId, bodyId, filenameId, summaryId];
  assert.deepEqual(listEmails(db, { keyword: "rankneedle", limit: 10 }).results.map((row) => row.id), expected);
  assert.deepEqual(listEmails(db, { keyword: "rankneedle", limit: 10, forceLikeSearch: true }).results.map((row) => row.id), expected);

  db.prepare("UPDATE emails SET subject = 'rankneedle 同时命中主题' WHERE id = ?").run(senderId);
  const duplicateCheck = listEmails(db, { keyword: "rankneedle", limit: 10 });
  assert.equal(duplicateCheck.total, 5);
  assert.equal(duplicateCheck.results.filter((row) => row.id === senderId).length, 1);
  db.close();
});
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js
```

Expected: FAIL；当前实现不会返回附件摘要/附件名邮件，且默认 BM25/时间排序不会得到 `expected`。

- [ ] **Step 3: 在共享服务中生成三段候选 CTE**

在 `src/services/search-query.js` 删除旧 `SEARCHABLE_COLUMNS`，加入固定 CTE 包装器。保留基于同一 CTE 的 `predicate` 兼容字段，使尚未在本任务改造的 `listThreads()` 和 CLI 仍可正常工作并让本任务独立通过测试：

```js
const FTS_MIN_TOKEN_LENGTH = 3;
export const MAX_SEARCH_KEYWORD_LENGTH = 200;

function rankedSearchCtes(candidateSql) {
  return `
    email_search_candidates AS (
      ${candidateSql}
    ),
    email_search_ranked AS (
      SELECT
        email_id,
        match_priority,
        match_score,
        ROW_NUMBER() OVER (
          PARTITION BY email_id
          ORDER BY match_priority ASC, match_score ASC
        ) AS match_row
      FROM email_search_candidates
    ),
    email_search_matches AS (
      SELECT email_id, match_priority, match_score
      FROM email_search_ranked
      WHERE match_row = 1
    )
  `;
}

function searchPlanResult(mode, candidateSql, params, { alias, matchAlias }) {
  const emailIdSql = alias ? `${alias}.id` : "id";
  const ctes = rankedSearchCtes(candidateSql);
  return {
    mode,
    ctes,
    params,
    predicate: `${emailIdSql} IN (WITH ${ctes} SELECT email_id FROM email_search_matches)`,
    join: `JOIN email_search_matches ${matchAlias} ON ${matchAlias}.email_id = ${emailIdSql}`,
    leftJoin: `LEFT JOIN email_search_matches ${matchAlias} ON ${matchAlias}.email_id = ${emailIdSql}`,
    orderBy: `${matchAlias}.match_priority ASC, ${matchAlias}.match_score ASC`,
    prioritySql: `${matchAlias}.match_priority`,
    scoreSql: `${matchAlias}.match_score`,
  };
}
```

FTS 候选使用五个列限定分支，优先级必须是常量 1～5：

```js
const ftsCandidates = `
  SELECT rowid AS email_id, 1 AS match_priority, bm25(emails_fts) AS match_score
  FROM emails_fts WHERE sender MATCH ?
  UNION ALL
  SELECT rowid, 2, bm25(emails_fts)
  FROM emails_fts WHERE subject MATCH ?
  UNION ALL
  SELECT rowid, 3, bm25(emails_fts)
  FROM emails_fts WHERE body MATCH ?
  UNION ALL
  SELECT rowid, 4, bm25(emails_fts)
  FROM emails_fts WHERE attachment_names MATCH ?
  UNION ALL
  SELECT rowid, 5, bm25(emails_fts)
  FROM emails_fts WHERE attachment_summaries MATCH ?
`;
```

LIKE 候选直接查询事实表并保持相同分级：

```js
const likeCandidates = `
  SELECT id AS email_id, 1 AS match_priority, 0.0 AS match_score
  FROM emails
  WHERE from_name LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\'
  UNION ALL
  SELECT id, 2, 0.0 FROM emails WHERE subject LIKE ? ESCAPE '\\'
  UNION ALL
  SELECT id, 3, 0.0 FROM emails WHERE text_body LIKE ? ESCAPE '\\'
  UNION ALL
  SELECT email_id, 4, 0.0 FROM attachments WHERE filename LIKE ? ESCAPE '\\'
  UNION ALL
  SELECT email_id, 5, 0.0 FROM attachments WHERE content_summary LIKE ? ESCAPE '\\'
`;
```

- [ ] **Step 4: 完成 `buildKeywordSearchPlan()` 的稳定返回契约**

用以下函数替换旧实现；`ftsQuery` 仍使用 JSON 字符串化 token，避免把用户标点解释成 FTS 操作符：

```js
export function buildKeywordSearchPlan(
  db,
  keyword,
  { alias = "e", matchAlias = "email_search_match", forceLike = false } = {},
) {
  const sanitized = keyword.replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
  const tokens = sanitized.split(/\s+/).filter(Boolean);
  const canUseFts = !forceLike
    && tokens.length > 0
    && tokens.every((token) => Array.from(token).length >= FTS_MIN_TOKEN_LENGTH)
    && isSearchIndexReady(db);

  if (canUseFts) {
    const ftsQuery = tokens.map((token) => JSON.stringify(token)).join(" AND ");
    try {
      db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH ? LIMIT 1").get(ftsQuery);
      return searchPlanResult("fts", ftsCandidates, Array(5).fill(ftsQuery), { alias, matchAlias });
    } catch {
      // Fall through to the parameterized LIKE plan.
    }
  }

  const pattern = `%${escapeLikePattern(keyword)}%`;
  return searchPlanResult("like", likeCandidates, Array(6).fill(pattern), { alias, matchAlias });
}
```

- [ ] **Step 5: 让 `listEmails()` 使用 CTE 参数、JOIN 和严格顺序**

在 `src/webui/services/email-query.js` 的 `listEmails()` 中：

1. 保留业务筛选参数为 `filterParams`；关键词存在时不再向 WHERE 添加 predicate。
2. 将 `searchPlan.ctes` 放在 SQL 最前面的 `WITH`。
3. 把 `searchPlan.params` 放在所有 WHERE 参数之前，因为 CTE 占位符先出现在 SQL 中。
4. 逐封搜索顺序使用 `searchPlan.orderBy`，再追加日期和 ID。

核心形态固定为：

```js
const clauses = [];
const filterParams = [];
const keyword = normalizeSearchKeyword(filters.keyword);
const searchPlan = keyword
  ? buildKeywordSearchPlan(db, keyword, { forceLike: filters.forceLikeSearch === true })
  : null;
const searchWith = searchPlan ? `WITH ${searchPlan.ctes}` : "";
const searchJoin = searchPlan?.join ?? "";
let orderBy = searchPlan
  ? `ORDER BY ${searchPlan.orderBy}, e.date DESC, e.id DESC`
  : "ORDER BY e.date DESC, e.id DESC";
```

完成方向、级别、已读、附件、待办、回复、日期和 triage 等所有业务筛选并生成 `where` 后，再创建参数数组，避免过早复制仍为空的 `filterParams`：

```js
const queryParams = [...(searchPlan?.params ?? []), ...filterParams];
```

把 `searchWith` 同时加到 count SQL 和 select SQL；执行改为：

```js
total = db.prepare(countSql).get(...queryParams).cnt;
rawResults = db.prepare(selectSql).all(...queryParams, limit, offset);
```

关注度排序保持：`attentionOrder` 在前，随后 `searchPlan.orderBy`、日期、ID。保留现有 FTS 执行期异常时递归一次 `{ forceLikeSearch: true }` 的 failover。

- [ ] **Step 6: 运行 GREEN 并提交逐封搜索增量**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js
```

Expected: PASS；五封邮件在 FTS 与强制 LIKE 下都严格按 1～5 返回，重复命中不重复行。

```bash
git add src/services/search-query.js src/webui/services/email-query.js test/webui-fts-search.test.js
git diff --staged --check
git commit -m "feat: rank email keyword matches by field priority"
```

---

### Task 3: 在保留完整会话聚合的前提下按最佳匹配排序

**Files:**

- Modify: `src/webui/services/email-query.js:515-634`
- Test: `test/webui-fts-search.test.js:27-199`

**Interfaces:**

- Consumes: Task 2 的 `buildKeywordSearchPlan()`，使用其 `ctes`、`params`、`leftJoin`、`prioritySql` 和 `scoreSql`。
- Produces: `listThreads(db, filters)` 返回结构不变；搜索时每个线程增加内部排序值 `match_priority/match_score`，不从 HTTP 契约额外暴露字段。
- Preserves: 线程摘要必须聚合该线程所有邮件，而不是只聚合命中关键词的邮件。

- [ ] **Step 1: 写出“旧邮件命中但完整线程仍保留”的失败测试**

在 `test/webui-fts-search.test.js` 加入：

```js
it("ranks threads by their best matching message without dropping nonmatching messages", (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  if (!prepareReadySearchIndex(db, t)) {
    db.close();
    return;
  }

  const senderMatchId = Number(db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
    VALUES ('旧邮件', 'threadneedle 发件人', 'sender@example.com', '2026-08-27T09:00:00+08:00', '普通正文', 'inbound', '<sender-thread>')
  `).run().lastInsertRowid);
  db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
    VALUES ('最新但不命中', '普通发件人', 'sender@example.com', '2026-08-28T09:00:00+08:00', '普通正文', 'inbound', '<sender-thread>')
  `).run();

  const summaryMatchId = Number(db.prepare(`
    INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction, thread_id)
    VALUES ('摘要邮件', '普通发件人', 'sender@example.com', '2026-08-28T12:00:00+08:00', '普通正文', 'inbound', '<summary-thread>')
  `).run().lastInsertRowid);
  db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'threadneedle 附件摘要')")
    .run(summaryMatchId);

  const result = listThreads(db, { keyword: "threadneedle", direction: "inbound", limit: 10 });
  assert.equal(result.total, 2);
  assert.deepEqual(result.results.map((row) => row.thread_id), ["<sender-thread>", "<summary-thread>"]);
  assert.equal(result.results[0].message_count, 2);
  assert.equal(result.results[0].anchor_email_id === senderMatchId, false);
  db.close();
});
```

- [ ] **Step 2: 运行聚焦测试并确认 RED**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js
```

Expected: FAIL；旧 `listThreads()` 依赖旧 predicate，无法消费 Task 2 的 CTE 契约或不能按线程最佳字段等级排序。

- [ ] **Step 3: 在 base CTE 左连接匹配结果并保持全线程行集**

在 `listThreads()` 开头创建：

```js
const keyword = normalizeSearchKeyword(filters.keyword);
const searchPlan = keyword ? buildKeywordSearchPlan(db, keyword) : null;
const searchCtes = searchPlan ? `${searchPlan.ctes},` : "";
const searchParams = searchPlan?.params ?? [];
```

`base` CTE 保留全部邮件，只新增：

```sql
email_search_match.match_priority,
email_search_match.match_score
```

并在 `FROM emails e` 后插入 `searchPlan?.leftJoin ?? ""`。有关键词时，qualified 的 HAVING 追加：

```sql
SUM(CASE WHEN match_priority IS NOT NULL THEN 1 ELSE 0 END) > 0
```

不要把搜索匹配写入 base 的 WHERE，否则最新未命中邮件会从 `message_count`、参与人和 anchor 计算中消失。

- [ ] **Step 4: 为每个线程选择唯一最佳匹配并接入排序**

在 `qualified` 后、`ranked` 前加入仅在有搜索词时启用的 CTE。用三个条件片段保证无关键词 SQL 不引用不存在的 CTE：

```js
const threadMatchCtes = searchPlan ? `
  , thread_match_ranked AS (
      SELECT
        thread_key,
        match_priority,
        match_score,
        ROW_NUMBER() OVER (
          PARTITION BY thread_key
          ORDER BY match_priority ASC, match_score ASC
        ) AS match_row
      FROM base
      WHERE match_priority IS NOT NULL
    ),
    thread_matches AS (
      SELECT thread_key, match_priority, match_score
      FROM thread_match_ranked
      WHERE match_row = 1
    )
` : "";
const threadMatchJoin = searchPlan
  ? "JOIN thread_matches ON thread_matches.thread_key = ranked.thread_key"
  : "";
const threadMatchSelect = searchPlan
  ? ", MAX(thread_matches.match_priority) AS match_priority, MAX(thread_matches.match_score) AS match_score"
  : "";
```

page SQL 的 CTE 开头固定写成 `WITH ${baseSql}${threadMatchCtes}, ranked AS (...)`，从而把 `threadMatchCtes` 放在 `qualified` 与 `ranked` 之间；在 `summaries` 的选择列表插入 `threadMatchSelect`，并在 `FROM ranked` 后插入 `threadMatchJoin`。搜索时等价输出：

```sql
MAX(thread_matches.match_priority) AS match_priority,
MAX(thread_matches.match_score) AS match_score
```

无关键词时不生成上述 CTE 和字段。最终排序固定为：

```js
const relevanceOrder = searchPlan ? "match_priority ASC, match_score ASC, " : "";
const orderSql = filters.sort === "attention"
  ? `CASE highest_level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END DESC, unread_count DESC, pending_action_count DESC, ${relevanceOrder}latest_date DESC, anchor_email_id DESC`
  : `${relevanceOrder}latest_date DESC, anchor_email_id DESC`;
```

CTE 参数顺序使用：

```js
const queryParams = [...searchParams, ...qualificationParams];
```

count 与 page 两条 SQL 都用 `queryParams`。

`match_priority` 与 `match_score` 只用于 SQL 排序，不得进入现有 HTTP DTO。`summaryRows` 完成排序后、进入现有结果映射前移除两个内部字段：

```js
if (searchPlan) {
  for (const row of summaryRows) {
    delete row.match_priority;
    delete row.match_score;
  }
}
```

- [ ] **Step 5: 运行 GREEN 与完整 WebUI 查询回归测试**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js test/webui-email-query.test.js
```

Expected: PASS；搜索线程按最佳字段等级排序，`message_count` 仍包含未命中的同线程邮件，无关键词线程顺序不变。

- [ ] **Step 6: 提交会话搜索增量**

```bash
git add src/webui/services/email-query.js test/webui-fts-search.test.js
git diff --staged --check
git commit -m "feat: rank complete mail threads by best search match"
```

---

### Task 4: 让 CLI 搜索复用同一候选集合与排序

**Files:**

- Modify: `scripts/pipeline/query-emails.js:19-139`
- Test: `test/query-emails-search.test.js:1-46`

**Interfaces:**

- Consumes: Task 2 的 `buildKeywordSearchPlan()` 返回契约。
- Produces: `buildWhere(opts)` 返回 `{ where, params, searchPlan }`；`params` 只包含非关键词过滤器参数。
- Preserves: CLI JSON 结构 `{ count, results }`、所有现有过滤器和 `--include-body`。

- [ ] **Step 1: 把 CLI 测试扩展为五级覆盖与排序**

用以下主体替换 `test/query-emails-search.test.js` 中当前单邮件夹具；保留临时 `ZYMAIL_HOME` 的 try/finally 清理：

```js
const db = createDatabase(dbPath);
initSchema(db);
const insertEmail = ({ subject, fromName, body, date }) => Number(db.prepare(`
  INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
  VALUES (?, ?, 'sender@example.com', ?, ?, 'inbound')
`).run(subject, fromName, date, body).lastInsertRowid);

const summaryId = insertEmail({ subject: "摘要", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T13:00:00+08:00" });
const filenameId = insertEmail({ subject: "附件", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T12:00:00+08:00" });
const bodyId = insertEmail({ subject: "正文", fromName: "普通发件人", body: "clirankneedle 正文", date: "2026-08-28T11:00:00+08:00" });
const subjectId = insertEmail({ subject: "clirankneedle 主题", fromName: "普通发件人", body: "普通正文", date: "2026-08-28T10:00:00+08:00" });
const senderId = insertEmail({ subject: "发件人", fromName: "clirankneedle 发件人", body: "普通正文", date: "2026-08-28T09:00:00+08:00" });
db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, '普通.pdf', 'clirankneedle 摘要')").run(summaryId);
db.prepare("INSERT INTO attachments(email_id, filename, content_summary) VALUES (?, 'clirankneedle.pdf', '普通摘要')").run(filenameId);

if (createSearchIndexSchema(db)) {
  assert.equal(rebuildEmailsFts(db), true);
  setSearchIndexStatus(db, "ready");
}
db.close();

const result = spawnSync(process.execPath, [
  join(process.cwd(), "scripts", "pipeline", "query-emails.js"),
  "search",
  "--keyword",
  "clirankneedle",
], {
  cwd: process.cwd(),
  env: { ...process.env, ZYMAIL_HOME: home },
  encoding: "utf8",
});
assert.equal(result.status, 0, result.stderr);
const json = JSON.parse(result.stdout);
assert.equal(json.count, 5);
assert.deepEqual(json.results.map((row) => row.id), [senderId, subjectId, bodyId, filenameId, summaryId]);
```

- [ ] **Step 2: 运行 CLI 测试并确认 RED**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/query-emails-search.test.js
```

Expected: FAIL；当前 `cmdSearch()` 未加入搜索 CTE/JOIN，且固定按日期倒序。

- [ ] **Step 3: 把关键词计划从 WHERE 参数中分离**

把 `buildWhere()` 的关键词部分改为：

```js
function buildWhere(opts) {
  const conds = [];
  const params = [];
  const keyword = normalizeSearchKeyword(opts.keyword);
  const searchPlan = keyword ? buildKeywordSearchPlan(db, keyword, { alias: "e" }) : null;

  if (opts.from) {
    const pattern = `%${escapeLikePattern(opts.from)}%`;
    conds.push("(e.from_addr LIKE ? ESCAPE '\\' OR e.from_name LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (opts.to) {
    const pattern = `%${escapeLikePattern(opts.to)}%`;
    conds.push("(e.to_addr LIKE ? ESCAPE '\\' OR e.to_list LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (opts.since) { conds.push("e.date >= ?"); params.push(opts.since); }
  if (opts.until) { conds.push("e.date < date(?, '+1 day')"); params.push(opts.until); }
  if (opts.level) { conds.push("c.level = ?"); params.push(opts.level.toUpperCase()); }
  if (opts.hasAction) {
    conds.push("EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')");
  }
  if (opts.direction) { conds.push("e.direction = ?"); params.push(opts.direction.toLowerCase()); }
  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params, searchPlan };
}
```

- [ ] **Step 4: 在 `cmdSearch()` 组合 CTE、JOIN 和参数顺序**

固定使用：

```js
const { where, params, searchPlan } = buildWhere(opts);
const searchWith = searchPlan ? `WITH ${searchPlan.ctes}` : "";
const searchJoin = searchPlan?.join ?? "";
const orderBy = searchPlan
  ? `${searchPlan.orderBy}, e.date DESC, e.id DESC`
  : "e.date DESC, e.id DESC";
const queryParams = [...(searchPlan?.params ?? []), ...params, opts.limit];
```

SQL 形态改为：

```sql
${searchWith}
SELECT e.id, e.message_id, e.subject, e.from_addr, e.from_name,
       e.to_addr, e.date, e.thread_id, e.has_attachment, e.direction,
       c.level,
       (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS action_count
       ${bodyCol}
FROM emails e
${searchJoin}
LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
${where}
ORDER BY ${orderBy}
LIMIT ?
```

执行使用 `.all(...queryParams)`。把文件头 `--keyword` 说明改为“搜索发件人/主题/正文/附件名/500 字附件摘要，按该顺序排序”。

- [ ] **Step 5: 运行 CLI 与共享搜索回归测试**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/query-emails-search.test.js test/webui-fts-search.test.js
```

Expected: PASS；CLI 五级顺序与 WebUI 相同，现有历史索引与短关键词测试继续通过。

- [ ] **Step 6: 提交 CLI 一致性增量**

```bash
git add scripts/pipeline/query-emails.js test/query-emails-search.test.js
git diff --staged --check
git commit -m "feat: share ranked email search with the CLI"
```

---

### Task 5: 更新用户文档并执行完整门禁

**Files:**

- Modify: `docs/USER_GUIDE.md:349-385`
- Modify: `docs/PRODUCT_GUIDE.md:266-293`
- Modify: `CHANGELOG.md:5-7`
- Verify: all files changed by Tasks 1-4

**Interfaces:**

- Consumes: Tasks 1-4 的最终用户可见行为。
- Produces: 用户可执行的索引升级说明与准确的 500 字附件摘要边界。

- [ ] **Step 1: 更新用户指南的搜索语义**

在 `docs/USER_GUIDE.md` 的“搜索索引与历史数据”段落加入以下内容：

```markdown
关键词会搜索并严格按以下字段优先级排序：**发件人 → 主题 → 正文 → 附件名称 → 已解析附件摘要**。同一封邮件命中多个字段时只采用最高优先级；同等级再按相关性和邮件时间排序。附件内容仅使用数据库中已有的前 500 字 `content_summary`，不会为搜索额外保存附件全文；未解析附件仍可通过文件名命中。收件人搜索请使用显式 `--to` 过滤。

搜索索引 v2 会聚合附件名称与 500 字摘要。由旧版本升级后，索引未重建期间会自动使用 LIKE；运行 `zy-mail search-index rebuild` 后恢复 FTS5 加速。
```

- [ ] **Step 2: 修正产品指南和 Unreleased 记录**

把 `docs/PRODUCT_GUIDE.md` 的“附件深度摘要”效果改为：

```markdown
防止大文件撑爆本地数据库，同时支持按附件名称和已解析的前 500 字检索
```

把 `zy-mail query search` 的说明改为：

```markdown
支持发件人、主题、正文、附件名称和 500 字附件摘要检索，并按字段优先级排序
```

在 `CHANGELOG.md` 的 `## Unreleased` 下加入：

```markdown
### ✨ 新增

- 邮件关键词搜索新增附件名称与已解析附件摘要，并统一按“发件人 → 主题 → 正文 → 附件名称 → 500 字附件摘要”排序；WebUI 逐封邮件、会话和 CLI 共用同一规则，FTS 不可用时自动降级到参数化 LIKE。
```

- [ ] **Step 3: 运行聚焦后端测试**

Run:

```bash
node --test --test-concurrency=1 --experimental-test-module-mocks test/webui-fts-search.test.js test/webui-email-query.test.js test/query-emails-search.test.js test/webui-mail-routes.test.js test/webui-status.test.js
```

Expected: PASS，0 failures，且没有因实现错误新增 skip。

- [ ] **Step 4: 运行完整项目门禁**

Run:

```bash
make check
```

Expected: exit 0；Node tests、WebUI tests/build、import checks、Skill validation、文档构建和发布前验证全部通过。

- [ ] **Step 5: 检查差异、秘密和范围**

Run:

```bash
git diff --check
git status --short
git diff -- src/db/index.js src/services/search-query.js src/webui/services/email-query.js scripts/pipeline/query-emails.js test/webui-fts-search.test.js test/query-emails-search.test.js docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md CHANGELOG.md
```

Expected: 只有计划列出的实现、测试与文档文件；没有凭据、生成产物、版本号变更或附件解析/抓取代码改动。

- [ ] **Step 6: 提交文档增量**

```bash
git add docs/USER_GUIDE.md docs/PRODUCT_GUIDE.md CHANGELOG.md
git diff --staged --check
git commit -m "docs: explain ranked attachment-aware email search"
```

- [ ] **Step 7: 最终复核提交序列和干净工作区**

Run:

```bash
git log --oneline -5
git status --short
```

Expected: 最新四个实现提交分别对应索引、逐封排序、会话排序、CLI，最后一个文档提交独立；工作区无未提交文件。
