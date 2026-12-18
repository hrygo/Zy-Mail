# Zy-Mail v1.21 日常效率改善与实证驱动的 Agent 提效实施方案

> 核验日期：2026-11-23 | 基线：`main` @ `0f45615e`（`v1.20.4`） | 总体路线见 [`roadmap.md`](../specs/roadmap.md)

## 1. 目标、优先策略与量化基线

### 1.1 为什么先改善日常、反对盲目大改与盲目瘦身

在 [`roadmap.md`](../specs/roadmap.md) 规划的 `v1.20.5 → v2.0` 路线中，第一阶段（`v1.21`）选择**优先打通每日高频路径**，而不是上来重写前端架构或简单删减 Skill 上下文：

1. **高频体验收益最大**：用户每天反复触发“打开 WebUI 看收件/待办/更新 → 外部 Agent 检索邮件/线程/附件并起草 → UI 批准发送”，只要在高频路径上每少一次轮询等待、每少 2–3 轮 Agent 工具往返，日常体感就会立刻提升。
2. **上下文单纯“瘦身”不一定提效**：把关键参数边界、分页约束或精确错误诊断从 Skill/CLI 帮助里删掉，确实能压低单次静态字节数，但会逼着模型在多轮对话里靠猜参数、反复查 schema 或无效重试付出额外轮次（Extra Turns），反而成倍推高总 token 与端到端延迟。
3. **小步实证、低风险推进**：`v1.21` 在保持 SQLite 现有核心 schema 与 4,096 B help 棘轮兼容的前提下交付组合只读命令、自愈错误契约、热冷分层、SSE 实时事件流与邮箱批处理，不提前触发 `v2.0` 的大范围前端分包重构。

### 1.2 当前代码库量化基线（2026-11-23 实测）

| 观测面 | 实测指标 | 影响分析 |
| --- | --- | --- |
| **Skill 总体体积** | `skill/` 共 18 个文件，合计 `137,094 B` | 日常路由可按需读取，最大单文件是离线检索用的 `command-reference.md`（`30,687 B`） |
| **Skill 主要文件** | `SKILL.md`（`15,700 B`）、`knowledge-capture.md`（`17,090 B`）、`query.md`（`13,494 B`）、`daily.md`（`12,620 B`）、`send-and-reply.md`（`12,341 B`）、`artifact-contracts.md`（`9,721 B`） | 日报全路由按 `SKILL.md` 规定首次需加载 5 个文件合计 `68,625 B`（不含 `knowledge-capture.md` 为 `51,535 B`）；日常单封邮件问答也常需多次串行查询才能凑齐上下文 |
| **Scoped Help 基线** | 全量 73 个可达 `--help --agent-json` 载荷均在 `4,096 B` 以内 | 2026-11-05 已通过 `input_schema_command` 指针完成去重，主要瓶颈不再是帮助体体积，而是**跨命令多跳往返**与**失败后的自愈成本** |
| **WebUI 构建产物** | `webui/dist/assets/index-3ojZR-x4.js` 为 `1,082,034 B`（`~1.08 MB`），CSS 为 `468,600 B`（`~468.6 KB`） | 单 chunk 加载；拆分重构成本较高，列为 `v2.0`，但当前已接近浏览器端包体警戒线 |
| **WebUI 核心文件行数** | `webui/src/index.css`（7,603 行）、`MailDraftsPanel.tsx`（4,501 行）、`ComposeMailView.tsx`（4,403 行）、`workbench.css`（4,369 行）、`compose.css`（3,716 行）、`today.css`（3,666 行）、`App.tsx`（2,111 行）、`MailDetail.tsx`（2,060 行） | 交互功能改动需严格收敛触达面并做好组件隔离回归 |
| **WebUI 实时刷新** | `webui/src/App.tsx` 每 `15000 ms` 轮询 `/api/health` 比对 `dataVersion` | 新邮件、草稿/审批状态与同步任务结束最长有 15 秒感知滞后，且静息期持续空轮询 |
| **附件解析覆盖** | `src/parsers/` 仅实现 OOXML（`docx`/`xlsx`/`pptx`）与纯文本层 PDF | 缺少旧版 `.doc`/`.xls` 与扫描件 PDF 的精准状态区分及页图像读取桥（对应 Issue `#16`） |
| **Open Issues 积压** | GitHub 共 16 个打开 Issue：`#1`–`#4`、`#7`–`#13`、`#15`–`#19` | `#1`、`#3`、`#18` 属于高优稳定性与启动小修；`#2`、`#4`、`#13`、`#15`、`#17`、`#19` 属于迁移与安装/宿主机回归；`#7`–`#12` 与 `#16` 分别对应 `v1.22`/`v1.23` 领域轨道 |

