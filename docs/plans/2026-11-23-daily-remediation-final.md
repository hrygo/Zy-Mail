# Zy-Mail 日报整改最终方案

* **Author:** hrygo
* **Status:** Final（待实施）
* **Date:** 2026-11-23
* **Baseline:** Zy-Mail `1.20.4`，日报运行 `daily-1795395449171-88808-d62eb525`（703.231 秒，`phase=blocked`）
* **详细设计:** [日报回执会话与往返削减](2026-11-23-daily-receipt-recovery-and-turn-reduction.md)
* **实测依据:** [成本归因与宿主输出上限](../reports/2026-11-23-daily-receipt-recovery/cost-and-host-output-limits.md)
* **Related:** 早前日报回执问题的运行记录（已归入维护者私有归档）

--------------------------------------------------------------------------------

## 1. 结论

日报的问题不是"慢"，而是**最后一步会整次作废**。整改按"先止血、再根治、后提速"三批推进，总收益的绝大部分来自可靠性，而不是墙钟。

| 判断 | 结论 |
| --- | --- |
| 主因 | 签名回执靠模型搬运，错一个字符即验签失败 |
| 放大器 | CLI 提前声明 `local_write=true`，守卫把纯校验失败升级为 `blocked` |
| 可靠性 | 最近 5 次运行 3 次停在 `blocked` |
| 提速空间 | 干净路径约 80–90 秒（12%），失败路径另有 221 秒徒劳恢复 |
| 天花板 | 62% 的推理耗时属于"读 15 封邮件"的固有成本，不做承诺 |

## 2. 目标与非目标

**目标**

1. 签名回执不再经过模型上下文，回执损坏类失败归零。
2. 纯校验失败可在同一 run 内修正一次，不整次重来。
3. 15 封邮件在默认预算下 2 页读完，每页可被宿主完整交付。
4. 失败时向用户给出可操作原因，而不是 `next_action=null`。

**非目标**

- 不替换语义分析模型，不承诺消除推理耗时。
- 不改变 `daily` 的游标、窗口和日期隔离语义。
- 不在本方案内合并 PR #34 的 `context bundle` 通用能力。

## 3. 架构决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D1 | 完整签名回执存放于 run 级 evidence session，模型只传 `evidence_ref` 与 `receipt_ref` | 移除手工搬运；回执可被 CLI 复核 |
| D2 | `analysis-submit` 拆为只读校验与提交写入两段，evidence seal 最后落盘 | 校验失败不留业务写入；seal 存在即为完成标记 |
| D3 | 失败信封增加 `failure_stage`、`business_write_started`、`retryable_repair` | 让守卫和任何宿主都能区分"校验错"与"写了一半" |
| D4 | `handoff` 默认 32,768 字节，保留 65,536 上限；页面超限按 16 KiB 同游标重读 | 宿主单次输出上限 10,000 token，64 KiB 单页 12,776 token 必被截断 |
| D5 | 紧凑投影作为 `analysis-read` 的可选投影，复用 `context bundle` 的字段裁剪与预算摘要，不调用该命令 | bundle 无 run 绑定与回执，直接调用会脱离运行窗口 |
| D6 | 状态与不变量内移到 CLI，宿主钩子只保留续做与终止报告 | 见第 6 节；跨宿主可复用，且减少与宿主 API 的耦合 |

## 4. 分批实施

### P0 止血（1 个 PR）

范围：让校验失败可修正，且不依赖守卫的启发式。

- [`scripts/pipeline/pipeline-control.js`](../../scripts/pipeline/pipeline-control.js)：`writeStarted` 移到参数与领域校验之后，只反映真实业务写入。
- [`src/services/daily-analysis-submission.js`](../../src/services/daily-analysis-submission.js)：失败返回 `failure_stage=validate|write`、`business_write_started`、`retryable_repair`；安全 `receipt_ref`。
- [`.codex/hooks/zy-mail-daily-guard.mjs`](../../.codex/hooks/zy-mail-daily-guard.mjs)：接受 `failure_stage=validate` 且 `business_write_started=false`，进入 `rejected`。
- 修正预算：同一 run 最多 2 次提交，第 2 次仍失败才 `blocked`。

验收：在隔离环境复现纯校验失败（如 Schema 错误或合并回执超 64 条等 `INVALID_ARGUMENT`），第一次进入 `rejected`（`failure_stage=validate`、`business_write_started=false`），修正后第二次提交成功，`analysis_attempts=2`；回执验签失败或未知句柄保持 fail-closed（`SOURCE_NOT_AVAILABLE`，不写入业务文件）。

回滚：单 commit 回退，不涉及数据迁移。

### P1 根治（1 个 PR）

范围：回执不再进入模型上下文。

- 新增 `pipeline evidence-open --run-id <id>`，幂等，返回 `evidence_session_ref`；同时自动记录 `analysis_started`。
- `analysis-read` 的 `evidence`/回执字段改为引用；`analysis-submit` 只接受语义分析与引用。
- 提交顺序改为 analysis 先落盘、evidence seal 最后落盘。
- 活跃自动化提示词与 Skill 同步更新，删除手工 `pipeline phase` 指引。

