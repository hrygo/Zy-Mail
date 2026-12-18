import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "../paths.js";
import { parseToml, stripComment } from "../config.js";
import { replacePath } from "../install/atomic.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function escapeTomlString(str) {
  return (str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function tomlValue(value) {
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => `"${escapeTomlString(item)}"`).join(", ")}]`;
  }
  return `"${escapeTomlString(value)}"`;
}

function setSectionKey(content, section, key, value) {
  const lines = content.split("\n");
  const header = `[${section}]`;
  const rendered = `${key} = ${tomlValue(value)}`;
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) {
    if (lines.at(-1)?.trim()) lines.push("");
    lines.push(header, rendered);
    return `${lines.join("\n").trimEnd()}\n`;
  }

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s*\[[^#]/.test(lines[index])) {
      end = index;
      break;
    }
  }
  const pattern = new RegExp(`^\\s*#?\\s*${key}\\s*=`);
  const existing = lines.slice(start + 1, end).findIndex((line) => pattern.test(line));
  if (existing >= 0) {
    const keyIndex = start + 1 + existing;
    const oldLine = lines[keyIndex];
    const code = stripComment(oldLine);
    const isCommentedOut = /^\s*#/.test(oldLine);
    const trailingComment = isCommentedOut ? "" : oldLine.slice(code.length);
    const spacing = trailingComment ? (code.match(/\s*$/)?.[0] || " ") : "";
    // A multiline array value continues until its closing "]"; replacing only
    // the key line would orphan the element lines into invalid TOML. Consume
    // the whole span. If no closing "]" exists inside the section the input is
    // already corrupt — replace just the key line and let the write-time
    // ambiguity guard fail closed instead of silently swallowing the section.
    let spanEnd = keyIndex;
    const valuePart = isCommentedOut ? "" : code.slice(code.indexOf("=") + 1).trim();
    if (valuePart.startsWith("[") && !valuePart.includes("]")) {
      for (let index = keyIndex + 1; index < end; index += 1) {
        if (stripComment(lines[index]).includes("]")) {
          spanEnd = index;
          break;
        }
      }
    }
    lines.splice(keyIndex, spanEnd - keyIndex + 1, rendered + spacing + trailingComment);
  } else {
    lines.splice(end, 0, rendered);
  }
  return lines.join("\n");
}

function findTomlAmbiguities(content) {
  const issues = [];
  const sectionLines = new Map();
  const keyLines = new Map();
  let currentSection = "(top-level)";
  let openArrayKey = null;
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripComment(lines[index]).trim();
    if (!line) continue;
    if (openArrayKey) {
      if (line.includes("]")) openArrayKey = null;
      continue;
    }
    const sectionMatch = line.match(/^\[([\w-]+)\]$/);
    if (sectionMatch) {
      const label = sectionMatch[1];
      if (sectionLines.has(label)) {
        issues.push(`duplicate section [${label}] at lines ${sectionLines.get(label)} and ${index + 1}`);
      } else {
        sectionLines.set(label, index + 1);
      }
      currentSection = label;
      if (!keyLines.has(label)) keyLines.set(label, new Map());
      continue;
    }
    const keyMatch = line.match(/^([\w-]+)\s*=\s*(.*)$/);
    if (keyMatch) {
      if (!keyLines.has(currentSection)) keyLines.set(currentSection, new Map());
      const seen = keyLines.get(currentSection);
      if (seen.has(keyMatch[1])) {
        issues.push(`duplicate key "${keyMatch[1]}" in [${currentSection}] at lines ${seen.get(keyMatch[1])} and ${index + 1}`);
      } else {
        seen.set(keyMatch[1], index + 1);
      }
      if (keyMatch[2].startsWith("[") && !keyMatch[2].includes("]")) {
        openArrayKey = keyMatch[1];
      }
      continue;
    }
    issues.push(`line ${index + 1}: dangling multiline array content "${line}" is not a section header or key assignment`);
  }
  return issues;
}

function assertValuesRoundTrip(content, expected, location) {
  const parsed = parseToml(content);
  for (const [section, entries] of Object.entries(expected)) {
    for (const [key, want] of Object.entries(entries)) {
      const got = parsed[section]?.[key];
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        throw new Error(
          `Refusing to replace ${location}: [${section}] ${key} did not round-trip through the TOML parser `
          + `(expected ${JSON.stringify(want)}, parsed ${JSON.stringify(got)}).`,
        );
      }
    }
  }
}

function writeConfigAtomically(configPath, content, expected = {}) {
  const preparedIssues = findTomlAmbiguities(content);
  if (preparedIssues.length > 0) {
    throw new Error(
      `Refusing to write ${configPath}: ambiguous TOML — ${preparedIssues.join("; ")}. `
      + "Resolve these locations manually, then retry.",
    );
  }

  const tmpPath = `${configPath}.tmp.${Date.now()}`;
  try {
    writeFileSync(tmpPath, content, "utf-8");
    const written = readFileSync(tmpPath, "utf-8");
    const stagedIssues = findTomlAmbiguities(written);
    if (stagedIssues.length > 0) {
      throw new Error(
        `Refusing to replace ${configPath}: ambiguous TOML in staged file — ${stagedIssues.join("; ")}. `
        + "Resolve these locations manually, then retry.",
      );
    }
    assertValuesRoundTrip(written, expected, tmpPath);
    if (existsSync(configPath)) copyFileSync(configPath, `${configPath}.bak`);
    replacePath(tmpPath, configPath);
    return configPath;
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* preserve the original write error */ }
  }
}

