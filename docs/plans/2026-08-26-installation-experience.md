# Installation Experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a resumable one-command installer for humans and a non-interactive JSON installer for agents, while eliminating false-success CLI/WebUI installation and making onboarding reliable on the first run.

**Architecture:** A shared Node installation layer owns state, paths, runtime installation, result codes, and health checks. `install.sh`, PowerShell, Make, and CLI commands become thin adapters. End-user bundles carry a prebuilt standard npm package; source builds retain the full developer verification toolchain.

**Tech Stack:** Node.js ESM (>=22.13), POSIX shell, PowerShell 5.1+, npm package tarballs, launchd/systemd/Task Scheduler, Node built-in test runner.

**Spec:** `docs/specs/installation-experience.md`

## Global Constraints

- Node.js minimum remains `>=22.13`; installers do not silently install or upgrade Node.
- No new runtime dependency is introduced for installation.
- Program files use a user-local, versioned root; `~/.zymail` remains the user-data root and is never removed by install/upgrade/rollback.
- Passwords, cookies, SID, tokens, and complete environment dumps never enter argv, JSON results, logs, or chat.
- Agent stdout is exactly one JSON object; human logs use stderr in JSON mode.
- Installation never fetches mail, changes read state, deploys Obsidian, sends Feishu, or sends email.
- Existing unrelated worktree changes are preserved.
- Each behavior change follows red-green TDD and is committed independently.

---

### Task 1: Shared install result, paths, and health primitives

**Files:**
- Create: `src/install/result.js`
- Create: `src/install/paths.js`
- Create: `src/install/health.js`
- Create: `test/install-primitives.test.js`

**Interfaces:**
- Produces: `EXIT_CODES`, `createInstallResult(input)`, `installPaths(options)`, `waitForWebuiHealth(options)`.
- Consumes: only Node standard library and injected `fetchImpl`/time functions for tests.

- [ ] **Step 1: Write failing primitive tests**

```js
test("installPaths uses XDG user-local layout", () => {
  assert.equal(installPaths({ home: "/home/u", xdgDataHome: "/data/u", platform: "linux" }).appRoot, "/data/u/zy-mail");
});

test("agent results expose stable exit codes without secrets", () => {
  const result = createInstallResult({ status: "needs_user_action", phase: "authentication" });
  assert.equal(result.exitCode, 10);
  assert.equal(JSON.stringify(result).includes("cookieString"), false);
});

test("health waits until status ok", async () => {
  const responses = [{ ok: false }, { ok: true, json: async () => ({ status: "ok" }) }];
  const result = await waitForWebuiHealth({ port: 12345, fetchImpl: async () => responses.shift(), sleep: async () => {}, timeoutMs: 1000 });
  assert.equal(result.ok, true);
});
```

- [ ] **Step 2: Run the test and confirm missing-module failure**

Run: `node --test test/install-primitives.test.js`
Expected: FAIL because `src/install/*` does not exist.

- [ ] **Step 3: Implement minimal primitives**

```js
export const EXIT_CODES = Object.freeze({ ready: 0, needs_user_action: 10, preflight_failed: 20, install_failed: 21, service_failed: 22, verify_failed: 23 });

export function createInstallResult({ status, phase, ...rest }) {
  return { schema_version: 1, status, phase, ...rest, exitCode: EXIT_CODES[status] ?? EXIT_CODES.verify_failed };
}
```

`installPaths()` returns `appRoot`, `versionsDir`, `currentLink`, `previousLink`, `wrapperPath`, and existing `ZYMAIL_HOME`. `waitForWebuiHealth()` polls `http://127.0.0.1:<port>/api/health` every 500ms for at most 20s and returns a structured result rather than throwing raw fetch errors.

- [ ] **Step 4: Run primitive tests**

Run: `node --test test/install-primitives.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/install test/install-primitives.test.js
git commit -m "feat(install): add shared status and health primitives"
```

### Task 2: Reloadable configuration and safe Agent configuration

**Files:**
- Modify: `src/config.js`
- Modify: `src/setup/config-writer.js`
- Modify: `bin/zy-mail.js`
- Create: `test/configure-cli.test.js`
- Modify: `test/doctor-onboard.test.js`

