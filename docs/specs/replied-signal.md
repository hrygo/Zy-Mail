---
title: "发件箱同等同步与已回复信号"
date: 2026-06-30
status: draft
issues: [ISS-011]
---

# 发件箱同等同步与已回复信号（ISS-011）

## 定位

**发件箱与收件箱是同等级别的重要数据，同等同步入库。**

| 维度 | 收件箱（inbound） | 发件箱（outbound） |
|------|------------------|-------------------|
| 入库同步 | ✅ 自动化抓取 | ✅ 自动化抓取（**本次新增**） |
| DB 字段完整性 | to/cc/body/附件/线程头 | 同上（已对等） |
| 日报内容解读 | ✅ 进入 briefing emails[] | ❌ **不进入** |
| 巡逻推送 | ✅ 每 90 分钟巡逻 | ❌ **不巡逻** |
| 归档清理 | ✅ 部署后 `archived_at` | ❌ **永驻**（不归档） |
| 唯一用途 | 待办/行动项来源 | **日报待办推理的「已回复」证据** |

**核心原则**：发件箱不产生日报内容、不进巡逻卡片，它的唯一自动化用途是——在日报推理待办任务时，提供「这封收件我已经回复过」的闭环证据，避免已处理事项重复列入紧急待办。

## 背景

日报把用户已回复的 P0 邮件仍标为「紧急待办」。根因：

1. **数据层**：`fetch-sent.js` 是孤立手动命令，`run-all.js` 的 `--fetch` 流程从不调用它，已发送邮件不入库（或滞后入库）
2. **逻辑层**：`buildBriefing()` 只处理收件，Agent 看不到「我已回复」信号
3. **规则层**：`daily-analysis.md` 无「已回复不再列待办」规则

详见 `issues/2026-06-30/011-replied-emails-still-flagged-as-urgent.md`。

## 设计原则

- **入库对等，解读隔离**：sent 与 inbound 共用同一套 upsert 机制（`prepareUpsertEmail`），但 sent 数据**绝不混入** `allEmails`（briefing emails[]），只作为 `buildRepliedMap` 的独立输入。
- **常态化同步**：方案 A 把 `fetch-sent` 接入 `run-all.js --fetch`，与 `fetch-unread` 同节奏触发——不是「日报窗口临时补抓」，而是把 sent 当作与 inbox 对等的一等数据源。
- **分层 fallback 匹配**：`in_reply_to` 是最准的回复关系键，但 DB 实测 ~39% 的 sent 为 null（Coremail 源不携带）。匹配策略以 `normalizeSubject` + 收件人/发件人 fallback 为主，`in_reply_to` 作优先加速。
- **不改既有语义**：`fetch-sent.js` 的 upsert 策略（`forceDirection:'outbound'`、`is_read` ratchet、source 保留首次值）已正确，不动；归档 SQL 仍只动 `fetch/patrol/backfill`，sent 永驻。

## 改动

### 1. `scripts/pipeline/run-all.js` — 常态化接入已发送同步（方案 A）

在 mechanical 阶段 `fetch-unread.js` 之后追加 `fetch-sent.js`，与收件抓取**同条件触发**。

```javascript
// run-all.js，现有 L73 之后（doFetch 分支内）
run("node scripts/pipeline/fetch-unread.js" + (INIT_MODE ? " --init" : ""));
// 新增：已发送同步——与收件箱对等的一等数据源
run("node scripts/pipeline/fetch-sent.js --days " + SENT_WINDOW);
```

- `SENT_WINDOW = 3`：覆盖日报窗口（昨日 CST）+ 周末延迟兜底。`fetch-sent` 是幂等 upsert，窗口取大零成本（仅多几次 `readMessage`，且有客户端 dedup 跳过已有）。
- 仅在 `doFetch` 分支调用，`--mechanical` 不带 `--fetch` 时不重复抓取（与 `fetch-unread` 同条件）。
- `fetch-sent.js` 已有「抓取前 dedup（`SELECT message_id WHERE direction='outbound'`）+ `ON CONFLICT(message_id)` 兜底」双层去重，重复调用绝对安全。

### 2. `src/briefing.js` — 注入「已回复」证据（方案 B）

