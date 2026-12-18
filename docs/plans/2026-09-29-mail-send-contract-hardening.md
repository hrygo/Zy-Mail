# 邮件发送链路真实问题核准与 Luna 可执行方案

> 仓库：`~/Documents/Zy-Mail`
> 基线：`main`。问题证据最初只读核对起点为 `bd6e3c9`；落盘后复查时 HEAD 已推进到 `543a2d6`，期间有并发提交 `44a3b18`、`543a2d6`。目标文件在两次提交中未见变更。
> 日期：2026-09-29
> 状态：**已实施完成**（2026-09-29）。全部改动在源码与测试中完成，未发送真实邮件、未标记已读、未升版本、未提交、未推送、未发版。
> 范围：只覆盖本次真实事故暴露的 4 个问题。联系人绑定、规划文档、Obsidian、PDF、MaaS、可信数据空间等均不在本方案范围。

## 实施结果（2026-09-29）

四项问题均已按本方案落地，并通过全量门禁。改动文件：

| 类别 | 文件 |
| --- | --- |
| P0 附件 | `src/services/send-attachments.js`、`src/services/human-compose-send-service.js` |
| P1 回复目标 | 新增 `src/services/send-target.js`；`scripts/pipeline/send-mail.js` |
| P1 预览/附件 | `scripts/pipeline/send-mail.js`、`src/cli/command-schemas.js`、`src/cli/command-catalog.js` |
| P2 撤回 selector | `scripts/pipeline/recall-mail.js` |
| 文档 | `skill/SKILL.md`、`skill/references/send-and-reply.md`、`skill/references/security-and-authorization.md`、生成的 `skill/references/command-reference.md` |
| 测试 | `test/attachment-store.test.js`、`test/human-compose-send.test.js`、新增 `test/send-target.test.js`、`test/send-mail-cli.test.js`、`test/cli-compatibility.test.js`、`test/recall-approval-cli.test.js`、`test/recall-mail.test.js`、`test/send-approval-cli.test.js`、`test/api-session-send.test.js` |

验收证据：

- 定向测试 113 项全通过（覆盖本方案改动的全部 10 个测试文件）。
- `npm run test:node`：1754 项全通过（较落地前新增 5 项：MIME 派生、撤回帮助一致性、approval token 附件不一致、失败结果可行动性 ×2；审查修正后再新增 7 项：身份规则 3、合成 ID 回复目标 1、Agent 信封回归守护 2、CLI 混用信封 1）。新增 `test/message-identity.test.js`。
- `npm run test:all`：node + webui 57 文件 / 565 项全通过。
- `npm run typecheck`、`npm run check:imports`、`node scripts/generate-command-reference.js --check`、`node scripts/validate-skill.js` 均通过。

补充说明：

- MIME 退化问题的完整链路已由两个测试共同证明：`test/human-compose-send.test.js` 断言 staged basename 是原始文件名，`test/api-session-send.test.js` 断言上传 MIME 由该文件名扩展名派生；同时保留 `ha_<id>` 无扩展名时退化为 `application/octet-stream` 的对照断言，说明根因确实在文件名而非 MIME 逻辑。
- approval token 绑定合并附件的行为由 `test/send-approval-cli.test.js` 覆盖：省略 `--attach` 或换成其他附件均返回 `APPROVAL_CONTENT_MISMATCH` 且 `remote_write: false`。
- 回复目标失败的 `needs_user_action` / `remote_write: false` / `USE_NEW_MODE_OR_REFRESH_TARGET` / `suggested_mode: "new"` 映射已抽为 `buildReplyTargetFailure()` 纯函数并由 `test/send-target.test.js` 直接断言；`test/send-mail-cli.test.js` 的源码守护只负责确认 `send-mail.js` 仍然走这条路径，避免映射被静默移除。
- 单独执行 `test/api-session-send.test.js` 时必须带 `--experimental-test-module-mocks`（仓库 `scripts/test-runner.js` 已默认携带）；否则会因 `mock.module is not a function` 失败，这是调用方式问题，不是回归。

### 实施后审查修正（2026-09-29）

落地后做了一轮防回归审查，测出两个真实回归并已修复：

| 问题 | 现象 | 修复 |
| --- | --- | --- |
| 裸 `--preview` 的 Agent 契约降级 | `send --preview --agent-json` 缺参时，`fail()` 走 `process.exit(1)` 且不产出 stdout JSON，`bin/zy-mail.js:228` 的兜底按 catalog 静态合成信封，报 `failed` / `COMMAND_FAILED` / `remote_write: true` / `retryable: true` / exit 1 | `fail()` 改为抛 `InputRejected`，由顶层统一走 `writeSafeAgentError()`：`needs_user_action` / `INPUT_INVALID` / `remote_write: false` / `retryable: false` / exit 10 |
| 合成 ID 被误判为回复目标已变化 | 本地 `message_id` 在服务端未给 RFC ID 时是 `synthetic-<hash>`（`src/constants.js:68`），与 `readMessage()` 返回的 `info.hmid` 必然不等，导致原本能发的回复被硬拒 | 抽出 `src/services/message-identity.js` 作为身份比较的单一事实源，`synthetic-` 前缀与空值一律判为不可比；`send-target.js` 与 `attachment-backfill.js` 共用 |

修复后的实测对比（`send --preview --agent-json`）：

| | status | code | exit | remote_write | retryable |
| --- | --- | --- | --- | --- | --- |
| 修正前 | `failed` | `COMMAND_FAILED` | 1 | `true` | `true` |
| 修正后 | `needs_user_action` | `INPUT_INVALID` | 10 | `false` | `false` |

要点与遗留：

- 收紧 `safeFlow` 本身是对的：改前 `safeFlow` 含 `--preview`，导致 direct 模式预览根本不可达。本次只修契约降级，未回退该收紧。
- `fail()` 改为抛错而非 `process.exit()`，是刻意选择：`writeAgentResult` 只设 `process.exitCode`，`process.exit()` 会与管道写入竞争导致信封截断。所有 `fail()` 调用点都在 `main()` 内（含从模块顶层移入的 `validateArgs()` 与 `--preview`/`--approved` 互斥 guard）。
- 非 Agent 路径完全保持原样：`Error: <msg>` 写 stderr、exit 1。
- **遗留（已知且刻意不改）**：漏传 `--attach` 时 token 校验返回 `APPROVAL_CONTENT_MISMATCH` / "approval token does not match the current request"，不指明差异维度。安全上失败关闭（不发送、`remote_write: false`、exit 10），规则已写进 `SKILL.md` 与 `security-and-authorization.md`；要给出字段级提示需变更 approval store 格式（多存字段摘要），属安全敏感改动，未纳入本次范围。
- 验收陷阱：PATH 上的 `zy-mail` 指向 `~/.local/share/zy-mail/current` 的**已安装发布副本**，不是工作树。任何 CLI 层验收必须用 `node bin/zy-mail.js`，否则测的是旧版本。

## 1. 问题结论

以下 4 个问题均有代码路径、现场症状或可复现命令支撑，核准为真实问题。

