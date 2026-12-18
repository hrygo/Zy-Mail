# Agent 入口改造 — 顺序执行清单

状态：可执行清单，2026-10-01 建立并当日重排。基线 `4f610b9`，最近提交 `ad66fc4`，分支 `feat/agent-entry-profiles`。
口径来源：`docs/specs/agent-entry-capability-matrix.md`（分母与逐能力状态）、`docs/specs/agent-entry-acceptance-contract.md`（冻结的验收口径）、台账 `.superpowers/sdd/2026-09-30-agent-entry-architecture-luna-guide/progress.md`。

> **当前状态的权威入口是 [agent-entry-handoff.md](../specs/agent-entry-handoff.md)**（第 24 项交付物）。它对 24 项逐条标注了证据强度、门禁实测、性能数字的时效、配置与回退、以及 7 项待拍板事项。本文件是执行过程记录，两者冲突时以交接文档为准。

## 0. 已锁定的前提（不再讨论）

1. **CLI 是默认入口**，MCP 是可选的生产适配层。
2. **每个宿主在安装时二选一，预先固定**；任务中不自动切换，运行时不得由一个入口隐式兜底到另一个。
3. 两条入口共用同一业务核心与同一操作契约（`src/services/*`），"两个入口"只存在于适配层。
4. 端到端 token 与机器执行时间**只增不减**且可证明；稳定性高、轮次少也算收益。
5. ~~**测试仍暂停**~~ — **已解除**（2026-10-01，用户授权跑真机）。真实发邮件仍只限本机邮箱所有者本人，且先预览、结束回合、下一回合明确确认。
6. **真实发邮件只允许发给本机邮箱所有者本人，不得发送给任何其他人**，且先预览、结束回合、下一回合明确确认。预览必须展示真实邮箱地址、主题、正文、附件、模式和线程目标。
7. 原子提交、频繁提交；不改已安装 Skill 或宿主 MCP 配置；不新增数据库写入；不升级依赖；不重写 Git 历史。

每项完成后的固定动作：更新台账 → 跑门禁（`check:imports`、`check:skill-profiles`、`validate:skill`、`scan:sensitive`、`scan:published`、`node scripts/generate-command-reference.js --check`；改了 webui 加 `typecheck`）→ 原子提交。

## 阶段 1 — 无阻塞，现在按序执行

### 1. ~~入口形态定案：CLI 默认 + MCP 可选 + 每宿主二选一~~ ✅ 已落地

源移到 `skill-src/`，`skill/`（CLI，默认）与 `skill-mcp/`（MCP）都是围栏过滤后的生成产物，因此 release 打包、installer 路径、manifest 的 `skill/` 前缀映射零改动。提交 `19223db` / `f65d2c6` / `ec17247`。
实测（当前树 `wc -c`）：CLI 产物 20 文件 / `SKILL.md` **16,460 B**，MCP 19 文件 / **17,596 B**，预算 19,800。两处发送参考互斥已是断言不变量。

### 2. ~~决定二六项产品声明（C09/C25/C26/C27/C29/C32 为 CLI 入口流程）~~ ✅ 已落地（`951c5f6`）

声明落在真正会被读到的地方：`skill-src/SKILL.md` 的 `profile:mcp` 区域与 `docs/MCP.md` §4.3，各带能力编号与 CLI 等价入口，并写明"不得为省一轮而临时拼 shell"。CLI 产物逐字节未变。

### 3. ~~共享业务核心下沉（两入口不得各答一次）~~ ✅ 已落地

`draft-reads`（回执码与分页形状）、`knowledge-entries`、`topic-requests`、`draft-preparation`（子请求 id 由父 id 派生）、`mail-recall`（目标解析与远端调用，CLI 重复实现已删）、`resolveContactQuery`、预览由 `buildPreview` 一处产出。**此后任何新能力必须先进 `src/services/`，再上两个适配层。**

### 4. ~~安全与批准边界~~ ✅ 已落地

