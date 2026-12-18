# 邮件搜索索引可靠性优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复历史邮件因 FTS 未回填而无法搜索的问题，并建立可验证、可降级、可后台重建的邮件搜索索引生命周期。

**Architecture:** `emails` 保持唯一事实源；FTS5 使用 external-content + trigram，仅作为可重建派生索引。普通 schema 初始化不创建或同步重建 FTS。搜索先判断“能力 + schema 版本 + ready 状态”，3 个及以上 Unicode 字符走 FTS，1–2 个字符和 FTS 未就绪时走转义后的参数化 `LIKE`。CLI 负责显式 status/rebuild/disable，WebUI 空闲时通过可注入的后台调度器启动独立重建进程；状态写入 `webui_meta`，索引锁只串行化索引维护，不删除或覆盖邮件数据。

**Tech Stack:** Node.js 24 `node:sqlite` / `DatabaseSync`、SQLite FTS5 trigram、Fastify、Node test runner、Vitest、Vite。

## Global Constraints

- 直接在当前分支执行，不创建 worktree，不回退或覆盖既有用户改动。
- 所有 SQL 参数化；FTS 查询词、LIKE 通配符和搜索长度在边界处处理。
- FTS 创建、迁移、重建不进入通用 `initSchema()`；SQLite/FTS5 不可用时搜索必须自动降级到 `LIKE`。
- FTS 只索引 `subject`、`text_body`、发件人和收件人字段；不索引 HTML 原文、附件二进制、凭据或 session。
- 任何“完成/修复”结论前执行原始复现、聚焦测试、Node 全量测试、WebUI 测试、构建和最终 diff 审查。
- 不修改与本任务无关的认证、发送、同步和用户配置逻辑；不执行真实邮箱数据迁移作为测试步骤。

---

## 1. 建立可测试的索引生命周期与迁移契约

- [x] 在 `src/db/index.js` 移除通用 `initSchema()` 中旧的 FTS 建表/触发器副作用，保留 `emails`、`webui_meta` 等源表初始化。
- [x] 添加 external-content FTS schema helpers：`createSearchIndexSchema(db)`、`dropSearchIndexSchema(db)`、`rebuildEmailsFts(db)`、`checkSearchIndexIntegrity(db)`；显式删除旧触发器/旧普通内容表后再创建当前版本 schema。
- [x] 添加固定索引常量和 `webui_meta` 状态读写：`SEARCH_INDEX_VERSION`、`search_index_version`、`search_index_status`、`search_index_started_at`、`search_index_completed_at`、`search_index_last_error`；状态至少区分 `missing`、`building`、`ready`、`failed`、`disabled`、`degraded`。
- [x] 让 `isFtsAvailable()` 保持兼容性语义，并新增 `getSearchIndexStatus(db, options)` / `isSearchIndexReady(db)`，ready 必须同时满足当前 schema 和持久化 ready 状态；校验模式比较源表与 FTS 行数/rowid，并运行 FTS integrity-check。
- [x] 先在 `test/webui-fts-search.test.js` 增加历史数据、schema 迁移、完整性检查、触发器更新/删除和 disable 不损坏 `emails` 的失败测试，再实现上述 helper 使测试变绿。

## 2. 修正搜索语义与安全边界

- [x] 在 `src/webui/services/email-query.js` 将 keyword 查询改为 readiness-aware：3 个及以上 Unicode 字符使用绑定参数的 FTS MATCH，1–2 个 Unicode 字符或 FTS 未就绪使用带 `ESCAPE` 的参数化 LIKE；FTS 失败时仅本次查询降级，不返回空结果。
- [x] 保留现有分页、count/select 同一过滤条件，并在 FTS 路径使用 `bm25`、日期、id 的稳定排序；LIKE 路径使用日期、id 排序。
- [x] 在 `src/webui/routes/mail.js` 与相关 CLI 查询边界增加 keyword 长度上限和统一错误响应；不让空 keyword 触发 FTS，不把超长或非法输入拼入 SQL。
- [x] 增加回归测试覆盖 1/2 字符、3 字符、历史未索引、FTS 表缺失、FTS partial/failed、`%`/`_`/反斜杠字面量和 count/page 一致性。

## 3. 实现可恢复的索引 CLI 和跨进程锁

- [x] 新增 `src/services/search-index-lock.js`，使用原子创建、PID/时间戳、可恢复陈旧锁和 `finally` 释放；锁只保护索引维护，不能删除或阻塞读取邮件事实源。
- [x] 新增 `scripts/pipeline/search-index.js`，实现 `status [--verify] [--json]`、`rebuild [--background] [--json]`、`disable [--json]`；rebuild 流程为加锁→标记 building→迁移/重建→完整性校验→标记 ready，失败回滚并记录受限错误，退出码反映结果。
- [x] 在 `bin/zy-mail.js` 注册 `search-index` 命令和帮助文本；status 只读，disable 只删除派生 FTS 表/触发器并保留 `emails`。
- [x] 新增 `test/search-index-cli.test.js` 和锁测试，覆盖 CLI JSON 契约、失败恢复、重复 rebuild、disable/rebuild、陈旧锁和并发锁拒绝；测试使用临时持久化 SQLite，不触碰真实 `~/.zymail`。

## 4. 接入 WebUI 空闲后台重建与运行状态

- [x] 新增 `src/webui/services/search-index-scheduler.js`，设计为依赖注入的 timer/spawn/status/idle checker；仅对 missing/failed/degraded/旧版本索引尝试后台 rebuild，ready/disabled 不启动，已有同步 job 运行时延后。
- [x] 在 `src/webui/server.js` 接入 scheduler 生命周期；持久化数据库启动后异步尝试，内存数据库不拉起子进程；关闭 WebUI 时停止 timer/子进程监听。
- [x] 在 `src/webui/services/status-service.js` 增加 `search.index` 组件，展示 ready/building/degraded/failed/disabled，并明确当前是否降级 LIKE；更新 `webui/src/types.ts`（如需要）和状态组件测试。
- [x] 增加 `test/webui-search-index-scheduler.test.js`、状态 API 回归测试和必要的 Vitest 类型/渲染测试，验证空闲门控、失败可观测、关闭清理和现有 status/health 契约不破坏。

## 5. 文档、回归验证与交付

- [x] 更新面向用户的 CLI/故障排查文档，说明首次历史回填、状态检查、手动重建、禁用后的 LIKE 降级和 1–2 字符搜索限制；不写入本机 wrapper、凭据或真实路径。
- [x] 运行原始“已有 emails、FTS 空表、输入关键词”的最小复现，确认历史邮件可搜；运行聚焦 Node 测试、`npm run test:node`、`npm run webui:test`、`npm run webui:build`、`npm run verify` 和仓库规定的完整测试门禁。
- [x] 使用 `code-review-and-quality` 复查 SQL 参数化、状态转换、触发器一致性、锁释放、后台进程退出和错误脱敏；检查 `git diff` / `git status`，只报告本任务文件及验证证据。