`buildBriefing()` 增加 sent 邮件查询与匹配逻辑。**sent 不进 emails[]，只构建 `repliedMap` 给收件打标**。纯函数——sent 数据由调用方传入，保持可单元测试。

#### 2a. 新增参数：`sentEmails`

```javascript
/**
 * @param {object[]} emails - 收件邮件（fetch + patrol 合并），进入 emails[]
 * @param {object[]} attAnalysis - 附件分析
 * @param {string} date - 目标日期
 * @param {object[]} [sentEmails=[]] - 已发送邮件，仅作 replied 匹配证据，不进 emails[]
 */
export function buildBriefing(emails, attAnalysis, date, sentEmails = []) { ... }
```

#### 2b. 构建 repliedMap（sent → 收件的回复关系）

在 Pass 1 之前，用 `sentEmails` 构建 `Map<inbound_message_id, { replied_at }>`：

```javascript
import { normalizeSubject } from "./constants.js";

function buildRepliedMap(sentEmails, inboundEmails) {
  // 索引 1：in_reply_to → inbound（最准，优先）
  const inboundByMessageId = new Map();
  for (const e of inboundEmails) {
    if (e.message_id) inboundByMessageId.set(e.message_id, e);
  }

  const repliedMap = new Map(); // inbound message_id → { replied_at, reply_subject }

  for (const sent of sentEmails) {
    let matched = null;

    // 层 1：in_reply_to 精确匹配（覆盖率 ~61%，最准）
    if (sent.in_reply_to && inboundByMessageId.has(sent.in_reply_to)) {
      matched = inboundByMessageId.get(sent.in_reply_to);
    }

    // 层 2：主题归一化 + 收件人 ∈ 发件人（覆盖 Coremail 不带头的情况）
    if (!matched) {
      const normSubj = normalizeSubject(sent.subject);
      for (const e of inboundEmails) {
        if (normalizeSubject(e.subject) === normSubj &&
            recipientMatchesSender(sent.to_list || sent.to, e.from_addr || e.from)) {
          matched = e;
          break;
        }
      }
    }

    if (matched && matched.message_id) {
      const existing = repliedMap.get(matched.message_id);
      // 取最早的回复时间（用户可能多次回复）
      if (!existing || sent.date < existing.replied_at) {
        repliedMap.set(matched.message_id, {
          replied_at: sent.date,
          reply_subject: sent.subject,
        });
      }
    }
  }
  return repliedMap;
}

// outbound.to 含收件人，inbound.from 含发件人 — 判断收件人里是否有原发件人
function recipientMatchesSender(sentTo, inboundFrom) {
  const toStr = Array.isArray(sentTo) ? sentTo.join(" ") : (sentTo || "");
  const fromAddr = (inboundFrom || "").match(/[\w.+-]+@[\w.-]+/)?.[0] || inboundFrom || "";
  return toStr.includes(fromAddr) || toStr.includes(inboundFrom);
}
```

#### 2c. Pass 2 收件 email entry 增加 replied 字段

**只给收件 email 打标，sent 不出现在 emails[] 中**：

```javascript
const replyInfo = repliedMap.get(e.message_id);
return {
  // ...existing fields...（收件 email 的全部字段，不含 sent 数据）
  replied_by_me: !!replyInfo,
  replied_at: replyInfo?.replied_at || null,
  reply_subject: replyInfo?.reply_subject || null,
};
```

### 3. `scripts/pipeline/run-all.js` — 传递 sentEmails（仅作证据，不进 allEmails）

```javascript
// 查询本窗口内的 sent 邮件——仅作 replied 匹配证据，绝不混入 allEmails
let sentEmails = [];
try {
  sentEmails = db.prepare(`
    SELECT message_id, subject, "from" AS from_addr, to_addr, to_list,
           date, in_reply_to, direction
    FROM emails
    WHERE source = 'sent' AND direction = 'outbound' AND date >= ?
    ORDER BY date ASC
  `).all(yesterdayCST);
} catch (e) { console.warn("[db] sent query failed:", e.message); }

// allEmails 仍只含 patrol + webmail（收件），sentEmails 独立传入
const briefing = buildBriefing(allEmails, attAnalysis, date, sentEmails);
```