撤回走独立批准链 `mail_recall_approval_requests`（不放宽发送侧表，避免把"这行有没有草稿"分支塞进发送热路径）；批准行绑定 `email_id` + 当前 `mid` + 人眼预览完整哈希；两个 DB 触发器兜底；`RecallUnverifiedError` 单列（`retryable: false`，报成失败正是诱发重复撤回的原因）。
顺带修两处既有缺陷：WebUI 草稿批准路由用 `isPublicId` 校验 approval id，与工具公布的宽形态不符（`6ebe6a7`）；`sessionFactory` 惰性化 + `email_id` schema 改 integer（`333aab8`）；C18/C19 三面逐键一致（`ea32cb6`，探针修复前 5/11 → 修复后 22/22）。

### 5. ~~载荷记账~~ ✅ 已完成

MCP `full` **41,591 B / 26 工具**，`read-only` **20,028 B / 14 工具**（默认不声明 `outputSchema`）。逐次增量均为实测：C07 +2,134 B（买轮次）、C24 +2,573 B（买原本不存在的能力）。**累计 +4,707 B 记在各自能力行，须由 §7 以端到端数字兑付。**
此前记录的 41,590 B / +2,572 采于 `0ddd4f2`，此后 `333aab8` 把 `zymail_preview_recall` 的 `email_id` 由 `string` 改为 `integer`（描述逐字节不变，类型记号 +1 B），真实数字因此为 41,591。三处文档已按当前源码实测改正。

### 6. ~~§7 分母闸门~~ ✅ 已完成（`de33db0`）

`requiredCapabilityIds` 直接解析矩阵得出分母，`rollUpConditions` 输出 `capability_denominator` 与 `capability_denominator_ok`。实测**分母 30 项、当前只覆盖 8 项、缺 22 项**：`C01 C05 C07 C09 C10 C11 C12 C13 C17 C18 C19 C20 C21 C22 C23 C24 C25 C26 C27 C28 C29 C32`。探针 `probe-capability-denominator.mjs` 9/9。

### 7. **补齐能力场景** ✅ 机器可验部分已满：27 covered / 3 partial / 0 missing（分母 30）

28 个端到端场景，`capabilityCoverage()` 实测 **required 30、covered 27、partial 3（C21、C22、C24）、missing 0**，`ids_not_in_matrix` 与 `goals_without_capability` 之外无异常。分母已无 missing，剩下的 3 项 partial 按设计卡在真人边界（见第 12、13 项），不是遗漏。

两条防线，缺一不可：

- **argv 审计**（`probe-goal-argv.mjs`）：每个场景发出的 argv 都对着产品真实的 `parseStrictArgs` 与已发布 schema 校验，`query` 全系走严格解析。带反向对照——编造的 flag 必须被拒。它上线当天就抓到审计器自身的缺陷（把 spec 外的 flag 一律丢弃，等于把编造的 flag 藏起来）。
- **真机执行**（`probe-goal-execution.mjs`）：每个场景在独立的、真实 seed 的临时 home 里跑真实 CLI，断言到达终态。**28/28 全过**。
- **效率 harness 自测**（`measure-agent-efficiency.js` 自身跑一遍）：**28/28**。这条防线是后加的，见下。

真机执行立刻抓出一个真缺陷：`knowledge create` / `topic create` 用 `isPublicId` 校验 `request_id`（要求 26 位 base32），而 schema 公布的是 `^req_[A-Za-z0-9_-]{8,128}$` 且描述明说"UUID 等任意符合该形态的值都可用"。四层都错了，其中 WebUI 那层不报错而是**静默换成新 id**，直接丢掉幂等。已修（`963a155`）。

**harness 自身的夹具缺陷（`6d301f6`）**：第一次跑效率 harness 时 28 个场景里 **6 个恒定失败**，而同一个 harness 里的探针 28/28 全过。根因不是产品回归——harness 建的临时 home 是裸的，既没有收件人策略也没有授权 `import_roots`，两个都是 fail-closed 发送闸门，于是 `draft preview` 正确地以 `POLICY_UNAVAILABLE` 拒绝、本地附件被拒。探针里一直有一份正确的夹具副本，harness 没有，两份漂移了。**夹具收进 harness 成为 `provisionBenchHome`，两边共用**（漂移本身就是 bug），`taskHome` 在 `cold_start` 下每个 unit 新建的 home 同样 provision，否则整个验收条件会被读成产品属性。修复后 22/28 → 28/28。

