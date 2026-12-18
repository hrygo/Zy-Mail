---
title: WebUI 只读邮件工作台能力补齐技术方案
date: 2026-08-09
status: reference
---

# WebUI 只读邮件工作台能力补齐技术方案

**日期：** 2026-08-09  
**状态：** 设计已口头确认，待书面核阅  
**范围：** 在现有 ZyMail WebUI 上补齐高 ROI 的读取闭环，并保留两类同步与行动项完成这三项受控写操作

## 1. 产品定位与授权边界

WebUI 继续定位为本机单用户的邮件读取工作台。它负责快速查看邮件、完整线程、附件、行动项、同步状态和受控本地文件，不承担 Agent 的语义分析、邮件写作、复杂自动化编排或运维修复职责。

WebUI 允许的状态变更只有：

1. 用户明确确认后运行“同步收件”；该操作复用 `zy-mail fetch`，会将服务器未读邮件标记为已读。
2. 用户明确发起“同步发件”；该操作复用 `zy-mail fetch-sent`，写入本地发件索引。
3. 用户明确确认后将行动项从 `pending` 标记为 `done`；若已关联飞书任务，则复用现有任务闭环语义同步完成状态，并向用户显示同步结果。

以下操作继续只由 Agent、CLI 和 Skill 承担：

- 撰写、发送、回复、转发和撤回邮件。
- 新建、编辑、跳过、重新打开行动项。
- 历史回补、附件提取、线程修复、通讯录同步、已读状态修复。
- 日报、巡逻、Obsidian 部署、飞书卡片发送及任意自定义命令。

## 2. ROI 选择

采用“现有架构上的读取闭环补齐”，不引入 React Router、React Query、SSE、全局状态库或新的前端组件库。

理由：当前 Fastify + React + 轮询模型已经能稳定承载本地单用户工作台。主要损失来自附件数据未落库、线程只显示摘要、行动项缺少全局入口、本地文件过滤与真实附件类型错位，以及同步结束后不能可靠刷新。修复这些断点的用户收益明显高于重写前端状态架构。

实施优先级：

| 优先级 | 能力 | 用户收益 | 实施风险 |
| --- | --- | --- | --- |
| 1 | 附件元数据完整性与图片代理安全 | 消除“显示有附件但详情为空”和认证 Cookie 泄漏风险 | 中 |
| 2 | 附件安全预览与下载 | 邮件详情内直接读取实际材料 | 中 |
| 3 | 完整线程阅读 | 减少跨邮件反复跳转 | 低 |
| 4 | 全局行动项与完成闭环 | 在工作台发现并关闭简单任务 | 中 |
| 5 | 同步结果可靠刷新与历史状态 | 保证实时性和结果可诊断 | 低至中 |
| 6 | 文件中心格式补齐 | 让附件目录与实际文件一致 | 低 |

## 3. 总体架构

```text
React WebUI
  ├─ 邮件列表与详情
  ├─ 完整线程视图
  ├─ 附件预览/下载
  ├─ 行动项中心（读取 + pending→done）
  ├─ 文件中心
  └─ 同步状态与日志
          │
          ▼
Fastify 本地服务（127.0.0.1）
  ├─ email-query        只读邮件/线程/行动项查询
  ├─ attachment-store   附件元数据写入与本地文件解析
  ├─ attachment-reader  受限预览/下载
  ├─ action-item-service 行动项完成闭环
  ├─ file-browser       受限文件目录
  └─ job-manager        fetch/fetch-sent 状态管理
          │
          ├─ SQLite mail.db
          ├─ ~/.zymail/data/attachments/parsed
          └─ 既有 CLI / Coremail HTTP API / lark-cli
```

所有读取接口使用 `GET`。同步与行动项完成使用 `POST`，并继续要求本机同源、自定义请求头、JSON 请求体和 Fetch Metadata 校验。浏览器不能提交命令名、文件路径或 Shell 参数。

## 4. 附件数据完整性

### 4.1 共享附件元数据写入

新增中立服务 `src/services/attachment-store.js`，提供：

```js
upsertAttachmentMetadata(db, emailId, attachments)
```

输入中的每条附件规范化为：

```js
{
  remoteId,
  filename,
  mimeType,
  size,
  parsedPath,
  contentSummary,
  category,
}
```

匹配优先级为：

1. 同一邮件下相同的非空 `remote_id`。
2. 同一邮件下相同 `filename`。
3. 无匹配时新增记录。

更新不得清空已有 `parsed_path`、`content_summary`、MIME 类型和远程 ID。`fetch-unread`、`fetch-sent`、`mail-patrol` 和 `extract-attachments` 复用该服务，避免各自维护不同的插入规则。

`fetch-unread` 在已取得 `readMessage` 附件列表后立即写入元数据，即使尚未下载文件，WebUI 也能正确显示附件名称、类型、大小和“尚未提取”状态。后续再次获取同一邮件时，按文件名为历史记录补充 `remote_id`。

### 4.2 历史数据策略

数据库迁移不伪造远程 ID，也不在 WebUI 的 `GET` 请求中访问 Coremail 或修改数据。

