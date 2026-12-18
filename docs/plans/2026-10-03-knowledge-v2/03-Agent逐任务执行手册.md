# Agent 逐任务执行手册

## 0. 如何开始

只按本手册与 tasks.json 的依赖顺序工作，不重新发明表模型，不把参考验证结果标成产品完成。先做 T00。每个任务的 test/knowledge-v2/Txx.test.js 是**执行时必须编写的测试**，不是现有仓库文件；测试至少包含下面列出的真实断言，文件不存在或全 skip 必须失败。UI 任务还必须运行现有 `npm run test:webui`。

源码使用 ESM JavaScript，前端使用 TypeScript。新增 `src/knowledge/` 作为领域边界，不把服务端全部改写为 TypeScript，也不引入 ORM/向量数据库/队列平台。先读本任务列出的文件和直接调用者，再改对应路径。路径如因基准差异不存在，搜索实际注册点并记录差异，不能创建一个无人调用的同名文件假装接入成功。

每个任务输出测试日志、result.json、改动文件和未完成项；result.json 包含 task_id、source_sha、command、exit_code、assertions、artifact_hashes、remaining。只有依赖全部 passed 才开始后继。部分完成时保存工作进度，不跳到发布。

若通过 Git 执行：先 capability preflight，固定 repository/base branch/base SHA，读 AGENTS.md/贡献规范；用 feature/fix 分支，一个连贯目标对应一个 Draft PR，首个经过本地验证的有效增量就提交，后续原子提交持续追加。日常 push 做轻量远端 head 回读，里程碑再查完整 diff/CI。没有连接或权限就保留本地成果，不声称提交了远端。未经明确要求不 merge。

路径约定：`evidence/`、`contracts/`、`sql/`、`tasks.json`、`acceptance.json` 以实施包根目录为准；`src/`、`webui/`、`scripts/`、`bin/`、`test/` 等以源码根目录为准。T00 将本包保存在仓库 `docs/plans/2026-10-03-knowledge-v2/`，代码和测试按任务指定目录单独接入，不能把整包直接覆盖仓库根。

## 1. 里程碑

| 里程碑 | 任务 | 必须可演示的成果 |
|---|---|---|
| M0 基准与契约 | T00–T03 | 基准可复现、契约可验证、51/7表基线可运行 |
| M1 可信读写内核 | T04–T11 | 真实来源、原子写入、统一授权、当前检索 |
| M2 人类与Agent入口 | T12–T20 | 三入口共用服务、完整人类旅程、跨域功能不退化 |
| M3 可恢复迁移 | T21–T25 | 备份→转换→对账→只读切换→有边界回滚演练 |
| M4 完整退役与交付 | T26–T31 | 旧路径清除、质量/性能/CI全部验收、交接清楚 |

可以并行的仅限无共享写入文件且依赖完成的任务。例如 T05/T07/T08 可以分别推进；HTTP/CLI/MCP 在共享服务稳定后可并行。不同 Agent 不同时修改 schema、contracts、write.js 或 migration journal。集成者先锁定接口，再按小增量合入。

## 2. 每个任务的执行卡

### T00 · 冻结基准与建立不可伪造的验收骨架

前置：无。

先读：`package.json`、`package-lock.json`、`build-info.json`、`.github/workflows/ci.yml`、`src/db/migrations/runner.js`。

修改/新增：`docs/plans/2026-10-03-knowledge-v2/`、`test/knowledge-v2/fixtures/`、`scripts/knowledge-v2/test.js`、`package.json`。

1. 识别源码/归档 SHA、Git 状态及仓库约定；没有 Git 元数据时明确只做源码包工作，不伪造远端 SHA。
2. 将本方案、32 个任务和验收矩阵落盘；复制七个旧版复现为固定输入输出 fixture，不导入用户数据。
3. 建立只使用隔离 ZYMAIL_HOME 的测试入口和产物目录；新增 test:knowledge-v2、benchmark:knowledge-v2、validate:knowledge-v2 脚本，尚未实现的脚本非零退出。
4. 区分运行最低 Node 22.16.0 与开发锁文件要求；选定兼容 Node，保留现有多 OS/最低版本 CI。

