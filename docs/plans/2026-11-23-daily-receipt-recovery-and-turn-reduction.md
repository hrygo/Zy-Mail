# Zy-Mail 日报回执会话与 Agent 往返削减实施方案

* **Author:** hrygo
* **Status:** Proposed
* **Date:** 2026-11-23
* **Baseline:** Zy-Mail `1.20.4`，日报运行 `daily-1795395449171-88808-d62eb525`
* **Related:** 早前日报回执问题的运行记录（已归入维护者私有归档）
* **Superseded by:** [日报整改最终方案](2026-11-23-daily-remediation-final.md)；本文件保留为详细设计

--------------------------------------------------------------------------------

## Overview

本方案解决两个相互放大的问题：日报 Agent 需要把长签名读取回执复制到提交请求中，以及守卫把没有业务写入的校验失败记录成不可恢复状态。任一回执字符出错，11 分钟的分析就会在最后一步作废。

方案把完整签名回执从模型上下文移到受保护的 run 级 evidence session。Agent 只传递短句柄和语义分析。CLI 在只读阶段完成全部校验，在确认没有可修复错误后才开始写入，并让 analysis 文件先落盘、evidence seal 最后落盘，后者作为提交完成标记。守卫只在提交写入已经开始时 fail-closed；纯校验失败允许同一会话修正一次。

本方案同时把 handoff 的单页默认预算改为按 section 区分（`handoff` 32 KiB、`content`/`evidence` 16 KiB），并在守卫取得非空 run 后自动记录 `analysis_started`。32 KiB 的选择来自 2026-11-23 的宿主上限实测：单次工具输出上限为 10,000 token，32 KiB 的 2 页各约 7,599 / 5,455 token，65,536 字节的单页约 12,776 token 会被截断。PR #34 的通用 `context bundle` 和 WebUI 改善不替代日报专用链路；Issue #35 只有在日报回执与恢复路径完成后才能关闭。

--------------------------------------------------------------------------------

## The Problem

### 实测证据

| 观测项 | 2026-11-23 实测 |
| --- | --- |
| Agent 回合总耗时 | 703.231 秒（11 分 43 秒），37 个模型回合 |
| 26 次 CLI 命令实际执行 | 7.047 秒，约占 1% |
| 推理与命令参数生成 | 推理 433.9 秒（52 块）；命令参数生成 174.4 秒；消息输出 34.2 秒 |
| 单次最大提交载荷 | `analysis-submit` heredoc 10,766 字符 / 16,052 字节，生成耗时 108.2 秒；5 个回执占 3,718 字符 |
| handoff 分页 | 4 页，默认每页上限 16,384 字节；每页约 3,917 / 3,960 / 3,538 / 2,196 token |
| 同一 handoff 以 65,536 字节读取 | 52,671 字节 / 40,181 字符 / 约 12,776 token，`has_more=false`，CLI 405 ms |
| 宿主单次工具输出上限 | 10,000 token；超限保留首尾并插入 `…N tokens truncated…`，JSON 不再可解析 |
| daily 启动到 `analysis_started` | 约 107 秒（6 个回合，其中 4 页 handoff 约 60–70 秒） |
| 失败后恢复 | 约 221 秒（status、改写回执的尝试、守卫拒绝、收尾和宿主 high demand 等待） |

### 失败链

1. `pipeline analysis-read --section handoff` 默认读取 16 KiB，15 封邮件被拆成 4 页，Agent 串行消费。
2. SOP 要求在消费 handoff 前记录 `analysis_started`，实际记录发生在 4 页读完之后。
3. Agent 为附件读取取得 5 个 `daily-read-v1` 签名回执，并在提交请求中手工复制。
4. 其中一个附件回执的 payload 单字符错位，签名仍是原值。HMAC 验签失败。
5. `pipeline-control.js` 在标签校验前设置 `writeStarted=true`，CLI 返回 `INVALID_ARGUMENT` 和 `local_write=true`，但没有 analysis/evidence 业务写入。
6. 守卫只把“完整失败信封且全部副作用为 false”的 `INVALID_ARGUMENT` 视为可修正，因此把本次失败升级为 `blocked`。
7. 同一会话修正回执后再次提交，被守卫拒绝。原 run 无法继续，重跑 daily 又会违反窗口与游标约束。

### 宿主输出上限

2026-11-23 的只读探针与 451 条历史命令输出确认：宿主对单次工具输出有 **10,000 token** 上限，`max_output_tokens` 提高到 16,000 也不改变该上限。超限时保留首尾、插入 `…N tokens truncated…`，正文不再是合法 JSON，头部另有 `Warning: truncated output`。

因此 65,536 字节的单页 handoff（52,671 字节，约 12,776 token）会被截断；16 KiB 的 4 页和 32 KiB 的 2 页都在上限内。分页实测与组成分析见 [成本归因与宿主输出上限实测](../reports/2026-11-23-daily-receipt-recovery/cost-and-host-output-limits.md)。

### 现有设计与文档的边界

- [`docs/specs/daily-execution-performance-optimization.md`](../specs/daily-execution-performance-optimization.md) 已建立阶段观测、附件价值分级和确定性交接，但仍要求 Agent 手工记录 `analysis_started`，也未解决签名回执复制。
- [`docs/specs/agent-skills-execution-efficiency-plan.md`](../specs/agent-skills-execution-efficiency-plan.md) 已定义同 run 恢复原则，但守卫实际状态机仍把部分可修复错误当成未知写入。
- [`docs/specs/mail-value-finops.md`](../specs/mail-value-finops.md) 描述 analysis/evidence 原子替换和读取回执，但当前实现是先写 evidence、再写 analysis，且回执由模型搬运。
- 2026-11-23 核验：`~/.codex/automations/zymail/memory.md` 不存在，活动 `automation.toml` 不含 `memory`/`记忆` 引用；Issue #35 保持打开，PR #34 仍为独立候选。本方案保留这一外部运行态，不允许在实施或验收时重新引入整篇记忆文件。

本方案只修改日报证据交接、提交阶段语义、handoff 默认预算和自动化执行顺序。它保留既有邮件分析 Schema、知识资格、部署和验收语义。

--------------------------------------------------------------------------------

## Goals

