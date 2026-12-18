# Agent 执行摩擦修复计划（ISS-048 · 可执行 todo list）

> **For agentic workers:** 本文件是 ISS-048 的行动清单，逐条执行并按 `- [ ]` → `- [x]` 记录进度；每条含文件、验证命令与验收锚点。推荐子技能：`superpowers:executing-plans`。

**Goal:** 收口 2026-09-16 一次真实任务（邮件 7387 → 起草 → 转发四位组长）暴露的 24 项执行摩擦，使同类任务的契约类返工归零、投递结果可自证、完成同一任务的命令调用数显著下降。

**证据基线:** `issues/2026-09-16/048-agent-execution-friction-batch.md`（逐项现象、根因精确到 `文件:行号`、实测命令输出）

**收益标记:** A = 提高判断准确率 · E = 提高执行效率 · C = 降低执行成本（三者常同时成立，标主项）

**当前状态（2026-09-16 实测，已发布并安装）:**

- **第十一轮（1.15.14）已完成并部署**：缺口① 收口——回复/转发的 `subject` 可省略，CLI 自动继承原邮件主题并按模式补前缀（`reply` → `Re: `，`threaded-forward` → `转发：`；原主题已带同类前缀则原样沿用，不叠加）。前缀词表在 `src/services/thread-subject.js` 生成归一化正则与新增前缀两用（`THREAD_SUBJECT_PREFIXES` / `addThreadSubjectPrefix`），派生在 `thread-subject-advisory.js`（`deriveReplySubject` / `deriveReplySubjectFromTarget`），草稿服务与遗留 `send` 两条入口共用；派生结果照旧过 `SUBJECT_BREAKS_THREAD` 复核。本机没有该原邮件时返回 `REPLY_SUBJECT_REQUIRED`（400）+ `next_action: READ_TARGET_SUBJECT_FIRST`（`zy-mail query show <mail_id> --agent-json`），`mode: "new"` 仍必须给主题；schema/help/生成的命令参考/Skill 文档同步改为"省略优先于手写"。装机实测：省略主题的 `reply` 得 `Re: 关于开展季度专题学习的通知`、`threaded-forward` 得 `转发：关于开展季度专题学习的通知`，`draft preview` 无警告，改写主题仍被拒（`SUBJECT_BREAKS_THREAD` + `KEEP_ORIGINAL_SUBJECT`），两个验收草稿均 `DRAFT_CANCELLED` 未发送。`test:node` 1614/1614、`test:webui` 365/365、`make dist` 全绿、`release:verify` `ok: true`，运行态 `zy-mail --version` → `v1.15.14`（`previous → 1.15.13`）。

- **第十轮（1.15.12 / 1.15.13）已完成并部署**：C17 从"事后提示"改为"事前拒绝"——`reply`/`threaded-forward` 的主题一旦离开原主题，`draft create`/`draft revise` 直接失败（`SUBJECT_BREAKS_THREAD`，附 `target_subject`），`draft send` 与遗留 `send` 在投递前再拦一次（覆盖旧草稿与其他入口写入的草稿；目标未同步到本机时用投递时回读到的服务端主题判定）。判据与文案集中到新的 `src/services/thread-subject-advisory.js`。1.15.12 装机后实测发现调用方只看到 `DRAFT_COMMAND_FAILED`（脱敏白名单吞掉了新码），1.15.13 把它接进白名单并给出 `KEEP_ORIGINAL_SUBJECT` 修复路径。同时修掉审查发现的那一处：`skill/SKILL.md` 仍写着"会让收件人看到一个新的会话"。`test:node` 1605/1605、`test:webui` 365/365，运行态 `zy-mail --version` → `v1.15.13`（`previous → 1.15.12`）。

  **仍存的缺口（未做，供后续决策）**：① ~~主题仍需调用方提供~~ **1.15.14 已做**（省略即继承；未同步原邮件的场景改为显式报 `REPLY_SUBJECT_REQUIRED` 并指路 `query show`），原先"能省略但判不了漂移"的模糊地带一并消失；② 本地未同步的原邮件在 `draft create` 阶段判不了漂移，只能等投递（省略主题时已改为直接要主题，不再静默放过）；③ "确需另起会话"目前只有 `mode: "new"` 一条出口，它拿不到服务端的引用初始化，需要自己把引用贴进 `html_body`；④ WebUI 撰写界面遇到该拒绝的提示未做界面级验证（仅 Web 端测试全绿）。

- **第九轮（1.15.11）已完成并部署**：把主题漂移提示收敛为单一来源（`send --preview` 改为复用 `subjectBreaksThreadWarning`，新增"文案只有一处"守卫）。C10 的 Windows 分支按 2026-09-16 决定**不在 macOS 侧实施**——本机无 Windows，三个 wine cask 均被 Gatekeeper 禁用，改批处理无法执行验证；排查到的耦合关系（生成器↔`resolveCommandInvocation` 解析器、只用 cmd 内建命令、PS 5.1 的 stderr/空文件坑）与验证清单见文末「C10-Windows 交接」，归属 Windows 环境的 Agent。`test:node` 1598/1598、`test:webui` 365/365，运行态 `zy-mail --version` → `v1.15.11`（`previous → 1.15.10`）。