---

## 2. 最佳实践深度调研与反模式论证：为什么单纯给上下文“瘦身”会降效

### 2.1 行业工程最佳实践（核验日期：2026-11-23）

结合 Anthropic 工程实践（*Writing Effective Tools for AI Agents*、*Effective Context Engineering for AI Agents*）以及 2025–2026 主流 CLI Agent Harness（如 Claude Code、OpenCode 等）在长会话工具调度与前缀缓存上的工程共识，得出五条关键结论：

1. **减少往返轮次（Turns）收益远大于削减静态字符**：在多轮 Agent 循环中，每新增一次工具调用轮次，模型都需要重新处理整段不断增长的对话历史与推理过程，并额外承受一次工具进程冷启动与网络 RTT 延迟。把 4–6 次串行 CRUD 查询（如先查邮件、再查线程、再拉行动项、再查附件、再查相关知识）合并为一个**意图级组合工具**（Composite Tool），直接返回高信噪比语义上下文而非只给外键 ID，端到端节省远超静态文本裁剪。
2. **过度压缩制造“盲猜 → 往复循环”（Over-Compression → Extra Turns）**：如果把分页上下限、关键枚举合法值、安全方向前提（如“只能撤回出站已发送邮件”）或必填字段契约从入口说明中强行删去，模型在执行前无法预知规则，只能在运行期试错：要么触发参数校验失败后补查 `schema`，要么取回过小页尺寸多跑数轮分页，要么因缺少恢复线索把同一失败命令连跑两三遍。
3. **可自愈错误回执（Actionable Error Feedback）**：高质量的工具失败返回不能只吐出一句模糊的 `COMMAND_FAILED`。错误载荷必须精确指出失败原因、期望格式/枚举范围、`retryable` 真值，以及可执行或可终止的确定性下一步（`next_action`），让模型在一轮之内修正参数或干净止损，而不是原地盲试。
4. **Prompt Caching 前缀稳定性（Prefix Stability）**：主流推理 API 对稳定的系统提示与前端静态上下文提供 50%–90% 的 KV Cache 成本与首 token 延迟折扣。**在回合中途动态改写前缀内容，或在静态 Skill 头部拼接动态时间戳/路径/计数，会直接击穿前缀缓存，使原本可被 90% 命中缓存的廉价读操作退化成高价未缓存重算**。正确的渐进披露是：**前缀保持逐字节稳定，静态部分做“热/冷内容路由分层”，动态事实按需落到对话尾部的工具返回中**。
5. **以完整配对端到端指标做裁决，而非单命令字节计数**：评判一次上下文/工具改动有效与否，只能看真实配对任务上的四个终局指标——**成功率（`success_rate`）、总对话轮次（`turns`）、端到端墙钟时间（`wall_time_ms`）与完整计费 token（区分 `cached_input`、`uncached_input`、`output`）**，并且不得用全体均值掩盖单项退化。

### 2.2 本仓库实证教训（来自既往评测报告）

本仓库已有的实测数据多次印证了上述行业规律——甚至记录了因为只看静态字节数而几乎做出错误回退的真实案例：

