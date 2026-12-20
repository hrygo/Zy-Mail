import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildServiceDefinition, buildWindowsServiceRunner } from "../src/install/service.js";

let previousProfileTestMode;
test.before(() => {
  previousProfileTestMode = process.env.ZYMAIL_PROFILE_TEST;
  process.env.ZYMAIL_PROFILE_TEST = "1";
});
test.after(() => {
  if (previousProfileTestMode === undefined) delete process.env.ZYMAIL_PROFILE_TEST;
  else process.env.ZYMAIL_PROFILE_TEST = previousProfileTestMode;
});

const repoRoot = resolve(import.meta.dirname, "..");

function dryRun(target, variables = []) {
  return spawnSync("make", ["-n", target, ...variables], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

test("source setup builds the release before refreshing the shared runtime installer", () => {
  const makefile = readFileSync(resolve(repoRoot, "Makefile"), "utf8");
  const setupTarget = makefile.match(/^setup:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";
  const distTarget = makefile.match(/^dist:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";

  assert.match(setupTarget, /^setup:\s+dist/m);
  assert.match(distTarget, /\$\(NODE\) scripts\/build-release\.js --skip-verify/);
  assert.match(setupTarget, /\.\/install\.sh --package "\$\(TARBALL\)" --force --no-open/);
  assert.doesNotMatch(setupTarget, /npm install -g --force|Registering skills\.\.\.|scripts\/install-service\.js/);
  assert.doesNotMatch(setupTarget, /make setup is deprecated/);
});

test("release targets share dist and install-cli repairs a missing release package", () => {
    const makefile = readFileSync(resolve(repoRoot, "Makefile"), "utf8");
    const installCliTarget = makefile.match(/^install-cli:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";
    const releaseGuardTarget = makefile.match(/^_ensure-release-package:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";

    assert.match(makefile, /^pack:\s+dist\s+##/m);
    assert.match(makefile, /^_ensure-release-package:/m);
    assert.match(installCliTarget, /_ensure-release-package/);
    assert.match(releaseGuardTarget, /\$\(MAKE\) dist/);
  });

test("verification entrypoint runs common preflight and Node checks", () => {
  const makefile = readFileSync(resolve(repoRoot, "Makefile"), "utf8");
  const checkTarget = makefile.match(/^check:[\s\S]*?(?=^[a-zA-Z_-]+:|\z)/m)?.[0] || "";

  assert.match(checkTarget, /_preflight/);
  assert.match(checkTarget, /check-node/);
  assert.match(checkTarget, /_guard-node-modules/);
});

test("retired WebUI service install/uninstall targets are gone", () => {
  const makefile = readFileSync(resolve(repoRoot, "Makefile"), "utf8");
  for (const target of ["webui-install", "webui-uninstall", "services-install", "services-uninstall"]) {
    assert.doesNotMatch(makefile, new RegExp(`^${target}:`, "m"), `${target} must be retired`);
    const result = dryRun(target);
    assert.notEqual(result.status, 0, `${target} should not exist`);
  }
  assert.doesNotMatch(makefile, /scripts\/install-service\.js/);
});

test("Linux keepalive uninstall removes both legacy and current cron command forms", () => {
  // Given the Linux service uninstall recipe.
  const result = dryRun("keepalive-uninstall", ["UNAME_S=Linux"]);

  // When Make renders the command without executing it.
  assert.equal(result.status, 0, result.stderr);

  // Then both historical script and current CLI entries are filtered out.
  assert.match(result.stdout, /grep -v 'session-keepalive'/);
  assert.match(result.stdout, /grep -v 'zy-mail keepalive'/);
});

test("Windows WebUI task is configured to restart after process failure", () => {
  const service = readFileSync(resolve(repoRoot, "src/install/service.js"), "utf8");

  assert.match(service, /RestartCount/);
  assert.match(service, /RestartInterval/);
  assert.match(service, /waitForWebuiHealth/);
  assert.match(service, /SERVICE_HEALTH_FAILED/);
});

test("macOS keepalive install waits for launchd bootout to finish", { skip: process.platform !== "darwin" }, () => {
  const result = dryRun("keepalive-install");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /launchctl print gui\/\$\(id -u\)\/com\.zymail\.keepalive/);
});

test("Windows WebUI task directly supervises a long-lived PowerShell process", () => {
  const paths = {
    appRoot: "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app",
    currentLink: "C:\\Users\\tester\\AppData\\Local\\ZyMail\\app\\current",
    wrapperPath: "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd",
    zymailHome: "C:\\Users\\tester\\.zymail",
  };
  const webuiInstall = buildServiceDefinition({
    platform: "win32",
    paths,
  });
  const webuiRunner = buildWindowsServiceRunner({
    home: "C:\\Users\\tester",
    paths,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
  });

  // Then the scheduled action executes PowerShell itself (not a VBS launcher),
  // so the restart policy observes the real webui process exit status.
  assert.match(webuiInstall, /New-ScheduledTaskAction -Execute 'powershell\.exe'/);
  assert.match(webuiInstall, /-ExecutionPolicy Bypass -File/);
  assert.match(webuiInstall, /webui-runner\.ps1/);
  assert.doesNotMatch(webuiInstall, /-Command/);
  assert.match(webuiRunner, /webui --no-open/);
  assert.match(webuiRunner, /\$env:ZYMAIL_HOME/);
  assert.match(webuiRunner, /webui\.log/);
  assert.match(webuiRunner, /node\.exe/);
  assert.match(webuiRunner, /current\\node_modules\\zymail\\bin\\zy-mail\.js/);
  assert.doesNotMatch(webuiRunner, /&[^\n]+zy-mail\.cmd/);
  assert.match(webuiRunner, /\$ErrorActionPreference = 'Continue'/);
  assert.match(webuiRunner, /\$ErrorActionPreference = \$previousErrorActionPreference/);
  assert.match(webuiInstall, /Stop-ScheduledTask/);
  assert.match(webuiInstall, /MultipleInstances IgnoreNew/);
  assert.doesNotMatch(webuiInstall, /MultipleInstances StopExisting/);
  // And the command line propagates the child exit code to the task process.
  assert.match(webuiRunner, /exit\s+\$exitCode/);

  // And no detached VBS launcher remains for WebUI.
  assert.doesNotMatch(webuiInstall, /wscript\.exe/);
  assert.doesNotMatch(webuiInstall, /webui\.vbs/);
  assert.doesNotMatch(webuiInstall, /WshShell\.Run/);
});

test("Windows WebUI remover still migrates stale VBS launchers", () => {
  const webuiRemove = readFileSync(resolve(repoRoot, "src/install/service.js"), "utf8");

  // Then old VBS wrappers from previous installs are cleaned up on removal.
  assert.match(webuiRemove, /webui\.vbs/);
  assert.match(webuiRemove, /rmSync/);
});

test("product guide cover shows the current package version", () => {
  // Given the current package version.
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));

  // When the product guide cover badge is inspected.
  const guide = readFileSync(resolve(repoRoot, "docs/product_guide.html"), "utf8");
  const coverBadge = guide.match(
    /<span class="cover-meta-badge">[\s\S]*?<\/span>/,
  )?.[0];

  // Then it shows the current version, not a stale label.
  assert.ok(coverBadge, "product guide must include a cover version badge");
  assert.match(coverBadge, new RegExp(`v${pkg.version}`));
  assert.doesNotMatch(coverBadge, /v1\.3\.2/);
});
