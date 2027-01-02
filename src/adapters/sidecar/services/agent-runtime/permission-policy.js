/**
 * Default-Deny ACP `session/request_permission` policy engine and per-turn
 * interactive approval controller (02 §3.2, 04 §5.4 #5, 06 §7.1–7.2).
 *
 * Key invariants:
 * - NEVER selects `allow_always` or `reject_always`.
 * - L1 auto-allow and `allow_session` cache hits do NOT consume
 *   `MAX_PERMISSIONS_PER_TURN`.
 * - 11th L2 interactive request is fast-rejected BEFORE inserting into
 *   `pendingPermissions` Map (zero `0 -> 1 -> 0` turn timer flicker).
 * - `0 -> 1` pauses the 180s turn timer; `1 -> 2..10` does NOT overwrite
 *   `remainingTurnBudgetMs`; `1 -> 0` resumes the timer.
 * - Each pending `reqId` holds an independent 120s timeout with
 *   first-writer-wins arbitration.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLI_POLICY_LEVELS,
  parseAndClassifyZyMailCommand,
  tokenizeShellCommand,
} from "../../../../domain/agent-handoff/cli-command-policy.js";
import { WorkspaceError } from "../../../../domain/errors.js";
import { isStoredAttachmentPathAllowed } from "../../../../services/agent-spam-guard.js";
import {
  hasSymlinkSegmentInsideRoot,
  isForbiddenZymailWriteTarget,
  isPathInsideOrEqual,
  joinRawPreservingTraversal,
} from "../../../../services/agent-workspace-path.js";
import {
  COMMAND_DISPLAY_MAX_CHARS,
  MAX_PERMISSIONS_PER_TURN,
  PERMISSION_WAIT_TIMEOUT_MS,
} from "./constants.js";
import { sanitizeDisplayText, sanitizeToolTitle } from "./utils.js";

function pathApiFor(platform = process.platform) {
  return platform === "win32" ? win32Path : posixPath;
}

function normalizePathKey(targetPath, platform = process.platform) {
  return platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

const VALID_USER_DECISIONS = new Set(["allow_once", "allow_session", "deny"]);
const READ_TOOL_KINDS = new Set(["read"]);
const WRITE_TOOL_KINDS = new Set(["edit", "write", "create", "delete"]);

function extractCommandFieldCandidate(value) {
  if (typeof value === "string" && value.trim().length > 0) {
    return { raw: value.trim(), display: value.trim() };
  }
  if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")) {
    return { raw: value, display: value.join(" ") };
  }
  return null;
}

function normalizeCandidateTokens(raw, { platform = process.platform } = {}) {
  if (Array.isArray(raw)) {
    return raw;
  }
  const lexed = tokenizeShellCommand(raw, { platform });
  return lexed.ok ? lexed.tokens : null;
}

function tokenArraysEqual(a, b) {
  return Array.isArray(a)
    && Array.isArray(b)
    && a.length === b.length
    && a.every((tok, idx) => tok === b[idx]);
}

function extractCommandInputs(rawInput, { platform = process.platform } = {}) {
  if (!rawInput || typeof rawInput !== "object") {
    return { hasCommandInput: false, ambiguous: false, commandInput: null, display: "" };
  }

  const hasArgs = Object.hasOwn(rawInput, "args") && rawInput.args !== undefined && rawInput.args !== null;
  const hasArguments = Object.hasOwn(rawInput, "arguments") && rawInput.arguments !== undefined && rawInput.arguments !== null;
  let extraArgs = null;
  let invalidExtraArgs = false;

  const validateArgsArray = (val) => Array.isArray(val) && val.every((part) => typeof part === "string");
  if (hasArgs || hasArguments) {
    if (hasArgs && !validateArgsArray(rawInput.args)) {
      invalidExtraArgs = true;
    }
    if (hasArguments && !validateArgsArray(rawInput.arguments)) {
      invalidExtraArgs = true;
    }
    if (!invalidExtraArgs && hasArgs && hasArguments && !tokenArraysEqual(rawInput.args, rawInput.arguments)) {
      invalidExtraArgs = true;
    }
    if (!invalidExtraArgs) {
      extraArgs = hasArgs ? [...rawInput.args] : [...rawInput.arguments];
    }
  }

  const candidates = [];
  for (const key of ["command", "argv", "cmd"]) {
    const hasField = Object.hasOwn(rawInput, key)
      && rawInput[key] !== undefined
      && rawInput[key] !== null
      && !(typeof rawInput[key] === "string" && rawInput[key].trim() === "")
      && !(Array.isArray(rawInput[key]) && rawInput[key].length === 0);
    if (!hasField) continue;

    if (key === "argv" && !Array.isArray(rawInput[key])) {
      candidates.push({ key, invalid: true, raw: rawInput[key], display: String(rawInput[key]) });
      continue;
    }
    const extracted = extractCommandFieldCandidate(rawInput[key]);
    if (!extracted) {
      candidates.push({ key, invalid: true, raw: rawInput[key], display: String(rawInput[key]) });
    } else {
      candidates.push({ key, invalid: false, ...extracted });
    }
  }

  if (candidates.length === 0) {
    if (hasArgs || hasArguments) {
      return {
        hasCommandInput: true,
        ambiguous: true,
        commandInput: null,
        display: invalidExtraArgs ? "[invalid args]" : extraArgs.join(" "),
      };
    }
    return { hasCommandInput: false, ambiguous: false, commandInput: null, display: "" };
  }

  if (invalidExtraArgs) {
    return {
      hasCommandInput: true,
      ambiguous: true,
      commandInput: null,
      display: candidates.map((c) => c.display).filter(Boolean).join(" | "),
    };
  }

  if (candidates.some((c) => c.invalid)) {
    return {
      hasCommandInput: true,
      ambiguous: true,
      commandInput: null,
      display: candidates.map((c) => c.display).filter(Boolean).join(" | "),
    };
  }

  if (extraArgs !== null) {
    // Reject `argv` paired with non-empty `args`/`arguments` when no `command`/`cmd` is present.
    const hasCmdOrCommand = candidates.some((c) => c.key === "command" || c.key === "cmd");
    if (!hasCmdOrCommand && extraArgs.length > 0) {
      return {
        hasCommandInput: true,
        ambiguous: true,
        commandInput: null,
        display: `${candidates[0].display} ${extraArgs.join(" ")}`.trim(),
      };
    }

    const tokenLists = [];
    for (const c of candidates) {
      const parsed = normalizeCandidateTokens(c.raw, { platform });
      if (!parsed || parsed.length === 0) {
        return {
          hasCommandInput: true,
          ambiguous: true,
          commandInput: null,
          display: candidates.map((item) => item.display).filter(Boolean).join(" | "),
        };
      }
      if (c.key === "command" || c.key === "cmd") {
        if (typeof c.raw === "string" && extraArgs.length > 0 && parsed.length > 1) {
          return {
            hasCommandInput: true,
            ambiguous: true,
            commandInput: null,
            display: candidates.map((item) => item.display).filter(Boolean).join(" | "),
          };
        }
        tokenLists.push([...parsed, ...extraArgs]);
      } else {
        tokenLists.push(parsed);
      }
    }

    const firstTokens = tokenLists[0];
    const allMatch = tokenLists.every((tokens) => tokenArraysEqual(tokens, firstTokens));
    if (!allMatch) {
      return {
        hasCommandInput: true,
        ambiguous: true,
        commandInput: null,
        display: candidates.map((c) => c.display).filter(Boolean).join(" | "),
      };
    }

    return {
      hasCommandInput: true,
      ambiguous: false,
      commandInput: firstTokens,
      display: firstTokens.join(" "),
    };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    return { hasCommandInput: true, ambiguous: false, commandInput: only.raw, display: only.display };
  }

  // Multiple command fields present (e.g., command + argv or command + cmd):
  // fail-closed unless every field parses to the exact same token array.
  const tokenLists = candidates.map((c) => normalizeCandidateTokens(c.raw, { platform }));
  const firstTokens = tokenLists[0];
  const allMatch = Boolean(firstTokens)
    && tokenLists.every((tokens) => tokenArraysEqual(tokens, firstTokens));

  if (!allMatch) {
    return {
      hasCommandInput: true,
      ambiguous: true,
      commandInput: null,
      display: candidates.map((c) => c.display).filter(Boolean).join(" | "),
    };
  }

  return {
    hasCommandInput: true,
    ambiguous: false,
    commandInput: candidates[0].raw,
    display: candidates[0].display,
  };
}

function formatCommandDisplay(rawInput, fallback, home, platform = process.platform) {
  const extracted = extractCommandInputs(rawInput, { platform });
  let raw = extracted.display;
  if (!raw && typeof fallback === "string") {
    raw = fallback;
  }
  return sanitizeDisplayText(raw, { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
}

/**
 * Select a strict ACP v1 `RequestPermissionResponse` from `options[]`.
 *
 * Security redline:
 * - `"allow_once"` ONLY selects `kind === "allow_once"`. If absent, fails
 *   closed to `"reject_once"` (NEVER `"allow_always"`).
 * - `"reject_once"` ONLY selects `kind === "reject_once"`. If absent, returns
 *   `{ outcome: { outcome: "cancelled" } }` (NEVER `"reject_always"`).
 * - `"cancelled"` always returns `{ outcome: { outcome: "cancelled" } }`.
 */
