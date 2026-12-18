#!/usr/bin/env node
/**
 * Prints the one-line install command that fetches a published launcher and runs it.
 * The channel CA travels inside the command, so the download is verified against the
 * pinned root even though the host serves a private certificate.
 */
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { ONLINE_USER_LAUNCHERS } from "../src/release/bundle-layout.js";
import { installLauncherDownloadBase, launcherRevision, MAX_LAUNCHER_BYTES } from "./lib/release-launcher-location.js";
import { environmentSnapshot, sha256 } from "./lib/private-release-receipts.js";
import { readReleaseEnvironment, readReleaseUpdateProfile } from "./release-update-profile.js";

export const LAUNCHER_FILES = { shell: ONLINE_USER_LAUNCHERS["macos-linux"], windows: ONLINE_USER_LAUNCHERS.windows };
// The downloaded artifact is executed, so redirects must not leave HTTPS.
const CURL_PROTOCOL = "--proto '=https' --proto-redir '=https'";

function pinnedLaunchers(receipt) {
  const names = Object.values(LAUNCHER_FILES);
  const files = receipt?.launchers;
  if (!Array.isArray(files) || files.length !== names.length) throw new Error("LAUNCHER_RECEIPT_INVALID");
  const ordered = names.map((name) => files.find((file) => file?.name === name));
  for (const file of ordered) {
    const url = URL.parse(file?.url ?? "");
    if (!url || url.href !== file.url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || !/^https:\/\/[A-Za-z0-9.[\]:_-]+\/[A-Za-z0-9._~/-]+$/u.test(file.url)
      || !file.url.endsWith("/" + file.name) || !/^[a-f0-9]{64}$/u.test(file.sha256)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > MAX_LAUNCHER_BYTES) {
      throw new Error("LAUNCHER_RECEIPT_INVALID");
    }
  }
  if (launcherRevision(ordered) !== receipt.launcher_revision) throw new Error("LAUNCHER_REVISION_MISMATCH");
  const base = ordered[0].url.slice(0, -ordered[0].name.length - 1);
  if (ordered.some(({ name, url }) => url !== base + "/" + name)) throw new Error("LAUNCHER_RECEIPT_INVALID");
  return { base, shell: ordered[0], windows: ordered[1] };
}

