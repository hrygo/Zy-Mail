/**
 * The runtime `zy-mail` Skill.
 *
 * DSH receives the CLI profile of Zy-Mail's one Skill source, and only that
 * one: the entry is fixed when the host is configured and a task must not
 * switch it. The profile is read from the installed product's own generated
 * `skill/` directory at startup — this bundle ships no Skill copy, so the
 * instructions an agent reads always belong to the version its commands reach.
 *
 * Registration is runtime-level, which means a user's own installed `zy-mail`
 * Skill is not copied, deleted or modified: this registration shadows it while
 * the plugin is active and simply stops shadowing when the plugin is removed.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const SKILL_NAME = "zy-mail";

/** The only entry profile this host may receive. */
export const ENTRY_PROFILE = "cli";

/** `provider` value the registry assigns to runtime registrations. */
const RUNTIME_PROVIDER = "runtime";

/**
 * Build the registry view of the agent asking for status.
 *
 * A Skill name resolves per agent: a host-level provider can contribute a
 * nearer layer than this plugin's global registration, and the working
 * directory decides which project roots are in play. Passing both is what
 * makes "which Skill is in effect" answerable at all.
 *
 * The service is read as a property first and through `ctx.get` second: the
 * property is how an injected consumer sees it, and the fallback keeps the
 * probe working in a context where it was not injected. A missing service
 * degrades to a scope-only lookup instead of failing the status.
 */
export async function agentSkillLookup(ctx, agent, signal) {
  if (agent === undefined) return {};
  const lookup = { scope: agent };
  let workingDirectory;
  try {
    workingDirectory = ctx.workingDirectory;
  } catch {
    workingDirectory = undefined;
  }
  if (workingDirectory === undefined || workingDirectory === null) {
    try {
      workingDirectory = ctx.get("workingDirectory");
    } catch {
      workingDirectory = undefined;
    }
  }
  if (workingDirectory !== undefined && workingDirectory !== null && typeof workingDirectory.ensure === "function") {
    try {
      lookup.cwd = await workingDirectory.ensure(agent, signal);
    } catch {
      // Scope-only lookup still answers "which provider wins this name".
    }
  }
  return lookup;
}

const DEFAULT_DEPS = {
  readFile(path) {
    return readFileSync(path, "utf8");
  },
};

/**
 * Parse the YAML frontmatter this project's Skill files actually use.
 *
 * The product's block mapping carries `metadata.entry-profile`. Existing
 * installed copies can still carry the historical top-level marker.
 */
export function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (!match) return { attributes: {}, body: text };
  const attributes = {};
  const lines = match[1].split(/\r?\n/u);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const pair = /^([A-Za-z0-9_.-]+):\s*(.*)$/u.exec(line);
    if (pair === null) {
      index += 1;
      continue;
    }
    const key = pair[1];
    const rest = pair[2].trim();
    if (Object.hasOwn(attributes, key)) {
      attributes[key] = null;
      index += 1;
      continue;
    }
    if (key === "metadata") {
      const metadata = {};
      let indent;
      index += 1;
      while (index < lines.length && (!lines[index].trim() || /^ +/u.test(lines[index]))) {
        const next = lines[index++];
        if (!next.trim() || next.trimStart().startsWith("#")) continue;
        const spaces = /^ */u.exec(next)[0].length;
        indent ??= spaces;
        if (spaces !== indent) continue;
        const profile = /^ +entry-profile:\s*(.*)$/u.exec(next);
        if (profile) {
          const value = profile[1].replace(/\s+#.*$/u, "").trim().replace(/^(["'])(.*)\1$/u, "$2");
          metadata["entry-profile"] = Object.hasOwn(metadata, "entry-profile") ? null : value;
        }
      }
      attributes.metadata = rest === "" || rest.startsWith("#") || rest === "{}" ? metadata : null;
      continue;
    }
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-" || rest === "|+" || rest === ">+") {
      const collected = [];
      index += 1;
      while (index < lines.length) {
        const next = lines[index];
        if (next.trim() !== "" && !/^\s/u.test(next)) break;
        collected.push(next.replace(/^\s{2}/u, ""));
        index += 1;
      }
      attributes[key] = collected.join("\n").trim();
      continue;
    }
    attributes[key] = rest.replace(/^["']/u, "").replace(/["']$/u, "");
    index += 1;
  }
  return { attributes, body: text.slice(match[0].length) };
}

