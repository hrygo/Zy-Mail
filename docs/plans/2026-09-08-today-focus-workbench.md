# TODAY 聚焦工作台实施方案

> **执行方式：**使用 `executing-plans` 技能按任务顺序实施，以 `- [ ]` 跟踪完成情况；每个任务包含独立验证与评审点。本文件只记录方案，未实施应用改动、数据库迁移或服务部署。

**Goal:** 用户打开 TODAY 后，能快速找到今天需要处理的工作、理解出现原因，并明确每次完成操作的影响范围。

**Architecture:** 保留 Situation、ActionItem、邮件和线程的领域边界；新增显式的待办归属与工作清单读模型，将“事项＋待办”聚合到统一入口。先发布文案和操作语义修正，再实施数据关联、今日筛选、详情和统一清单。

**Tech Stack:** 现有 Node.js ESM、SQLite、Fastify、React、TypeScript、Vite、Vitest、`node:test`；不新增运行时依赖。

**Spec:** 本文第 2—7 节为产品与实现契约，第 8 节为执行任务，第 9—10 节为验收与发布要求。

**状态：**可执行方案，待进入实施。核对日期：2026-09-08。当前分支在编写方案前工作区干净。

## 1. 现状与证据边界

本方案依据当前仓库源码，不依据真实邮件内容、线上行为统计或用户访谈。代码图谱 generation 为 `2026-08-31T07:23:52Z`；部分文件已更新或未跟踪，相关结论已用当前源码补证。以下路径相对仓库根目录。

| 当前事实 | 证据 | 产品影响 |
|---|---|---|
| 四张概览卡与事项、P0 邮件、待办、未读会话、晨报、系统状态并列 | `webui/src/components/TodayPanel.tsx` | 用户承担关联、去重、排序成本 |
| 事项和待办调用独立完成接口；待办完成按钮显示“归档” | 同上；`src/webui/routes/action-items.js` | 操作结果不清楚 |
| 待办筛选包含无截止时间或未来两天内到期待办 | `src/webui/services/email-query.js#getTodaySummary` | 数量不等于今天要做的数量 |
| 事项默认纳入 active、waiting，暂缓事项另做时间过滤 | `src/workspace/situation-today.js` | 长期跟踪内容占据今日空间 |
| TODAY 事项 DTO 只有邮件、线程关联 | `webui/src/types.ts#TodaySituationItem` | 未表达事项与待办的父子关系 |
| 待办完成可能调用飞书；重新打开由本地 update 处理 | `src/services/action-item-service.js` | 不能把本地撤销描述为同步恢复飞书 |
| Situation 服务支持的终态包含 ignored；当前 Today 类型仅列四种状态 | `scripts/pipeline/situations.js`、当前迁移与 Today 类型 | 新详情必须使用完整领域状态，不能只复制 Today 子集 |
| 事项详情、分页列表和版本化更新已有 Workspace 路由 | `src/webui/routes/workspace.js` | 优先复用现有详情与更新能力 |

P0 主要表达收件人与用户的相关性，按项目分类规则不能直接推导“紧急”或“需要决策”。本方案调整展示文案，不改变分类算法。

## 2. 目标、范围和约束

### 2.1 成功目标

- 首屏清楚回答“今天要做什么、为何出现、如何开始”。
- 同一工作在首页聚合成一张卡，卡内的多个独立待办仍可见、可计数、可分别完成。
- 用户能够区分“完成待办”“结束跟踪”“邮件已处理”。
- 等待、未来任务和已暂缓工作有明确去处与返回时机。
- 统计分母、筛选范围和列表数量一致，不用多个重叠计数营造工作压力。

### 2.2 Global Constraints

- 单用户本地应用；macOS/Linux/Windows；WebUI 只监听 loopback。
- 最低 Node.js `22.16.0`；沿用现有依赖，不新增账号、ACL、远端服务或 Agent 运行时。
- 保留 Host 校验、写操作同源和会话校验、邮件 HTML 清洗及沙箱。
- 不改变邮件分类、已读状态、patrol/daily 游标、发送流程或自动化节奏。
- 不按标题、主题相似度或相同线程自动合并工作；同一线程可以支持多个真实事项。
- 不自动生成总结或下一步动作。已有 Agent 产物可显示，缺失时显示来源入口，不编造进展。
- 所有自动化测试使用内存库或临时库、模拟外部回调；禁止访问用户数据库、Coremail 或真实飞书。
- 不修改既有 migration ID/checksum；只追加有验证函数的新迁移。
- 文中新增字段、接口、组件均为拟实现契约，不得描述为已上线能力。

### 2.3 本轮不做

不建设通用项目管理、无来源的个人任务系统、AI 自动归并、优先级学习、日历集成、推送提醒或新的飞书双向状态同步。“稍后提醒”仅表示工作在 TODAY 中按时重新出现，不发送外部通知。