| 优先级 | 问题 | 结论 | 影响 |
| --- | --- | --- | --- |
| P0 | WebUI 人工撰写发送后，附件名变成 `ha_...` | 已核准。人工撰写的附件路径是不透明存储路径，发送 staging 只取路径 basename，导致上传文件名和发送 manifest 都变成 `ha_...`。 | 附件名错误、MIME 退化为 `application/octet-stream`，且发送后校验可能“自证正确”。 |
| P1 | 回复目标被服务端删除后，legacy `send` 只返回泛化 `SEND_FAILED` | 已核准。`send` 对回复目标 `readMessage` 失败没有单独分类，最终落入通用失败分支。 | 用户会误判为 token 过期或其他发送失败，无法得到可行动的错误码。 |
| P1 | `send --preview` 与 `--attach`、`--input` 契约不一致 | 已核准。审批流只读 `request.attachments`，不合并 `--attach`；直接参数预览又因为“缺少 `--input`”提前失败。 | 预览可能漏展示附件，或直接报错；最危险的是静默忽略调用方明确给出的附件。 |
| P2 | `recall --preview` 强制要求 `--input` | 已核准。帮助和命令目录声明支持 `--mid`、`--id`，但审批预览分支在任何情况下都要求 `--input`。 | 使用已公布 selector 的撤回预览不可用，增加不必要的请求文件步骤。 |

### 1.1 现场证据摘要

- 人工撰写发送邮件 `7588` 返回 `sent_verified`，但本地回读附件名为 `ha_...`，MIME 为 `application/octet-stream`。
- 之后改用本地文件直发获得邮件 `7590`，附件名和 Word MIME 正确，说明问题集中在 human compose 的发送 staging 链路，而不是 Coremail 附件下载接口。
- 回复邮件 `7549` 失败时出现 `SEND_FAILED / readMessage failed: S_PARTIAL_OK`；根因是原邮件已在服务端删除，不是 approval token 过期。
- `send --input request.json --attach file.docx --preview` 的预览附件为空；`send --preview --mode new ... --attach file.docx` 返回 `INPUT_INVALID: --input is required for the approval flow`。
- `recall --id 7588 --preview --agent-json` 返回 `INPUT_INVALID: --input is required for the approval flow`；使用 `--input` 才可预览。

### 1.2 实施边界

- 只做上述 4 项的根因修复和回归测试。
- 不修改 draft 附件的不变式；不得让 draft 直接消费 `ha_` 暂存，详见 `issues/2026-09-14/044-draft-local-file-import-managed-resource.md`。
- 不改变现有真实发送确认流程：legacy `send` 仍坚持预览、明确确认、一次性 approval token。
- 不在测试中访问真实 Coremail，不发送真实邮件，不修改任何邮件已读状态。
- 不在本方案内升版本、打包、发布或部署；这些需要用户另行授权。

## 2. 当前实现与根因

### 2.1 P0：human compose 附件名失真

#### 当前实现

- `src/services/human-compose-service.js` 的 `attachmentSources(composeId)` 返回附件描述：

  ```js
  {
    attachment_id: row.attachment_id,
    filename: row.filename,
    media_type: row.media_type,
    size: row.size,
    content_hash: row.content_hash,
    path,
  }
  ```

  其中 `path` 是 compose 私有存储路径，文件名通常为 `ha_<id>`；原始文件名保存在 `filename`。

- `src/services/human-compose-send-service.js` 发送时只取路径：

  ```js
  const sources = composeService.attachmentSources(session.compose_id);
  stage = sources.length
    ? stageAttachments(sources.map((source) => source.path))
    : { stageDir: null, attachments: [], manifest: [] };
  ```

- `src/services/send-attachments.js` 的 `stageAttachmentSources()` 使用：

  ```js
  const filename = stagedFilename(sourcePath);
  ```

  而 `stagedFilename()` 只取 `basename(sourcePath)`。因此 `ha_...` 成为 staged 文件名和 manifest 中的 `filename`。

- `src/auth/api-session.js` 的 `sendMail()` 从 staged 路径继续取 `basename(filePath)` 上传，并根据扩展名推导 MIME。`ha_...` 没有扩展名，上传名和 MIME 同时错误。

- `src/services/send-attachments.js` 的 `sourceBindingForAttachment()` 会在上传清单不可用时按 `filename` 回退绑定。由于发送 manifest 中的错误文件名与回读到的错误文件名一致，校验可能把 `ha_...` 当成正确附件完成物化。

#### 直接技术原因

human compose 链路丢失了已经存在的原始 `filename` 和 `media_type`，只把不透明存储路径传给舞台化逻辑。

#### 深层设计原因

staging API 只接受路径字符串，没有表达“源路径”和“对外文件名”是两个不同概念。对 CLI 本地文件直发来说，两者通常一致；对 human compose 的 `ha_` 暂存来说，两者必须分离。

#### 相关测试证据

- `test/human-compose-service.test.js` 已断言 `attachmentSources()` 能返回原始 `filename: "计划.txt"`。
- `test/human-compose-send.test.js` 当前没有附件发送场景，所以发送链路没有消费该字段的回归守护。
- `test/attachment-store.test.js` 已覆盖 `stageAttachmentSources()` 的多附件、同名附件和物化场景，适合增加描述符兼容测试。

### 2.2 P1：回复目标不可读被泛化成 `SEND_FAILED`

#### 当前实现

`scripts/pipeline/send-mail.js` 在回复前读取目标：

```js
if (replyToProvided) {
  targetMessage = await session.readMessage(replyTo);
  if (!targetMessage?.messageId) {
    throw new Error("reply target has no usable RFC Message-ID; refusing to send");
  }
}
```

当 `session.readMessage(replyTo)` 抛出异常时，异常直接进入最终 catch。最终 catch 在 `serverAccepted === false` 时统一输出：

```js
code: "SEND_FAILED"
nextAction: { code: "REVIEW_SEND_FAILURE" }
```

现场的原邮件已删除，`readMessage` 返回 `S_PARTIAL_OK`，最终只看到泛化 `SEND_FAILED`。

#### 直接技术原因

回复目标读取失败没有单独捕获，也没有映射到 `REPLY_TARGET_UNAVAILABLE` 或 `REPLY_TARGET_CHANGED`。

#### 已有正确模式

- `src/services/mail-draft-delivery.js` 已使用 `DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE` 和 `DRAFT_DELIVERY_REPLY_TARGET_CHANGED`。
- `src/services/human-compose-send-service.js` 的 `readBoundReplyTarget()` 已使用 `COMPOSE_REPLY_TARGET_UNAVAILABLE` 和 `COMPOSE_REPLY_TARGET_CHANGED`。

legacy `send` 应复用同样的语义，但保留自己的错误码前缀，不把 compose/draft 的错误码直接暴露给 CLI。

### 2.3 P1：`send --preview` 与 `--attach`、`--input` 契约不一致

#### 当前实现

`scripts/pipeline/send-mail.js` 用以下条件进入审批流：

```js
const safeFlow = Boolean(inputPath || approvalToken || argv.includes("--preview"));
```

