# WebUI Local Files User Experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Reorder and rename the WebUI local file roots from the user's perspective, make `邮件附件` the first and default tab, and clarify preview/download states without expanding filesystem access.

**Architecture:** Keep the existing logical root IDs and GET-only file API. Add user-facing descriptions and Chinese error messages to the root metadata, then let the existing `FilesPanel` render the ordered roots, descriptions, status badges, and clearer empty/error states.

**Tech Stack:** Node.js ESM, Fastify, React 19, TypeScript, Vite, Vitest, Node native test runner.

**Spec:** `docs/specs/design/2026-08-07-local-mail-webui-design.md`

## Global Constraints

- WebUI remains a local single-user workspace bound only to `127.0.0.1`.
- The file workspace remains read-only; no edit, delete, upload, rename, arbitrary command, or arbitrary filesystem path support.
- Preserve the existing logical root IDs and path-containment checks.
- Preview text remains limited to 2 MiB; unsupported formats remain download-only.
- Do not expose absolute filesystem paths, session values, cookies, passwords, or environment dumps.
- Use the repository's Node native tests, Vitest WebUI tests, and Vite production build for verification.

---

### Task 1: Lock the user-facing root order and metadata

**Files:**
- Modify: `test/webui-file-routes.test.js`
- Modify: `test/webui-files.test.js`
- Modify: `webui/src/components/FilesPanel.test.tsx`

**Interfaces:**
- `DEFAULT_FILE_ROOTS` exposes the ordered labels and descriptions while keeping IDs unchanged.
- `FilesPanel` opens the first available root returned by `/api/files/roots`.

- [x] **Step 1: Write failing backend assertions** for `邮件附件` first, followed by `最新邮件笔记` and `历史邮件笔记`, including user-facing descriptions.
- [x] **Step 2: Write a failing FilesPanel test** asserting the ordered tabs, default attachment selection, descriptions, and `仅支持下载` status for an unsupported file.
- [x] **Step 3: Run focused tests** with `node --test test/webui-file-routes.test.js test/webui-files.test.js` and `npm run webui:test -- FilesPanel.test.tsx`; the new assertions failed against the current labels/order before implementation.

### Task 2: Implement root metadata and safe user-facing errors

**Files:**
- Modify: `src/webui/routes/files.js`
- Modify: `src/webui/services/file-browser.js`
- Modify: `webui/src/types.ts`

**Interfaces:**
- `listRoots()` returns `{ id, label, description, available }`.
- File API errors keep their existing error codes/statuses but return Chinese messages suitable for the WebUI.

- [x] **Step 1: Add descriptions and reorder `DEFAULT_FILE_ROOTS`** without changing IDs or filesystem paths.
- [x] **Step 2: Preserve descriptions through `createFileBrowser().listRoots()`** and update `FileRoot` accordingly.
- [x] **Step 3: Translate only file-browser messages** while retaining stable error codes and path redaction behavior.
- [x] **Step 4: Run the focused Node tests** and confirm the root metadata and error assertions pass.

### Task 3: Optimize FilesPanel for the user's reading flow

**Files:**
- Modify: `webui/src/components/FilesPanel.tsx`
- Test: `webui/src/components/FilesPanel.test.tsx`

**Interfaces:**
- The first available API root is selected by default; with the new server order this is `attachment-parsed`.
- Root descriptions, preview/download badges, logical breadcrumbs, and actionable empty/error messages are rendered without showing local absolute paths.

- [x] **Step 1: Render root descriptions and an explicit active state** while retaining keyboard-disabled unavailable roots.
- [x] **Step 2: Add file-state labels** for `可预览`, `图片预览`, and `仅支持下载`.
- [x] **Step 3: Improve empty/error copy** with next-step guidance and keep existing copy/download behavior intact.
- [x] **Step 4: Run the FilesPanel test** and confirm the user-visible behaviors pass.

### Task 4: Synchronize user documentation

**Files:**
- Modify: `docs/USER_GUIDE.md`
- Modify: `docs/PRODUCT_GUIDE.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Documentation names the roots `邮件附件`, `最新邮件笔记`, and `历史邮件笔记` in that order.
- Documentation states that PDFs, Office files, ZIP, HTML, SVG, and unknown formats are download-only.

- [x] **Step 1: Update the user-facing WebUI descriptions** and remove the misleading old attachment-root wording.
- [x] **Step 2: Add a concise user-impact changelog entry** without changing the package version.
- [x] **Step 3: Search documentation and source** for stale user-facing root labels.

### Task 5: Full verification and handoff

**Files:**
- Verify: `src/webui/routes/files.js`, `src/webui/services/file-browser.js`, `webui/src/components/FilesPanel.tsx`, `webui/src/types.ts`, tests, and docs.

- [x] **Step 1: Run focused Node and WebUI tests.**
- [x] **Step 2: Run `npm test` and `npm run webui:test`.**
- [x] **Step 3: Run `npm run webui:build` and `git diff --check`.**
- [x] **Step 4: Review the diff for unchanged logical IDs, security boundaries, and no generated artifacts.**
- [x] **Step 5: Commit the atomic feature change with a descriptive message.**
