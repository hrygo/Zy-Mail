# Attachment Analysis Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the duplicate all-attachment action for single-attachment emails and require every attachment analysis prompt to read the email body first.

**Architecture:** Keep the existing `MailDetail` and prompt-builder boundaries. `MailDetail` decides whether the aggregate action is useful from the attachment count; `agent-prompts.ts` owns the shared body-first analysis contract for both aggregate and single-attachment prompts.

**Tech Stack:** React 19, TypeScript, Vitest, Vite.

## Global Constraints

- Implement directly on `main` as explicitly requested.
- Preserve all unrelated staged and unstaged work.
- Show “分析全部附件” only when the current email has more than one attachment.
- Every attachment prompt must instruct the Agent to read the email body before the attachment and report supplementation, corroboration, conflicts, and action items.
- Do not copy email body or attachment content into the generated prompt.

---

### Task 1: Remove the redundant aggregate action for one attachment

**Files:**
- Modify: `webui/src/components/MailDetail.tsx:200-202,960-992`
- Test: `webui/src/components/MailDetailAgentPrompts.test.tsx:150-174`

**Interfaces:**
- Consumes: `MailDetailData.attachments: Attachment[]` and `buildAllAttachmentsAgentPrompt(data)`.
- Produces: attachment-tab UI with one per-attachment action for one attachment, and aggregate plus per-attachment actions for multiple attachments.

- [ ] **Step 1: Write the failing single-attachment UI test**

```tsx
test("shows only the exact attachment action when an email has one attachment", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ...detailResponse, attachments: [detailResponse.attachments[0]] }),
  } as Response);
  await renderMailDetail();
  await click(button("附件 (1)"));

  expect(buttons("分析全部附件")).toHaveLength(0);
  expect(buttons("分析此附件")).toHaveLength(1);
});
```

- [ ] **Step 2: Run the focused component test and verify RED**

Run: `npm run webui:test -- webui/src/components/MailDetailAgentPrompts.test.tsx`

Expected: FAIL because “分析全部附件” is still rendered for one attachment.

- [ ] **Step 3: Gate aggregate prompt construction and rendering on multiple attachments**

```tsx
const allAttachmentsPrompt = attachments.length > 1
  ? buildPromptSafely(() => buildAllAttachmentsAgentPrompt(data))
  : null;

{attachments.length > 1 && (
  // existing aggregate Agent prompt card
)}
```

- [ ] **Step 4: Run the focused component test and verify GREEN**

Run: `npm run webui:test -- webui/src/components/MailDetailAgentPrompts.test.tsx`

Expected: all tests in the file PASS.

### Task 2: Make every attachment prompt body-first

**Files:**
- Modify: `webui/src/agent-prompts.ts:116-162`
- Test: `webui/src/agent-prompts.test.ts:67-87`

**Interfaces:**
- Consumes: `buildAllAttachmentsAgentPrompt(data)` and `buildAttachmentAgentPrompt(data, attachment)`.
- Produces: both prompt strings with the same explicit body-first analysis contract.

- [ ] **Step 1: Write the failing prompt contract test**

```ts
test("requires every attachment analysis to read the email body first", () => {
  const prompts = [
    buildAllAttachmentsAgentPrompt(detail),
    buildAttachmentAgentPrompt(detail, detail.attachments![0]),
  ];

  for (const prompt of prompts) {
    expect(prompt).toContain("先阅读邮件正文，再读取附件");
    expect(prompt).toContain("补充、印证或冲突");
  }
});
```

- [ ] **Step 2: Run the focused prompt test and verify RED**

Run: `npm run webui:test -- webui/src/agent-prompts.test.ts`

Expected: FAIL because neither prompt contains the body-first instruction.

- [ ] **Step 3: Add one shared context instruction and use it in both prompt builders**

```ts
const ATTACHMENT_BODY_CONTEXT = [
  "先阅读邮件正文，再读取附件；不得脱离邮件语境单独判断附件。",
  "说明附件对正文的补充、印证或冲突，并据此提炼行动项。",
].join("\n");
```

Insert `ATTACHMENT_BODY_CONTEXT` after the `query show`/identity instructions in both attachment prompt outputs. Keep locators and safety constraints unchanged.

- [ ] **Step 4: Run the focused prompt test and verify GREEN**

Run: `npm run webui:test -- webui/src/agent-prompts.test.ts`

Expected: all tests in the file PASS.

### Task 3: Verify and commit the implementation

**Files:**
- Verify: `webui/src/components/MailDetail.tsx`
- Verify: `webui/src/components/MailDetailAgentPrompts.test.tsx`
- Verify: `webui/src/agent-prompts.ts`
- Verify: `webui/src/agent-prompts.test.ts`

**Interfaces:**
- Consumes: the two independently green behaviors from Tasks 1 and 2.
- Produces: a production-buildable WebUI change committed without unrelated workspace files.

- [ ] **Step 1: Run the full WebUI test suite**

Run: `npm run webui:test`

Expected: all WebUI test files PASS with zero failures.

- [ ] **Step 2: Run the production build**

Run: `npm run webui:build`

Expected: Vite exits with code 0 and writes the production bundle.

- [ ] **Step 3: Check the final diff and whitespace**

Run: `git diff --check`

Expected: no output and exit code 0. Review only the four implementation/test files plus this plan; do not stage unrelated files.

- [ ] **Step 4: Commit only the scoped files on `main`**

```bash
git add webui/src/components/MailDetail.tsx \
  webui/src/components/MailDetailAgentPrompts.test.tsx \
  webui/src/agent-prompts.ts \
  webui/src/agent-prompts.test.ts \
  docs/plans/2026-08-10-attachment-analysis-context.md
git commit --only -m "fix(webui): streamline attachment agent analysis" -- \
  webui/src/components/MailDetail.tsx \
  webui/src/components/MailDetailAgentPrompts.test.tsx \
  webui/src/agent-prompts.ts \
  webui/src/agent-prompts.test.ts \
  docs/plans/2026-08-10-attachment-analysis-context.md
```