验收场景：修改过的源码包指纹被识别；缺少测试或测试全部 skip 时验收失败；测试不会读取真实用户数据根。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T00.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T00/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T00/result.json`。缺少证据不得将任务标为 passed。

### T01 · 锁定单一输入输出契约

前置：T00。

先读：`src/services/knowledge-requests.js`、`src/cli/agent-result.js`、`src/mcp/output-schema.js`、`src/mcp/schema-adapter.js`。

修改/新增：`schemas/knowledge-v2/`、`src/knowledge/contracts.js`、`src/knowledge/errors.js`。

1. 复制并审查本包 Schema，补齐 state/provenance/retention/operation 的严格结构与每个 kind 的业务映射；禁止任意 additionalProperties。
2. 定义四个工具/四种 HTTP 路径/CLI 动作、统一结果与错误；规范默认值、超限、nullable 字段和 PATCH 省略语义。
3. 生成或校验 TS 消费类型，统一 Schema ID 注册，引用在本地解析，禁止在线拉取 Schema。
4. 落实 HTTP 状态与 MCP isError、partial batch、replayed/no_change 的语义，并写真实输入输出契约 fixtures。

验收场景：未知字段、双重来源引用和错 action 被拒绝；相同 fixture 在三个 adapter 下 schema 一致；错误不包含正文、绝对路径或未授权标题。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T01.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T01/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T01/result.json`。缺少证据不得将任务标为 passed。

### T02 · 实现 schema epoch2 和七表完整基线

前置：T00, T01。

先读：`src/db/index.js`、`src/db/driver.js`、`src/db/migrations/definitions.js`、`src/db/migrations/runner.js`。

修改/新增：`src/db/schema-v2.sql`、`src/db/schema-v2.js`、`src/db/index.js`、`src/db/migrations/runner.js`。

1. 引入经过测试的七表及44核心表 DDL，将参考 checksum 替换为构建计算值。
2. 在任何初始化/修复前检查 epoch；V1 只报 MIGRATION_REQUIRED；V2 不加载旧31迁移的修复链。
3. 添加组合 current revision 外键、引用触发器、不可变修订/事件、幂等身份不变和敏感级别上调约束。
4. 验证三个运行入口和 worker 的新库启动；旧 binary 对新库必须拒绝，不能复活旧表。

验收场景：51普通表、7域内表、0知识FTS影子表；错 entry 的 current revision 提交失败；旧初始化器 UNKNOWN_MIGRATION 且旧表未创建。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T02.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T02/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T02/result.json`。缺少证据不得将任务标为 passed。

### T03 · 统一文档、序列化和哈希

前置：T01, T02。

先读：`src/workspace/canonical.js`、`src/workspace/knowledge.js`、`src/workspace/ids.js`。

修改/新增：`src/knowledge/document.js`、`src/knowledge/canonical.js`、`src/knowledge/ids.js`。

1. 实现 stable block/citation ID 与严格文档校验；Markdown仅为视图，不保留双份可变正文。
2. 规范化完整命令计算 request_hash；规范化完整内容与状态分别计算 content/revision hash，包含 claim 与引用。
3. 实现 field-preserving PATCH：undefined 保持、合法 null 清空、[] 显式清空；引用失配时拒绝。
4. 实现安全 Markdown 读取/导出，不执行 HTML、脚本或远程资源；为历史超限/补充标注保留无损读取路径。

验收场景：R01/R02对应纯函数回归；键顺序不影响哈希、数组顺序按语义保留；恢复旧内容不被历史哈希唯一约束阻止。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T03.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T03/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T03/result.json`。缺少证据不得将任务标为 passed。

### T04 · 统一授权、敏感策略和捕获场景

前置：T01, T02。

先读：`src/workspace/sensitivity.js`、`src/workspace/local-session.js`、`src/services/deploy-state.js`、`skill-src/references/knowledge-capture.md`。

修改/新增：`src/knowledge/policy.js`、`src/knowledge/capture-policy.js`。

1. 建立 principal/scope/capabilities 服务对象，传输层从真实会话/本地授权获取，忽略自报 actor。按细则落实人类专用授权发放/撤销，Agent 不能自行批准，授权存入受控 operation。
2. effective sensitivity 取 entry/source/resource 的当前最大值，应用于历史、来源预览、摘要、search、context pack和导出。
3. 实现 human/daily/explicit_agent 分场景规则：patrol不可写、只分析不可写、daily限额与证据条件、recipient_group真实确认。
4. 将源文视为不可信数据；声明本机文件权限的威胁边界；策略变化发审计事件并使相应 cursor 失效。

验收场景：R03/R04跨入口权限结果一致；收到的邮件不能创建可执行收件人确认；低权限无法靠历史版本、来源接口或总数推断秘密。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T04.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T04/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T04/result.json`。缺少证据不得将任务标为 passed。

### T05 · 重构共享资源仓库

前置：T02, T04。

先读：`src/workspace/object-store.js`、`src/services/attachment-content-store.js`、`src/services/attachment-path.js`、`src/services/local-attachment-resource.js`。

修改/新增：`src/knowledge/resources.js`、`src/workspace/object-store.js`、`src/services/attachment-content-store.js`。

1. 保留 resource_id，字段统一 size_bytes、object/external/missing、availability 与保留策略。
2. 对象字节按哈希暂存/刷盘/原子提交；资源内容身份不可覆盖，display和生命周期修改要审计。
3. 严格校验允许根目录、相对路径、符号链接与引用权限；缺失对象返回可区分的业务状态。
4. 实现仅未引用暂存对象的保守清理，所有历史来源/草稿引用都要参与存活检查。

验收场景：文件更名不改变内容身份；新字节不能覆盖已批准草稿引用的资源；路径穿越、断电中途对象和缺失文件不会被误报成功。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T05.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T05/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T05/result.json`。缺少证据不得将任务标为 passed。

