#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

import { ONLINE_USER_LAUNCHERS } from "../src/release/bundle-layout.js";
import { MANAGED_UPDATE_POLICY_FIELDS, WINDOWS_READER } from "../src/update/config.js";
import { launcherRevision } from "./lib/release-launcher-location.js";
import { resolveWindowsScriptSigner, signStagedWindowsScript } from "./lib/windows-script-signing.js";
import { nodeMirrorOrigin, readReleaseUpdateProfile } from "./release-update-profile.js";
import { NODE_ORIGIN, NODE_PINS, NODE_PUBLIC_MIRRORS, NODE_VERSION, NPM_CLI_UNIX_SHA, NPM_CLI_WIN_SHA, NPM_SHIM_WIN_SHA,
  SQLITE_PROBE } from "./online-launcher-inputs.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = fileURLToPath(new URL("bootstrap-online.js", import.meta.url));
const USAGE = "Usage: node scripts/build-online-bootstrap.js --output <absolute-path-outside-checkout.mjs> [--launchers <absolute-directory-outside-checkout>] [--channel development|production] [--env-file <path>] [--windows-script-signer <absolute-adapter>]";
const BOOTSTRAP_USAGE = "Usage: node bootstrap-online.mjs [--json | --interactive]";

async function resolveOutput(output) {
  if (typeof output !== "string" || !isAbsolute(output) || extname(output) !== ".mjs") {
    throw new Error("The bootstrap output must be an absolute .mjs file path");
  }
  const parent = await realpath(dirname(output));
  const destination = join(parent, basename(output));
  await requireOutsideCheckout(destination);
  return destination;
}

async function requireOutsideCheckout(path) {
  const fromCheckout = relative(await realpath(ROOT), path);
  if (fromCheckout !== ".." && !fromCheckout.startsWith(".." + sep) && !isAbsolute(fromCheckout)) {
    throw new Error("The bootstrap output must be outside the source checkout");
  }
}

async function generateBootstrap({ profile, ca }) {
  // Vite supplies Rolldown in the locked development dependency tree.
  const { rolldown } = await import("rolldown");
  const marker = "const EMBEDDED_UPDATE = null;";
  const bundle = await rolldown({ cwd: ROOT, input: ENTRY, platform: "node", external: isBuiltin,
    plugins: [{ name: "release-update-profile", transform(code, id) {
      if (id !== ENTRY) return null;
      if (!code.includes(marker)) throw new Error("Cannot locate the bootstrap's embedded release profile");
      return code.replace(marker, () => `const EMBEDDED_UPDATE = ${JSON.stringify({ profile, ca })};`);
    } }],
  });
  try {
    const { output } = await bundle.generate({ format: "esm", codeSplitting: false, sourcemap: false });
    const [entry] = output;
    if (output.length !== 1 || entry.type !== "chunk" || !entry.isEntry
        || !entry.imports.every(isBuiltin)
        || !entry.dynamicImports.every((name) => name === entry.fileName || isBuiltin(name))) {
      throw new Error("The bootstrap build must be one ES module with only Node built-in imports");
    }
    return Buffer.from(entry.code, "utf8");
  } finally {
    await bundle.close();
  }
}

function verifyStandaloneHelp(file, cwd) {
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, ZYMAIL_HOME: cwd };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const result = spawnSync(process.execPath, [file, "--help"], {
    cwd, env, encoding: "utf8", timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true,
  });
  if (result.status !== 0 || result.stdout.trim() !== BOOTSTRAP_USAGE) {
    throw new Error("The bundled bootstrap did not pass the standalone help probe");
  }
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (bytes) => ({ bytes: bytes.length, sha256: digest(bytes) });

function unixConstants(bootstrapSha, nodeOrigin, nodeCa, managedHttp) {
  const selections = Object.entries(NODE_PINS).filter(([target]) => !target.startsWith("win-"))
    .map(([target, { archive, executable }]) => `    ${target}) node_archive_sha=${archive}; node_executable_sha=${executable} ;;`);
  return [
    `  node_version=${NODE_VERSION}`,
    `  node_public_mirrors='${NODE_PUBLIC_MIRRORS.join(" ")}'`,
    `  node_origin='${nodeOrigin}/'`,
    `  node_ca='${nodeCa}'`,
    `  bootstrap_sha=${bootstrapSha}`,
    `  npm_cli_sha=${NPM_CLI_UNIX_SHA}`,
    `  sqlite_program="${SQLITE_PROBE}"`,
    `  managed_policy_fields='${MANAGED_UPDATE_POLICY_FIELDS.join(" ")}'`,
    `  managed_policy_required=${Number(managedHttp)}`,
    '  case "$platform-$arch" in', ...selections, "  esac",
  ].join("\n");
}

