# Release Domain Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove obsolete public/private release terminology and duplicate artifact rules while preserving the six-artifact release contract and runtime policy behavior.

**Architecture:** Make `src/release/artifacts.js` the single release contract for artifact names, managed-file detection, directory boundaries, manifests, and checksums. Build, verification, CI, tests, and docs consume that contract; installer policy discovery remains outside this refactor.

**Tech Stack:** Node.js ESM, Node test runner, PowerShell bootstrap, Make, GitHub Actions, `fflate`, tar archives.

**Spec:** `docs/specs/design/2026-09-01-release-domain-cleanup-design.md`

## Global Constraints

- The current release output is exactly six files directly under `dist/`.
- The build removes only known release artifacts and an empty legacy `dist/public/` generated directory; it does not recursively clear `dist/`.
- Runtime policy discovery, upgrade, rollback, credentials, and mail behavior are out of scope.
- No installer probe for `dist/public` remains; supported user versions are below 1.7.x and current releases use only the `dist/` root.
- Historical design documents are retained and are not rewritten.

---

### Task 1: Establish the neutral release artifact contract

**Files:**
- Move: `src/release/public-artifacts.js` → `src/release/artifacts.js`
- Modify: `src/release/artifacts.js`
- Test: `test/release-workflow.test.js`

**Interfaces:**
- Produces `releaseArtifactFileNames({ name, version })`, `isReleaseArtifactFile(name, packageName)`, `assertReleaseDirectory({ distDir, name, version })`, and `releaseArtifactFilePaths(options)`.
- `assertReleaseDirectory` retains the existing manifest, checksum, regular-file, path-safety, and sensitive-content checks.

- [ ] **Step 1: Write the failing contract test**