function resolveEntryProfile(standard, legacy) {
  if (standard !== undefined && legacy !== undefined && standard !== legacy) return null;
  const value = standard === undefined ? legacy : standard;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function frontmatterProfile(attributes) {
  if (attributes.metadata === null) return null;
  return resolveEntryProfile(attributes.metadata?.["entry-profile"], attributes["x-entry-profile"]);
}

function collapse(text) {
  return String(text ?? "").replace(/\s+/gu, " ").trim();
}

/**
 * Read and validate the CLI-profile Skill of the installation being launched.
 *
 * The profile marker is checked rather than assumed: a Skill that describes a
 * different entry hands the agent instructions for tools it does not have, and
 * validating in isolation is cheaper than discovering it per task.
 *
 * @param directory - the product's generated profile directory (`<root>/skill`).
 * @returns `{ ok: true, ... }` or `{ ok: false, code, detail }`.
 */
export function loadBundledSkill(directory, deps = DEFAULT_DEPS) {
  const skillFile = join(directory, "SKILL.md");
  let text;
  try {
    text = deps.readFile(skillFile);
  } catch {
    return { ok: false, code: "SKILL_MISSING", detail: "the installed product has no skill/SKILL.md" };
  }
  const { attributes } = parseFrontmatter(text);
  if (frontmatterProfile(attributes) !== ENTRY_PROFILE) {
    return {
      ok: false,
      code: "SKILL_PROFILE_MISMATCH",
      detail: `the installed Skill is not the ${ENTRY_PROFILE} profile`,
    };
  }
  if (attributes.name !== SKILL_NAME) {
    return { ok: false, code: "SKILL_NAME_MISMATCH", detail: `the installed Skill is not named ${SKILL_NAME}` };
  }
  const description = collapse(attributes.description);
  if (description === "") {
    return { ok: false, code: "SKILL_DESCRIPTION_MISSING", detail: "the installed Skill has no description" };
  }
  const whenToUse = collapse(attributes.whenToUse ?? attributes.when_to_use ?? "");
  return {
    ok: true,
    name: SKILL_NAME,
    description,
    whenToUse: whenToUse === "" ? null : whenToUse,
    content: text,
    directory,
    path: skillFile,
  };
}

/**
 * Register the product's Skill and expose an honest view of whether it won.
 *
 * "Won" is asked of the registry's own catalog rather than assumed from a
 * successful `register()` call: a project- or user-level Skill with the same
 * name may outrank a runtime registration, and reporting the registration as
 * effective would hide exactly the conflict the user has to resolve.
 *
 * `get()` verifies the winning definition can load. If loading fails,
 * `list()` can still identify the winning provider and its file.
 */
const MAX_SKILL_BYTES = 1024 * 1024;

// Release resources are shared by the matching product and plugin versions.
// Keeping their legal paths independent of on-disk contents catches incomplete
// releases as well as partial copies in a higher-priority DSH skill root.
const RELEASE_RESOURCES = [
  "agents/openai.yaml",
  "assets/daily-chat-report-template.md",
  "assets/email-digest-example.md",
  "assets/email-digest-template-v2.md",
  "assets/email-digest-template.md",
  "references/artifact-contracts.md",
  "references/automation-handoff.md",
  "references/command-reference.md",
  "references/daily-analysis.md",
  "references/daily-legacy.md",
  "references/daily.md",
  "references/feishu-card.md",
  "references/install-and-recovery.md",
  "references/knowledge-capture.md",
  "references/knowledge-history.md",
  "references/legacy-send.md",
  "references/mail-templates.md",
  "references/maintenance.md",
  "references/patrol-analysis.md",
  "references/patrol.md",
  "references/query.md",
  "references/security-and-authorization.md",
  "references/send-and-reply.md",
  "references/write-email.md",
];
const RELEASE_RESOURCE_SET = new Set(RELEASE_RESOURCES);

function readServedProfile(path) {
  if (typeof path !== "string" || !isAbsolute(path)) return null;
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > MAX_SKILL_BYTES) return null;
    const content = readFileSync(path, "utf8");
    const { attributes } = parseFrontmatter(content);
    return { served: frontmatterProfile(attributes), content };
  } catch {
    return null;
  }
}

// The product's installed release provides the reference inventory. Snapshot
// the published resources once, then compare the files the winning provider
// actually serves. Use only the resource directories permitted in the bundle.
function resourceInventory(root) {
  const files = new Map();
  function visit(directory, prefix, optional = false) {
    let entries;
    try {
      const folder = lstatSync(directory);
      if (!folder.isDirectory()) return false;
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (optional && error.code === "ENOENT") return true;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === "Thumbs.db" || entry.name.startsWith("._")) continue;
      const path = join(directory, entry.name);
      const relative = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!visit(path, relative)) return false;
        continue;
      }
      if (!entry.isFile() || !RELEASE_RESOURCE_SET.has(relative) || lstatSync(path).size > MAX_SKILL_BYTES) return false;
      files.set(relative, createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
    return true;
  }
  try {
    if (!statSync(root).isDirectory()) return false;
    for (const name of ["agents", "assets", "references", "scripts"]) {
      if (!visit(join(root, name), name, true)) return false;
    }
    return files;
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? false : null;
  }
}