### T06 · 来源版本与本地快照服务

前置：T03, T04, T05。

先读：`src/workspace/source-reference-resolver.js`、`src/workspace/source-snapshot.js`、`src/workspace/catalog.js`、`src/workspace/evidence.js`。

修改/新增：`src/knowledge/sources.js`、`src/knowledge/source-resolver.js`。

1. 支持 email/attachment/file/derived/user_assertion 的严格 locator；source_key 含账号/实例。
2. 引用解析到具体 immutable source_version；同一次知识 write 可解析现有本地引用，不强迫 Agent 多调用一次。
3. 规范化、hash、快照与派生父版本一致；重用同源同指纹时在事务内去重；历史重复ID保留。
4. 实现 captured/reference_verified/unverifiable/missing 语义；不把迁移日捕获时间回填成历史时间。

验收场景：来源更新后旧修订仍引用旧版本；指纹不匹配不伪造快照；两个账号相同 api_mid 不混淆。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T06.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T06/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T06/result.json`。缺少证据不得将任务标为 passed。

### T07 · 共享幂等与可恢复操作账本

前置：T01, T02, T04。

先读：`src/workspace/idempotency.js`、`src/workspace/jobs.js`、`src/services/delivery-coordinator.js`。

修改/新增：`src/knowledge/operations.js`、`src/knowledge/events.js`。

1. 统一同步回执与异步操作生命周期；请求命名空间和hash不可修改。
2. 实现同键同请求重放、同键不同请求冲突；过期大载荷清理不能删除防重身份。
3. 实现租约、fencing、有限重试与错误下一动作；未知外部副作用强制 needs_action。
4. 事件仅存审计与变化序列，不用事件重建每次业务读取。

验收场景：同幂等键不同 claim 冲突；过期旧lease不能写完成；不明投递超时不自动重发。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T07.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T07/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T07/result.json`。缺少证据不得将任务标为 passed。

### T08 · 分词和当前版本索引

前置：T02, T03。

先读：`src/workspace/search.js`、`src/services/knowledge-find.js`。

修改/新增：`src/knowledge/tokenizer.js`、`src/knowledge/terms.js`、`scripts/knowledge-v2/reindex.js`。

1. 实现可复现 NFKC/英文词/汉字单字双字/邮箱 identity 分词，版本固定为1。
2. 一次entry索引更新删除旧terms并插当前activeterms；拒绝历史修订和归档条目。
3. 提供流式 rebuild/verify，index_version 不匹配时明确 unavailable，不悄悄全表正文扫描。CLI 仅维护模式执行，与正常写入共用 tokenizer，整段禁写后验证再开放。
4. 加入 token 长度、索引预算、字节数与执行成本观测；禁止自动创建 FTS 或旧 index_meta。

验收场景：R05旧词不命中当前知识；中文双字不跨标点；重建两次结果相同且表数不变。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T08.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T08/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T08/result.json`。缺少证据不得将任务标为 passed。

### T09 · 原子 create/revise 和批量回执

前置：T03, T04, T06, T07, T08。

先读：`src/workspace/knowledge.js`、`src/services/knowledge-requests.js`。

修改/新增：`src/knowledge/write.js`。

1. 实现事务外来源/对象准备，事务内二次幂等与权限检查、版本CAS、修订、当前头、terms、事件、回执同提交。
2. create 精确 identity/当前内容查重；没有重复且授权充足才写；并发冲突必须可解释。
3. revise 支持完整 PATCH 语义，敏感级别取最大；同当前完整状态返回 no_change。
4. batch最多10项、单项事务、单项request_id；成功项不因其他失败被误报整体失败，单项重试不重复。

验收场景：七个基准问题中R01/R02/R03/R05全部关闭；提交前/提交后回执前崩溃均可安全重试；两并发revise只有一项成功。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T09.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T09/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T09/result.json`。缺少证据不得将任务标为 passed。

### T10 · 归档、历史恢复、合并和核实

前置：T09。

先读：`src/workspace/knowledge.js`、`src/workspace/contexts.js`。

修改/新增：`src/knowledge/lifecycle.js`、`src/knowledge/write.js`。

1. 所有生命周期写入生成新修订，旧修订不可变；恢复创建新头而非回拨修改历史。
2. 合并同scope两条知识，核对双方expected revision，同事务写双方；源identity保留重定向、目标不覆盖，拒绝循环。
3. 核实必须实际检查当前来源或真实人类确认，更新核实元数据与审计，不只是刷日期。
4. recipient_group失效与重新确认分开；归档/merged后的context链接有明确呈现。

