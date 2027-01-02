/**
 * Pure domain policy for Agent Handoff CLI command classification (L1/L2/L3).
 *
 * Zero external or non-pure Node dependencies so it stays strictly inside
 * `LAYERS.DOMAIN` and can be shared identically by the Sidecar PermissionPolicy
 * and the CLI router caller guard.
 */

import { posix as posixPath, win32 as win32Path } from "node:path";

export const AGENT_HANDOFF_CALLER = "desktop-agent-handoff";
export const AGENT_TRANSPORT_ACP = "acp";
export const AGENT_TRANSPORT_HEADLESS = "headless";

export const CLI_POLICY_LEVELS = Object.freeze({
  L1: "L1",
  L2: "L2",
  L3: "L3",
});

const LEVEL_RANK = Object.freeze({
  L1: 1,
  L2: 2,
  L3: 3,
});

export const LEADING_GLOBAL_BOOLEAN_FLAGS = Object.freeze([
  "--agent-json",
  "--json",
]);

const LEADING_GLOBAL_BOOLEAN_FLAG_SET = new Set(LEADING_GLOBAL_BOOLEAN_FLAGS);

export const COMMAND_ALIASES = Object.freeze({
  "--help": "help",
  "-h": "help",
  "--version": "version",
  "-V": "version",
});

export const SUBCOMMAND_ALIASES = Object.freeze({
  todo: Object.freeze({
    complete: "done",
  }),
});

export const SEND_REPLACEMENT_HINT = "Direct sending is blocked for external agents; use `zy-mail draft prepare` to create a draft for human approval in Zy-Mail.";

const ZYMAIL_EXECUTABLES = new Set([
  "zy-mail",
  "zy-mail.cmd",
  "zy-mail.js",
]);