只要 `--preview` 出现，审批流就要求 `--input`：

```js
if (!inputPath) {
  throw new ApprovalError("INPUT_INVALID", "--input is required for the approval flow");
}
```

审批流读取 request 后只使用：

```js
attachments = request.attachments;
```

同一文件中的 `--attach` 只在非审批直发分支解析：

```js
const attachStr = arg("attach");
attachments = attachStr ? attachStr.split(",").map(...) : [];
```

因此出现两种不一致：

1. `--input` + `--attach`：审批流静默忽略 `--attach`，预览附件为空。
2. `--preview` + 直接参数：因为缺少 `--input` 提前失败，尽管直接参数分支本来支持 `--attach`。

#### 文档与 schema 不一致

`src/cli/command-schemas.js` 目前用同一个 `attachments` 描述 draft 和 send，只写“`rs_` 或 `email_attachment:<id>`”。但 legacy `send` 实际支持本地绝对路径；draft 不应放宽该限制。

### 2.4 P2：`recall --preview` 强制要求 `--input`

#### 当前实现

`scripts/pipeline/recall-mail.js` 在 `--preview` 时进入 safe flow，并直接要求 `--input`：

```js
const inputPath = arg("input");
const approvalToken = arg("approval-token");
const safeFlow = Boolean(inputPath || approvalToken || argv.includes("--preview"));

if (safeFlow) {
  if (!inputPath) {
    throw new ApprovalError("INPUT_INVALID", "--input is required for the approval flow");
  }
  const input = readInput(inputPath);
  const resolved = resolveSafeTarget(input);
  ...
}
```

但 `resolveTarget()` 已经支持 `--mid` 和 `--id`；`src/cli/command-catalog.js` 和 `zy-mail help recall` 也公开声明二者可用。

#### 直接技术原因

safe flow 没有把 CLI selector 归一化为 `recall-request-v1`，而是把“有 selector”错误地等同于“必须有 `--input`”。

## 3. 目标行为

### 3.1 P0 附件

- human compose 发送附件时，上传给 Coremail 的文件名必须是用户原始文件名，而不是 `ha_...`。
- `.docx`、`.xlsx`、`.pdf` 等常见扩展名应继续由 `ApiSession.sendMail()` 按扩展名推导正确 MIME。
- 发送 manifest 必须保存原始 `filename` 和原始 `mediaType`，供发送后物化校验使用。
- 同名附件仍必须用每个附件独立的 staging 目录隔离，不允许按文件名覆盖或错误绑定。
- CLI 本地文件直发的字符串路径调用方式必须保持兼容。

### 3.2 P1 回复目标

- `readMessage(replyTo)` 读取失败时，在任何 `sendMail()` 之前返回 `REPLY_TARGET_UNAVAILABLE`。
- 目标没有可用 RFC `Message-ID` 时，同样返回 `REPLY_TARGET_UNAVAILABLE`。
- 本地已知的预期 Message-ID 与服务端回读不一致时，返回 `REPLY_TARGET_CHANGED`。
- 两种错误都必须满足：
  - `status: "needs_user_action"`
  - `side_effects.remote_write: false`
  - `next_action` 指向刷新目标或改用 `mode: "new"`
  - `sendMail` 调用次数为 0

### 3.3 P1 发送预览与附件

- `send --input request.json --attach file --preview` 必须把 `file` 合并进 request 的附件列表，然后生成 approval token。
- `send --preview --mode new ... --attach file` 必须进入直接参数预览并展示附件，不再报“缺少 `--input`”。
- `send --preview --approved` 必须 fail closed，禁止任何发送。
- `--input` 中的附件与 `--attach` 去重后按稳定顺序合并；approval token 必须绑定合并后的最终附件列表。
- 发送时若没有重复传入相同的 `--attach`，应继续返回 `APPROVAL_CONTENT_MISMATCH`，不得静默删除附件。
- send schema/help 必须说明本地路径、`rs_` 和 `email_attachment:<id>` 三种形态；draft schema 保持只允许 `rs_` 和 `email_attachment:<id>`。

### 3.4 P2 撤回预览

- `recall --preview --mid <mid>` 直接生成预览和 approval token。
- `recall --preview --id <email_id>` 从本地发件行解析 target 后生成预览和 approval token。
- `recall --approval-token <token> --mid <mid>` 和 `recall --approval-token <token> --id <email_id>` 必须使用相同 selector 重算请求摘要后再撤回。
- `recall --preview --input request.json` 继续可用。
- `--input` 与 `--mid`、`--id`、`--mboxa` 混用时必须明确拒绝，避免歧义。

## 4. 推荐解决方案

### 4.1 P0：扩展 staging 描述符，不改变发送数组形态

推荐方案：

- 扩展 `stageAttachmentSources()`，接受以下两种 source：
  - 旧形态：`"/path/file.docx"`
  - 新形态：`{ path: "/path/ha_xxx", filename: "战略规划.docx", mediaType: "application/vnd...docx" }`
- 新形态只用于决定 staged 文件名和 manifest 元数据。
- `stage.attachments` 继续返回 staged 路径字符串，不改成对象数组，避免扩大 `ApiSession.sendMail()` 的输入契约。
- 因为 staged 路径的 basename 已经是原始文件名，`ApiSession.sendMail()` 无需修改即可得到正确上传名和扩展名 MIME。

备选方案：

- 方案 B：修改 `ApiSession.sendMail()` 的 `attachments` 支持对象描述符。
  - 优点：能显式传递任意 media type。
  - 缺点：影响所有发送调用方，改动面远大于本次问题。
- 方案 C：在 compose 存储中直接改名 `ha_...`。
  - 拒绝：破坏 compose 不透明存储标识和内容寻址语义，且引入迁移风险。

推荐原因：

- 这是最小改动。
- 保留 `sendMail` 的路径字符串兼容契约。
- 直接修复真实事故根因。
- 同名附件隔离和 manifest 绑定逻辑继续复用现有实现。

### 4.2 P1：新增发送目标解析与错误分类

推荐方案：

- 新增 `src/services/send-target.js`，导出：
  - `SendTargetError`
  - `readBoundReplyTarget({ session, replyTo, expectedMessageId })`
- 由 `scripts/pipeline/send-mail.js` 在 `session.init()` 之后、任何写操作之前调用。
- 在最终 catch 中按 `error.code` 分支：
  - `REPLY_TARGET_UNAVAILABLE`
  - `REPLY_TARGET_CHANGED`
- 其他错误继续沿用 `SEND_FAILED` 和 `SENT_UNVERIFIED` 语义。

备选方案：

- 直接把 `readMessage` 包在 `try/catch` 中并内联错误码。
  - 可行，但无法用纯单元测试直接覆盖分类逻辑。
- 复用 `human-compose-send-service.js` 的 `readBoundReplyTarget()`。
  - 当前函数未导出，且错误码属于 compose 领域；直接复用会耦合两个入口。

推荐原因：