**Interfaces:**
- Produces: `reloadConfig()`, `configureFromObject(input)`, CLI `zy-mail configure --stdin-json`.
- Consumes: existing TOML template, `paths.config`, and current CLI dispatcher.

- [ ] **Step 1: Write tests proving first-run config is stale and secret fields are rejected**

```js
test("reloadConfig exposes config written during the same process", () => {
  configureFromObject({ name: "Test User", email: "test@example.com", webmail_url: "https://mail.example.com/" });
  reloadConfig();
  assert.equal(config.user.email, "test@example.com");
});

test("configure rejects password-like fields", () => {
  assert.throws(() => configureFromObject({ name: "T", email: "t@example.com", password: "x" }), /unsupported field/i);
});
```

- [ ] **Step 2: Run targeted tests and confirm failure**

Run: `node --test test/configure-cli.test.js test/doctor-onboard.test.js`
Expected: FAIL because reload/configure interfaces are absent.

- [ ] **Step 3: Implement reload and atomic configuration writes**

Change `const raw` to module-owned reloadable state. `reloadConfig()` reparses `paths.config`. `configureFromObject()` accepts exactly `name`, `email`, and `webmail_url`, validates email/HTTPS URL, writes a temporary file in the config directory, renames atomically, preserves unrelated sections, then reloads.

- [ ] **Step 4: Add CLI stdin dispatcher**

```js
case "configure": {
  if (!args.includes("--stdin-json")) throw new Error("configure requires --stdin-json");
  const input = JSON.parse(await readStdin());
  configureFromObject(input);
  console.log(JSON.stringify({ status: "configured" }));
  break;
}
```

- [ ] **Step 5: Run targeted tests**

Run: `node --test test/configure-cli.test.js test/doctor-onboard.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/config.js src/setup/config-writer.js bin/zy-mail.js test/configure-cli.test.js test/doctor-onboard.test.js
git commit -m "fix(onboard): reload first-run configuration safely"
```

### Task 3: Onboarding status contract and resilient login completion

**Files:**
- Modify: `src/onboard/index.js`
- Modify: `src/auth/login.js`
- Modify: `src/auth/browser-session.js`
- Modify: `bin/zy-mail.js`
- Modify: `test/doctor-onboard.test.js`
- Create: `test/login-state.test.js`

**Interfaces:**
- Produces: `getOnboardStatus()`, `zy-mail onboard --status --json`, navigation recovery helper, signal cleanup.
- Consumes: `reloadConfig()`, doctor checks, browser lock, existing login selectors.

- [ ] **Step 1: Write status and navigation recovery tests**

```js
test("onboard status distinguishes user action from failure", () => {
  const result = getOnboardStatus({ configuration: true, credentials: true, session: false });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "authentication");
});

test("navigation abort is accepted when SMS state is reached", async () => {
  const result = await recoverLoginNavigation(fakePage({ smsVisible: true }), new Error("net::ERR_ABORTED"));
  assert.equal(result.state, "two_factor");
});
```

- [ ] **Step 2: Run targeted tests and confirm failure**

Run: `node --test test/doctor-onboard.test.js test/login-state.test.js`
Expected: FAIL for absent interfaces.

- [ ] **Step 3: Implement onboarding state and JSON mode**

`--status --json` performs no prompts or writes. It returns `ready`, `needs_user_action`, or `failed` with the first incomplete phase. Interactive onboarding reloads config immediately after writing and checks status between steps.

- [ ] **Step 4: Implement login state recovery and signal cleanup**

After `waitForURL` abort/frame-detach, inspect current pages for authenticated URL, visible SMS form, or inbox selectors before failing. Do not click submit again. Register bounded SIGINT/SIGTERM handlers that close the context and release the application lock. Automatically accept 2FA completion when the SMS form disappears or inbox appears; terminal `done` remains fallback.

- [ ] **Step 5: Run targeted tests**

Run: `node --test test/doctor-onboard.test.js test/login-state.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/onboard src/auth/login.js src/auth/browser-session.js bin/zy-mail.js test/doctor-onboard.test.js test/login-state.test.js
git commit -m "fix(login): make onboarding resumable across 2FA transitions"
```

