# Agentic Email Templates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. The user selected `luna_worker` for all subagent tasks.

**Goal:** 外部 Agent 可以发现和读取正式邮件模板、校验最终草稿，并继续现有安全发送流程。

**Architecture:** 模板包是本地设计与话术数据；独立服务处理发现、逐文件覆盖及校验；CLI 负责 IO 和稳定结果。内容由 Agent 生成，投递继续使用原有 send-request-v1。

**Tech Stack:** Node ESM、node:test、现有 command-result-v1、parse5 8.0.1。

**Spec:** `docs/specs/design/2026-09-02-agentic-email-composer-design.md`

## Global Constraints

- 个人本地应用，支持 macOS/Linux/Windows；Node >=22.16.0。
- 不访问真实邮箱或真实用户数据；测试使用临时 ZYMAIL_HOME。
- 不增加 send --template / --vars，不改变普通发送、线程回复或线程式转发契约。
- 不生成用户正文、收件人或签名身份；内置模板不包含真实人员信息。
- 保留 Coremail 服务端签名和 ReferenceQuote；模板不拼接历史引用、不自动发送。
- 第一版不启用 CID、内嵌或远程图片；提供明确能力提示。
- 路径以 src/paths.js 为唯一运行目录来源；模板 ID 限 ASCII 小写字母/数字/连字符，不允许路径片段。
- 样式文件 style.yaml 使用 YAML 1.2 的 JSON 对象子集，并在文件和用户文档中明确；不实现自定义 YAML 解析器。
- 使用既有锁文件中的 parse5 8.0.1 作生产依赖进行 HTML 解析；不使用正则表达式代替 HTML 解析。
- 模板校验是写作前置检查，不能替代原有预览、一次性批准及发送后验证。

## Contract decisions

`createEmailTemplateStore({ builtinRoot, userRoot })` 返回 `list()`, `load(id)`, `init(id)`。

`load(id)` 返回 `{ id, manifest, style, voice, layout, signature, provenance }`。manifest 使用 `{ schemaVersion: 1, id, name, version, modes: ['direct','reply','threaded-forward'] }`。style 为 `{ fontFamily, fontSize, lineHeight, color, backgroundColor, accentColor, maxWidth }`。provenance 按文件名返回 builtin/user 标识，不泄漏物理路径。必需文件是 manifest.json/style.yaml/voice.md/layout.html/signature.html；每文件 <=256 KiB。

`list()` 返回按 ID 排序的 `{id,name,version,valid,error?}`；损坏模板只污染该条目。

`init(id)` 只创建全新的本地覆盖目录，不覆盖已有文件；返回 `{id,created:true}`。先完整读取并检查内置包，再用独占 mkdir 取得目标目录，以独占文件创建写入，manifest.json 最后写入作为完整包标识。失败只移除本次仍持有的文件，保留任何未知文件；目录仅在确认为空时移除。拒绝任意符号链接及逃逸路径。此处承诺逻辑完整性和不覆盖已有目录，不使用可替换空目录的 rename 冒充跨平台无覆盖事务。

`validateEmailTemplate(profile)` 和 `validateEmailDraft(profile, {html,mode:'direct'})` 返回 `{valid, errors:[{code,message}], warnings:[{code,message}]}`，不打印/回传正文。错误消息不包含原文、路径或敏感字段。

`data-mail-block` 标识结构：direct 必须各有一个 greeting/body/closing；reply 和 threaded-forward 只必须一个 body，可有一个 greeting/closing。signature 可选且最多一个；回复/转发中的模板签名返回 warning，要求预览时检查服务端签名，不自动删除任何签名。ReferenceQuote 在 Agent 新正文中不允许。

模板 layout 是带上述结构块的静态布局参考，Agent 生成最终完整 HTML；不建立自由变量替换 API。

预检中的最终草稿指 `normalizeSendRequest` 规范化后的 Agent HTML；Coremail 签名与引用在发送时由原链路追加。校验不创建签名 receipt、不修改发送批准摘要、不访问远端 compose。

## Task 1: Template package store and neutral built-in package

