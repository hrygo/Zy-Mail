# Threaded reply sending

> **For agent execution:** keep the implementation bounded to the files and verification steps below.

**Goal:** Make email sending distinguish ordinary new mail from replies. A reply must initialize a Coremail reply compose context from the original message, preserve Coremail's signature and `blockquote.ReferenceQuote`, and complete a readback/线程/local-persistence verification loop; a direct send keeps the existing new-compose path.

> **后续完整性说明（2026-08-12）**：本计划已验证 `replyTo` 触发了 Coremail 服务端线程头，但原设计只保存 compose ID，未覆盖初始化正文引用、发送后回读验证、服务器线程展开和多级本地 `thread_id` 收敛。后续完整修复以 [2026-08-12-reply-quote-and-thread-integrity-repair.md](2026-08-12-reply-quote-and-thread-integrity-repair.md) 为准。

**Design:** Add an optional `replyTo` Coremail `api_mid` to `ApiSession.sendMail()` and a matching `--reply-to` / JSON field in the CLI. When present, call Coremail `/XT5/jsp/mail.jsp?func=getInitCompose` with `ctype=reply` and the original `mid` in the form body; use the returned compose ID for the existing `compose.jsp` delivery. When absent, retain `mbox:compose` and do not add reply metadata.

**Files:** `src/auth/api-session.js`, `scripts/pipeline/send-mail.js`, `bin/zy-mail.js`, `test/api-session-send.test.js`, `test/send-mail-cli.test.js`, `skill/references/write-email.md`, `skill/SKILL.md`, `AGENTS.md`, `docs/USER_GUIDE.md`, `docs/PRODUCT_GUIDE.md`.

## Tasks

1. **Add regression tests for both send paths**
   - Test that an ordinary send allocates through `mbox:compose` and delivers normally.
   - Test that a reply uses `getInitCompose` with `ctype=reply` and the supplied original Coremail `api_mid`, without calling the ordinary compose initializer.
   - Test that an empty reply target is rejected.
   - Run the focused test first and confirm it fails because `replyTo` is not implemented.

2. **Implement the Coremail reply compose path**
   - Extend `ApiSession.sendMail()` with optional `replyTo` validation.
   - Put `func=getInitCompose` in the JSP URL query and keep `ctype`, `mid`, and `returnInfo` in the form body, matching XT5's `wmCall` transport contract.
   - Recover once from HTTP auth statuses, a confirmed followed-login HTML response, or a JSON auth failure, rebuilding URL, cookies, and referer from the refreshed session.
   - Share that recovery contract with direct compose initialization, reply initialization, attachment upload, and delivery; surface unrelated HTML server/proxy failures without launching authentication.
   - Keep the delivery payload and attachment handling shared between direct and reply sends.
   - Rebuild the delivery URL after a refreshed session instead of reusing the stale SID.
   - Report a missing reply compose ID distinctly from a server failure code.
   - Preserve the current direct-send behavior when `replyTo` is omitted.

3. **Expose the rule through the CLI**
   - Parse `--reply-to` and JSON `replyTo` / `reply_to`.
   - Show the reply target in the draft preview and pass it to `ApiSession.sendMail()`.
   - Reject unknown options and missing option values before preview or delivery.
   - Reject JSON/individual-content option mixing, unknown JSON fields, reply alias conflicts, and explicit empty/`null` reply targets so reply intent cannot degrade into direct send.
   - Normalize optional JSON recipient and attachment arrays so omitted `cc` / `bcc` fields cannot crash preview.
   - Show To, CC, BCC, reply target, subject, attachments, and the complete body in the no-send approval preview.
   - Keep recipient, subject, body, approval, and protected-recipient safeguards intact.
   - Update `zy-mail send` help text.

4. **Align operational documentation and installed skill**
   - Document that `replyTo` is the original Coremail `api_mid`, not a local database ID or a subject prefix.
   - Document that direct sends omit `replyTo` and do not need threading.
   - Describe the generated reply as a new outgoing message that references the original through server-managed `In-Reply-To` / `References`; do not claim it inherits the original RFC `Message-ID`.
   - Update the user and product guides as well as the agent-facing rule.
   - Run `make install-skill` to synchronize the maintained skill copy.

5. **Verify the completed change**
   - Run focused API and CLI tests, including request-level URL/body assertions, direct/reply auth-retry cases, persistent-auth failure, non-auth HTML errors, explicit null, mixed modes, and complete preview, then run the full Node test suite.
   - Run static checks/build checks relevant to the touched code.
   - Build the release tarball, install the global CLI from that tarball, and verify the active `zy-mail` help, reply preview, JSON preview, and strict-option failure without sending mail.
   - Do not perform a live send without a separate explicit approval that states recipient, subject, body, and attachments.
   - Review the final diff and confirm pre-existing WebUI changes remain untouched.
