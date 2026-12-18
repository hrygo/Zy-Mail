---
title: "巡逻卡片内容增强"
date: 2026-06-08
status: implemented
---

# P0-2: 巡逻卡片内容增强

## 问题

当前巡逻卡片信息过于简略：
- 全部标红（🔴），无优先级区分
- 仅显示标题和发件人，缺少正文摘要
- 用户无法从卡片直接判断哪些需要关注

实际效果（6月8日 12 封未读）：
```
🔴 某中心-同事A — 同事A
🔴 某监管事项-某日志平台 — 同事A
🔴 某转型项目周报(6.1-6.5) — 同事B
```

## 目标

1. 巡逻卡片使用规则分类（P0/P1/P2），不依赖 Agent
2. P0 邮件展示正文摘要（首句 + 关键信息）
3. P1 邮件展示主题 + 发件人
4. P2 邮件折叠（仅显示数量）
5. 卡片颜色反映最高优先级

## 数据流

```
mail-patrol.js → data/patrol-briefing.json
  │
  ├── 现有：仅 message_id / subject / from / text (1500 chars)
  │
  └── 增强：保留 classify() 规则预分类结果
        │
        ▼
Agent 读取 patrol-briefing.json
  │
  ├── P0：生成正文摘要（2-3 句）
  ├── P1：标注主题关键词
  └── P2：仅列表
        │
        ▼
data/patrol-card.json → 发送飞书卡片
```

## 接口设计

### patrol-briefing.json 增强

每封邮件增加 `level` 字段（来自 `classify()` 规则）：

```json
{
  "message_id": "...",
  "subject": "...",
  "from": "同事A <usera@example.com>",
  "to": "张三 <user@example.com>",
  "cc": "...",
  "date": "2026-06-08T09:59:12.000Z",
  "text": "...(1500 chars)...",
  "level": "P0",
  "has_attachment": true,
  "attachment_names": ["某评级报告.docx"]
}
```

### Agent 输出：`data/patrol-card.json`

Agent 读取 briefing 后，直接生成可发送的卡片 JSON：

```json
{
  "config": { "wide_screen_mode": true },
  "header": {
    "template": "orange",
    "title": { "content": "📬 邮件巡逻 12:00", "tag": "plain_text" },
    "subtitle": { "content": "12 封未读 · 🔴2 🟡3 ⚪7", "tag": "plain_text" }
  },
  "elements": [
    { "tag": "div", "text": { "content": "🔴2 🟡3 ⚪7 · 截至 12:00", "tag": "lark_md" } },
    { "tag": "hr" },
    { "tag": "div", "text": { "content": "**🔴 P0 需你处理 (2)**", "tag": "lark_md" } },
    { "tag": "div", "text": { "content": "🔴 **某整改报告** — 同事A\n　要求周二前提交微服务治理汇报材料，涉及服务注册发现、配置中心、网关。", "tag": "lark_md" } },
    { "tag": "hr" },
    { "tag": "div", "text": { "content": "**🟡 P1 关注 (3)**", "tag": "lark_md" } },
    { "tag": "div", "text": { "content": "🟡 **某转型项目周报** — 同事B\n　本周完成3个模型迭代，下周计划...", "tag": "lark_md" } },
    { "tag": "hr" },
    { "tag": "div", "text": { "content": "**⚪ 其他 (7封)**　同事A×2 · 同事B · 同事C · ...", "tag": "lark_md" } },
    { "tag": "hr" },
    { "tag": "note", "elements": [{ "tag": "plain_text", "content": "patrol · rule-classify · Agent摘要" }] }
  ]
}
```

### mail-patrol.js 改动

在生成 briefing 时，对每封邮件调用 `classify()`：

```js
import { classify } from "../../src/constants.js";

// ...在构建 briefing.emails 时：
level: classify({ to: e.to, cc: e.cc, from: e.from, subject: e.subject, text: e.text }),
```

### send-feishu.js 改动

当 `data/patrol-card.json` 存在时，直接发送（不再需要 feishu-card.js 处理巡逻模式）。现有 `feishu-card.js` 仅服务日报（从 obsidian-output .md 生成）。

## 验收标准

1. 巡逻卡片中 P0/P1/P2 用不同颜色区分（🔴🟡⚪）
2. P0 邮件展示正文摘要（非仅标题）
3. P2 邮件折叠为单行（数量 + 发件人列表）
4. 卡片 header 颜色反映最高优先级（P0→red/orange, P1→violet, P2→blue）
5. 12 封邮件的卡片总长度 ≤ 当前日报卡片的 80%（不刷屏）
6. `classify()` 规则复用 `src/constants.js`，无重复逻辑

## 实施步骤

1. 修改 `mail-patrol.js`：import classify，每封邮件添加 `level` 字段
2. 更新 AGENTS.md：明确巡逻 Agent 的职责（生成 `patrol-card.json` 而非仅通知）
3. Agent prompt 增强：P0 必须读正文、生成摘要；P1 标注关键词；P2 折叠
4. 修改 `send-feishu.js`：支持发送 `patrol-card.json`
5. 端到端测试：模拟 12 封邮件的 briefing，验证卡片输出