- **第八轮（1.15.10）已完成并部署**：把 C17 的 `SUBJECT_BREAKS_THREAD` 文案从确定性承诺（"收件人**会**看到新会话"）收窄为可能性，并补上"服务端会话索引也可能长期查不到"。触发点是回归对照：沿用原主题的转发 5 分钟后仍未进线程，说明该索引普遍滞后、主题归并只是观测到的启发式。`test:node` 1596/1596、`test:webui` 365/365、`make dist` 完整验证全绿、`release:verify` `ok: true`，运行态 `zy-mail --version` → `v1.15.10`（`previous → 1.15.9`），三宿主 skill 同哈希 `fc3206a2`（SKILL.md，179 行）。本版没有新增能力，只把已发布的措辞修正到与证据一致——发布后发现已装产物与源码不一致，正是"版本号必须跟着内容走"的实例。

- **第七轮（1.15.9）已完成并部署**：C5 用两轮自发自收受控投递闭环（附件物化 `ready`、状态由 `sent_unverified` 变 `sent`、本地附件与原件 SHA256 一致）；据此发现并修掉 C16（服务端会话索引门禁）与 C17（主题离开线程）；C15 紧凑 `--agent-json` 与技能文档按需读取一并发布。`make dist` 完整验证全绿、`test:node` 1596/1596、`test:webui` 365/365、`release:verify` `ok: true`，运行态 `zy-mail --version` → `v1.15.9`（`previous → 1.15.8`），三宿主 skill 同哈希 `afc86e9d`。

- **第四轮（1.15.8）已完成并部署**：C14——老脚本（`query` 等）的失败被包装成 `status: ready`、退出码 0，且每次调用都附带无法行动的 `LEGACY_RESULT_WRAPPED` 警告；现已修正为 `failed` + 非 0 退出码 + 脱敏原因进入 `message`，并去掉噪声警告。`make dist` 完整验证 106.01s 全绿，`test:node` 1588/1588，运行态 `zy-mail --version` → `v1.15.8`（`previous → 1.15.7`）。

- **第三轮（1.15.7）已完成并部署**：C13（`draft send` 契约说明讲清确认对象与 `--input` 单次发送路径的区别）+ 版本号一致性自动检查。`make dist` 完整验证 107.94s 全绿，`test:node` 1585/1585，运行态 `zy-mail --version` → `v1.15.7`（`previous → 1.15.6`）。C5 另在装机版上用真实事故数据完成 A/B（1.15.4 复现 / 1.15.7 通过），详见 T2 步骤 4 前置。

- **第二轮（1.15.6）已完成并部署**：C9 查询输出裁剪、W2 审批过期与附件原因提示、W4 双路径发送契约测试、O7 npm 12 打包兼容全部落地；`make dist` 完整验证 110.92s 全绿，`test:node` 1582/1582、`test:webui` 365/365，运行态 `zy-mail --version` → `v1.15.6`（`previous → 1.15.5` 可回退），三处 skill 副本同一哈希。逐条命令与证据见 `issues/2026-09-16/048-agent-execution-friction-batch.md` 的「第四轮」小节。

- **运行态已升级到 1.15.5**：`zy-mail --version` → `v1.15.5`；`~/.local/share/zy-mail/current` → `versions/1.15.5`，`previous` → `1.15.4`（可回退）。修复已在 CLI 上逐条验收，证据见文末「验收记录」。
- **门禁全绿**：`make dist` 的完整验证（导入、全量测试、发布包验收）通过；`npm run test:node` 1574 项全过；`npm run test:webui` 48 文件 / 364 项全过；`npm run typecheck`、`npm run check:imports` 通过；`npm run release:verify` 返回 `ok: true`，版本 1.15.5。
- T0 已解决：Xcode 许可已同意，`git 2.54.0`、`make 3.81`、`/usr/bin/python3 3.9.6` 均可用（此前因许可失败的 6 项测试现已全部通过）。
- 仍未收口的只剩一类：**C10 的 Windows 分支**——按 2026-09-16 决定归属 Windows 环境下的 Agent（本机 macOS 无 Windows、wine 三个 cask 均被 Gatekeeper 禁用），交接说明见文末「C10-Windows 交接」。C5 的真实投递取证已在 1.15.9 闭环，C9、W2、W4、O7 已在 1.15.6 收口。

---

## 一、总览

### CLI（zy-mail 本体）