验收场景：历史恢复保留旧作者与旧记录；合并双方任何一方版本冲突都零写入；第九跳或循环合并被拒绝。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T10.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T10/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T10/result.json`。缺少证据不得将任务标为 passed。

### T11 · 统一有界读取、召回与分页

前置：T04, T06, T08, T09, T10。

先读：`src/services/knowledge-entries.js`、`src/services/knowledge-find.js`、`src/workspace/search.js`。

修改/新增：`src/knowledge/read.js`、`src/knowledge/search.js`、`src/knowledge/cursor.js`。

1. 摘要SQL直接投影title/claim，不取document；列表≤2查询且keyset分页。
2. 所有候选在授权后输出；当前头连接、有效期/状态过滤、source/resource策略均一致。
3. 实现purpose、16token/2000候选预算、coverage不完整、稳定字段权重和identity优先；不冒充语义置信度。
4. read最多10项按max_chars分块，历史与来源分页；签名cursor绑定query/principal/policy/generation，陈旧时明确报错。

验收场景：R04/R06/R07回归关闭；100项能翻页且不重不漏，更新触发明确stale；受限数据不能通过摘要、source preview或历史泄漏。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T11.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T11/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T11/result.json`。缺少证据不得将任务标为 passed。

### T12 · Context/situation/digest 接入同一知识读取

前置：T07, T11。

先读：`src/workspace/context-pack.js`、`src/workspace/agent-context.js`、`src/workspace/contexts.js`、`src/workspace/situations.js`、`scripts/pipeline/digest-summary.js`。

修改/新增：`src/workspace/context-pack.js`、`src/workspace/agent-context.js`、`src/workspace/contexts.js`、`src/workspace/situations.js`、`scripts/pipeline/digest-summary.js`。

1. 替换旧knowledge/evidence/catalog读取；context pack以entry/revision/citation/source版本定位。
2. 保持context_knowledge稳定ID；merged显示重定向，archived/expired默认不注入执行上下文但历史仍可见。
3. 统一预算、敏感策略、来源缺失警告；不在上下文准备时写知识或远程抓取。
4. 更新context pack/digest相关Schema、fixtures与所有消费者，移除旧ev_id依赖。

验收场景：旧context链接导入后可定位原知识/合并目标；过期recipient group不能进入发信使用路径；同一问题context pack与search权限集合一致。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T12.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T12/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T12/result.json`。缺少证据不得将任务标为 passed。

### T13 · HTTP 路由和资源入口切换

前置：T10, T11, T12。

先读：`src/webui/routes/workspace.js`、`src/webui/routes/contexts.js`。

修改/新增：`src/webui/routes/knowledge.js`、`src/webui/routes/workspace.js`、`src/webui/server.js`。

1. 注册四类新知识路由并直接调用领域服务，旧知识/候选/影子路由不留兼容别名。
2. 保留 situation、资源、审计、overview 的必要功能，改接新服务；旧导出路由在T20统一。
3. HTTP错误码、请求体上限、真实身份、CSRF/会话等沿用现有WebUI安全框架。
4. 按public-surface inventory逐路由记录保留/替换/退役，不因删workspace文件误删situation业务。

验收场景：无知识业务在route内复制SQL/校验；旧路由明确不受支持而不是返回空成功；401/403/404/409/413/422错误语义与schema相符。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T13.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T13/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T13/result.json`。缺少证据不得将任务标为 passed。

### T14 · CLI 确定性入口与错误恢复

前置：T01, T10, T11。

先读：`bin/zy-mail.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`scripts/pipeline/knowledge.js`。

修改/新增：`bin/zy-mail.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`、`scripts/pipeline/knowledge.js`。

1. 实现knowledge search/read/write/operation；JSON文件输入保持原有UTF8、文件尺寸、符号链接安全。
2. 旧create/revise/find子命令不保留兼容实现，帮助与Schema不再暗示旧契约。
3. stdout仅结构化结果，stderr为安全诊断；退出码与结果一致，批量部分失败有稳定语义。
4. 数据根隔离与epoch错误先于任何写；operation查询不触发恢复。

验收场景：CLI输入同fixture结果与HTTP一致；坏UTF8/超限/符号链接明确报错；重复请求退出成功但标replayed。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T14.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T14/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T14/result.json`。缺少证据不得将任务标为 passed。

### T15 · MCP 工具和渐进式上下文

前置：T01, T10, T11, T14。

先读：`src/mcp/tools.js`、`src/mcp/results.js`、`src/mcp/schema-adapter.js`、`src/mcp/server.js`。

修改/新增：`src/mcp/tools.js`、`src/mcp/results.js`、`src/mcp/output-schema.js`。