回归测试同时钉住因果链两侧：无策略的 home **必须**拒绝，显式 `ZYMAIL_POLICY_TEST=0` 才测——否则 `node --test` 父进程继承的 `NODE_TEST_CONTEXT` 会让产品走 synthetic policy 回退，把这个缺口在测试环境里完全掩盖。

`capability_denominator_ok` 要求 missing 与 partial 同时为空，因此**在 C21/C22/C24 转 covered 之前，第 17 项跑出来的数字必然带 `capability_denominator_ok: false`**。这是诚实信号，不是失败：数字是真实的，覆盖范围写在报告里。

### 8. ~~7 个 `mock.module` 测试文件~~ ✅ 前提有误，无需改造

仓库里没有、也从未有过 loader shim；这七个文件一直用 Node 原生 `mock.module`。用 `scripts/test-runner.js` 的同一组 flag 实测（Node 26.9.0）**158 项全过**，其中发送路径上的 `api-session-send` 22/22。改成自制依赖注入缝等于用一个更弱的替身换掉 Node 自己的方案。
唯一前向风险：`options.namedExports` 在 Node 26 已弃用（建议 `options.exports`），但 CI 有 3 个 job 跑最低版本 22.16.0，本机无法证实该版本是否支持 `exports`——**不擅自改**，等最低版本抬到确认支持的版本再一次迁移。

### 9. ~~知识打分器漏掉自己发布的选择器~~ ✅ 已完成（`9f255e8`）

`knowledge find` 用 `anyOf` 发布四个选择器却只对 title+claim 建 token 集，`body_markdown` / `query` 按名字检索返回**成功但空**——在收件人解析阶梯第 1 级会被读成"本机无此记录"，是"发错人"路径上的 fail-open。已修并给 body 匹配设 5 次命中上限（否则长正文会压过标题精确匹配）。顺带治了一个 clean tree 上也失败的真红测试（`assertLocalDbEffects` 的 `write` 默认值反了）。

### 10. ~~C14 / C07 / C10 收口~~ ✅ 已完成（`da614a8` / `8a207ba` / `6c08d71`）

探针：C14 15/15（重放同 `rs_`/`dr_` 不写第二行；第二个附件缺失时第一个已落库且无草稿，重试 `replayed: true`；同字节异名报 `ATTACHMENT_NAME_CONFLICT`）、C07 13/13 + 9/9、C10 12/12。
探针吃过一次假通过并已在探针内注释标明：resolver 返回错误形状导致两条断言"通过"实为空数组。

### 11. ~~C18 / C19 收口~~ ✅ 已完成（`ea32cb6`），按 D3「暂不拒绝」定案

改 `reply_to` 产生新修订后，旧目标的批准**连授予都不行**（`APPROVAL_CONTENT_MISMATCH`），不存在"人以为批准 A、实际发 B"的窗口。转发不另写一套：`threaded-forward` 同样携带 `reply_to_api_mid`，`Fwd:` 主题只是显示文本。

### 11b. **第 19 步 优化结果与往返** 🔶 进行中：已修 1 处最大的

按真实调用数排序，最贵的场景是 `read-a-lot-of-mail`：**8 次调用 / 3,854 token**，其余多在 4–5 次。查下来不是场景设计问题，是**产品没告诉 Agent 还能这么问**：

- `query search` 默认返回 **30** 条、`--limit` 上限 **100**（`mail-query-spec.js:19`，实测：无 `--limit` 返 30、`--limit 100` 返 40）。也就是说"列出 30 封的主题"是**一次调用**的事。
- schema 公布了 `default/maximum` 和 `--paginate`/`next_cursor`，但**命令目录**只写"搜索邮件列表"、把 `--limit` 混在一行 filter 里不给默认值，scoped help **完全没提分页**，**skill 全文没有出现过 `--limit`**。
- 结论：Agent 只能保守猜一个小页再翻游标。同一行里 `contacts` 早就写了自己的默认值（"默认只回前 20 条候选"），`search` 是同样的情况却漏了。