## 3. 产品结构与信息层级

### 3.1 对象关系

| 对象 | 用户语义 | 示例 |
|---|---|---|
| 事项 Situation | 持续推进或跟踪的事情 | 季度容量评估 |
| 待办 ActionItem | 可执行、可独立完成的动作 | 提交容量评估表 |
| 邮件/线程 | 来源、材料、往来与证据 | 需求说明及确认回复 |

一个事项包含零到多个待办；一个待办最多归属一个事项，也可不归属任何事项。独立待办仍保留当前邮件来源约束，不扩展为任意无邮件任务。事项之间共享来源，不意味着待办必须共享或复制。

### 3.2 最终页面

```text
今日                              最近同步 09:20 · 刷新
今日待处理 3 件工作 · 4 个待办       需要看一眼 2 件

今日待处理                         全部工作 →
  [今天 17:00 截止] 季度容量评估
  下一步：提交容量评估表
  待办 2 项 · 相关邮件 3 封
  查看材料    完成此待办    稍后提醒

  [今日跟进] 供应商技术确认
  等待：供应商负责人
  查看往来    调整跟进时间

需要看一眼                         查看全部 →
  [关联邮件有更新] 项目交付确认
  查看进展    我已了解

持续跟踪 8 件 →       全部待办 →       邮箱 →       最新晨报 →
```

示例数量及文案均为虚构。首屏默认最多展示 5 张主清单卡和 3 张待了解卡，并提供真正可加载后续内容的入口；这些数量只是展示上限，不是数据上限。全列表默认每页 20 张卡、最多 50 张。

- 主清单采用单一纵向工作流；不要恢复为事项与待办的两个并列分区。
- 有关联事项时以事项为卡片标题、以具体待办为下一步；独立待办直接以动作作标题。
- 默认显示一个下一步；存在多个今日动作时显示“另有 N 个待办”，展开后逐个操作。
- 每卡默认展示标题、最重要的出现原因、下一步、时间、一个主操作；优先级、关联数量等降为次级信息。
- 已处理邮件、已阅读会话不作为主清单状态；只保留邮箱入口及轻量未读提示。
- 系统正常时只显示最近同步时间；需要用户操作的异常显示带恢复入口的提示。状态未知显示“暂未取得同步状态”，不显示正常。
- 晨报显示真实日期与查看入口；旧日报不标成“今日最新”，未部署不声称已保存到 Obsidian。
- 保留现有“同步邮箱”和“刷新列表”的能力边界，可把前者放入更多菜单；后者不得暗中触发 Coremail。

### 3.3 文案规范

| 原文案 | 新文案 |
|---|---|
| 今日决策工作台、实时决策流 | 今日；删除额外宣传标签 |
| 待办行动项 | 待办 |
| P0 紧急邮件 | 直接发给我的邮件（过渡版本） |
| 归档（实际执行完成） | 完成 |
| 收尾议题 | 结束跟踪，仅在事项详情中提供 |
| 所有行动链已归档 | 当前没有符合此筛选条件的待办 |
| 100% 稳健、披露详情 | 最近同步时间、查看状态 |

空状态区分“没有今日工作”“没有已提取待办”“筛选无结果”和“加载失败”。列表为空不证明邮件已经处理完毕。

## 4. 今日筛选、排序和去重契约

统一使用 `Asia/Shanghai` 日历日期。后端拥有权威判断，前端直接显示后端 reason 与时间标签，避免浏览器 UTC 日期造成跨日差异。

### 4.1 三种互斥展示分区

| 对象条件 | 分区 | 原因 |
|---|---|---|
| pending 待办已逾期或今日截止 | today | overdue / due_today |
| pending 待办被安排今天或以前，且尚未完成 | today | planned |
| 暂缓待办已到提醒时间 | today | reminder |
| 未结束事项的 deadline_at 或 next_follow_up_at 已到期/今日到期 | today | overdue / due_today / follow_up |
| 未结束事项收到尚未确认的关联入站邮件，且不满足 today | review | new_mail |
| 未处理 P0 邮件，且不在任何 today/review 卡片来源中 | review | direct_mail |
| 其他 pending 待办、active/waiting 事项，以及仍被暂缓的工作 | tracking | tracking / snoozed |
| done/skipped 待办，completed/ignored 事项 | 不进三个分区 | 从全部待办/历史详情查询 |

- 无日期待办默认进入持续跟踪，由用户明确“安排今天”；不会每天自动填满首页。
- 无新消息且未到跟进时间的 waiting 事项留在持续跟踪。
- 明确暂缓且尚未到时间的对象留在持续跟踪，即使逾期；显示其逾期标签。暂缓操作前展示“截止时间不会改变”，接受用户的明确安排。
- 暂缓事项不自动暂缓子待办：有到期待办时，该工作卡仍进入 today，并标出“跟踪已暂缓，仍有到期待办”。
- 日期型 deadline 在 CST 当日结束后才算逾期；带时区的时间戳按真实时间比较。今日截止与逾期不可同时作为首要原因。
- 非法历史日期显示“日期需确认”，进入 review，不能静默消失或按字符串错误判断逾期；已完成记录不重新激活。