| | ID | P | 状态 | 最佳方案（一句话） | 收益 | 验收锚点 |
| --- | --- | --- | --- | --- | --- | --- |
| [x] | C1 | P0 | 已修（未部署） | `INPUT_FIELDS` 增 `approval_handle`，`confirmation` 改 handle/token 二选一透传 | A E C | handle 端到端测试；实测无效 handle 返回 `DRAFT_APPROVAL_NOT_PENDING` 而非 `DRAFT_DELIVERY_INPUT_INVALID` |
| [x] | C2 | P1 | 已修（未部署） | 为三个契约错误码补静态 `retry_with`，`send` 提示改用 handle | A C | 现有「repair hint 不泄漏内部文本」测试 |
| [x] | C3 | P1 | 已修（未部署） | `draftCreate(extra)` 支持扩展 `properties`，revise 补 `expected_revision_id` | A | `zy-mail schema draft revise` 的 `required` ⊆ `properties` |
| [x] | C4 | P1 | 已修（未部署） | launcher 按调用方 CWD 解析路径型参数后再 spawn | E C | 新测试「relative --input resolves against the caller working directory」 |
| [x] | C5 | P1 | 已修并部署，真实投递已取证 | 源绑定回退「唯一文件名匹配」+ `reason_codes` 脱敏暴露 | A E C | 1.15.4 复现事故（materialized 0、两条都未绑定），1.15.7 在同数据同字节下 `ready`；1.15.9 两轮受控自发自收投递：附件 `materialized 2`、与原件 SHA256 一致、状态 `sent` |
| [x] | C6 | P2 | 已修（未部署） | `showCommandHelp(name, subcommand)` 支持子命令级帮助，未知子命令列出可用项 | A C | 新测试（`help draft send`、未知子命令退出码） |
| [x] | C7 | P2 | 已修（未部署） | send 契约改 `oneOf` 双凭据；token/handle 正则从 `src/security/approval-token.js` 单源导入 | A | 全量测试通过；正则无重复定义 |
| [x] | C8 | P2 | 已修（未部署） | 声明 `--dry-run` 的命令在该参数下置 `localWrite=false`（由 catalog 派生） | A | 新测试：dry-run 下 `local_write: false`，不带参数为 `true` |
| [x] | C9 | P3 | 已修并部署 | 默认投影裁掉与 `to_addr`/`cc_addr` 逐字重复的 `to_list`/`cc_list` 及 7 个内部记账字段，`--full` 还原原始行 | C A | 全库元数据体积 −38.1%；7387 单封 5706 → 4826 B；新测试覆盖默认/`--full`/线程 |
| [~] | C10 | P2 | POSIX 已修（1.15.5）；Windows 分支交接 Windows 环境 Agent | 生成的 wrapper 先试安装期记录路径，失败回退 `command -v node`，再失败退 127 | A | 更新后的 wrapper 断言测试；Windows batch 不动，改为把耦合关系与三种必测情形写成交接（见文末） |
| [x] | C11 | P1 | 已修并部署 | 把投递失败明细（`attachment_materialization.reasons` 脱敏代码）写入 `mail_draft_events` payload | A C | 新测试「an unverified send persists why its attachments never materialized」；临时回退该修复可复现失败 |
| [x] | C12 | P2 | 已修并部署 | 远程附件回退无法识别记录时如实记为失败并给出原因（不改变「本就无附件」的正常情况） | A | 新测试「reports a remote fallback that cannot identify the record it was asked to fetch」；临时回退该修复可复现失败 |
| [x] | C13 | P2 | 已修并部署（1.15.7） | 讲清 `schema draft send` 公布的确认对象与 `--input` 单次发送路径的区别，两处说明都写全 | A E | 新测试断言两条路径都被写明、且「可用子命令」不出现重复的 `send`；运行态 `draft --help` 与 `schema draft send` 均已生效 |
| [x] | C14 | P1 | 已修并部署（1.15.8） | 老脚本的失败（根级 `error`）判为 `failed` 并把脱敏原因放进 `message`；不再替调用方发明 `retryable`；去掉每次调用都带的 `LEGACY_RESULT_WRAPPED` 噪声警告 | A C | `test/legacy-result-envelope.test.js`（失败/成功/崩溃三分支）；移除状态修正即失败；实测失败退出码由 0 变 1、单次输出 1477 → 1348 B |
| [x] | C15 | P2 | 已修并部署（1.15.9，按"发布/安装/测试"授权实施） | `--agent-json` 输出紧凑单行（`--json` 人类模式保留缩进） | C | 运行态同一份结果：`query show 7387` 5311 → **4015 B**（−24.4%）、`query stats` 1429 → **980 B**（−31.4%）、`draft list` 1427 → **978 B**（−31.5%）、`doctor` 9227 → **5957 B**（−35.4%）；`test/agent-result.test.js` 固定单行，回退即失败 |
| [x] | C16 | P1 | 已修并部署（1.15.9） | 会话索引用作提示而非门禁：状态由「服务器接受 + 回读正文/引用 + 附件物化」判定，索引未收录给 `SERVER_THREAD_INDEX_PENDING`；未确认映射不改写本地线程身份 | A C | 探针 40 分钟后仍未进索引 → 修复后同一场景报 `sent`；新增 5 条测试；单次投递 24.9s → 9.3s |
| [x] | C17 | P2 | 已修并部署（1.15.9 提示 → 1.15.10 收窄措辞 → 1.15.12/13 改为拒绝） | Coremail 按主题归并会话（140 个多封线程 0 例外）→ `reply`/`threaded-forward` 的主题离开原主题即被 `draft create`/`draft revise`/`draft send` 拒绝（`SUBJECT_BREAKS_THREAD`），提示文案只说"**可能**看到新会话，索引也可能长期查不到" | A | 装机版实测：改写主题的转发被拒并给出 `KEEP_ORIGINAL_SUBJECT` 修复路径；沿用原主题照常创建且 `warnings: []`；`test/mail-draft-service|delivery|cli.test.js` 与 `test/thread-subject.test.js`（含"Skill 不得再出现确定性说法"守卫） |

### Skill（文档与分发）

