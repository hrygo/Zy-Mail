---
title: "归档清理机制优化"
date: 2026-06-12
status: implemented
issues: [ISS-001]
---

# 归档清理机制优化

## 背景

原始归档逻辑仅归档"昨天+今天"的邮件，导致 INIT/backfill 抓入的历史邮件永久堆积。

## 方案

### 已实施

移除 `run-all.js` 中归档 SQL 的 `date >= ?` 条件：

```sql
-- 修改前
UPDATE emails SET archived_at = ?
WHERE archived_at IS NULL
  AND date >= ?
  AND source IN ('fetch', 'patrol', 'backfill')

-- 修改后
UPDATE emails SET archived_at = ?
WHERE archived_at IS NULL
  AND source IN ('fetch', 'patrol', 'backfill')
```

### 后续优化（可选）

1. **按批次归档**: 仅归档本次 briefing 中实际出现的邮件（通过 message_id 列表），而非全量扫描
2. **sent 邮件归档**: 将 `sent` 类型纳入归档范围，或增加独立清理逻辑
3. **定期真空**: 归档后执行 `VACUUM` 回收 SQLite 空间

## 影响评估

- 归档操作本身是 `UPDATE SET archived_at = ?`，不删除数据，可逆
- 已归档邮件仍可通过 `zy-mail query` 查询
- `patrol` 合并查询用 `archived_at IS NULL` 过滤，归档后的邮件不会重复纳入
