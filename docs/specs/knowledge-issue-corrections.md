---
title: knowledge 族 issue 确诊与更正意见
date: 2026-10-02
status: reference
---

# knowledge 族 issue 确诊与更正意见

> 2026-10-02。只读实测，未修改任何 issue 文件。
>
> **后续（2026-10-02 16:2x）**：本文的逐条结论已写入 `issues/2026-10-02/` 各文件顶部的
> 「复审结论」块，`README.md` 的失效链、依赖图与批次表已按复核重写。
> **本文保留为证据附录**——每条结论背后的实测命令与数字都在这里，
> issue 文件只给判定与处置。
>
> **为什么是这份文档而不是直接改 issue**：`issues/2026-10-02/` 下的 052–058
> 是并行会话在 15:06–15:30 之间陆续写入的未跟踪文件，053 在我检查期间
> （15:30:19）仍在被修改。直接改会覆盖对方正在写的内容。
> 已跟踪的 046 / 047 已就地更正并提交（`a16db73`、`274d68c`）。
>
> 环境：仓库 `feat/agent-entry-profiles` @ `bedd7d2`；库 `~/.zymail/data/mail.db`
> （`knowledge_entries` 9 条活跃、`schema_migrations` 水位 30）。
> **PATH 上的 `zy-mail` 是 9 月 29 日的安装产物，与仓库构建不同源**——这一点是
> 052 的全部关键，见下。

## 结论一览

| issue | 登记的定性 | 确诊结论 | 建议动作 |
| --- | --- | --- | --- |
| 052 | P1 产品缺陷，根因为假设 | **根因错。环境问题，非产品缺陷** | 降级 P2，重写根因 |
| 053 | P1 中文 2 字查询恒 0 命中 | **结论对，但今天没有任何用户可达路径** | 降级 P3，改写影响面 |
| 054 | P2 `knowledge find` 无相关度排序 | **前提错：`find` 已按相关度排序** | 降级 P3，改写问题主体 |
| 055 | P2 别名层 | 成立，但前提引用了 053 的错误面 | 修订前提，优先级下调 |
| 056 | P2 证据未物化 | **全部坐实，无误** | 无需更正 |
| 057 | P2 导出契约 | **正确，字段枚举与现行契约一致** | 无需更正 |
| 058 | P3 主题视图 | 引用的表与命令均存在，无法证伪 | 无需更正 |

---

## ISS-052：根因已坐实，且不是产品缺陷（建议 P1 → P2）

登记时的「根因（假设）」一节写：*"尚未定位到'未知迁移 → knowledge 命令失败'的具体判定分支"*。
不必定位了。直接比对两端即可：

| 证据 | 结果 |
| --- | --- |
| `which zy-mail` | `~/.local/bin/zy-mail` → `~/.local/share/zy-mail/versions/1.17.10`，构建于 **2026-09-29** |
| 安装产物的 `definitions.js` | `rg 028-agent-query-generation` → **0 命中**（无 028/029/030） |
| 仓库工作树的 `definitions.js` | `src/db/migrations/definitions.js:439` **有** `028-agent-query-generation` |
| `zy-mail knowledge list`（安装产物） | `failed` / `KNOWLEDGE_COMMAND_FAILED` / `data:{}` / `next_action: null` |
| `node bin/zy-mail.js knowledge list`（仓库） | **`ready` / `KNOWLEDGE_LIST_READY`**，返回 3 条完整条目 |
| `zy-mail migrate --dry-run`（安装产物） | `needs_user_action` / `UNKNOWN_MIGRATION` |
| `node bin/zy-mail.js migrate --dry-run`（仓库） | **`ready`**，`state.status: "current"`，`unknown_ids: []` |

库的水位是 30，仓库的迁移表也是 30。**DB 与仓库构建同源，同源的那一端完全正常。**
阻断来自装了旧产物，与迁移设计无关。

### 底下露出的两个真缺陷