function resourceRoot(definition) {
  if (definition.resourceBase !== undefined) {
    const base = definition.resourceBase;
    return base?.kind === "directory" && typeof base.path === "string" && isAbsolute(base.path) ? base.path : null;
  }
  return typeof definition.path === "string" && isAbsolute(definition.path) ? dirname(definition.path) : null;
}

function resourcesMatch(directory, expected) {
  if (directory === null || expected === null) return null;
  const actual = resourceInventory(directory);
  if (actual === false || actual === null) return actual;
  if (expected === false || actual.size !== RELEASE_RESOURCES.length || expected.size !== RELEASE_RESOURCES.length) return false;
  return RELEASE_RESOURCES.every(path => expected.has(path) && actual.get(path) === expected.get(path));
}

function describeWinner({ definition, bundle, inventory }) {
  const provider = definition.provider ?? null;
  const fromFile = readServedProfile(definition.path);
  const content = typeof definition.content === "string" ? definition.content : null;
  const fromContent = content === null ? null : frontmatterProfile(parseFrontmatter(content).attributes);
  const fromMetadata = resolveEntryProfile(
    definition.metadata?.["entry-profile"] ?? definition.metadata?.metadata?.["entry-profile"],
    definition.metadata?.["x-entry-profile"],
  );
  const served = fromContent ?? (fromFile !== null ? fromFile.served : fromMetadata);
  const effective = fromFile !== null || served !== null ? served === ENTRY_PROFILE : null;
  const directory = resourceRoot(definition);
  const entryMatches = fromFile === null
    ? (typeof definition.path === "string" && isAbsolute(definition.path) && directory !== null ? false
      : content === null ? null : content === bundle.content)
    : fromFile.content === bundle.content
      && (content === null || content === bundle.content || content === parseFrontmatter(bundle.content).body);
  return {
    entry_profile: ENTRY_PROFILE,
    registered: true,
    effective,
    in_sync: directory === null || entryMatches === null ? null
      : entryMatches && resourcesMatch(directory, inventory),
    served_profile: served,
    provider,
    shadowed: effective === false,
  };
}

export function registerBundledSkill(ctx, skill) {
  const inventory = resourceInventory(skill.directory);
  const disposer = ctx.skills.register({
    name: skill.name,
    description: skill.description,
    source: RUNTIME_PROVIDER,
    content: skill.content,
    ...skill.whenToUse === null ? {} : { whenToUse: skill.whenToUse },
    path: skill.path,
    resourceBase: { kind: "directory", path: skill.directory },
    invocation: { modelInvocable: true, userInvocable: true },
  });

  return {
    name: skill.name,
    disposer,
    /**
     * Report which Skill the *asking agent* will actually read.
     *
     * `lookup` is the caller's registry view (`{ scope, cwd, signal }`), which
     * is what decides the winner: a host-level skill provider can contribute a
     * nearer layer than this plugin's global runtime registration, and the
     * same name then resolves to that provider. Asking without a lookup only
     * answers the global question, so the tool passes the agent through.
     */
    async state(lookup = {}) {
      let definition;
      try {
        definition = await ctx.skills.get(SKILL_NAME, lookup);
      } catch {
        // A losing provider's definition can be unloadable; the catalog view
        // below still answers "which provider wins this name".
        definition = undefined;
      }
      if (definition !== undefined && definition !== null) {
        return describeWinner({ definition, bundle: skill, inventory });
      }

      let winner = null;
      let readable = false;
      try {
        const catalog = await ctx.skills.list(lookup);
        readable = Array.isArray(catalog);
        if (readable) {
          winner = catalog.find((candidate) => candidate?.name === SKILL_NAME) ?? null;
        }
      } catch {
        readable = false;
      }
      if (!readable) {
        // `null` means "not observable from here", which is different from
        // "not in effect" and must not become a conflict warning.
        return {
          entry_profile: ENTRY_PROFILE,
          registered: true,
          effective: null,
          in_sync: null,
          served_profile: null,
          provider: null,
          shadowed: false,
        };
      }
      if (winner?.provider === RUNTIME_PROVIDER) {
        return {
          entry_profile: ENTRY_PROFILE,
          registered: true,
          // Listing confirms registration. An unloadable body is unverified.
          effective: null,
          in_sync: null,
          served_profile: null,
          provider: winner.provider,
          shadowed: false,
        };
      }
      return describeWinner({ definition: winner ?? {}, bundle: skill, inventory });
    },
  };
}