| | ID | P | 状态 | 最佳方案（一句话） | 收益 | 验收锚点 |
| --- | --- | --- | --- | --- | --- | --- |
| [x] | S1 | P0 | 随 C1 闭合 | 文档所述 `preview → draft send --approval-handle` 首选流程随 C1 恢复可用，文档不改 | A | 文档与实现逐条一致 |
| [x] | S2 | P3 | 已修 | `AGENTS.md` 更正为「每个 host 独立副本、安装期校验、canonical = `~/.agents/skills/zy-mail`」 | A | 与 `src/install/skill.js` 实现一致 |
| [x] | S3 | P1 | 已修 | `send-and-reply.md` 增「授权与确认的边界」决策表，明确授权证据只能来自用户消息 | A | 决策表存在且可判定 |
| [x] | S4 | P1 | 已修 | 增「`sent_unverified` 的只读核验」配方（含 reason 代码表） | A E | 段落存在 |
| [x] | S5 | P2 | 已修 | 增「工具故障时的诊断阶梯」，含两条硬性禁止（改安装目录代码、提取明文 token） | A | 段落存在 |
| [x] | S6 | P2 | 已完成（随安装） | 同步两个已安装副本（`make install-skill` 或随 T1 安装器） | A | `diff -rq skill ~/.agents/skills/zy-mail` 无差异（实测空输出），两份宿主副本亦一致 |
| [x] | S7 | P2 | 已修并部署（1.15.9） | 技能文档按需读取：命令事实走 `zy-mail help` / `<command> --help` / `schema`，22 KB 的 `command-reference.md` 只在离线检索时读 | C | SKILL.md 与生成器都写明该约束；入口行数仍守 `≤180`（本次 179） |

### WebUI

| | ID | P | 状态 | 最佳方案（一句话） | 收益 | 验收锚点 |
| --- | --- | --- | --- | --- | --- | --- |
| [x] | W1 | — | 已澄清 | WebUI 走 `approval_token`，不受 C1 影响；无需改动 | — | `src/webui/routes/mail-drafts.js:34,532` |
| [x] | W2 | P2 | 已修并部署 | Skill 规则「换发送路径后取消旧草稿」；草稿列表标注审批已过期，`sent_unverified` 展示附件原因码 + 只读审计入口 | A | 面板两条界面测试；路由脱敏只放行安全原因码 |
| [x] | W3 | P2 | 已核验 | WebUI 已将 `sent_unverified` 呈现为「发送后待复核」且无重发入口；无需改动 | A | `MailDraftsPanel.tsx:53` 及其测试 |
| [x] | W4 | P2 | 已修并部署 | 补 CLI/WebUI 双路径发送契约测试，防止两边再次分叉 | A | `test/draft-send-contract-parity.test.js`；回退 C1 修复即失败 |

### 其他（宿主环境与任务输入）

| | ID | P | 状态 | 最佳方案（一句话） | 收益 | 验收锚点 |
| --- | --- | --- | --- | --- | --- | --- |
| [x] | O1 | P1 | 已解决 | 同意 Xcode 许可，一次解锁 `git`/`make`/`python3` 三个工具 | A E C | `git 2.54.0`、`make 3.81`、`Python 3.9.6` 均正常；`test:node` 1574 项全过（含此前 6 项） |
| [x] | O2 | — | 已缓解 | 统一用 `mktemp -d`，不再用 `rm -rf` 建临时目录 | E | 无需修复 |
| [x] | O3 | P3 | 已修 | Skill 补 zip 中文名 cp437→UTF-8 解码配方 | A E | 段落存在 |
| [x] | O4 | P1 | 已修 | 转发收件人优先走联系人绑定 + 历史外发交叉确认，预览标明推断依据 | A | 段落存在 |
| [x] | O5 | P1 | 已修 | 分析输出固定「正文口径 vs 附件口径」对照，冲突时给就紧建议 | A | 段落存在 |
| [x] | O6 | P1 | 已修 | `SKILL.md` 硬规则：任务内显式约束优先于标题式意图，冲突时停止写入并回问 | A | 段落存在 |
| [x] | O7 | P1 | 已修并部署 | 打包器兼容 npm 12 的 `npm pack --json` 对象结构（会话中途 Homebrew 升级 npm 即触发发版中断） | E A | 两条解析单测；`make dist` 全绿 |

---

## 二、待执行项（逐条可执行）

### T0 · 解除 Xcode 许可阻塞（P0，唯一由用户执行的一步）

**为什么排第一：** 一个动作同时解锁三个被拦截的工具（`/usr/bin/git`、`/usr/bin/make`、`/usr/bin/python3`）、6 项失败测试、以及整个发布流水线（`scripts/build-release.js:70` 依赖 `git ls-files`）。在此之前任何部署路径都走不通。

- [x] 由用户在 Terminal 中同意 Xcode 许可。
- [x] 验证：`git --version` → `git version 2.54.0 (Apple Git-157)`；`make --version` → `GNU Make 3.81`；`/usr/bin/python3 --version` → `Python 3.9.6`。
- [x] 验证：`npm run test:node` 的 6 项失败消失——全量 **1574 项全部通过**（`make help…`、`WebUI install delegates…`、`Linux keepalive uninstall…`、`macOS keepalive install waits…`、`release builder emits…`、`internal release embeds…` 均已转绿）。

**备选（不改变系统授权状态）：** `brew install git make` 可解决 git/make，但 `python3` 仍需另解（PATH 中 `/usr/bin` 早于 Homebrew）。成本：安装体积 + PATH 维护；收益低于一次许可确认。

### T1 · 将源码修复部署到运行态（P1，依赖 T0）

**现状：** 安装 `1.15.4` 是**不可变版本目录**（`src/install/runtime.js` 复用条件是包 sha256 一致；本次修复后包内容不同，同版本重装会原地替换该目录）。

