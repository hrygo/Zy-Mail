#!/usr/bin/env node
/**
 * Windows scripts AST verification, non-destructive dry-run, and OS API probes.
 *
 * Designed for hosted GitHub `windows-2025` CI as well as local Windows runners:
 *  - L1: Validates UTF-8 BOM contracts and parses every static + dynamically
 *        generated PowerShell script with Windows PowerShell 5.1 (and pwsh if
 *        present), catching PS7-only syntax and encoding mistakes before release.
 *  - L2: Dry-runs all Windows entry scripts (`setup.ps1`, `scripts/setup.ps1`,
 *        rendered `Zy-Mail-install.ps1`, `scripts/verify-windows-release.ps1`,
 *        and generated `zy-mail.cmd`) under isolated temp paths with zero side
 *        effects on user PATH, real `~/.zymail`, or real credentials.
 *  - L3: Exercises real Windows Task Scheduler COM (`Schedule.Service`) and
 *        real NTFS junction normalization (`runtimePointers`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildOnlineBootstrap } from "./build-online-bootstrap.js";
import {
  buildServiceDefinition,
  buildWindowsServiceRunner,
  inspectWebuiService,
  windowsComInspectScript,
} from "../src/install/service.js";
import { createCliWrapperContent } from "../src/install/wrapper.js";
import { runtimePointers } from "../src/upgrade/input.js";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STATIC_WINDOWS_SCRIPTS = Object.freeze([
  { path: "setup.ps1", expectBom: true },
  { path: "scripts/setup.ps1", expectBom: true },
  { path: "scripts/online-launcher.ps1", expectBom: false },
  { path: "scripts/verify-windows-release.ps1", expectBom: true },
]);

function hasUtf8Bom(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
}

export function verifyStaticBomContracts(root = PROJECT_ROOT) {
  const results = [];
  for (const spec of STATIC_WINDOWS_SCRIPTS) {
    const absPath = resolve(root, spec.path);
    assert.ok(existsSync(absPath), `Missing Windows script: ${spec.path}`);
    const bytes = readFileSync(absPath);
    const bom = hasUtf8Bom(bytes);
    assert.equal(
      bom,
      spec.expectBom,
      `${spec.path}: expected UTF-8 BOM=${spec.expectBom}, got ${bom}`,
    );
    results.push({ path: spec.path, bom, bytes: bytes.length });
  }
  return results;
}

function commandAvailable(command) {
  const probe = spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  return !probe.error && probe.status === 0;
}

function parsePowerShellFile(shellExe, filePath) {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null",
    "$errors = $null",
    `[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(filePath)}, [ref]$tokens, [ref]$errors)`,
    "if ($errors -and $errors.Count -gt 0) {",
    "  $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }",
    "  exit 1",
    "}",
  ].join("; ");
  const result = spawnSync(shellExe, ["-NoProfile", "-NonInteractive", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || "parse failed").trim();
    throw new Error(`[${shellExe}] PowerShell AST parse failed for ${filePath}: ${detail}`);
  }
}

function renderSyntheticOnlineLauncher(workDir) {
  const output = join(workDir, "bootstrap-online.mjs");
  const launcherDir = join(workDir, "launchers");
  mkdirSync(launcherDir, { recursive: true });
  return buildOnlineBootstrap({
    output,
    launchers: launcherDir,
    updateProfile: {
      profile: {
        channel: "development",
        index_tag: "dev",
        registry_url: "https://registry.example.invalid",
        credential: null,
      },
      ca: null,
      nodeMirrorUrl: null,
    },
  }).then(() => join(launcherDir, "Zy-Mail-install.ps1"));
}

export async function runWindowsScriptsVerification({ root = PROJECT_ROOT, platform = process.platform } = {}) {
  const report = {
    platform,
    bom: verifyStaticBomContracts(root),
    ast: [],
    dryRuns: [],
    probes: [],
  };

  if (platform !== "win32") {
    return { ...report, skippedRuntimeChecks: true };
  }

  const shells = ["powershell.exe"];
  if (commandAvailable("pwsh.exe")) shells.push("pwsh.exe");

  const resolveCanonical = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  const workDir = resolveCanonical(mkdtempSync(join(tmpdir(), "zm-win-dryrun-")));
  try {
    const fakeHome = join(workDir, "home");
    const fakeLocal = join(fakeHome, "AppData", "Local");
    const fakeRoaming = join(fakeHome, "AppData", "Roaming");
    const fakePaths = {
      appRoot: join(fakeLocal, "ZyMail", "app"),
      versionsDir: join(fakeLocal, "ZyMail", "app", "versions"),
      currentLink: join(fakeLocal, "ZyMail", "app", "current"),
      previousLink: join(fakeLocal, "ZyMail", "app", "previous"),
      wrapperPath: join(fakeRoaming, "npm", "zy-mail.cmd"),
      zymailHome: join(fakeHome, ".zymail"),
    };

    // --- L1: AST parse all static + generated PowerShell scripts in PS 5.1 (+ pwsh) ---
    const generatedDir = join(workDir, "generated-ps");
    mkdirSync(generatedDir, { recursive: true });

    const renderedLauncherPath = await renderSyntheticOnlineLauncher(join(workDir, "bootstrap"));
    assert.equal(hasUtf8Bom(readFileSync(renderedLauncherPath)), true, "Rendered Zy-Mail-install.ps1 must carry a UTF-8 BOM");

    const dynamicScripts = [
      {
        name: "dynamic:webui-runner.ps1",
        content: buildWindowsServiceRunner({ home: fakeHome, paths: fakePaths, nodePath: process.execPath }),
      },
      {
        name: "dynamic:webui-service.ps1",
        content: buildServiceDefinition({
          platform: "win32",
          home: fakeHome,
          paths: fakePaths,
          nodePath: process.execPath,
          serviceName: "zy-mail-webui",
        }),
      },
      {
        name: "dynamic:com-inspect.ps1",
        content: windowsComInspectScript(),
      },
      {
        name: "dynamic:com-inspect-wait.ps1",
        content: windowsComInspectScript({ waitForRunningAttempts: 5 }),
      },
    ];

    const astTargets = [];
    for (const spec of STATIC_WINDOWS_SCRIPTS) {
      if (spec.expectBom) {
        astTargets.push({ name: spec.path, filePath: resolve(root, spec.path) });
      } else {
        // Template without BOM (e.g. online-launcher.ps1): write a BOM-prefixed copy
        // so Windows PowerShell 5.1 decodes UTF-8 strings identically to the rendered launcher.
        const copyPath = join(generatedDir, "online-launcher-bom.ps1");
        writeFileSync(copyPath, `\uFEFF${readFileSync(resolve(root, spec.path), "utf8")}`, "utf8");
        astTargets.push({ name: `${spec.path} (BOM-wrapped)`, filePath: copyPath });
      }
    }
    astTargets.push({ name: "rendered:Zy-Mail-install.ps1", filePath: renderedLauncherPath });

    for (const item of dynamicScripts) {
      const filePath = join(generatedDir, item.name.replace(/^dynamic:/u, ""));
      writeFileSync(filePath, `\uFEFF${item.content}`, "utf8");
      astTargets.push({ name: item.name, filePath });
    }

    for (const shell of shells) {
      for (const target of astTargets) {
        parsePowerShellFile(shell, target.filePath);
        report.ast.push({ shell, target: target.name, ok: true });
      }
    }

    const isolatedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      LOCALAPPDATA: fakeLocal,
      APPDATA: fakeRoaming,
      ZYMAIL_HOME: fakePaths.zymailHome,
      RUNNER_TEMP: join(workDir, "runner-temp"),
    };
    mkdirSync(fakeLocal, { recursive: true });
    mkdirSync(fakeRoaming, { recursive: true });
    mkdirSync(isolatedEnv.RUNNER_TEMP, { recursive: true });

    // --- L2: Non-destructive dry-runs of all Windows entrypoints ---
    // 2.1 setup.ps1 -Online -Json
    {
      const res = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolve(root, "setup.ps1"), "-Online", "-Json"],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.equal(res.status, 1, `setup.ps1 -Online -Json exit=${res.status} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.status, "failed");
      assert.equal(parsed.code, "UPDATE_LAUNCHER_NOT_BUILT");
      report.dryRuns.push({ name: "setup.ps1 -Online -Json", ok: true, code: parsed.code });
    }

    // 2.2 scripts/setup.ps1 rejects UNC path with single-line JSON and zero writes
    {
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-File", resolve(root, "scripts/setup.ps1"),
          "-Agent", "-Json", "-NoOpen",
          "-Package", "\\\\unc-host\\share\\zymail.tgz",
        ],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.notEqual(res.status, 0, "scripts/setup.ps1 must reject UNC package path");
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.status, "failed");
      assert.equal(parsed.error?.code, "WINDOWS_UNC_PATH_UNSUPPORTED");
      report.dryRuns.push({ name: "scripts/setup.ps1 UNC guard", ok: true, code: parsed.error.code });
    }

    // 2.3 Rendered Zy-Mail-install.ps1: -Help, invalid flag, and spaced-path stage error redaction
    {
      const helpRes = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", renderedLauncherPath, "-Help"],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.equal(helpRes.status, 0, `Zy-Mail-install.ps1 -Help failed: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /Usage:/);
      report.dryRuns.push({ name: "Zy-Mail-install.ps1 -Help", ok: true });

      const badFlagRes = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", renderedLauncherPath, "-UnknownFlag", "-Json"],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.equal(badFlagRes.status, 1, "Zy-Mail-install.ps1 must reject unknown flags");
      const badFlagJson = JSON.parse(badFlagRes.stdout.trim());
      assert.equal(badFlagJson.code, "INPUT_INVALID");
      report.dryRuns.push({ name: "Zy-Mail-install.ps1 invalid flag", ok: true, code: badFlagJson.code });

      // Inject a deterministic failure after directory prep with a spaced Windows path
      const renderedText = readFileSync(renderedLauncherPath, "utf8");
      const marker = "$node = Find-OnlineLocalRuntime";
      assert.ok(renderedText.includes(marker), "Rendered launcher must contain Find-OnlineLocalRuntime call");
      const injectedPath = join(generatedDir, "Zy-Mail-install-stage-error.ps1");
      const sampleSpacedPath = ["C:", "ProgramData", "Sample Dir", "ZyMail", "node.exe"].join("\\");
      const injected = renderedText.replace(
        marker,
        `$onlineStage = '解压与预检 Node.js'; throw 'Access to the path "${sampleSpacedPath}" is denied.'`,
      );
      writeFileSync(injectedPath, injected, "utf8");
      const errRes = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", injectedPath, "-Json"],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.equal(errRes.status, 1);
      const errJson = JSON.parse(errRes.stdout.trim());
      assert.equal(errJson.code, "UPDATE_TOOLCHAIN_INVALID");
      assert.ok(errJson.message.includes("解压与预检 Node.js"), `missing stage in message: ${errJson.message}`);
      assert.ok(errJson.message.includes("[path]"), `expected [path] redaction in: ${errJson.message}`);
      assert.equal(errJson.message.includes("Sample"), false, `spaced path leaked: ${errJson.message}`);
      assert.equal(errJson.message.includes("Dir"), false, `spaced path leaked: ${errJson.message}`);
      report.dryRuns.push({ name: "Zy-Mail-install.ps1 stage + spaced-path redaction", ok: true });
    }

    // 2.4 scripts/verify-windows-release.ps1 fails fast on missing bundle before touching tasks/PATH
    {
      const missingBundle = join(workDir, "does-not-exist.zip");
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-File", resolve(root, "scripts/verify-windows-release.ps1"),
          "-BundlePath", missingBundle,
        ],
        { encoding: "utf8", env: isolatedEnv, windowsHide: true, timeout: 20_000 },
      );
      assert.notEqual(res.status, 0, "verify-windows-release.ps1 must fail when BundlePath does not exist");
      report.dryRuns.push({ name: "scripts/verify-windows-release.ps1 missing-bundle preflight", ok: true });
    }

    // 2.5 Generated zy-mail.cmd wrapper forwards arguments and propagates exit codes via real cmd.exe
    {
      const stubEntry = join(fakePaths.currentLink, "node_modules", "zymail", "bin", "zy-mail.js");
      mkdirSync(dirname(stubEntry), { recursive: true });
      mkdirSync(dirname(fakePaths.wrapperPath), { recursive: true });
      writeFileSync(
        stubEntry,
        "const args = process.argv.slice(2);\nconsole.log(JSON.stringify(args));\nif (args.includes('--fail-42')) process.exit(42);\n",
        "utf8",
      );
      const cmdContent = createCliWrapperContent({
        platform: "win32",
        paths: fakePaths,
        nodePath: process.execPath,
      });
      writeFileSync(fakePaths.wrapperPath, cmdContent, "utf8");

      const okRes = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${fakePaths.wrapperPath}" --version "hello world""`], {
        encoding: "utf8",
        env: isolatedEnv,
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 15_000,
      });
      assert.equal(okRes.status, 0, `zy-mail.cmd failed: ${okRes.stderr}`);
      assert.deepEqual(JSON.parse(okRes.stdout.trim()), ["--version", "hello world"]);

      const failRes = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${fakePaths.wrapperPath}" --fail-42"`], {
        encoding: "utf8",
        env: isolatedEnv,
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 15_000,
      });
      assert.equal(failRes.status, 42, `zy-mail.cmd must propagate exit code 42, got ${failRes.status}`);
      report.dryRuns.push({ name: "generated zy-mail.cmd arg + exit-code forwarding", ok: true });
    }

    // --- L3: Real Windows OS API probes ---
    // 3.1 Real Task Scheduler COM probe (absent -> register disposable task -> present -> unregister)
    {
      const absent = inspectWebuiService({ platform: "win32", paths: fakePaths });
      assert.equal(absent.registered, false, `expected no pre-existing task on runner: ${JSON.stringify(absent)}`);

      const regCmd = [
        "$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()",
        "$sid = $id.User.Value",
        '$taskName = "ZyMail-WebUI-$sid"',
        "$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'",
        "$p = New-ScheduledTaskPrincipal -UserId $id.Name -LogonType Interactive -RunLevel Limited",
        "Register-ScheduledTask -TaskName $taskName -Action $a -Principal $p -Force | Out-Null",
      ].join("; ");
      const unregCmd = [
        "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        '$taskName = "ZyMail-WebUI-$sid"',
        "Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue",
      ].join("; ");

      try {
        const reg = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", regCmd], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
        });
        assert.equal(reg.status, 0, `Register-ScheduledTask failed: ${reg.stderr}`);
        const present = inspectWebuiService({ platform: "win32", paths: fakePaths });
        assert.equal(present.registered, true);
        assert.equal(present.enabled, true);
        assert.equal(present.active, false);
        report.probes.push({ name: "Task Scheduler COM inspectWebuiService", ok: true });
      } finally {
        spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", unregCmd], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
        });
      }
    }

    // 3.2 Real NTFS junction normalization in runtimePointers
    {
      const juncRoot = join(workDir, "junction-probe");
      const versionDir = join(juncRoot, "versions", "1.21.0");
      mkdirSync(versionDir, { recursive: true });
      symlinkSync(versionDir, join(juncRoot, "current"), "junction");
      const pointers = runtimePointers(juncRoot);
      assert.equal(pointers.current.exists, true);
      assert.equal(pointers.current.link_text, versionDir);
      report.probes.push({ name: "NTFS junction runtimePointers normalization", ok: true });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await runWindowsScriptsVerification();
  console.log(JSON.stringify(report, null, 2));
}