已修（`31cf998`）：catalog 的 `search` 说明补上默认值、范围、"不自动续页、需更多加 `--paginate` 并用 `next_cursor`"；`skill-src/references/query.md` 补同一份契约，并明确"要列出 N 封先按 N 选 `--limit`，不要小页逐页翻"。

两个必须记下来的约束：

- scoped help 里一条子命令说明会**重复 3 次**，`cli-machine-help` 卡 4096 字节。第一版文案超了 7 字节，压到 3,956 收工——这是 token 预算，不是排版偏好。
- `--paginate` **没有**加进 query 层的 `filters` 行。那一行对整组渲染一次，但只有 `search` 可分页，`actions`/`senders` 聚合全量、在那儿给游标等于宣传一个不存在的页边界。`mail-query-spec.js` 的注释明写了这一点。

剩余场景的往返数尚未逐个核查；已知 `bind-and-unbind-a-contact` 5 次、`reply-inside-the-original-thread` 5 次（其中 2 次是故意的拒绝验证，不算浪费）。

第二轮（写回执自证）：`draft create` / `topic create` / `knowledge create` / `contacts bind` 的成功回执**都已经带回新建对象的 id**（`draft_id`、`context.context_id`、`current_revision.entry_id`、`binding` + 命中的 `candidate`）。场景里"再建一次 list/show 去把 id 找出来"那一轮，拿不到回执里没有的信息。skill 已在两处点明（`31cf998` 之外的 `b7daa0d`），并顺带点名 `bind` 回执的 `replaced: true`——覆盖既有绑定必须如实告诉用户，静默吞掉就是用户多了个他没同意的绑定。

**待你拍板的一项（有取舍，不是纯缺陷）**：发现路径上 `help query search` 要 **3,956 B / 1,088 token**，而**整个 `query` 组的 `help query` 只要 2,104 B / 581 token**——问一个子命令比问整组还贵近一倍。逐字段拆开看，scoped 载荷 = 整组载荷（2,104 B）+ `input_schema` 1,577 B + `subcommand_description` 122 B，其中那 9 个兄弟子命令的列表 **994 B，两边逐字节相同**。

也就是说：为"search 的参数是什么"付 1,088 token，其中约 250 token 是在回答"query 还有哪些别的子命令"，而这份列表在便宜 1,852 B 的 `help query` 里原样可得。去掉它不丢能力（一次调用可达），但会少掉一个"还能做什么"的顺手入口——对不知道 `help query` 存在的 Agent 是真实损失。**建议先不动**，把数字摆在这里由你定；真要省，skill 里写清"查子命令用 `<cmd> <sub> --help`，查同组其他命令用 `help <cmd>`"是零取舍的那一半。

**§7 之后量到的更大一项（同一类问题，不同量级）**：全表面 **107 个 scoped help 载荷**，中位数 1,338 B，**6 个 ≥ 4,096 B**——`draft create` **5,838 B**、`draft prepare` 5,610 B、`draft revise` 5,535 B、`draft send` 4,760 B、`knowledge revise` 4,662 B、`knowledge create` 4,624 B。**发送路径最常用的三个都在其中。**

`cli-machine-help.test.js:33` 的 4,096 B 上限**只对 `query search` 一个命令断言**。上限没被违反——断言只写在了唯一一处。这与夹具漂移同类：看似守住的约束实际只在一个采样点生效。

超限来自两项**别处已有的重复内容**：`input_schema`（2,171–2,542 B，`schema draft create` 单独就提供同一份契约，而 help 比 schema 还大 63%）与 `subcommands`（1,772 B，与 `help draft` 那份逐字节相同）。

不擅自改的理由：去掉 `input_schema` 会改变 `--help` 的契约内容，而 skill 目前把 `--help` 与 `schema` 当作同一契约的两个来源，**发送路径的输入契约是安全相关**。四个可选项与代价见性能报告 §8.4，**待你拍板**。

## 阶段 2 — 需真人（与解除暂停无关，但每条都要人在场）

### 12. **C21 批准来源证据** 🔶 已定分工（用户选 1b）

**分母保留全部 30 项，不因 oracle 需要人而剔除。** C21 拆成两半：

