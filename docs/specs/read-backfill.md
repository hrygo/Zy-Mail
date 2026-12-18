---
title: "已读邮件回补"
date: 2026-06-09
status: implemented
---

# P2-9: 已读邮件回补

## 问题

用户在非巡逻时段（早 9 点前、晚 8 点后、周末）手动读了邮件并标记已读。这些邮件在下次巡逻和日报中都不会被抓取（webmail 只下载未读），导致知识归档缺口。

当前缓解：patrol 在工作日 09-20 点运行，会入库未读邮件。但非工作时段的已读邮件永远丢失。

## 方案

添加「已读回补」模式：从 webmail 收件箱全量视图中，按日期范围下载邮件（不区分已读/未读），与 DB 中已有邮件按 message_id 去重后入库。

这不是定时任务，而是**按需执行**的手动操作，用户发现遗漏时触发。

## 接口设计

### 新脚本：`scripts/pipeline/backfill-read.js`

```bash
# 回补昨天的已读邮件
node scripts/pipeline/backfill-read.js --since 2026-06-08 --until 2026-06-09

# 回补过去 3 天
node scripts/pipeline/backfill-read.js --days 3

# dry run（不标记已读，不下载，仅报告数量）
node scripts/pipeline/backfill-read.js --days 1 --dry-run
```

### 流程

1. 登录 webmail
2. 切到收件箱全量视图（不是未读视图）
3. 按日期过滤，逐页下载 .eml
4. 解析所有邮件，与 DB 按 message_id 去重
5. 仅入库 DB 中不存在的邮件（`source='backfill'`）
6. **不标记已读**（已经是已读了）
7. 输出统计：新增 N 封，跳过 M 封（已存在）

### run-all.js 集成

回补入库后，这些邮件的 `archived_at` 为 NULL、`source='backfill'`。
下次日报的 `run-all.js` 会自动将它们合并到 briefing 中（已有 patrol 邮件合并逻辑）。

### DB 变更

无需 schema 变更。`source` 字段新增值 `'backfill'`，用于区分来源。

## 验收标准

1. `backfill-read.js --days 1` 正确下载并入库昨天的已读邮件
2. 与 DB 中已有邮件按 message_id 去重，无重复入库
3. 回补邮件在下次日报中被合并到 briefing 并归档到 Obsidian
4. dry-run 模式仅报告数量，不下载不写入
5. npm script: `npm run backfill-read -- --days 1`