function renderTemplateContent(examplePath = resolve(PKG_ROOT, "config/user.example.toml")) {
  if (!existsSync(examplePath)) {
    throw new Error(`Example config template not found at ${examplePath}`);
  }
  return readFileSync(examplePath, "utf-8");
}

/**
 * Creates the user config.toml from config/user.example.toml.
 *
 * Creation-only (ISS-021): throws when the target already exists so an existing
 * config — with its unknown sections, custom keys and comments — can never be
 * clobbered by a template rebuild. Update an existing config via
 * configureFromObject(), which patches section-aware.
 *
 * Guarantees on the write itself:
 * - Atomic replace via staged temp file, backup (.bak) kept before replacement
 * - Staged file re-parsed and validated against the intended values first
 * - Duplicate/ambiguous sections or keys fail closed with line locations
 */
export function initConfigFromTemplate({ name, email, templatePath } = {}) {
  paths.ensure();
  const configPath = paths.config;

  if (existsSync(configPath)) {
    throw new Error(
      `Refusing to overwrite existing config at ${configPath}: initConfigFromTemplate() is creation-only. `
      + "Use configureFromObject() to update an existing config without losing custom sections, keys or comments.",
    );
  }

  let content = renderTemplateContent(templatePath);
  const expected = { user: {} };
  if (name !== undefined) {
    content = setSectionKey(content, "user", "name", name);
    expected.user.name = name;
  }
  if (email !== undefined) {
    content = setSectionKey(content, "user", "email", email);
    expected.user.email = email;
  }
  return writeConfigAtomically(configPath, content, expected);
}

/**
 * Updates known keys in an existing config.toml, section-aware and comment-preserving.
 * Unknown flat keys fail closed instead of guessing a location.
 */
export function updateConfigKeys(updates = {}) {
  const configPath = paths.config;
  if (!existsSync(configPath)) {
    throw new Error(
      `updateConfigKeys() requires an existing config at ${configPath}: the file was not found and this function does not create one. `
      + "Use configureFromObject() or initConfigFromTemplate() to create the config first.",
    );
  }

  let content = readFileSync(configPath, "utf-8");
  const expected = {};
  for (const [key, val] of Object.entries(updates)) {
    if (val === undefined || val === null) continue;
    const section = FLAT_KEY_SECTIONS.get(key);
    if (!section) {
      throw new Error(
        `updateConfigKeys() cannot safely locate key "${key}" in ${configPath}: not a known configuration key. `
        + "Use configureFromObject() with schema field names instead.",
      );
    }
    content = setSectionKey(content, section, key, val);
    expected[section] ??= {};
    expected[section][key] = val;
  }

  return writeConfigAtomically(configPath, content, expected);
}

export const CONFIGURE_SCHEMA = Object.freeze({
  name: { section: "user", key: "name", type: "name", owner: "user" },
  email: { section: "user", key: "email", type: "email", owner: "user" },
  watched_senders: { section: "watched", key: "senders", type: "string-array", owner: "user" },
  watched_keywords: { section: "watched", key: "keywords", type: "string-array", owner: "user" },
  obsidian_vault_path: { section: "obsidian", key: "vault_path", type: "path", owner: "user" },
  obsidian_email_dir: { section: "obsidian", key: "email_dir", type: "relative-path", owner: "user" },
  obsidian_daily_notes_dir: { section: "obsidian", key: "daily_notes_dir", type: "relative-path", owner: "user" },
  obsidian_daily_digest: { section: "obsidian", key: "daily_digest", type: "boolean", owner: "user" },
  feishu_open_id: { section: "user", key: "feishu_open_id", type: "string", owner: "user" },
  feishu_mode: { section: "feishu", key: "as", type: "feishu-mode", owner: "user" },
  feishu_chat_id: { section: "feishu", key: "chat_id", type: "string", owner: "user" },
  automation_enabled: { section: "automation", key: "enabled", type: "boolean", owner: "user" },
  automation_provider: { section: "automation", key: "provider", type: "string", owner: "agent_receipt" },
  automation_patrol_id: { section: "automation", key: "patrol_schedule_id", type: "string", owner: "agent_receipt" },
  automation_daily_id: { section: "automation", key: "daily_schedule_id", type: "string", owner: "agent_receipt" },
  automation_verified_at: { section: "automation", key: "verified_at", type: "iso-date", owner: "agent_receipt" },
});

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function validateString(value, field, maxLength = 2_048) {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new TypeError(`${field} is too long`);
  return normalized;
}

