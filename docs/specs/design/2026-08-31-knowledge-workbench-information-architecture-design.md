---
title: Zy-Mail 知识工作台信息架构与交互整合设计
date: 2026-08-31
status: reference
---

# Zy-Mail 知识工作台信息架构与交互整合设计

> 状态：Approved — 用户已确认统一入口、旧文件工作区替代边界和实施
>
> 日期：2026-08-31
>
> 类型：现有受控本地知识工作区的产品与 WebUI 重构规格
>
> 上游规格：`../docs/specs/design/2026-08-28-controlled-local-knowledge-workspace-design.md`

## 1. 执行摘要

本设计把 WebUI 侧栏中并列的“审阅、知识、证据、导出、审计、本地文件”整合为一个一级入口“知识工作台”。领域服务、数据表、安全边界和独立失败语义保持分离；整合发生在用户任务、页面上下文和前端状态层。

新的产品结构是：

```text
主导航
└─ 知识工作台
   ├─ 概览
   ├─ 待处理
   ├─ 知识库
   ├─ 资料与证据
   ├─ 发布与导出
   └─ 审计记录
```

现有“受控本地文件工作区”不再作为一级产品页面。它保留为“资料与证据 > 本地资料”的只读兼容视图，直到 `legacy_files_contract` 能力门禁满足收缩条件。原始文件、邮件、附件和已有 Obsidian 笔记不移动、不改写、不删除。

## 2. 当前问题

当前后端已经具备完整的受控工作区能力：

- Candidate 审阅、详情与人工决策；
- Knowledge 当前版本与不可变修订历史；
- Resource、Evidence、流式内容读取和资源生命周期；
- 分类型、可解释、可降级的工作区搜索；
- Obsidian Projection 对账与冲突决策；
- Export 登记与状态读取；
- Audit 事件读取；
- Auto-Apply Shadow 结果；
- LocalSession、严格 Host、same-origin mutation、`request_id` 幂等和 `expected_version` 乐观锁。

但当前前端存在三层断裂：

1. **导航断裂**：六个领域对象被并列为一级菜单，用户需要先理解系统内部模型。
2. **任务断裂**：`WorkspacePanel` 只显示集合数量或错误信息，不能打开条目、查看证据或完成决策。
3. **上下文断裂**：候选、知识、证据、资源、投影、导出和审计之间没有稳定选择上下文与交叉跳转。

因此当前界面暴露了“系统有什么表和接口”，没有交付“用户如何把材料变成可信知识并安全发布”。

## 3. 产品目标与非目标

### 3.1 产品目标

1. 用户通过一个入口理解并完成从资料到知识再到发布的闭环。
2. 默认首页回答“现在需要我处理什么”，而不是展示内部对象清单。
3. 每一次判断都能按需查看证据、当前知识、差异、质量门禁和历史。
4. 每个对象都能回溯来源，并能跳转到后续投影、导出和审计结果。
5. 功能禁用、索引降级、迁移未完成和真实空数据具有不同呈现。
6. 小屏幕仍可通过逐层进入和返回完成核心审阅流程。
7. 旧文件浏览继续可用，但不再与知识工作台竞争产品心智。

### 3.2 非目标

- 不合并 Candidate、Knowledge、Evidence、Resource、Projection、Export 和 Audit 的后端领域模型。
- 不把 Obsidian 变成事实源。
- 不增加自由 Markdown 编辑器。
- 不提供任意目录浏览、任意上传或永久删除。
- 不改变邮件同步、日报、巡逻、行动项、线程回复和发送后验证语义。
- 不在本次重构中启用当前处于 disabled 或 shadow 的高风险 capability。
- 不删除 `/api/files`、`FilesPanel` 或存量目录。

### 3.3 产品与工程原则

本次重构遵循以下不可妥协原则：

1. **任务优先**：导航和页面围绕用户要完成的判断组织，不直接复制数据库表或服务名称。
2. **渐进披露**：列表先给出决策所需摘要，详情、证据和原始内容只在用户需要时读取。
3. **状态真实**：真实空数据、disabled、shadow、degraded、stale、needs action 和 failed 不互相冒充。
4. **可追溯**：关键结论、资源、人工决策、投影和导出都能回到稳定 ID 与审计事件。
5. **安全默认**：客户端不能扩大服务端允许的内容、动作、敏感级别或预览范围。
6. **可逆演进**：旧入口通过单点适配迁移，旧文件能力在独立门禁满足前继续只读可用。
7. **整洁架构**：领域 DTO、HTTP 客户端、应用状态、页面容器和展示组件职责分离；依赖方向由 UI 指向稳定接口，不让领域状态机依赖 React 组件。
8. **统一设计系统**：新增界面只使用统一 design token 与共享状态组件，不新增散落的颜色、字号、间距、圆角、阴影或动画常量。