1. **版本标识不可区分**。两个功能完全不同的构建共用版本号 `1.17.10`，
   `zy-mail --version` 输出 `v1.17.10`，无法区分。**这次故障的全部诊断成本都来自这一点。**
   修法：构建产物写入 git sha，`--version` 输出构建标识。
   这条比原 issue 的任何一条都更值得修，且成本近乎为零。
2. **建议 2 成立且重要**。撞上未知迁移时 knowledge 返回
   `failed` + 空 `data` + `next_action: null`，不给任何修复路径。这是真的静默失败。
   注意：`migrate` 本身给出了 `next_action: INSPECT_MIGRATION_STATE`，
   缺的是**受影响的其它命令**也给出指引。

### 顺带的错误

frontmatter 的 `component` 与 `files` 写了 `src/cli/knowledge.js`。
该文件**不存在**；实际入口是 `scripts/pipeline/knowledge.js`。
ISS-057 的 `files` 也引了同一个不存在的路径。

---

## ISS-053：现象成立，但今天没有任何用户可达路径（建议 P1 → P3）

登记时的原始实测是可靠的，我复现了：

```
sqlite> SELECT COUNT(*) FROM emails_fts WHERE emails_fts MATCH '会议纪要';  -- 63
sqlite> SELECT COUNT(*) FROM emails_fts WHERE emails_fts MATCH '会议';      -- 0
sqlite> SELECT COUNT(*) FROM emails_fts WHERE emails_fts MATCH '通知';      -- 0
sqlite> SELECT COUNT(*) FROM emails_fts WHERE emails_fts MATCH '报销';      -- 0
```

**但这是直接查原始 FTS 表，不是产品路径。** 产品路径实测：

```
$ zy-mail query search --keyword 会议      --limit 100   -> count 100
$ zy-mail query search --keyword 通知      --limit 100   -> count 100
$ zy-mail query search --keyword 报销      --limit 100   -> count 17
$ zy-mail query search --keyword 会议纪要  --limit 100   -> count 63
```

邮件搜索走 LIKE 回退（`src/services/search-query.js` 的 `phraseLikeCandidates` /
`likeMatchCtes`），**2 字中文可用**。ISS-053 说"邮件搜索…静默失效"，不成立。

知识去重更是不受影响：`knowledge find` 根本不碰 FTS，它在 JS 里自己做 CJK bigram
（`src/services/knowledge-find.js:22-25`，`cjk.slice(index, index + 2)`）。

trigram 只被 `src/workspace/search.js` 使用，而：

- `retrieveForAgent()` 在 `src/` 与 `scripts/` 中**无任何调用者**；
- `capability.workspace_search` = `shadow`，消费者只有 `doctor` / `status-service` /
  `search-index` 维护面。

### 结论

trigram <3 字符是**真的**，但今天**没有任何用户可达路径**。
它不是"正在失效的检索面"，而是"提升 `workspace_search` 出 shadow 之前的前置条件"。
按现状定 P1 会让人以为中文短词搜索坏了，从而做出错误的紧急修复。

### 唯一残留的真问题（比原 issue 小，但成立）

`src/workspace/search.js` 有三条取数分支，另外两条都会记 `fallbackType`，
唯独 `canUseFts === false` 那条走 LIKE 时**不记录降级类型**——
降级发生了，但结果里看不出来。这才是 issue 里"避免再次 fail-silent"那一条的正确落点。

---

## ISS-054：前提错，`knowledge find` 已经按相关度排序（建议 P2 → P3）

标题「`knowledge find` 无相关度排序」**不成立**。`src/services/knowledge-find.js`：

- `:84-129` 逐条打分（精确标题 100、包含 50、title 命中 ×10、claim ×5、body ×2 且封顶 5）；
- `:155-156` `scored.sort((l, r) => r.score - l.score || …updated_at…)`；
- `:158-160` 刻意**不把 score 暴露给模型**，注释理由是"发布一个启发式分数会诱使模型把它当判决"。

issue 引用的 `src/workspace/search.js:455` 那段
`ORDER BY d.source_generation DESC, d.document_id ASC` 是 **workspace 检索面**的分支，
不是 `find` 的后端——`find` 查活表，不走索引。

### 建议改法