历史记录按以下方式逐步修复：

- 新一轮收件、发件或巡逻读取到邮件时机会式补齐 `remote_id`。
- `zy-mail extract` 再次读取目标邮件时更新已有附件记录，而不是因文件名存在而跳过。
- 尚未补齐但本地文件存在的记录仍可预览和下载。
- 既没有本地文件也没有远程 ID 时，WebUI 显示“附件尚未提取，请使用 Agent 或 `zy-mail extract`”。

## 5. 附件读取与本地文件

### 5.1 附件 API

新增：

| 方法与路径 | 功能 |
| --- | --- |
| `GET /api/attachments/:id/meta` | 返回脱敏元数据和可用操作 |
| `GET /api/attachments/:id/content` | 内联预览安全格式 |
| `GET /api/attachments/:id/download` | 下载本地已提取文件 |

附件 ID 只作为 SQLite 行 ID 查找元数据，不直接传给 Coremail。`GET` 接口只读取本地已存在文件，不触发远程下载或数据库更新。

服务端从数据库取得 `parsed_path` 后执行：

1. 文件存在性检查。
2. `realpath` 后确认位于 `paths.attParsed` 或声明的附件根目录内。
3. 根据文件签名和扩展名确定 MIME，不能只信任数据库字段。
4. 拒绝 HTML/SVG 内联执行；它们只能以下载方式返回。
5. 下载响应使用清洗后的原始文件名和 `Content-Disposition: attachment`。

可内联预览：PNG、JPEG、GIF、WebP、BMP、PDF、纯文本、Markdown、JSON 和日志。Office、ZIP、HTML、SVG 及未知二进制只允许下载，并继续展示数据库中的内容摘要。

### 5.2 邮件详情附件体验

附件卡片显示文件名、类型、大小、摘要和以下互斥状态：

- 可预览：显示“预览”和“下载”。
- 仅可下载：显示“下载”。
- 尚未提取：显示 Agent/CLI 提取提示。
- 本地文件丢失：显示明确错误，不自动访问远端。

前端和 API 不再返回或展示 `parsed_path` 绝对路径。

### 5.3 文件中心

文件中心继续限制为三个逻辑根目录，但目录列表不再隐藏 PDF、图片和 Office 文件。每个条目返回 `previewKind` 与 `downloadable`：

- 文本、Markdown、JSON、日志使用现有文本预览。
- 图片和 PDF 使用安全内联预览。
- Office、ZIP、HTML、SVG 和未知格式只允许下载。
- 单个文本预览继续限制 2 MiB；二进制文件不读取进 JSON。

路径穿越、符号链接逃逸、隐藏文件和未声明根目录继续拒绝。

## 6. 完整线程阅读

扩展 `getThread()` 的返回对象：

```js
{
  thread_id,
  count,
  emails: [{
    id,
    subject,
    direction,
    from_name,
    from_addr,
    to_list,
    cc_list,
    date,
    text_body,
    level,
    attachment_count,
    action_count,
  }],
}
```

线程页签实际调用 `/api/emails/:id/thread`，按时间升序显示包含当前邮件的完整列表。默认展开当前邮件，其余邮件显示方向、发件人、时间和正文摘要，可单独展开正文。附件和行动项数量可跳转到对应邮件详情，但不在一个线程请求中重复传输全部附件和行动项内容。

没有 `thread_id` 或只有一封邮件时，界面明确显示“单封邮件，无其他往来”，不把“0 封线程邮件”误当成异常。

## 7. 行动项中心与完成闭环

### 7.1 只读查询

新增：

```text
GET /api/action-items?status=pending|done|skipped|all&priority=high|normal|all
```

响应包含行动项 ID、描述、截止日期、优先级、状态、飞书关联状态，以及来源邮件 ID、主题、发件人和日期。默认显示 pending，排序规则为：高优先级在前、有截止日期在前、截止日期升序、创建时间降序。

前端增加“行动项”导航，提供状态和优先级筛选，可跳转来源邮件及完整线程。

### 7.2 完成操作

新增：

```text
POST /api/action-items/:id/complete
```

完成操作只允许 `pending → done`：

- `done` 再次完成返回幂等成功，不重复调用飞书。
- `skipped` 返回 `409 INVALID_TRANSITION`。
- 不提供跳过、编辑、删除、新建和重新打开接口。
- 请求必须通过与同步任务相同的本机同源校验。

将 `todo-manager.js` 中的完成逻辑抽取为 `src/services/action-item-service.js`，CLI 与 WebUI 共享：

```js
completeActionItem(db, id, { completeLinkedTask })
```

本地 SQLite 是行动项状态的主记录。事务先验证状态并更新本地记录；若存在 `feishu_task_id`，事务提交后调用既有飞书完成操作。响应明确区分：

```js
{
  actionItem,
  feishu: "completed" | "not_linked" | "failed",
  warning,
}
```

飞书失败不回滚本地完成状态，避免外部短暂故障阻塞本地工作；UI 必须显示警告，并提示通过 Agent 或 `zy-mail sync-tasks` 重试同步。

