---
title: "周/月邮件摘要"
date: 2026-06-17
status: draft
roadmap: P3
---

# 周/月邮件摘要

## 目标

为已积累的邮件数据库提供周期性回顾能力，自动生成周报/月报级别的结构化摘要，写入 Obsidian 供 Agent 加工或直接部署。

**核心原则**：只读不写。脚本不触碰邮件状态（不标记已读、不归档、不发飞书）。Agent 可基于 JSON briefing 重新阐述后再 deploy。

## 数据流

```
DB (emails + classifications + action_items + attachments)
   │  digest-summary.js (read-only)
   ▼
data/digest-briefing.json     ← 结构化 JSON，供 Agent 二次加工
   │  (默认同时生成)
   ▼
data/obsidian-output/<period>.md  ← 可直接部署，也可 Agent 深度加工后覆盖
```

## 分析维度

| 维度 | 数据源 | 产出 |
|------|--------|------|
| 总量统计 | emails + classifications | 总数、P0/P1/P2分布、已发送数 |
| 每日趋势 | emails + by-day GROUP BY | 每日邮件量趋势表 |
| 高频发件人 | emails GROUP BY from_addr | TOP 10 发件人（总数/P0/P1/最近活跃） |
| P0 焦点 | emails + level=P0 | 高优先级邮件列表（含待办计数） |
| P1 关注 | emails + level=P1 | 关注邮件列表 |
| 活跃线程 | emails GROUP BY thread_id | 多邮件线程及其时间跨度 |
| 待办闭环 | action_items JOIN emails | 已完成/待处理/逾期/跳过统计 |

## 命令

```bash
zy-mail digest              # 默认近 7 天
zy-mail digest --week       # 显式周报
zy-mail digest --month      # 月报
zy-mail digest --since YYYY-MM-DD --until YYYY-MM-DD  # 自定义区间
zy-mail digest --json-only  # 仅生成 JSON，不生成 .md
```

## 产出文件

| 文件 | 格式 | 用途 |
|------|------|------|
| `data/digest-briefing.json` | JSON | 结构化数据，供 Agent 分析使用 |
| `data/obsidian-output/<period>.md` | Markdown | 可直接 `deploy` 到 vault |

## Agent 建议工作流

```
机械脚本 (digest-summary)
   │  digest-briefing.json
   ▼
Agent 读 JSON → 深度加工（语义主题、跨邮件关联、趋势判断）
   │  覆盖 obsidian-output/<period>.md
   ▼
zy-mail deploy → vault 3-Resources/邮件/
```

## 验收标准

- [ ] `zy-mail digest` 产出有效的 `digest-briefing.json`
- [ ] `--week` 和 `--month` 输出正确的日期范围
- [ ] 包含 P0/P1 亮点、高频发件人、每日趋势
- [ ] 待办闭环统计（完成率、逾期数）正确
- [ ] `--json-only` 不写 .md 文件
- [ ] 空周期时优雅退出（告知用户无数据）
- [ ] 所有查询隔离，不修改 DB 状态

## 技术实现

- `scripts/pipeline/digest-summary.js` — 纯只读脚本
- 复用 `query-emails.js` 的 SQL JOIN 模式（`LEVEL_SUB` 子查询保持分类一致性）
- 日期范围用 `cstDateStr()` 生成当前 CST 日期，`previousDate()` 做日历偏移
- Markdown 渲染无外部依赖，直接字符串拼接
- YAML frontmatter 与 `email-digest.md` 模板对齐 (tags 含 `邮件` + `周报`)