- 新模块可独立测试。
- 不改变 human compose 和 draft 的现有错误码。
- 老入口和新入口共享“目标必须可读且 RFC Message-ID 匹配”的安全语义。

### 4.3 P1：合并审批流附件并修正预览入口

推荐方案：

- 在 `send-mail.js` 增加 `cliAttachmentPaths()` 和 `mergeAttachmentPaths()`。
- `readSafeInput(inputPath, extraAttachments)` 先归一化 request，再按“request 附件在前、CLI 附件在后”的顺序去重合并。
- 把 safe flow 条件改为 `Boolean(inputPath || approvalToken)`：
  - `--preview --input`：继续走审批流。
  - `--preview --json`、`--preview` + 直接参数：走非审批预览分支，但保留 `--preview` 的“绝不发送”语义。
- 在 main 入口增加 `--preview` 与 `--approved` 互斥校验。
- `src/cli/command-schemas.js` 拆分 send 与 draft 的附件描述；draft 不变，send 增加本地绝对路径说明。

备选方案：

- 禁止 `--input` 与 `--attach` 混用，只返回明确的 `INPUT_INVALID`。
  - 可作为最低限度修复，但用户当前真实工作流需要“结构化 request + CLI 附件”，因此不作为首选。

推荐原因：

- 消除静默忽略附件这一高风险行为。
- 保持 approval token 的摘要绑定语义。
- 直接预览路径与命令目录和用户已有习惯一致。

### 4.4 P2：撤回 selector 进入 safe flow

推荐方案：

- 新增 `selectorRequest()`，只接受 `--mid` 和 `--id` 二选一，可选 `--mboxa`。
- safe flow 中：
  - 有 `--input`：使用 JSON，拒绝再混用 selector。
  - 无 `--input`：用 `selectorRequest()` 构造后交给 `resolveSafeTarget()`。
- `--preview` 和 `--approval-token` 共用同一条归一化逻辑。

推荐原因：

- 与已公开的 `--mid` / `--id` 帮助一致。
- 不改撤回 API，不新增第二套 selector 语义。
- approval token 仍绑定规范化后的 `mid` 或 `email_id`。

## 5. 详细实施步骤

### 5.1 实施前检查

1. 在 `~/Documents/Zy-Mail` 执行：

   ```bash
   git status --short --branch
   git rev-parse HEAD
   ```

   编写时的只读核对起点为 `bd6e3c9`；随后有并发提交 `44a3b18`、`543a2d6` 将原先未提交的版本号载体改动收口。目标发送/撤回文件在两次提交中未见变更，但当前工作区仅本方案文件未跟踪；实施时必须重新确认实际 HEAD、工作区状态和并发提交范围。

2. 不覆盖、不回退、不清理任何他人改动；若实施时再次出现未提交改动，先只读核实来源与范围。
3. 确认本方案文件不存在；若存在，先读取后追加，不覆盖已有内容。

### 5.2 P0：修复 human compose 附件名

#### Step P0-1：扩展 `src/services/send-attachments.js`

修改 `stageAttachmentSources()`：

- 增加 `normalizeAttachmentSource(source)`：

  ```js
  function normalizeAttachmentSource(source) {
    if (typeof source === "string") {
      return { path: source, filename: null, mediaType: null };
    }
    if (source && typeof source === "object" && !Array.isArray(source)) {
      return {
        path: source.path,
        filename: source.filename ?? null,
        mediaType: source.mediaType ?? source.media_type ?? null,
      };
    }
    return { path: null, filename: null, mediaType: null };
  }
  ```

- 在循环内改为：

  ```js
  const descriptor = normalizeAttachmentSource(source);
  const sourcePath = String(descriptor.path || "").trim();
  if (!sourcePath) throw new Error(`attachment ${index + 1} source path is empty`);
  ...
  const filename = descriptor.filename
    ? safeFilename(descriptor.filename)
    : stagedFilename(sourcePath);
  const mediaType = descriptor.mediaType
    ? String(descriptor.mediaType).trim()
    : null;
  ```

- manifest 增加：

  ```js
  manifest.push({
    index,
    path: stagedPath,
    filename,
    mediaType,
    bytes: stagedStat.size,
    sourcePath,
  });
  ```

- `attachments` 仍返回 `stagedAttachments` 字符串数组，保持 `ApiSession.sendMail()` 兼容。

完成条件：

- 字符串 source 的旧行为完全不变。
- 描述符 source 的 staged basename 使用 `filename`。
- manifest 保存原始 `filename` 和 `mediaType`。
- 同名 source 仍通过每个 index 独立的 slot 目录隔离。

#### Step P0-2：修改 `src/services/human-compose-send-service.js`

把发送时的映射改为：

```js
const sources = composeService.attachmentSources(session.compose_id);
stage = sources.length
  ? stageAttachments(sources.map((source) => ({
    path: source.path,
    filename: source.filename,
    mediaType: source.media_type,
  })))
  : { stageDir: null, attachments: [], manifest: [] };
```

完成条件：

- 不再把 `ha_...` 作为 staged 文件名。
- 发送请求的 `attachments` 仍为 staged 路径字符串数组。
- 发送后物化的 `sources` 保留原始 `filename` 和 `mediaType`。

#### Step P0-3：增加 P0 回归测试

修改 `test/attachment-store.test.js`：

- 新增测试名建议：

  ```text
  preserves caller-supplied filename and media type when an opaque compose path is staged
  ```

- 测试内容：
  - 创建名为 `ha_abcdefghijklmnopqrstuvwxyz` 的真实临时文件。
  - 调用：

    ```js
    stageAttachmentSources([{
      path: opaquePath,
      filename: "计划.docx",
      mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }], { stagingRoot })
    ```

  - 断言：
    - `basename(staged.attachments[0]) === "计划.docx"`
    - `staged.manifest[0].filename === "计划.docx"`
    - `staged.manifest[0].mediaType === "application/vnd..."`
    - staged 文件内容与 opaque 文件一致
    - cleanup 后 stageDir 不存在

修改 `test/human-compose-send.test.js`：

- fixture 增加可注入的 `finalizeAttachments` 参数，并把注入值传给 `createHumanComposeSendService`。
- 新增测试名建议：

  ```text
  sends a human compose attachment with its original filename instead of the opaque storage id
  ```

- 测试步骤：
  1. 创建 compose session。
  2. 通过 `composeService.addAttachment()` 添加 `filename: "计划.txt"`、`media_type: "text/plain"`。
  3. `sendMail` fake 捕获 `options`，返回：

     ```js
     {
       mid: "1:sent-mid",
       msid: "1",
       uploadedAttachments: [{ id: "upload-1", sourceIndex: 0 }],
     }
     ```

  4. verification fake 返回一个 `message.attachments`，其 `filename` 为 `计划.txt`。
  5. `finalizeAttachments` fake 捕获输入，返回 `{ status: "ready", total: 1, materialized: 1, pending: [], errors: [] }`。
  6. 断言：
     - `basename(sendOptions.attachments[0]) === "计划.txt"`
     - `capturedFinalize.sources[0].filename === "计划.txt"`
     - `capturedFinalize.sources[0].mediaType === "text/plain"`
     - 最终 `result.status === "sent_verified"`