function pinnedCommands({ launcherReceipt, channel, indexTag, version, ca, caFile }) {
  const launchers = pinnedLaunchers(launcherReceipt);
  const embedded = ca ? Buffer.from(ca, "utf8").toString("base64") : null;
  const shellCa = embedded
    ? `printf %s '${embedded}' | base64 -d > "$t/ca.pem"; `
    : "";
  const shellCaOption = embedded ? ' --cacert "$t/ca.pem"' : caFile ? ` --cacert "${caFile}"` : "";
  const shell = `(set -e; t=$(mktemp -d); trap 'rm -rf -- "$t"' 0; `
    + shellCa
    + `curl -q -fsS ${CURL_PROTOCOL}${shellCaOption} --max-filesize ${launchers.shell.bytes} '${launchers.shell.url}' -o "$t/zi.sh"; `
    + 'if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum < "$t/zi.sh"); else digest=$(shasum -a 256 < "$t/zi.sh"); fi; '
    + `[ "${"${digest%% *}"}" = '${launchers.shell.sha256}' ] || { printf '%s\\n' 'UPDATE_LAUNCHER_INTEGRITY' >&2; exit 1; }; sh "$t/zi.sh")`;
  // Encode a delivered filename as well as an inline certificate. The command
  // stays portable to PowerShell 5.1 consoles using a legacy code page.
  const windowsCa = embedded
    ? `$ca=Join-Path $t 'ca.pem'; [IO.File]::WriteAllBytes($ca,[Convert]::FromBase64String('${embedded}')); `
    : caFile
      ? `$ca=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(caFile).toString("base64")}')); `
      : "";
  const windowsCaOption = windowsCa ? ' --ssl-no-revoke --cacert "$ca"' : "";
  // An unconfigured Windows client defaults to Restricted. RemoteSigned in the
  // child alone lets it run the verified local download. Explicit policies keep
  // their normal -File checks, including Authenticode for AllSigned.
  const windows = "& { $PSNativeCommandUseErrorActionPreference=$false; $installExit=1; $stream=$null; "
    + "$t=Join-Path ([IO.Path]::GetTempPath()) ('zymail-install-'+[Guid]::NewGuid().ToString('N')); "
    + "try { New-Item -ItemType Directory -Path $t -ErrorAction Stop | Out-Null; $launcher=Join-Path $t 'zi.ps1'; "
    + windowsCa
    + `curl.exe -q -fsS ${CURL_PROTOCOL}${windowsCaOption} --max-filesize ${launchers.windows.bytes} '${launchers.windows.url}' -o "$launcher"; `
    + 'if ($LASTEXITCODE -ne 0) { throw "UPDATE_LAUNCHER_DOWNLOAD_FAILED" }; '
    + '$stream=[IO.File]::OpenRead($launcher); '
    + `if ((Get-FileHash -InputStream $stream -Algorithm SHA256 -ErrorAction Stop).Hash -ne '${launchers.windows.sha256}') { throw "UPDATE_LAUNCHER_INTEGRITY" }; `
    + '$policy=@(); if ((Get-ExecutionPolicy) -eq "Restricted" -and '
    + '(@(Get-ExecutionPolicy -List | Where-Object { $_.Scope -ne "Process" -and $_.ExecutionPolicy -ne "Undefined" }).Count -eq 0)) '
    + '{ $policy=@("-ExecutionPolicy","RemoteSigned") }; '
    + '$ps=if ($PSVersionTable.PSEdition -eq "Core") { "pwsh.exe" } else { "powershell.exe" }; '
    + '& (Join-Path $PSHOME $ps) -NoProfile @policy -File $launcher; $installExit=$LASTEXITCODE } '
    + "finally { if ($stream) { $stream.Dispose() }; Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue; $global:LASTEXITCODE=$installExit } }";
  return { channel, index_tag: indexTag, version, base: launchers.base, shell, windows };
}

/**
 * Builds both platform commands. `ca` embeds the channel PEM in the command;
 * `caFile` instead points at a PEM saved next to the user, which is what the
 * delivered instruction sheet uses. Both are null for a public certificate.
 */