### Task 4: User-local versioned runtime installer

**Files:**
- Create: `src/install/runtime.js`
- Create: `src/install/wrapper.js`
- Create: `src/install/engine.js`
- Create: `scripts/install.js`
- Create: `test/install-runtime.test.js`
- Create: `test/install-engine.test.js`

**Interfaces:**
- Produces: `installRuntime(options)`, `activateVersion(options)`, `writeCliWrapper(options)`, `runInstall(options)`.
- Consumes: Task 1 paths/result primitives and injected command/file adapters for tests.

- [ ] **Step 1: Write runtime and rollback tests**

```js
test("runtime is activated only after CLI verification", async () => {
  const events = [];
  await installRuntime({ version: "1.5.4", packagePath: "/pkg.tgz", verifyCli: async () => true, events });
  assert.deepEqual(events.slice(-2), ["verified", "activated"]);
});

test("failed service verification restores previous", async () => {
  const result = await activateVersion({ next: "1.5.5", previous: "1.5.4", verifyService: async () => false });
  assert.equal(result.activeVersion, "1.5.4");
});
```

- [ ] **Step 2: Run tests and confirm failure**

Run: `node --test test/install-runtime.test.js test/install-engine.test.js`
Expected: FAIL because installer modules do not exist.

- [ ] **Step 3: Implement versioned install**

Install the standard npm `.tgz` under `<appRoot>/versions/<version>` using `npm install --prefix <versionDir> --omit=dev <packagePath>`. Verify `<versionDir>/node_modules/zymail/bin/zy-mail.js` with the current Node, then atomically update `current`; keep one `previous` target.

- [ ] **Step 4: Implement stable wrapper**

The wrapper invokes the verified absolute Node path and `<appRoot>/current/node_modules/zymail/bin/zy-mail.js`, forwards `"$@"`, and emits a repair instruction if either path is absent. Write to a temporary sibling, chmod 0755, then rename.

- [ ] **Step 5: Implement engine/CLI modes**

`scripts/install.js` accepts `--mode human|agent`, `--json`, `--no-open`, and `--package <path>`. Agent mode writes one JSON object to stdout and returns the specified exit code. Human mode formats the same result model.

- [ ] **Step 6: Run installer tests**

Run: `node --test test/install-runtime.test.js test/install-engine.test.js`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/install scripts/install.js test/install-runtime.test.js test/install-engine.test.js
git commit -m "feat(install): add user-local versioned runtime engine"
```

### Task 5: Service registration with real health acceptance

**Files:**
- Create: `src/install/service.js`
- Modify: `config/com.zymail.webui.plist`
- Modify: `Makefile`
- Modify: `scripts/setup.ps1`
- Modify: `test/make-services.test.js`
- Create: `test/install-service.test.js`

**Interfaces:**
- Produces: `installWebuiService(options)`, `removeWebuiService(options)`, service result codes.
- Consumes: stable wrapper path, configured WebUI port, Task 1 health polling.

- [ ] **Step 1: Write failing service tests**

```js
test("registered but unhealthy service is a failure", async () => {
  const result = await installWebuiService({ register: async () => true, health: async () => ({ ok: false }) });
  assert.equal(result.code, "SERVICE_HEALTH_FAILED");
});