把 issue 的主体从 `knowledge find` 改成「workspace 检索面排序不是相关度」。
照搬邮件侧 `-bm25()` 的方案本身是对的（`src/services/search-query.js:111` 已有先例），
但作用对象是当前无调用者的面，所以 P3。

顺带：`term_weight` / `fallback_type` 的契约补充仍然值得做，
但它们的受益方是 workspace 检索面，不是知识去重。

---

## ISS-055：成立，但前提引用了 053 的错误面

「别名层」这个需求本身没有被推翻——全称、英文缩写与中文全名之间仍然不通。
但 issue 里"检索只做字面匹配（见 ISS-053）"这句需要改：
`find` 的匹配是 **CJK bigram 重叠**，中文简称之间已有部分覆盖，
真正不通的是**跨语言 / 跨写法的缩写**。改这一句才不会让实施者重复做 053 已经解决的那一半。

另：`knowledge_aliases` 表实测不存在（`no such table: knowledge_aliases`）✅，
这是 7 张单里**唯一需要新迁移**的，因而是唯一会与迁移闸门共享面冲突的，排在最后是对的。

---

## ISS-056：全部坐实，无需更正

| 登记值 | 实测 |
| --- | --- |
| `knowledge_revision_sources` 20 行 | 20 ✅ |
| 其中 `evidence_id` 全为 NULL | 非 NULL = **0** / 20 ✅ |
| `evidence_refs` 0 行 | **0** ✅ |

唯一要改的是「相关」一节：*"回填须待其修复后执行"*（指 052）。
**不需要等迁移修复**——用仓库构建（`node bin/zy-mail.js`）即可，
阻断只存在于旧安装产物。改成这一句，回填就不必被 052 阻塞。

---

## ISS-057：正确

逐条核过：

- `sensitivity` 枚举 `normal | confidential | restricted` —— 与
  `src/cli/command-schemas.js:94` 的现行 create 契约**一致** ✅
  （`contracts/knowledge-fact-registry-v1.schema.json:27` 用的是旧别名
  `normal | sensitive | restricted`，两者并存是有意的兼容，不是缺陷。）
- `paragraphs[]` / `source_refs[]` / `topics[]` 字段均来自既有写入契约 ✅
- "只新增修订、不覆盖历史、sensitivity 只能保持或升高"与 `revise` 的追加语义一致 ✅
- 唯一错误仍是 `files` 里的 `src/cli/knowledge.js`（不存在）。

---

## ISS-058：引用的表与命令均存在，无法证伪

`office_contexts`、`context_knowledge`、`context_situations`、`context_events`、
`context_audit_events` 均在 `src/workspace/contexts.js:259` 的必需表清单中 ✅
`topic` 命令在 `src/cli/command-catalog.js:347` ✅

它的「与降级的关系」一节写：digest 必须在检索降级时按权威表生成并标注，
不得整页失败——这条与 ISS-053 的修正是同一个前提，两张单需要一起看。

---

## 修订后的实施顺序

原排序把 052 放在最前（P1），按"端到端 token/time 只减不增"的价值目标重排：

| 步 | 做什么 | 依据 |
| --- | --- | --- |
| 0 | 版本标识带 git sha；未知迁移时受影响命令返回带 `next_action` 的 `needs_user_action` | 052 的两条真缺陷；成本近零，且本次故障就是它造成的 |
| 1 | `knowledge list` 默认改摘要投影，`--full` 取正文 | 046 残留；实测 27,561 B vs 4,068 B |
| 2 | `search.js` 的 LIKE 分支记录 `fallback_type` | 053 残留；消除"降级不可见" |
| 3 | 排空 `knowledge_revision` 作业 | 047 残留；11 条 pending 且线性增长 |
| 4 | 证据物化回填 | 056；20 条全部可回填 |
| 5 | 别名层（新迁移） | 055；依赖 1–4 落地 |
| 6 | 导出契约 / 主题视图 | 057 / 058；能力扩展 |
| — | workspace 检索面 bm25 排序 | 053 / 054 的主体；等 `workspace_search` 决定出 shadow 时再做 |