Change the release workflow test to import `../src/release/artifacts.js` and call the four neutral function names. Keep the expected six filenames unchanged and assert that `isReleaseArtifactFile("zymail-1.8.4.tgz", "zymail")` is true while `isReleaseArtifactFile("private-policy.zip", "zymail")` is false.

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
node --test test/release-workflow.test.js
```

Expected result: FAIL because `src/release/artifacts.js` and the neutral exports do not exist yet.

- [ ] **Step 3: Move and minimally rename the implementation**

Move the module, rename the four exports, and update internal calls. Implement the managed-file predicate in the same module using the existing allowed names:

```js
export function isReleaseArtifactFile(name, packageName) {
  if (name === "release-manifest.json" || name === "SHA256SUMS") return true;
  const escapedName = String(packageName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const version = "\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?";
  return new RegExp(`^${escapedName}-${version}(?:\\.tgz|-macos-linux\\.tar\\.gz|-windows\\.zip|-source\\.tar\\.gz)$`).test(name);
}
```

Use `isReleaseArtifactFile` only as a name predicate; filesystem cleanup remains in the build script.

- [ ] **Step 4: Run the focused test and verify it passes**

Run:

```bash
node --test test/release-workflow.test.js
```

Expected result: all release workflow tests pass.

- [ ] **Step 5: Commit the contract rename**

```bash
git add -A src/release test/release-workflow.test.js
git commit -m "refactor: neutralize release artifact contract"
```

### Task 2: Remove duplicated artifact matching from the builder

**Files:**
- Modify: `scripts/build-release.js`
- Test: `test/release-package.test.js`

**Interfaces:**
- Consumes `isReleaseArtifactFile` from `src/release/artifacts.js`.
- Produces the same `buildRelease()` result paths, with `distDir` pointing to the release root.

- [ ] **Step 1: Write the failing duplication guard**

Add a source-level assertion to `test/release-package.test.js` that reads `scripts/build-release.js` and rejects an inline `managedPublicArtifact` function while requiring an import of `isReleaseArtifactFile`. Keep the existing stale-artifact test and root-directory assertion.

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
node --test test/release-package.test.js
```

Expected result: FAIL because the builder still defines `managedPublicArtifact` locally and imports the old module.

- [ ] **Step 3: Use the canonical predicate in the builder**

Import `assertReleaseDirectory` and `isReleaseArtifactFile`, remove the local regex function, rename cleanup helpers to `cleanManagedReleaseArtifacts` and `cleanLegacyReleaseDirectory`, and preserve this behavior:

```js
function cleanManagedReleaseArtifacts(root, packageName) {
  for (const file of readdirSync(root)) {
    if (isReleaseArtifactFile(file, packageName)) rmSync(join(root, file), { recursive: true, force: true });
  }
}
```

The legacy directory is removed only when every entry is a managed release artifact and the directory becomes empty.

- [ ] **Step 4: Run the focused test and verify it passes**

Run:

```bash
node --test test/release-package.test.js
```

Expected result: both release package tests pass, including stale-file removal and absence of `outputDir/public`.

- [ ] **Step 5: Commit the builder refactor**

```bash
git add scripts/build-release.js test/release-package.test.js
git commit -m "refactor: centralize release artifact matching"
```

### Task 3: Rename the standalone release verifier and update consumers

**Files:**
- Move: `scripts/public-release.js` → `scripts/verify-release-artifacts.js`
- Modify: `scripts/verify-release-artifacts.js`, `scripts/verify-release.js`, `scripts/build-release.js`, `.github/workflows/ci.yml`
- Test: `test/release-workflow.test.js`

**Interfaces:**
- The standalone command remains `--dist`, `--json`, and `--list`; only the script filename and success wording become neutral.
- CI artifact name changes from `public-release` to `release-artifacts`; upload and download still use the six files under `dist/`.

- [ ] **Step 1: Write the failing consumer assertions**

Update `test/release-workflow.test.js` to require `scripts/verify-release-artifacts.js`, `release-artifacts`, and the neutral `assertReleaseDirectory` import. Assert the old script path and `public-release` CI artifact name are absent from current release files.

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
node --test test/release-workflow.test.js
```

Expected result: FAIL because current consumers still reference the old script/module/name.

- [ ] **Step 3: Rename and update all release consumers**

Move the script, update its import and output string, update the build source allowlist, update `scripts/verify-release.js`, and update both CI jobs. Remove the obsolete `resolve(ROOT, "dist", "public")` policy root and the equivalent Windows package candidate; supported users are below 1.7.x, so these paths are no longer compatibility requirements.

- [ ] **Step 4: Run the focused test and verify it passes**

Run:

```bash
node --test test/release-workflow.test.js test/release-package.test.js
```

Expected result: all release tests pass and no current release consumer uses the old public naming.

- [ ] **Step 5: Commit the consumer migration**

```bash
git add -A .github/workflows/ci.yml scripts test/release-workflow.test.js
git commit -m "refactor: rename release verification entrypoint"
```

### Task 4: Align Makefile and release documentation

**Files:**
- Modify: `Makefile`, `docs/DEVELOPMENT.md`
- Test: `test/install-bootstrap.test.js`, `test/install-docs.test.js`

**Interfaces:**
- `make dist`, `make install-cli`, and `make setup` continue to resolve the npm package at `dist/zymail-<version>.tgz`.
- Documentation describes `dist/` as the current release directory and does not change historical plan files.

- [ ] **Step 1: Write the failing text assertions**

Extend the existing installer/bootstrap and documentation tests to reject `PUBLIC_DIST_DIR`, `dist/public` in current development guidance, and `public-release` while requiring `RELEASE_DIST_DIR` and `dist/`.

- [ ] **Step 2: Run the focused tests and verify they fail**

Run:

```bash
node --test test/install-bootstrap.test.js test/install-docs.test.js
```

Expected result: FAIL against any remaining current Makefile or documentation references.

- [ ] **Step 3: Update current release documentation and variables**

Use `RELEASE_DIST_DIR := $(DIST_DIR)` in `Makefile`, keep the tarball target under `dist/`, and update current development release tables and commands to the root directory. Leave historical design documents unchanged.

- [ ] **Step 4: Run the focused tests and verify they pass**

Run:

```bash
node --test test/install-bootstrap.test.js test/install-docs.test.js
```

Expected result: all focused installer/documentation tests pass.

- [ ] **Step 5: Commit the terminology cleanup**

```bash
git add Makefile docs/DEVELOPMENT.md test/install-bootstrap.test.js test/install-docs.test.js
git commit -m "docs: align release directory terminology"
```

### Task 5: Run complete release verification

**Files:**
- Modify: none unless a verification failure identifies a required test correction

- [ ] **Step 1: Check current release references**

Run:

```bash
rg -n "dist/public|PUBLIC_DIST_DIR|publicRelease|public-release|public-artifacts|scripts/public-release" scripts src/release Makefile .github/workflows test docs/DEVELOPMENT.md package.json
```

Expected result: no matches in current release/build/CI/test/documentation files or installer package probes; historical design documents may retain the old terminology.

- [ ] **Step 2: Run the complete test suite**

```bash
npm test
```

Expected result: Node and WebUI suites report zero failures.

- [ ] **Step 3: Build and verify the real internal release**

```bash
make dist
node scripts/verify-release.js
```

Expected result: `dist/` contains exactly the six release files, no `dist/public/` directory remains, and verification reports `internal_config: embedded-profile-policy-ready`.

- [ ] **Step 4: Verify archive contents without exposing sensitive values**

Check only filenames:

```bash
tar -tzf dist/zymail-<version>-macos-linux.tar.gz | rg 'policies/(product-profile|recipient-policy)\.json'
unzip -l dist/zymail-<version>-windows.zip | rg 'policies/(product-profile|recipient-policy)\.json'
```

Expected result: both user bundles contain the two embedded policy filenames; no policy values are printed.

- [ ] **Step 5: Review and commit the final integration**

```bash
git diff --check
git status --short --branch
git log --oneline --decorate -6
```

Expected result: clean worktree after the task commits, current `main` remains unpushed, and the existing `v1.9.8` tag is unchanged.