function freezeDeep(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

/**
 * Explicit L1/L2/L3 classification covering all 55 commands in COMMAND_CATALOG.
 * Unknown commands and unknown subcommands always fail closed to L3.
 */
export const CLI_COMMAND_POLICY = freezeDeep({
  // ── L1 pure read-only top-level commands ───────────────────────────────
  capabilities: { level: "L1" },
  identity: { level: "L1" },
  schema: { level: "L1" },
  help: { level: "L1" },
  version: { level: "L1" },
  doctor: {
    level: "L1",
    flagOverrides: {
      "--online": "L3",
    },
  },
  migrate: {
    level: "L1",
    flagOverrides: {
      "--repair": "L3",
    },
  },

  // ── Subcommand-driven commands ─────────────────────────────────────────
  query: {
    defaultLevel: "L3",
    subcommands: {
      stats: "L1",
      search: "L1",
      show: "L1",
      thread: "L1",
      threads: "L1",
      actions: "L1",
      senders: "L1",
      related: "L1",
      delivery: "L1",
      contacts: "L1",
    },
    flagOverrides: {
      "--reconcile": "L3",
      "--remote": "L3",
    },
  },
  mail: {
    defaultLevel: "L3",
    subcommands: {
      context: "L1",
      preflight: "L1",
    },
  },
  context: {
    defaultLevel: "L3",
    subcommands: {
      bundle: "L1",
      pack: "L1",
    },
  },
  attachment: {
    defaultLevel: "L3",
    subcommands: {
      text: "L1",
      register: "L2",
      import: "L2",
      repair: "L3",
    },
    flagOverrides: {
      "--evidence-session": "L3",
    },
  },
  draft: {
    defaultLevel: "L3",
    subcommands: {
      list: "L1",
      show: "L1",
      revision: "L1",
      events: "L1",
      create: "L2",
      prepare: "L2",
      "prepare-template": "L2",
      revise: "L2",
      preview: "L2",
      cancel: "L2",
      send: "L3",
    },
  },
  todo: {
    defaultLevel: "L3",
    subcommands: {
      list: "L1",
      unclosed: "L1",
      done: "L2",
      skip: "L2",
      "close-replied": "L2",
      clear: "L2",
    },
  },
  topic: {
    defaultLevel: "L3",
    subcommands: {
      list: "L1",
      show: "L1",
      timeline: "L1",
      create: "L2",
      revise: "L2",
      link: "L2",
      unlink: "L2",
    },
  },
  situation: {
    defaultLevel: "L3",
    subcommands: {
      list: "L1",
      show: "L1",
      create: "L2",
      update: "L2",
      "attach-email": "L2",
      "attach-thread": "L2",
      "attach-action": "L2",
      "detach-action": "L2",
    },
  },
  knowledge: {
    defaultLevel: "L3",
    subcommands: {
      search: "L1",
      read: "L1",
      operation: "L1",
      projection: "L1",
      write: "L2",
      "write-confirmed": "L2",
    },
  },
  contacts: {
    defaultLevel: "L3",
    subcommands: {
      bindings: "L1",
      bind: "L2",
      unbind: "L2",
    },
  },
  template: {
    defaultLevel: "L3",
    subcommands: {
      list: "L1",
      show: "L1",
      validate: "L1",
      render: "L2",
      init: "L2",
      "signature-create": "L2",
    },
  },
  policy: {
    defaultLevel: "L3",
    subcommands: {
      status: "L1",
      pack: "L3",
      install: "L3",
      update: "L3",
      rollback: "L3",
    },
  },
  pipeline: {
    defaultLevel: "L3",
    subcommands: {
      timeline: "L1",
      verify: "L1",
      "analysis-read": "L1",
      "context-read": "L1",
      "evidence-read": "L1",
      phase: "L3",
      "evidence-open": "L3",
      "analysis-submit": "L3",
      "run-session": "L3",
    },
    flagOverrides: {
      "--evidence-session": "L3",
    },
  },
  "search-index": {
    defaultLevel: "L3",
    subcommands: {
      status: "L1",
      rebuild: "L3",
      disable: "L3",
    },
    flagOverrides: {
      "--verify": "L3",
    },
  },
  migration: {
    defaultLevel: "L3",
    subcommands: {
      inspect: "L1",
      status: "L1",
      prepare: "L3",
      refresh: "L3",
      apply: "L3",
    },
  },
  update: {
    defaultLevel: "L3",
    subcommands: {
      status: "L1",
      check: "L3",
      apply: "L3",
    },
  },
  webui: {
    defaultLevel: "L3",
    subcommands: {
      takeover: "L3",
    },
  },

  // ── L3 hard-blocked top-level commands ─────────────────────────────────
  send: { level: "L3" },
  recall: {
    level: "L3",
    flagOverrides: {
      "--preview": "L3",
      "--approval-request": "L3",
    },
  },
  "send-feishu": {
    level: "L3",
    flagOverrides: {
      "--card": "L3",
      "--file": "L3",
      "--text": "L3",
      "--reconcile": "L3",
    },
  },
  "sync-tasks": { level: "L3" },
  "sync-contacts": { level: "L3" },
  "sync-threads": { level: "L3" },
  "sync-read-state": { level: "L3" },
  fetch: { level: "L3" },
  "fetch-sent": { level: "L3" },
  "webui-sync": { level: "L3" },
  setup: { level: "L3" },
  backfill: { level: "L3" },
  "backfill-threads": { level: "L3" },
  "backfill-images": { level: "L3" },
  "backfill-attachments": { level: "L3" },
  extract: { level: "L3" },
  patrol: { level: "L3" },
  "patrol-card": { level: "L3" },
  daily: {
    level: "L3",
    flagOverrides: {
      "--fetch": "L3",
    },
  },
  "daily-workflow": { level: "L3" },
  init: {
    level: "L3",
    flagOverrides: {
      "--fetch": "L3",
    },
  },
  mechanical: {
    level: "L3",
    flagOverrides: {
      "--fetch": "L3",
    },
  },
  deploy: { level: "L3" },
  digest: { level: "L3" },
  login: { level: "L3" },
  keepalive: { level: "L3" },
  onboard: { level: "L3" },
  configure: { level: "L3" },
  "build-contacts": { level: "L3" },
  "normalize-dates": { level: "L3" },
  install: { level: "L3" },
});

/**
 * Check whether the current process (or supplied env map) was spawned by
 * Zy-Mail's desktop Agent Handoff runtime.
 */
export function isAgentHandoffCaller(env = process.env) {
  return env?.ZYMAIL_CALLER === AGENT_HANDOFF_CALLER;
}

/**
 * Check whether the current process (or supplied env map) is running under
 * the headless read-only fallback transport.
 */
export function isHeadlessAgentTransport(env = process.env) {
  return env?.ZYMAIL_AGENT_TRANSPORT === AGENT_TRANSPORT_HEADLESS;
}

const SHELL_METACHARACTER_CHECKS = Object.freeze([
  { name: "null_byte", pattern: /\0/ },
  { name: "newline", pattern: /[\n\r]/ },
  { name: "semicolon", pattern: /;/ },
  { name: "ampersand", pattern: /&/ },
  { name: "pipe", pattern: /\|/ },
  { name: "dollar_expansion", pattern: /\$/ },
  { name: "backtick", pattern: /`/ },
  { name: "bang_expansion", pattern: /!/ },
  { name: "percent_expansion", pattern: /%/ },
  { name: "redirection", pattern: /[<>]/ },
]);

/**
 * Inspect a raw shell command string for forbidden metacharacters or expansions.
 * Returns the matched pattern name, or `null` when clean.
 */
export function detectShellMetacharacter(rawCommand) {
  if (typeof rawCommand !== "string") return "non_string_command";
  for (const check of SHELL_METACHARACTER_CHECKS) {
    if (check.pattern.test(rawCommand)) return check.name;
  }
  return null;
}

/**
 * Returns true if the raw shell command string contains any forbidden shell
 * metacharacter, variable expansion, newline, or unclosed quote.
 */
export function hasShellMetacharacters(rawCommand) {
  if (detectShellMetacharacter(rawCommand) !== null) return true;
  return !tokenizeShellCommand(rawCommand).ok;
}

/**
 * Lex a raw shell command string into tokens after rejecting forbidden shell
 * metacharacters and unclosed quotes.
 */
export function tokenizeShellCommand(rawCommand) {
  if (typeof rawCommand !== "string") {
    return { ok: false, tokens: [], reason: "non_string_command" };
  }
  const metachar = detectShellMetacharacter(rawCommand);
  if (metachar !== null) {
    return { ok: false, tokens: [], reason: "shell_metacharacter", detail: metachar };
  }

  const tokens = [];
  let current = "";
  let inToken = false;
  let quote = null;

  for (let index = 0; index < rawCommand.length; index += 1) {
    const ch = rawCommand[index];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === "\"") {
      if (ch === "\\") {
        const next = rawCommand[index + 1];
        if (next === undefined) {
          return { ok: false, tokens: [], reason: "unclosed_quote", detail: "trailing_escape" };
        }
        if (next === "\"" || next === "\\" || next === "$" || next === "`") {
          current += next;
          index += 1;
        } else {
          // Preserve literal backslash (e.g. Windows paths inside double quotes).
          current += ch;
        }
        continue;
      }
      if (ch === "\"") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === "\"") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "~" || ch === "*" || ch === "?" || ch === "[" || ch === "]") {
      return { ok: false, tokens: [], reason: "shell_metacharacter", detail: "glob_or_tilde" };
    }

    if (ch === "\\") {
      return { ok: false, tokens: [], reason: "shell_metacharacter", detail: "backslash_escape" };
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, tokens: [], reason: "unclosed_quote", detail: quote === "'" ? "single_quote" : "double_quote" };
  }
  if (inToken) tokens.push(current);
  if (tokens.length === 0) {
    return { ok: false, tokens: [], reason: "empty_command" };
  }
  return { ok: true, tokens, reason: null };
}