### 5.3 P1：修复回复目标错误码

#### Step P1-1：新增 `src/services/send-target.js`

模块导出：

```js
export class SendTargetError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = "SendTargetError";
    this.code = code;
    this.retryable = retryable;
  }
}

export async function readBoundReplyTarget({
  session,
  replyTo,
  expectedMessageId = null,
} = {}) {
  const mid = String(replyTo || "").trim();
  if (!mid) {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件已无法定位，未发送本次操作",
    );
  }

  let target;
  try {
    target = await session.readMessage(mid);
  } catch {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件已无法读取，未发送本次操作；请确认目标仍存在，或改用新邮件模式发送",
    );
  }

  const actualMessageId = String(target?.messageId || "").trim();
  if (!actualMessageId) {
    throw new SendTargetError(
      "REPLY_TARGET_UNAVAILABLE",
      "原邮件身份无法确认，未发送本次操作",
    );
  }

  const expected = String(expectedMessageId || "").trim();
  if (expected && actualMessageId !== expected) {
    throw new SendTargetError(
      "REPLY_TARGET_CHANGED",
      "原邮件身份已变化，未发送本次操作；请重新读取原邮件后再决定回复或改用新邮件模式",
    );
  }

  return target;
}
```

注意：

- 模块不调用 `sendMail`。
- 模块不访问 DB。
- 模块只做目标可读性和 RFC Message-ID 绑定检查。

#### Step P1-2：修改 `scripts/pipeline/send-mail.js`

- 增加 import：

  ```js
  import {
    SendTargetError,
    readBoundReplyTarget,
  } from "../../src/services/send-target.js";
  ```

- 把回复目标读取替换为：

  ```js
  if (replyToProvided) {
    const localTarget = loadReplyTargetPreview(replyTo);
    targetMessage = await readBoundReplyTarget({
      session,
      replyTo,
      expectedMessageId: localTarget?.message_id || null,
    });
  }
  ```

- 在最终 catch 的 `serverAccepted === false` 分支前增加：

  ```js
  const replyTargetFailure = e instanceof SendTargetError
    || e?.code === "REPLY_TARGET_UNAVAILABLE"
    || e?.code === "REPLY_TARGET_CHANGED";
  ```

- 若 `replyTargetFailure`：

  ```js
  const agentResult = createAgentResult({
    command: "send",
    status: "needs_user_action",
    code: e.code,
    message: String(e.message || "").replace(/\s+/g, " ").slice(0, 300),
    data: {
      mode,
      reply_to: replyToProvided ? replyTo : null,
      suggested_mode: "new",
    },
    sideEffects: {
      localRead: true,
      remoteRead: true,
      localWrite: false,
      remoteWrite: false,
    },
    nextAction: { code: "USE_NEW_MODE_OR_REFRESH_TARGET" },
    retryable: Boolean(e.retryable),
  });
  writeAgentResult(agentResult, { exitCode: 10 });
  return;
  ```

- 非 `--agent-json` 模式输出明确的 `code: message` 并设置退出码 `10`。
- 保持 `sentAttempted === false`，确保不调用 `sendMail()`。

#### Step P1-3：增加 P1 测试

新增 `test/send-target.test.js`：

- `readMessage` reject `S_PARTIAL_OK` → `REPLY_TARGET_UNAVAILABLE`。
- `readMessage` 返回无 `messageId` → `REPLY_TARGET_UNAVAILABLE`。
- 服务端 Message-ID 与预期不一致 → `REPLY_TARGET_CHANGED`。
- 服务端 Message-ID 与预期一致 → 返回原 target。
- `sendMail` 调用次数为 0；测试 fake session 只提供 `readMessage`，不提供 `sendMail`。

在 `test/send-mail-cli.test.js` 增加结构性守护：

- 读取 `scripts/pipeline/send-mail.js` 源码，断言 import 了 `readBoundReplyTarget`，并且 catch 分支包含 `REPLY_TARGET_UNAVAILABLE`、`REPLY_TARGET_CHANGED`、`USE_NEW_MODE_OR_REFRESH_TARGET`。
- 该测试只用于防止分支被静默移除，不替代纯函数测试。

### 5.4 P1：修复发送预览与附件合并

#### Step P1-4：修改 `scripts/pipeline/send-mail.js`

- 增加 helper：

  ```js
  function cliAttachmentPaths() {
    const raw = arg("attach");
    return raw
      ? raw.split(",").map((value) => value.trim()).filter(Boolean)
      : [];
  }

  function mergeAttachmentPaths(base, extra) {
    const first = normalizeJsonList(base, "attachments");
    const second = Array.isArray(extra) ? extra : [];
    return [...new Set([...first, ...second])];
  }
  ```

- 修改 `readSafeInput`：

  ```js
  function readSafeInput(inputPath, extraAttachments = []) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(inputPath, "utf8"));
    } catch {
      throw new ApprovalError("INPUT_INVALID", "send input is not valid JSON");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return normalizeSendRequest(parsed);
    }

    const inherited = inheritReplySubject(parsed);
    return normalizeSendRequest({
      ...inherited,
      attachments: mergeAttachmentPaths(inherited.attachments, extraAttachments),
    });
  }
  ```

- 修改 safe flow 条件：

  ```js
  const safeFlow = Boolean(inputPath || approvalToken);
  ```

- 在 main 入口增加：

  ```js
  if (argv.includes("--preview") && APPROVED) {
    fail("--preview cannot be combined with --approved");
  }
  ```

- 审批流读取 request：

  ```js
  const request = readSafeInput(inputPath, cliAttachmentPaths());
  ```

- 保持 `--preview --approval-token` 互斥逻辑不变。

完成条件：

- `--input` + `--attach` 合并后再生成 approval token。
- `--preview` + 直接参数不再要求 `--input`，并展示 `--attach`。
- `--preview` + `--approved` 绝不发送。
- 非 `--preview` 的直接发送行为不变。

#### Step P1-5：修改 schema 和帮助

修改 `src/cli/command-schemas.js`：

- 保留现有 `attachments` 常量给 draft 使用。
- 新增 send 专用常量：

  ```js
  const sendAttachments = {
    type: "array",
    items: str("本地绝对路径、workspace 资源 ID（rs_ 前缀）或原邮件附件 email_attachment:<id> 引用"),
    maxItems: 100,
    description: "附件资源：本地绝对路径、rs_ 前缀资源或 email_attachment:<id>；最多 100 个。--attach 可与 --input 的 attachments 合并。",
  };
  ```

- `send.create.input.properties.attachments` 使用 `sendAttachments`。
- `draftCreate()` 继续使用旧的 `attachments`。

修改 `src/cli/command-catalog.js`：

- `send` 的 `--attach` 说明改为：

  ```text
  附件路径（逗号分隔）；可与 --input 中的 attachments 合并，预览和 approval token 绑定合并后的列表
  ```

重新生成命令参考：

```bash
node scripts/generate-command-reference.js
node scripts/generate-command-reference.js --check
```