- [x] 确认 T0 后 `npm run test:node` 全绿（1574/1574），并跑 `npm run verify`（随 `make dist`，`All verification checks passed in 113.19s`）。
- [x] 确认工作树没有**新增未跟踪**文件：`git status --short` 显示未跟踪项仅有 `docs/plans/2026-09-16-*.md` 与 `issues/2026-09-16/`，两者都不在发布文件集内（发布只取 `git ls-files` 且排除 `docs/`、`issues/`）；`src/`、`test/`、`bin/`、`scripts/`、`skill/`、`webui/src/` 无新增文件。此前还用「1.15.4 发布文件集 vs 当前工作树」做过一次只读比对得到同样结论。
- [x] 升版本 `1.15.4` → `1.15.5`（patch）：`package.json`、`package-lock.json`（两处）、`CHANGELOG.md` 顶部条目、`docs/PRODUCT_GUIDE.md`、`docs/USER_GUIDE.md`、`docs/product_guide.html` 封面版本；`node scripts/check-release-tag.js v1.15.5` → `{"ok":true,...}`。
- [x] `make dist`（完整验证 + 打包）→ 六项资产齐备（npm 包、macOS/Linux 用户包、Windows 包、源码包、`release-manifest.json`、`SHA256SUMS`）；`npm run release:verify` → `{"ok":true,"version":"1.15.5",...}`。
- [x] 用 macOS/Linux 用户包执行 `./install.sh --agent --json --no-open`（exit 0，phase `enhancements`）；随后 `zy-mail --version` → `v1.15.5`；`zy-mail doctor --online --json` → `core_ready/send_ready/policy_ready/profile_ready` 全为 `true`，`mailbox.status=ready`（在线验证通过），`migration_state.status=current`。
- [x] 回退预案：`~/.local/share/zy-mail/previous` → `1.15.4`（实测符号链接已就位，异常时可切回）。

**决策点（已定）：** 采纳推荐路线，发 `1.15.5`，保住版本目录不可变约定；`1.15.4` 目录未被改动，仍作为 `previous` 回退点。
**不推荐的旁路：** 仓库根跑 `npm pack` + `install.sh`（仓库根无 `release-manifest.json`，会跳过清单校验）——代价是 `dist/SHA256SUMS` 与 `release-manifest.json` 不再自洽、运行态身份不匹配任何已发布包，后续 `release:verify` / doctor 比对失真。

### T2 · C5 诊断闭环（P1，不依赖 T0）

**本轮新查明的证据（只读实测）：**

- 回读 part id 与原件**顺序互换**：邮件 7387 中 `remote_id=3` → `附件：学习资料.zip`、`4` → `通知.pdf`；已发送的 7466 中 `3` → `通知.pdf`、`4` → `zip`。→ 按 part id 或位置绑定都不可靠，修复方向必须是「文件名 + 唯一性」。
- 7466 的附件行 `created_at`（01:11:07Z）早于结算时刻（01:11:08.332Z），而 `parsed_path` 是**后来**由后台同步补写（行上 `resource_id`/`object_hash` 仍为 NULL）。→ 失败发生在投递时刻的**源绑定或记账**，不是文件真的丢失。
- 失败明细**未落库**：`mail_draft_events.sent_unverified` 只存 `error_code` 与 mid，`attachment_materialization` 的 2 条 `errors` 只存在于当时的命令响应里。→ 事后无法复盘（本轮只能靠推断），这是 C5 至今未定案的直接原因。

- [x] 步骤 1（C11 已落地）：投递结算时把 `attachment_materialization` 的原因码与计数写入 `error_detail`，随 `sent_unverified` 事件落库（`attachment materialization incomplete: total=… materialized=… pending=… errors=… reasons=…`）。只写代码与计数，不含文件名与路径，安全断言已加。
- [x] 步骤 2（C12 已落地）：`downloadAttachmentsForRecords` 在「有附件但记录缺少可识别标识」时如实记为失败并给出 `record identifiers unavailable`，并映射为 `REMOTE_RECORD_UNUSABLE` 原因码；本就无附件的记录保持安静，不制造误报。
- [x] 步骤 3：新增测试三条，均已用「临时回退修复 → 测试失败 → 恢复 → 通过」证明覆盖真实生效：`test/mail-draft-delivery.test.js`「an unverified send persists why its attachments never materialized」（C11）、`test/attachment-store.test.js`「reports a remote fallback that cannot identify the record it was asked to fetch」（C12）、以及把本次事故形态（回读 part id 互换 + 上传 id 命名空间不匹配 + 顺序相反）固化的「materializes a forwarded attachment pair whose readback part ids are swapped」。
- [x] 步骤 4（用户已授权"发布、安装、测试"）：**已执行两轮自发自收受控投递**（收件人只有本人）。第一轮（运行态 1.15.8）：附件物化 `ready`（2/2、0 错误）、但状态仍是 `sent_unverified`，失败明细为 `server_thread_members_missing` —— 由此发现并修掉 C16（见下）。第二轮（运行态 1.15.9）：`status: ready` / `data.status: sent` / `verification.failures: []` / 附件 `materialized 2`，两个附件在本地落盘并**与原件 SHA256 一致**（`cb868b66…` pdf、`da2c5d56…` zip）。
- [x] 步骤 4 的前置（无需授权，已完成）：把事故数据原样搬进临时 `ZYMAIL_HOME`（真实 `mail.db` 副本 + 7387 的两个原始附件字节），分别对**已安装的** `1.15.4` 与 `1.15.7` 运行时重放投递结算：1.15.4 `materialized 0 / pending 4 / errors 4 / 远程回退 2 次`、两条附件均未绑定（复现事故）；1.15.7 `ready / materialized 2 / pending 0 / errors 0 / reasons [] / 远程调用 0`，且 part 3（读取顺序已与原件互换）绑到 pdf 的原始 SHA256、part 4 绑到 zip 的原始 SHA256。→ 机制已用装机版与真实字节闭环；步骤 4 现在只需回答「真实投递是否报告 `sent`/`ready` 而不是 `sent_unverified`」。
- [x] 验收：投递结果为 `ready`；残余的服务端会话索引滞后以 `thread_index_pending` + `SERVER_THREAD_INDEX_PENDING` 呈现，不再是"结果未知"。