1. 签名 `daily-read-v1` 回执不再默认进入模型上下文，也不再由 Agent 手工复制。
2. 校验失败时 CLI 明确返回 `failure_stage=validate` 和 `business_write_started=false`；守卫允许同一 run、同一会话修正一次。
3. 一旦 analysis 或 evidence 业务写入开始，进程中断和未知结果继续 fail-closed，不自动重试、不重跑 daily。
4. `analysis_started` 在 Agent 消费任何 handoff 之前记录，且不依赖模型记得执行阶段命令。
5. 15 封邮件的 handoff 在 32 KiB 预算下 2 页完成；25 封最多 3 页。单页只在载荷压缩到约 8,000 token 以内并经真实宿主确认后启用。
6. analysis/evidence 的对外可见状态只有“未提交”和“已完整提交”；进程崩溃不能留下可被误认作完成的半提交。
7. 保持旧 `read_receipts` 调用方可工作一个兼容周期。
8. `evidence-open` 在守卫重试和进程结果丢失后仍能返回同一会话，不生成多个可竞争的回执账本。
9. 用配对样例比较成功率、工具轮次、墙钟时间、cached/uncached input token、output token 和工具错误数。

## Non-Goals

* 不修复宿主 high demand；该错误单独观测，不归因于日报代码。
* 不用 PR #34 的 `context bundle` 替代 `analysis-read`、`analysis-submit` 或守卫。
* 不降低 P0/P1/P2 覆盖，不截短正文，不因性能目标跳过证据。
* 不改变邮件发送、回执撤回、部署、飞书、待办或知识写入授权。
* 不恢复历史 run，不重跑本次已提交游标，不修改旧 analysis/evidence。
* 不重新引入整篇 memory 文件。运行审计使用守卫状态和 `pipeline timeline`。
* 不通过降低模型推理档位来替代协议修复；模型档位另做配对实验。
* 不在本方案中修改生产代码；本文交付的是实施设计和验收标准。

## Open Questions

* **32 KiB 预算在真实自动化中的交付确认：** 32 KiB 预算产生 2 页（约 7,599 / 5,455 token），均在 10,000 token 上限内；但探针运行于 `codex-cli 0.170.0`，日报运行于 Codex Desktop `0.171.0-alpha.13`。实施 Phase 0 必须在真实自动化中记录每页的警告状态与是否可解析，再决定是否尝试单页。
* **单页是否值得追求：** 单页需要把 52,671 字节压到约 8,000 token 以内（收件人列表 10,881 字节、附件元数据 5,257 字节是主要空间）。如果压缩后仍超过上限，保持 2 页即可，不为此再引入新协议。

--------------------------------------------------------------------------------

## Critical User Journeys

### CUJ 1：正常非空日报

* **Given:** 当日 daily 已提交，cursor 固定，run 包含 15 封邮件。
* **When:** 自动化完成守卫握手，调用 `guard start`。
* **Then:** 守卫执行 daily，创建 evidence session，记录 `analysis_started`，返回 `run_id`、`evidence_session_ref` 和计数；Agent 用 32 KiB 预算读取 2 页 handoff，只返回 semantic 分析和短句柄；CLI 完成校验并原子提交 analysis/evidence。

### CUJ 2：校验失败后同一会话修正

* **Given:** evidence session 中存在一个签名损坏或内容不匹配的回执。
* **When:** 守卫调用 analysis-submit。
* **Then:** CLI 返回 `DAILY_RECEIPT_*`、安全 `receipt_ref`、`failure_stage=validate`、`business_write_started=false` 和重读该证据的 `next_action`；守卫进入 `rejected`，保持 `active`；Agent 修正证据并再次提交，原 run 不变。

### CUJ 3：提交写入中断

* **Given:** 校验已经通过，CLI 开始写 analysis 或 evidence。
* **When:** 进程崩溃、超时或返回不完整信封。
* **Then:** 守卫进入 `analysis_status=unknown` 并阻塞；不自动重试。若 evidence seal 尚未落盘，本次提交不被视为完成；若 seal 已落盘，必须通过只读产物核验对账。

### CUJ 4：宿主截断 handoff

* **Given:** 首次 handoff 请求返回的页面被宿主标记截断（头部 `Warning: truncated output` 或正文出现 `…N tokens truncated…`）。
* **When:** Agent 丢弃该页，用同一输入 cursor 以 16 KiB 重读。
* **Then:** 每页记录 `start/end` 和各页输入 cursor；只有 CLI 返回 `has_more=true` 才继续下一页。宿主截断不改变 run、不重跑 analysis-read 的第一页、不拆分邮件身份。被截断的页面不得用于语义分析，即使其中仍包含部分可读 JSON。

### CUJ 5：空窗口

* **Given:** daily 返回 `counts.total=0`。
* **When:** 守卫完成快照核验。
* **Then:** 不创建 evidence session，不记录 `analysis_started`，不读取 handoff，不分析、不部署；守卫进入 `empty`。

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Run 级 evidence session

```text
guard start
  ├─ zy-mail daily --agent-json
  ├─ pipeline evidence-open
  │    ├─ verify run/report date/snapshot
  │    ├─ create protected evidence-session file
  │    └─ record analysis_started
  └─ forward daily envelope unchanged; expose run_id + evidence_session_ref in status/stderr
            │
            ├─ pipeline analysis-read --section handoff --evidence-session <ref>
            ├─ pipeline evidence-read --evidence-session <ref>
            └─ attachment text --run-id <run> --evidence-session <ref>
                         │
                         └─ append exact signed receipt + return receipt_ref

Agent submits {run_id, evidence_session_ref, semantic}
                         │
                         ▼
guard submit
  ├─ validate: read-only DB + parse + receipt verification
  ├─ commit: write analysis first, evidence seal last
  └─ accepted / rejected(pre-commit) / unknown(commit started)
```

#### 1.1 Session storage

Store one JSON document per session at:

```text
<ZYMAIL_HOME>/data/daily-evidence-sessions/<evidence_session_ref>.json
```

`evidence_session_ref` is 16 random bytes encoded as unpadded base64url. It has 128 bits of entropy and exactly 22 characters, matching `^[A-Za-z0-9_-]{22}$`. It is a lookup handle, not an authorization token. The CLI still checks the manifest's run identity, run fingerprint, local principal and signing-key validity.

Session document schema:

```json
{
  "schema_version": 1,
  "evidence_session_ref": "...",
  "guard_session_id": "...",
  "run_id": "daily-...",
  "run_fingerprint": "sha256:...",
  "report_date": "2026-11-23",
  "principal_id": "local_cli",
  "created_at": "...",
  "updated_at": "...",
  "state": "open",
  "receipts": [
    {
      "receipt_ref": "der_...",
      "receipt_hash": "sha256:...",
      "evidence_ref": "attachment:2454",
      "start": 0,
      "end": 8000,
      "text_hash": "sha256:...",
      "source_observation_kind": "xlsx",
      "signed_receipt": "<daily-read-v1 token>",
      "created_at": "..."
    }
  ]
}
```

