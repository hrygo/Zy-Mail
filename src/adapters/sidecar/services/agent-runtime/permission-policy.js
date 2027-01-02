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
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import {
  CLI_POLICY_LEVELS,
  parseAndClassifyZyMailCommand,
  tokenizeShellCommand,
} from "../../../../domain/agent-handoff/cli-command-policy.js";
import { WorkspaceError } from "../../../../domain/errors.js";
import { isStoredAttachmentPathAllowed } from "../../../../services/agent-spam-guard.js";
import {
  COMMAND_DISPLAY_MAX_CHARS,
  MAX_PERMISSIONS_PER_TURN,
  PERMISSION_WAIT_TIMEOUT_MS,
} from "./constants.js";
import { isPathInsideOrEqual, redactHomePath } from "./env-builder.js";
import { truncateByCodePoints } from "./utils.js";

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

function normalizeCandidateTokens(raw) {
  if (Array.isArray(raw)) {
    return raw;
  }
  const lexed = tokenizeShellCommand(raw);
  return lexed.ok ? lexed.tokens : null;
}

function extractCommandInputs(rawInput) {
  if (!rawInput || typeof rawInput !== "object") {
    return { hasCommandInput: false, ambiguous: false, commandInput: null, display: "" };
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
    return { hasCommandInput: false, ambiguous: false, commandInput: null, display: "" };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only.invalid) {
      return { hasCommandInput: true, ambiguous: true, commandInput: null, display: only.display };
    }
    return { hasCommandInput: true, ambiguous: false, commandInput: only.raw, display: only.display };
  }

  // Multiple command fields present (e.g., command + argv or command + cmd):
  // fail-closed unless every field parses to the exact same token array.
  if (candidates.some((c) => c.invalid)) {
    return {
      hasCommandInput: true,
      ambiguous: true,
      commandInput: null,
      display: candidates.map((c) => c.display).filter(Boolean).join(" | "),
    };
  }

  const tokenLists = candidates.map((c) => normalizeCandidateTokens(c.raw));
  const firstTokens = tokenLists[0];
  const allMatch = Boolean(firstTokens)
    && tokenLists.every(
      (tokens) => Array.isArray(tokens)
        && tokens.length === firstTokens.length
        && tokens.every((tok, idx) => tok === firstTokens[idx]),
    );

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

function formatCommandDisplay(rawInput, fallback, home) {
  const extracted = extractCommandInputs(rawInput);
  let raw = extracted.display;
  if (!raw && typeof fallback === "string") {
    raw = fallback;
  }
  return truncateByCodePoints(redactHomePath(raw, home), COMMAND_DISPLAY_MAX_CHARS);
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

function collectCandidatePaths(toolCall) {
  const paths = [];
  const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : null;

  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc.path === "string" && loc.path.trim()) {
        paths.push(loc.path.trim());
      }
    }
  }

  if (rawInput) {
    for (const key of [
      "path",
      "file_path",
      "filePath",
      "targetPath",
      "destination",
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
    ]) {
      if (typeof rawInput[key] === "string" && rawInput[key].trim()) {
        paths.push(rawInput[key].trim());
      }
    }
    if (Array.isArray(rawInput.paths)) {
      for (const item of rawInput.paths) {
        if (typeof item === "string" && item.trim()) {
          paths.push(item.trim());
        }
      }
    }
  }

  return [...new Set(paths)];
}

/**
 * Verify a write target path stays strictly inside `realCwd`, even if the leaf
 * file or intermediate subdirectories do not yet exist, while rejecting any
 * symlink along the path that points outside `realCwd`.
 */
function isWriteTargetStrictlyInsideCwd(targetPath, sessionCwd, platform = process.platform) {
  if (!targetPath || !sessionCwd) return false;
  let realCwd;
  try {
    realCwd = realpathSync(sessionCwd);
  } catch {
    return false;
  }

  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(realCwd, targetPath);

  // Walk upward to the deepest existing ancestor.
  let current = resolvedTarget;
  const missingSegments = [];
  while (true) {
    let lstat;
    try {
      lstat = lstatSync(current);
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
      const parent = dirname(current);
      if (parent === current) return false;
      missingSegments.push(current.slice(parent.length).replace(/^[\\/]+/u, ""));
      current = parent;
      continue;
    }

    // lstatSync succeeded: fail-closed on any symlink resolution error (including
    // ENOENT dangling symlinks) or escape outside realCwd.
    if (lstat.isSymbolicLink()) {
      let realLink;
      try {
        realLink = realpathSync(current);
      } catch {
        return false;
      }
      if (!isPathInsideOrEqual(realLink, realCwd, platform)) return false;
    }

    let realAncestor;
    try {
      realAncestor = realpathSync(current);
    } catch {
      return false;
    }
    if (!isPathInsideOrEqual(realAncestor, realCwd, platform)) return false;

    const finalPath = missingSegments.length > 0
      ? resolve(realAncestor, ...missingSegments.reverse())
      : realAncestor;
    const rel = relative(realCwd, finalPath);
    // Must be strictly inside realCwd (or a file inside it, not escaping).
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }
}

/**
 * Verify a pure file read target is either strictly inside `sessionCwd` or
 * inside `attachmentRoot` and authorized by `isStoredAttachmentPathAllowed`.
 */