| 实证案例 | 来源记录 | 现象与测量冲突 | 真实机理与教训 |
| --- | --- | --- | --- |
| **案例 A：错误回执多花 39 token 却消除无限重试循环** | [`agent-entry-performance-report.md`](../specs/agent-entry-performance-report.md) §3 原因 B | 撤回失败回执从笼统的 `COMMAND_FAILED` / `"recall did not complete"` / `retryable: true` 改成精准的 `INPUT_INVALID` / `"email 36 is not an outbound sent email"` / `retryable: false`，单命令量具报 `+39 token（+7.4%）` 退化 | 泛化报错诱使 Agent 对永久非法操作循环重试；精准且诚实标记 `retryable: false` 的多出 39 token 反而直接终止无效回合、净省后续整轮重算 |
| **案例 B：指针承诺去冗余，零契约损失** | [`agent-entry-performance-report.md`](../specs/agent-entry-performance-report.md) §8.4 方案 B | Scoped help 移除重复内联的完整 `input_schema`，改为发射可执行指针字段 `input_schema_command`（并由 `test/cli-machine-help.test.js` 反向校验目标可调用） | `knowledge write` 从 `16,646 B` 降至 `2,109 B`，`draft create` 从 `5,906 B` 降至 `3,544 B`，全量 73 个 help 全部落入 `4,096 B` 内，同时需要构建复杂写入的 Agent 仍可通过一条明确命令拿到 100% 完整 schema |
| **案例 C：凭直觉在 help 塞提示被证伪，真浪费来自缺原语** | [`agent-entry-performance-report.md`](../specs/agent-entry-performance-report.md) §3 原因 A & §10 | 在 `help query search` 增加 `+312 B` 分页建议以期“8 轮变 1 轮”，但在真实宿主 `screen-hot-1` 实测中往返节省为 `0`，该用例总 token 反增 `+22.5%` | 真实瓶颈是模型自己拼装的 `python3` 过滤脚本崩溃后把 `query search --limit 30` 连跑 3 次；靠 CLI 提供原生确定性查询能力才治本，往 help 硬塞自然语言建议既增重又未必生效 |
| **案例 D：计量口径失真与开放式文案诱导啰嗦** | [`2026-09-30-agent-token-regression-handoff.md`](2026-09-30-agent-token-regression-handoff.md) & [`agent-entry-performance-report.md`](../specs/agent-entry-performance-report.md) §10 | 按扣缓存加推理的自定义公式看似 `+31.1%`，按标准 `input + output` 重算却是 `−3.62%`；整体 `elapsed_ms_p95` 降 `11.22%` 时仍有 9 个单用例退化；同样调用数下 Agent 思维链变长 | 必须分项统计 `cached`/`uncached`/`output`，禁止用整体均值盖过单用例退化；同时要约束 Skill/回执中的开放式引导，防止模型每轮“空想多说” |

### 2.3 确立的四条 Agent 效率硬性工程守则

`v1.21` 起，Zy-Mail 所有 CLI 契约与 Skill 优化必须同时满足以下四条守则：

1. **降轮次优先，禁删热路径核心契约**：优先新增意图级只读组合命令（如 `zy-mail context bundle`）与 CLI 原生过滤，减少多跳与模型手写脚本；禁止为“减字节”删除参数枚举、页上限、安全方向前提或字段格式提示。
2. **错误回执可自愈**：宁可多出 30–60 token，也必须在参数/状态校验失败时准确给出规范 `code`、诚实的 `retryable` 标记与可直接执行的修复指令或明确终止理由。
3. **前缀缓存友好 + 热冷内容分层**：保持 `skill/SKILL.md` 及各高频参考文件结构清晰、前缀稳定，不在静态指引中混入动态运行态字符串；仅把冷路径（如遗留 `send`、复杂排障、历史数据迁移）从高频阅读路由中彻底剥离，依靠精确路由指针按需访问。
4. **端到端配对门禁裁决**：保留现有 `4,096 B` scoped help 防膨胀棘轮（防止机械重复），但任何旨在“提效”的 Skill 或接口改造，必须通过配对真实任务评测（成功率不降、中位及最差轮次下降或持平、总耗时与含缓存分项总 token 实测改善）才能合入，单看静态字节下降无效。

---

## 3. `v1.21` 详细工作流拆解（W1–W5）

### W1：意图级组合只读命令 `zy-mail context bundle`

**目标与痛点**：目前 Agent 回答一封重要邮件或准备起草回复时，往往需要串行或分轮调用 `query show`、`query thread`、`query actions`、`attachment list`、`knowledge find`，至少耗费 3–5 轮工具调用与多次 Node CLI 启动开销（每轮额外重传全部前置对话上下文）。`v1.21` 新增只读复合查询命令，在本地单次 SQLite 会话内一次组装完整上下文包。

**CLI 与契约设计**：

- 命令入口：
  `zy-mail context bundle (--email <id> | --thread <tid> | --topic <ctx_id|query>) [--include-attachments|--no-attachments] [--include-knowledge|--no-knowledge] [--max-emails <1..30>] [--max-chars <200..20000>] [--agent-json]`
