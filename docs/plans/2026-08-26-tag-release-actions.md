# Tag Release GitHub Actions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a matching `v<package.version>` tag build, verify, package, and publish all Zy-Mail release artifacts as an idempotent GitHub Release.

**Architecture:** Keep normal CI read-only and add a dedicated tag-only release workflow. The workflow validates the tag against `package.json`, runs the existing verification and release acceptance gates, builds the existing four release artifacts plus checksums, stores a short-lived Actions artifact, downloads that exact artifact for Windows smoke validation, and only then uses the publisher job's scoped `GITHUB_TOKEN` to create or update the release.

**Tech Stack:** GitHub Actions, Ubuntu runner, Node.js 24 LTS, npm, existing `scripts/build-release.js`, existing `scripts/verify-release.js`, GitHub CLI (`gh`).

**Spec:** `.github/workflows/ci.yml`, `scripts/build-release.js`, and the tag-release requirements in the user request.

## Global Constraints

- The release tag must exactly equal `v<package.json.version>` and use a valid SemVer version.
- Release jobs must not read credentials, mailbox data, or repository secrets other than the ephemeral `GITHUB_TOKEN` needed to publish the Release.
- Only the dedicated release workflow may request `contents: write`; ordinary CI remains `contents: read`.
- Release assets must come from the verified `dist/` output and include `SHA256SUMS` and `release-manifest.json`.
- Re-running the same tag must not create a duplicate Release or duplicate assets.
- Do not add a dependency when existing Node.js, npm, GitHub CLI, and repository scripts are sufficient.
- Preserve unrelated pre-existing worktree changes and do not commit or push from the agent session.

---

### Task 1: Add tag validation and workflow contract tests

**Files:**
- Create: `scripts/check-release-tag.js`
- Create: `test/release-tag.test.js`
- Modify: `test/install-bootstrap.test.js` or a dedicated workflow contract test

**Interfaces:**
- Produces `validateReleaseTag({ tag, packageVersion })` for direct tests and a CLI that accepts an optional tag argument or `GITHUB_REF_NAME`.

- [ ] Write tests for matching stable tags, matching prerelease tags, mismatched versions, malformed tags, and missing tags.
- [ ] Write static contract tests for release-only write permission, tag trigger, validation gate, release verification, artifact upload, and `gh release` usage without `secrets.`.
- [ ] Run the focused tests and confirm they fail before implementation.

### Task 2: Implement tag validation and release workflow

**Files:**
- Modify: `scripts/check-release-tag.js`
- Create: `.github/workflows/release.yml`

**Interfaces:**
- `check-release-tag.js` emits a small JSON success record and exits nonzero with a stable diagnostic on mismatch.
- `release.yml` runs on `push.tags: ['v*']`, validates, runs `npm run verify`, `npm audit --omit=dev --audit-level=high`, `npm run release:build -- --skip-verify`, and `npm run release:verify`; a dependent Windows matrix validates the same artifact before publication.

- [ ] Implement the minimal tag/version validator.
- [ ] Add the dedicated release workflow with least-privilege permissions, non-canceling per-tag concurrency, and a Windows smoke gate before publication.
- [ ] Upload the complete `dist/*` set as a short-retention Actions artifact.
- [ ] Create or update the matching Release through `gh release create` / `gh release upload --clobber`, with generated notes only on first creation.
- [ ] Run the focused tests and confirm they pass.

### Task 3: Document and verify the release contract

**Files:**
- Modify: `docs/DEVELOPMENT.md`
- Modify: `README.md` if the release workflow needs a user-facing entry

- [ ] Document version bump → verification → `git tag vX.Y.Z` → push flow and rerun behavior.
- [ ] Document that tag/version mismatch fails before publication and that local macOS cannot replace the Windows runner acceptance.
- [ ] Run `npm run verify`, release-package tests, release verification, dependency audit, and `git diff --check`.
- [ ] Review the final diff and report that the remote tag workflow itself still needs a real GitHub tag event to execute.
