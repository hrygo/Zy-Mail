# Today token experience implementation plan

**Goal:** Implement the approved Today UX with the existing system design tokens.

**Architecture:** Keep the existing focus API and protected mutation contracts. Load today and review independently into a wide, stable list; tracking is a secondary view. Open details only on selection and reuse MailDetail/ThreadDetail in place. Preserve readable stale content on errors.

**Spec:** User-approved design in this task: wide list, on-demand details, action-first rows, accurate empty states, progressive disclosure, existing design tokens.

**Tech Stack:** React, TypeScript, CSS custom properties, Vitest.

## Constraints

- Reuse index.css and styles/tokens.css colors, typography, spacing, radii, shadows, controls and focus ring; no additional palette or dependencies.
- No mail delivery, database migration, classification change, production service restart or external mutation during verification.
- Preserve versioned mutations and distinguish local undo from external task synchronization.

## Tasks

- [x] Replace legacy-layout tests with behavioral tests: simultaneous today/review, no automatic selection, stable failure/retry, paging, protected completion, in-place reading.
- [x] Replace Today orchestration with independently paginated feeds and explicit detail state; use request generations to ignore obsolete responses.
- [x] Restyle work rows and details using semantic tokens; move maintenance into disclosure, preserve per-action operations and add reversible local disposition feedback.
- [x] Verify focused and full WebUI tests, TypeScript and build. Visually inspect empty, populated and narrow layouts using synthetic data for mutations.

Validation commands: `npm run webui:test -- webui/src/components/TodayPanel.test.tsx webui/src/components/TodayWorkList.test.tsx webui/src/components/TodayWorkDetail.test.tsx`, `npm run webui:test`, `npx tsc --noEmit -p tsconfig.json`, `npm run webui:build`.

## Verification — 2026-09-08

- WebUI: 37 files / 276 tests passed. Production WebUI TypeScript compilation passed with test files excluded.
- Whole-repository TypeScript still reports two errors in unchanged test files: ThreadDetail.test.tsx:124 and workspace/api.test.ts:64.
- Vite build passed (existing-size warning: main bundle approximately 506 kB).
- Browser: empty, three-item, 25-item pagination, 390px list/detail, embedded sanitized mail body and synthetic completion/undo checked; no preview console errors.
- Shared-token references checked; no private palette literals in today.css.
- Temporary synthetic fixtures moved outside the repository; development preview stopped. Installed background service was not restarted or replaced.