function windowsConstants(bootstrapSha, nodeOrigin, nodeCa, managedHttp) {
  const selections = Object.entries(NODE_PINS).filter(([target]) => target.startsWith("win-"))
    .map(([target, { archive, executable }]) => `        '${target.slice(4)}' { $nodeArchiveSha = '${archive}'; $nodeExecutableSha = '${executable}' }`);
  return [
    `    $nodeVersion = '${NODE_VERSION}'`,
    `    $nodePublicMirrors = @(${NODE_PUBLIC_MIRRORS.map((mirror) => `'${mirror}'`).join(", ")})`,
    `    $nodeOrigin = '${nodeOrigin}/'`,
    `    $nodeCa = '${nodeCa}'`,
    `    $bootstrapSha = '${bootstrapSha}'`,
    `    $npmCliSha = '${NPM_CLI_WIN_SHA}'`,
    `    $npmShimSha = '${NPM_SHIM_WIN_SHA}'`,
    `    $sqliteProgram = "${SQLITE_PROBE}"`,
    `    $managedPolicyFields = '${MANAGED_UPDATE_POLICY_FIELDS.join(" ")}'.Split(' ')`,
    `    $managedPolicyRequired = $${managedHttp ? "true" : "false"}`,
    `    $managedPolicyReader = '${Buffer.from(WINDOWS_READER, "utf16le").toString("base64")}'`,
    "    switch ($arch) {", ...selections,
    "        default { Stop-OnlineInstall 'UPDATE_PLATFORM_UNSUPPORTED' '当前处理器没有受管 Node.js 安装包。' }", "    }",
  ].join("\n");
}

