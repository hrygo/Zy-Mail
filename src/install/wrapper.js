import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { posix, win32 } from "node:path";

import { replacePath } from "./atomic.js";

// Keep node:sqlite's ExperimentalWarning out of user and agent-facing output.
// Node 22.16 (the minimum supported version) accepts this flag.
export const NODE_WARNING_FLAG = "--disable-warning=ExperimentalWarning";
const CLI_ENTRY_PARTS = ["node_modules", "zymail", "bin", "zy-mail.js"];
const WINDOWS_ENTRY_SUFFIX = `\\${CLI_ENTRY_PARTS.join("\\")}`;
const LEGACY_WINDOWS_WRAPPER = /^\s*@echo off[ \t]*\r?\n"([^"\r\n]+)"[ \t]+(?:(--[^ \t"\r\n]+)[ \t]+)?"([^"\r\n]+)"[ \t]+%\*\s*$/i;

function pathApiFor(platform) {
  return platform === "win32" ? win32 : posix;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function batchPathAssignment(variable, path) {
  if (/["\u0000-\u001f]/.test(path)) throw new TypeError("invalid Windows wrapper path");
  return `set "${variable}=${path.replaceAll("%", "%%")}"`;
}

function renderWindowsCliWrapper(nodePath, entryPath) {
  // Windows can report a negative exit status when an executable fails to start.
  const runOnSuccess = "if errorlevel 0 if not errorlevel 1 goto run";
  return [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    batchPathAssignment("ZYMAIL_NODE", nodePath),
    batchPathAssignment("ZYMAIL_ENTRY", entryPath),
    // Prevent an inherited variable from shadowing cmd's dynamic exit status.
    'set "ERRORLEVEL="',
    'if not exist "%ZYMAIL_ENTRY%" goto unavailable',
    'if not exist "%ZYMAIL_NODE%" goto find_node',
    '"%ZYMAIL_NODE%" --version >nul 2>&1',
    runOnSuccess,
    ":find_node",
    'for %%I in (node.exe) do set "ZYMAIL_NODE=%%~$PATH:I"',
    "if not defined ZYMAIL_NODE goto unavailable",
    '"%ZYMAIL_NODE%" --version >nul 2>&1',
    runOnSuccess,
    "goto unavailable",
    ":run",
    `"%ZYMAIL_NODE%" ${NODE_WARNING_FLAG} "%ZYMAIL_ENTRY%" %*`,
    "exit /b %ERRORLEVEL%",
    ":unavailable",
    ">&2 echo zy-mail runtime is unavailable; rerun the Zy-Mail installer.",
    "exit /b 127",
    "",
  ].join("\r\n");
}

/** Recognize only the generated batch file or its historical two-line form. */
export function parseWindowsCliWrapper(contents) {
  const normalized = contents.replaceAll("\r\n", "\n");
  const [, , nodeLine, entryLine] = normalized.split("\n", 4);
  let nodePath = nodeLine?.match(/^set "ZYMAIL_NODE=([^"\u0000-\u001f]+)"$/)?.[1].replaceAll("%%", "%");
  let entryPath = entryLine?.match(/^set "ZYMAIL_ENTRY=([^"\u0000-\u001f]+)"$/)?.[1].replaceAll("%%", "%");
  let nodeFlag = NODE_WARNING_FLAG;

  if (nodePath && entryPath && renderWindowsCliWrapper(nodePath, entryPath).replaceAll("\r\n", "\n") === normalized) {
    if (!win32.isAbsolute(nodePath) || win32.parse(nodePath).root.length < 3) return null;
  } else {
    const legacy = normalized.match(LEGACY_WINDOWS_WRAPPER);
    if (!legacy || (legacy[2] && legacy[2] !== NODE_WARNING_FLAG)) return null;
    [, nodePath, nodeFlag, entryPath] = legacy;
  }

  nodePath = win32.normalize(nodePath);
  entryPath = win32.normalize(entryPath);
  if (!/^node(?:\.exe)?$/i.test(win32.basename(nodePath))
      || !win32.isAbsolute(entryPath) || win32.parse(entryPath).root.length < 3
      || !entryPath.toLowerCase().endsWith(WINDOWS_ENTRY_SUFFIX)) return null;
  return { nodePath, entryPath, nodeFlag };
}

export function createCliWrapperContent({ paths, nodePath = process.execPath, platform = process.platform } = {}) {
  const pathApi = pathApiFor(platform);
  const entryPath = pathApi.join(paths.currentLink, ...CLI_ENTRY_PARTS);
  if (platform === "win32") {
    return renderWindowsCliWrapper(nodePath, entryPath);
  }
  // The recorded Node path wins when it can launch. A package manager upgrade
  // can leave the old executable present while removing one of its libraries,
  // so check launchability before deciding whether to fall back to PATH.
  return `#!/bin/sh\nZYMAIL_ENTRY=${shellQuote(entryPath)}\nZYMAIL_NODE=${shellQuote(nodePath)}\n`
    + `if [ ! -x "$ZYMAIL_NODE" ] || ! "$ZYMAIL_NODE" --version >/dev/null 2>&1; then\n`
    + `  ZYMAIL_NODE=$(command -v node 2>/dev/null || true)\nfi\n`
    + `if [ ! -f "$ZYMAIL_ENTRY" ] || [ -z "$ZYMAIL_NODE" ] || [ ! -x "$ZYMAIL_NODE" ] || ! "$ZYMAIL_NODE" --version >/dev/null 2>&1; then\n`
    + `  echo "zy-mail runtime is unavailable; rerun the Zy-Mail installer." >&2\n  exit 127\nfi\n`
    + `exec "$ZYMAIL_NODE" ${NODE_WARNING_FLAG} "$ZYMAIL_ENTRY" "$@"\n`;
}

export function writeCliWrapper({ paths, nodePath = process.execPath, platform = process.platform } = {}) {
  const pathApi = pathApiFor(platform);
  mkdirSync(pathApi.dirname(paths.wrapperPath), { recursive: true });
  const content = createCliWrapperContent({ paths, nodePath, platform });
  const temporary = `${paths.wrapperPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o755 });
  if (platform !== "win32") chmodSync(temporary, 0o755);
  replacePath(temporary, paths.wrapperPath, { platform });
  return paths.wrapperPath;
}