export function selectPermissionOption(options, mode) {
  const list = Array.isArray(options) ? options : [];

  if (mode === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  if (mode === "allow_once") {
    const allowOpt = list.find(
      (opt) => opt && opt.kind === "allow_once" && typeof opt.optionId === "string" && opt.optionId.length > 0,
    );
    if (allowOpt) {
      return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
    }
    // Fail-closed if agent omits `allow_once`: never select `allow_always`.
    return selectPermissionOption(list, "reject_once");
  }

  if (mode === "reject_once") {
    const rejectOpt = list.find(
      (opt) => opt && opt.kind === "reject_once" && typeof opt.optionId === "string" && opt.optionId.length > 0,
    );
    if (rejectOpt) {
      return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  return { outcome: { outcome: "cancelled" } };
}

const SINGLE_PATH_KEYS = Object.freeze([
  "path",
  "file_path",
  "filePath",
  "targetPath",
  "target_path",
  "target",
  "destination",
  "dest",
  "destination_path",
  "destinationPath",
  "dest_path",
  "output",
  "output_path",
  "outputPath",
  "file",
  "filename",
  "uri",
  "source",
  "sourcePath",
  "source_path",
  "from",
  "oldPath",
  "old_path",
  "src",
  "newPath",
  "new_path",
  "to",
  "move_path",
  "movePath",
]);

const PATCH_KEYS = Object.freeze([
  "patch",
  "diff",
  "patchText",
  "patch_text",
  "unified_diff",
  "unifiedDiff",
]);

function normalizeCandidatePathString(rawValue, { isUri = false } = {}) {
  if (typeof rawValue !== "string") return { ok: false, path: null };
  const trimmed = rawValue.trim();
  if (!trimmed) return { ok: true, path: null };
  if (/[\0\r\n]/.test(trimmed)) return { ok: false, path: null };
  if (/^file:/iu.test(trimmed)) {
    try {
      return { ok: true, path: fileURLToPath(trimmed) };
    } catch {
      return { ok: false, path: null };
    }
  }
  if (isUri && /^[a-z][a-z0-9+.-]+:/iu.test(trimmed)) {
    return { ok: false, path: null };
  }
  return { ok: true, path: trimmed };
}

function extractPathsFromPatchText(patchText) {
  if (typeof patchText !== "string") {
    return { ok: false, paths: [] };
  }
  if (!patchText.trim()) {
    return { ok: false, paths: [] };
  }
  if (patchText.includes("\0")) {
    return { ok: false, paths: [] };
  }

  const normalized = patchText.replace(/\r\n?/g, "\n");
  if (
    /(?:^|\n)(?:new file |old |new )?mode 120000\b/u.test(normalized)
    || /(?:^|\n)GIT binary patch\b/u.test(normalized)
    || /^Index:/mu.test(normalized)
    || /^\*\*\* (?!Begin Patch$|End Patch$|End of File$|Update File:|Add File:|Delete File:|Move to:)/mu.test(normalized)
  ) {
    return { ok: false, paths: [] };
  }

  const extracted = [];
  const lines = normalized.split("\n");

  const stripDiffPrefix = (raw, prefix) => {
    const cleaned = raw.split("\t")[0].trim();
    if (!cleaned) return null;
    if (cleaned === "/dev/null") return "/dev/null";
    if (cleaned.startsWith("\"") || cleaned.endsWith("\"")) {
      // Quoted git diff paths may contain octal/C escapes; fail closed rather than misparsing.
      return { invalid: true };
    }
    if (prefix && cleaned.startsWith(prefix)) {
      return cleaned.slice(prefix.length);
    }
    return cleaned;
  };

  for (const line of lines) {
    const applyPatchMatch = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/u.exec(line);
    if (applyPatchMatch) {
      const target = applyPatchMatch[1].trim();
      if (!target || target.startsWith("\"")) return { ok: false, paths: [] };
      extracted.push(target);
      continue;
    }

    if (line.startsWith("diff --git ")) {
      const gitDiffMatch = /^diff --git (\S+) (\S+)$/u.exec(line);
      if (!gitDiffMatch) return { ok: false, paths: [] };
      const left = stripDiffPrefix(gitDiffMatch[1], "a/");
      const right = stripDiffPrefix(gitDiffMatch[2], "b/");
      if (!left || !right || left.invalid || right.invalid) return { ok: false, paths: [] };
      if (left !== "/dev/null") extracted.push(left);
      if (right !== "/dev/null") extracted.push(right);
      continue;
    }

    const headerMatch = /^(---|\+\+\+)[ \t]+(.+)$/u.exec(line);
    if (headerMatch) {
      const prefix = headerMatch[1] === "---" ? "a/" : "b/";
      const parsed = stripDiffPrefix(headerMatch[2], prefix);
      if (!parsed || parsed.invalid) return { ok: false, paths: [] };
      if (parsed !== "/dev/null") extracted.push(parsed);
      continue;
    }

    const renameOrCopy = /^(?:rename from|rename to|copy from|copy to)\s+(.+)$/u.exec(line);
    if (renameOrCopy) {
      const parsed = stripDiffPrefix(renameOrCopy[1], null);
      if (!parsed || parsed.invalid || parsed === "/dev/null") return { ok: false, paths: [] };
      extracted.push(parsed);
    }
  }

  if (extracted.length === 0) {
    return { ok: false, paths: [] };
  }
  if (extracted.some((p) => p.split(/[\\/]/).includes(".."))) {
    return { ok: false, paths: [] };
  }
  return { ok: true, paths: [...new Set(extracted)] };
}

function collectCandidatePaths(toolCall) {
  const paths = [];
  let hasInvalidPath = false;
  let unverifiablePatch = false;
  const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : null;

  const pushPathValue = (value, opts = {}) => {
    const res = normalizeCandidatePathString(value, opts);
    if (!res.ok) {
      hasInvalidPath = true;
      return false;
    }
    if (res.path) {
      paths.push(res.path);
      return true;
    }
    return false;
  };

  const collectObjectPathKeys = (obj) => {
    let foundAny = false;
    for (const key of SINGLE_PATH_KEYS) {
      if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) continue;
      const isUri = key === "uri";
      if (typeof obj[key] !== "string") {
        hasInvalidPath = true;
        continue;
      }
      if (pushPathValue(obj[key], { isUri })) {
        foundAny = true;
      }
    }
    return foundAny;
  };

  const isPlainObject = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  };

  const collectObjectPatchKeys = (obj) => {
    let foundAny = false;
    for (const patchKey of PATCH_KEYS) {
      if (!Object.hasOwn(obj, patchKey) || obj[patchKey] === undefined || obj[patchKey] === null) continue;
      foundAny = true;
      const parsedPatch = extractPathsFromPatchText(obj[patchKey]);
      if (!parsedPatch.ok) {
        unverifiablePatch = true;
      } else {
        for (const p of parsedPatch.paths) {
          pushPathValue(p);
        }
      }
    }
    return foundAny;
  };

  const visitedContentBlocks = new WeakSet();
  const MAX_CONTENT_DEPTH = 16;
  const collectContentBlock = (block, depth = 0) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return;
    if (depth > MAX_CONTENT_DEPTH || visitedContentBlocks.has(block)) {
      hasInvalidPath = true;
      return;
    }
    visitedContentBlocks.add(block);
    if (block.type === "diff") {
      if (typeof block.path !== "string" || !block.path.trim()) {
        hasInvalidPath = true;
      } else {
        pushPathValue(block.path);
      }
      return;
    }
    if (block.type === "resource_link") {
      if (typeof block.uri !== "string" || !block.uri.trim()) {
        hasInvalidPath = true;
      } else {
        pushPathValue(block.uri, { isUri: true });
      }
    } else if (Object.hasOwn(block, "uri") && block.uri !== undefined && block.uri !== null) {
      pushPathValue(block.uri, { isUri: true });
    }
    if (Object.hasOwn(block, "path") && block.path !== undefined && block.path !== null) {
      pushPathValue(block.path);
    }
    if (block.type === "resource") {
      if (!block.resource || typeof block.resource !== "object" || Array.isArray(block.resource)
        || typeof block.resource.uri !== "string" || !block.resource.uri.trim()) {
        hasInvalidPath = true;
      } else {
        pushPathValue(block.resource.uri, { isUri: true });
      }
    } else if (block.resource && typeof block.resource === "object" && !Array.isArray(block.resource)) {
      if (Object.hasOwn(block.resource, "uri") && block.resource.uri !== undefined && block.resource.uri !== null) {
        pushPathValue(block.resource.uri, { isUri: true });
      }
    }
    if (block.resource && typeof block.resource === "object" && !Array.isArray(block.resource)) {
      if (Object.hasOwn(block.resource, "path") && block.resource.path !== undefined && block.resource.path !== null) {
        pushPathValue(block.resource.path);
      }
    }
    if (block.type === "content" || isPlainObject(block.content)) {
      collectContentBlock(block.content, depth + 1);
    }
  };

  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === "object") {
        if (typeof loc.path === "string" && loc.path.trim()) {
          pushPathValue(loc.path);
        }
        if (typeof loc.uri === "string" && loc.uri.trim()) {
          pushPathValue(loc.uri, { isUri: true });
        }
      }
    }
  }

  if (Array.isArray(toolCall?.content)) {
    for (const item of toolCall.content) {
      collectContentBlock(item, 0);
    }
  }

  if (rawInput) {
    collectObjectPathKeys(rawInput);

    for (const listKey of ["paths", "files", "edits", "changes"]) {
      if (!Object.hasOwn(rawInput, listKey) || rawInput[listKey] === undefined || rawInput[listKey] === null) continue;
      const val = rawInput[listKey];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === "string") {
            pushPathValue(item);
          } else if (item && typeof item === "object" && !Array.isArray(item)) {
            const foundPath = collectObjectPathKeys(item);
            const foundPatch = collectObjectPatchKeys(item);
            if (!foundPath && !foundPatch && (listKey === "files" || listKey === "changes")) {
              hasInvalidPath = true;
            }
          } else {
            hasInvalidPath = true;
          }
        }
      } else if (listKey === "changes" && val && typeof val === "object") {
        for (const [key, entry] of Object.entries(val)) {
          pushPathValue(key, { isUri: /^file:/iu.test(key) });
          if (!isPlainObject(entry)) {
            hasInvalidPath = true;
            continue;
          }
          collectObjectPathKeys(entry);
          collectObjectPatchKeys(entry);
        }
      } else {
        hasInvalidPath = true;
      }
    }

    collectObjectPatchKeys(rawInput);

    if (typeof rawInput.input === "string") {
      if (/^(?:diff --git |\*\*\* (?:Begin Patch|Update File:|Add File:|Delete File:|Move to:)|(?:---|\+\+\+)[ \t]|(?:rename|copy) (?:from|to)\s|Index:|GIT binary patch\b|(?:new file |old |new )?mode 120000\b)/mu.test(rawInput.input)) {
        const parsedPatch = extractPathsFromPatchText(rawInput.input);
        if (!parsedPatch.ok) {
          unverifiablePatch = true;
        } else {
          for (const p of parsedPatch.paths) {
            pushPathValue(p);
          }
        }
      }
    }
  }

  return {
    paths: [...new Set(paths)],
    hasInvalidPath,
    unverifiablePatch,
  };
}