async function renderLauncher({ header, template, constants, start }, compressed, bootstrapSha, nodeOrigin, nodeCa, managedHttp) {
  const source = async (path) => (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
  const firstStage = (await source(new URL(template, import.meta.url))).replace(/^\uFEFF/u, "");
  const rendered = firstStage.replace(/^ +# @NODE_PINS@$/m, () => constants(bootstrapSha, nodeOrigin, nodeCa, managedHttp))
    .replace(/^# @BOOTSTRAP_GZIP@$/m, () => compressed);
  if (rendered.includes("@NODE_PINS@") || rendered.includes("@BOOTSTRAP_GZIP@")) throw new Error(`Cannot render ${template}`);
  return Buffer.from(`${header}${rendered.trimEnd()}\n\n${start}\n`, "utf8");
}

const UNIX_LAUNCHER_HEADER = [
  "#!/bin/sh",
  "# =============================================================================",
  "# Zy-Mail 一键在线安装与更新脚本 (macOS / Linux)",
  "#",
  "# 直接运行即可完成环境检查、程序下载与验签、账号配置和后台服务启动：",
  "#   sh ./Zy-Mail-install.sh",
  "#",
  "# 如需查看帮助或输出 JSON 回执：",
  "#   sh ./Zy-Mail-install.sh --help",
  "#   sh ./Zy-Mail-install.sh --json",
  "# =============================================================================",
  "set -eu",
  "",
  "ONLINE_MODE=0",
  'for argument in "$@"; do',
  '  if [ "$argument" = --online ]; then ONLINE_MODE=1; fi',
  "done",
  "",
].join("\n");

const WINDOWS_LAUNCHER_HEADER = [
  "\uFEFF<#",
  ".SYNOPSIS",
  "    Zy-Mail 一键在线安装与更新脚本 (Windows PowerShell)",
  ".DESCRIPTION",
  "    自动检查或准备本机运行环境，从分发源下载并校验签名安装包，引导完成邮箱配置并启动本地工作台服务。",
  "    支持断点续装：中途中断后重新运行同一命令即可自动复用已校验的文件。",
  ".EXAMPLE",
  "    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Zy-Mail-install.ps1",
  ".EXAMPLE",
  "    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Zy-Mail-install.ps1 -Help",
  "#>",
  "",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "",
].join("\n");

/** Builds the independently distributed launcher for the selected update channel. */
export async function buildOnlineBootstrap({
  output, launchers, channel, envFile, windowsScriptSigner, updateProfile = readReleaseUpdateProfile(undefined, { envFile }),
} = {}) {
  const destination = await resolveOutput(output);
  const { profile } = updateProfile;
  const managedHttp = profile.registry_transport === "managed-http-readonly";
  if (profile.credential != null) throw new Error("The distributable launcher requires anonymous registry reads");
  if (channel !== undefined && channel !== profile.channel) {
    throw new Error("The launcher channel must match the selected release update profile");
  }
  let launcherDir;
  if (launchers !== undefined) {
    if (!isAbsolute(launchers)) throw new Error("The launchers directory must be absolute");
    launcherDir = await realpath(launchers);
    await requireOutsideCheckout(launcherDir);
  }
  const signWindowsScript = resolveWindowsScriptSigner(windowsScriptSigner);
  if (signWindowsScript && !launcherDir) throw new Error("The Windows signing adapter requires a launcher output directory");
  const code = await generateBootstrap(updateProfile);
  const { sha256 } = fingerprint(code);
  const outputs = [{ path: destination, bytes: code, mode: 0o644 }];
  if (launcherDir) {
    const mirror = nodeMirrorOrigin(updateProfile.nodeMirrorUrl, profile.registry_url);
    const origin = mirror ?? NODE_ORIGIN;
    const nodeCa = mirror && updateProfile.ca ? Buffer.from(updateProfile.ca).toString("base64") : "";
    const compressed = gzipSync(code, { level: 9 }).toString("base64").match(/.{1,76}/g).join("\n");
    const native = [
      { header: UNIX_LAUNCHER_HEADER, name: ONLINE_USER_LAUNCHERS["macos-linux"],
        template: "online-launcher.sh", constants: unixConstants, mode: 0o755,
        start: 'if [ "$ONLINE_MODE" -eq 0 ]; then set -- --online "$@"; fi\nonline_install "$@"' },
      { header: WINDOWS_LAUNCHER_HEADER, name: ONLINE_USER_LAUNCHERS.windows,
        template: "online-launcher.ps1", constants: windowsConstants, mode: 0o644,
        start: "if ($args -notcontains '-Online') { $args = @('-Online') + $args }\nInvoke-ZyMailOnline @args" },
    ];
    for (const spec of native) {
      const bytes = await renderLauncher(spec, compressed, sha256, origin, nodeCa, managedHttp);
      outputs.push({ path: join(launcherDir, spec.name), bytes, mode: spec.mode });
    }
  }
  const staged = [];
  const installed = [];
  try {
    for (const entry of outputs) {
      const scratch = await mkdtemp(join(dirname(entry.path), ".zymail-bootstrap-"));
      const file = join(scratch, basename(entry.path));
      staged.push({ scratch, file, destination: entry.path });
      await writeFile(file, entry.bytes, { flag: "wx", mode: entry.mode });
      if (signWindowsScript && basename(file) === ONLINE_USER_LAUNCHERS.windows) {
        entry.bytes = signStagedWindowsScript(file, signWindowsScript);
      }
    }
    verifyStandaloneHelp(staged[0].file, staged[0].scratch);
    for (const entry of staged) {
      await link(entry.file, entry.destination);
      installed.push(entry.destination);
    }
  } catch (error) {
    await Promise.all(installed.map((path) => unlink(path)));
    throw error;
  } finally {
    await Promise.all(staged.map(({ scratch }) => rm(scratch, { recursive: true, force: true })));
  }
  const launcherFacts = outputs.slice(1).map(({ path, bytes }) => ({ name: basename(path), ...fingerprint(bytes) }));
  return {
    schema_version: 1, channel: profile.channel, index_tag: profile.index_tag, file: basename(destination), ...fingerprint(code),
    ...(launcherDir && {
      launcher_revision: launcherRevision(launcherFacts),
      launchers: Object.fromEntries(launcherFacts.map(({ name, ...facts }) => [name, facts])),
    }),
  };
}

const main = process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url);
if (main) {
  try {
    const { values } = parseArgs({ options: { output: { type: "string" }, launchers: { type: "string" },
      channel: { type: "string" }, "env-file": { type: "string" }, "windows-script-signer": { type: "string" }, help: { type: "boolean" },
    } });
    if (values.help) {
      if (values.output || values.launchers || values.channel || values["env-file"] || values["windows-script-signer"]) throw new Error(USAGE);
      process.stdout.write(USAGE + "\n");
    } else {
      process.stdout.write(JSON.stringify(await buildOnlineBootstrap({ ...values, envFile: values["env-file"],
        windowsScriptSigner: values["windows-script-signer"] })) + "\n");
    }
  } catch (error) {
    process.stderr.write("Online bootstrap build failed: " + error.message + "\n");
    process.exitCode = 1;
  }
}
