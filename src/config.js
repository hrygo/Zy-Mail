/**
 * Configuration loader — reads config.toml from ZYMAIL_HOME (default ~/.zymail).
 *
 * User preferences live in config.toml. Organization endpoints, credential
 * service and service identity are loaded dynamically from the private
 * product-profile package; only tests may use the generic fallback profile.
 * If config.toml is missing, the program runs with user-preference defaults.
 *
 * Optional sections ([obsidian], [feishu]) can be omitted entirely;
 * consumers check config.has('obsidian') / config.has('feishu') before using them.
 */
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { paths } from "./paths.js";
import { resolveLarkCli } from "./integrations/lark-cli.js";
import { resolveHindsightConfig } from './integrations/hindsight/config.js';
import { PRODUCT_PROFILE } from "./product-profile.js";

// ── TOML parser (handles quoted strings with #, multiline arrays) ──

// Exported for config-writer pre-replace validation so writers verify against
// the exact same parse boundary the runtime reads through (ISS-021).
export function stripComment(line) {
  // Remove unquoted # comments, preserving # inside "..." and '...'
  // Handles escaped quotes (\" and \') by skipping them.
  let inSingle = false, inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) { i++; continue; } // skip escaped char
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '#' && !inDouble && !inSingle) return line.slice(0, i);
  }
  return line;
}

export function parseToml(text) {
  const result = {};
  let section = result;
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    let line = stripComment(lines[i]).trim();
    if (!line) { i++; continue; }
    const secMatch = line.match(/^\[([\w-]+)]$/);
    if (secMatch) { section = result[secMatch[1]] = (result[secMatch[1]] || {}); i++; continue; }
    const kvMatch = line.match(/^([\w-]+)\s*=\s*/);
    if (!kvMatch) { i++; continue; }
    const key = kvMatch[1];
    let valStr = line.slice(kvMatch[0].length);
    // Collect multiline arrays
    if (valStr.startsWith("[") && !valStr.includes("]")) {
      i++;
      while (i < lines.length && !valStr.includes("]")) {
        valStr += " " + stripComment(lines[i]).trim();
        i++;
      }
    } else {
      i++;
    }
    section[key] = parseValue(valStr.trim());
  }
  return result;
}

function parseValue(v) {
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return parseFloat(v);
  if (v.startsWith("[")) return parseArray(v);
  return v;
}

function parseArray(v) {
  const inner = v.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map(s => parseValue(s.trim().replace(/\s+$/, ""))).filter(s => s !== "");
}

// ── Expand ~ in paths ──

function expandPath(p) {
  if (!p || typeof p !== "string") return p;
  return p.replace(/^~(?=\/|\\|$)/, homedir());
}

// ── Load user.toml ──

function loadRawConfig() {
  try {
    return existsSync(paths.config)
      ? parseToml(readFileSync(paths.config, "utf-8"))
      : {};
  } catch {
    return {};
  }
}

let raw = loadRawConfig();

// Onboarding hint is human-terminal only; suppress in machine-mode stderr.
const machineOutput = process.env.ZYMAIL_AGENT_JSON === "1"
  || process.env.NODE_ENV === "test"
  || process.argv.includes("--agent-json")
  || process.env.ZYMAIL_NO_CONFIG_WARNING === "1";

try {
  if (!existsSync(paths.config) && !machineOutput) {
    console.error("[config] No " + paths.config + " — running with defaults. Run 'zy-mail onboard --if-needed' to complete configuration.");
  }
} catch {
  // Ignore permission errors
}

// ── Derived values ──

function emailUser() {
  return (raw.user?.email || "").split("@")[0] || "";
}

const LEGACY_TEMPLATE_SENDERS = ["同事甲", "同事乙", "架构管理室", "sender@example.invalid"];
const LEGACY_TEMPLATE_KEYWORDS = ["部门名称", "技术平台", "开发平台"];