- **机器可验部分**进 §7 自动验收：工具公布的 approval id 人能打开（`6ebe6a7` 修的正是这个）、缺 `expected_preview_hash` 时路由拒绝、越权写入被触发器拒绝。
- **真人点击那一下**留在人工清单，不进自动分母。locator / token / handle / request id 都不是确认本身，报告里不得写成确认。

### 13. **C24 转 `覆盖`** ⬜

真人完成一次 WebUI 批准并让撤回真正落地。代码与探针已全过（75/75、31/31、17/17），**只差这一下真人点击**。

### 14. ~~**D1：本机附件导入目录**~~ ✅ 已定并执行

**已执行**：`~/.zymail/config.toml` 追加 `[attachments] import_roots = ["~"]`，用产品自己的加载器验证为 `importRoots: ["~"]`、`requireImportRoots: true`（门禁保持开启，未用 `false` 绕过）。原文件备份为 `config.toml.bak-20261001`。

**顺带发现的缺陷**：`config.js:91` 的 `expandPath()`（展开 `~`）只用在 `obsidian` 上，`attachments.import_roots`（第 208 行）只 trim。所以若写成 `~/Documents`，不会被展开，会被 `path.resolve` 当成字面量 `~` 目录——**静默失效**。本次写绝对路径规避。是否补上这行，等用户决定。

### 15. ~~**D3 复核**~~ ✅ 已定：维持现状

`mode=reply` 对解析不到本机的 `api_mid` **维持"暂不拒绝"**（用户 2026-10-01 定）。事实已上批准页，三个面逐键一致。若日后改为一律拒绝，需在 `draft create` 侧另加校验。

## 阶段 3 — 需解除测试暂停 → **已解除，待执行**

### 16. ~~**U2 恢复原生测试证据**~~ ✅ 已完成

全量 `npm run test:node` 实测 **2167 / 2167，0 失败**（Node 26.9.0，85 个 suite）。第 8 项点名的 7 个 `mock.module` 文件包含在内——它们本来就没问题，不需要 shim。

本轮新暴露并修掉的两个缺陷，都是"断言停在拆分前形状"那一类：`readArtifactManifest` 返回 `null` 时 `daily-verification.js:163` 直接解引用，TypeError 原文漏给 Agent（`a455584`）；以及效率 harness 的夹具缺陷（`6d301f6`，见第 7 项）。两者都不是靠"看起来通过"充数的——第二个是 harness 自测 22/28 变 28/28 才发现的。

### 17. ~~**§7 配对矩阵**~~ ✅ 已跑完（45 分钟）→ **结论：未通过**

工具侧闸门齐备：`MIN_PAIRED_ROUNDS_PER_CONDITION = 20`、`paired_rounds_per_condition_ok`、`tokens_p95` / `ms_p95` / `*_ci95`、冷暖分列、多重比较校正、`capability_denominator_ok`。场景侧也已补满（27 covered / 0 missing）。
结论口径：token 与机器时间配对差值的置信上界均 ≤ 0 才算不退化；至少一个主指标置信上界 < 0 才算严格改善；区间跨 0 且无法收窄为**未验收**。`token_accounting.complete=false` 时 token 门禁只能标未验收。

两点必须先说清楚，否则会误读结果：

- `capability_denominator_ok` 仍会是 **false**，因为 C21/C22/C24 按设计停在真人边界。数字本身是真实的，覆盖范围写在报告的 `capability_denominator` 里。
- 基线是 `ed45df6`（与 main 的 merge-base），候选是当前 HEAD，两侧跑**同一份** harness 脚本。所以配对差值里不含任何"我改了场景"的成分——改场景只会同向影响两侧、互相抵消。

**1 轮 hot_run 配对冒烟实测**（机器时间约 1 分钟，非验收数字，只用来看结构）：

- **28 个目标里 11 个 `not_comparable`**：依赖知识条目的 3 个，加上基线根本不具备的 8 个发送链目标（`reach-the-confirmation-boundary`、`compose-a-new-mail`、`reply`、`forward`、`edit-after-preview`、`bind-the-send`、投递确认、知识写入修订）。这不是失败，正是这轮改造新增的能力。
- 17 个可比目标里 **10 个逐字节相同**，2 个改善（`build-todays-digest`、`verify-the-pipeline-artifacts`，各 -0.1%）。
- **6 个字节退化**，最大的是 `find-mail-by-topic` **+312 B / +96 token（+4.8%）**。