### 4.2 聚合和排序

1. 先从完整候选集形成卡片，再排序、计数、分页；禁止先各取五条再去重。
2. 卡片 key：`situation:<situation_id>`、`action:<id>`、`email:<id>`。待办有未结束父事项时纳入父卡，否则独立显示。
3. 卡片拥有任一 today 原因就进 today，否则有 review 原因进 review，其余进 tracking；不能跨分区重复。
4. 邮件候选仅在其已明确属于 today/review 工作卡的来源集合时省略；仅与未来跟踪事项有关的未处理 P0 邮件仍保留 review 提示。
5. 同一事项的两个到期待办保留两个动作、两个完成按钮。统计同时给出 `work_count` 与 `action_count`，不相加为“总任务”。
6. today 首要原因按逾期、今日截止、今日跟进/提醒、计划今天排序；同类先较早到期，再按现有优先级，最后按稳定 key。review 按日期需确认、关联邮件更新、直接来信排序，同类新进展在前；tracking 按最近计划/跟进时间在前、无日期在后排序，最后同样以 key 稳定排序。P0 本身不等于逾期或紧急。
7. 在排序中把 `high` 与 `P0` 作为各自对象的优先级信号，不批量重写数据库中的两套值。
8. 更改页面或读取详情不改变任何业务状态、邮件已读状态或阅读确认水位。

### 4.3 新进展的确认

“我已了解”是显式操作，只确认当前看到的关联入站邮件范围，不完成事项或待办，也不标记邮件已读。新增 `reviewed_inbound_id`，以本地邮件递增 ID 记录确认水位；新信判断不再借用事项 `updated_at`，避免修改标题误清除提示。

确认请求携带页面已展示的 `observed_inbound_id`；服务端只推进到该值，不读取最新最大值后全部确认，以免覆盖用户点击前后新到的邮件。新水位不得倒退，不得超过当前关联入站邮件最大 ID。历史回补形成新关联记录时，文案使用“关联邮件有更新”，不声称刚收到邮件。

迁移时，以当前关联入站邮件最大 ID 初始化现有事项水位，避免首次切换把历史库全部视为新消息；未处理 P0 邮件仍遵循独立 review 规则。新建事项在建立初始来源链接后初始化同样基线。水位只检测超过已确认 ID 的关联入站记录；后来补挂一个更早 ID 的历史来源，只更新来源详情，不承诺触发新邮件提示。该边界避免为来源集合变化另建复杂通知系统；测试覆盖补挂较早 ID 与新邮件入库两种情况。

## 5. 状态与操作契约

| 操作 | 修改对象 | 不产生的隐式结果 |
|---|---|---|
| 完成待办 | action_items.status=done | 不结束事项、不改变邮件处理状态 |
| 重新打开待办 | 本地 status=pending | 不自动重新打开飞书任务 |
| 安排今天 | 待办 planned_for=CST 当天；清除该待办暂缓值 | 不修改 deadline |
| 稍后提醒 | 待办 snoozed_until | 不修改 deadline 或其他待办 |
| 调整事项跟进 | 现有 next_follow_up_at/status | 不修改子待办日期 |
| 我已了解 | 事项阅读确认水位 | 不完成工作、不修改 is_read |
| 结束跟踪 | Situation completed | 不批量完成子待办 |
| 邮件已处理 | 现有邮件 triage | 不自动完成相关工作 |

结束跟踪前若存在 pending 子待办，服务返回 `409 SITUATION_HAS_PENDING_ACTIONS` 和安全的剩余待办摘要；详情展示“先完成、无需处理或解除归属这些待办”。本版不做“确认后全部完成”捷径。检查和状态变更在同一事务中，CLI/HTTP 统一执行此规则。

待办仅能关联到 active/waiting/snoozed 事项；关联检查、目标状态和版本检查在同一事务中完成。解除归属保留待办本身及来源。历史异常数据中父事项已结束但仍有 pending 子待办时，读模型将该待办独立展示，避免漏项。

完成接口维持“本地提交后执行已配置外部回调”的当前顺序；补齐版本递增与本地审计记录，返回更新后的对象版本。重复完成不重复调用飞书。外部同步失败时明确显示“本地已完成，飞书未同步”，不自动重放完成请求。

第一阶段不新增撤销按钮。第二阶段提供“重新打开本地待办”；关联飞书的待办同时说明“飞书状态未更改”。本方案不实现飞书 reopen，也不把本地重开包装成双向撤销。

所有新写接口要求对象版本；版本冲突返回 409 并刷新受影响对象，不覆盖用户刚做的其他修改。已有 CLI 可兼容未提供 version 的旧调用，但事务仍须条件更新、递增版本并写审计。