- 默认行为与安全预算：
  - `--max-emails` 默认有界上限（`10`，上限 `30`，防止无界拉取全库线程）；
  - `--max-chars` 控制单封邮件正文输出预算（默认 `3000`，范围 `200..20000`），避免超长引用链撑爆上下文；
  - 严格复用 `src/operations/args.js`（`parseStrictArgs`），在触及数据库前拒绝冲突参数（如同时传 `--email` 与 `--thread`）或越界数值，返回 `INPUT_INVALID`。
- `command-result-v1` 返回结构（`data`）：
  - `focus`：定位到的目标邮件/线程摘要、发送方向、`api_mid`（回复/转发关键锚点）、分级与处置状态；
  - `thread_emails`：按时间序排列的同线程精简邮件列表（含精确截断标志 `body_truncated` 及补读单封全文的具体命令，例如 `zy-mail query show <id> --full --agent-json`）；
  - `action_items`：关联待办清单（ID、邮件 ID、描述、截止日期、优先级、状态、事项 ID、版本号）；
  - `attachments`：关联附件清单、`text_state` 与安全读取命令；
  - `related_knowledge`：命中的本地 `KnowledgeEntry` 摘要（开启 `--include-knowledge` 时返回，追踪 `merged` 重定向并过滤过期条目）；
  - `budget_summary`：本次裁剪统计、`emails_truncated` / `bodies_truncated` 标识及续读命令数组 `next_commands`，确保精简视图不会产生“信息黑洞”。
- 副作用声明：在 `src/cli/command-catalog.js` 注册为纯只读（`local_read: true`，其余副作用全 `false`）。