### T2b · C16 服务端会话索引门禁（本轮新记，P1，已修并部署）

**证据：** 探针投递后 40+ 分钟（第一轮）与全部 8 个文件夹扫描后，`getThreadMapDetailed` 仍不含这封邮件；同一时刻 `readMessage` 已返回正确的 `In-Reply-To`/`References`。2 小时前的 7466 已在同一线程内 → 索引**最终会收录但滞后无上界**，而重试窗口只有 `[0, 250, 750] ms`。

**为什么必须改：** 硬性门禁把「已送达 + 可回读 + 引用正确 + 附件已物化」的邮件判成 `sent_unverified`，调用方只能报"未知"；且每次重试都重跑全文件夹扫描（约 7 秒/15 页/138 次展开）。

**改动：** 状态由「服务器接受 + 回读正文/引用 + 附件物化」判定；索引检查只做一次并降级为 `thread_index_pending` 提示（`SERVER_THREAD_INDEX_PENDING` 警告）；只有 `ok: true` 的映射可用于本地线程归一化。

**验收：** 第二轮探针 9.3 秒完成（第一轮 24.9 秒），状态 `sent`；四条新增测试覆盖"索引滞后仍为已验证""未确认映射不改写本地线程身份""只查一次、不再重试""警告只在已验证且待索引时出现"。

### T3 · 收尾与可选加固（P2/P3，可并行）

- [x] S6：随 T1 安装器同步两个已安装 skill 副本；验收 `diff -rq skill ~/.agents/skills/zy-mail` 无输出（此前漂移的 `SKILL.md`、`references/query.md`、`references/send-and-reply.md` 已一致），两份宿主副本亦一致。
- [ ] C10-Windows：**本轮已起草、因无法验证而回退**（见下）。批处理的失败模式是「Windows 上整条 CLI 不可用」，比现状（Node 路径变化才失效）更糟；本机无 Windows/wine 可执行验证，CI 的 `windows-latest` 只会断言 wrapper 文本、不会真正执行生成的批处理，因此不做「看起来对就发」的改动。
- [x] 可选 · WebUI（W2，已随 1.15.6 部署）：草稿列表展示 `awaiting_confirmation` 与审批过期提示（`approval_expires_at` 已有数据）；`sent_unverified` 旁展示 `reasons` 与只读核验入口（「查看投递审计」，无重发动作）。
- [x] 可选 · 加固：新增结构性断言 `test/cli-compatibility.test.js`「every documented command contract is satisfiable」——遍历全部已发布命令契约，断言 `required` 必须在最近的 `properties` 作用域内声明（`oneOf` 分支继承父级属性）。已用「把 `draft revise` 的必填字段改成未声明字段」验证它会失败。
- [x] C15（已实施并发布）：`--agent-json` 改为紧凑单行（人类 `--json` 保留缩进）。运行态实测 `query show 7387` 5311 → 4015 B（−24.4%）、`query stats` 1429 → 980 B（−31.4%）、`draft list` 1427 → 978 B（−31.5%）、`doctor` 9227 → 5957 B（−35.4%）；`test/agent-result.test.js` 固定单行紧凑以防静默回退；回退即 `writeAgentResult` 一行。
- [x] C17（本轮新记，已实施并发布）：Coremail 会话归类按**主题**（140 个多封线程、0 例外），加前缀的回复/转发会落到新会话 → `draft preview` / `send --preview` 返回 `SUBJECT_BREAKS_THREAD` 警告（只提示不阻断），Skill 写明沿用原主题。
- [x] 技能装载体积（按最小侵入处理）：不改装载机制；把「命令事实」的取数路径指向 `zy-mail help` / `<command> --help` / `schema`，并在生成器与 SKILL.md 标注 22 KB 的 `command-reference.md` 只用于离线检索、不通读。入口预算仍守 `≤180` 行（本次为 179）。
- [x] 可选 · 加固：`send-attachments` 的单元测试补「多附件同名」场景（`test/attachment-store.test.js`「refuses to guess when two staged attachments share one filename」：本地步骤拒绝按位置猜选并报 `UPLOAD_SNAPSHOT_UNAVAILABLE`、不绑任何路径；把唯一性判断换成 `candidates[0]` 即失败）。「服务端新增内联 part」已由既有「does not let an inline readback part consume a missing uploaded attachment snapshot」覆盖（本地快照缺失时按唯一文件名绑定真实附件、内联 part 走远端下载）。测试改动不影响打包运行时（npm 包 sha256 前后一致）。
- [x] 加固（1.15.7）：新增 `test/release-version-consistency.test.js`——`package.json`、`package-lock.json`（两处）、`CHANGELOG.md` 顶部条目、`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html` 六处版本号必须一致，任一处漏改即失败（已用故意改回旧版本号验证）。