## 4. 用户与核心任务

### 4.1 日常处理者

目标是快速判断候选是否应进入正式知识。其主路径是：

```text
知识工作台 → 待处理 → 选择候选 → 查看变化与证据 → 接受/拒绝/延期 → 查看结果
```

### 4.2 知识使用者

目标是找到可信结论、适用范围和证据。其主路径是：

```text
知识工作台 → 搜索或知识库 → 打开知识 → 查看当前修订、证据和历史
```

### 4.3 资料核验者

目标是确认原始材料是否可用、是否变化以及支撑了什么。其主路径是：

```text
知识工作台 → 资料与证据 → 资源/证据 → 安全预览 → 查看关联知识
```

### 4.4 发布与审计使用者

目标是确认投影、导出和人工决策的结果。其主路径是：

```text
知识工作台 → 发布与导出 → 处理冲突或查看产物 → 审计记录
```

## 5. 信息架构

### 5.1 主导航

侧栏删除以下独立入口：

- 审阅；
- 知识；
- 证据；
- 导出；
- 审计；
- 本地文件。

增加一个一级入口：

- 知识工作台。

邮件、今日、行动项、优先级规则和任务与日志维持独立一级入口。知识工作台不取代邮件阅读或运营处理。

### 5.2 工作台内部导航

内部采用常驻分段导航，顺序固定为：

1. **概览**：工作量、异常、能力状态和最近活动。
2. **待处理**：候选决策、知识冲突、投影外部变更和证据失效。
3. **知识库**：正式知识、当前修订、历史和关系。
4. **资料与证据**：Resource、Evidence 和本地资料兼容浏览。
5. **发布与导出**：Projection 与 Export。
6. **审计记录**：只读事件流。

内部导航可以显示服务端可证明的计数或状态徽标；没有准确数据时不显示 `0` 作为猜测。

### 5.3 旧入口兼容

`App` 只保留一个规范视图 `knowledge-workbench`。现有测试、书签或调用方使用的初始视图按以下规则映射：

| 旧视图 | 新分区 |
|---|---|
| `workspace-review` | `review` |
| `workspace-knowledge` | `knowledge` |
| `workspace-evidence` | `sources` |
| `workspace-exports` | `publishing` |
| `workspace-audit` | `audit` |
| `files` | `sources/local-files` |

兼容映射只存在于前端入口适配器中，不继续在侧栏暴露旧结构。

## 6. 页面设计

### 6.1 统一工作台外壳

`KnowledgeWorkbench` 负责：

- 工作台标题、说明和当前能力状态；
- 内部导航；
- 统一搜索入口；
- 当前分区、筛选、选择项和返回位置；
- 会话失效、降级、版本冲突和加载错误的统一呈现；
- 跨分区跳转。

各分区组件只负责自己的领域数据和动作，不直接修改主导航。

### 6.2 概览

概览按用户优先级展示：

1. 待决策候选、未解决冲突和投影待处理；
2. 失效、缺失、外部变化或不可验证的资源/证据；
3. 正式知识与最近修订；
4. 导出任务状态；
5. 工作区搜索、投影和迁移的 capability/degraded 状态；
6. 最近审计活动。

概览只返回聚合元数据，不读取正文、完整证据或二进制内容。为避免客户端并发抓取多个集合后仍无法得到准确总数，新增受会话保护的 `GET /api/workspace/overview`，响应进入 `workspace-api-v1.openapi.json` 并包含：

- `counts`：服务端可证明的各状态计数；
- `attention`：按严重度排序的有限待处理摘要；
- `capabilities`：工作区能力的 `disabled|shadow|enabled|contracted` 状态；
- `degraded`：各子系统的稳定错误码与说明；
- `recent_activity`：不含正文的有限审计摘要；
- `request_id` 和 `snapshot_version`。

### 6.3 待处理

桌面端使用三栏布局：

```text
┌────────────────┬────────────────────────────┬──────────────────┐
│ 待处理列表     │ 候选/知识/证据详情         │ 质量与决策       │
│ 类型与原因     │ 结论、范围、diff、历史     │ 门禁、证据、动作 │
└────────────────┴────────────────────────────┴──────────────────┘
```

交互要求：