test("service definition uses stable wrapper", () => {
  assert.match(renderLaunchd({ wrapperPath: "/home/u/.local/bin/zy-mail" }), /\/home\/u\/\.local\/bin\/zy-mail/);
});
```

- [ ] **Step 2: Run tests and confirm failure**

Run: `node --test test/install-service.test.js test/make-services.test.js`
Expected: FAIL for missing health acceptance.

- [ ] **Step 3: Implement service adapter**

macOS uses `launchctl bootout/bootstrap/print`; Linux uses user systemd when available and a bounded fallback otherwise; Windows PowerShell calls the shared result/health contract around Task Scheduler registration. All service definitions invoke the stable wrapper. Registration success is provisional until `/api/health` returns `{status:"ok"}`.

- [ ] **Step 4: Remove Make parse-time CLI resolution**

Delete `ZYMAIL_BIN := ...` and `/usr/local/bin` fallback. `webui-install` resolves only the verified wrapper/service adapter at recipe execution time. Capture npm exit status without pipelines and require `zy-mail --version`.

- [ ] **Step 5: Run service tests**

Run: `node --test test/install-service.test.js test/make-services.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/install/service.js config/com.zymail.webui.plist Makefile scripts/setup.ps1 test/install-service.test.js test/make-services.test.js
git commit -m "fix(service): require WebUI health before reporting ready"
```

### Task 6: Human and Agent bootstrap entry points

**Files:**
- Create: `install.sh`
- Modify: `setup.ps1`
- Modify: `scripts/setup.ps1`
- Modify: `Makefile`
- Create: `test/install-bootstrap.test.js`

**Interfaces:**
- Produces: `./install.sh`, PowerShell equivalent, `make setup` compatibility forwarding, `make dev-setup`.
- Consumes: `scripts/install.js`, onboarding status, service adapter.

- [ ] **Step 1: Write bootstrap contract tests**

```js
test("install.sh does not invoke make or npm ci", () => {
  const text = readFileSync("install.sh", "utf8");
  assert.doesNotMatch(text, /make setup|npm ci/);
  assert.match(text, /scripts\/install\.js/);
});

test("make setup forwards to the installer", () => {
  assert.match(readFileSync("Makefile", "utf8"), /setup:.*\.\/install\.sh/);
});
```

- [ ] **Step 2: Run bootstrap tests and confirm failure**

Run: `node --test test/install-bootstrap.test.js`
Expected: FAIL because `install.sh` does not exist.

- [ ] **Step 3: Implement POSIX bootstrap**

The script finds Node/npm, checks the version with `scripts/check-node.js --check`, locates the bundled npm `.tgz`, and `exec`s `node scripts/install.js` with all original arguments. It never uses `curl | sh`, sudo, Make, or source builds.

- [ ] **Step 4: Thin PowerShell and Make adapters**

PowerShell performs its execution-policy/platform bootstrap then delegates shared mechanical state to Node. `make setup` prints a deprecation message and calls `./install.sh`; `make dev-setup` retains `npm ci`, dev link, and no production service registration.

- [ ] **Step 5: Run bootstrap tests**

Run: `node --test test/install-bootstrap.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add install.sh setup.ps1 scripts/setup.ps1 Makefile test/install-bootstrap.test.js
git commit -m "feat(install): add human and Agent bootstrap modes"
```

### Task 7: Standard release bundles and isolated acceptance

**Files:**
- Modify: `Makefile`
- Modify: `package.json`
- Modify: `.npmignore`
- Create: `scripts/build-release.js`
- Create: `scripts/verify-release.js`
- Create: `test/release-package.test.js`

**Interfaces:**
- Produces: standard npm `.tgz`, macOS/Linux user bundle, Windows user bundle, source bundle, checksum manifest.
- Consumes: prebuilt `webui/dist`, install bootstrap, Task 4 runtime engine.

- [ ] **Step 1: Write release manifest tests**

```js
test("user bundle has installer and prebuilt package but no test suite", async () => {
  const files = await listArchive(result.userBundle);
  assert(files.includes("install.sh"));
  assert(files.some((f) => /packages\/zymail-.*\.tgz$/.test(f)));
  assert.equal(files.some((f) => f.startsWith("test/")), false);
});
```

- [ ] **Step 2: Run release test and confirm failure**

Run: `node --test test/release-package.test.js`
Expected: FAIL because split bundles do not exist.

- [ ] **Step 3: Implement standard release builder**

Run the existing verification gate and WebUI build first, call `npm pack`, then assemble platform user bundles and a complete source bundle. The runtime package includes `webui/dist` and installer runtime modules but does not run `prepare`/`prepack` on the end-user machine.

- [ ] **Step 4: Implement isolated release verification**

Use a temporary HOME/XDG root and npm cache to install the generated package, verify the CLI version, start WebUI on an ephemeral port, request `/api/health`, validate Agent JSON, and exercise failed-upgrade rollback. Cleanup is limited to the exact temporary directory.

- [ ] **Step 5: Run release acceptance**

Run: `node --test test/release-package.test.js && node scripts/verify-release.js`
Expected: PASS with all generated artifacts listed.

- [ ] **Step 6: Commit**

```bash
git add Makefile package.json .npmignore scripts/build-release.js scripts/verify-release.js test/release-package.test.js
git commit -m "build: ship prebuilt user and source release bundles"
```

### Task 8: Human, Agent, and developer documentation

**Files:**
- Modify: `README.md`
- Rewrite: `docs/INSTALL.md`
- Create: `docs/AGENT_INSTALL.md`
- Create: `docs/DEVELOPMENT.md`
- Modify: `docs/USER_GUIDE.md`
- Modify: `AGENTS.md`
- Modify: `skill/SKILL.md`
- Create: `test/install-docs.test.js`

**Interfaces:**
- Produces: user-first quick start, stable Agent contract documentation, developer workflow, synchronized project/Skill instructions.
- Consumes: commands and schemas implemented in Tasks 1-7.

- [ ] **Step 1: Write documentation contract tests**

```js
test("human quick start uses install.sh", () => {
  assert.match(readFileSync("docs/INSTALL.md", "utf8"), /\.\/install\.sh/);
  assert.doesNotMatch(firstSection("docs/INSTALL.md"), /npm ci|make check|launchctl/);
});

