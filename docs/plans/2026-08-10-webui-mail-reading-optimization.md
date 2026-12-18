# WebUI Mail Reading Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make per-mail browsing the default for new users, compress the mode switch, and add lazy rich-text reading to the thread timeline without duplicating the per-mail analysis action.

**Architecture:** Keep the existing `/api/threads` and `/api/emails/:id` contracts. The thread timeline receives an injectable lazy detail loader and renders a sanitized inline email body component after the user expands a message; the existing per-mail iframe renderer remains unchanged. Mailbox controls and App only change presentation and default-state behavior.

**Tech Stack:** React 19, TypeScript, Vitest/jsdom, Vite, existing `sanitizeEmailHtml` and `ImageLightbox`.

## Global Constraints

- Preserve valid `localStorage.zymail_list_mode` values; only the no-value/invalid fallback changes to `mail`.
- Keep `/api/threads` lightweight and load full HTML only through `/api/emails/:id` after expansion.
- Do not allow external passive resources; all rendered session HTML passes through `sanitizeEmailHtml`.
- Keep the WebUI read-first and do not change mail state, attachment extraction, or Agent prompt business rules.
- Use TDD: each behavior starts with a failing focused test, then the smallest implementation.

### Task 1: Compact mode switch and per-mail default

**Files:**
- Modify: `webui/src/App.tsx`
- Modify: `webui/src/components/MailboxListPanel.tsx`
- Modify: `webui/src/index.css`
- Test: `webui/src/App.test.tsx`
- Test: `webui/src/components/MailboxListPanel.test.tsx`

- [ ] Update tests to assert invalid/missing storage falls back to `/api/emails`, while stored `thread` still wins, and assert the switch remains an accessible two-radio group.
- [ ] Run the focused App and MailboxListPanel tests and observe the expected failures.
- [ ] Change `initialListMode()` fallback to `mail`; move the switch into the mailbox title row with a sliding thumb and preserve callbacks/labels.
- [ ] Add CSS for the compact inline switch, focus state, reduced motion, and mobile touch target without giving it a standalone header row.
- [ ] Run the focused tests and inspect the rendered class structure.

### Task 2: Lazy rich body in the thread timeline

**Files:**
- Create: `webui/src/components/RichEmailBody.tsx`
- Create: `webui/src/components/RichEmailBody.test.tsx`
- Modify: `webui/src/components/ThreadTimeline.tsx`
- Modify: `webui/src/components/ThreadTimeline.test.tsx`
- Modify: `webui/src/components/ThreadDetail.tsx`
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/types.ts`
- Modify: `webui/src/index.css`

- [ ] Add failing tests for sanitized rich HTML, same-origin image preview, plain-text fallback, lazy load on expansion, loading/error/retry feedback, and stale response isolation.
- [ ] Run the focused component tests and confirm they fail for missing rich-body/lazy-loader behavior.
- [ ] Implement `RichEmailBody` with sanitized inline HTML, readable email-specific styles, same-origin image lightbox activation, and plain-text fallback.
- [ ] Add an optional `loadMailDetail(id, signal)` interface to `ThreadTimeline`; retain immediate thread text while details load, then replace it with `RichEmailBody` on success.
- [ ] Pass abort-aware loaders from `ThreadDetail` and the per-mail thread tab, seed the current per-mail detail where available, and abort/reset body requests when the thread changes.
- [ ] Add CSS for the correspondence body card, tables, quotes, media, loading/error states, and reduced-motion behavior.
- [ ] Run focused tests and verify quick thread changes cannot paint stale HTML.

### Task 3: Remove the duplicate per-mail analysis action

**Files:**
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/MailDetailAgentPrompts.test.tsx`

- [ ] Add a failing assertion that the loaded per-mail detail exposes exactly one visible comprehensive-action button and no body-toolbar “全面分析” duplicate, while contextual Agent actions remain available.
- [ ] Run the focused test and confirm the duplicate is present.
- [ ] Rename the title action to “全面分析”, remove the body-toolbar comprehensive action, and exclude the comprehensive option from the title dropdown so the primary action is unique.
- [ ] Run the focused prompt tests and confirm invalid locators still leave the detail usable.

### Task 4: Full verification

**Files:**
- Review all scoped diffs and generated design/plan documents.

- [ ] Run `npm run webui:test`.
- [ ] Run `npm run webui:build`.
- [ ] Run `git diff --check`.
- [ ] Review the final diff for unrelated changes, confirm existing saved mode behavior, and report any unverified browser-only visual details.