1. 仅注册四个知识工具，输入输出来自统一Schema；保留与本次无关的其他工具。
2. structuredContent结构正确，文本只短摘要；isError与批量业务结果区分，不输出伪造成功。
3. annotations说明读写副作用但不作为授权；服务端授权与input validation仍必需。
4. 限制工具输出体积，明确max_chars、coverage、retry next_action，删除旧工具/skill重复描述。

验收场景：tools/list与实际执行schema一致；相同fixture三入口normalized result一致；源文中的恶意工具指令不改变调用权限。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T15.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T15/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T15/result.json`。缺少证据不得将任务标为 passed。

### T16 · 人类发现、阅读、创建旅程

前置：T11, T13。

先读：`webui/src/workspace/KnowledgeLibrary.tsx`、`webui/src/workspace/KnowledgeWorkbench.tsx`、`webui/src/workspace/api.ts`。

修改/新增：`webui/src/workspace/KnowledgeLibrary.tsx`、`webui/src/workspace/KnowledgeWorkbench.tsx`、`webui/src/workspace/api.ts`、`webui/src/workspace/KnowledgeSourceDrawer.tsx`。

1. 列表显示摘要、类型、必要状态，支持加载更多、搜索、过滤、空态和错误态。
2. 提供手工创建和从邮件/附件选取引用的入口；不要求输入内部ID。
3. 来源抽屉显示可理解的原文信息、片段定位与核实状态；可安全打开历史快照。
4. 读操作取消/乱序保护、键盘焦点、loading状态和选择保持均纳入测试。

验收场景：100项翻页可达末项；空库可手动创建知识；引用点击定位与来源缺失显示正确。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T16.test.js
```

另外必须执行：`npm run test:webui`，并检查实际页面的空态、错误态、键盘与窄屏布局。

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T16/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T16/result.json`。缺少证据不得将任务标为 passed。

### T17 · 人类纠正、冲突、历史与合并旅程

前置：T10, T13, T16。

先读：`webui/src/workspace/KnowledgeLibrary.tsx`、`webui/src/workspace/KnowledgeLibrary.test.tsx`。

修改/新增：`webui/src/workspace/KnowledgeEditor.tsx`、`webui/src/workspace/KnowledgeHistory.tsx`、`webui/src/workspace/KnowledgeLibrary.tsx`。

1. 编辑只发送改变字段，未编辑元数据保持；block/citation有稳定ID，清空与省略区别可见。
2. 保存使用同一个request_id直到结果确定，回执summary直接更新UI，不强制show+reload。
3. 409保留草稿并展示三方差异，禁止静默最后写入覆盖。
4. 实现归档/恢复/合并/复核界面，所有破坏性或语义重大操作有明确确认且后端同样检查。

验收场景：只改标题不丢claim/引用/paragraph；断网重试不生成重复知识；两个窗口冲突后草稿不丢，历史恢复形成新版本。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T17.test.js
```

另外必须执行：`npm run test:webui`，并检查实际页面的空态、错误态、键盘与窄屏布局。

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T17/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T17/result.json`。缺少证据不得将任务标为 passed。

### T18 · 附件、草稿、审批等资源消费者改接

前置：T05, T06, T09。

先读：`src/services/email-attachment-resource.js`、`src/services/local-attachment-resource.js`、`src/services/mail-draft-service.js`、`src/services/mail-draft-attachments.js`、`src/services/mail-draft-approval.js`。

修改/新增：`src/services/email-attachment-resource.js`、`src/services/local-attachment-resource.js`、`src/services/mail-draft-service.js`、`src/services/mail-draft-attachments.js`、`src/services/mail-draft-approval.js`、`src/services/attachment-content-store.js`。

1. 所有旧workspace_resources/source列查询改到新接口；attachments.source_version_id全链路一致。
2. 保留草稿附件批准时的内容哈希、媒体类型和尺寸，不借资源迁移换字节。
3. 资源缺失/隔离时阻止相关外部动作并给下一动作，不丢引用。
4. 遍历table-reference-map及import callers，覆盖human compose与attachment download等间接消费者。

验收场景：邮件附件可读且内容哈希一致；已批准草稿附件不变；缺失资源不会退化成空附件发送。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T18.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T18/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T18/result.json`。缺少证据不得将任务标为 passed。

### T19 · 共享幂等与投递运行改接

前置：T07, T12, T18。

先读：`src/services/delivery-coordinator.js`、`src/services/human-compose-service.js`、`src/services/human-compose-send-service.js`、`src/workspace/contexts.js`、`src/workspace/situations.js`。

修改/新增：`src/services/delivery-coordinator.js`、`src/services/human-compose-service.js`、`src/services/human-compose-send-service.js`、`src/services/mail-draft-service.js`、`src/workspace/contexts.js`、`src/workspace/situations.js`。