function normalizeAllowedExecutablePath(rawPath, { platform = process.platform, resolvePath = null } = {}) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.endsWith("/") || trimmed.endsWith("\\")) return null;

  let candidate = trimmed;
  if (typeof resolvePath === "function") {
    try {
      const resolved = resolvePath(trimmed);
      if (typeof resolved !== "string" || !resolved.trim()) return null;
      candidate = resolved.trim();
    } catch {
      return null;
    }
  }

  const isWinStyle = platform === "win32" || /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\");
  const isAbsolute = isWinStyle ? win32Path.isAbsolute(candidate) : posixPath.isAbsolute(candidate);
  if (!isAbsolute) return null;

  const rawSegments = candidate.split(/[\\/]/);
  if (typeof resolvePath !== "function" && rawSegments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }

  const normalized = isWinStyle ? win32Path.normalize(candidate) : posixPath.normalize(candidate);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Check whether the first token names the `zy-mail` CLI executable.
 *
 * Bare executable names (`zy-mail`, `zy-mail.cmd`, `zy-mail.js`) are allowed.
 * Any path-qualified token (`/` or `\`) is rejected by default unless it
 * matches an explicit entry in `allowedExecutablePaths` (and has a valid
 * zy-mail basename).
 */
export function isZyMailExecutableToken(
  token,
  { allowedExecutablePaths = null, platform = process.platform, resolvePath = null } = {},
) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (!trimmed || trimmed.endsWith("/") || trimmed.endsWith("\\")) return false;

  const hasSeparator = trimmed.includes("/") || trimmed.includes("\\");
  if (!hasSeparator) {
    return ZYMAIL_EXECUTABLES.has(trimmed.toLowerCase());
  }

  const segments = trimmed.split(/[\\/]/);
  const basename = segments[segments.length - 1].toLowerCase();
  if (!ZYMAIL_EXECUTABLES.has(basename)) return false;

  const allowedEntries = Array.isArray(allowedExecutablePaths)
    ? allowedExecutablePaths
    : (allowedExecutablePaths instanceof Set ? [...allowedExecutablePaths] : null);
  if (!allowedEntries || allowedEntries.length === 0) return false;

  const normalizedToken = normalizeAllowedExecutablePath(trimmed, { platform, resolvePath });
  if (!normalizedToken) return false;

  for (const entry of allowedEntries) {
    const normalizedAllowed = normalizeAllowedExecutablePath(entry, { platform, resolvePath });
    if (normalizedAllowed && normalizedAllowed === normalizedToken) {
      return true;
    }
  }
  return false;
}

/**
 * Strip whitelisted leading global boolean flags (`--agent-json`, `--json`)
 * before `<cmd>`. Rejects `--` or any unknown leading option before `<cmd>`.
 */
export function stripLeadingGlobalFlags(argv) {
  if (!Array.isArray(argv)) {
    return { ok: false, strippedFlags: [], remaining: [], reason: "invalid_argv", invalidFlag: null };
  }
  const strippedFlags = [];
  let index = 0;

  while (index < argv.length) {
    const token = argv[index];
    if (typeof token !== "string") {
      return { ok: false, strippedFlags, remaining: [], reason: "invalid_argv", invalidFlag: null };
    }
    if (LEADING_GLOBAL_BOOLEAN_FLAG_SET.has(token)) {
      strippedFlags.push(token);
      index += 1;
      continue;
    }
    if (token === "--") {
      return { ok: false, strippedFlags, remaining: [], reason: "invalid_leading_flag", invalidFlag: token };
    }
    if (token.startsWith("-")) {
      if (Object.hasOwn(COMMAND_ALIASES, token)) {
        break;
      }
      return { ok: false, strippedFlags, remaining: [], reason: "invalid_leading_flag", invalidFlag: token };
    }
    break;
  }

  return {
    ok: true,
    strippedFlags,
    remaining: argv.slice(index),
    reason: null,
    invalidFlag: null,
  };
}

export function canonicalizeCommandName(rawCommand) {
  if (typeof rawCommand !== "string" || !rawCommand) return null;
  if (Object.hasOwn(COMMAND_ALIASES, rawCommand)) return COMMAND_ALIASES[rawCommand];
  return rawCommand;
}

export function canonicalizeSubcommandName(canonicalCommand, rawSubcommand) {
  if (typeof rawSubcommand !== "string" || !rawSubcommand) return null;
  const aliasMap = SUBCOMMAND_ALIASES[canonicalCommand];
  if (aliasMap && Object.hasOwn(aliasMap, rawSubcommand)) {
    return aliasMap[rawSubcommand];
  }
  return rawSubcommand;
}

export function formatCliScopeKey(canonicalCommand, canonicalSubcommand = null) {
  if (!canonicalCommand) return null;
  return canonicalSubcommand
    ? `zy-mail:${canonicalCommand}:${canonicalSubcommand}`
    : `zy-mail:${canonicalCommand}`;
}

export function isSendCliCommand(canonicalCommand, canonicalSubcommand = null) {
  return canonicalCommand === "send" || (canonicalCommand === "draft" && canonicalSubcommand === "send");
}

function makeDenyResult(reason, extra = {}) {
  return {
    ok: false,
    level: CLI_POLICY_LEVELS.L3,
    command: null,
    subcommand: null,
    scopeKey: null,
    argv: [],
    strippedFlags: [],
    reason,
    matchedFlag: null,
    hint: null,
    ...extra,
  };
}

function stricterLevel(current, candidate) {
  return (LEVEL_RANK[candidate] ?? 3) > (LEVEL_RANK[current] ?? 3) ? candidate : current;
}

/**
 * Classify a `zy-mail` argument vector (excluding the executable token itself).
 * Always fails closed to L3 for unknown commands, unknown subcommands,
 * disallowed flags, or invalid leading flags.
 */
export function classifyZyMailArgv(argv) {
  if (!Array.isArray(argv) || argv.some((token) => typeof token !== "string")) {
    return makeDenyResult("invalid_argv");
  }

  const stripped = stripLeadingGlobalFlags(argv);
  if (!stripped.ok) {
    return makeDenyResult(stripped.reason, {
      strippedFlags: stripped.strippedFlags,
      matchedFlag: stripped.invalidFlag,
    });
  }

  const remaining = stripped.remaining;
  const rawCommand = remaining.length === 0 ? "help" : remaining[0];
  const command = canonicalizeCommandName(rawCommand);
  const rest = remaining.length === 0 ? [] : remaining.slice(1);

  if (!command || !Object.hasOwn(CLI_COMMAND_POLICY, command)) {
    return makeDenyResult("unknown_command", {
      command: command || null,
      argv: remaining,
      strippedFlags: stripped.strippedFlags,
    });
  }

  const policy = CLI_COMMAND_POLICY[command];
  let subcommand = null;
  let level = policy.level ?? policy.defaultLevel ?? CLI_POLICY_LEVELS.L3;
  let reason = level === "L1" ? "allowed_l1" : level === "L2" ? "requires_approval_l2" : "blocked_l3";

  if (policy.subcommands) {
    const restWithoutAgentJson = rest.filter((token) => token !== "--agent-json");
    const rawSub = restWithoutAgentJson[0];
    if (!rawSub || rawSub.startsWith("-")) {
      return {
        ok: true,
        level: policy.defaultLevel ?? CLI_POLICY_LEVELS.L3,
        command,
        subcommand: null,
        scopeKey: formatCliScopeKey(command, null),
        argv: remaining,
        strippedFlags: stripped.strippedFlags,
        reason: policy.defaultLevel === "L3" ? "missing_or_blocked_subcommand" : "blocked_l3",
        matchedFlag: null,
        hint: isSendCliCommand(command, null) ? SEND_REPLACEMENT_HINT : null,
      };
    }

    const canonicalSub = canonicalizeSubcommandName(command, rawSub);
    if (!canonicalSub || !Object.hasOwn(policy.subcommands, canonicalSub)) {
      return {
        ok: false,
        level: CLI_POLICY_LEVELS.L3,
        command,
        subcommand: canonicalSub,
        scopeKey: null,
        argv: remaining,
        strippedFlags: stripped.strippedFlags,
        reason: "unknown_subcommand",
        matchedFlag: null,
        hint: null,
      };
    }

    subcommand = canonicalSub;
    level = policy.subcommands[canonicalSub];
    reason = level === "L1" ? "allowed_l1" : level === "L2" ? "requires_approval_l2" : "blocked_l3";
  }

  let matchedFlag = null;
  if (policy.flagOverrides) {
    for (const [flag, overrideLevel] of Object.entries(policy.flagOverrides)) {
      const present = rest.some((token) => token === flag || token.startsWith(`${flag}=`));
      if (present) {
        const nextLevel = stricterLevel(level, overrideLevel);
        if (nextLevel !== level || overrideLevel === CLI_POLICY_LEVELS.L3) {
          level = nextLevel;
          matchedFlag = flag;
          if (level === CLI_POLICY_LEVELS.L3) reason = "blocked_l3_flag";
        }
      }
    }
  }

  const sendCommand = isSendCliCommand(command, subcommand);
  if (sendCommand) {
    level = CLI_POLICY_LEVELS.L3;
    reason = "blocked_l3_send";
  }

  return {
    ok: true,
    level,
    command,
    subcommand,
    scopeKey: formatCliScopeKey(command, subcommand),
    argv: remaining,
    strippedFlags: stripped.strippedFlags,
    reason,
    matchedFlag,
    hint: sendCommand ? SEND_REPLACEMENT_HINT : null,
  };
}

/**
 * Parse and classify either a raw shell command string or an argv array
 * whose first token must identify the `zy-mail` executable.
 */
export function parseAndClassifyZyMailCommand(commandOrArgv, options = {}) {
  let tokens;
  if (typeof commandOrArgv === "string") {
    const lexed = tokenizeShellCommand(commandOrArgv);
    if (!lexed.ok) {
      return makeDenyResult(lexed.reason, { matchedFlag: lexed.detail ?? null });
    }
    tokens = lexed.tokens;
  } else if (Array.isArray(commandOrArgv)) {
    if (commandOrArgv.length === 0 || commandOrArgv.some((token) => typeof token !== "string")) {
      return makeDenyResult("invalid_argv");
    }
    if (commandOrArgv.some((token) => /[\0\r\n]/.test(token))) {
      return makeDenyResult("shell_metacharacter", { matchedFlag: "newline_or_null" });
    }
    tokens = commandOrArgv;
  } else {
    return makeDenyResult("invalid_command_input");
  }

  const [executable, ...restArgv] = tokens;
  const { allowedExecutablePaths = null, platform = process.platform, resolvePath = null } = options ?? {};
  if (!isZyMailExecutableToken(executable, { allowedExecutablePaths, platform, resolvePath })) {
    return makeDenyResult("not_zymail_command");
  }

  return classifyZyMailArgv(restArgv);
}