验收：15 封真实 run 端到端完成；提交载荷 ≤8,000 字符；损坏回执或传入未知 `receipt_ref` 时保持 fail-closed（`SOURCE_NOT_AVAILABLE`、`business_write_started=false`），不留部分业务写入。

回滚：单 commit 回退，不涉及数据迁移。兼容路径不是开关：`analysis-submit` 的 `read_receipts` 仍是可选字段（[`src/cli/command-schemas.js`](../../src/cli/command-schemas.js)），旧调用方照旧可直接提交签名回执，与新增的 `evidence_session` + `receipt_refs` 并行校验；不存在 `--legacy-receipts` 开关。

### P2 提速（1 个 PR）

范围：分页、投影与配对评测。

- `analysis-read` 的 `handoff` 默认 32,768；`content`/`evidence` 保持 16,384。
- 新增 `--projection compact`：正文按比例截断、附件元数据投影、收件人聚合为计数与本人在 To。
- 页面截断检测：出现 `Warning: truncated output` 或 `…N tokens truncated…` 即丢弃，按 16 KiB 同游标重读。
- 配对评测：同一模型、同一邮箱 fixture，跑 3 次，记录回合数、墙钟、token 与覆盖率。

验收：15 封 ≤2 页且每页可解析；25 封 ≤3 页；配对评测干净路径 ≥10%、失败路径 ≥30%。

回滚：默认值改动可配置回退，投影为可选参数。

### P3 守卫归位（可选，单独评审）

范围：把状态真源移入 CLI，宿主钩子瘦身为续做适配器。详见第 6 节。

前置：P1 的 CLI run 状态可用。未通过评审则保持现状。

## 5. 与 PR #34 的边界

PR #34 新增的 `context bundle` 按单邮件、线程或主题聚合，产出 `anchor`、`thread_emails`、`action_items`、`attachments`、`related_knowledge` 与 `budget_summary`。

| 维度 | context bundle | 日报链路 | 采用 |
| --- | --- | --- | --- |
| run 绑定 | 无 `run_id` 与指纹 | 必须绑定 run | 不采用 |
| 证据回执 | 不签发回执 | 需签名回执 | 不采用 |
| 选择范围 | 单邮件、线程、主题 | 固定窗口 15 封 | 不采用 |
| 体积控制 | 正文截断、预算摘要、续读命令 | 需 10,000 token 内 | 采用设计 |

结论：日报不调用 `context bundle`；只把它的字段裁剪与预算摘要形态搬进 `analysis-read` 的 compact 投影。这样既保留 run 绑定与回执，又拿到单页所需的体积。

## 6. 守卫评估

### 6.1 它真正提供的价值

守卫 524 行，实际承担五条不变量，其中三条只有宿主层能做到：

| 不变量 | 实现方式 | 是否只有宿主层能做 |
| --- | --- | --- |
| 每日仅启动一次 | 先持久化 `daily_unknown` 再调用 `daily` | 否，CLI 可做 |
| 快照绑定 | 读 briefing 校验 run_id、日期、游标、计数、分级 | 否，CLI 已有 `pipeline verify` |
| 提交幂等与修正预算 | 输入哈希 + `INVALID_ARGUMENT` 判定 | 否，CLI 可做 |
| 部署仅一次 | `deploy_attempted` 先置位 | 否，CLI 可做 |
| 回合续做与终止报告 | Stop 钩子 `decision: block` | **是** |

正向价值是真实的：3 次 `blocked` 都是**被检出**的失败，而不是带着半份分析去部署；两次 `verified` 也证明它能跑通。强制"日报未完成"的最终报告，避免了假成功。

### 6.2 它的代价

| 成本 | 表现 |
| --- | --- |
| 误判 | `NO_PROGRESS` 只比较阶段与提交状态，不反映真实邮件进度 |
| 恢复门槛高 | 恢复要手写 4 行口令与授权句，逐字匹配 |
| 宿主绑定 | 依赖 `CODEX_THREAD_ID`、Stop/UserPromptSubmit 事件与 `decision: block` 协议 |
| 重复实现 | 快照校验与 `pipeline verify` 两套逻辑并行 |
| 耦合失败语义 | 只在 `INVALID_ARGUMENT` 且副作用全 false 时放行 | 
| 回合开销 | 握手、状态查询与恢复约 5–7 个回合 |

### 6.3 是否值得绑定宿主

值得，但只值得绑定**续做与报告**，不值得把状态机搬进宿主。

- 保留：Stop 续做、启动唯一性、终止报告、跨会话互斥。
- 内移：快照绑定、提交幂等、部署一次、修正预算——这些是数据事实，CLI 有全部输入。
- 移除：`NO_PROGRESS` 启发式、手写恢复口令。
- 泛化：CLI 签发 `run_session_token`，任何宿主（Codex、DSH、cron、人工）都能续做同一 run。

判断依据：宿主钩子的不可替代能力只有"阻止回合结束"和"注入下一回合指令"。其余都在复制 CLI 已有的判断，复制两份就会分叉一次。

## 7. 验收矩阵

