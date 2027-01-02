/**
 * Authoritative timeouts, quotas, status enumerations, and install URL
 * allowlists for the Sidecar Agent Handoff runtime (02 §3.1-3.2, 06 §7.2).
 */

export const STATIC_DISCOVERY_BUDGET_MS = 500;
export const STATIC_DISCOVERY_CACHE_TTL_MS = 60_000;
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const MARKDOWN_FLUSH_INTERVAL_MS = 400;
export const PERMISSION_WAIT_TIMEOUT_MS = 120_000;
export const MAX_PERMISSIONS_PER_TURN = 10;
export const TURN_EXECUTION_TIMEOUT_MS = 180_000;
export const CANCEL_ACP_GRACE_MS = 3_000;
export const PROCESS_KILL_GRACE_MS = 2_000;
export const WORKER_IDLE_TTL_MS = 900_000;

export const MAX_CONCURRENT_RUNS = 2;
export const MAX_WARM_WORKERS = 2;

export const HISTORY_MAX_TURNS = 6;
export const HISTORY_MAX_BYTES = 24_576;
export const HISTORY_TRUNCATE_SUFFIX = "\n[...truncated]";
export const HISTORY_TRUNCATE_CONTENT_MAX_BYTES = 24_560;

export const COMMAND_DISPLAY_MAX_CHARS = 512;
export const TOOL_RESULT_SUMMARY_MAX_CHARS = 256;
export const PROMPT_MAX_BYTES = 65_536;

export const RUN_RETENTION_DAYS = 30;
export const RUN_RETENTION_MAX_TERMINAL = 500;
export const RETENTION_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const CLI_WRAPPER_MARKER = "zymail-embedded-cli-wrapper-v1";
export const CLI_WRAPPER_METADATA_FILE = "cli-wrapper.json";
export const CLI_WRAPPER_SUPPORTED_SCHEMA_VERSIONS = Object.freeze(new Set([1]));
export const CLI_FIX_COMMAND = "zy-mail install --payload-only --integrate-path";

export const WORKSPACE_TMP_ROOT_NAME = "zymail-agent-ws";
export const SHIM_TMP_ROOT_NAME = "zymail-agent-shims";

export const OFFICIAL_INSTALL_URLS = Object.freeze({
  workbuddy: "https://www.workbuddy.ai/download",
  codex: "https://developers.openai.com/codex",
  claude: "https://docs.anthropic.com/en/docs/claude-code/overview",
  antigravity: "https://antigravity.google/download",
  opencode: "https://opencode.ai",
});

export const PROVIDER_IDS = Object.freeze([
  "workbuddy",
  "codex",
  "claude",
  "antigravity",
  "opencode",
]);

export const RUN_STATUSES = Object.freeze([
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
]);

export const ACTIVE_RUN_STATUSES = Object.freeze(new Set([
  "running",
  "waiting_permission",
]));

export const TERMINAL_RUN_STATUSES = Object.freeze(new Set([
  "completed",
  "failed",
  "cancelled",
]));

export const SOURCE_KINDS = Object.freeze([
  "email",
  "thread",
  "attachment",
  "all_attachments",
  "daily_schedule",
]);

export const FORBIDDEN_BARE_SHELLS = Object.freeze(new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]));

export const FORBIDDEN_BYPASS_FLAGS = Object.freeze([
  "--yolo",
  "--dangerously-skip-permissions",
  "--approval-mode",
]);