**Status:** Completed and reviewed at `4da08b8`; implementation `c5e1d66`, test isolation `831bcdd`. Spec and quality reviews passed. Final focused tests 10/10; production source unchanged from the full regression at `831bcdd` (Node 1043/WebUI 206).

**Files:** Create `src/services/email-template-profile.js`, `test/email-template-profile.test.js`, `templates/email/professional-formal/{manifest.json,style.yaml,voice.md,layout.html,signature.html}`; modify `src/paths.js` only to add mailTemplates.

**Consumes:** Node fs/path/url; paths.data. **Produces:** `createEmailTemplateStore` and a default exported `emailTemplateStore` instance using paths.mailTemplates and package-relative builtins. This task implements list/load; init follows Task 3.

- [ ] RED: temporary fixture test verifies per-file user override and builtin fallback, default store finds professional-formal, ID traversal and symlinked root/file rejection, oversized/missing/malformed file handling, broken template isolation, read-only calls create no user directory.

```js
const store = createEmailTemplateStore({builtinRoot, userRoot});
assert.equal(store.load('professional-formal').provenance['voice.md'], 'user');
assert.equal(store.load('professional-formal').provenance['layout.html'], 'builtin');
assert.throws(() => store.load('../outside'));
assert.equal(existsSync(userRoot), false); // read-only fixture without overrides
```

- [ ] Run `node --test test/email-template-profile.test.js`, record the expected missing-module/export failure.
- [ ] Implement bounded file reads and strict JSON-object shape loading. Validate lexical and real paths without following symbolic links, including parent directories under supplied roots. Inaccessible or broken user overrides fail the selected profile; do not silently fall back.
- [ ] Add the neutral package: 16px system/CJK font stack, line-height 1.75, text #1f2937, background #ffffff, accent #1d4ed8, maxWidth 720px. Greeting/body/closing contain neutral instructional sample prose; empty signature fragment is valid. voice.md requires factual, concise Chinese business writing without invented facts.
- [ ] Re-run focused tests, self-review, commit only Task 1 files.

## Task 2: Parsed HTML and style validation

**Files:** Create `src/services/email-template-validation.js`, `test/email-template-validation.test.js`; modify package.json/package-lock.json via npm only to promote parse5 8.0.1 to production.

**Consumes:** Task 1 profile. **Produces:** validateEmailTemplate/validateEmailDraft signatures above.

- [ ] RED tests cover all three modes, required block counts, duplicate signature, ReferenceQuote rejection, dangerous elements/attributes/protocols, entity-encoded URLs, malformed HTML, CSS URL/expression/escape rejection, safe inline typography/tables/links, and missing/invalid style tokens.

```js
assert.equal(validateEmailDraft(profile, {mode:'reply', html:'<div data-mail-block="body"><p>收到，周五反馈。</p></div>'}).valid, true);
assert.equal(validateEmailDraft(profile, {mode:'reply', html:'<div data-mail-block="body"><img src="https://example.invalid/a.png"></div>'}).valid, false);
assert.equal(validateEmailDraft(profile, {mode:'reply', html:'<div data-mail-block="body"><a href="java&#115;cript:alert(1)">x</a></div>'}).valid, false);
```

- [ ] Run `node --test test/email-template-validation.test.js`, confirm RED.
- [ ] Use parse5 tree traversal with explicit element/attribute/style allowlists. Permit common mail structure, tables, inline text, and HTTP/HTTPS/mailto links; reject event attributes, style blocks, forms, scripts, embedded objects, SVG/MathML, media and fetchable resources. Disallow CSS escapes, comments, @ rules and url()/expression(); permit only bounded property values used by documented typography/layout. Reject input >1 MiB, more than 10000 nodes, depth >64, and empty visible body. Check parsed fragment errors so broken markup does not silently pass.
- [ ] Validate style shape and numeric/color/font constraints, manifest version/modes/identity, nonempty voice and complete layout. Empty signature allowed. Return capability warning for unsupported inline media without claiming it is enabled.
- [ ] Re-run focused tests, review dependency delta, commit Task 2.