前端完成按钮必须先展示确认框；若有关联飞书任务，确认文案明确说明会同时尝试关闭飞书任务。完成成功后刷新行动项列表、邮件详情和邮件列表中的待办计数。

## 8. 同步实时性与状态

继续只允许 `fetch` 与 `fetchSent` 两种 WebUI Job。现有 `POST /api/jobs` 白名单和同源防护保持不变。

新增 `webui_jobs` 表，持久化最近 50 次运行：

```text
id, type, status, started_at, finished_at, exit_code, log, error
```

状态为 `running|succeeded|failed|interrupted`。启动 WebUI 时，把遗留的 `running` 标记为 `interrupted`。日志保留尾部 64 KiB，不保存环境变量、Cookie、session 或命令参数外的敏感内容。

前端每 2 秒轮询当前任务。仅在任务进入终态后刷新 dashboard、邮件列表和当前邮件详情；不再固定等待 3 秒后假定数据已经同步完成。任务运行期间禁用重复启动按钮，服务端继续以单任务互斥作为最终保护。

收件同步保留二次确认和“会将服务器未读邮件标记为已读”的提示。发件同步无需二次确认，但必须展示运行状态和失败结果。

## 9. 邮件 HTML 与图片代理安全

图片代理只允许配置的 Coremail HTTPS origin：协议、主机和端口必须与 `config.webmail.base` 完全一致。认证 Cookie 绝不发送给后缀相似域名、其他子域、HTTP 地址或重定向后的不同 origin。

代理请求禁止自动跟随跨 origin 重定向，并设置响应大小上限。响应 MIME 必须为允许的图片类型，否则拒绝。

邮件正文清洗时：

- Coremail 内嵌图片继续改写为本地代理或本地附件 URL。
- 非 Coremail 的远程图片默认移除 `src`，显示“外部图片已阻止”占位，避免跟踪像素自动请求。
- 普通 HTTPS 链接仍可由用户主动打开，并保留 sandbox 与 `noopener noreferrer`。

## 10. 错误处理与可观测性

所有 API 错误保持：

```js
{ code, message, details? }
```

`details` 不包含绝对路径、Cookie、session、密码或完整命令行。前端分别展示：加载失败、资源不存在、尚未提取、格式不支持、同步失败和行动项外部同步警告，不把所有错误折叠成空态。

`GET /api/health` 增加数据库可读性、最近同步状态和当前运行任务摘要，但不主动连接 Coremail，也不改变 session 状态。

## 11. 测试策略

所有行为变更按 TDD 实施，先看到测试因缺失能力失败，再编写最小实现。

| 层级 | 覆盖内容 |
| --- | --- |
| 数据服务 | 附件 upsert、历史 remote ID 补齐、空值不覆盖、行动项状态迁移 |
| API | 附件路径约束、MIME/下载头、完整线程、行动项筛选与完成、同源拒绝 |
| 安全 | 精确 Coremail origin、Cookie 不外发、跨 origin 重定向拒绝、外部图片阻断 |
| Job | 状态持久化、重启 interrupted、日志上限、完成后刷新条件 |
| 前端 | 完整线程展开、附件状态、行动项筛选/确认/完成、同步终态刷新 |
| 回归 | 现有 WebUI 测试、全量 Node 测试、Vite 构建、`git diff --check` |

不增加 Pipeline Playwright 依赖。组件交互使用现有 Vitest + JSDOM；本地服务使用 Fastify `inject()` 和临时 SQLite/临时目录。

## 12. 实施分解

1. 共享附件元数据 upsert，并接入 fetch、sent、patrol、extract。
2. 修复图片代理精确 origin 与外部图片阻断。
3. 增加本地附件预览/下载 API，并改造邮件详情和文件中心。
4. 扩展线程 DTO 和完整线程组件。
5. 增加行动项查询、共享完成服务和前端行动项中心。
6. 持久化同步任务状态，并在终态刷新工作台数据。
7. 更新用户文档、产品文档、测试和验收证据。

每一步都应形成可独立验证的提交；不得顺带重构未涉及模块。

## 13. 验收标准

- 最新同步邮件的附件元数据与 `has_attachment` 保持一致；不再新增“有附件但详情为空”的记录。
- 历史附件在再次读取或提取时可补齐 `remote_id`，且不会产生同名重复行。
- 图片、PDF 和文本可安全预览；其他本地附件可下载；绝对路径不出现在 API 响应中。
- 完整线程包含当前邮件，按时间顺序读取，并显示方向、摘要、附件数和行动项数。
- 全局行动项可筛选、跳转邮件，并能经确认完成 pending 项；非法状态迁移被拒绝。
- 飞书任务完成失败时本地状态保持 done，UI 显示可操作的重试提示。
- 收件/发件同步结束后才刷新数据，运行状态在 WebUI 重启后仍可诊断。
- 图片代理不会向非配置 Coremail origin 发送认证 Cookie，外部邮件图片不会自动加载。
- `rtk npm test`、`rtk npm run webui:test`、`rtk npm run webui:build` 和 `rtk git diff --check` 全部通过。
- WebUI 不新增邮件发送、行动项编辑/跳过、附件远程提取或任意 CLI 执行能力。
