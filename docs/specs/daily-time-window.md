---
title: "日报时间窗口定义与增量机制"
date: 2026-06-12
status: draft
issues: [ISS-003, ISS-004, ISS-005]
---

# 日报时间窗口定义与增量机制

## 现状

Daily 管道不是严格的"最近 24h 增量"，而是两个独立数据源的合并：

| 数据源 | 时间窗口 | 去重方式 | 标记已读 |
|--------|----------|----------|----------|
| fetch-unread | 无（全量未读） | message_id upsert | 标记已读 |
| patrol 合并 | date >= previousDate(today) | fetchedIds 集合去重 + archived_at IS NULL | 不标记 |

合并后由 `buildBriefing()` 按 `date` 字段分组，Agent 只分析当天日期的邮件。

## 目标设计

Daily 应该精确分析"昨天 08:00 ~ 今天 08:00"（或上一个 daily 运行时间 ~ 本次运行时间）的增量邮件。

### 方案 A：基于 last_daily_run 时间戳

在 `data/` 下维护 `daily-state.json`，记录上次成功 deploy 的时间戳：

```json
{
  "last_daily_run": "2026-06-11T08:00:00+08:00",
  "last_daily_date": "2026-06-11"
}
```

合并查询改为：

```sql
WHERE date >= ?
  AND archived_at IS NULL
```

参数使用 `last_daily_run` 而非 `previousDate(today)`。

**优点**: 精确的增量窗口，不受日历边界影响
**缺点**: 需要处理首次运行和 state 文件损坏的边界情况

### 方案 B：统一时间戳格式

在入库时将所有时间戳归一化为 CST 格式：

```javascript
function normalizeDate(isoStr) {
  const d = new Date(isoStr);
  const cstMs = d.getTime() + 8 * 3600000;
  return new Date(cstMs).toISOString().replace('Z', '+08:00');
}
```

**优点**: 消除格式混用的根因，SQL 字符串比较可靠
**缺点**: 需要回填历史数据

### 方案 C（最小改动，推荐）

1. 保持 `previousDate()` 不变（已验证正确）
2. patrol 合并查询增加 JS 层面的 CST 日期过滤（利用 `cstDateFromTimestamp()`）
3. `fetch-unread.js` 不改（全量未读 + 标记已读的模型足够用）

```javascript
// run-all.js 中 patrol 合并后，JS 层过滤
patrolEmails = patrolEmails.filter(r => {
  const cstDate = cstDateFromTimestamp(r.date);
  return cstDate >= yesterdayCST;
});
```

## 决策

建议先实施方案 C，监控一周。如果边界邮件仍有问题，再升级到方案 B。