Rules:

- `state` is `open`, `committed`, or `consumed`.
- At most one unexpired session may exist for `(guard_session_id,run_id,principal_id,report_date)`. `evidence-open` takes the global `<ZYMAIL_HOME>/data/daily-evidence-sessions/.open.lock` while it scans and creates; repeating the same request returns the existing handle and state with `reused=true`. This is required because the first success may be lost when the guard process or its stdout is interrupted. The global lock uses the same timeout and stale-lock rules as the per-session lock.
- The `signed_receipt` token is an HMAC proof-of-read, not a reusable authorization grant. It is stored only in the protected session file; no CLI command returns it to the Agent in session mode.
- Store signed receipt tokens, hashes and evidence IDs only. Do not store email or attachment text.
- Maximum 64 receipts and 1 MiB per session. The existing analysis-submit schema uses the same 64-receipt bound.
- `evidence-open` removes sessions older than 24 hours before creating a new one. Cleanup failure is a warning and never prevents creating or using the current session.
- Never follow a session-directory or session-file symlink. Resolve and verify the real session directory stays under `ZYMAIL_HOME/data`; on POSIX, reject files with group or other permission bits. Create the directory with `0700` and files with `0600`; Windows uses the same 0600 write mode through Node and documents best-effort ACL behavior.
- Use a per-session `<evidence_session_ref>.lock` file created `wx` with mode `0600` for append and state transitions; apply the same symlink and permission rules. Write a temp file in the same directory, fsync the file, atomically replace the target, then fsync the directory.
- Lock acquisition waits at most 5 seconds. A lock older than 60 seconds is renamed to a unique quarantine name before retrying; otherwise return `DAILY_EVIDENCE_SESSION_BUSY` without modifying the session. Calls normally complete far below 100 ms, so a one-minute lock is evidence of a crashed writer rather than a valid long operation.
- Directory `fsync` is required on POSIX. On Windows, unsupported directory fsync errors (`EINVAL`, `EPERM`, `EBADF`) are reported as a bounded warning because Node does not expose a portable directory-fsync guarantee there; file fsync and atomic replace remain mandatory.
- `receipt_ref` is `der_` followed by 16 random bytes encoded as unpadded base64url: `^der_[A-Za-z0-9_-]{22}$`.
- A receipt identity is `(evidence_ref,start,end,text_hash,source_observation_kind)`. The same identity and same signed token are idempotent; disjoint ranges for the same evidence are allowed; the same range with different content raises `DAILY_RECEIPT_EVIDENCE_MISMATCH` and never replaces the earlier receipt.

#### 1.2 Commands

Add one CLI subcommand, session fields on three existing commands and one attachment flag:

```text
zy-mail pipeline evidence-open --input - --agent-json
  input: {"guard_session_id":"...","run_id":"daily-...","report_date":"YYYY-MM-DD"}
  output: PIPELINE_EVIDENCE_SESSION_READY
          data.evidence_session_ref
          data.state
          data.reused
          data.analysis_started_recorded

  If the session is created but the observation event fails, return ready with
  warning ANALYSIS_STARTED_OBSERVATION_FAILED and analysis_started_recorded=false.
  Do not delete the session and do not block the analysis; the phase event is
  observational, not a business prerequisite.

zy-mail pipeline analysis-read --input - --agent-json
  input adds optional evidence_session_ref
  output echoes evidence_session_ref and validates its run/date binding

zy-mail pipeline evidence-read --input - --agent-json
  input adds optional evidence_session_ref
  with a session: append receipt, return receipt_ref, omit read_receipt
  without a session: preserve legacy read_receipt

zy-mail attachment text --id <id> --run-id <run> --evidence-session <ref> --agent-json
  with a session: append receipt, return receipt_ref, omit read_receipt
  without a session: preserve legacy read_receipt

zy-mail pipeline analysis-submit --input - --agent-json
  input adds optional evidence_session_ref
  with a session: load and verify all receipt tokens from the session
  with read_receipts: preserve legacy direct-token path
  both together: reject before any business write
```

`analysis-read`, `evidence-read` and `attachment text --run-id` remain local-only and never access Coremail. A command that appends a receipt declares `local_write=true`; without an evidence session it remains a read-only command. `evidence-read` may use the read-only database while still appending a session receipt; `local_write` describes the session append, not a second writable DB connection.

#### 1.3 Session lifecycle

- `evidence-open` is called by the guard after daily returns a non-empty `DAILY_BRIEFING_READY` window. It records `analysis_started` once and returns the short handle. Observation failure is a warning, not a failure of the evidence session.
- `evidence-open` is idempotent for one guard session. The guard may retry it once after a lost or malformed local response without rerunning daily; this local-session retry is separate from the one analysis-correction attempt, and the second call returns the same handle. If session creation still fails, enter `blocked` with the local storage code and preserve the committed cursor for operator-led recovery.
- The guard stores `evidence_session_ref` in its state, adds it to `status`, and includes it in the bounded `ANALYSIS_INSTRUCTIONS` text. The daily envelope on stdout remains unchanged. The Agent uses the handle only as an opaque CLI parameter; it must never request the raw receipt or treat the handle as an authorization grant.
- `analysis-submit` validates the session state and run fingerprint before reading receipts.
- A successful commit sets `state=committed` and records `analysis_hash`. A later command may only read that state for reconciliation; it cannot issue a new capture grant from a different analysis hash.
- Before creating or replacing artifacts, `prepareDailyAnalysisSubmission` verifies the existing analysis/evidence state. Both files absent is the only state that may start a new commit. A valid sealed pair returns `replayed=true` for the same analysis hash and raises `REVISION_CONFLICT` for a different hash. A one-sided, corrupt or mismatched pair raises `DAILY_SUBMISSION_STATE_AMBIGUOUS` and must be reconciled read-only; it is never overwritten by an ordinary retry.
- The next `evidence-open` cleans sessions older than 24 hours. Receipt append and analysis submit never delete a session. An analysis must finish inside that window; afterward `DAILY_EVIDENCE_SESSION_INVALID` requires an explicit evidence re-read rather than silently treating stale receipts as current.

### 2. Two-phase analysis submission

Refactor [`src/services/daily-analysis-submission.js`](../../src/services/daily-analysis-submission.js) into two capabilities:

1. `prepareDailyAnalysisSubmission(args)`:
   - Uses a read-only database connection.
   - Loads context, pages, pack and read receipts.
   - Re-parses local XLSX observations once.
   - Verifies every receipt, source hash, run fingerprint, analysis identity, coverage and shard plan.
   - Builds the final analysis, evidence body, seal, knowledge screening and capture contexts in memory.
   - Performs no business write.

2. `commitDailyAnalysisSubmission(prepared)`:
   - Sets `business_write_started=true` immediately before the first analysis file write.
   - Writes analysis to its temporary file and atomically replaces `agent-analysis.json`.
   - Writes evidence to its temporary file and atomically replaces `agent-analysis-evidence.json`.
   - Treats the evidence seal as the commit marker because it binds the analysis hash.
   - Returns the existing `PIPELINE_ANALYSIS_ACCEPTED` shape plus `failure_stage=null`, `business_write_started=true`, `validation_ms`, `commit_ms` and `receipt_count`.

`submitDailyAnalysisWithLocalParse` remains as a compatibility wrapper that calls prepare followed by commit. New `pipeline-control.js` and guard paths call the two phases explicitly.

`pipeline-control.js` wraps request parsing, session loading, context/pack reads, semantic assembly, `prepareDailyAnalysisSubmission` and all other pre-commit checks in one validation boundary. Every failure before `business_write_started=true` returns a complete `command-result-v1` failure envelope with `failure_stage=validate` and `business_write_started=false`. This includes schema errors, `ANALYSIS_IDENTITY_MISMATCH`, receipt failures and unreadable local context; recovery cannot depend on a particular error being a `KnowledgeError`.

#### Commit visibility

Readers must apply this order:

1. Analysis alone: uncommitted; do not deploy or report accepted.
2. Analysis + sealed evidence whose `analysis_hash` matches: committed.
3. Evidence mismatch or missing analysis: fail-closed; preserve files for reconciliation, do not overwrite them.

This ordering avoids a new database table and avoids changing every artifact consumer to a new bundle format. A single bundle is documented as an alternative and rejected for this iteration because it expands the production write surface without improving the user-visible guarantees claimed here.

### 3. Guard state machine

For the guarded daily automation, the guard remains the only entry point that can start daily, submit analysis, deploy or verify the run. The CLI commands remain independently callable for compatibility and tests, but the automation prompt does not bypass the guard.

```text
activation_pending -> armed -> active
                                ├─ analysis_status=validating
                                │    ├─ rejected  (known pre-commit failure)
                                │    │    └─ one corrected attempt
                                │    ├─ ready      (PIPELINE_ANALYSIS_ACCEPTED)
                                │    └─ unknown    (crash / commit started)
                                └─ blocked
```

Before invoking analysis-submit:

- Verify the same guard session, run identity, date, cursor and snapshot.
- Reject a repeated identical request digest.
- Increment `analysis_attempts` and save `analysis_status=validating`.

After an explicit failure envelope:

- If `data.failure_stage=validate` and `data.business_write_started=false`, set `analysis_status=rejected`, retain `phase=active`, and store bounded `analysis_issue_paths` if present.
- If `analysis_attempts=2` and the second attempt is still rejected, set `phase=blocked` with `ANALYSIS_INPUT_REJECTED`.
- If `data.business_write_started=true`, or the envelope is malformed, the process crashes or the result is unknown, set `analysis_status=unknown`, `phase=blocked`, and require read-only reconciliation.
- Never use `side_effects.local_write` alone as the business-write signal. `local_write` can include non-domain journal state; `business_write_started` is the explicit commit boundary.

The existing one-correction budget remains. This prevents an automated loop from repeatedly changing analysis content while holding a committed cursor.

### 4. Receipt errors

Add these `KnowledgeError` codes. Receipt, ambiguity and invalid-session failures use `retryable=false`: the same request must not be retried and `next_action` describes a corrected or reconciliation request. A transient lock conflict is the one exception and may carry `retry_after_ms`.

| Code | HTTP | Retryable | Meaning | Next action |
| --- | --- | --- | --- | --- |
| `DAILY_RECEIPT_INVALID` | 422 | false | Receipt payload or signature is malformed | `REREAD_DAILY_EVIDENCE` |
| `DAILY_RECEIPT_STALE` | 409 | false | Receipt is bound to another run, fingerprint or principal | `RELOAD_DAILY_ANALYSIS` |
| `DAILY_RECEIPT_EVIDENCE_MISMATCH` | 422 | false | Valid receipt does not match current evidence | `REREAD_DAILY_EVIDENCE` |
| `DAILY_EVIDENCE_SESSION_INVALID` | 422 | false | Session is missing, expired or bound to another run | `REOPEN_DAILY_EVIDENCE_SESSION` |
| `DAILY_EVIDENCE_SESSION_BUSY` | 409 | true | Another writer still holds the session lock | `RETRY_AFTER_SESSION_UNLOCK` |
| `DAILY_SUBMISSION_STATE_AMBIGUOUS` | 409 | false | Existing analysis/evidence artifacts are one-sided, corrupt or mismatched | `RECONCILE_DAILY_SUBMISSION` |

The failure payload carries only bounded, safe fields:

```json
{
  "status": "failed",
  "code": "DAILY_RECEIPT_INVALID",
  "retryable": false,
  "data": {
    "failure_stage": "validate",
    "business_write_started": false,
    "receipt_ref": "der_...",
    "evidence_ref": "attachment:2454"
  },
  "next_action": {
    "code": "REREAD_DAILY_EVIDENCE",
    "command": "zy-mail attachment text --id 2454 --run-id <run> --evidence-session <ref> --local-parse --agent-json"
  }
}
```

Do not return the signed token, email body, attachment text, absolute runtime path or SQL details. Extend [`src/knowledge/errors.js`](../../src/knowledge/errors.js) safe detail keys for `receipt_ref` and `evidence_ref`. `receipt_ref` must match `^der_[A-Za-z0-9_-]{22}$`; `evidence_ref` must match `^(?:mail|attachment):[1-9][0-9]{0,18}$`. The rendered `next_action.command` contains the concrete run ID and session handle; it never uses the placeholder text shown above.

### 5. Handoff and startup