function resolveExecutablePathSafely(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  const segments = trimmed.split(/[\\/]/);
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  const pathApi = pathApiFor(platform);
  const resolved = pathApi.resolve(trimmed);
  if (platform !== process.platform) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalizeAllowedExecutablePaths(allowedExecutablePaths, { platform = process.platform } = {}) {
  const rawList = Array.isArray(allowedExecutablePaths)
    ? allowedExecutablePaths
    : (allowedExecutablePaths instanceof Set ? [...allowedExecutablePaths] : null);
  if (!rawList || rawList.length === 0) return null;

  const pathApi = pathApiFor(platform);
  const out = new Set();
  for (const entry of rawList) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const trimmed = entry.trim();
    const resolved = pathApi.resolve(trimmed);
    out.add(resolved);
    if (platform === process.platform) {
      try {
        out.add(realpathSync(resolved));
      } catch {
        // Entry may not exist on disk yet (e.g. unit test fixture); keep resolved path.
      }
    }
  }
  return out.size > 0 ? [...out] : null;
}

function validateRawInputWorkingDirectory(rawInput, sessionCwd, platform = process.platform) {
  if (!rawInput || typeof rawInput !== "object") {
    return { ok: true, effectiveCwd: sessionCwd, reason: null };
  }

  const keys = ["cwd", "workdir", "workingDirectory"];
  const supplied = [];
  for (const key of keys) {
    if (!Object.hasOwn(rawInput, key) || rawInput[key] === undefined || rawInput[key] === null) continue;
    if (typeof rawInput[key] !== "string") {
      return { ok: false, effectiveCwd: null, reason: "invalid_working_directory" };
    }
    const trimmed = rawInput[key].trim();
    if (!trimmed) continue;
    if (/[\0\r\n]/.test(trimmed)) {
      return { ok: false, effectiveCwd: null, reason: "invalid_working_directory" };
    }
    supplied.push(trimmed);
  }

  if (supplied.length === 0) {
    return { ok: true, effectiveCwd: sessionCwd, reason: null };
  }

  if (!sessionCwd) {
    return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
  }
  let realCwd;
  try {
    realCwd = realpathSync(sessionCwd);
  } catch {
    return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
  }

  const pathApi = pathApiFor(platform);
  let resolvedCommon = null;
  for (const rawDir of supplied) {
    const rawForFs = joinRawPreservingTraversal(realCwd, rawDir, platform);
    const absDir = pathApi.isAbsolute(rawDir) ? pathApi.resolve(rawDir) : pathApi.resolve(realCwd, rawDir);
    if (hasSymlinkSegmentInsideRoot(realCwd, rawForFs, { allowMissingLeaf: false, allowRoot: true, platform })) {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    let rawStat;
    let absStat;
    try {
      rawStat = lstatSync(rawForFs);
      absStat = lstatSync(absDir);
    } catch {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    if (rawStat.isSymbolicLink() || absStat.isSymbolicLink()) {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    let realRaw;
    let realAbs;
    try {
      realRaw = realpathSync(rawForFs);
      realAbs = realpathSync(absDir);
      if (!statSync(realRaw).isDirectory()) {
        return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
      }
    } catch {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    const normRaw = normalizePathKey(realRaw, platform);
    const normAbs = normalizePathKey(realAbs, platform);
    if (normRaw !== normAbs) {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    if (!isPathInsideOrEqual(realRaw, realCwd, platform)) {
      return { ok: false, effectiveCwd: null, reason: "working_directory_outside_cwd" };
    }
    if (resolvedCommon !== null) {
      const normCommon = normalizePathKey(resolvedCommon, platform);
      if (normCommon !== normRaw) {
        return { ok: false, effectiveCwd: null, reason: "invalid_working_directory" };
      }
    } else {
      resolvedCommon = realRaw;
    }
  }

  return { ok: true, effectiveCwd: resolvedCommon || realCwd, reason: null };
}

/**
 * Verify a raw write path has no symlinks or `..` escapes inside `realCwd`,
 * allowing missing trailing directories/leaf once inside `realCwd`.
 */
function hasRawWriteTraversalViolation(realCwd, rawForFs, platform = process.platform) {
  const pathApi = pathApiFor(platform);
  const normRoot = normalizePathKey(pathApi.resolve(realCwd), platform);
  const rootPrefix = pathApi.parse(rawForFs).root;
  if (!rootPrefix) return true;
  const segments = rawForFs.slice(rootPrefix.length).split(/[\\/]+/u).filter(Boolean);

  let current = rootPrefix;
  let insideRoot = false;
  let sawMissing = false;
  const relativeSegments = [];

  for (const seg of segments) {
    if (!insideRoot) {
      if (seg === ".") continue;
      current = joinRawPreservingTraversal(current, seg, platform);
      let realCurrent;
      try {
        realCurrent = realpathSync(current);
      } catch {
        continue;
      }
      if (normalizePathKey(realCurrent, platform) === normRoot) {
        try {
          if (lstatSync(current).isSymbolicLink()) return true;
        } catch {
          return true;
        }
        insideRoot = true;
        current = realCwd;
      }
      continue;
    }

    if (seg === ".") continue;
    if (seg === "..") {
      if (sawMissing || relativeSegments.length === 0) return true;
      relativeSegments.pop();
      current = relativeSegments.length > 0 ? pathApi.join(realCwd, ...relativeSegments) : realCwd;
      continue;
    }

    if (!sawMissing) {
      const nextPath = joinRawPreservingTraversal(current, seg, platform);
      try {
        const stat = lstatSync(nextPath);
        if (stat.isSymbolicLink()) return true;
      } catch (error) {
        if (error?.code !== "ENOENT") return true;
        sawMissing = true;
      }
      current = nextPath;
    }
    relativeSegments.push(seg);
  }

  return !insideRoot || relativeSegments.length === 0;
}

/**
 * Verify a write target path stays strictly inside `realCwd`, even if the leaf
 * file or intermediate subdirectories do not yet exist, while rejecting any
 * symlink along the path or Windows `zy-mail` binary hijack targets.
 */
function isWriteTargetStrictlyInsideCwd(targetPath, sessionCwd, platform = process.platform, baseCwd = null) {
  if (!targetPath || !sessionCwd) return false;
  let realCwd;
  try {
    realCwd = realpathSync(sessionCwd);
  } catch {
    return false;
  }

  let effectiveBase = realCwd;
  if (baseCwd) {
    try {
      effectiveBase = realpathSync(baseCwd);
    } catch {
      return false;
    }
    if (!isPathInsideOrEqual(effectiveBase, realCwd, platform)) return false;
  }

  const pathApi = pathApiFor(platform);
  const rawForFs = joinRawPreservingTraversal(effectiveBase, targetPath, platform);
  const resolvedTarget = pathApi.isAbsolute(targetPath)
    ? pathApi.resolve(targetPath)
    : pathApi.resolve(effectiveBase, targetPath);

  if (isForbiddenZymailWriteTarget(targetPath, { platform }) || isForbiddenZymailWriteTarget(resolvedTarget, { platform })) {
    return false;
  }

  if (hasRawWriteTraversalViolation(realCwd, rawForFs, platform)) {
    return false;
  }

  // Walk upward to the deepest existing ancestor.
  let current = resolvedTarget;
  const missingSegments = [];
  while (true) {
    let lstat;
    try {
      lstat = lstatSync(current);
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
      const parent = pathApi.dirname(current);
      if (parent === current) return false;
      missingSegments.push(current.slice(parent.length).replace(/^[\\/]+/u, ""));
      current = parent;
      continue;
    }

    if (lstat.isSymbolicLink()) return false;

    let realAncestor;
    try {
      realAncestor = realpathSync(current);
    } catch {
      return false;
    }
    if (!isPathInsideOrEqual(realAncestor, realCwd, platform)) return false;

    const finalPath = missingSegments.length > 0
      ? pathApi.resolve(realAncestor, ...missingSegments.reverse())
      : realAncestor;
    if (isForbiddenZymailWriteTarget(finalPath, { platform })) {
      return false;
    }
    const rel = pathApi.relative(normalizePathKey(realCwd, platform), normalizePathKey(finalPath, platform));
    return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !pathApi.isAbsolute(rel);
  }
}

/**
 * Verify a pure file read target is either strictly inside `sessionCwd` or
 * inside `attachmentRoot` and authorized by `isStoredAttachmentPathAllowed`.
 */
function isReadTargetAllowed(targetPath, { sessionCwd, baseCwd = null, attachmentRoot, db, platform = process.platform }) {
  if (!targetPath || !sessionCwd) return false;
  let realCwd;
  try {
    realCwd = realpathSync(sessionCwd);
  } catch {
    return false;
  }

  let effectiveBase = realCwd;
  if (baseCwd) {
    try {
      effectiveBase = realpathSync(baseCwd);
    } catch {
      return false;
    }
    if (!isPathInsideOrEqual(effectiveBase, realCwd, platform)) return false;
  }

  const pathApi = pathApiFor(platform);
  const rawForFs = joinRawPreservingTraversal(effectiveBase, targetPath, platform);
  const resolvedTarget = pathApi.isAbsolute(targetPath)
    ? pathApi.resolve(targetPath)
    : pathApi.resolve(effectiveBase, targetPath);

  let realRaw;
  let realTarget;
  try {
    realRaw = realpathSync(rawForFs);
    realTarget = realpathSync(resolvedTarget);
    if (!statSync(realTarget).isFile()) return false;
  } catch {
    return false;
  }

  if (normalizePathKey(realRaw, platform) !== normalizePathKey(realTarget, platform)) {
    return false;
  }

  if (isPathInsideOrEqual(realTarget, realCwd, platform)) {
    return !hasSymlinkSegmentInsideRoot(realCwd, rawForFs, { allowMissingLeaf: false, allowRoot: false, platform });
  }

  if (attachmentRoot) {
    try {
      const realAttachmentRoot = realpathSync(attachmentRoot);
      if (isPathInsideOrEqual(realTarget, realAttachmentRoot, platform)) {
        if (hasSymlinkSegmentInsideRoot(realAttachmentRoot, rawForFs, { allowMissingLeaf: false, allowRoot: false, platform })) {
          return false;
        }
        return isStoredAttachmentPathAllowed(db, realTarget, { attachmentRoot: realAttachmentRoot });
      }
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Classify an ACP `session/request_permission` `params.toolCall` into L1
 * (auto-allow), L2 (interactive prompt), or L3 (default-deny).
 */
export function classifyToolCallPermission({
  toolCall,
  sessionCwd,
  attachmentRoot,
  db,
  home = "",
  platform = process.platform,
  allowedExecutablePaths = null,
} = {}) {
  if (!toolCall || typeof toolCall !== "object") {
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: "Blocked request",
      commandDisplay: "",
      reason: "unparseable_tool_call",
      hint: null,
    };
  }

  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : null;
  const commandExtracted = extractCommandInputs(rawInput, { platform });
  const hasCommandInput = commandExtracted.hasCommandInput;
  const collectedPaths = collectCandidatePaths(toolCall);
  const candidatePaths = collectedPaths.paths;

  // Validate explicit working directory overrides (`cwd` / `workdir` / `workingDirectory`).
  const cwdCheck = validateRawInputWorkingDirectory(rawInput, sessionCwd, platform);
  if (!cwdCheck.ok) {
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: sanitizeToolTitle(toolCall.title || "Blocked request", { home }),
      commandDisplay: formatCommandDisplay(rawInput, candidatePaths.join(", "), home, platform),
      reason: cwdCheck.reason || "working_directory_outside_cwd",
      hint: null,
    };
  }
  const effectiveCwd = cwdCheck.effectiveCwd;

  // Fail-closed if patch/diff payload could not be statically verified.
  if (collectedPaths.unverifiablePatch) {
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: sanitizeToolTitle(toolCall.title || "Blocked patch operation", { home }),
      commandDisplay: sanitizeDisplayText(candidatePaths.join(", "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS }),
      reason: "unverifiable_patch_target",
      hint: null,
    };
  }

  // Reject ambiguous mixed operations (e.g. read/write tool carrying shell command).
  if (hasCommandInput && (READ_TOOL_KINDS.has(kind) || WRITE_TOOL_KINDS.has(kind))) {
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: sanitizeToolTitle(toolCall.title || "Blocked ambiguous operation", { home }),
      commandDisplay: formatCommandDisplay(rawInput, candidatePaths.join(", "), home, platform),
      reason: "mixed_tool_operation",
      hint: null,
    };
  }

  // Case 1: Command execution (`execute` or explicit command/argv/cmd input).
  if (hasCommandInput || kind === "execute") {
    if (!hasCommandInput) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: sanitizeToolTitle(toolCall.title || "Blocked command", { home }),
        commandDisplay: "",
        reason: "missing_command_input",
        hint: null,
      };
    }

    const commandDisplay = formatCommandDisplay(rawInput, "", home, platform);
    if (commandExtracted.ambiguous) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: sanitizeToolTitle(toolCall.title || "Blocked ambiguous command", { home }),
        commandDisplay,
        reason: "ambiguous_command_input",
        hint: null,
      };
    }

    const canonicalAllowedExecs = canonicalizeAllowedExecutablePaths(allowedExecutablePaths, { platform });
    const classified = parseAndClassifyZyMailCommand(commandExtracted.commandInput, {
      allowedExecutablePaths: canonicalAllowedExecs,
      platform,
      resolvePath: (rawPath) => resolveExecutablePathSafely(rawPath, { platform }),
    });

    if (!classified.ok || classified.level === CLI_POLICY_LEVELS.L3) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: classified.scopeKey || "default:deny",
        title: sanitizeToolTitle(toolCall.title || "Blocked command", { home }),
        commandDisplay,
        reason: classified.reason || "blocked_l3",
        hint: classified.hint || null,
      };
    }

    if (classified.level === CLI_POLICY_LEVELS.L1) {
      return {
        level: CLI_POLICY_LEVELS.L1,
        decision: "allow",
        scopeKey: classified.scopeKey,
        title: sanitizeToolTitle(toolCall.title || `Read: ${classified.scopeKey}`, { home }),
        commandDisplay,
        reason: classified.reason,
        hint: null,
      };
    }

    return {
      level: CLI_POLICY_LEVELS.L2,
      decision: "prompt",
      scopeKey: classified.scopeKey,
      title: sanitizeToolTitle(toolCall.title || `Action: ${classified.scopeKey}`, { home }),
      commandDisplay,
      reason: classified.reason,
      hint: null,
    };
  }

  // Case 2: Pure read-only file access (`kind === "read"`).
  if (READ_TOOL_KINDS.has(kind)) {
    const display = sanitizeDisplayText(candidatePaths.join(", "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
    if (collectedPaths.hasInvalidPath || candidatePaths.length === 0) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: sanitizeToolTitle(toolCall.title || "Blocked file read", { home }),
        commandDisplay: display,
        reason: collectedPaths.hasInvalidPath ? "invalid_file_path" : "missing_file_path",
        hint: null,
      };
    }
    const allAllowed = candidatePaths.every((p) =>
      isReadTargetAllowed(p, { sessionCwd, baseCwd: effectiveCwd, attachmentRoot, db, platform }),
    );
    if (allAllowed) {
      return {
        level: CLI_POLICY_LEVELS.L1,
        decision: "allow",
        scopeKey: "file:read",
        title: sanitizeToolTitle(toolCall.title || "Read file", { home }),
        commandDisplay: display,
        reason: "allowed_l1_file_read",
        hint: null,
      };
    }
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: sanitizeToolTitle(toolCall.title || "Blocked file read", { home }),
      commandDisplay: display,
      reason: "file_read_outside_allowlist",
      hint: null,
    };
  }

  // Case 3: Controlled file write strictly inside the session's 0700 cwd.
  if (WRITE_TOOL_KINDS.has(kind)) {
    const display = sanitizeDisplayText(candidatePaths.join(", "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS });
    if (collectedPaths.hasInvalidPath || candidatePaths.length === 0) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: sanitizeToolTitle(toolCall.title || "Blocked file write", { home }),
        commandDisplay: display,
        reason: collectedPaths.hasInvalidPath ? "invalid_file_path" : "missing_file_path",
        hint: null,
      };
    }
    const allInsideCwd = candidatePaths.every((p) =>
      isWriteTargetStrictlyInsideCwd(p, sessionCwd, platform, effectiveCwd),
    );
    if (allInsideCwd) {
      return {
        level: CLI_POLICY_LEVELS.L2,
        decision: "prompt",
        scopeKey: "cwd:write",
        title: sanitizeToolTitle(toolCall.title || "Write file in workspace", { home }),
        commandDisplay: display,
        reason: "requires_approval_cwd_write",
        hint: null,
      };
    }
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: sanitizeToolTitle(toolCall.title || "Blocked file write", { home }),
      commandDisplay: display,
      reason: "file_write_outside_cwd",
      hint: null,
    };
  }

  // Default-Deny fallback for all unknown / ambiguous tool calls.
  return {
    level: CLI_POLICY_LEVELS.L3,
    decision: "deny",
    scopeKey: "default:deny",
    title: sanitizeToolTitle(toolCall.title || "Blocked request", { home }),
    commandDisplay: sanitizeDisplayText(candidatePaths.join(", "), { home, maxChars: COMMAND_DISPLAY_MAX_CHARS }),
    reason: "unknown_tool_kind",
    hint: null,
  };
}