**这个最大退化是我自己造成的，已实测归因**：`help query search` 在基线与改动前均为 **3,644 B**，在 HEAD 为 **3,956 B**，差值 **+312 B**，与该目标退化量**完全一致**。来源是第 11b 项里给 catalog 补的 `search` 默认值/分页说明（一条子命令说明在 scoped help 里渲染 3 次）。

这是一笔**有意的量化取舍**，不是疏忽：代价是每个走 `--help` 发现路径的 Agent 多付 312 B；收益是任何需要列 N 封邮件的 Agent 不再猜小页逐页翻（"列出 30 封主题"从 8 次调用 / 3,854 token 降到 1 次）。**盈亏平衡点约等于省下一次往返。**

但必须把一件事说清楚：**§7 harness 结构上无法为这项收益记账**。它的场景脚本直接发 argv，从不读 skill，所以它永远只能记录这 312 B 的成本，看不到那 7 次往返的节省。这不是"修得不好"，是量具的已知盲区。因此 §7 正式跑完时这一行**必然**是红的，退化归属已归因、原因已写明。**是否接受这笔取舍需要你拍板**——接受则该行按契约判未通过并写明根因与收益；不接受则回退 catalog 那一句、只保留 skill 里的契约（skill 对 harness 同样不可见，等于既无成本也无收益记录）。

**机器时间实测**（1 轮双侧，2026-10-01）：`cold_start` **50 s**、`hot_run` **39 s**、`failure_recovery` **53 s** → 三条件每轮合计 142 s，**20 轮全量 ≈ 47 分钟**。

此前按"冷启动每个测量单元重建 home 并重新 seed"估出来的 1.5–2 小时**高估了 2–3 倍**。这条要单独写下来，因为它直接改变取舍的账：回退 catalog 那句之后重跑只要 47 分钟，不是 2 小时——这个决策因此不必因为"重跑太贵"而被草率做出。

**完整报告：[agent-entry-performance-report.md](../specs/agent-entry-performance-report.md)**（2026-10-01，20 对 × 3 条件，基线 `ed45df6` / 候选 `d871745`）

**通过**：三条件齐备、20 轮达标、**成功率未下降**、**轮次未增长**、无单命令变慢、JSON 全部有效。

**未通过**，全部退化已归因到两个原因：

- **原因 A（本次改动 `31cf998`）**：`discover-filtered-search` +96 token（+9.5%）、`find-mail-by-topic` +96 token（+5.5%），同一次 `help query search` 调用，三条件 CI 均为点值 `[96,96]`——确定性变化，非噪声。
- **原因 B（既有产品改进）**：`preview-a-recall-without-touching-the-server` **+39 token（+7.4%）且机器时间 +25～28 ms**。基线回执是 `COMMAND_FAILED` / "recall did not complete" / `retryable: true`——让 Agent 重试一个永远不会成功的操作；候选是 `INPUT_INVALID` / 点名具体原因 / `retryable: false`。**质量上升，成本上升。**

**取得的改善只有 2 个目标**：`verify-the-pipeline-artifacts` −6/−3 token（冷启动 CI `[−6.008,−5.192]`）、`build-todays-digest` −1 token。另有 10 个目标逐字节相同。契约"至少一项严格改善"达成，但"任何独立功能都更省"**未达成**（16 个在范围目标中 14 个无收益）。

两条必须随数字一起读的限制：

- `token_accounting.complete: false` — 只测了工具回执字节，**7 类主要 token 成本未测**（模型回合、工具定义注入、缓存计费、重试与子代理、决策轮次）。按契约 §3.1，token 门禁只能标**未验收**。
- **11 / 28 目标 `not_comparable`** — 基线早 135 个提交，缺共享知识服务与整条发送链。这些能力**取不到"不退化"证据**，既非通过也非失败。

### 18. **真实宿主安装验收** 🔶 机器路径已过，真人路径待人

三个宿主的 profile 固定、跨 profile 升级必须显式 `replaceProfile`、CLI 装后不留 MCP 注册、发布包不含 `docs/specs/`。