- In [`src/services/daily-analysis-read.js`](../../src/services/daily-analysis-read.js), keep the 16 KiB default for `content` and `evidence`, but use 32,768 bytes as the default for `section=handoff`.
- Keep the hard maximum at 65,536 so hostile input cannot request unbounded output, but do not use it as the section default: a 65,536-byte handoff page is 52,671 bytes and about 12,776 tokens, above the measured 10,000-token host limit.
- Add `evidence_session_ref` to the read result when supplied. Do not add a new page count or token estimate that becomes stale when the host truncates.
- The first handoff request uses the section default. Host truncation is observed by the Codex tool wrapper, not by the CLI. A page is usable only when neither the `Warning: truncated output` header nor the `…N tokens truncated…` body marker is present. On truncation, discard that page and reissue the same page input cursor with 16 KiB; if the 16 KiB page is still truncated, stop with `HOST_OUTPUT_TRUNCATED`; do not advance to `next_cursor`. A complete CLI page with `has_more=true` always uses `next_cursor`.
- Keep every default page at or below about 8,000 estimated tokens. If a later change makes a page larger, the measured host limit applies, not the byte budget alone.
- If a single page is required later, compact only the measured fields: recipient lists to counts + principal-in-To + first few recipients (about −2,700 tokens), attachment metadata to name/type (about −800), and per-email text to 70% with a continuation flag (about −1,300). The 15-email payload drops from about 13,611 to about 8,800 tokens. Do not raise `max_bytes` to reach one page.
- `pipeline evidence-open` records `analysis_started` once. The SOP no longer instructs the Agent to call `pipeline phase` manually.
- The active automation prompt must require `bootstrap` as the first shell command, before loading Skill/reference files. `bootstrap` and the Stop hook are pre-existing automation components and are not redesigned here. If `activation_pending`, do not append memory or read additional files; end the turn so the Stop hook can resume.
- After the Stop hook arms the session, load the daily Skill once, call `status`, then `start`. The prompt must say `read_receipt` is opaque and must not be copied; use `evidence_session_ref` and `receipt_ref`.

### 6. Observability

Do not add new pipeline event names; the `pipeline_run_events` table has a closed event enum and unique `(run_id,event_name)` constraint. Continue to use `analysis_started` and `analysis_completed`.

Expose these guard/status fields:

```text
evidence_session_ref
analysis_started_recorded
analysis_stage
analysis_attempts
analysis_status
analysis_code
failure_stage
business_write_started
receipt_count
```

`handoff_bytes` and `handoff_pages` are recorded by the paired evaluation and review evidence, not inserted into the immutable pipeline event table or guard status unless a later schema change is approved. Do not record email text or receipt tokens in status output.

### 7. PR #34 boundary

PR #34 adds `context bundle`, generic `next_action` improvements, SSE, batch triage, hotkeys and Today upcoming. It does not modify the daily guard, daily SOP, `daily-analysis-read`, `daily-analysis-submission`, `pipeline-control` or signer. Its `context bundle` has no run fingerprint, analysis scaffold, daily-read receipt set or analysis-submit idempotency and cannot replace this design.

PR #34 may merge independently. The implementation branch for this plan must be based on the merged main branch, not stacked on the PR #34 feature branch. Any overlapping files (`src/cli/command-catalog.js`, `skill/SKILL.md`, `skill/references/command-reference.md`, `docs/plans/INDEX.md`) must be rebased after PR #34 lands.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A：只把 handoff 默认值改为 64 KiB

* **Pros:** Small change; removes two likely model turns.
* **Cons:** Does not remove manual signed-token copying; no recovery for validation failures; no phase correctness; and the measured 10,000-token host limit truncates a 52,671-byte page into invalid JSON.
* **Reason for rejection:** Rejected by author because the observed failure is a receipt and guard protocol failure, not only a page-size issue, and the page-size change does not survive host measurement.

### Alternative B：继续让 Agent 复制一个聚合 token

* **Pros:** No persistent session file; one model-visible token instead of five.
* **Cons:** Still exposes a long opaque value to the model; a single character error invalidates the aggregate; the token grows with every evidence range; no safe receipt-level error.
* **Reason for rejection:** Rejected by author because it preserves the class of failure the issue reports.

### Alternative C：把 evidence session 放进 SQLite 新表

* **Pros:** Transactions and indexes; easy cleanup queries.
* **Cons:** Requires a schema migration, upgrade policy hashes, doctor/legacy/source-catalog updates and a larger rollback surface for short-lived receipts that contain no business data.
* **Reason for rejection:** Rejected by author for the first implementation because a bounded run-scoped file gives the required atomicity and keeps the change out of the core schema. A future migration can move the ledger if cross-process query requirements justify it.

### Alternative D：单一 submission bundle

* **Pros:** One atomic object contains analysis and evidence; readers have one source of truth.
* **Cons:** Changes every artifact consumer, deploy verification, knowledge runtime and recovery reader; the current evidence seal already binds the analysis hash.
* **Reason for rejection:** Rejected by author because analysis-first + evidence-last ordering provides the required “no visible half-submission” guarantee with a smaller write surface. A bundle can be reconsidered if consumers need one-file export.

### Alternative E：让 `context bundle` 承担日报分析输入

* **Pros:** Reuses PR #34 work and reduces generic query turns.
* **Cons:** It does not bind a committed daily run, cursor, scaffold, report date, run fingerprint or signed attachment receipts; it cannot authorize a daily submission.
* **Reason for rejection:** Rejected by author because it would create a second unverified daily contract.

### Alternative F：只要校验失败就允许无限重试

* **Pros:** Easy recovery for malformed input.
* **Cons:** A committed cursor can be paired with repeated semantic rewrites; a model can loop indefinitely; a process crash during commit is not distinguishable from a pre-commit error.
* **Reason for rejection:** Rejected by author because recovery must be bounded and fail-closed at the first business write.

--------------------------------------------------------------------------------

## Non-Functional Requirements

### Security and privacy

* The ledger lives under `ZYMAIL_HOME`; no body text, attachment bytes, credentials, cookies or SIDs are stored.
* Session handles are random 128-bit lookup keys; possession alone does not bypass run identity, principal or signature checks.
* No receipt token is written to logs, guard status, error messages or review reports.
* Session file read rejects symlinks and unsafe permission bits. Failure to establish a safe root is a hard error, not a fallback to the current directory.
* The session is not a new authorization grant. It only reduces model copy errors while preserving existing signer and principal checks.

### Performance and latency

* CLI file and lock work must stay below 100 ms p95 on the local test machine for ordinary sessions.
* The 15-email fixture should produce `handoff_pages<=2` under the 32,768-byte default; each page must stay under the measured 10,000-token host limit.
* The 25-email fixture should produce `handoff_pages<=3` under the same default; every page must be delivered without the truncation header or body marker.
* The primary success target is reduced failure and recovery, not a claim that model semantic analysis becomes instantaneous. The clean-path saving measured on 2026-11-23 is about 80–90 seconds (about 12%), so the paired gate is 3 fewer turns on the success path, at least 10% lower wall time on the success path, and at least 30% lower on the failure path; turn count and success rate are gated separately.