---

## 三、批次与顺序（成本/收益）

1. **批 0（1 分钟，用户）：** T0。解锁一切部署与全量门禁。
2. **批 1（无依赖，可立即并行）：** T2 步骤 1–3、T3 的 S6 与结构性断言。均为小改动 + 测试守护，不发送邮件。
3. **批 2（依赖 T0）：** T1 升版本 → 发布 → 安装 → 验证。这一步把 20 项已修项真正变成收益——**未部署等于未修复**。
4. **批 3（可选打磨）：** T3 的 WebUI 项、C10-Windows、W4 契约测试；需要真实投递的 T2 步骤 4 视授权情况穿插。

排序依据：阻塞点最少、单次动作解锁最多工作的先做；把「需要真实外部副作用」的项压到最后。

## 四、全局验收

- [x] `npm run verify` 全绿（含此前因 Xcode 许可失败的 6 项）：随 `make dist` 输出 `All verification checks passed in 113.19s`；`test:node` 1574/1574、`test:webui` 364/364。
- [x] 运行态为修复后版本，且 skill 副本一致：`zy-mail --version` → `v1.15.5`；`doctor --agent-json` 的 `components.cli.version` = `1.15.5`，`components.skill` 三个宿主（agents / codex / claude）`hash_matches: true`、同一哈希 `9e936f65`。
- [x] 四条路径各有测试守护：`draft send --approval-handle`（handle 端到端 + 双/无凭据拒绝）、`draft revise`（契约可满足性结构断言）、相对路径 `--input`、`fetch-sent --dry-run` 副作用；并已在运行态逐条复验（见验收记录表）。
- [x] 「引用原邮件附件转发」的真实投递证据：两轮自发自收受控投递已闭环 —— 附件物化在 1.15.8 已 `ready`（2/2），1.15.9 起投递状态为 `sent`；本地落盘附件与原件 SHA256 一致。剩余的服务端会话索引滞后改为提示（C16）。
- [ ] 重放 2026-09-16 的转发任务：需一次真实转发才可测量（原 ~30 次调用、约 1/4 返工），同样依赖投递授权。

## 五、范围外（关联但不在本计划）

ISS-044（草稿无法附加本地文件）、ISS-046（知识沉淀去重线性成本）、ISS-047（`index_build` 作业只入队不排空）为既有独立 issue，按各自状态推进，不阻塞本计划。

## 验收记录（2026-09-16 在 1.15.5 运行态实测）

| 验收项 | 命令 | 结果 |
| --- | --- | --- |
| 运行态版本 | `zy-mail --version` | `zy-mail v1.15.5`；`current → versions/1.15.5`，`previous → 1.15.4` |
| C1 句柄可用 | `zy-mail draft send dr_aaa… --actor … --approval-handle zah_v1_deadbeef --agent-json` | `DRAFT_APPROVAL_TOKEN_INVALID`（凭据已进审批层）；修复前为 `DRAFT_DELIVERY_INPUT_INVALID`（字段被拒） |
| C1 句柄签发 | `zy-mail draft preview <dr_id> --actor … --agent-json` | `next_action.code = CONFIRM_DRAFT_WITH_APPROVAL_HANDLE`，返回 `zah_v1_…` |
| C3 契约可满足 | `zy-mail schema draft revise --agent-json` | `expected_revision_id` 同时在 `required` 与 `properties` |
| C4 相对路径 | 在调用方目录执行 `zy-mail draft create --input ./request.json --agent-json` | `status: ready / DRAFT_CREATED`（并已软取消，见下） |
| C4 错误定位 | 同目录 `--input ./absent.json` | 已按调用方目录解析（此前相对安装目录） |
| C6 子命令帮助 | `zy-mail draft send --help` | 渲染该子命令的用法、选项与整组列表 |
| C8 只读声明 | `zy-mail fetch-sent --days 1 --dry-run --agent-json` | `side_effects.local_write = false` |
| 健康检查 | `zy-mail doctor --online --json` | `core_ready/send_ready/policy_ready/profile_ready = true`；`mailbox.status = ready`（Coremail 在线验证通过）；`migration_state.status = current`；`overall = needs_action` 仅因可选的自动化增强未配置 |
| Skill 同步 | `diff -rq skill ~/.agents/skills/zy-mail` | 空输出；`~/.codex/skills/zy-mail` 与之也一致 |

## 验收记录（2026-09-16 在 1.15.6 运行态实测）

| 验收项 | 命令 | 结果 |
| --- | --- | --- |
| 运行态版本 | `zy-mail --version` | `zy-mail v1.15.6`；`current → versions/1.15.6`，`previous → 1.15.5` |
| C9 默认裁剪 | `zy-mail query show 7387 --agent-json` | `fields_mode = compact`，无 `to_list`/`cc_list`，`to_addr` 完整；**4826 B**（1.15.5 为 5706 B） |
| C9 原始行 | `zy-mail query show 7387 --full --agent-json` | `fields_mode = full`，含 `to_list` 与全部内部字段；8333 B |
| C9 线程 | `zy-mail query thread 7466 --agent-json` | 2 封均 `fields_mode = compact`、给 `to_addr`、无 `to_list` |
| W2 脱敏 | `test/mail-draft-routes.test.js` | 只放行 `SERVER_READBACK_MISSING`，路径形态与被拒值一并剔除 |
| W4 双路径契约 | `test/draft-send-contract-parity.test.js` | CLI 侧测到 `approval_confirmed` 事件；WebUI 侧字段原样转交；回退 C1 修复即失败 |
| O7 打包兼容 | `test/release-build.test.js` + `make dist` | 数组/对象两种结构均解析；`All verification checks passed in 110.92s` |
| 健康检查 | `zy-mail doctor --online --json` | `core_ready/send_ready/policy_ready/profile_ready = true`；`mailbox.status = ready`；`migration_state.status = current` |
| Skill 同步 | `doctor` 的 `components.skill` | 三宿主 `hash_matches: true`，同一哈希 `b92a2184`，版本 1.15.6 |