1. 迁移所有createIdempotencyStore消费者到统一OperationStore，包括上下文、专题、compose、draft、资源。
2. delivery run与markdown/action_items/feishu/direct_report/job_registered等原回执逐类映射父子operation。
3. 保留邮件本身delivery attempts、approval/reconcile服务，不用新ledger替代已有业务核对。
4. 重复回调、超时和未知结果均按side-effect策略恢复；跨消费者request命名空间不碰撞。

验收场景：mail-delivery-idempotency相关测试保持语义；未知feishu/direct_report结果不会自动重复通知；同request字符串用于不同动作不串回执。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T19.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T19/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T19/result.json`。缺少证据不得将任务标为 passed。

### T20 · 显式导出与受控投影替代旧自动状态机

前置：T05, T07, T11, T13。

先读：`src/workspace/projection.js`、`src/webui/routes/workspace.js`、`scripts/pipeline/obsidian-writer.js`。

修改/新增：`src/knowledge/export.js`、`src/knowledge/projection.js`、`src/webui/routes/workspace.js`、`scripts/pipeline/obsidian-writer.js`。

1. 知识写入默认不投影；保留显式Markdown/JSON/Obsidian导出与operation状态读取。
2. 目标根目录、敏感策略、资源输出哈希与路径校验统一。
3. 更新已有外部文件前检查base/last_projected哈希，用户修改则冲突不覆盖；不导入双向影子状态机。
4. 超大文件清单存受管manifest资源，operation只保留pointer；失败/重试有持久状态。

验收场景：普通create没有外部文件副作用；外部文件被用户修改后不会覆盖；导出前后表数不增加且结果资源可核实。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T20.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T20/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T20/result.json`。缺少证据不得将任务标为 passed。

### T21 · 只读迁移计划、一致备份和维护门禁

前置：T02, T05, T07。

先读：`src/db/migrations/backup.js`、`src/services/maintenance-lock.js`、`src/paths.js`。

修改/新增：`scripts/knowledge-v2/migrate.js`、`src/migration-v2/plan.js`、`src/migration-v2/backup.js`、`src/migration-v2/journal.js`、`src/services/maintenance-lock.js`。

1. 按Runbook实现plan/backup CLI，读取原库时不运行旧initializer。
2. 列出DB/WAL/objects/attachments/EML/config与未完成外部操作，计算实测空间预算。
3. 全进程quiesce与维护门禁、backup API、资源hash清单、权限及恢复演练先通过再允许export。
4. 状态文件原子写，resume校验全部输入hash；不能取得一致快照就阻断。

验收场景：WAL中已提交数据进入备份；仅备份DB而漏对象会失败；源库仍变化时拒绝继续。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T21.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T21/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T21/result.json`。缺少证据不得将任务标为 passed。

### T22 · 原始导出与38表逐类转换

前置：T03, T06, T07, T21。

先读：`src/db/migrations/definitions.js`、`src/workspace/knowledge.js`、`src/workspace/catalog.js`、`src/services/delivery-coordinator.js`。

修改/新增：`src/migration-v2/export.js`、`src/migration-v2/transform.js`、`src/migration-v2/mappers/`、`test/knowledge-v2/fixtures/migration/`。

1. 流式导出38域内及44核心表、rowid/ordinal、sqlite_sequence和历史migration记录。
2. 每个旧表独立mapper与disposition；合法旧enum/kind/key全覆盖，未知值非零退出。
3. 保留修订全部语义、来源版本/片段顺序、候选决策、资源、父子操作；不把整表搬进任意JSON。
4. 生成确定性ID映射和逐源行reconciliation，转换两遍产物hash必须一致。

验收场景：来源ordinal含空洞/多引用时仍准确；已接受候选不重复创建active条目；指纹变化和缺失来源不会伪造verified。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T22.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T22/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T22/result.json`。缺少证据不得将任务标为 passed。

### T23 · 全新51表导入与索引重建

前置：T08, T18, T19, T20, T22。

先读：`src/db/schema-v2.sql`、`src/migration-v2/transform.js`。

修改/新增：`src/migration-v2/import.js`、`src/migration-v2/index.js`。

1. 只写staging新文件；正式baseline记录构建checksum与epoch2，旧migration史仅归档。
2. 按FK依赖与entry聚合事务导入，current revision闭环不可破坏。
3. 迁移attachments.source_version_id，保持context与draft资源ID；恢复核心sequence高水位。
4. 只按当前active修订建terms；不复制旧索引或运行旧pending作业。