#### Step P1-6：增加发送预览测试

修改 `test/send-mail-cli.test.js`：

- 新增 `previews direct CLI attachments without requiring --input`：
  - 执行 `send-mail.js --preview --mode new --to ... --subject ... --body ... --attach <tmpfile>`。
  - 断言退出码 10、输出含 `DRAFT PREVIEW` 和附件路径，不含 `--input is required`。

- 新增 `merges --attach into an --input approval preview`：
  - 写 request JSON，只含 `to`、`subject`、`html`、`mode`。
  - 执行 `send-mail.js --input request.json --attach <tmpfile> --preview --agent-json`。
  - 断言退出码 10、`data.preview.attachments` 包含临时文件的 basename、`data.approval_token` 存在。

- 新增 `refuses --preview with --approved`：
  - 断言退出码 1，错误含 `--preview cannot be combined with --approved`。

在 `test/cli-compatibility.test.js` 增加：

- `send` schema 的 attachments 描述包含“本地绝对路径”。
- `draft` schema 的 attachments 描述不包含“本地绝对路径”。

### 5.5 P2：修复撤回 selector 预览

#### Step P2-1：修改 `scripts/pipeline/recall-mail.js`

- 增加：

  ```js
  function selectorRequest() {
    const mid = arg("mid");
    const id = arg("id");
    const mboxa = arg("mboxa");
    if ((mid ? 1 : 0) + (id ? 1 : 0) !== 1) {
      throw new ApprovalError(
        "INPUT_INVALID",
        "recall requires exactly one of --mid or --id; --input is an alternative",
      );
    }
    return { mid, id, mboxa };
  }
  ```

- 修改 safe flow：

  ```js
  const safeFlow = Boolean(inputPath || approvalToken || argv.includes("--preview"));
  if (safeFlow) {
    try {
      let input;
      if (inputPath) {
        if (arg("mid") !== null || arg("id") !== null || arg("mboxa") !== null) {
          throw new ApprovalError(
            "INPUT_INVALID",
            "--input cannot be combined with --mid, --id, or --mboxa",
          );
        }
        input = readInput(inputPath);
      } else {
        input = selectorRequest();
      }
      const resolved = resolveSafeTarget(input);
      ...
    } catch (error) {
      writeAgentError(error);
      return;
    }
  }
  ```

- 保持 token 预览、token 消费和真正撤回的顺序不变。

#### Step P2-2：增加撤回测试

修改 `test/recall-approval-cli.test.js`：

- 新增 `previews recall directly from --mid and rejects a changed token target locally`：
  - `recall --preview --mid 1:original-mid --agent-json` → 退出码 10、`data.approval_token` 存在、`remote_write === false`。
  - 用 token + `--mid 1:changed-mid` → `APPROVAL_CONTENT_MISMATCH`，并且输出中不出现 `ApiSession` 或 `Coremail`。

- 新增 `previews recall directly from --id against the local sent mail row`：
  - 在临时 `ZYMAIL_HOME/data/mail.db` 中初始化 schema，并插入一条 `direction = "outbound"` 的邮件行。
  - `recall --preview --id <id> --agent-json` → 退出码 10、预览 `mid` 与插入行一致。

修改 `test/recall-mail.test.js`：

- 保留现有 `--mid` / `--id` 帮助断言。
- 增加断言：帮助中不再暗示 `--preview` 必须配合 `--input`。

### 5.6 文档同步

修改以下 skill 文档，使工作流与实现一致：

- `skill/SKILL.md`
  - 说明 `send --input` 可以用 `--attach` 合并附件。
  - 说明 `send --preview` 的直接参数写法可用于预览，正式发送仍走审批 token。
- `skill/references/send-and-reply.md`
  - 更新 legacy `send --preview --input` 示例。
  - 明确 `--attach` 也必须出现在后续 approval token 发送命令中。
- `skill/references/security-and-authorization.md`
  - 说明 `recall --preview` 支持 `--mid` / `--id`，不要求必须写 `--input`。
- `skill/references/command-reference.md`
  - 由命令目录生成器更新，避免手改漂移。

## 6. 关键实现说明

### 6.1 P0 数据结构

`stageAttachmentSources()` 的输入支持：

```js
type AttachmentSource =
  | string
  | {
      path: string;
      filename?: string;
      mediaType?: string;
      media_type?: string;
    };
```

输出保持不变：

```js
{
  stageDir: string | null,
  attachments: string[],
  manifest: Array<{
    index: number,
    path: string,
    filename: string,
    mediaType: string | null,
    bytes: number,
    sourcePath: string,
  }>,
}
```

关键不变式：

- `attachments[i]` 必须仍然指向 staged 文件。
- `manifest[i].filename` 必须是对外原始文件名。
- `manifest[i].mediaType` 必须是 human compose 传入的原始 MIME；字符串路径调用方为 `null`。
- `manifest[i].path` 必须指向 staged 文件。
- 同名附件各自位于 `stageDir/<index>/<filename>`。

### 6.2 P1 错误码语义

| 条件 | 错误码 | status | next_action | remote_write |
| --- | --- | --- | --- | --- |
| 回复目标不存在或读取失败 | `REPLY_TARGET_UNAVAILABLE` | `needs_user_action` | `USE_NEW_MODE_OR_REFRESH_TARGET` | `false` |
| 回复目标没有可用 Message-ID | `REPLY_TARGET_UNAVAILABLE` | `needs_user_action` | `USE_NEW_MODE_OR_REFRESH_TARGET` | `false` |
| 服务端 Message-ID 与本地预期不一致 | `REPLY_TARGET_CHANGED` | `needs_user_action` | `USE_NEW_MODE_OR_REFRESH_TARGET` | `false` |
| 其他发送前失败 | `SEND_FAILED` | `failed` | `REVIEW_SEND_FAILURE` | `false` |
| 服务端已接受但校验不完整 | `SENT_UNVERIFIED` | `sent_unverified` | `READ_ONLY_VERIFY_SENT_MID` | `true` |

注意：

- `SENT_UNVERIFIED` 语义不变，禁止自动重发。
- `REPLY_TARGET_*` 错误必须发生在 `sendMail()` 之前。
- 不要把源邮件已删除误报为 approval token 过期。

### 6.3 P1 附件合并顺序

合并规则：

1. 读取 request 的 `attachments`。
2. 读取 CLI `--attach` 路径，按逗号拆分并去除空白。
3. 先 request 附件，后 CLI 附件。
4. 用 `Set` 按完整字符串去重。
5. 将合并结果放回 request，再调用 `normalizeSendRequest()`。

命令映射示例：

```bash
# 预览：token 绑定合并后的 request 附件 + CLI 附件
zy-mail send --input request.json --attach "/tmp/plan.docx" --preview --agent-json

# 发送：必须重复相同的 --attach，否则 token 摘要不匹配
zy-mail send --input request.json --attach "/tmp/plan.docx" \
  --approval-token "<token>" --agent-json
```

安全原则：

