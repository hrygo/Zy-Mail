---
title: "is_read 状态同步"
date: 2026-06-25
status: implemented
---

# is_read 状态同步与本地阅读状态（ISS-010）

## 问题

`emails.is_read` 与服务器永久脱节。DB 实测 564 封 inbound 邮件中 527 封 `is_read=0`，而服务器 `getFolderStats().unreadMessageCount` 为 0。来源分布：

| source | is_read=0 |
|--------|-----------|
| fetch  | 457（87%）|
| patrol | 70       |

三层根因：

1. **fetch 标记已读不回写 DB（主因）** — `fetch-unread.js:223-228` 调 `updateMessageInfos(read=true)` 后，DB 的 `is_read` 仍停在 INSERT 时的 0。fetch 流程自身制造脱节。
2. **ON CONFLICT 不回写 is_read** — `fetch-unread.js:142-149` 与 `mail-patrol.js:121-128` 的 upsert SET 列表均缺 `is_read = excluded.is_read`，重抓也不刷新。
3. **历史上无反向同步** — 旧版本全仓库无 `UPDATE emails SET is_read`，历史陈旧数据无法自愈。

详见 `issues/2026-06-25/010-is-read-state-diverges-from-server.md`。

## 设计原则

- 未被用户在 WebUI 明确操作的 `is_read` 是**服务器快照、本地缓存**；任何抓取路径都可刷新它。
- WebUI 的阅读操作是**本地权威状态**：写入 SQLite，不调用 Coremail；一旦设置
  `local_read_override=1`，后续抓取或显式服务器状态修复不得覆盖该本地选择。
- 不破坏 daily/patrol 既定分工：fetch 继续「抓未读 → 标记已读」，patrol 继续 48h 窗口全量兜底。
- 所有 emails upsert 走单一 DB 入口，ON CONFLICT SET 列表只有一份真相源。

## 改动

### 1. `src/db/index.js` — 暴露 `upsertEmail()` helper

集中 emails 的 INSERT + ON CONFLICT 逻辑。SET 列表包含 `is_read = excluded.is_read`。

函数签名：

```javascript
/**
 * Upsert 一封邮件。ON CONFLICT(message_id) 时合并服务器快照字段，并尊重本地阅读覆盖。
 * @param {DatabaseSync} db
 * @param {object} record - 见下方字段表
 */
export function prepareUpsertEmail(db) { ... }
```

record 字段（两 pipeline 共用）：

| 字段 | 说明 |
|------|------|
| message_id, api_mid, subject, from_addr, from_name | 标识与发件人 |
| to_addr, cc_addr, to_list, cc_list | 收件人（字符串 + JSON 数组）|
| date, text_body, html_body | 时间与正文 |
| in_reply_to, references_hdr, thread_id | 线程 |
| is_read, has_attachment | 服务器快照 flag；WebUI 操作后 `is_read` 由本地选择保持 |
| source | 'fetch' / 'patrol' / 'backfill' |
| fetched_via | 'api' / 'eml' |
| direction | 'inbound' / 'outbound' |
| batch_id | 本次抓取批次 |

ON CONFLICT SET 策略：

- **刷新**（未被本地覆盖）：`is_read` 按服务器快照单调合并；`local_read_override=1` 时保留本地值
- **补充**（仅当本地为空）：`text_body` / `html_body` / `to_list` / `cc_list` / `api_mid` 用 `COALESCE(NULLIF(excluded.x, ''), emails.x)`
- **覆盖**：`batch_id = excluded.batch_id`, `fetched_via = excluded.fetched_via`
- **保留**：`source`（保留首次来源）、`direction`（`COALESCE(direction, excluded.direction)`）

### 2. `scripts/pipeline/fetch-unread.js` — 标记已读后回写 DB

改动点：

- 改用 `prepareUpsertEmail(db)` 替换内联 upsert（DRY）。
- 收集本次成功的 `messageIds`（在 `records` 构建时同步收集）。
- L223-228 标记已读循环中，记录**成功**的批次对应的 message_id。
- 全部批次完成后（或每批成功后），执行：