/**
 * Per-turn interactive permission controller.
 *
 * Manages pending L2 requests, independent 120s per-reqId timers, `0->1` /
 * `1->0` edge callbacks for turn budget freeze/resume, pre-insert `rate_limited`
 * fast rejection, and worker-bound `allowSessionScopes`.
 */
export class TurnPermissionController {
  #runId;
  #turnIndex;
  #sessionCwd;
  #attachmentRoot;
  #db;
  #home;
  #platform;
  #allowedExecutablePaths;
  #allowSessionScopes;
  #maxPermissionsPerTurn;
  #permissionTimeoutMs;
  #onEnterWaitingPermission;
  #onLeaveWaitingPermission;
  #onAuditEvent;
  #nowFn;
  #pending = new Map();
  #interactiveCount = 0;
  #closed = false;

  constructor({
    runId,
    turnIndex,
    sessionCwd,
    attachmentRoot,
    db,
    home = "",
    platform = process.platform,
    allowedExecutablePaths = null,
    allowSessionScopes = new Set(),
    maxPermissionsPerTurn = MAX_PERMISSIONS_PER_TURN,
    permissionTimeoutMs = PERMISSION_WAIT_TIMEOUT_MS,
    onEnterWaitingPermission = null,
    onLeaveWaitingPermission = null,
    onAuditEvent = null,
    nowFn = () => Date.now(),
  } = {}) {
    this.#runId = runId;
    this.#turnIndex = turnIndex;
    this.#sessionCwd = sessionCwd;
    this.#attachmentRoot = attachmentRoot;
    this.#db = db;
    this.#home = home;
    this.#platform = platform;
    this.#allowedExecutablePaths = canonicalizeAllowedExecutablePaths(allowedExecutablePaths, { platform });
    this.#allowSessionScopes = allowSessionScopes;
    this.#maxPermissionsPerTurn = maxPermissionsPerTurn;
    this.#permissionTimeoutMs = permissionTimeoutMs;
    this.#onEnterWaitingPermission = onEnterWaitingPermission;
    this.#onLeaveWaitingPermission = onLeaveWaitingPermission;
    this.#onAuditEvent = onAuditEvent;
    this.#nowFn = nowFn;
  }

