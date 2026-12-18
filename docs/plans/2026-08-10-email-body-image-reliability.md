# Email Body Image Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ensure Coremail inline images are downloaded during patrol, manual inbox sync, and daily fetch, normalized as safe local images, and rendered by the WebUI.

**Architecture:** Keep WebUI GET routes local-only, but make every API acquisition path call the shared explicit image downloader after email and attachment metadata are persisted. Make the downloader content-sniff the bounded response so Coremail's `application/octet-stream` header cannot hide a valid PNG, then persist canonical MIME, filename extension, size, and local path. Make local preview classification trust a verified image signature for extensionless/unknown-MIME cached files.

**Tech Stack:** Node.js ESM, `node:test`, built-in `fetch`, SQLite, Fastify WebUI.

## Global Constraints

- Preserve the WebUI local-only GET boundary; page rendering must never trigger a remote Coremail request.
- Keep Coremail URL validation, redirect blocking, response-size limit, timeout, and content sniffing.
- Use the Coremail remote part ID in `attachments.remote_id`; never substitute the local SQLite row ID.
- Do not clear existing attachment metadata when a later capture has empty values.
- Preserve unrelated uncommitted frontend changes.

### Task 1: Regression tests for MIME normalization and acquisition coverage

**Files:**
- Modify: `test/webui-image-proxy.test.js`
- Modify: `test/webui-attachments.test.js`

**Interfaces:**
- `downloadCoremailImage()` accepts a bounded binary response whose declared type is `application/octet-stream` when the bytes sniff as a supported image.
- `downloadImagesForEmail()` downloads a Coremail URL in `html_body` and persists a local preview row.

- [x] **Step 1: Write the failing tests**

  Add one test for an `application/octet-stream` response containing a PNG and one test that exercises `downloadImagesForEmail()` with an HTML Coremail image URL. Assert the persisted row has `image/png`, a `.png` filename, a local path, and the expected byte size.

- [x] **Step 2: Run the focused tests to verify they fail**

  Run: `rtk node --test --experimental-test-module-mocks test/webui-image-proxy.test.js test/webui-attachments.test.js`

  Expected: the new octet-stream test fails with `IMAGE_NOT_IMAGE`, and the acquisition test fails to produce a cached image.

### Task 2: Fix the shared downloader and local preview classification

**Files:**
- Modify: `src/webui/services/image-proxy.js:251-309`
- Modify: `src/webui/services/attachment-reader.js:80-86`

**Interfaces:**
- The downloader reads the response body before final MIME validation when the server declares generic binary content, then persists the sniffed image MIME.
- Local preview classification recognizes a valid image signature even when the stored filename has no extension and MIME is `application/octet-stream`.

- [x] **Step 1: Implement the minimal content-sniffing fix**

  Allow generic binary or missing response MIME through the bounded body reader, reject explicitly textual/non-image declarations early, and accept the response when `sniffImageMime(buffer)` returns a supported image. Keep strict declared-vs-sniffed matching for explicit `image/*` declarations. Update `effectivePreviewKind()` to sniff unknown-MIME/extensionless local files before returning `none`.

- [x] **Step 2: Run the focused tests to verify they pass**

  Run: `rtk node --test --experimental-test-module-mocks test/webui-image-proxy.test.js test/webui-attachments.test.js`

  Expected: all focused tests pass.

### Task 3: Connect image acquisition to all API mail-download paths

**Files:**
- Modify: `scripts/pipeline/fetch-unread.js:169-179`
- Modify: `scripts/pipeline/mail-patrol.js:370-373`

**Interfaces:**
- Both pipelines call `downloadImagesForEmail(db, emailId, session)` only after the email and attachment metadata transaction commits.
- Image failures remain per-image warnings and do not discard an otherwise successfully fetched email.

- [x] **Step 1: Add the shared downloader calls**

  Import the helper, collect persisted email IDs, and invoke it with the already initialized `ApiSession`. Log downloaded counts without changing unread/read or patrol notification semantics.

- [x] **Step 2: Add/extend source-level regression coverage**

  Assert the shared acquisition helper is used by both pipeline paths through the existing pipeline test harness or a narrow static contract test if the scripts cannot be imported without executing their CLI main function.

- [x] **Step 3: Run the focused and full tests**

  Run: `rtk npm run webui:test` and `rtk npm test`

  Expected: all existing tests and the new image regression tests pass.

### Task 4: Repair existing cached metadata and verify rendered delivery

**Files:**
- Modify: `scripts/pipeline/backfill-images.js` only if its result reporting or selector handling needs correction.

**Interfaces:**
- The repaired explicit backfill can repair email `7048` and any existing extensionless/`application/octet-stream` inline rows.

- [x] **Step 1: Run the bounded backfill for email 7048**

  Run: `rtk node scripts/pipeline/backfill-images.js --id 7048`

- [x] **Step 2: Verify database and file state**

  Confirm the row for Coremail part `2` has `mime_type=image/png`, a `.png` filename, a local `parsed_path`, and a valid PNG signature.

- [x] **Step 3: Verify the WebUI image route**

  Request `/api/emails/7048/attachments/2/image` and the rewritten `/api/proxy/image` URL. Confirm HTTP 200, `content-type: image/png`, and PNG bytes.

- [x] **Step 4: Build and deploy the corrected source**

  Run: `rtk npm run webui:build` followed by the project setup/deployment command required by the existing service installation.

- [x] **Step 5: Recheck the installed service**

  Confirm `/api/health`, the running WebUI service, and the rendered email image after deployment.