### Rollout and rollback

* Both `read_receipts` and `evidence_session_ref` work during the compatibility window.
* The new automation must not be enabled until the installed CLI exposes `pipeline evidence-open` and the installed Skill documents `evidence-session`.
* Revert the new automation prompt before reverting the CLI if a mixed-version install is unavoidable.
* Ledger files are inert without the matching signing key and run; rollback does not delete them. A later cleanup removes them by age.
* No migration is required, so a code rollback does not alter the user's database schema.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Phase 0：Baseline fixture and failing tests

#### 1. `test/daily-analysis-read.test.js` (Modify)

Add a synthetic 15-email, 22-attachment handoff fixture that records the CLI envelope byte count and page count. Add a 25-email fixture. Assert current/default behavior before the change so the test demonstrates the 16 KiB multi-page baseline.

#### 2. `test/daily-analysis-submit.test.js` (Modify)

Add a fixture with one signed receipt whose payload is changed by one character while the signature is left unchanged. Assert the current failure envelope and the absence of analysis/evidence files. This is the baseline for the new structured receipt error.

#### 3. `test/helpers/daily-value-fixture.js` (Modify)

Extend the existing helper with deterministic 5, 15 and 25-email builders, controlled P0/P1/P2 counts, local attachment rows and a corrupt-receipt mutation hook. All tests must set `ZYMAIL_HOME` to a unique temporary directory before importing `src/`.

### Phase 1：Evidence session and command contract

#### 4. `src/paths.js` (Modify)

Add `dailyEvidenceSessions: resolve(ZYMAIL_HOME, 'data', 'daily-evidence-sessions')` and include it in `ensure()`. Do not expose this path in agent-facing public roots.

#### 5. `src/services/daily-evidence-session.js` (Create)

Implement the session schema, random handle generation, open/read/append/consume/cleanup operations, per-session lock, symlink rejection, 0700/0600 modes, 64-receipt/1 MiB bounds and durable atomic JSON writes. Export pure validation functions for tests; do not import CLI argument parsing into this service.

#### 5a. `test/daily-evidence-session.test.js` (Create)

Cover idempotent open by guard session, concurrent open, duplicate receipt append, conflicting range, stale-lock quarantine, active-lock busy, cleanup warning, symlink rejection, POSIX modes, 64-receipt/1 MiB bounds, durable replacement and crash-left temp-file cleanup.

#### 6. `src/cli/command-schemas.js` (Modify)

Add `pipeline['evidence-open']` with `{guard_session_id, run_id, report_date}`. Add optional `evidence_session_ref` to `analysis-read`, `evidence-read` and `analysis-submit`. Add optional `evidence_session` to `attachment.text`. Add a `oneOf`/service-level rule that rejects `evidence_session_ref` together with a non-empty `read_receipts` array.

#### 7. `src/cli/command-catalog.js` (Modify)

Register `pipeline evidence-open`, document its local write and `analysis_started` behavior, add `--evidence-session <ref>` to `attachment text`, and add the new input fields to scoped help. Update side-effect declarations: receipt-session reads that append one receipt report `local_write=true`.

#### 8. `scripts/pipeline/pipeline-control.js` (Modify)

Add the `evidence-open` dispatch and its idempotent guard-session lookup. For `evidence-read`, load the session, append the returned receipt, return `receipt_ref` and omit `read_receipt` only when a session was supplied. For `analysis-read`, validate and echo the session handle. For `analysis-submit`, load all session receipts before calling the existing submission path; reject mixed session/direct receipt input. Split `businessWriteStarted` from `writeStarted`, use a read-only database for prepare, wrap all pre-commit failures in the validation envelope, and set the business flag only at commit.

#### 9. `scripts/pipeline/attachment-text.js` (Modify)

Add `--evidence-session`. When present with `--run-id`, append the signed receipt after a successful read, return the safe `receipt_ref`, omit the raw token and declare `local_write=true`. When absent, preserve current output and side effects.

#### 10. `src/services/daily-analysis-submission.js` (Modify)

Add the `evidence_session_ref` path, call the session service, preserve legacy `read_receipts`, introduce prepare/commit functions, write analysis before evidence, and use the durable file writer. Do not change the existing analysis schema or knowledge policy decisions.

#### 11. `src/knowledge/errors.js` (Modify)

Add the six daily evidence/submission error codes, their HTTP status/retryability/next-action values, and safe details for `receipt_ref` and `evidence_ref`. Keep unknown details dropped and never include tokens.

#### 12. `src/artifacts/builders.js` (Modify)

Add a durable `atomicWriteJsonDurable` helper using a same-directory temp file, `fsync`, `replacePath` and directory fsync. Keep the existing `atomicWriteJson` behavior for callers that do not need durability. Use the durable helper for evidence-session writes and analysis/evidence commit.

#### 13. `src/services/daily-analysis-read.js` (Modify)

Use a section-specific default byte limit: `handoff` defaults to 32,768; `content` and `evidence` remain 16,384. Reject unsafe values as today. Include the optional `evidence_session_ref` in the result and validate it against the same run and report date.

#### 14. `src/services/daily-evidence-read.js` (Modify only if needed)

Keep receipt creation in this service. Do not write session files here; the CLI caller owns the side-effect boundary. Ensure the returned receipt contains only existing safe fields and no new body content.

### Phase 2：Guard recovery protocol

#### 15. `.codex/hooks/zy-mail-daily-guard.mjs` (Modify)

After a successful non-empty daily, invoke `pipeline evidence-open` with the guard session ID, run ID and report date before exposing handoff instructions. Retry one lost or malformed local `evidence-open` response with the same ID; the command must return the same handle. Store and summarize `evidence_session_ref`. Replace the unconditional `analysis_status=unknown` before submit with `validating`. Classify only explicit `failure_stage=validate` + `business_write_started=false` failures as `rejected`; allow one correction in the same active session. Treat commit-start, malformed envelopes, signals and timeouts as unknown/blocked. Use the dynamic receipt instruction with the session handle. Do not add a new retry beyond the existing one-correction budget.

#### 16. `test/daily-automation-guard.test.js` (Modify)

Cover activation, idempotent evidence-open retry, empty-window no-session behavior, rejected first validation, corrected second submit, repeated identical request rejection, commit-start unknown, malformed envelope, partial-artifact ambiguity, and the existing deployment/verify guards.

#### 17. `test/daily-automation-guard-integration.test.js` (Modify)