- 默认优先级为冲突、外部双改、新知识、人工更新、维护事项。
- 每个候选展示“为什么需要人工处理”和“为什么未自动应用”。
- 详情按需读取 Candidate、Knowledge revision 和 Evidence，不预载完整资源。
- 接受、拒绝和延期必须显示影响摘要，并携带 `request_id`、`expected_version` 和可选 reason。
- 409 版本冲突后保留用户上下文，展示刷新动作，不自动覆盖或重放决定。
- 决策成功后更新当前列表、概览和关联知识；不整页刷新。
- Auto-Apply Shadow 只作为解释信息展示，不能转化为前端“强制应用”按钮。

### 6.4 知识库

知识库由列表、详情和历史组成：

- 列表展示标题、类型、状态、敏感级别、最近更新和证据数量；
- 详情展示当前 claim、context、implications、typed facts 和关联证据；
- 修订历史展示版本号、创建者、时间和内容差异；
- 搜索结果显示 `why_matched`、命中字段、证据数量和降级状态；
- archived、quarantined 等状态明确标注，不伪装成 active；
- 不提供自由正文编辑，复杂修改通过 Agent 形成新 Candidate。

### 6.5 资料与证据

该分区包含三个二级视图：

1. **资源**：按 kind、availability、lifecycle 和 sensitivity 浏览 Resource。
2. **证据**：从候选或知识跳转后展示 Evidence 定位、摘要、派生链和来源状态。
3. **本地资料**：嵌入现有 `FilesPanel`，保留附件、最新邮件笔记和历史笔记浏览。

资源动作只包括现有契约允许的 pin、unpin、archive、restore 和 export。内容通过受保护的 resource content 接口按需流式读取。未知二进制、HTML、SVG、Office 和压缩包遵循 attachment 策略；前端不根据扩展名自行放宽预览。

“本地资料”明确标注为兼容视图；它使用 `/api/files`，不产生新知识、不绕过 Resource/Evidence 服务，也不成为新功能依赖。

### 6.6 发布与导出

Projection 与 Export 合并在同一分区，因为两者都是正式知识的外部呈现，但使用独立列表和状态：

- Projection 展示目标、当前 revision、外部状态、冲突数量和敏感级别；
- Projection 冲突只提供契约允许的 adopt external、restore projection、keep deleted、disable projection；
- Export 展示来源资源、状态、敏感级别、创建时间和可用产物；
- 新导出从 Resource/Knowledge 上下文发起，用户不填写物理输出路径；
- `sent_unverified`、`needs_action`、`dead_letter` 和 `disabled` 不归并为普通失败。

### 6.7 审计记录

审计是只读解释视图，不是普通工作流终点。它展示：

- 事件类型、对象类型与不透明 ID；
- actor、时间和 reason code；
- 前后状态摘要；
- 跳转到仍存在的 Candidate、Knowledge、Resource、Projection 或 Export。

审计页不显示正文、附件内容、物理路径、SQL、凭据或原始第三方响应。

## 7. 跨视图联动

工作台维护一个类型化选择上下文：

```text
candidate → evidence/resource → accepted knowledge → projection/export → audit
```

支持以下稳定跳转：

- 候选 → 目标知识、证据、资源和审计；
- 知识 → 修订、证据、投影、导出和审计；
- Evidence → Resource 和关联知识；
- Resource → 来源、Evidence、导出和审计；
- Projection/Export → 来源 Knowledge/Resource 和审计；
- Audit → 对象详情。

跳转传递不透明 ID 和目标分区，不传递物理路径、正文或未经验证的对象副本。

## 8. 数据访问与状态管理

### 8.1 类型化客户端

新增工作区前端客户端模块，统一处理：

- collection 响应、`next_page_token`、`snapshot_version` 和 `degraded`；
- 平铺错误体与 `request_id`；
- `credentials: same-origin` 和 `cache: no-store`；
- AbortController 取消过期列表/详情请求；
- mutation 的 `request_id`、`expected_version` 和幂等结果；
- 401 会话失效、409 版本冲突、503 降级的类型化错误。

组件不得各自复制 `fetch().then(response.json())` 和错误字符串拼接。

### 8.2 选择与刷新

- 列表刷新保留当前有效选择；对象消失或不再匹配时给出明确说明。
- 详情请求以对象 ID 和 version 为身份，避免旧响应覆盖新选择。
- mutation 成功后只失效受影响的 overview、collection 和 detail 数据。
- page token 失效时回到第一页并说明原因，不静默展示混合快照。
- 禁用能力不发起对应副作用请求。

### 8.3 搜索

工作台顶部搜索只查询 Knowledge 和 Evidence，并展示类型与 `why_matched`。邮件搜索继续位于邮件工作区。搜索降级时保留可用结果并显示 `degraded_reason` 与 fallback 类型；空结果和降级结果不得使用相同空态。

