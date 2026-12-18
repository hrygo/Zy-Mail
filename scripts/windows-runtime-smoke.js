#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.platform !== "win32") throw new Error("WINDOWS_RUNTIME_SMOKE_REQUIRES_WINDOWS");

const installedRoot = join(
  process.env.LOCALAPPDATA || "",
  "ZyMail",
  "app",
  "current",
  "node_modules",
  "zymail",
);
if (!existsSync(join(installedRoot, "package.json"))) {
  throw new Error(`installed Zy-Mail package is missing: ${installedRoot}`);
}

const importInstalled = (relativePath) => import(pathToFileURL(join(installedRoot, relativePath)).href);
const { safeExecFileSync } = await importInstalled("src/install/process.js");
const credentials = await importInstalled("src/platform/credentials/win32.js");
const { runCompletionChecks } = await importInstalled("src/doctor/completion.js");

const root = mkdtempSync(join(tmpdir(), "Zy Mail 运行验证 & "));
const fakeBin = join(root, "工具 bin");
const outputPath = join(root, "literal-args.json");
const injectionMarker = join(root, "shell-injection-marker.txt");
mkdirSync(fakeBin, { recursive: true });

const larkEntry = join(fakeBin, "lark-cli-stub.mjs");
const larkShim = join(fakeBin, "lark-cli.cmd");
writeFileSync(larkEntry, [
  'import { writeFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  "if (process.env.ZYMAIL_WINDOWS_SMOKE_OUTPUT) writeFileSync(process.env.ZYMAIL_WINDOWS_SMOKE_OUTPUT, JSON.stringify(args));",
  'if (args.join(" ") === "auth status --verify --json") process.stdout.write("{}\\n");',
].join("\n"));
writeFileSync(larkShim, [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%_prog%" "%dp0%\\lark-cli-stub.mjs" %*',
].join("\r\n"));

const literalArgs = [
  "mail & calendar",
  "value|pipe",
  "%PATH%",
  "redirect>file",
  "caret^value",
  'quoted "text"',
  "中文参数",
  `safe & echo injected>${injectionMarker}`,
];

let credentialStored = false;
const credentialService = `zymail-ci-${process.pid}-${randomUUID()}`;
const credentialAccount = "windows-smoke@example.invalid";
const credentialValue = `${randomBytes(24).toString("base64url")}&|>%^`;

try {
  safeExecFileSync(larkShim, literalArgs, {
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_WINDOWS_SMOKE_OUTPUT: outputPath },
  });
  assert.deepEqual(JSON.parse(readFileSync(outputPath, "utf8")), literalArgs);
  assert.equal(existsSync(injectionMarker), false, "cmd.exe interpreted an untrusted argument");

  const doctor = await runCompletionChecks({
    localReport: { status: "ready", checks: [] },
    session: { sid: "smoke-sid", cookieString: "smoke-cookie" },
    pingImpl: async () => ({ ok: true, reason: "ok" }),
    webuiHealthImpl: async () => ({ ok: true, url: "http://127.0.0.1:12345/api/health" }),
    serviceReadyImpl: () => ({ ok: true, registered: true, enabled: true, active: true }),
    skillReadyImpl: () => true,
    configImpl: {
      watched: { senders: [], keywords: [] },
      obsidian: null,
      feishu: { cli: larkShim, userId: "ou_windows_smoke", as: "user", chatId: "" },
      automation: null,
      webui: { port: 12345 },
    },
    resolveCliImpl: () => larkShim,
    platform: "win32",
  });
  assert.equal(doctor.enhancements.find((item) => item.id === "feishu")?.status, "ready");

  credentials.setPassword({ service: credentialService, account: credentialAccount, value: credentialValue });
  credentialStored = true;
  assert.equal(credentials.getPassword({ service: credentialService, account: credentialAccount }), credentialValue);
} finally {
  if (credentialStored) {
    const removed = credentials.deletePassword({ service: credentialService, account: credentialAccount });
    assert.equal(removed.ok, true, "Credential Manager smoke credential was not removed");
  }
  rmSync(root, { recursive: true, force: true });
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  command_shim: "literal-arguments-preserved",
  doctor: "lark-cli-auth-verified",
  credential_manager: "roundtrip-removed",
})}\n`);
