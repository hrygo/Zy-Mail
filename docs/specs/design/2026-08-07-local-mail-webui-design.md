---
title: 本地邮件 WebUI 技术方案
date: 2026-08-07
status: reference
---

# 本地邮件 WebUI 技术方案

**日期：** 2026-08-07  
**状态：** 已确认，待进入实施计划  
**范围：** `zymail` 本地单用户邮件查看与受控同步操作台

## 1. 目标与边界

在既有 Coremail 邮件自动化能力上建设一个仅本机运行的 WebUI：直接读取本地 SQLite 邮件数据库和已配置的文本文件目录，查看收件箱、发件箱、线程、行动项和邮件相关文本；并可手动触发受控的既有 CLI 同步任务。

本方案追求低操作成本与长期可维护性，而非将邮件系统改造成公网服务。运行时必须由 Node 服务自行托管，不依赖 Nginx、容器编排或外部 SaaS。

### 1.1 成功标准

1. 用户只需运行 `zy-mail webui`，即可在默认浏览器打开本地操作台。
2. 收件箱、发件箱、筛选、搜索、邮件详情、线程和已解析附件文本可在不调用 Shell 的前提下读取。
3. 同步类任务可以从 UI 明确触发、显示实时日志、显示最终结果，并自动刷新相关数据。
4. 服务只接受来自本机回环地址的连接；无登录页、无用户体系、无局域网或公网访问。
5. UI 不能读取凭据、session、任意本地路径，也不能执行任意 Shell 或未登记的 CLI 子命令。

### 1.2 明确不做

- 网页内撰写或发送邮件。
- 网页内撤回邮件。
- 自动运行日报、部署 Obsidian、发送飞书卡片等复合外部副作用任务。
- 多用户、账号登录、远程访问、移动端适配优先级。
- 全文搜索引擎、云端同步、AI 自动分析重写。
- 直接渲染不可信邮件 HTML。

## 2. 方案选择

采用 B 方案：**React + TypeScript + Vite 前端，Fastify 本地 Node 服务**。

React 用于承载会持续增加的页面、筛选、状态和任务交互；TypeScript 将筛选条件、邮件 DTO、文件目录和任务参数固化为可检查的契约；Vite 仅负责开发热更新和生产静态构建。Fastify 同一进程提供 API、SSE 日志流及 Vite 产物，不额外部署 Nginx。

不采用 Next.js 或 SSR。此工具不需要 SEO、边缘渲染、公开首屏性能或服务端组件；增加 SSR 框架会带来运行时、路由和部署复杂度，却不能改善核心的本地邮件工作流。

不采用原生 JavaScript 单页应用。原生方案首版更快，但邮件筛选、线程详情、文件预览、任务状态和后续批处理会让状态与组件边界快速失控。React 方案的初始投入更高，但长期维护收益更大。

### 2.1 选型依据