- 不允许静默忽略 `--attach`。
- 不允许在 token 发送时静默删除附件。
- 不一致时返回 `APPROVAL_CONTENT_MISMATCH`。
- `--preview` 与 `--approved` 同时出现时直接拒绝。

### 6.4 P2 selector 归一化

CLI selector 到 request 的映射：

```js
{ mid: "1:original-mid", id: null, mboxa: "" }
```

或：

```js
{ mid: null, id: 7588, mboxa: "" }
```

`resolveSafeTarget()` 继续负责：

- 有 `mid` 时直接规范化 `mid`。
- 只有本地 `id` 时只读查询 `emails`，要求 `direction = "outbound"`，并解析 `api_mid || message_id`。
- 返回的 `approvalRequest` 必须与 preview 和 token 消费时完全一致。

约束：

- `--input` 与 selector 混用直接 `INPUT_INVALID`。
- `--mid` 与 `--id` 同时出现直接 `INPUT_INVALID`。
- preview 和 token 消费前都不初始化 `ApiSession`。

## 7. 测试方案

### 7.1 P0 测试

| 文件 | 测试 | 验证 |
| --- | --- | --- |
| `test/attachment-store.test.js` | `preserves caller-supplied filename and media type when an opaque compose path is staged` | staged basename、manifest filename、mediaType、字节一致性 |
| `test/human-compose-send.test.js` | `sends a human compose attachment with its original filename instead of the opaque storage id` | send options 路径 basename、finalize sources filename/mediaType、最终 `sent_verified` |

### 7.2 P1 回复目标测试

| 文件 | 测试 | 验证 |
| --- | --- | --- |
| `test/send-target.test.js` | `maps an unreadable reply target to REPLY_TARGET_UNAVAILABLE before any send` | reject → 错误码、无 sendMail |
| `test/send-target.test.js` | `refuses a target without a usable RFC Message-ID` | 无 messageId → `REPLY_TARGET_UNAVAILABLE` |
| `test/send-target.test.js` | `maps a changed reply target Message-ID to REPLY_TARGET_CHANGED` | 预期不一致 → `REPLY_TARGET_CHANGED` |
| `test/send-target.test.js` | `returns a matching reply target unchanged` | 匹配 → 原 target |
| `test/send-mail-cli.test.js` | `exposes actionable legacy send reply-target failure codes` | 源码结构性守护，防止 catch 分支被删除 |

### 7.3 P1 发送预览测试

| 文件 | 测试 | 验证 |
| --- | --- | --- |
| `test/send-mail-cli.test.js` | `previews direct CLI attachments without requiring --input` | 直接参数预览展示附件 |
| `test/send-mail-cli.test.js` | `merges --attach into an --input approval preview` | 预览附件非空、token 存在 |
| `test/send-mail-cli.test.js` | `refuses --preview with --approved` | 不会发送，明确拒绝 |
| `test/cli-compatibility.test.js` | `send schema allows local attachment paths while draft does not` | schema 描述边界 |

### 7.4 P2 撤回预览测试

| 文件 | 测试 | 验证 |
| --- | --- | --- |
| `test/recall-approval-cli.test.js` | `previews recall directly from --mid and rejects a changed token target locally` | 直接 selector preview、token 绑定、无 Coremail |
| `test/recall-approval-cli.test.js` | `previews recall directly from --id against the local sent mail row` | 本地 outbound 行解析、preview 成功 |
| `test/recall-mail.test.js` | `recall help does not require --input for --preview` | 帮助与实现一致 |

### 7.5 建议执行顺序

在 `~/Documents/Zy-Mail` 执行：

```bash
node --test --test-concurrency=1 test/attachment-store.test.js
node --test --test-concurrency=1 test/human-compose-send.test.js
node --test --test-concurrency=1 test/send-target.test.js
node --test --test-concurrency=1 test/send-mail-cli.test.js
node --test --test-concurrency=1 test/cli-compatibility.test.js
node --test --test-concurrency=1 test/recall-approval-cli.test.js
node --test --test-concurrency=1 test/recall-mail.test.js
npm run test:node
npm run test:all
npm run typecheck
npm run check:imports
node scripts/generate-command-reference.js --check
node scripts/validate-skill.js
```

说明：

- 上述命令在实施后执行；本方案落盘时未执行修复后的测试。
- 不运行真实发送或真实撤回。
- 不把 `SENT_UNVERIFIED` 测试替换成重发测试。

## 8. 验收标准

### P0

- [x] human compose 附件发送时，上传路径 basename 为原始文件名，不再是 `ha_...`。
- [x] `.docx` 等已知扩展名的附件不再退化为 `application/octet-stream`。
- [x] 发送 manifest 中保留原始 `filename` 和 `mediaType`。
- [x] 同名附件仍能正确隔离和物化。
- [x] 字符串路径形式的旧调用方测试全部通过。

### P1 回复目标

- [x] 原邮件不存在或 `readMessage` 失败时返回 `REPLY_TARGET_UNAVAILABLE`。
- [x] 目标缺少可用 RFC Message-ID 时返回 `REPLY_TARGET_UNAVAILABLE`。
- [x] 目标 Message-ID 变化时返回 `REPLY_TARGET_CHANGED`。
- [x] 两种错误都满足 `remote_write: false`、`status: needs_user_action`、`sendMail` 调用次数 0。
- [x] `next_action` 明确指向 `USE_NEW_MODE_OR_REFRESH_TARGET`，并给出 `suggested_mode: "new"`。

### P1 发送预览与附件

- [x] `send --preview --mode new ... --attach <file>` 成功展示附件。
- [x] `send --input <request.json> --attach <file> --preview` 预览包含合并后的附件。
- [x] approval token 绑定合并后的附件列表。
- [x] token 发送时附件列表不一致返回 `APPROVAL_CONTENT_MISMATCH`，不自动删除附件。
- [x] `send --preview --approved` 被拒绝，不发生发送。
- [x] send schema 说明本地路径、`rs_` 和 `email_attachment:<id>`；draft schema 不变。

### P2 撤回预览

- [x] `recall --preview --mid <mid>` 成功返回 approval token。
- [x] `recall --preview --id <email_id>` 成功读取本地 outbound 行并返回 approval token。
- [x] `recall --preview --input request.json` 继续可用。
- [x] `--input` 与 selector 混用返回明确的 `INPUT_INVALID`。
- [x] preview 和 token 校验阶段不初始化 Coremail session。

### 全局

- [x] `npm run test:node` 无新增失败。
- [x] `npm run test:all` 无新增失败。
- [x] `npm run typecheck` 通过。
- [x] `npm run check:imports` 通过。
- [x] 命令参考生成检查通过。
- [x] 未发送真实邮件、未修改真实已读状态、未处理无关邮件。

## 9. 风险与注意事项

### 9.1 工作区风险

- 编写期间发生过并发提交，`main` 已从 `bd6e3c9` 推进到 `543a2d6`；实施前必须重新运行 `git status --short --branch` 和 `git rev-parse HEAD`。
- 禁止用 `git checkout --`、`git reset --hard`、整文件覆盖等方式清理或回退他人改动。
- 若发现同一文件存在并行修改，先只读核实来源和范围，再决定是否继续写入。