**关键不变式**：`allEmails`（briefing emails[]）零 sent 混入——grep `source = 'sent'` 只命中 repliedMap 查询，不命中 allEmails 构造。

### 4. `skill/references/daily-analysis.md` — 已回复规则（方案 C）

在 action items 规则区追加：

```markdown
## 已回复邮件处理规则

briefing 中 `replied_by_me=true` 的邮件表示用户已在该时间窗口内回复：
- **不再列入紧急待办 / action items**（已闭环，无需重复提醒）
- 在日报「已处理事项」或线程上下文中可轻量提及（如「已于 06-29 14:56 回复」），帮助用户确认闭环
- 若回复后仍有新进展（同 thread 后续有新邮件），按新邮件正常处理，但标注「此前已回复」背景
- `replied_at` 早于邮件本身的视为异常（时区/匹配误差），降级为普通邮件处理
```

## 不改动

- `fetch-sent.js` 的 upsert 逻辑（`forceDirection:'outbound'`、`is_read` ratchet、`source` 保留首次值——已正确）
- `fetch-sent.js --days` 语义（滚动 N×24h 不改；CST 日历日窗口在 briefing 匹配层用 `cstDateFromTimestamp()` 处理）
- `mail-patrol.js`（巡逻只扫收件箱 `getInboxFids`，**不扫已发送**——按设计）
- `build-patrol-card.js` / `feishu-card.js`（巡逻卡片不涉及 sent）
- 归档 SQL `run-all.js:340`（仍只标记 `fetch/patrol/backfill`，**sent 永驻**，作为持续可查的回复证据库）
- thread_id 聚合逻辑（方案 D，独立 issue）

## 边界与风险

- **误判风险（fallback 层）**：主题归一化 + 收件人匹配可能误中（如群发邮件多人回复同主题）。缓解：fallback 仅在 `in_reply_to` 为 null 时启用，且 `recipientMatchesSender` 要求命中具体发件人地址，非纯主题命中。
- **时区边界**：`fetch-sent --days 3` 是 UTC 滚动窗口，CST 凌晨 00:00-08:00 的回复可能在窗口边缘。缓解：`SENT_WINDOW=3` 留两日兜底；匹配层用 `cstDateFromTimestamp()` 做 CST 过滤，不依赖 SQL 字符串比较。
- **自 CC / 回复给自己**：`forceDirection:'outbound'` 会把与收件共享 message_id 的自 CC 邮件方向纠正为 outbound。这类邮件在 repliedMap 查询（`direction='outbound'`）中会被纳入证据——语义正确（你确实回复/转发了），不影响收件侧的 emails[]（allEmails 只取 patrol/webmail，不含 sent）。
- **sentEmails 为空**：首次部署或 fetch-sent 失败时，`sentEmails=[]`，`repliedMap` 为空，所有收件 `replied_by_me=false`——降级为当前行为，不阻塞日报生成。
- **性能**：sentEmails 通常 ≤ 几十封/窗口，O(n×m) 匹配可接受；若未来量大，可预先建 subject 索引（当前不必要）。

## 验收标准

1. `zy-mail daily --fetch` 执行日志含 `fetch-sent.js` 调用行，DB 中本窗口 outbound 邮件被刷新。
2. `agent-briefing.json` 中 **emails[] 不含任何 sent 邮件**（`grep '"direction":"outbound"' agent-briefing.json` 零命中 emails 元素）；P0/P1 收件 entry 含 `replied_by_me` / `replied_at` 字段。
3. 已回复的收件邮件 `replied_by_me=true`、`replied_at` 正确；未回复的为 `false`/`null`。
4. `daily-analysis.md` 含「已回复邮件处理规则」段落。
5. 单元测试 `buildRepliedMap` 覆盖三层匹配：in_reply_to 精确命中 / 主题 fallback 命中 / 主题 fallback 不命中（收件人不匹配）。
6. `rg "fetch-sent" scripts/pipeline/run-all.js` 命中调用行；`rg "source.*=.*'sent'" scripts/pipeline/run-all.js` 命中 repliedMap 查询，**不命中 allEmails 构造**。
7. `npm test` 全绿。