function validateArray(value, field) {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  if (value.length > 100) throw new TypeError(`${field} has too many values`);
  const normalized = value.map((item) => {
    if (typeof item !== "string") throw new TypeError(`${field} values must be strings`);
    const text = item.trim();
    if (text.length > 200) throw new TypeError(`${field} value is too long`);
    return text;
  }).filter(Boolean);
  return [...new Set(normalized)];
}

function validateField(field, value, type) {
  if (type === "string-array") return validateArray(value, field);
  if (type === "boolean") {
    if (typeof value !== "boolean") throw new TypeError(`${field} must be a boolean`);
    return value;
  }
  const normalized = validateString(value, field, type === "email" ? 320 : 2_048);

  if (type === "name") {
    if (!normalized) throw new TypeError("name is required");
    if (normalized.length > 200) throw new TypeError("name is too long");
  } else if (type === "email") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      throw new TypeError("a valid email is required");
    }
  } else if ((type === "path" || type === "relative-path") && CONTROL_CHARACTERS.test(normalized)) {
    throw new TypeError(`${field} must not contain control characters`);
  } else if (type === "relative-path" && normalized) {
    const segments = normalized.split(/[\\/]+/);
    if (isAbsolute(normalized) || segments.includes("..")) {
      throw new TypeError(`${field} must be a safe relative path`);
    }
  } else if (type === "feishu-mode" && normalized && !new Set(["user", "bot"]).has(normalized)) {
    throw new TypeError("feishu_mode must be user or bot");
  } else if (type === "iso-date" && normalized) {
    const isoWithZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
    if (!isoWithZone.test(normalized) || Number.isNaN(Date.parse(normalized))) {
      throw new TypeError("automation_verified_at must be an ISO timestamp with timezone");
    }
  }
  return normalized;
}

function validateConfigureInput(input, { requireIdentity = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("configuration input must be a JSON object");
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(CONFIGURE_SCHEMA, key)) {
      throw new TypeError(`Unsupported configuration field: ${key}`);
    }
  }
  const values = Object.fromEntries(Object.entries(input).map(([field, value]) => [
    field,
    validateField(field, value, CONFIGURE_SCHEMA[field].type),
  ]));
  if (requireIdentity && (!values.name || !values.email)) {
    throw new TypeError("name and email are required when creating configuration");
  }
  return values;
}

const FLAT_KEY_SECTIONS = (() => {
  const map = new Map();
  const ambiguous = new Set();
  for (const { section, key } of Object.values(CONFIGURE_SCHEMA)) {
    if (map.has(key)) ambiguous.add(key);
    else map.set(key, section);
  }
  for (const key of ambiguous) map.delete(key);
  return map;
})();

/**
 * Section-aware config updater: patches only the known schema fields in place,
 * preserving unknown sections, comments, key order and unmodified values.
 * Creates the config from the template first when it does not exist yet.
 */
export function configureFromObject(input) {
  const configExists = existsSync(paths.config);
  const values = validateConfigureInput(input, { requireIdentity: !configExists });
  if (!configExists) paths.ensure();

  let content = configExists
    ? readFileSync(paths.config, "utf-8")
    : renderTemplateContent();
  const expected = {};
  for (const [field, value] of Object.entries(values)) {
    if (!Object.hasOwn(CONFIGURE_SCHEMA, field)) {
      throw new TypeError(`Unsupported configuration field: ${field}`);
    }
    const { section, key } = CONFIGURE_SCHEMA[field];
    content = setSectionKey(content, section, key, value);
    expected[section] ??= {};
    expected[section][key] = value;
  }
  return writeConfigAtomically(paths.config, content, expected);
}

/**
 * Safely appends a new watched sender or keyword to [watched] section in config.toml.
 */
export function appendWatchedRule({ sender, keyword } = {}) {
  const configPath = paths.config;
  if (!existsSync(configPath)) return configPath;

  let content = readFileSync(configPath, "utf-8");

  if (sender) {
    const escaped = escapeTomlString(sender);
    if (!content.includes(`"${escaped}"`)) {
      if (/senders\s*=\s*\[/m.test(content)) {
        content = content.replace(/(senders\s*=\s*\[)/m, `$1\n  "${escaped}",`);
      } else if (/\[watched\]/m.test(content)) {
        content = content.replace(/(\[watched\])/m, `$1\nsenders = ["${escaped}"]`);
      } else {
        content += `\n\n[watched]\nsenders = ["${escaped}"]\n`;
      }
    }
  }

  if (keyword) {
    const escaped = escapeTomlString(keyword);
    if (!content.includes(`"${escaped}"`)) {
      if (/keywords\s*=\s*\[/m.test(content)) {
        content = content.replace(/(keywords\s*=\s*\[)/m, `$1\n  "${escaped}",`);
      } else if (/\[watched\]/m.test(content)) {
        content = content.replace(/(\[watched\])/m, `$1\nkeywords = ["${escaped}"]`);
      } else {
        content += `\n\n[watched]\nkeywords = ["${escaped}"]\n`;
      }
    }
  }

  return writeConfigAtomically(configPath, content);
}