### 9.2 P0 风险

- 不要把 `stage.attachments` 从字符串数组改成对象数组。`ApiSession.sendMail()` 当前只接受路径字符串；擅自修改会扩大影响面。
- 描述符 `filename` 必须经过 `safeFilename()`，防止路径穿越和控制字符。
- 不要用文件名去重附件；同名附件必须保留并靠 index 目录隔离。
- `mediaType` 先存入 manifest 供物化使用；若未来需要扩展无扩展名附件的显式 MIME，再单独设计 `ApiSession.sendMail()` 描述符契约，不在本次范围内顺手改。

### 9.3 P1 回复目标风险

- 不要把 `readMessage` 的所有失败都误报为 approval token 过期。
- 不要把 `REPLY_TARGET_UNAVAILABLE` 做成可自动重试并自动发送的路径；必须由用户决定刷新目标或改用新邮件。
- 保持 `SENT_UNVERIFIED` 的只读复核语义不变，严禁自动重发。
- 新增错误码必须先本地分类，再进入任何 `sendMail()`。
- 身份比较必须走 `src/services/message-identity.js` 的单一事实源。`synthetic-` 前缀与空值一律判为不可比，**不得**判为 `REPLY_TARGET_CHANGED`：合成 ID 是去重键而非 RFC Message-ID，与服务端 `hmid` 天然不等。附件元数据回填（`attachment-backfill.js`）与发送回复目标守卫共用同一规则，避免两处实现再次漂移。

### 9.4 P1 附件合并风险

- `--input` + `--attach` 的 token 发送必须重复相同的 `--attach`；这是摘要绑定的预期行为，不是静默删除附件的理由。
- 预览和真实发送必须使用完全相同的合并顺序和去重规则。
- `--preview` 与 `--approved` 必须互斥，防止预览参数被旧直发路径解释成发送。
- 不要放宽 draft 附件契约；`ha_` 暂存仍不能被 draft 直接引用。

### 9.5 P2 撤回风险

- `--id` 解析必须只读本地 DB，且只接受 `direction = "outbound"`。
- preview 与 token 消费必须产生相同的 `approvalRequest`；不得因为 selector 形式不同而绑定不同目标。
- 不新增未经帮助公开的 selector 语义。
- **行为变更（breaking）**：`--input` 与 `--mid` / `--id` / `--mboxa` 现在互斥，混用返回 `INPUT_INVALID` / exit 10。改前 `--mboxa` 在 safe flow 中被**静默忽略**，`recall --input req.json --mboxa ""` 可以跑通。仍在使用 `--mboxa` 的既有脚本会直接失败，需改用 selector 或从 `--input` 中移除该字段。

### 9.6 明确不做

- 不修联系人绑定。
- 不修改 Obsidian、规划文档、PDF 或邮件摘要。
- 不处理 MaaS、可信数据空间、隐私计算、数据要素基础设施。
- 不升级版本、不打包、不发布、不部署。
- 不发送真实邮件、不撤回真实邮件、不标记已读。

## 10. Luna 执行清单

按以下顺序执行；每项完成后记录实际命令、结果和未验证项。

1. [x] 在 `~/Documents/Zy-Mail` 检查 `git status --short --branch` 和 `git rev-parse HEAD`；列出并保留所有未提交改动。
2. [x] 修改 `src/services/send-attachments.js`：支持字符串和 `{ path, filename, mediaType }` 描述符；staged basename 使用描述符 filename；manifest 保留 filename/mediaType；输出 attachments 仍为路径字符串。
3. [x] 修改 `src/services/human-compose-send-service.js`：把 `attachmentSources()` 的 `filename`、`media_type` 映射进 `stageAttachments()`。
4. [x] 修改 `test/attachment-store.test.js` 和 `test/human-compose-send.test.js`，增加 P0 回归测试；确认 fake `sendMail` 看到的 staged basename 是原始文件名。
5. [x] 新增 `src/services/send-target.js`，实现 `SendTargetError` 和 `readBoundReplyTarget()`；不调用 `sendMail`。
6. [x] 修改 `scripts/pipeline/send-mail.js`，在目标读取处使用 `readBoundReplyTarget()`，并在最终 catch 映射 `REPLY_TARGET_UNAVAILABLE` / `REPLY_TARGET_CHANGED` 为 `needs_user_action` + `remote_write: false` + `USE_NEW_MODE_OR_REFRESH_TARGET`。
7. [x] 新增 `test/send-target.test.js`；在 `test/send-mail-cli.test.js` 增加源码结构性守护。
8. [x] 修改 `scripts/pipeline/send-mail.js`：增加 `cliAttachmentPaths()`、`mergeAttachmentPaths()`，让 `--input` + `--attach` 合并后再生成 approval token；把 safe flow 改为 `Boolean(inputPath || approvalToken)`；增加 `--preview` 与 `--approved` 互斥。
9. [x] 修改 `src/cli/command-schemas.js` 和 `src/cli/command-catalog.js`：send 说明本地路径、`rs_`、`email_attachment:<id>` 和 `--input` + `--attach` 合并；draft 保持只允许受控资源。
10. [x] 修改 `test/send-mail-cli.test.js` 和 `test/cli-compatibility.test.js`，覆盖直接参数预览、input+attach 合并、preview/approved 互斥、schema 边界。
11. [x] 修改 `scripts/pipeline/recall-mail.js`：safe flow 支持 `--mid` / `--id` selector；`--input` 与 selector 混用返回 `INPUT_INVALID`；token 仍绑定规范化后的请求。
12. [x] 修改 `test/recall-approval-cli.test.js` 和 `test/recall-mail.test.js`，覆盖 `--mid` preview、`--id` preview、token 目标变化和帮助一致性。
13. [x] 修改 skill 文档：`skill/SKILL.md`、`skill/references/send-and-reply.md`、`skill/references/security-and-authorization.md`；运行 `node scripts/generate-command-reference.js` 更新生成参考。
14. [x] 执行定向测试：
    - `node --test --test-concurrency=1 test/attachment-store.test.js`
    - `node --test --test-concurrency=1 test/human-compose-send.test.js`
    - `node --test --test-concurrency=1 test/send-target.test.js`
    - `node --test --test-concurrency=1 test/send-mail-cli.test.js`
    - `node --test --test-concurrency=1 test/cli-compatibility.test.js`
    - `node --test --test-concurrency=1 test/recall-approval-cli.test.js`
    - `node --test --test-concurrency=1 test/recall-mail.test.js`
15. [x] 执行全量门禁：
    - `npm run test:node`
    - `npm run test:all`
    - `npm run typecheck`
    - `npm run check:imports`
    - `node scripts/generate-command-reference.js --check`
    - `node scripts/validate-skill.js`
16. [x] 汇报完成状态：列出已修改文件、已新增文件、测试命令、实际结果、未执行项和剩余风险。
17. [ ] 若用户未另行授权，到此停止：不发送真实邮件、不撤回真实邮件、不提交、不推送、不发布、不部署。
