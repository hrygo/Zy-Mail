---
title: "截止日期追踪与提醒"
date: 2026-06-08
status: implemented
---

# P0-1: 截止日期追踪与提醒

## 问题

邮件中包含的截止日期（deadline）散落在正文中，无结构化提取。已有 `action_items` 表（含 `deadline`, `status` 字段），但始终为空（0 rows）。用户已因此错过截止日期。

## 目标

1. Agent 在分析邮件时自动提取结构化 action_items（含截止日期）
2. 截止日期临近时（当日/次日）在巡逻卡片中显式提醒
3. 日报中按截止日期排序，紧急事项前置

## 数据流

```
Agent Phase 2 分析
  │
  ├── 提取 action_items（description + deadline）
  │
  └── 写入 data/action-items.json
        │
        ▼
run-all.js --deploy
  │
  ├── upsert_action_items.js → INSERT/UPDATE action_items 表
  │     - 匹配规则：email_id + description 前 50 字符模糊匹配
  │     - deadline 标准化为 YYYY-MM-DD
  │     - status: pending → 首次插入；done/skipped → Agent 标记
  │
  └── feishu-card.js 读取 pending + deadline ≤ D+2 的 action_items
        │
        ▼
  飞书卡片「⚠️ 临近截止」区域（P0 邮件之前）
```

## 接口设计

### Agent 输出格式

在 Obsidian .md 的 `## 需要你做的` 区域之外，Agent 额外产出 `data/action-items.json`：

```json
[
  {
    "message_id": "<CAEwZ...@example.com>",
    "items": [
      {
        "description": "准备微服务治理汇报材料",
        "deadline": "2026-06-10",
        "priority": "high",
        "context": "周二监管汇报，涉及服务注册发现、配置中心、网关"
      }
    ]
  }
]
```

### 新增脚本：`scripts/pipeline/upsert-action-items.js`

- 输入：`data/action-items.json`
- 行为：按 `message_id` 查 `emails.id`，upsert `action_items` 行
- SQL：
  ```sql
  INSERT INTO action_items (email_id, description, deadline, status)
  VALUES (?, ?, ?, 'pending')
  ON CONFLICT DO UPDATE SET
    deadline = excluded.deadline,
    updated_at = datetime('now')
  ```

  注：需为 action_items 添加 UNIQUE 约束 `(email_id, description)` 防止重复。

### feishu-card.js 增强

- 启动时查 DB：
  ```sql
  SELECT ai.*, e.subject, e.date
  FROM action_items ai
  JOIN emails e ON e.id = ai.email_id
  WHERE ai.status = 'pending'
    AND ai.deadline IS NOT NULL
    AND ai.deadline <= date('now', '+2 days')
  ORDER BY ai.deadline ASC
  ```
- 在卡片中插入「⚠️ 临近截止」区域（stats bar 之后、P0 邮件之前）
- 格式：`🔴 截止明天 — 准备微服务治理汇报材料`

### DB Schema 变更

```sql
-- 添加唯一约束（防止重复 upsert）
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_uniq
  ON action_items(email_id, substr(description, 1, 50));
```

## 验收标准

1. Agent 分析 P0/P1 邮件时，产出 `data/action-items.json`
2. `upsert-action-items.js` 正确写入 DB，无重复行
3. 飞书日报卡片中显示「⚠️ 临近截止」区域（当存在 D+2 内的 deadline）
4. 巡逻卡片也显示临近截止的 action_items
5. 手动标记 `status = 'done'` 后，该条目从提醒中消失

## 实施步骤

1. 修改 Agent prompt（在 AGENTS.md 或 briefing guidance 中），要求输出 `action-items.json`
2. 创建 `scripts/pipeline/upsert-action-items.js`
3. 修改 `run-all.js` 在 deploy 阶段调用 upsert
4. 修改 `feishu-card.js` 查询并展示临近 deadline
5. 修改巡逻卡片的 Agent 指引，要求展示 deadline 提醒
6. 端到端测试：用一封含截止日期的邮件验证完整流程