Run the guard against the synthetic daily fixture and assert that the daily command executes once, evidence-open executes once for a non-empty run, and no second daily call is made during correction.

#### 18. `test/daily-analysis-read.test.js` (Modify)

Add the 15/25-email page-budget acceptance cases, evidence-session echo validation, and host-truncation fallback simulation using the same input cursor.

### Phase 3：Structured receipt errors and test coverage

#### 19. `test/daily-attachment-evidence.test.js` (Modify)

Cover session-backed attachment reads returning `receipt_ref` without `read_receipt`, duplicate-id idempotency, conflicting duplicate rejection and local-write side effects.

#### 20. `test/daily-local-attachment-evidence.test.js` (Modify)

Cover session-backed XLSX local parsing, current-file hash binding, run mismatch, session mismatch and source-observation replay.

#### 21. `test/daily-analysis-submit.test.js` (Modify)

Assert each receipt error code, safe `receipt_ref`/`evidence_ref`, `failure_stage=validate`, `business_write_started=false`, semantic-assembly failure classification, successful correction without a new daily run, no session/direct-token mixing, and legacy `read_receipts` compatibility. Add a process-crash simulation after the analysis write but before the evidence write and assert that verification treats the state as uncommitted and a second ordinary submit returns `DAILY_SUBMISSION_STATE_AMBIGUOUS` without replacing either file.

#### 22. `test/artifact-builders.test.js` (Modify)

Verify the durable writer replaces an existing file atomically, preserves the old file on pre-rename failure, and leaves no temp file on success or failure.

### Phase 4：Skill, automation and documentation

#### 23. `skill/references/daily.md` (Modify)

Replace manual `pipeline phase --event analysis_started` instructions with the guard/evidence-open behavior. Document `evidence_session_ref`, the 32 KiB handoff default, host-truncation fallback, `receipt_ref` and the one-correction rule. Remove all memory-file references from the daily path.

#### 24. `skill/references/artifact-contracts.md` (Modify)

Document `pipeline evidence-open`, session-backed receipt reads, the absence of raw `read_receipt` when a session is used, mixed-input rejection, prepare/commit phases and error codes.

#### 25. `skill/SKILL.md` (Modify)

If the command router or daily entry needs the new subcommand, add the `evidence-open` and `evidence_session_ref` wording without introducing a second daily skill. Keep the one-shot command entry and `--agent-json` boundary.

#### 26. `skill/references/command-reference.md` (Generated)

Run `node scripts/generate-command-reference.js`; do not hand-edit generated command content. Run `node scripts/generate-command-reference.js --check` and `npm run validate:skill`.

#### 27. `~/.codex/automations/zymail/automation.toml` (External runtime update; not a repository source file)

Back up the current prompt, then update the active automation through the automation management surface. The prompt must say: `bootstrap` is the first shell command; `activation_pending` ends without reading Skill/reference files or appending memory; after the Stop hook arms, read the daily Skill once, call `status`, then `start`; never copy `read_receipt`; use `evidence_session_ref` and `receipt_ref`. Read back the saved prompt hash and verify the automation remains ACTIVE with the same schedule and target.

#### 28. `docs/specs/daily-execution-performance-optimization.md` (Modify)

Update the phase rule from manual `analysis_started` recording to guard-managed recording, and add the evidence-session and guard-recovery boundary. Keep the historical measurements as dated evidence; do not rewrite them as current measurements.

#### 29. `docs/specs/mail-value-finops.md` (Modify)

Update the daily handoff, evidence session, analysis-submit validation/commit ordering and compatibility wording. Preserve the existing knowledge, deploy and `sent_unverified` contracts.

#### 30. `docs/specs/agent-skills-execution-efficiency-plan.md` (Modify)

Replace the remaining “Agent records analysis_started” assumption with the guard-managed flow and document the 32 KiB handoff default, the measured 10,000-token host limit and the host-truncation fallback. Do not change the historical performance claim.

#### 31. `docs/plans/INDEX.md` (Modify)

Add this plan under 2026-11 with a concise line describing the receipt-session, two-phase submit, guard recovery, 32 KiB handoff and paired evaluation scope.

#### 32. `docs/plans/2026-11-23-daily-receipt-recovery-and-turn-reduction.md` (This file)

Keep this document as the implementation authority. After review, change `Status` from `Draft` to `Proposed` only after all Blocker/Major review findings are resolved or explicitly recorded as accepted risks.

### Phase 5：CLI regression and release gates

#### 33. `test/cli-strict-input.test.js` (Modify)

Add strict rejection for unknown/repeated `--evidence-session`, invalid handle shapes, `--evidence-session` without `--run-id`, mixed session/direct receipts and invalid `evidence-open` input.

#### 34. `test/cli-machine-help.test.js` (Modify if command list snapshots change)

Verify the new subcommand remains within the existing 4,096-byte scoped-help gate and the help points to the correct input schema.

#### 35. `test/cli-envelope-single-shape.test.js` (Modify if command count changes)

Verify `evidence-open` emits exactly one `command-result-v1` envelope in success and failure paths and never prints receipt tokens to stderr.

#### 36. `test/daily-efficiency-regression.test.js` (Create)

Add a table-driven offline regression suite for 5, 15 and 25 emails, corrupted payload, corrupted signature, stale run fingerprint, missing session, duplicate evidence-open, partial artifacts and crash-before-evidence. Repeat every scenario at least three times with deterministic fixtures. Record result status, tool calls, page count, failure stage and whether a corrected submit succeeds without calling daily twice.

#### 37. `test/daily-host-failure-isolation.test.js` (Modify)

Keep host high-demand failures as an independent observation. Assert that they do not change the daily run status, cursor, session state or receipt ledger.

#### 38. `test/daily-automation-activation-isolation.test.js` (Modify)

Assert the automation prompt/activation path does not read memory files and does not launch a second daily invocation after an activation-pending handshake.

### Verification Plan

Run these in order on an isolated `ZYMAIL_HOME` created before importing `src/`:

1. `node --test test/daily-evidence-session.test.js test/daily-analysis-read.test.js test/daily-analysis-submit.test.js test/daily-attachment-evidence.test.js test/daily-local-attachment-evidence.test.js test/daily-automation-guard.test.js test/daily-automation-guard-integration.test.js test/daily-efficiency-regression.test.js`
2. `node --test test/artifact-builders.test.js test/cli-strict-input.test.js test/cli-machine-help.test.js test/cli-envelope-single-shape.test.js`
3. `npm run check:imports`
4. `npm run typecheck` if the touched JavaScript surface changes types or public shapes
5. `node scripts/generate-command-reference.js --check`
6. `npm run validate:skill`
7. `node scripts/generate-upgrade-policy.js` then `npm run verify:upgrade-window` and `node scripts/validate-schema-boundary.js`
8. `node scripts/validate-release-closure.js` because `daily-evidence-session.js` becomes reachable from `bin/`
9. `npm run ci` for the cross-module gate before merge