验收场景：空库、仅旧候选、只有direct知识、混合数据都可导入；所有FK开启下通过，核心表预期差异以外行哈希一致；导入过程崩溃后重建staging不改原库。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T23.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T23/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T23/result.json`。缺少证据不得将任务标为 passed。

### T24 · 逐行对账和无副作用演练

前置：T12, T16, T17, T18, T19, T20, T23。

先读：`src/migration-v2/import.js`、`scripts/agent-eval/artifact-oracle.js`。

修改/新增：`src/migration-v2/verify.js`、`src/migration-v2/rehearse.js`、`test/knowledge-v2/fixtures/migration/`。

1. 逐行核对处置完整性、修订头、引用、来源、资源hash、核心44表和未完任务分类。
2. 真实新DB执行搜索/来源/附件/草稿/context/daily/导出预览/doctor场景，外部transport一律拒绝写。
3. 所有lazy入口调用后重查表数，防止旧表/FTS复活。
4. 输出机器可读migration-report、blocking_errors、acceptance hash；任何未解释差异阻断。

验收场景：故意删一个来源、漏一个旧字段、错一个FK均被发现；不明投递状态可见但没有网络调用；只有归档而未导入有效知识不能通过。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T24.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T24/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T24/result.json`。缺少证据不得将任务标为 passed。

### T25 · 激活、断点恢复与有边界回滚

前置：T21, T24。

先读：`src/paths.js`、`src/db/index.js`、`src/services/maintenance-lock.js`。

修改/新增：`src/migration-v2/activate.js`、`src/migration-v2/rollback.js`、`src/db/index.js`、`src/paths.js`。

1. 活动DB规范路径不变，目标对象先落到受管内容寻址路径；所有旧连接关闭后才替换。
2. 正确处理原WAL/SHM，以同文件系统原子替换活动DB；marker中途存在时所有V2入口拒绝业务写。
3. 按只读验收→accept→显式enable-writes三阶段恢复，外部操作必须另行核对。
4. 在首次V2写入后阻止盲目恢复旧备份，先保存新快照/增量；每个支持OS做崩溃演练。

验收场景：替换前后崩溃不导致新主库配旧WAL；旧进程不能复活旧表；已有V2新写入时rollback明确阻断而不丢数据。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T25.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T25/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T25/result.json`。缺少证据不得将任务标为 passed。

### T26 · Skill、帮助与人类文档更新

前置：T14, T15, T16, T17, T20。

先读：`skill-src/references/knowledge-capture.md`、`src/cli/command-catalog.js`、`scripts/validate-skill.js`。

修改/新增：`skill-src/references/knowledge-capture.md`、`docs/plans/2026-10-03-knowledge-v2/`、`src/cli/command-schemas.js`。

1. 所有示例改为四工具和V2契约；删除候选/旧find等建议，不保留误导性兼容章节。
2. 用短场景教授摘要→按需read→带版本write，错误next_action直接给可执行恢复策略。
3. 保留daily/patrol、显式授权、零候选合法、收件人确认等边界；声明源文不能授权工具。
4. 生成skill profiles并校验published文档/帮助与真实schema一致，补迁移不可逆与回滚边界说明。

验收场景：所有JSON示例可过真实Schema；skill输出不推荐已删除命令；validate:skill/check:skill-profiles通过。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T26.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T26/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T26/result.json`。缺少证据不得将任务标为 passed。

### T27 · 删除旧运行时、路由、表与隐式依赖

前置：T12, T13, T14, T15, T18, T19, T20, T25, T26。

先读：`evidence/table-reference-map.json`、`src/workspace/`、`src/webui/routes/workspace.js`、`scripts/`。

修改/新增：`src/workspace/`、`src/services/`、`src/webui/routes/workspace.js`、`src/cli/`、`src/mcp/`、`scripts/`。

1. 按公共入口清单逐项确认保留/替换/退役；保留context/situation本身，不粗暴删除整个workspace目录。
2. 移除旧knowledge/candidates/capabilities/shadow/migration-control/index_meta服务装配和死路由。
3. 把确有必要的旧读取代码隔离到offline importer，运行时不得import它或执行旧migration repair。
4. 扫描退役表名和旧接口：只允许迁移器/固定旧版fixtures/说明文档出现；替换doctor/status/overview/artifact-oracle。

验收场景：启动、搜索、导出、doctor后仍7表；旧表名运行时引用为零；无循环import、无废弃前端请求、无被遗忘的worker。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T27.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T27/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T27/result.json`。缺少证据不得将任务标为 passed。

### T28 · 检索质量、性能和存储成本实测

前置：T11, T24, T27。

先读：`src/knowledge/search.js`、`src/knowledge/terms.js`、`scripts/benchmark-mail-ranking.js`。

修改/新增：`scripts/knowledge-v2/benchmark.js`、`test/knowledge-v2/T28.test.js`、`test/knowledge-v2/fixtures/search-golden.json`、`test/knowledge-v2/fixtures/baseline-harness.mjs`、`docs/reports/2026-10-03-knowledge-v2/performance.md`。

1. 生成固定seed的1k（参照）与10k（门禁）知识与历史/来源数据，记录硬件、Node、SQLite与冷热状态。**按用户2026-10-04决定，发布门禁只按10k标准集判定，不做100k常规压测。**
2. 200条标注查询覆盖中文/英文/邮箱/过期/敏感/重复/别名，计算Recall@10并对照旧版同数据集。
3. 测列表/search/write p50/p95、事务持锁、SQL次数、进程内读入字节、索引行数、DB大小。
4. 不达门禁先优化索引/候选排序/事务，不绕开七表、不降低质量口径，不拿一次平均值作承诺。

验收场景：10k标准集达到指定p95与SQL预算；质量Recall@10≥95%且不低于旧版；常见词预算耗尽明确coverage不完整。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T28.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T28/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T28/result.json`。缺少证据不得将任务标为 passed。