function isReadTargetAllowed(targetPath, { sessionCwd, attachmentRoot, db, platform = process.platform }) {
  if (!targetPath || !sessionCwd) return false;
  let realCwd;
  try {
    realCwd = realpathSync(sessionCwd);
  } catch {
    return false;
  }

  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(realCwd, targetPath);

  let realTarget;
  try {
    realTarget = realpathSync(resolvedTarget);
    if (!statSync(realTarget).isFile()) return false;
  } catch {
    return false;
  }

  if (isPathInsideOrEqual(realTarget, realCwd, platform)) {
    return true;
  }

  if (attachmentRoot) {
    try {
      const realAttachmentRoot = realpathSync(attachmentRoot);
      if (isPathInsideOrEqual(realTarget, realAttachmentRoot, platform)) {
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
  const commandExtracted = extractCommandInputs(rawInput);
  const hasCommandInput = commandExtracted.hasCommandInput;
  const candidatePaths = collectCandidatePaths(toolCall);

  // Reject ambiguous mixed operations (e.g. read/write tool carrying shell command).
  if (hasCommandInput && (READ_TOOL_KINDS.has(kind) || WRITE_TOOL_KINDS.has(kind))) {
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: String(toolCall.title || "Blocked ambiguous operation"),
      commandDisplay: formatCommandDisplay(rawInput, candidatePaths.join(", "), home),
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
        title: String(toolCall.title || "Blocked command"),
        commandDisplay: "",
        reason: "missing_command_input",
        hint: null,
      };
    }

    const commandDisplay = formatCommandDisplay(rawInput, "", home);
    if (commandExtracted.ambiguous) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: String(toolCall.title || "Blocked ambiguous command"),
        commandDisplay,
        reason: "ambiguous_command_input",
        hint: null,
      };
    }

    const classified = parseAndClassifyZyMailCommand(commandExtracted.commandInput);

    if (!classified.ok || classified.level === CLI_POLICY_LEVELS.L3) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: classified.scopeKey || "default:deny",
        title: String(toolCall.title || "Blocked command"),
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
        title: String(toolCall.title || `Read: ${classified.scopeKey}`),
        commandDisplay,
        reason: classified.reason,
        hint: null,
      };
    }

    return {
      level: CLI_POLICY_LEVELS.L2,
      decision: "prompt",
      scopeKey: classified.scopeKey,
      title: String(toolCall.title || `Action: ${classified.scopeKey}`),
      commandDisplay,
      reason: classified.reason,
      hint: null,
    };
  }

  // Case 2: Pure read-only file access (`kind === "read"`).
  if (READ_TOOL_KINDS.has(kind)) {
    const display = truncateByCodePoints(redactHomePath(candidatePaths.join(", "), home), COMMAND_DISPLAY_MAX_CHARS);
    if (candidatePaths.length === 0) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: String(toolCall.title || "Blocked file read"),
        commandDisplay: display,
        reason: "missing_file_path",
        hint: null,
      };
    }
    const allAllowed = candidatePaths.every((p) =>
      isReadTargetAllowed(p, { sessionCwd, attachmentRoot, db, platform }),
    );
    if (allAllowed) {
      return {
        level: CLI_POLICY_LEVELS.L1,
        decision: "allow",
        scopeKey: "file:read",
        title: String(toolCall.title || "Read file"),
        commandDisplay: display,
        reason: "allowed_l1_file_read",
        hint: null,
      };
    }
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: String(toolCall.title || "Blocked file read"),
      commandDisplay: display,
      reason: "file_read_outside_allowlist",
      hint: null,
    };
  }

  // Case 3: Controlled file write strictly inside the session's 0700 cwd.
  if (WRITE_TOOL_KINDS.has(kind)) {
    const display = truncateByCodePoints(redactHomePath(candidatePaths.join(", "), home), COMMAND_DISPLAY_MAX_CHARS);
    if (candidatePaths.length === 0) {
      return {
        level: CLI_POLICY_LEVELS.L3,
        decision: "deny",
        scopeKey: "default:deny",
        title: String(toolCall.title || "Blocked file write"),
        commandDisplay: display,
        reason: "missing_file_path",
        hint: null,
      };
    }
    const allInsideCwd = candidatePaths.every((p) =>
      isWriteTargetStrictlyInsideCwd(p, sessionCwd, platform),
    );
    if (allInsideCwd) {
      return {
        level: CLI_POLICY_LEVELS.L2,
        decision: "prompt",
        scopeKey: "cwd:write",
        title: String(toolCall.title || "Write file in workspace"),
        commandDisplay: display,
        reason: "requires_approval_cwd_write",
        hint: null,
      };
    }
    return {
      level: CLI_POLICY_LEVELS.L3,
      decision: "deny",
      scopeKey: "default:deny",
      title: String(toolCall.title || "Blocked file write"),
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
    title: String(toolCall.title || "Blocked request"),
    commandDisplay: truncateByCodePoints(redactHomePath(candidatePaths.join(", "), home), COMMAND_DISPLAY_MAX_CHARS),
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

      // Edge 0 -> 1: pause 180s turn timer and mark waiting_permission.
      if (wasEmpty) {
        this.#onEnterWaitingPermission?.();
      }

      this.#onAuditEvent?.("permission_request", dto);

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

    this.#onAuditEvent?.("permission_resolved", {
      reqId,
      decision,
      reason,
    });

    // Edge 1 -> 0: resume 180s turn timer and switch DB back to `running`
    // (skip when settling due to run cancellation).
    if (this.#pending.size === 0 && reason !== "cancelled") {
      this.#onLeaveWaitingPermission?.();
    }

    entry.resolveRpc(response);
    return true;
  }
}