export function buildInstallCommands({ registryUrl, ca = null, caFile = null, channel, version, indexTag, launcherReceipt }) {
  if (caFile !== null) {
    if (typeof caFile !== "string" || caFile.length === 0 || caFile.length > 255
      || /[\p{Cc}"$`\\/\n\r]/u.test(caFile)) {
      throw new Error("CA_FILE_INVALID: 证书文件名包含非法字符");
    }
  }
  if (launcherReceipt) return pinnedCommands({ launcherReceipt, channel, indexTag, version, ca, caFile });
  const base = installLauncherDownloadBase({ registryUrl, channel, version });
  if (caFile !== null) {
    const unix = `curl -fsSL ${CURL_PROTOCOL} --cacert "${caFile}" ${base}/${LAUNCHER_FILES.shell} -o ${LAUNCHER_FILES.shell} && sh ./${LAUNCHER_FILES.shell}`;
    // Windows consoles mangle non-ASCII literals on some code pages, so the command
    // discovers the delivered certificate instead of spelling its Chinese file name.
    // PowerShell 5.1 has no `&&`: gate execution on curl's exit code and use `throw`
    // (not `exit 1`) so failures stop the one-liner without closing an interactive window.
    const windows = `$ca=(Get-ChildItem *.pem | Select-Object -First 1).FullName; if (-not $ca) { throw "当前目录缺少证书文件" }; `
      + `curl.exe -fsSL ${CURL_PROTOCOL} --ssl-no-revoke --cacert "$ca" ${base}/${LAUNCHER_FILES.windows} -o ${LAUNCHER_FILES.windows}; `
      + `if ($LASTEXITCODE -eq 0) { powershell -NoProfile -ExecutionPolicy Bypass -File .\\${LAUNCHER_FILES.windows} } else { throw "安装脚本下载失败，请检查网络后重试" }`;
    return { channel, version, base, shell: unix, windows };
  }
  const caBase64 = ca ? Buffer.from(ca, "utf8").toString("base64") : null;
  const unix = caBase64
    ? `T=$(mktemp -d) && printf %s '${caBase64}' | base64 -d > "$T/ca.pem" && `
      + `curl -fsSL ${CURL_PROTOCOL} --cacert "$T/ca.pem" ${base}/${LAUNCHER_FILES.shell} -o "$T/zi.sh" && sh "$T/zi.sh"; rm -rf "$T"`
    : `T=$(mktemp -d) && curl -fsSL ${CURL_PROTOCOL} ${base}/${LAUNCHER_FILES.shell} -o "$T/zi.sh" && sh "$T/zi.sh"; rm -rf "$T"`;
  // curl.exe on Windows validates revocation through schannel, which a private CA
  // never satisfies; the pinned certificate still authenticates the download.
  const windows = caBase64
    ? `$t="$env:TEMP\\zymail-install"; New-Item -ItemType Directory -Force $t|Out-Null; `
      + `[IO.File]::WriteAllBytes("$t\\ca.pem",[Convert]::FromBase64String('${caBase64}')); `
      + `curl.exe -fsSL ${CURL_PROTOCOL} --ssl-no-revoke --cacert "$t\\ca.pem" ${base}/${LAUNCHER_FILES.windows} -o "$t\\zi.ps1"; `
      + `if ($LASTEXITCODE -eq 0) { powershell -NoProfile -ExecutionPolicy Bypass -File "$t\\zi.ps1" } else { throw "安装脚本下载失败，请检查网络后重试" }`
    : `$t="$env:TEMP\\zymail-install"; New-Item -ItemType Directory -Force $t|Out-Null; `
      + `curl.exe -fsSL ${CURL_PROTOCOL} ${base}/${LAUNCHER_FILES.windows} -o "$t\\zi.ps1"; `
      + `if ($LASTEXITCODE -eq 0) { powershell -NoProfile -ExecutionPolicy Bypass -File "$t\\zi.ps1" } else { throw "安装脚本下载失败，请检查网络后重试" }`;
  return { channel, version, base, shell: unix, windows };
}

function parseArguments(argv) {
  return parseArgs({ args: argv, options: {
    version: { type: "string" }, "env-file": { type: "string" }, "launcher-receipt": { type: "string" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } }).values;
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write("用法: node scripts/print-install-command.js --launcher-receipt <回执> [--env-file <文件>] [--version x.y.z] [--json]\n");
    return 0;
  }
  let commands;
  try {
    if (!options["launcher-receipt"]) throw new Error("LAUNCHER_RECEIPT_REQUIRED");
    const { profile, ca } = readReleaseUpdateProfile(undefined, { envFile: options["env-file"] });
    const receipt = JSON.parse(readFileSync(options["launcher-receipt"], "utf8"));
    const useJobReadback = receipt.remote_launchers === undefined && receipt.target_readback !== undefined;
    if (useJobReadback) {
      if (!options["env-file"] || receipt.schema_version !== 1) throw new Error("LAUNCHER_RECEIPT_MISMATCH");
      const environment = readReleaseEnvironment({ envFile: options["env-file"] });
      const snapshot = environmentSnapshot(environment, receipt.launcher_revision);
      if (receipt.environment_fingerprint !== sha256(JSON.stringify(snapshot))) throw new Error("LAUNCHER_RECEIPT_MISMATCH");
    }
    const launcherReceipt = {
      launcher_revision: receipt.launcher_revision,
      launchers: receipt.remote_launchers ?? receipt.target_readback ?? receipt.launchers,
    };
    if (receipt.channel !== profile.channel || receipt.index_tag !== profile.index_tag
      || (options.version !== undefined && options.version !== receipt.version)) throw new Error("LAUNCHER_RECEIPT_MISMATCH");
    commands = buildInstallCommands({
      registryUrl: profile.registry_url, ca, channel: profile.channel, indexTag: profile.index_tag,
      version: receipt.version, launcherReceipt,
    });
    if (useJobReadback && commands.base !== receipt.launcher_base) throw new Error("LAUNCHER_RECEIPT_MISMATCH");
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(commands, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`# macOS / Linux\n${commands.shell}\n\n# Windows PowerShell\n${commands.windows}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