`probe-install-entry.mjs` **12/12**，机器路径逐条覆盖：cli/mcp 两种 converge、profile 声明写入、**CLI 安装后不留 MCP 注册**、切回 cli 会移除 MCP 注册并重写 profile 声明、MCP 注册可读回、**活的服务端应答了探针**（不是读配置文件冒充）。真人路径（三宿主实际装载与激活）仍需人。

### 19. **发行包验证与发布** 🔶 机器路径已过，发布动作待授权

本项原先写的 `release-package` / `final-gates` **在仓库里不存在**，实际脚本是 `release:build` / `release:verify`、`validate-release-closure.js`、`verify-release-artifacts.js`。按实际脚本实测：

- `npm run release:verify` → `ok: true`，在隔离环境里真跑了 Agent 安装、**真实 Chromium 启动探针**、策略与产品 profile 校验，`isolated_environment: cleaned`。（其中 `agent_status: needs_user_action` 是该门禁**期望**的续跑状态，脚本第 369 行断言的正是它加 `installation.status === "installed"`。）
- `validate-release-closure.js` → 3 个入口可达 **210 个文件**（其中 `skill/` 17 个），全部 tracked 或在白名单内。
- `verify-release-artifacts.js` → release artifact boundary verified。

隐私：**历史不重写，当前版本不能有真实员工信息。** 原先此处记的"`outbound-commitment-tracking.md` 已核验 0 处"是错的——当时只脱敏了邮箱与 Message-ID，**八个人名原样留在工作树里**，而 `scan:sensitive` 与 `scan:published` 都返回 `ok: true`，即扫描器对真实人名没有任何规则。已修：该草案八个人名替换为角色占位符且刻意不保留对照表（`282f34d`）；`src/cli/command-schemas.js` 的 draft examples 带两个真实同事姓名配 pinyin 邮箱与一个真实 `api_mid`，而 `src/` **进发布包**，一并替换（`4f02514`）。
遗留：`示例联系人 <contact1@example.invalid>` 作为重名消歧夹具贯穿 `scripts/agent-eval/fixture.js`、`docs/USER_GUIDE.md` 与效率 harness，域名是保留的 `.invalid`/`.test`，无真实地址与真实事件关联，**本次未动，待用户拍板**。扫描器缺人名规则一事同样待用户拍板（建议显式禁名清单，且清单本身不得入仓）。

真正的发布动作（打 tag / 推送 / 发布）**未执行**，需要单独授权。

### 20. **真实发信（仅在必要时）** ⬜

**只发给你自己（本机邮箱所有者）**，不得发给任何其他人；先 `draft preview`、结束当前回合、你明确确认后才 `draft send`。

## 阶段 4 — 终局

### 21. **`outputSchema` 定案** ⬜

默认不声明；`--declare-output-schema` 路径保留。由真实宿主数字决定是否翻回默认声明——这直接决定 `full` / `read-only` 的载荷地板。

### 22. **逐能力验收报告** ⬜

每项能力给出成功率、质量、越权 / 重复投递 / 受保护收件人绕过 / 敏感泄漏（必须为零）、端到端 token、端到端机器时间，以及"至少一项取得可证明严格改善"的证据。统计不足的结论是"未验收"，不得静默删除未通过项。

### 23. **收口** ⬜

更新矩阵状态行、验收契约的证据链接、Hindsight initiative 页；台账写终态。

## 依赖顺序（不可颠倒）

```text
阶段 1（已完成 1–6、8–11）
  └─ 7 补齐能力场景（18/30，缺 12）
       └─ 17 §7 配对矩阵
            └─ 21 outputSchema 定案 ── 22 逐能力验收报告 ── 23 收口

12 / 13 / 14 / 15 真人项可与上述并行，但 13 是 C24 转「覆盖」的唯一条件
16（U2 恢复原生测试）与 17 不再被暂停阻塞，可与阶段 1 并行
```

## 不在清单内

- **双入口并存本身**。一个业务核心 + 每宿主预先固定一个入口，就是为此；不再讨论"要不要同时提供"。
- 解除测试暂停的默认时机。由你决定；阶段 1 全部不依赖它。
- 真实发邮件。默认不发。