**涉及文件与资产**：
- 新建：`src/services/agent-context-bundle.js`、`test/agent-context-bundle.test.js`（严格在导入前设置并隔离临时 `ZYMAIL_HOME`）；
- 修改：`scripts/pipeline/context-pack.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`skill/SKILL.md`、`skill/references/query.md`，并重跑生成 `skill/references/command-reference.md`。

**验证与验收**：
- 隔离单测验证三种锚点（`--email` / `--thread` / `--topic`）、预算截断与续读指针准确性、非法参数拦截及零写入副作用；
- Scoped help（`zy-mail context bundle --help --agent-json`）须继续通过 4,096 B 载荷天花板检验。

---

### W2：自愈型错误契约加固与热冷参考对齐

**目标与痛点**：减少 Agent 因参数语法错误、方向误判（对入站邮件调撤回）、修订号过时或联系人重名歧义引发的重复尝试与冗余帮助查询；在不损害 Prompt Cache 前缀稳定性的前提下让高频参考指引优先推荐 `context bundle`，并用标准产品功能与契约单测保障不退化（不另行搭建新评测框架）。

**设计要点**：

1. **高频错误回执 `next_action` 加固**：
   - 审查 `src/operations/args.js`、`src/cli/agent-result.js` 及 `scripts/pipeline/context-pack.js`、`scripts/pipeline/mail-context.js`、`scripts/pipeline/query-emails.js` 等高发查询与边界错误返回；
   - 对已知高频可修复错误统一输出准确 `retryable`、合法枚举集合（如 `enum` 合法值已在 `args.js` 的 `details.allowed` 中提供，确保透传到面向 Agent 的错误 `data` 与可控提示中）及可执行 `next_action` 命令（如参数非法指向对应 `--help --agent-json` 或修正后的入口；不可重试的冲突/方向/参数错误明确标 `retryable: false`，避免 Agent 原样重试）。
2. **Skill 热冷内容与新原语引导对齐**：
   - 保持 `skill/SKILL.md`（当前 `15,700 B`）静态路由与核心安全红线结构稳定，不向静态前置文档注入运行态易变信息；
   - 更新 `skill/references/query.md` 与 `skill/SKILL.md` 的读取引导，明确单封邮件/线程/主题全景背景优先使用 W1 的 `zy-mail context bundle` 一步到位，绝不删减高频命令边界、分页提示、线程锚点约束和重名联系人停顿守则；
   - 同步运行 `node scripts/generate-command-reference.js` 生成命令参考并经由 `npm run validate:skill` 与 CLI 契约单测验证。

**涉及文件与资产**：
- `src/cli/agent-result.js`、`src/operations/args.js`、`scripts/pipeline/context-pack.js`、`scripts/pipeline/mail-context.js`、`scripts/pipeline/query-emails.js`、`skill/SKILL.md`、`skill/references/query.md`、`skill/references/command-reference.md`。

**验证与验收**：
- `npm run validate:skill`、`node scripts/generate-command-reference.js --check`、现有 `test/cli-strict-input.test.js` / `test/cli-machine-help.test.js` / `test/cli-envelope-single-shape.test.js` / `test/context-pack-cli.test.js` / `test/mail-context-cli.test.js` 与 `test/agent-context-bundle.test.js` 全部通过。

---

### W3：WebUI Loopback SSE 实时事件流（替代 15 秒盲轮询）

**目标与痛点**：当前 `webui/src/App.tsx`（第 696–708 行）通过 `setInterval(pollHealth, 15000)` 每 15 秒请求一次 `/api/health`，检测 `dataVersion` 变更后触发刷新。用户在终端通过 Agent 起草草稿、批准发送完成或后台增量同步完成新入库后，WebUI 最多滞后 15 秒才能感知，且闲置标签页持续轮询。

**架构与安全设计**：

1. **轻量内存事件总线（`src/webui/realtime-bus.js`）**：
   - 在现有服务端进程内维护轻量订阅器与跨进程 SQLite 快照探针（仅当有活动 SSE 客户端时运行），发送 `event: ready`、心跳注释帧（`: heartbeat`）及 `event: change`（`type` 覆盖 `data_version`、`draft_changed`、`sync_status`，其中 `data_version` 同时覆盖邮件处置与 `action_items` 变更）。
   - **安全与隐私红线**：SSE payload 只传输事件类型、递增 `dataVersion` 与时间戳，**绝对禁止传输邮件正文、主题、收件人列表、附件内容或会话凭据**。
   - 写入保护：`src/webui/routes/` 下对应写路由、本地同步及服务内部状态变更完成落库后发射事件；限制最大并发 SSE 客户端数（如上限 32，超出按 LRU 或拒绝处理）并在 server shutdown 时主动关闭全部连接，避免阻塞进程退出或重启（特别保障软件更新重启链平稳关闭）。
2. **受保护端点 `GET /api/events`（`src/webui/server.js` + 新建路由）**：
   - 必须通过 loopback Host 校验与现有 `LocalSession` 鉴权（同 `/api/mail/*` 敏感读保护边界，未鉴权请求返回 401/403，不接受跨站恶意 Origin 连接）。
3. **前端实时订阅与自动退避降级（`webui/src/realtime.ts` + `webui/src/App.tsx`）**：
   - 封装浏览器端 SSE 订阅与指数退避重连（`EventSource` / 带认证头流式读取兼容现有 LocalSession 机制）；
   - 一旦 SSE 未就绪、断链或连续重连失败，自动无缝回退至原有的 15 秒 `/api/health` 轮询兜底；SSE 健康连接期间降低健康检查轮询频次，收到 `data_version` 脉冲即时触发 `refreshDashboardAndMailbox()` / `detailVersion` / `todayVersion` 增量更新；
   - 软件更新触发服务重启阶段（`applyingRestartExpectedRef`）保留现有的预期断连静默处理，不闪报错弹窗。

**验证与验收**：
- 新增隔离单测 `test/webui-sse-events.test.js`（隔离 `ZYMAIL_HOME`）：覆盖未授权拒绝、Host/Origin 拒止、状态写入触发事件即时送达、payload 脱敏检查（不含正文/收件人）以及连接上限与服务端关闭释放；
- `npm run test:webui` 与 `npm run typecheck` 全绿；端到端实测验证草稿创建后 < 1 秒自动呈现在 WebUI。

---

### W4：日常收件箱/搜索批处理、统一快捷键流与 Today 临期视图

**目标与痛点**：用户每日清理大量 P2/通知邮件或处理临期工作时，当前只能逐封点开标注已处理/已读，键盘操作覆盖不完整；Today 工作台主要展示逾期和今日到期，缺乏提前 1–3 天的缓冲窗口，容易到截止当天才被动补救。

**设计要点**：

1. **列表多选与底部悬浮批处理栏**：
   - 在 `webui/src/components/MailboxListPanel.tsx` / `MailList.tsx` 与 `webui/src/components/SearchView.tsx` 支持整行/复选框勾选（`Shift` 连选、当前页全选），选中任意条数后底部出现清晰悬浮操作条 `MailBatchBar.tsx`（显示已选数量、批量标已读/未读、批量标已处理、批量标垃圾邮件/移出垃圾、全选本页/清空）；
   - 安全防误操：切换页码、切换收件箱/发件箱/草稿箱或改变搜索条件时自动清空选中态，避免跨页误删/误标记；复用列表卡片既有视觉 Token，不破坏 `v1.20.4` 刚统一的草稿箱/收件箱/发件箱一致卡片语义；
   - 服务端补充受 `LocalSession` 与同源保护的批量状态更新接口，底层复用既有领域操作校验与 `data_version` 递增（写完即时发射 W3 SSE 脉冲）。
2. **统一邮箱快捷键 Hook（`webui/src/hooks/useMailboxHotkeys.ts`）**：
   - 支持单键高效处置：`j` / `k` 列表上下移动、`x` 勾选当前聚焦项、`r` 回复、`a` 全部回复、`f` 转发、`e` 标已处理、`u` 切换已读未读、`/` 聚焦全局搜索（`GlobalMailSearch.tsx`）、`?` 弹出快捷键速查浮层；
   - 严格的焦点守卫：当焦点位于 `<input>`、`<textarea>`、`[contenteditable]` 或模态弹窗内部（如正在写邮件、改模板或搜索框输入）时全部静默让渡，绝不抢劫用户输入；
   - 可与 `App.mail-navigation.test.tsx` 等现有导航单测完美兼容。
3. **Today 工作台 `upcoming`（D+1..D+3 临期）分区**：
   - 按 [`outbound-commitment-tracking.md`](../specs/outbound-commitment-tracking.md) P0 “不改库先行”原则，扩展 `TodayPanel.tsx`、`TodayWorkList.tsx`、`webui/src/components/today-presentation.ts` 与 `src/services/today-focus.js`：在既有“逾期 / 今日”下增加“未来 3 天临期（`upcoming`，按北京时间 CST 口径计算）”原因标签，权重排在 `due_today` 之后、`planned` 之前，零 schema 变更即可提供提前预警。

**验证与验收**：
- 新增组件及 Hook 单测覆盖：多选防跨页误触、批量状态回写、快捷键聚焦输入框时自动屏蔽、`upcoming` 时区边界过滤；
- `npm run test:webui` 与 `npm run typecheck` 通过。

---

### W5：高优稳定性缺陷与存量升级/宿主 Issue 收口

**目标与痛点**：仓库内部分已明确界定的高优问题和存量升级验证项影响日常信任与安装/升级体验，在 `v1.21` 周期按轻重缓急一并关闭（其中 `#18`、`#1`、`#3` 视发布窗口可在 `v1.20.5` 提前合入，未提前合入则全部在 `v1.21` 收口）：

| Issue | 问题摘要 | 本阶段动作 |
| --- | --- | --- |
| `#18` | 同毫秒拒绝并重新预览时待批准数量漏报 | 将批准/拒绝时间比较改为单调序列号或微秒/逻辑版本比较，补复现回归测试（隔离 `ZYMAIL_HOME`） |
| `#1` | 托管附件导入的敏感度回执与资源一致 | 对齐附件敏感度判定规则与托管资源回执字段，确保导入前后一致 |
| `#3` | Windows Agent 启动脚本的 Node 回退与识别 | 完善 Windows 启动脚本下 DSH/便携 Node/PATH Node 的有序回退与诊断输出，补齐 Windows 测试矩阵验证 |
| `#2`、`#4`、`#13`、`#15`、`#17`、`#19` | 遗留知识迁移状态、非 DSH 宿主退役 MCP 后升级、DSH 旧配置 CLI Skill 加载、Windows 原位升级与 `1.19.9` 受管升级恢复 | 逐项核实最新代码基线是否已覆盖或补充最小修复与升级回归用例（依托 [`2026-10-03-project-takeover-remediation.md`](2026-10-03-project-takeover-remediation.md) 等既定门禁），形成可关闭证据并关闭对应 Issue |

---

## 4. 建议实施顺序与验证门禁

### 4.1 分 PR 交付节奏

为保证每次评审面小、可独立验证且不阻塞日常热修：

1. **前置基线**：先评审合并 PR #33（`fix/update-notes-markdown-rendering`，对应 `v1.20.5` 模板与更新日志修复），避免多线并改 `webui/src/` 引发冲突。
2. **PR-A（W5 高优热修）**：优先完成 `#18`、`#1`、`#3` 的精确修复与回归（小巧低风险，视需要可并入 `v1.20.5` 发布）。
3. **PR-B（W1 组合读取原语）**：交付 `zy-mail context bundle` 服务、严格参数解析、schema/catalog 注册、帮助文档生成器同步与隔离单测。
4. **PR-C（W2 自愈契约与文档指引对齐）**：基于 W1 已就绪的新原语完善高频失败场景的 `next_action` 与枚举提示，更新 `SKILL.md` / `query.md` 引导并通过产品 CLI 契约回归单测。
5. **PR-D（W3 后端 SSE + 前端实时连接）**：交付 `/api/events` 与 `realtime.ts` 自动降级，先于批量 UI 合入以稳定运行态通知管道。
6. **PR-E（W4 邮箱批处理、快捷键与 Today `upcoming`）**：在 W3 实时底座上落地日常效率交互，最后完成 `#2`、`#4`、`#13`、`#15`、`#17`、`#19` 的存量清理与发版前整体验收。

### 4.2 每个 PR 对应的仓库强制验证门禁

所有涉及代码、CLI 契约或 Skill 变更的 PR 在合并前均须通过对应门禁，且所有新增/修改测试必须在导入 `src/paths.js` 前隔离 `ZYMAIL_HOME`：

- CLI / Schema / Skill 变更（PR-B / PR-C）：
  `node scripts/generate-command-reference.js --check && npm run validate:skill && node --test test/cli-strict-input.test.js test/cli-machine-help.test.js test/cli-envelope-single-shape.test.js test/cli-compatibility.test.js`
- `src/` 升级策略与发布闭包校验：
  `node scripts/generate-upgrade-policy.js && npm run verify:upgrade-window && node scripts/validate-schema-boundary.js && node scripts/validate-release-closure.js`
- WebUI 交互、类型与资源变更（PR-D / PR-E）：
  `npm run typecheck && npm run test:webui && npm run check:imports`
- 跨模块合入前全量集成与发行门禁：
  `npm run ci`（涉及安装/升级/发行脚本变更时追加 `npm run verify` 与对应虚拟机真实环境隔离验收并清理）。

---

## 5. 非目标与回退策略

### 5.1 明确不在 `v1.21` 实施的事项

- 不在 SQLite 新增 `commitment_receipts` 等业务子表或执行破坏性 schema 迁移（留待 `v1.22`）；
- 不修改现有两回合 UI 发送批准边界，不增加后台静默自动发信能力；
- 不重构 `webui/src/` 为多路由懒加载分包，也不拆分 `ComposeMailView.tsx` / `MailDraftsPanel.tsx` / `index.css`（留待 `v2.0`，当前只做增量挂接以控制回归风险）；
- 不追求仅靠删减 Skill 字符数达到人工设定的字节上限，不撤销任何经验证有助于防盲试的安全说明或范围约束。

### 5.2 模块级独立回退方案

| 工作流 | 回退手段 | 数据与升级影响 |
| --- | --- | --- |
| **W1**（`context bundle`） | 仅属增量命令，关闭 catalog 注册与 Skill 路由即恢复原有 `query` 组合 | 零 schema 变更，完全可逆 |
| **W2**（错误提示与 Skill 分层） | 若配对评测在任一日常场景出现成功率下降或轮次上升，按 git commit 精确回退 Skill/提示变更，仅保留已证明消除循环的 `retryable` / `next_action` 修复 | 零持久化状态影响 |
| **W3**（SSE 实时流） | 前端 `realtime.ts` 内置断链即自动回退 15s `/api/health` 轮询；如遇异常连接问题，可通过开关禁用客户端 `EventSource` 直接运行既有轮询逻辑 | 零业务数据影响 |
| **W4**（批处理与快捷键） | 独立组件与 Hook 模块，移除对应入口渲染即可恢复单封交互；Today `upcoming` 仅系只读投影分段，不改历史待办数据 | 零 schema 与历史数据污染 |
| **W5**（`#18`/`#1`/`#3` 等修复） | 每个 Issue 独立最小提交，各自独立回滚 | 保持既有升级窗口兼容 |