## 9. 响应式与可访问性

- 宽屏保留三栏审阅；中等宽度合并详情与决策；窄屏按列表 → 详情 → 决策逐层进入。
- 窄屏必须提供明确返回按钮，并恢复先前列表滚动和筛选状态。
- 内部导航使用可访问的 tab/tabpanel 或等价 landmark，当前项同时具有视觉和语义状态。
- 状态不能只靠颜色表达；敏感级别、降级和冲突均提供文字。
- 所有 mutation 按钮具备处理中、成功、失败和不可用状态，防止重复提交。
- 键盘焦点在切换分区、打开详情、关闭详情和完成决策后移动到可预测位置。

## 10. 空态与错误语义

统一支持以下状态：

| 状态 | 用户呈现 |
|---|---|
| 真实空数据 | 说明当前没有需要处理或尚无资产 |
| capability disabled | 说明能力未启用，不把它描述为故障 |
| shadow | 说明仅观察、不执行正式副作用 |
| degraded | 展示稳定原因、仍可用范围和重试动作 |
| migration not ready | 展示迁移状态与安全恢复入口 |
| local session expired | 提示通过受控入口重新打开 WebUI |
| version conflict | 保留上下文，要求刷新后重新判断 |
| resource unavailable | 展示 missing/changed/unverifiable 的具体状态 |

所有错误展示对用户友好的中文说明，同时保留 request ID 供诊断；不展示敏感内部详情。

## 11. 技术边界与文件结构

前端目标结构：

```text
webui/src/workspace/
├─ api.ts                     类型化工作区 HTTP 客户端
├─ types.ts                   OpenAPI 对齐的前端 DTO 与错误类型
├─ navigation.ts              旧视图映射与内部分区定义
├─ state.ts                   纯函数状态转换、选择与失效规则
├─ KnowledgeWorkbench.tsx     统一外壳、搜索与分区状态
├─ WorkbenchOverview.tsx      概览
├─ ReviewWorkspace.tsx        审阅列表、详情与决策
├─ KnowledgeLibrary.tsx       知识列表、详情与修订
├─ SourcesEvidence.tsx        Resource、Evidence 与 FilesPanel 兼容入口
├─ PublishingCenter.tsx       Projection 与 Export
└─ AuditTrail.tsx             审计事件

webui/src/components/workspace/
├─ WorkspaceState.tsx         统一空态、禁用、降级和错误呈现
├─ WorkspaceBadge.tsx         状态、敏感级别和数量徽标
├─ WorkspaceList.tsx          可访问列表与选择态
└─ WorkspaceDetail.tsx        详情容器和窄屏返回语义

webui/src/styles/
└─ workbench.css              仅消费全局 token 的工作台布局与组件样式
```

现有 `WorkspacePanel.tsx` 在新组件覆盖原有占位用途后删除。`FilesPanel.tsx` 保留并作为兼容子视图复用。`App.tsx` 只负责一级视图编排，不继续为每个工作区领域对象建立条件分支。

后端只新增聚合概览接口及其服务查询；现有领域 mutation、内容读取和安全中间件不搬入新路由，也不复制业务状态机。

依赖规则固定为：

```text
展示组件 → 页面容器 → state 纯函数 / workspace api → HTTP contract
```

- 展示组件不调用 `fetch`、不生成 request ID、不解释服务端状态机。
- 页面容器不拼接物理路径、不绕过 workspace api、不复制 DTO 校验。
- `api.ts` 不依赖 React，返回类型化成功结果或稳定错误。
- `state.ts` 不做 IO，可以用小型单元测试验证选择保留、旧入口映射和 mutation 失效范围。
- 后端 overview 查询位于独立服务模块，路由只负责授权、参数、响应和错误映射。

### 11.1 统一 design token

现有 `:root` 色板、语义色、字体、圆角、阴影和动效 token 继续作为唯一视觉事实源。本次补齐通用间距、控制尺寸、面板宽度、焦点环和状态表面 token；名称表达语义或全局尺度，不以某个页面或组件命名。

新增工作台 CSS 必须满足：

- 颜色只使用 `--bg-*`、`--text-*`、`--border-*`、`--accent-*` 和状态语义 token；
- 字号和字重只使用 `--font-*`、`--weight-*`；
- 间距只使用统一的 `--space-*` 尺度；
- 圆角、阴影和动效只使用 `--radius-*`、`--shadow-*`、`--transition-*`；
- 焦点态使用共享 `--focus-ring`，不能只依赖浏览器默认或颜色变化；
- React 组件不新增视觉 inline style；动态布局值通过 class、data attribute 或 CSS custom property 的受控接口表达；
- 现有未触及页面不做全量样式迁移，避免把本功能扩张成全站重写；被本次修改的 Sidebar、工作台壳层和兼容容器必须迁移到 token。