```javascript
// 标记已读成功的邮件，回写 DB（修复主因）
if (successfullyMarkedIds.length > 0) {
  const ph = successfullyMarkedIds.map(() => '?').join(',');
  db.prepare(`UPDATE emails SET is_read=1 WHERE message_id IN (${ph})`)
    .run(...successfullyMarkedIds);
}
```

- 部分批次失败时，仅回写成功批次，失败批次邮件保持 `is_read=0`（下次 fetch 兜底）。

### 3. `scripts/pipeline/mail-patrol.js` — 改用 helper

- 改用 `prepareUpsertEmail(db)` 替换内联 upsert。
- ON CONFLICT 自动包含 `is_read = excluded.is_read`（patrol 重抓已读邮件时刷新）。

### 4. 新增 `scripts/pipeline/sync-read-state.js`

一次性历史修复 + 按需同步。用 `listMessages`（已返回 `flags.read`），不依赖任何新 API。

流程：

1. `ApiSession.init()` + `getInboxFids()` 获取收件箱所有子分组 fid
2. 查 DB：筛选 `direction='inbound' AND is_read=0 AND local_read_override=0`（可选 `--days N` 限定）
3. 建 `api_mid → message_id` 映射（仅对未被本地覆盖的未读邮件）
4. 逐 fid `listMessages({ fid, limit: 50 })` 分页遍历，匹配 `api_mid`，取 `flags.read`
5. 匹配到且 `flags.read=true` 的，`UPDATE emails SET is_read=1 WHERE message_id=?`
6. 输出统计：扫描 N 封，纠正 M 封，仍为未读 K 封

接口：

```bash
zy-mail sync-read-state              # 修复未被本地覆盖的 is_read=0 历史数据
zy-mail sync-read-state --days 30    # 仅扫描最近 30 天
zy-mail sync-read-state --dry-run    # 仅报告，不写 DB
```

匹配策略：`api_mid`（邮件在服务器的主键）是最稳的关联键。DB schema 里 `api_mid` 列存在（patrol 已写入），fetch 也写入（`msg.mid`）。对 `api_mid` 为 NULL 的记录跳过并报告。

### 5. WebUI 本地阅读状态

- `PATCH /api/emails/:id/read` 处理单封已读/未读；`PATCH /api/emails/read` 原子处理会话内多封邮件。
- 单封模式打开收件邮件后写入本地已读；会话模式打开后批量写入会话内收件邮件已读；时间轴展开尚未读取的邮件正文后也会写入本地已读。
- 写入成功后才通知列表、会话未读数和今日工作台；失败会回滚乐观 UI，并提供重试路径。
- 这些 WebUI 路径不调用 `ApiSession`、`updateMessageInfos` 或任何 Coremail 已读接口。
- `local_read_override` 不进入抓取 upsert 的 record 字段，由本地状态服务单独维护。

## 不改动

- fetch「只抓未读」语义（L55 短路 + L79 过滤）保持不变——这是设计行为，patrol 已兜底已读邮件。
- 不新增 `getMessageInfos` API（初版 issue 误列，该方法不存在）。
- 不把 sync-read-state 设为定时任务——历史数据修复后，步骤 1+2 已能维持增量同步，sync-read-state 仅作按需工具。

## 验收标准

1. `src/db/index.js` 导出 `prepareUpsertEmail`，`fetch-unread.js` 与 `mail-patrol.js` 均改用之，内联 upsert 移除。
2. `grep -n "ON CONFLICT" scripts/pipeline/{fetch-unread,mail-patrol}.js` 不再命中内联 SQL（已下沉到 helper）；helper 内的 ON CONFLICT 块在没有本地覆盖时合并 `is_read`。
3. 跑一次 `zy-mail fetch`（若有未读），入库邮件 `is_read=1`；跑一次 `zy-mail sync-read-state`，未被本地覆盖的 `is_read=0` 数量应与 `getFolderStats().unreadMessageCount` 一致。
4. `zy-mail sync-read-state --dry-run` 不写 DB，仅输出统计。
5. 现有测试（`npm test`）全绿，且新增针对 `prepareUpsertEmail` 的 ON CONFLICT 回写测试。