## 6. 数据与接口设计

### 6.1 追加迁移

在执行时确认最新迁移序号后，追加唯一 `*-today-focus` 定义；旧编号、checksum、数据不变。迁移一次加入以下字段，均使用兼容空值或默认值：

```sql
ALTER TABLE action_items ADD COLUMN situation_id TEXT
  REFERENCES situations(situation_id) ON DELETE RESTRICT;
ALTER TABLE action_items ADD COLUMN planned_for TEXT;
ALTER TABLE action_items ADD COLUMN snoozed_until TEXT;
ALTER TABLE situations ADD COLUMN reviewed_inbound_id INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_action_items_situation_status ON action_items(situation_id, status);
```

- `planned_for` 只接受有效 `YYYY-MM-DD`，固定解释为 CST 日期。
- `snoozed_until` 只接受显式时区 ISO 时间戳或 null。
- 不为历史待办推测 situation_id，全部默认 null。UI 逐条显式关联；Agent 仅使用明确 ID 关联。
- 新字段修改复用 action_item_events 与 Situation 更新历史/审计；阅读确认也作为显式版本化更新记录。
- 现有分类、任务状态、飞书标识和邮件来源逐行保留。迁移水位回填不修改 is_read、triage 或 pipeline cursor。

### 6.2 服务边界

新增 `src/services/today-focus.js`，纯函数拥有筛选、聚合、稳定排序，数据库适配器负责收集完整候选集。避免继续增加 TodayPanel 中的业务判断。

```ts
type Section = "today" | "review" | "tracking";
type Reason = "overdue" | "due_today" | "follow_up" | "reminder" |
  "planned" | "new_mail" | "direct_mail" | "invalid_date" | "tracking" | "snoozed";
type FocusAction = {
  id: number; version: number; email_id: number; description: string;
  status: "pending" | "done" | "skipped"; priority: "high" | "normal";
  deadline: string | null; situation_id: string | null;
  planned_for: string | null; snoozed_until: string | null;
};
type FocusSituation = {
  situation_id: string; version: number; title: string;
  status: "active" | "waiting" | "snoozed" | "completed" | "ignored";
  priority: "P0" | "P1" | "P2"; deadline_at: string | null;
  next_follow_up_at: string | null; waiting_on: string | null;
  reviewed_inbound_id: number; latest_inbound_id: number;
  email_ids: number[]; thread_ids: string[];
};
type ReviewMail = { id: number; subject: string; date: string; triage_state: "open" };
type FocusCard = {
  key: string; section: Section; title: string; reasons: Reason[];
  situation: FocusSituation | null; actions: FocusAction[];
  email_ids: number[]; thread_ids: string[];
};
type FocusFeed = {
  today: FocusCard[]; review: FocusCard[]; tracking: FocusCard[];
};
// 所有输入由适配器投影为安全字段，不包含正文、凭据或飞书内部 GUID。
function buildFocusFeed(input: {
  asOf: string; timezone: "Asia/Shanghai";
  actions: FocusAction[]; situations: FocusSituation[]; directMails: ReviewMail[];
}): FocusFeed;
```

数据库适配器新增 `getTodayFocus(db, options)`；入参是下述分页接口参数，输出是下述接口响应。复用现有来源和分类查询语义，但必须遍历完整候选集或使用完整 SQL，不复用 `getTodaySummary` 截断后的五条列表。查询字段、关联集合先批量读取，避免逐卡发起 HTTP 或重复扫描数据库。

### 6.3 HTTP / CLI

保留 `/api/today` 响应与旧消费者；新增 `GET /api/today/focus` 提供统一读模型。