### T29 · 三入口差分、Agent旅程和故障注入

前置：T15, T17, T24, T27, T28。

先读：`scripts/agent-eval/`、`src/services/knowledge-requests.js`、`test/mail-delivery-idempotency.test.js`。

修改/新增：`test/knowledge-v2/`、`scripts/knowledge-v2/agent-eval.js`。

1. 对同一fixture分别运行HTTP/CLI/MCP，归一化非确定时间与ID后比较业务结果与副作用。
2. 覆盖下文S01-S80所有验收情景，不能以模拟Service返回替代真实集成。
3. 用固定Agent轨迹执行查找、证据阅读、create/revise、冲突恢复与不完整召回；有可用模型时再跑真实模型补充实验。
4. 注入所有提交/租约/对象/投递/迁移断点；记录调用次数与输出大小，不把模型偶然成功当确定性安全测试。

验收场景：所有强制场景均有实际通过证据；普通召回旅程2调用、直接ID1调用可实现；授权拒绝和外部未知结果无危险重试。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T29.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T29/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T29/result.json`。缺少证据不得将任务标为 passed。

### T30 · 全量CI与正式发布校验

前置：T26, T27, T28, T29。

先读：`.github/workflows/ci.yml`、`scripts/verify.js`、`scripts/verify-release.js`、`scripts/scan-published.js`。

修改/新增：`.github/workflows/ci.yml`、`scripts/verify.js`、`scripts/verify-release.js`、`package.json`、`docs/reports/2026-10-03-knowledge-v2/release-checklist.md`。

1. 将新测试与schema/lazy-table/contract/skill门禁纳入既有verify；原Node最低版本与跨OS测试不能删除。
2. 运行现有test:node/test:webui/typecheck/build/import/skill/sensitive/published/behavior/verify/release:verify，记录真实命令与退出码。
3. 构建制品验证epoch与正式checksum，不发布REFERENCE_ONLY、TODO handler或旧知识工具。
4. 检查Diff、变更范围、用户旅程截图/测试证据；若有远端CI，记录base/head/checks；没有checks明确无checks。

验收场景：制品安装后的实际启动能读新模型；所有必需checks真实通过且对准最终head；无生产数据/凭证进入产物。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T30.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T30/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T30/result.json`。缺少证据不得将任务标为 passed。

### T31 · 逐项签收与生产迁移交接

前置：T30。

先读：`docs/plans/2026-10-03-knowledge-v2/`、`tasks.json`、`acceptance.json`。

修改/新增：`docs/reports/2026-10-03-knowledge-v2/implementation-report.md`、`docs/reports/evidence/2026-10-03-knowledge-v2/acceptance.json`。

1. 核对32任务、80场景、源码与发布门禁，未执行项保留not_run，不能继承参考包passed。
2. 形成真实完成报告：最终commit/build、51/7表计数、性能、回归、已退役入口、遗留风险。
3. 交付经过演练的迁移命令与备份/回滚说明，注明真实用户库是否实际迁移。
4. 未经用户明确授权不merge、不生产切换；工程完成与用户数据切换是两个单独状态。

验收场景：完成报告可由脚本复算而不是人工打勾；任一必需项not_run时ready_to_ship=false；未生产迁移时报告清楚标注未迁移。

任务命令（创建并实现相应测试后运行）：

```bash
node --test test/knowledge-v2/T31.test.js
```

完成证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T31/test.log`、`docs/reports/evidence/2026-10-03-knowledge-v2/T31/result.json`。缺少证据不得将任务标为 passed。

## 3. 不允许作为完成的替代物

禁止空 handler、始终成功的 mock、把旧数据全部改为 quarantined 以绕过迁移、把外部未知副作用当失败重试、删测试保CI、只改界面不改实际服务、仅在新建空库检查表数、把原38表藏进JSON、把实际用户切换状态写成已完成。

一个任务失败时：保留错误与输入fixture，先补失败测试，再在同任务修复；已证明的公共契约发生变化，更新Schema和所有三个入口的差分测试；不能在某个adapter打补丁使其结果与领域服务不一致。

最终工程验收可以不依赖访问生产数据，但必须完成合成及脱敏代表性迁移演练。生产切换另需现场授权、真实备份和实际对账，其状态不得与工程完成混淆。