验收时对新增/修改的工作台文件执行字面量扫描，禁止出现新的十六进制颜色、`rgb/rgba` 颜色、未 token 化的阴影和组件专属重复尺度。全局 token 定义文件本身除外。

## 12. 测试策略

实施遵循 RED → GREEN → REFACTOR，每项新行为先有失败测试。

### 12.1 前端单元与组件测试

- 侧栏只显示一个“知识工作台”，不显示六个旧一级入口；
- 旧 initial view 正确映射到新分区；
- 工作台内部导航、状态徽标和空态语义；
- 概览、候选详情、知识修订、资源/证据、投影/导出和审计的加载；
- candidate decision 的 request ID、expected version、防重复提交和 409 处理；
- 列表刷新不覆盖当前选择；
- 本地资料仍能浏览、预览和下载；
- 搜索正常、真实空结果和 degraded 结果；
- 窄屏逐层导航、返回和焦点恢复。
- 纯状态层覆盖旧入口映射、选择保留和 mutation 后精确失效。
- 展示组件不依赖 HTTP，可用类型化 props 独立验证。
- 新增/修改工作台样式不包含 token 定义之外的颜色和阴影字面量。

### 12.2 后端与契约测试

- `GET /api/workspace/overview` 的 OpenAPI/JSON Schema、Host/LocalSession 和最小响应字段；
- 聚合计数与数据库夹具一致，不读取正文和二进制；
- capability、shadow、degraded 和迁移状态准确；
- overview 不泄漏路径、正文、query、nonce、session 或凭据；
- 原有 review、candidate、knowledge、resource、evidence、search、projection、export 和 audit 契约不回归；
- `/api/files` 继续只读且受相同会话保护。

### 12.3 验收门禁

至少执行：

```text
npm run webui:test
npm run webui:build
npm test
npm run check:imports
npm run verify
git diff --check
```

并进行一次真实浏览器验证：宽屏与窄屏导航、关键详情、审阅决策确认、错误态、控制台和网络请求。

## 13. 渐进实施与回退

实施分为四个可独立验证的增量：

1. **统一入口与兼容映射**：只改导航和外壳，旧集合能力仍可访问。
2. **类型化读取工作台**：交付概览、知识、资料/证据、发布/导出和审计读取。
3. **审阅决策闭环**：交付三栏详情、证据按需读取和 mutation。
4. **清理占位层**：删除 `WorkspacePanel`，保留 `FilesPanel` 与 `/api/files` 兼容层。

任一阶段均可通过恢复旧 `App`/`Sidebar` 入口回退；数据库 schema 和现有领域状态不需要回滚。旧文件接口的最终 Contract 不属于本重构的完成条件，必须继续服从 `legacy_files_contract` 独立门禁。

## 14. 与既有规格的关系

本规格只替代上游规格第 12 节的 WebUI 导航与页面组织，并补充 `GET /api/workspace/overview` 聚合读取契约。上游规格中的领域模型、机器契约原则、LocalSession、严格 Host、敏感策略、幂等、乐观锁、流式内容、渐进迁移、capability gate、独立提交边界和验收门禁继续有效。

上游规格中“工作区包含审阅、知识、证据、导出、审计”仍作为能力范围成立，但这些能力改为知识工作台的内部任务视图，不再解释为六个并列一级入口。出现冲突时，本规格对 WebUI 信息架构和用户路径优先；上游规格对数据、安全、API 和迁移不变量优先。

## 15. 完成定义

同时满足以下条件才可声明本次优化完成：

1. 侧栏只有一个“知识工作台”一级入口，六个旧入口不再并列。
2. 用户可以在一个工作台内完成概览、搜索、审阅、知识阅读、证据核验、发布/导出和审计查看。
3. Candidate 人工决策通过现有幂等、版本和审计契约完成，没有前端绕过路径。
4. “受控本地文件工作区”作为“本地资料”兼容子视图继续可用，存量文件零移动、零改写、零删除。
5. 所有跨视图跳转使用不透明 ID，物理路径和正文不进入导航状态。
6. disabled、shadow、degraded、迁移未就绪、真实空数据和版本冲突得到不同呈现。
7. 宽屏与窄屏核心路径、前端测试、后端契约测试、构建与仓库门禁全部通过。
8. 工作区既有安全、敏感策略、迁移、独立提交和兼容不变量没有回归。