- 查询参数：`section=today|review|tracking`（默认 today）、`page_size=1..50`（默认 20）、`offset>=0`（默认 0）、可选 `snapshot_version`。
- 返回：`schema_version:1`、`as_of`、`timezone`、`snapshot_version`、`section`、`items`、`total`、`action_count`、`next_offset`、`counts`。
- `counts` 给出三个分区各自 `{ work_count, action_count }`；action_count 统计该分区卡片中符合该分区规则的 pending 动作，不把卡内未来动作算作今日动作。
- 首次读取返回快照标识；后续页携带该标识，候选输入状态已变则返回 `409 TODAY_SNAPSHOT_CHANGED`，客户端保留当前内容并提供刷新，不拼接不一致页面。标识基于完整候选输入及已计算分区/排序结果的规范化摘要，排除逐请求变化的 as_of、offset、page_size 和当前所选 section；没有业务或时间边界变化时分页标识稳定，跨午夜、截止或提醒边界造成分区/排序改变时标识变化。不新增持久化会话或签名令牌。
- 页大小、offset、section 非法返回 400；系统或数据库错误返回错误状态，不能转换为空列表。响应 no-store，不返回敏感内部标识。
- 详情读取复用 `/api/workspace/situations/:id`，扩展安全的关联待办列表及阅读水位；卡片显示的邮件、线程均可进入现有阅读流程。
- 扩展 `PATCH /api/action-items/:id`，接受 `situation_id`、`planned_for`、`snoozed_until` 和现有字段；新字段更新必须提供 version。
- 扩展 `POST /api/action-items/:id/complete` 支持 version；当前 WebUI 新调用必传，旧调用保持兼容。
- 扩展 Situation update，接受显式 `observed_inbound_id`，由领域层转换为确认水位；不允许客户端直接任意写 reviewed_inbound_id。
- 扩展 `zy-mail situation attach-action --input <request.json> --agent-json` 与 `detach-action`。输入包含 `request_id`、`actor`、`situation_id`、`action_item_id`、`expected_version`（待办版本）；重放复用 Workspace 现有幂等设施，不自行设计第二套请求机制。HTTP 与 CLI 均调用共享待办服务。
- 不修改现有 action-items-v1 投递格式。本版 Agent 可先获取稳定待办 ID，再显式关联；日报生成不自动猜测归属。

### 6.4 前端职责

`TodayPanel.tsx` 只负责数据加载、错误与分区编排；新增 `TodayWorkList.tsx` 负责卡片与分页，`TodayWorkDetail.tsx` 负责事项详情、子待办、归属、时间安排和结束跟踪。相关操作刷新旧概览与新清单，不进行整页跳转；刷新期间保留旧内容并显示加载状态。

新页面在事项详情中选择/解除关联待办，在独立待办详情中选择事项；搜索候选走现有分页事项列表，不能只加载当前 Today 的五条候选。动作不得依赖悬停可见，键盘可达，异步过程中禁用重复提交；409 展示刷新提示，失败保留用户输入。

## 7. 文件映射