  get pendingCount() {
    return this.#pending.size;
  }

  get interactiveCount() {
    return this.#interactiveCount;
  }

  listPendingDtos() {
    return [...this.#pending.values()].map((entry) => ({ ...entry.dto }));
  }

  handlePermissionRequest(params) {
    const options = Array.isArray(params?.options) ? params.options : [];
    if (this.#closed) {
      return Promise.resolve(selectPermissionOption(options, "cancelled"));
    }
    const classified = classifyToolCallPermission({
      toolCall: params?.toolCall,
      sessionCwd: this.#sessionCwd,
      attachmentRoot: this.#attachmentRoot,
      db: this.#db,
      home: this.#home,
      platform: this.#platform,
      allowedExecutablePaths: this.#allowedExecutablePaths,
    });

    // L1 read-only: auto-allow with `allow_once`, never consumes turn quota.
    if (classified.level === CLI_POLICY_LEVELS.L1) {
      return Promise.resolve(selectPermissionOption(options, "allow_once"));
    }

    // L3 / Default-Deny: reject immediately without prompting.
    if (classified.level === CLI_POLICY_LEVELS.L3) {
      return Promise.resolve(selectPermissionOption(options, "reject_once"));
    }

    // L2: check worker-bound in-memory `allow_session` cache first.
    // Auto-allow sends `allow_once` to ACP and never consumes turn quota.
    if (classified.scopeKey && this.#allowSessionScopes.has(classified.scopeKey)) {
      return Promise.resolve(selectPermissionOption(options, "allow_once"));
    }

    const nowMs = this.#nowFn();
    const reqId = `perm_${randomBytes(8).toString("hex")}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.#permissionTimeoutMs).toISOString();
    const dto = {
      reqId,
      runId: this.#runId,
      turnIndex: this.#turnIndex,
      scopeKey: classified.scopeKey,
      title: classified.title,
      commandDisplay: classified.commandDisplay,
      createdAt,
      expiresAt,
    };

    // Fast-reject BEFORE inserting into `#pending` once per-turn limit is hit:
    // preserves 1:1 `permission_request` + `permission_resolved` audit events
    // with ZERO `0 -> 1 -> 0` turn execution timer flicker.
    if (this.#interactiveCount >= this.#maxPermissionsPerTurn) {
      this.#onAuditEvent?.("permission_request", dto);
      this.#onAuditEvent?.("permission_resolved", {
        reqId,
        decision: "deny",
        reason: "rate_limited",
      });
      return Promise.resolve(selectPermissionOption(options, "reject_once"));
    }