The direct test command is only acceptable when each test file establishes its own temporary `ZYMAIL_HOME`, `HOME`, `XDG_DATA_HOME` and child-process cleanup before importing `src/`. Otherwise use `node scripts/test-runner.js` or `npm run ci`.

### Acceptance Matrix

| Scenario | Expected result |
| --- | --- |
| 15-email handoff | 32,768-byte default returns 2 pages; both pages delivered without the truncation header or body marker and parse as JSON |
| 25-email handoff | At most 3 CLI pages; each page has continuous indexes and shared run identity |
| Corrupt receipt payload | `DAILY_RECEIPT_INVALID`, safe `receipt_ref`, validate-only failure, no analysis/evidence files |
| Stale run fingerprint | `DAILY_RECEIPT_STALE`, no write, no daily rerun |
| First validation failure | Guard `rejected`, phase remains `active`, one corrected submit allowed |
| Second validation failure | Guard blocked with `ANALYSIS_INPUT_REJECTED`; no third attempt |
| Commit start crash | Guard `unknown/blocked`; no automatic retry; files preserved for reconciliation |
| Partial artifacts before submit | `DAILY_SUBMISSION_STATE_AMBIGUOUS`; no rewrite; read-only reconciliation required |
| Duplicate receipt append | Same range/token idempotent; disjoint ranges allowed; same range with different content mismatches |
| Duplicate evidence-open | Same guard session returns the same `evidence_session_ref` with `reused=true` |
| Empty window | No evidence session and no `analysis_started` |
| Legacy direct receipts | One compatibility window; existing path still submits |

### Paired Efficiency Evaluation

Use the same model, prompt permissions, mailbox fixture and tool permissions for baseline and candidate runs.

| Metric | Baseline | Candidate | Gate |
| --- | --- | --- | --- |
| Success rate | record per scenario | record per scenario | No regression |
| Tool calls / turns | record | record | Lower or equal for 15-email fixture |
| p50 wall time | record | record | At least 10% lower on the success path and 30% lower on the failure path when quality is non-inferior; report the clean-path and failure-path runs separately |
| cached input | record | record | Report separately from uncached input |
| uncached input | record | record | Report separately |
| output token | record | record | No unexplained growth |
| tool errors | record | record | Receipt-copy errors must drop to zero in the session path |

Each scenario runs three times. The result must include email coverage, P0/P1/P2 counts, deadline/action quality review, unresolved attachments and deployment/verification state. Do not claim a token or latency improvement from CLI milliseconds alone.

--------------------------------------------------------------------------------

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| Session handle is copied incorrectly | It is short and validated; failure returns `DAILY_EVIDENCE_SESSION_INVALID` without losing the run |
| Session ledger is corrupted | Atomic writes, hash checks, bounded size, structured error; re-open the session or re-read only the affected evidence |
| First evidence-open response is lost | Idempotent `(guard_session_id,run_id,principal_id,report_date)` lookup returns the existing session; no second daily run |
| A receipt from another run is mixed in | Session stores and checks run ID, fingerprint, principal and report date |
| Concurrent CLI writers race | Global open lock, per-session `wx` lock, receipt identity rules, atomic rename |
| A writer crashes while holding its lock | Quarantine a lock older than 60 seconds; otherwise return `DAILY_EVIDENCE_SESSION_BUSY` |
| Symlink or permission attack | Reject directory and file symlinks, enforce 0700/0600 on POSIX, keep resolved paths under `ZYMAIL_HOME` |
| Commit crash leaves analysis without evidence | Evidence seal is written last and is the commit marker; readers treat analysis-only as uncommitted and ordinary retries refuse to overwrite it |
| Model continues after a validation error | Guard permits exactly one corrected attempt, then blocks |
| Legacy clients break | Keep direct `read_receipts` compatibility and test both paths |
| Host truncates a handoff page | Default is 32 KiB (2 pages, about 7,599 / 5,455 tokens). A page that shows the truncation header or body marker is discarded and re-read at 16 KiB; no truncated page is analyzed |
| PR #34 rebase conflicts | Merge/rebase PR #34 first; keep this plan on a separate branch and regenerate command docs after conflict resolution |

## Rollback Plan

1. Disable the new automation prompt and restore the previous prompt while keeping the old installation's CLI/Skill pair.
2. Revert the implementation commit; no database migration exists to reverse.
3. Leave generated daily-evidence session files in place until their 24-hour cleanup window; they contain no email content.
4. Keep old analysis/evidence files and use the existing verifier to determine whether a run is committed. Never delete or rewrite an uncertain run.
5. If only the new default handoff size causes host trouble, set the section budget back to 16 KiB independently of the receipt protocol.

## Acceptance and Handoff

The plan is implementation-ready only when:

- all Phase 0 tests reproduce the current failure in an isolated environment;
- every file in the target list has a test or documentation assertion;
- no new persistent database migration is introduced;
- direct `read_receipts` remains covered;
- the active automation prompt is updated only after the installed CLI and Skill expose the new command;
- the paired evaluation and three-run observation are recorded with actual values rather than inferred timings.
- native Goldfish `implementation_readiness` and `codebase_details` reviews are rerun when the host quota is available, and any Blocker/Major finding is resolved or recorded as an accepted risk.

The implementation should be split into two reviewable changes:

1. **Receipt recovery**: evidence session, structured errors, prepare/commit, guard state, automatic `analysis_started`.
2. **Turn reduction**: handoff default, prompt sequencing, skill/docs update and paired evaluation.

PR #34 remains independent and must not be used as evidence that this plan is implemented.

---

*Drafted with EGM. Independent review completed; native Goldfish rerun remains an implementation gate and is recorded in [`goldfish_review_report.md`](../reports/2026-11-23-daily-receipt-recovery/goldfish_review_report.md).*

*Continuation (2026-11-23 16:20 CST): failure-chain claims re-verified against source, cost attribution and host output limits measured, and the handoff default corrected from 65,536 to 32,768 bytes. Measurements are recorded in [`cost-and-host-output-limits.md`](../reports/2026-11-23-daily-receipt-recovery/cost-and-host-output-limits.md).*
