# Online Runtime Dependencies Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the default end-user release package install production dependencies from the user's configured npm registry instead of bundling `node_modules`.

**Architecture:** Keep the application package, prebuilt WebUI, installer, and production dependency declarations in the release artifact. During installation, the existing versioned runtime installer runs npm with `--omit=dev` and resolves dependencies online; Chromium remains a separate Playwright download. The source bundle and developer workflow continue to use the repository lockfile and full development dependencies.

**Tech Stack:** Node.js ESM, npm, npm pack, Node built-in test runner, POSIX shell, PowerShell.

**Spec:** `docs/specs/installation-experience.md` (especially sections 3.2, 6, 12, 14, and 16)

## Global Constraints

- Node.js minimum remains `>=22.16.0`; installers do not silently install or upgrade Node.
- Final user packages are online-install packages and respect the user's existing npm registry/proxy configuration.
- Runtime installation retains `--omit=dev` and does not run package lifecycle scripts.
- `playwright-core` remains a production dependency; the Chromium executable is prepared separately after package installation.
- Agent stdout, credentials, Session data, mailbox data, and user data remain unchanged and out of release artifacts.
- Existing unrelated worktree changes are preserved.
- Verify package contents, dependency resolution, CLI, WebUI health, and Chromium readiness before claiming completion.

---

### Task 1: Lock the online package contract with tests

**Files:**
- Modify: `test/release-package.test.js`
- Modify: `test/install-docs.test.js`

**Interfaces:**
- Consumes: generated npm package and release verifier source.
- Produces: tests proving the npm package has no bundled `node_modules`, retains declared production dependencies, and verifies an online install path.

- [ ] **Step 1: Change the release test expectation**

  Replace the assertion for `package/node_modules/fastify/package.json` with an assertion that no `package/node_modules/` entry exists, and read `package/package.json` from the tarball to assert the seven production dependencies remain declared.

- [ ] **Step 2: Add the online verifier contract assertion**

  Assert that `scripts/verify-release.js` sets `npm_config_offline` to `false` and continues to use an isolated npm cache.

- [ ] **Step 3: Run the focused tests and confirm RED**

  Run: `node --test test/release-package.test.js test/install-docs.test.js`

  Expected: the release test fails because the current package still bundles `node_modules`, and the verifier assertion fails because it currently forces npm offline.

### Task 2: Switch package metadata and lockfile to online dependencies

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: the seven existing production dependencies and their lockfile versions.
- Produces: a package manifest with exact production versions and no `bundleDependencies` declaration; a synchronized lockfile for development and CI.

- [ ] **Step 1: Remove dependency bundling and pin tested production versions**

  Remove `bundleDependencies` from `package.json` and set the production dependencies to the versions resolved by the current lockfile: `@fastify/static@10.1.3`, `fastify@5.11.2`, `fflate@0.8.2`, `mammoth@1.12.0`, `playwright-core@1.60.0`, `postal-mime@2.7.4`, and `read-excel-file@9.3.10`.

- [ ] **Step 2: Synchronize the lockfile**

  Run: `npm install --package-lock-only --ignore-scripts`

  Confirm the root package metadata no longer contains `bundleDependencies` and the resolved production package entries retain their integrity fields.

- [ ] **Step 3: Rebuild the package and rerun the focused release tests**

  Run: `node --test test/release-package.test.js test/install-docs.test.js`

  Expected: PASS, with the generated npm package containing application files and `webui/dist` but no `package/node_modules/` entries.

### Task 3: Make release acceptance exercise the networked install path

**Files:**
- Modify: `scripts/verify-release.js`

**Interfaces:**
- Consumes: the local npm package, the user's npm registry/proxy configuration, and an isolated temporary cache.
- Produces: release verification that installs the package online while disabling audit/fund side traffic and still checks CLI, SQLite, Skill, WebUI health, and rollback.

- [ ] **Step 1: Remove the forced offline setting**

  Set `npm_config_offline` to `"false"` in the verifier environment so a caller's offline npm setting cannot make the online release check pass accidentally.

- [ ] **Step 2: Bound unrelated npm network work**

  Set `npm_config_audit` and `npm_config_fund` to `"false"` for the isolated verifier; leave registry and proxy variables inherited from the caller.

- [ ] **Step 3: Run the real online release acceptance**

  Run: `node scripts/verify-release.js`

  Expected: the isolated installer resolves production dependencies from the configured registry, then reports `ok: true` with CLI, SQLite, Chromium, Skill, WebUI health, and rollback checks.

### Task 4: Align documentation and final gates

**Files:**
- Modify: `docs/DEVELOPMENT.md`
- Modify: `docs/INSTALL.md`
- Modify: `docs/QUICK_START.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: the online release/install contract.
- Produces: user and developer documentation that accurately describes network requirements, registry/proxy behavior, and separate Chromium download.

- [ ] **Step 1: Document the online dependency phase**

  State that the user bundle does not contain `node_modules`; the installer downloads production dependencies through the existing npm registry/proxy and separately prepares Chromium.

- [ ] **Step 2: Document recovery for registry failures**

  Point users to checking Node/npm, registry configuration, proxy connectivity, and rerunning the same installer; do not ask users to provide credentials in chat.

- [ ] **Step 3: Run all focused and repository verification gates**

  Run: `node --test test/install-*.test.js test/make-services.test.js test/release-package.test.js`

  Run: `npm run verify`

  Run: `make dist && node scripts/verify-release.js`

  Confirm the generated `.tgz` and platform bundles are materially smaller, checksums are regenerated, and no unrelated worktree changes are staged.