| 文件 | 本次责任 |
|---|---|
| `webui/src/components/TodayPanel.tsx`、`TodayPanel.test.tsx` | 过渡文案、最终页面编排与回归 |
| `webui/src/components/ActionItemsPanel.tsx`、`ActionItemsPanel.test.tsx` | 待办操作语义一致、归属/安排入口 |
| `webui/src/types.ts`、`webui/src/workspace/api.ts` | 新 DTO、客户端方法及完整事项状态 |
| 新增 `webui/src/components/TodayWorkList.tsx`、`TodayWorkList.test.tsx` | 统一卡片、展开、分页、数量 |
| 新增 `webui/src/components/TodayWorkDetail.tsx`、`TodayWorkDetail.test.tsx` | 详情与明确动作 |
| `webui/src/App.tsx`、`webui/src/styles/workbench.css` | 导航连接、刷新通知、响应式样式 |
| `src/db/migrations/definitions.js`、`supported-upgrade-sources.json` | 追加迁移及升级边界 |
| `src/services/action-item-service.js`、`src/workspace/situations.js` | 显式归属、时间安排、完成/关闭/确认规则 |
| 新增 `src/services/today-focus.js` | 纯读模型、聚合与数据库查询适配 |
| `src/webui/routes/mail.js`、`action-items.js`、`workspace.js`、`src/webui/server.js` | 读写接口及服务注入 |
| `scripts/pipeline/situations.js` | Agent 显式关联入口 |
| `contracts/workspace-api-v1.openapi.json`、`workspace-domain-v1.schema.json` | 扩展已公开的事项字段与操作契约 |
| 新增 `contracts/today-focus-v1.schema.json` | Focus 响应契约；与纯函数模型一致 |
| `docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`skill/references/` 内已定位的 Situation 使用说明 | 上线时同步用户语义与 Agent 操作规则 |

执行中如映射文件已变化，先核对当前职责再调整任务；不得用本方案覆盖用户的新代码。技能引用先定位具体文件，不批量修改所有 references。

## 8. 可执行任务

任务依赖：`T1 → T2 → T3 → T4 → T5 → T6 → T7`。T1 可独立发布；T2—T7 组成第二阶段，在完整验收后启用新首页。

### T1：统一文案与完成语义（独立交付）

**文件：**TodayPanel、ActionItemsPanel 及对应测试。**输入：**现有 TodaySummary。**输出：**现有能力上的清晰文案，无数据结构变更。

- [x] 删除“实时决策流”和宣传描述；按第 3.3 节替换文案。普通文字替换不增加逐字断言测试。
- [x] 将系统正常大卡/详情收为一行；异常保留可操作提示。将待办“归档”改为“完成”，说明事项“结束跟踪”的对象。
- [x] 在现有完成回调中显示 `warning`，保留本地已完成事实，不把飞书失败呈现为整体完成失败。
- [x] 添加行为测试：模拟 `{ actionItem:{status:"done"}, feishu:"failed", warning:"本地已完成，飞书未同步" }`，断言提示可见且没有第二次完成请求。
- [x] 运行 `npm run webui:test -- webui/src/components/TodayPanel.test.tsx webui/src/components/ActionItemsPanel.test.tsx`；运行 `npm run webui:build`。
- [x] 评审：每个操作的对象与效果可解释；旧入口可用，无假成功空状态。

### T2：添加归属与关注字段

**文件：**迁移定义与升级边界；新增 `test/today-focus-migration.test.js`。**输入：**执行时最新已登记 schema。**输出：**第 6.1 节字段与索引。

- [x] 先写升级测试：用剔除新增迁移的 definitions 建临时旧库，插入两个不同来源待办、一条 waiting 事项和历史关联邮件；保存原始关键列与历史事件。
- [x] 运行 `node --test test/today-focus-migration.test.js`，确认仅因新字段/迁移缺失失败。
- [x] 使用现有 makeDefinition 注册第 6.1 节 SQL、不可变 checksum、验证函数与水位初始化；不编辑历史迁移。SQL 是新增字段的完整最小集合。
- [x] 断言迁移前后待办 id/email_id/status/feishu_task_id 与邮件已读、cursor、事件保持不变；新 situation_id 均为 null，已有事项水位等于当前关联入站最大 ID。
- [x] 断言再次迁移不修改记录；无效父 ID 外键失败；验证 `PRAGMA foreign_key_check` 无结果。
- [x] 运行 `node --test test/today-focus-migration.test.js test/db-migrations.test.js test/db-migration-rollback.test.js test/workspace-migration.test.js`。
- [x] 评审：迁移只在临时库验证，未运行用户库 repair；备份/维护锁沿用现有迁移设施。

### T3：实现共享状态规则与来源关联

**文件：**action-item-service、situations、两者服务测试。**输入：**T2 字段。**输出：**第 5 节原子写规则及安全完整的返回对象。

- [x] 在 `test/action-item-service.test.js` 增加矩阵：归属有效/不存在/已结束事项；解除归属保留来源；非法日期拒绝；旧版本冲突；同一完成重放不重复调用外部回调。
- [x] 在 `test/workspace-situations.test.js` 增加：pending 子待办阻止结束；全部 done/skipped 可结束；确认水位不倒退；旧 observed ID 不吞掉后来邮件。
- [x] 先运行两文件确认目标规则失败，再实现条件更新。关键事务结构为：

```sql
UPDATE action_items
SET status = 'done', version = version + 1, updated_at = datetime('now')
WHERE id = ? AND status = 'pending' AND version = ?;
```

  同一事务核对 changes=1、插入 action_item_events、回读新版本；只有事务提交且实际发生转换后调用外部回调。新字段更新也使用版本条件，归属变更时核对父事项可用状态。旧接口不传版本时，事务内先读取当前版本再执行同一条件更新。

- [x] 将关闭检查放进 Situation update 领域服务，覆盖 CLI 与 HTTP；禁止只在前端检查。
- [x] 返回 DTO 包含 situation_id/planned_for/snoozed_until；沿用安全投影，不暴露飞书 GUID。
- [x] 运行 `node --test test/action-item-service.test.js test/workspace-situations.test.js test/webui-action-items.test.js`。
- [x] 评审：重新打开仅恢复本地，服务和 UI 都不承诺飞书恢复；补齐版本/事件不破坏旧调用幂等性。

### T4：实现统一只读清单

**文件：**新增 today-focus 服务、`test/today-focus.test.js`、`test/today-focus-query.test.js`。**输入：**第 6.2 节规范化数据。**输出：**FocusFeed 与分页响应。

- [x] 新增以下最小失败测试，作为日期与无日期分流基线：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFocusFeed } from '../src/services/today-focus.js';

test('CST 今日截止进入 today；无日期独立待办进入 tracking', () => {
  const base = { version: 0, email_id: 7, status: 'pending', priority: 'normal',
    situation_id: null, planned_for: null, snoozed_until: null };
  const feed = buildFocusFeed({ asOf: '2026-09-07T16:30:00Z', timezone: 'Asia/Shanghai',
    situations: [], directMails: [], actions: [
      { ...base, id: 1, description: '提交评估表', deadline: '2026-09-08' },
      { ...base, id: 2, description: '准备后续材料', deadline: null },
    ] });
  assert.deepEqual(feed.today.map(x => x.key), ['action:1']);
  assert.ok(feed.today[0].reasons.includes('due_today'));
  assert.deepEqual(feed.tracking.map(x => x.key), ['action:2']);
});
```