    this.#interactiveCount += 1;

    return new Promise((resolveRpc) => {
      const wasEmpty = this.#pending.size === 0;
      const entry = {
        dto,
        options,
        resolved: false,
        timer: null,
        resolveRpc,
      };
      this.#pending.set(reqId, entry);

      try {
        // Edge 0 -> 1: pause 180s turn timer and mark waiting_permission.
        if (wasEmpty) {
          this.#onEnterWaitingPermission?.();
        }
        this.#onAuditEvent?.("permission_request", dto);
      } catch {
        this.#pending.delete(reqId);
        if (wasEmpty) {
          try {
            this.#onLeaveWaitingPermission?.();
          } catch {
            // Best-effort cleanup when entering/auditing waiting state threw.
          }
        }
        resolveRpc(selectPermissionOption(options, "reject_once"));
        return;
      }

      entry.timer = setTimeout(() => {
        this.#settle(reqId, "deny", "timeout");
      }, Math.max(1, this.#permissionTimeoutMs));
      entry.timer.unref?.();
    });
  }

  resolvePermission(reqId, decision) {
    if (!VALID_USER_DECISIONS.has(decision)) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", `Invalid permission decision: ${String(decision)}`, {
        status: 400,
      });
    }
    const entry = this.#pending.get(reqId);
    if (!entry) {
      return { ok: false, found: false, alreadyResolved: false };
    }
    if (entry.resolved) {
      return { ok: false, found: true, alreadyResolved: true };
    }

    let reason = "user_deny";
    if (decision === "allow_once") {
      reason = "user_allow_once";
    } else if (decision === "allow_session") {
      reason = "user_allow_session";
      if (entry.dto.scopeKey) {
        this.#allowSessionScopes.add(entry.dto.scopeKey);
      }
    }

    const settled = this.#settle(reqId, decision, reason);
    if (!settled) {
      return { ok: false, found: true, alreadyResolved: true };
    }
    return { ok: true, found: true, alreadyResolved: false, remainingPending: this.#pending.size };
  }

  cancelAllPending() {
    this.#closed = true;
    const ids = [...this.#pending.keys()];
    for (const reqId of ids) {
      this.#settle(reqId, "deny", "cancelled");
    }
  }

  #settle(reqId, decision, reason) {
    const entry = this.#pending.get(reqId);
    if (!entry || entry.resolved) return false;
    entry.resolved = true;

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.#pending.delete(reqId);

    let response;
    if (reason === "cancelled") {
      response = selectPermissionOption(entry.options, "cancelled");
    } else if (decision === "allow_once" || decision === "allow_session") {
      // ALWAYS send `allow_once` to external ACP agent, never `allow_always`.
      response = selectPermissionOption(entry.options, "allow_once");
    } else {
      response = selectPermissionOption(entry.options, "reject_once");
    }

    try {
      try {
        this.#onAuditEvent?.("permission_resolved", {
          reqId,
          decision,
          reason,
        });
      } catch {
        // Never let audit callback failures deadlock ACP RPC or crash Sidecar timer.
      }

      // Edge 1 -> 0: resume 180s turn timer and switch DB back to `running`
      // (skip when settling due to run cancellation).
      if (this.#pending.size === 0 && reason !== "cancelled") {
        try {
          this.#onLeaveWaitingPermission?.();
        } catch {
          // Never let waiting-state callback failures deadlock ACP RPC or crash Sidecar timer.
        }
      }
    } finally {
      entry.resolveRpc(response);
    }
    return true;
  }
}