| 场景 | 通过条件 |
| --- | --- |
| 纯校验失败后修正 | `INVALID_ARGUMENT`（如 Schema 错误或合并回执超 64 条）第一次 `rejected`（`failure_stage=validate`、`business_write_started=false`），修正后第二次 `ready`，run 不变 |
| 坏回执或未知句柄 | 保持 fail-closed：首条即抛 `SOURCE_NOT_AVAILABLE`（`failure_stage=validate`、`business_write_started=false`），不写入业务文件并由守卫阻塞；回执已由 P1 移出模型上下文，不再做按条拒收 |
| 15 封 handoff | 32,768 字节 2 页，均无截断标记且可解析 |
| 25 封 handoff | ≤3 页，索引连续 |
| 空窗口 | 不建 evidence、不记 `analysis_started`、不部署 |
| 提交中断 | `analysis_status=unknown` 并阻塞，不自动重试 |
| 重复启动 daily | 第二个会话被拒，原 run 不受影响 |
| 配对评测 | 干净路径 ≥10% 墙钟降幅，失败路径 ≥30%，质量非劣 |

## 8. 风险

| 风险 | 处置 |
| --- | --- |
| 32 KiB 在真实自动化仍被截断 | Phase 0 先记录每页 token 与警告状态；截断即回退 16 KiB |
| evidence session 引入新状态文件 | 复用 run 目录，随 run 清理；不新增数据库迁移 |
| 守卫改动引入新的假阻塞 | P0 保留旧判定为开关，观测一轮后移除 |
| PR #34 与 P1 同时改动 `analysis-read` | P1 基于 PR #34 合并后的主干开发 |

## 9. 未决

- 单页是否值得追求：需要先压缩到约 8,800 token，收益约 16 秒，排在 P2 之后评估。
- 守卫归位（P3）与 P1 的 CLI run 状态合并设计，需单独评审后再排期。
- 真实自动化的宿主版本（Codex Desktop `0.171.0-alpha.13`）与探针版本（`codex-cli 0.170.0`）的截断阈值差异待 Phase 0 实测。

--------------------------------------------------------------------------------

## 10. 实施状态

| 批次 | 状态 | 提交 | 验证 |
| --- | --- | --- | --- |
| P0 止血 | 已实现 | `6d0f525c` | `daily-automation-guard` 94 项、`daily-submission-failure` 4 项、`daily-analysis-submit` 与守卫集成 5 项通过 |
| P2 提速（分页） | 已实现 | `e0c6132b` | `daily-analysis-read` 10 项通过；新增 handoff/content 默认预算对比用例 |
| P1 根治 | 已实现 | `a0861eba` | `daily-evidence-session` 9 项、`daily-analysis-submit` + `daily-analysis-read` + 守卫 108 项通过；`generate-command-reference --check`、`validate:skill`、release closure 通过 |
| P2 提速（投影） | 已实现 | `d0db2442` | `daily-analysis-read` 14 项通过；同一 long 夹具 full 2 页 / compact 1 页；默认 full 视图由用例锁定不变 |
| P3 守卫归位 | 已实现 | `59facf2e` | 守卫改为续做适配器，阶段、提交幂等与修正预算、部署与核验的唯一性由 `pipeline run-session` 承担；`daily-run-session` 11 项、`daily-automation-guard` 83 项通过 |

P0 的实际验证范围是失败分类与守卫判定的单元和夹具测试；已确认坏回执与未知 `receipt_ref` 保持 fail-closed（`SOURCE_NOT_AVAILABLE`、`business_write_started=false`），不做按条拒收，可修正路径仅适用于纯参数校验失败（`INVALID_ARGUMENT`）。

P1 的实现边界：两个会话存储都用 `withSessionLock` 串行化读-改-写（[`src/services/daily-evidence-session.js`](../../src/services/daily-evidence-session.js)、[`src/services/daily-run-session.js`](../../src/services/daily-run-session.js)），拿不到锁返回 `IDEMPOTENCY_IN_PROGRESS`，超过 60 秒的锁按死进程遗留回收；证据会话的 `SESSION_TTL_MS` 为 24 小时，`openEvidenceSession` 每次先经 `pruneExpiredSessions` 清掉 mtime 超期的会话文件。D2 的两段式已落地（校验全通过后才进入写入），但落盘顺序是 evidence 先、analysis 后（[`src/services/daily-analysis-submission.js`](../../src/services/daily-analysis-submission.js)），并不是"evidence seal 最后落盘"，seal 也不承担完成标记：只有库中 run `status=completed` 时提交才重放。这只是未实现的顺序设想，没有功能缺口。`analysis-read` 的分页已不再携带 `read_receipt`（由 `daily-analysis-read` 用例锁定），`evidence-read` 与 `attachment text` 在给出证据会话时只回 `receipt_ref`。会话异常统一复用 `SOURCE_NOT_AVAILABLE`，未新增专用错误码。真实 15 封邮箱 run 的端到端验收仍未执行，现有证据来自临时运行时根目录下的完整日报夹具。

*本方案以实测与当前代码为准。实施前逐项复核，任何与实测冲突的条目以实测更新。*