验收期间产生的临时草稿 `dr_vsa7gjteekea5xqorf5zexqyje`（收件人为本人、主题带「探针」）已用 `zy-mail draft cancel … --reason "local CLI acceptance probe, never sent"` 软取消，未发送任何邮件。

## C10-Windows 交接（**归属：Windows 环境下的 Agent**；本机 macOS 不处理）

2026-09-16 决定：本机无 Windows 主机、无可用 wine（`wine-stable` / `wine@staging` / `wine@devel` 三个 cask 均已被 Homebrew 以 "does not pass the macOS Gatekeeper check" 禁用，2026-09-01 起）。改批处理但无法执行验证，等于把「Node 升级后失效」换成「一直失效」，因此**本项不在 macOS 侧实施**，连同以下排查结论一并交由 Windows 环境的 Agent。

### 已查明的耦合关系（改批处理前必读）

1. **生成器与解析器是一对**：`src/install/wrapper.js` 写出的 `.cmd` 会被 `src/install/process.js` 的 `resolveCommandInvocation` 用正则解析成"直接调用 node"的形态（安全设计：参数不经过 cmd.exe）。当前它只认 `^\s*@echo off\s*\r?\n"<node>" "<entry>" %*\s*$` 这种**单行**形态，并要求第一个路径的 basename 是 `node`/`node.exe`。批处理一旦加了分支（候选路径不止一个），解析器必须同步学会新形态并在进程内按同一规则决策，否则安装器自己的调用会直接 `WINDOWS_COMMAND_SHIM_UNSUPPORTED`。
2. **只用 cmd 内建命令**：PATH 探测建议用 `for %%P in (node.exe) do set "ZYMAIL_NODE=%%~$PATH:P"`（`~$PATH:` 替换），不要用外部 `where`——批处理多依赖一个外部程序就多一种整体失效的可能，也让静态解析更难。
3. **`exit /b %ERRORLEVEL%` 与 `setlocal`**：`%ERRORLEVEL%` 必须放在非括号块行上按行展开。
4. **失败关闭**：解析器在"记录路径不存在且 PATH 上没有 `node.exe`"时必须抛错（而不是回落到 `node` 交给 cmd 解析），否则同一个 shim 在安装器进程内和 cmd 里的行为会不一致。

### 建议补丁（与 POSIX 侧同一契约：记录路径优先 → PATH 回退 → 才报不可用）

```bat
@echo off
setlocal
set "ZYMAIL_ENTRY=<currentLink>\node_modules\zymail\bin\zy-mail.js"
set "ZYMAIL_NODE=<安装时记录的 nodePath>"
if exist "%ZYMAIL_NODE%" goto run
for %%P in (node.exe) do set "ZYMAIL_NODE=%%~$PATH:P"
:run
if not exist "%ZYMAIL_ENTRY%" goto unavailable
if not exist "%ZYMAIL_NODE%" goto unavailable
"%ZYMAIL_NODE%" "%ZYMAIL_ENTRY%" %*
exit /b %ERRORLEVEL%
:unavailable
>&2 echo zy-mail runtime is unavailable; rerun the Zy-Mail installer.
exit /b 127
```

### 需要在 Windows 上做的验证（缺一不可）

1. 三种情形都要**真实执行**：① 记录路径存在时直连；② 把记录路径改成不存在的值后回退到 PATH 上的 `node.exe`；③ PATH 上也没有 node 时退出码 127 且打印重装提示。
2. 最省事的落点是既有 CI 作业 `windows-release-smoke`（`.github/workflows/ci.yml`，`windows-latest`）——它已经在安装后执行 `& $wrapperPath '--version'`。在 `scripts/verify-windows-release.ps1` 里把上面三种情形补齐即可：先备份 shim 文本，改写记录路径行做情形 ②，再把 PATH 里含 `node.exe` 的目录过滤掉做情形 ③，最后恢复。
3. 跨平台可回归的部分（可在 macOS 上跑，建议保留）：`test/install-primitives.test.js` 里把 `createCliWrapperContent` 的产物直接喂给 `safeExecFileSync({ platform: "win32", env, existsImpl, readFileImpl })`，用注入的 `existsImpl`/`env` 覆盖三种分支；`test/install-runtime.test.js` 断言生成的批处理文本包含三条分支且不含 `where`。这样生成器与解析器的漂移在本机就能挡住，Windows 上只需验证批处理本身能跑。
4. PowerShell 5.1 的坑：脚本顶部是 `$ErrorActionPreference = 'Stop'`，原生命令的 stderr 不要用 `2>&1` 接进管道（会变成 ErrorRecord），按现有 `Invoke-JsonCommand` 的做法重定向到文件；空文件用 `Get-Content -Raw` 会得到 `$null`，取 `.Trim()` 前先判空（`test/install-bootstrap.test.js` 已把这条判空写法钉住）。