- React 官方已不建议新项目继续使用 Create React App，并认可在不适合完整框架时使用 Vite 等构建工具。[官方说明](https://react.dev/blog/2025/02/14/sunsetting-create-react-app)
- Vite 生产构建产出可由普通静态服务器直接托管的静态资源。[Vite 构建文档](https://vite.dev/guide/build)
- Fastify 生态提供 `@fastify/static` 和 SSE 支持，适合单进程本地托管静态资源与实时任务日志。[Fastify 生态](https://fastify.dev/docs/latest/Guides/Ecosystem/)

### 2.2 依赖原则

所有新增依赖使用与当前 Node `>=22.13` 兼容的稳定版本，并锁定于 `package-lock.json`。

| 领域 | 依赖 | 用途 |
| --- | --- | --- |
| 服务端 | `fastify`、`@fastify/static`、SSE 插件 | 本地 API、前端产物、任务日志 |
| 前端 | `react`、`react-dom`、`react-router` | 组件、页面与导航 |
| 服务端状态 | `@tanstack/react-query` | 查询缓存、刷新、任务完成后失效 |
| UI | `tailwindcss`、精选 `shadcn/ui` 组件 | 可维护的本地组件与一致交互 |
| 校验 | `zod` | API 请求、任务参数、配置边界 |
| 测试 | `vitest`、React Testing Library | 新 UI 单元与组件测试 |

不在首版引入 Redux/Zustand、WebSocket、SSR 或全局事件总线。React Query 负责服务端数据状态；仅在出现跨页面且无法由 URL/组件状态表达的纯 UI 状态时，才评估轻量状态库。

## 3. 运行时架构

```text
浏览器
  └─ http://127.0.0.1:4390
       ├─ Vite build 静态资源
       ├─ /api/* JSON API
       └─ /api/jobs/:id/events SSE 日志流
                │
             Fastify（单 Node 进程）
       ├─ 邮件查询服务 → ~/.zymail/data/mail.db
       ├─ 文件浏览服务 → 受限文本根目录
       └─ Job Runner → node bin/zy-mail.js <已登记任务>
                              │
                       现有 Coremail HTTP API 管道
```

运行命令：

```bash
# 开发：Vite 热更新 + Fastify API
npm run webui:dev

# 生产构建：生成 webui/dist
npm run webui:build

# 生产运行：Fastify 托管 webui/dist 与 /api
zy-mail webui
```

`zy-mail webui` 只接受 `--port`、`--no-open` 等本地体验参数；服务 host 固定为 `127.0.0.1`，不提供监听 `0.0.0.0` 或自定义外网 host 的选项。启动后默认通过系统浏览器打开该地址。

生产构建的哈希静态资源采用长期缓存，`index.html` 不缓存。Fastify 对未知前端路由回退到 `index.html`，而 `/api` 未知路径返回 JSON 404，避免 SPA 回退吞掉 API 错误。

## 4. 代码组织与复用边界

```text
webui/
  src/                         # React + TypeScript 前端
    app/
    pages/
    features/mail/
    features/files/
    features/jobs/
    components/
  public/
  vite.config.ts

src/webui/
  server.js                     # Fastify 组装、固定回环监听（沿用现有 ESM）
  routes/
    health.js
    dashboard.js
    mail.js
    files.js
    jobs.js
  services/
    email-query.js              # 共享邮件查询实现
    file-browser.js             # 根目录解析与安全读取
    job-runner.js               # 串行任务、超时、取消、日志
    job-registry.js             # 唯一可执行任务清单
  schemas/
    mail.js
    files.js
    jobs.js
```

现有 `scripts/pipeline/query-emails.js` 重构为薄 CLI 适配层：将 SQL 查询和结果映射抽到 `src/webui/services/email-query.js`（或与 WebUI 无关的中立 `src/services/email-query.js`），CLI JSON 输出与 HTTP API 共用同一实现。这样避免网页通过 Shell 执行查询脚本，也避免维护两套 SQL。服务端沿用项目现有 ESM JavaScript，前端继续使用 TypeScript；共享 API 契约由 Zod schema 和自动生成的 TypeScript 类型维护。

已有抓取、回补和同步脚本不迁移到网页层。WebUI 仅将它们作为用户明确发起的、受控的 CLI 任务运行，保持现有 CLI 为服务器同步唯一真源。

## 5. 页面与交互

### 5.1 页面结构

| 页面 | 主要能力 |
| --- | --- |
| 概览 | 收/发件总量、P0/P1/P2、待办、最近同步和错误状态 |
| 收件箱 | 列表、日期/发件人/优先级/附件/线程筛选、分页、搜索 |
| 发件箱 | 与收件箱一致的阅读与搜索体验，按 `direction='outbound'` 查询 |
| 邮件详情 | 纯文本正文、收发件人、附件、行动项、同线程和关联邮件 |
| 文件中心 | 邮件摘要、归档摘要、已解析附件文本的树形浏览与安全预览 |
| 任务中心 | 可运行任务、影响提示、确认、实时日志、运行历史、取消入口 |
| 本地状态 | 数据库路径、最后同步、会话状态、服务版本；不显示凭据内容 |

列表筛选状态写入 URL 查询参数，因此刷新、复制链接和浏览器前进后退均能还原阅读上下文。邮件详情使用稳定邮件 ID 路由。任务完成后，React Query 精确失效受影响的邮件列表、概览和任务历史查询，而非整页刷新。

### 5.2 正文与文件显示

邮件正文首版只显示 `text_body`，按文本安全转义。若未来需要 HTML 阅读模式，应采用隔离 sandbox iframe 与严格清洗策略，不能直接将邮件 HTML 注入 React DOM。

文本文件预览仅支持 `../.md`、`.txt`、`.json`、`.log` 和解析器生成的可读文本；单文件默认上限 2 MiB，超出则显示下载/外部打开提示。Markdown 按安全渲染规则显示，不允许内嵌原始 HTML 或远程资源自动加载。

## 6. API 契约

所有 API 使用 `/api` 前缀、JSON 请求/响应和分页游标或明确的 `limit/offset`。页面不直接访问 SQLite 或本地文件系统。

| 方法与路径 | 功能 |
| --- | --- |
| `GET /api/health` | 服务、数据库、会话的摘要状态 |
| `GET /api/dashboard` | 概览数据 |
| `GET /api/emails` | 按方向、关键词、日期、级别、附件、线程筛选的分页列表 |
| `GET /api/emails/:id` | 单封邮件、附件、行动项、线程摘要 |
| `GET /api/emails/:id/thread` | 完整线程 |
| `GET /api/files/roots` | 可读文件根目录的逻辑名称 |
| `GET /api/files?root=:root&path=:path` | 安全目录列表或文本预览 |
| `GET /api/jobs` | WebUI 任务历史与当前状态 |
| `POST /api/jobs` | 提交已登记的同步任务 |
| `GET /api/jobs/:id/events` | SSE 日志与状态事件 |
| `POST /api/jobs/:id/cancel` | 请求终止可取消的任务 |

邮箱筛选参数和任务参数均由 Zod 校验。错误统一采用 `{ code, message, details? }` 格式；`details` 不包含 session、Cookie、密码、完整环境变量或未脱敏的命令行。

## 7. 任务执行设计

### 7.1 白名单

首版只在 `job-registry` 中登记下列任务。任何页面参数均不能改变实际可执行文件、工作目录或追加未注册的参数。

| UI 任务 | CLI 命令 | 风险提示 |
| --- | --- | --- |
| 同步未读收件邮件 | `zy-mail fetch` | 会将服务器未读邮件标为已读 |
| 同步已发送邮件 | `zy-mail fetch-sent` | 只更新本地发件索引 |
| 回补历史邮件 | `zy-mail backfill --days N` | `N` 限制为 1–365 |
| 同步邮件线程 | `zy-mail sync-threads` | 写入本地线程关联 |
| 同步已读状态 | `zy-mail sync-read-state` | 修正本地已读状态 |
| 同步企业通讯录 | `zy-mail sync-contacts` | 可能耗时较长 |
| 重新登录邮件系统 | `zy-mail login` | 启动既有浏览器登录与 2FA |

`patrol`、`daily`、`deploy`、`send-feishu`、`send`、`recall` 及任意自定义命令不在首版注册表中。

### 7.2 Job Runner

任务由单进程队列串行运行；任务历史和裁剪后的日志持久化到 `mail.db` 的独立 `webui_jobs` 表，不能借用或误改现有邮件 `runs` 的语义。每条任务持久化 `id`、`type`、`requested_at`、`started_at`、`finished_at`、`status`、`exit_code`、`summary` 和受限日志内容。

Runner 使用 Node `spawn(process.execPath, [binPath, ...args], { shell: false })`，固定项目根目录为 `cwd`。Node 官方文档指出 `exec()` 会经由 Shell 解释命令，而 `execFile()` 默认不启动 Shell；本设计不用 Shell 拼接命令。[Node child process 文档](https://nodejs.org/api/child_process.html)

每个任务有登记的超时、允许参数、可取消性和完成后失效的查询键。stdout/stderr 以固定大小分段写入并通过 SSE 推送；日志总量设置上限，超出后保留尾部并记录截断标记。任务失败不等同于同步成功，UI 只在退出码为 0 且数据库刷新检查通过后显示“完成”。

为避免 WebUI、launchd 巡逻和终端 CLI 并发写入，新增可被现有可写管道与 WebUI 共同使用的进程锁。锁文件记录 PID、任务类型和启动时间；检测到过期 PID 时按明确规则恢复，不能永久阻塞后续同步。

## 8. 本地安全模型

无登录鉴权不等于无安全边界。WebUI 运行在拥有邮件数据与同步能力的本机，因此需要防止其他网页或本机进程诱导浏览器执行操作。

1. Fastify 固定监听 `127.0.0.1`，不监听 IPv6 通配或局域网地址。
2. 前端、API 与 SSE 同源；不启用 CORS。
3. 只有 `POST` 可以改变状态；所有写请求要求 `Content-Type: application/json`、预期的 `Origin`、专用 `X-ZYMail-UI` 请求头，并拒绝跨站 Fetch Metadata。
4. 服务器拒绝 `GET` 状态变更、表单编码和未知 `Host`；启动时生成并内嵌一次性页面访问 nonce，作为附加的本地请求证明，不作为用户登录机制。
5. 文件服务使用逻辑根目录，不接收绝对路径。对 `realpath` 后的路径再次验证必须仍在已配置根目录下，以阻断 `..` 和符号链接逃逸。
6. 明确排除 `config.toml`、`api-session.json`、SQLite 原始文件、浏览器 profile、凭据及所有未声明路径。
7. 邮件 HTML、Markdown 原始 HTML 和文件内容均按不可信输入处理。

OWASP 建议状态变更接口不用 GET，并使用 Origin、Fetch Metadata 或自定义请求头抵御跨站伪造；该建议同样适用于本地无登录服务，因为跨站网页仍可能尝试请求 localhost。[OWASP CSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)

## 9. 配置与可观测性

新增可选 `[webui]` 配置节，默认不开启任何外部目录：

```toml
[webui]
port = 4390
open_browser = true
read_roots = [
  "~/.zymail/data/obsidian-output",
  "~/.zymail/data/obsidian-archive",
  "~/.zymail/data/attachments/parsed"
]
```

逻辑根目录名称由服务从路径末段生成；配置解析器现有的简单字符串数组即可读取该配置。若未来需要自定义显示名称，再扩展 TOML 解析与配置模型，而不是在首版引入不兼容的内联表。

启动日志只显示本地 URL、端口、版本和数据库可达性。服务健康检查区分“服务正常”“数据库不可达”“会话缺失/过期”“任务正在执行”，不会输出 session 内容。任务中心保存可诊断但经过脱敏和大小限制的日志。

## 10. 测试策略

| 层级 | 验证重点 |
| --- | --- |
| 服务单元测试 | Job 参数校验、命令注册表、文件路径逃逸、日志脱敏、任务状态迁移 |
| API 集成测试 | Fastify `inject()` 下的路由、Origin 拒绝、SQLite 临时库、SSE 事件顺序 |
| 前端组件测试 | 筛选 URL 同步、邮件详情、空态/错误态、任务确认与完成刷新 |
| 打包验收 | `webui:build` 后由 `zy-mail webui` 自托管，深链接刷新仍返回 SPA |
| 命令闭环测试 | fake CLI runner 模拟成功、失败、超时、取消和数据库变更；不连接真实邮箱 |

现有管道测试继续保持 Node 原生测试运行方式。新增 UI 测试不应修改“Pipeline 零 Playwright 依赖”的约束：浏览器测试若后续需要，限于 `webui/` 测试目录且不用于访问真实邮件系统。

## 11. 实施顺序

1. 建立 `zy-mail webui` 服务启动命令、Fastify 本地绑定、生产静态托管和健康检查。
2. 抽取邮件查询服务，建立只读邮件 API 与收/发件列表、详情、线程页面。
3. 建立受限文件浏览服务与文件中心。
4. 实现 Job Registry、共享运行锁、SQLite 任务历史、SSE 日志和任务中心。
5. 加入 Origin/Fetch Metadata、路径根目录、内容安全和日志脱敏防护。
6. 完成单元、集成、打包验收及本地真实数据的人工验收。

每一步均可独立验证；只有任务执行层需要触碰现有 CLI 运行协调，其余阅读能力不改变既有同步管道。

## 12. 验收清单

- [ ] `zy-mail webui` 在本机打开 `http://127.0.0.1:4390`，未使用 Nginx。
- [ ] 收件和发件邮件在各自列表中正确显示，并能检索、筛选、查看详情和线程。
- [ ] 页面刷新与深链接可恢复正确路由。
- [ ] UI 只能查看声明的文本根目录，所有路径逃逸尝试返回拒绝。
- [ ] 任务中心只显示登记任务，`fetch` 明示“将标记已读”。
- [ ] CLI 日志可实时显示，失败、超时、取消与成功状态可区分。
- [ ] 同步成功后邮件/概览数据刷新；不能只以“任务已启动”作为成功。
- [ ] 服务拒绝非回环监听、跨站写请求、未登记命令和含敏感信息的响应。
- [ ] 构建产物由 Node/Fastify 单进程稳定托管，无 Nginx 依赖。