## Task 3: Create-only initialization

**Files:** Modify `src/services/email-template-profile.js`, `test/email-template-profile.test.js` only.

**Consumes:** loaded builtin profile and file list. **Produces:** store.init(id) as above.

- [ ] RED tests: complete copy, user edit survives second init, target and parent symlink rejection, partial failure leaves no published partial package, missing/corrupt builtin fails before user writes.

```js
assert.deepEqual(store.init('professional-formal'), {id:'professional-formal',created:true});
assert.throws(() => store.init('professional-formal'));
assert.equal(readFileSync(userVoice, 'utf8'), editedVoice);
```

- [ ] Run focused tests to observe RED; implement exclusive destination ownership and manifest-last publication. Never overwrite existing destinations, including empty directories, symlinks or concurrent init output. On failure remove only owned files and empty owned directories; retain any concurrently added unknown file. Do not copy arbitrary files/assets or follow links in this first edition.
- [ ] Re-run focused tests and commit Task 3.

## Task 4: CLI integration and safe draft validation input

**Files:** Create `scripts/pipeline/email-templates.js`, `test/email-templates-cli.test.js`; modify `src/cli/command-catalog.js`, `bin/zy-mail.js`, generated `skill/references/command-reference.md`.

**Consumes:** store and validation service. **Produces:** template list/show/validate/init, command-result-v1 and accurate side effects.

- [ ] RED integration tests spawn CLI with temporary ZYMAIL_HOME. list/show/validate never create a DB/config or access Coremail; init only creates a package; errors and invalid arguments return one JSON document with nonzero exit; actual local_write true only after successful init.

```js
const result = runCli(['template','list','--agent-json']);
assert.equal(result.status, 0);
assert.equal(JSON.parse(result.stdout).side_effects.remote_write, false);
```

- [ ] Run `node --test test/email-templates-cli.test.js`, confirm RED.
- [ ] Support `template validate [id]` for packages and `template validate <id> --input <request.json>` for final draft html/mode from existing send-request-v1. Reuse `normalizeSendRequest` from src/security/approval-token.js to resolve body/html and reply aliases/mode consistently; never call approval issuance or Coremail. Bound regular file input to 1 MiB; reject symlinks, malformed JSON, missing content, unknown modes and unrecognized CLI arguments. Never echo to/cc/bcc/body or send the request. Validate-all aggregates invalid profiles without terminating the listing early.
- [ ] Metadata: script email-templates.js; group data; capability READ_LOCAL/WRITE_LOCAL; existing command-input-v1 and command-result-v1; template execution sets localWrite only for successful init, no remote flags. Generate command reference with `node scripts/generate-command-reference.js`.
- [ ] Run focused CLI/catalog tests and generated reference check, commit Task 4.

## Task 5: Agent guidance, compatibility and acceptance

**Files:** Modify `skill/SKILL.md`, `skill/references/send-and-reply.md`, `docs/USER_GUIDE.md`, `docs/DEVELOPMENT.md`, `CHANGELOG.md`; add focused template workflow contract test only if existing Skill checks need coverage. No release bump.

**Consumes:** verified CLI. **Produces:** documented template workflow and acceptance evidence.

- [ ] Explain template discovery → show → semantic outline → final html with blocks → template validate --input → unchanged send preview → exact approved request. A validation pass never authorizes sending.
- [ ] Document init create-only behavior, JSON-subset style.yaml, paths under ZYMAIL_HOME, per-file fallback, corruption errors, media limitations and reply signature warning. Do not require template installation for legacy send requests; invalid templates can be abandoned for ordinary HTML writing with its existing validation.
- [ ] Run `node scripts/generate-command-reference.js --check`, `npm run validate:skill`, existing send preview/approval/thread tests and template tests.
- [ ] Run `npm run verify` once on final code, examine each gate's result and any skipped runtime checks. Resolve failures before marking A complete.
- [ ] Main Agent updates execution ledger with exact commit/test evidence after independent spec and quality review. No external publish, real send, service restart or user data migration.