function sameStringArray(left, right) {
  return Array.isArray(left)
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function resolveAutomationConfig(value = {}) {
  if (typeof value.enabled !== "boolean" && !value.provider) return null;
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : Boolean(value.provider),
    provider: value.provider || "",
    patrolScheduleId: value.patrol_schedule_id || "",
    dailyScheduleId: value.daily_schedule_id || "",
    verifiedAt: value.verified_at || "",
  };
}

/** Read a fresh snapshot without reloading the process-wide configuration. */
export async function readDailyScheduleConfig() {
  try {
    const snapshot = parseToml(await readFile(paths.config, "utf8"));
    return {
      automation: resolveAutomationConfig(snapshot.automation),
      email: snapshot.user?.email || "",
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { automation: null, email: "" };
  }
}

// ── Public config ──

const config = {
  get hindsight() { return resolveHindsightConfig(raw.hindsight).config; },
  get user() {
    return {
      name: raw.user?.name || "",
      email: raw.user?.email || "",
      emailUser: emailUser(),
      feishuOpenId: raw.user?.feishu_open_id || "",
    };
  },

   get credentials() {
     // New [credentials] section takes priority; fall back to legacy [keychain]
     const cred = raw.credentials;
     const kc = raw.keychain;
     const service = PRODUCT_PROFILE.credentialService;
     const account = cred?.account || kc?.account || raw.user?.email || "";
     const method = cred?.method || "auto";   // auto | env | file
     const path = cred?.path || kc?.path || "";  // only used when method="file"
     return { service, account, method, path };
   },

   /** @deprecated Use config.credentials instead */
   get keychain() {
     return this.credentials;
   },

  get webmail() {
    return {
      url: PRODUCT_PROFILE.webmailUrl,
      base: PRODUCT_PROFILE.coremailApiBase,
    };
  },

  get webui() {
    return {
      port: raw.webui?.port ?? 12345,
      openBrowser: raw.webui?.open_browser ?? true,
      backgroundSync: raw.webui?.background_sync ?? true,
      heartbeatSeconds: raw.webui?.heartbeat_seconds ?? 60,
      inboxSyncSeconds: raw.webui?.inbox_sync_seconds ?? 120,
      sentSyncSeconds: raw.webui?.sent_sync_seconds ?? 300,
      syncLookbackHours: raw.webui?.sync_lookback_hours ?? 72,
      contactSyncHours: raw.webui?.contact_sync_hours ?? 6,
      contactSyncInitialMinutes: raw.webui?.contact_sync_initial_minutes ?? 30,
    };
  },

  get browser() {
    return {
      headless: raw.browser?.headless ?? true,
      slowMo: raw.browser?.slow_mo ?? 50,
      viewportWidth: raw.browser?.viewport_width ?? 1440,
      viewportHeight: raw.browser?.viewport_height ?? 900,
    };
  },

  get compose() {
    const rawCompose = raw.compose || {};
    const draftTtlDays = typeof rawCompose.draft_ttl_days === "number" && rawCompose.draft_ttl_days > 0
      ? rawCompose.draft_ttl_days
      : 30;
    const trivialDraftTtlDays = typeof rawCompose.trivial_draft_ttl_days === "number" && rawCompose.trivial_draft_ttl_days > 0
      ? rawCompose.trivial_draft_ttl_days
      : 3;
    const ephemeralDraftTtlHours = typeof rawCompose.ephemeral_draft_ttl_hours === "number" && rawCompose.ephemeral_draft_ttl_hours > 0
      ? rawCompose.ephemeral_draft_ttl_hours
      : (typeof rawCompose.empty_draft_ttl_days === "number" && rawCompose.empty_draft_ttl_days > 0
          ? rawCompose.empty_draft_ttl_days * 24
          : 24);
    return {
      draftTtlDays,
      trivialDraftTtlDays,
      ephemeralDraftTtlHours,
      emptyDraftTtlDays: Math.max(1, Math.round(ephemeralDraftTtlHours / 24)),
    };
  },

  /**
   * Where a local file may be imported from.
   *
   * Import roots are a deployment policy, not a business rule, so they live
   * beside the other operator decisions rather than in a request. An empty
   * list is not the same as a configured one, which is why the list alone no
   * longer decides: an agent names the path, and a named path that is not
   * confined ends up in an outgoing message. `require_import_roots` is the
   * explicit opt-out for deployments that already accept unrestricted local
   * reads and say so — there is no per-invocation flag to widen the scope.
   */
  get attachments() {
    const roots = raw.attachments?.import_roots;
    return {
      importRoots: Array.isArray(roots)
        ? roots.filter((value) => typeof value === "string" && value.trim() !== "").map((value) => value.trim())
        : [],
      requireImportRoots: raw.attachments?.require_import_roots !== false,
    };
  },

  get watched() {
    const senders = raw.watched?.senders || [];
    const keywords = raw.watched?.keywords || [];
    if (sameStringArray(senders, LEGACY_TEMPLATE_SENDERS)
      && sameStringArray(keywords, LEGACY_TEMPLATE_KEYWORDS)) {
      return { senders: [], keywords: [] };
    }
    return {
      senders,
      keywords,
    };
  },

  get obsidian() {
    if (!raw.obsidian?.vault_path) return null;
    const root = expandPath(raw.obsidian.vault_path);
    return {
      vaultPath: root,
      emailDir: raw.obsidian.email_dir ? resolve(root, raw.obsidian.email_dir) : null,
      personDir: raw.obsidian.person_dir ? expandPath(resolve(root, raw.obsidian.person_dir)) : null,
      systemDir: raw.obsidian.system_dir ? expandPath(resolve(root, raw.obsidian.system_dir)) : null,
      dailyNotesDir: raw.obsidian.daily_notes_dir ? resolve(root, raw.obsidian.daily_notes_dir) : null,
      // The daily email-digest note is opt-in: a configured Vault alone must
      // not make every daily run write notes into it.
      dailyDigest: raw.obsidian.daily_digest === true,
    };
  },

  /**
   * Whether the daily pipeline produces the Obsidian email-digest artifact
   * (`data/obsidian-output/*.md` plus the Vault write). Off by default, also
   * when no Vault is configured at all.
   */
  get dailyDigestEnabled() {
    return this.obsidian?.dailyDigest === true;
  },

  get feishu() {
    const cli = this.larkCli;
    const userId = raw.user?.feishu_open_id || "";
    if (!userId) return null;
    return {
      cli,
      userId,
      as: raw.feishu?.as || "user",
      chatId: raw.feishu?.chat_id || "",
      taskCreationEnabled: raw.feishu?.task_creation_enabled === true,
    };
  },

  get automation() {
    return resolveAutomationConfig(raw.automation);
  },

  get dailyDelivery() {
    const settings = raw['daily-delivery'] || {};
    return {
      obsidian: settings.obsidian === true,
      local_actions: settings.local_actions === true,
      archive_mail: settings.archive_mail === true,
      feishu_card: settings.feishu_card === true,
      feishu_tasks: settings.feishu_tasks === true,
      knowledge: settings.knowledge === true,
    };
  },

  /**
   * Ranking knobs for keyword search, as authored in the [search] section of
   * config.toml. Returned raw and unvalidated on purpose: resolveSearchRanking()
   * owns clamping and defaulting, so there is exactly one place where a bad
   * value is turned into a safe one.
   */
  get search() {
    return raw.search || {};
  },

  get larkCli() {
    return resolveLarkCli({ legacyValue: raw.feishu?.cli });
  },

  get _raw() {
    return raw;
  },

  has(section) {
    if (section === "obsidian") return this.obsidian !== null;
    if (section === "feishu") return this.feishu !== null;
    return false;
  },
};

export function reloadConfig() {
  raw = loadRawConfig();
  return config;
}

export { config };
export default config;