- [x] 运行 `node --test test/today-focus.test.js` 确认目标失败；按第 4 节逐步实现筛选、聚合、排序。不得把 SQL 字符串比较当作日期验证。
- [x] 增加完整矩阵：两子待办一张卡且 action_count=2；关联来源不重复；同线程不同事项不合并；snoozed 未到/到时；父暂缓但子待办到期；done/ignored 排除；坏日期可见；CST 午夜/月底/年末；完成父事项下的遗留 pending 待办独立展示。
- [x] 实现 getTodayFocus 批量取候选、生成摘要、分页；用超过 50 个混合对象证明分页无静默截断、总数正确、变化后旧快照拒绝。
- [x] 查询前后比对业务表记录内容，证明 GET 不更新状态/水位/邮件已读/cursor；测试中禁止初始化后台同步。
- [x] 运行 `node --test test/today-focus.test.js test/today-focus-query.test.js test/situation-today.test.js test/webui-email-query.test.js`。
- [x] 评审：旧 `/api/today` 的统计口径未被静默改写，新口径仅由 focus 提供。

### T5：接通 HTTP、CLI 和契约

**文件：**mail/action-items/workspace 路由、server、situations CLI、contracts；新增 `test/today-focus-route.test.js`，扩展 `test/situations-cli.test.js`、`test/workspace-contracts.test.js`。

**输入：**T3 写服务、T4 getTodayFocus。**输出：**第 6.3 节所有新接口可调用且兼容旧调用。

- [x] 写 route 测试：注入临时 db 与关闭后台同步的 buildWebuiServer；GET focus 默认 section、非法参数、分页、快照变化、服务错误分别断言 200/400/409/错误非空结果。
- [x] 写 mutation 测试：缺失版本、跨源、缺失会话、非法父事项、pending 子待办结束冲突分别被拒绝；合法更新回读字段与版本一致。
- [x] 扩展路由 body 白名单和错误映射；在服务器注入 getTodayFocus；所有写路径调用 T3 服务，禁止 route 直接 UPDATE。
- [x] 在 situations CLI 增加 attach-action/detach-action 的输入解析与调用；复用 req_ 幂等记录，测试同请求同结果、同请求不同输入冲突、版本冲突及不存在对象。
- [x] 登记 focus JSON schema 与 Workspace 已有契约的新增字段；保留旧投递 action-items-v1 与 `/api/today` 的契约样例。
- [x] 运行 `node --test test/today-focus-route.test.js test/situation-today-route.test.js test/webui-action-items.test.js test/workspace-routes.test.js test/situations-cli.test.js test/workspace-contracts.test.js`。
- [x] 评审：新 CLI 的 sideEffects 仅报告本地写；关联、安排、确认操作不调用外部服务。

### T6：替换首页并补齐详情闭环

**文件：**第 7 节前端文件。**输入：**Focus 响应、现有邮件/线程导航、T5 写接口。**输出：**第 3.2 节完整页面。

- [x] 为 TodayWorkList 建模拟数据，先测：1 张事项卡含 2 个动作；展开后分别完成；三个分区互斥；查看更多可拿到第 6 张及第 21 张卡；首屏 work_count 与 action_count 分开显示。
- [x] 实现卡片 key、reason 标签与操作回调；前端不重新推导日期紧急程度。每次只提交目标 action ID 与当前 version。
- [x] 为 TodayWorkDetail 先测：归属/解除归属；安排今天；提醒时间；我已了解携带已看到的 observed ID；结束跟踪受阻显示未完成待办；飞书关联待办本地重开明确提示。
- [x] 实现详情与 API 客户端，默认以已有服务数据展示；没有分析文本时仅提供“查看相关邮件”，不生成假摘要。详情保留邮件和线程跳转。
- [x] TodayPanel 接入新清单，保留旧接口供其他消费者；刷新期间保留旧卡片，成功动作局部回读，错误保留用户输入。
- [x] 将“全部工作”实现为当前页的分区全列表视图，复用同一分页组件；持续跟踪入口切换 tracking，不能只跳转到无筛选的邮箱。
- [x] 运行 `npm run webui:test -- webui/src/components/TodayPanel.test.tsx webui/src/components/TodayWorkList.test.tsx webui/src/components/TodayWorkDetail.test.tsx webui/src/components/ActionItemsPanel.test.tsx`；运行 `npm run webui:build`。
- [x] 用固定虚构数据在 1440、1024、390 像素宽度检查首屏、溢出、展开和键盘操作；截图不包含真实邮件。
- [x] 评审：点击完成的对象可辨认，不提供整卡误完成捷径；空列表、错误、旧数据和加载中四种状态可区分。

### T7：回归、文档和发布核对

**文件：**用户/产品指南、已定位的 Skill Situation 使用说明；本方案验收记录。**输入：**T1—T6 交付物。**输出：**可发布的统一工作入口及已记录证据。