test("Agent guide documents schema and secret boundary", () => {
  const text = readFileSync("docs/AGENT_INSTALL.md", "utf8");
  assert.match(text, /schema_version/);
  assert.match(text, /不得.*密码.*聊天/);
});
```

- [ ] **Step 2: Run docs tests and confirm failure**

Run: `node --test test/install-docs.test.js`
Expected: FAIL because guides are absent/old.

- [ ] **Step 3: Rewrite documentation by audience**

`INSTALL.md` starts with unzip + platform installer and treats rerunning the same command as resume/repair. `AGENT_INSTALL.md` records JSON fields, exit codes, stdin configuration, secret/2FA pause, and acceptance. `DEVELOPMENT.md` owns npm ci/build/test/release commands. README links all three without mixing audiences.

- [ ] **Step 4: Synchronize persistent Agent instructions**

Update `AGENTS.md` and `skill/SKILL.md` so automated installation uses `--agent --json`, never asks for passwords in chat, and treats `needs_user_action` as a pause rather than an install failure.

- [ ] **Step 5: Run docs tests and build**

Run: `node --test test/install-docs.test.js && npm run docs:build`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add README.md docs/INSTALL.md docs/AGENT_INSTALL.md docs/DEVELOPMENT.md docs/USER_GUIDE.md AGENTS.md skill/SKILL.md test/install-docs.test.js
git commit -m "docs: separate human Agent and developer installation"
```

### Task 9: Full review and verification

**Files:**
- Modify only files required to address review findings.

**Interfaces:**
- Consumes: all preceding tasks and spec acceptance criteria.
- Produces: reviewed, verified installation delivery.

- [ ] **Step 1: Run focused installation suites**

Run: `node --test test/install-*.test.js test/configure-cli.test.js test/login-state.test.js test/make-services.test.js test/release-package.test.js`
Expected: PASS with zero failures.

- [ ] **Step 2: Run full verification gate**

Run: `npm run verify`
Expected: import checks, Node/WebUI tests, production build, and documentation build all pass.

- [ ] **Step 3: Build and verify release artifacts**

Run: `make dist && node scripts/verify-release.js`
Expected: standard npm package plus user/source bundles pass isolated CLI and health checks.

- [ ] **Step 4: Review the diff for correctness, security, and scope**

Confirm: no command pipeline masks exit status; no password/SID/cookie output; no installer operation touches mail state; no unrelated files are staged; every spec acceptance criterion maps to verified behavior.

- [ ] **Step 5: Address findings and rerun affected verification**

Any required review finding receives a focused regression test before the fix, followed by the affected suite and full gate.

- [ ] **Step 6: Final commit if review fixes were needed**

```bash
git add <only-reviewed-files>
git commit -m "fix(install): address final delivery review"
```