- [x] 按第 9 节执行固定场景，逐条记录通过/失败、测试位置或截图；失败项修复后只重跑受影响测试。
- [x] 修改 USER_GUIDE/PRODUCT_GUIDE：解释今日准入、工作与待办计数、来源关系、结束跟踪、重新打开本地待办、提醒不外发。
- [x] 定位 Skill 中 Situation 命令说明，增加 attach-action/detach-action 示例和禁止猜测归属规则；运行 `npm run validate:skill`。
- [x] 运行 `npm run test:all`、`npm run check:imports`、`npm run webui:build`，最后执行仓库要求的 `make check`；记录环境、日期和真实结果。门禁因缺少本地发布材料失败时明确记录，不声称全绿。
- [x] 按第 10 节核对迁移前备份、兼容回退版本和启用步骤。部署到真实用户库/常驻服务另按当前授权范围执行，本方案编写不执行这些操作。
- [x] 更新本方案任务勾选与验收记录；上线完成后再写 CHANGELOG，不能提前把计划写成已发布能力。

## 9. 验收矩阵

| ID | 场景 | 必须观察到的结果 | 对应任务 |
|---|---|---|---|
| A01 | 同一事项 2 个今日待办、3 封相关邮件 | 1 张工作卡、2 个待办计数、来源可追溯 | T4/T6 |
| A02 | 完成其中 1 个动作 | 另 1 个仍在，事项仍跟踪，邮件状态不变 | T3/T6 |
| A03 | 有 pending 子待办时结束跟踪 | 阻止关闭、列明剩余动作、不暗中批量完成 | T3/T5/T6 |
| A04 | 等待事项的跟进日为明天 | 今日无噪音，持续跟踪可见，到日返回 | T4/T6 |
| A05 | 无日期独立待办 | 默认持续跟踪；安排今天后进入主清单 | T3/T4/T6 |
| A06 | 逾期待办稍后提醒 | 不改截止时间，未到提醒时在 tracking，到时返回 | T3/T4 |
| A07 | CST 凌晨，机器 UTC 尚为前一日 | 今日标签和筛选一致 | T4 |
| A08 | 查看详情、已读邮件、刷新清单 | 不推进业务完成状态、阅读确认水位或流水线游标 | T4/T5/T6 |
| A09 | 点击我已了解期间又有新邮件入库 | 只确认已看到的水位，新信仍提示 | T3/T5 |
| A10 | 8 个事项、25 个工作，超过默认展示量 | 总数真实，更多入口可到达全部卡片 | T4/T5/T6 |
| A11 | 2 个不同事项共享同一线程 | 不因主题/线程相同被自动合并 | T4 |
| A12 | 飞书完成失败或本地重新打开 | 状态边界明确，无自动重复远端操作 | T1/T3/T6 |
| A13 | 另一页面先修改同一对象 | 409 提示刷新，无丢失更新 | T3/T5/T6 |
| A14 | 新接口不可用或失败 | 明确错误与重试，不展示“全部完成” | T5/T6 |
| A15 | 从旧 schema 升级并重跑 | 原始数据保留，幂等，历史信不批量变成新提示 | T2 |
| A16 | 事项暂缓但有今天到期子待办 | 子待办保持 today 可见，不因父状态漏项 | T4/T6 |

可用性目标属于待验证指标，不是当前实测结论：使用虚构的 20 封邮件、6 个事项、9 个待办测试集，让用户在 10 秒内指出最该处理的 3 件工作；让用户在操作前说明三个完成相关按钮的效果。发现误解时优先修正文案/排序，不增加解释性大段文字或新概念。个人应用不为该验证引入线上埋点系统。

## 10. 发布、回退与完成定义

### 10.1 发布顺序

1. T1 独立发布：仅界面减负与反馈修正，可直接回退界面提交。
2. 第二阶段先在临时库完成迁移和兼容测试，保留旧 Today API；完成 T2—T7 才切换首页。
3. 对真实安装升级时，通过现有维护锁和 WAL-safe 备份执行已登记迁移；不得手工 ALTER 用户库。
4. 新关联默认空值，不运行模糊匹配回填。首次使用时按需关联，不要求用户先整理所有历史待办。
5. 上线观察是否出现漏项、重复计数、完成语义错误；这些问题优先于视觉微调。

### 10.2 回退边界

- 首选回退到“保留新迁移定义与服务、恢复旧首页”的兼容修复版本，保留所有新字段和用户新状态。
- 不直接切换到不认识新 migration ID 的旧二进制；现有 migration runner 会校验未知迁移。
- 不 DROP 新列/表，不清空新增关联和用户安排。
- 恢复迁移前数据库会丢失升级后的新邮件与操作，必须先停止写入、备份当前库、列明数据差异并获得该恢复操作的明确授权；不能作为普通 UI 回退。
- 飞书等外部完成结果不会因本地回退自动撤销，单独报告状态边界。

### 10.3 完成定义

所有 T1—T7 与 A01—A16 有可复核证据；用户文档与接口行为一致；无静默漏项、重复远端完成或假成功状态；测试未触及私人邮箱。只通过构建、只完成文案改名或只做首页截图，均不代表本方案完整实施。
