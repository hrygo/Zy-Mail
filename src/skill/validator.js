import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";

export class SkillBundleValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkillBundleValidationError";
    this.code = "SKILL_BUNDLE_INVALID";
  }
}

function fail(message) {
  throw new SkillBundleValidationError(message);
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX_LENGTH = 64;
const DESCRIPTION_MAX_LENGTH = 1024;
const COMPATIBILITY_MAX_LENGTH = 500;
const STANDARD_FIELDS = new Set(["name", "description", "license", "compatibility", "allowed-tools", "metadata"]);
const BLOCK_SCALAR = /^[|>][+-]?$/u;
const SCALAR_NON_STRING = /^(?:~|null|true|false|[+-]?(?:(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[+-]?[\d_]+)?|\.(?:inf|nan)|0[xob][\da-f_]+))$/iu;

function parseString(value, field) {
  const raw = value.trim();
  const quoted = /^(("(?:[^"\\]|\\.)*")|('(?:[^']|'')*'))(?:\s+#.*)?$/u.exec(raw);
  if (quoted?.[2]) {
    try { return JSON.parse(quoted[2]); }
    catch { fail(`SKILL.md frontmatter ${field} must be a YAML string`); }
  }
  if (quoted?.[3]) return quoted[3].slice(1, -1).replaceAll("''", "'");
  const plain = raw.replace(/(?:^|\s+)#.*$/u, "").trimEnd();
  if (/^(?:[\[{!&*"'\]]|[-?:](?:\s|$))/u.test(plain) || /:(?:\s|$)/u.test(plain) || SCALAR_NON_STRING.test(plain)) {
    fail(`SKILL.md frontmatter ${field} must be a string`);
  }
  return plain;
}

function blockString(lines, marker) {
  const indents = lines.filter(line => line.trim()).map(line => /^ */u.exec(line)[0].length);
  const indent = indents.length ? Math.min(...indents) : 0;
  const values = lines.map(line => line.slice(indent));
  const content = marker.startsWith("|") ? values.join("\n")
    : values.map((line, index) => index === 0 ? line : `${line && values[index - 1] ? " " : "\n"}${line}`).join("");
  const terminated = values.length ? `${content}\n` : "";
  if (marker.endsWith("+")) return terminated;
  const stripped = terminated.replace(/\n+$/u, "");
  return marker.endsWith("-") || !stripped ? stripped : `${stripped}\n`;
}

function parseMetadata(rest, lines, legacy) {
  if (/^\{\}(?:\s+#.*)?$/u.test(rest.trim()) && !lines.some(line => line.trim())) return {};
  if (rest.trim() && !rest.trim().startsWith("#")) fail("SKILL.md frontmatter metadata must be flat string values");
  const values = {};
  let indent = null;
  const content = lines.filter(line => line.trim() && !line.trimStart().startsWith("#"));
  if (legacy && /^\s+requires:\s*$/u.test(content[0] ?? "")) {
    const [, bins, ...items] = content;
    if (/^\s+bins:\s*$/u.test(bins ?? "") && items.every(line => /^\s+-\s+\S/u.test(line))) {
      return { legacyRequires: items.map(line => parseString(line.replace(/^\s+-\s+/u, ""), "metadata.requires.bins")) };
    }
  }
  for (const line of content) {
    const match = /^( +)([A-Za-z0-9_.-]+):(?:[ \t]+(.*)|$)/u.exec(line);
    if (!match || (indent !== null && match[1].length !== indent)) fail("SKILL.md frontmatter metadata must be flat string values");
    const [, spaces, key, value] = match;
    indent ??= spaces.length;
    if (Object.hasOwn(values, key)) fail(`SKILL.md frontmatter duplicate metadata field: ${key}`);
    if (!value || value.startsWith("#") || BLOCK_SCALAR.test(value)) fail("SKILL.md frontmatter metadata must be flat string values");
    Object.defineProperty(values, key, { value: parseString(value, `metadata.${key}`), enumerable: true });
  }
  if (content.length === 0) fail("SKILL.md frontmatter metadata must be flat string values");
  return { values };
}

function frontmatterFields(text, { legacy }) {
  const source = String(text || "").replaceAll("\r\n", "\n");
  if (!source.startsWith("---\n")) return null;
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?=\n|$)/u.exec(source);
  if (!match) fail("SKILL.md frontmatter is not closed");
  const raw = match[1];
  const lines = raw.split("\n");
  const fields = new Map();
  let metadata = {};
  let legacyRequires = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    if (!line.trim() || line.startsWith("#")) continue;
    const pair = /^([A-Za-z0-9_.-]+):(?:[ \t]+(.*)|$)/u.exec(line);
    if (!pair) fail("SKILL.md frontmatter must be a YAML mapping");
    const [, key, rest = ""] = pair;
    if (fields.has(key)) fail(`SKILL.md frontmatter duplicate field: ${key}`);
    if (!legacy && !STANDARD_FIELDS.has(key)) fail(`SKILL.md frontmatter unexpected field: ${key}`);
    const children = [];
    while (index < lines.length && (/^ +/u.test(lines[index]) || !lines[index].trim())) children.push(lines[index++]);
    if (key === "metadata") {
      const parsed = parseMetadata(rest, children, legacy);
      metadata = parsed.values ?? {};
      legacyRequires = parsed.legacyRequires ?? [];
      fields.set(key, metadata);
    } else if (BLOCK_SCALAR.test(rest)) {
      fields.set(key, blockString(children, rest));
    } else if (STANDARD_FIELDS.has(key) || key === "x-entry-profile") {
      if (children.some(child => child.trim() && !child.trimStart().startsWith("#"))) {
        fail(`SKILL.md frontmatter ${key} must be a string`);
      }
      fields.set(key, parseString(rest, key));
    } else {
      fields.set(key, null);
    }
  }
  const standardProfile = metadata["entry-profile"];
  const legacyProfile = fields.get("x-entry-profile");
  if (standardProfile !== undefined && legacyProfile !== undefined && standardProfile !== legacyProfile) {
    fail("SKILL.md frontmatter entry profile markers conflict");
  }
  const entryProfile = standardProfile ?? legacyProfile;
  if (entryProfile === "") fail("SKILL.md frontmatter entry profile must be non-empty");
  return { raw, fields, metadata, legacyRequires, entryProfile };
}

/** Read a profile from a current or historical bundle, even when its old header is minimal. */
export function readSkillEntryProfile(text) {
  return frontmatterFields(text, { legacy: true })?.entryProfile ?? null;
}

/** Parse the portable block-mapping subset used by the published Skill. */
export function parseSkillFrontmatter(text, { mode = "strict" } = {}) {
  const { raw, fields, metadata, legacyRequires, entryProfile } = frontmatterFields(text, { legacy: mode === "compatibility" })
    ?? fail("SKILL.md must start with YAML frontmatter");
  const name = fields.get("name") ?? "";
  const description = fields.get("description") ?? "";
  const compatibility = fields.get("compatibility") ?? "";
  if (!name || name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) fail("SKILL.md frontmatter name is invalid");
  if (!description.trim()) fail("SKILL.md frontmatter description is required");
  if (Array.from(description).length > DESCRIPTION_MAX_LENGTH) fail("SKILL.md frontmatter description is too long");
  if (fields.has("compatibility") && !compatibility.trim()) fail("SKILL.md frontmatter compatibility must be non-empty");
  if (Array.from(compatibility).length > COMPATIBILITY_MAX_LENGTH) fail("SKILL.md frontmatter compatibility is too long");
  return {
    name,
    description: description.trim(),
    compatibility,
    metadata,
    entry_profile: entryProfile ?? null,
    ...(legacyRequires.length > 0 ? { legacy_requires_bins: legacyRequires } : {}),
    raw,
  };
}

function safeRelativePath(root, candidate) {
  const value = String(candidate || "");
  if (!value || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    fail(`unsafe Skill path: ${value || "<empty>"}`);
  }
  const normalized = value.replaceAll("/", sep);
  const absolute = resolve(root, normalized);
  const rel = relative(root, absolute);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) fail(`unsafe Skill path: ${value}`);
  return rel.split(sep).join("/");
}

const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const isExcludedFile = (name) => EXCLUDED_FILES.has(name) || name.startsWith("._");

function filesUnder(root, current = root, result = []) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (isExcludedFile(entry.name)) continue;
    const absolute = join(current, entry.name);
    const rel = relative(root, absolute).split(sep).join("/");
    safeRelativePath(root, rel);
    if (entry.isSymbolicLink()) fail(`Skill bundle may not contain symlinks: ${rel}`);
    if (entry.isDirectory()) filesUnder(root, absolute, result);
    else if (entry.isFile()) result.push(rel);
  }
  return result.sort();
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function markdownLinks(filePath) {
  const source = readFileSync(filePath, "utf8");
  const links = [];
  for (const match of source.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) links.push(match[1]);
  return links;
}

function manifestEntries(manifest) {
  if (!manifest) return [];
  if (Array.isArray(manifest)) return manifest;
  if (Array.isArray(manifest.files)) return manifest.files;
  if (Array.isArray(manifest.skill?.files)) return manifest.skill.files;
  return [];
}

/**
 * The token counter used for structural budgeting.
 *
 * This is deliberately **not** a model tokenizer and must never be reported as
 * one. No BPE tokenizer ships with this project, and a real token total only
 * exists once a model has actually run — that number comes from the paired
 * usage accounting in the evaluation harness, not from reading a file. What
 * this counter provides is a deterministic, dependency-free number that two
 * runs can be compared against, with the id and version recorded so a
 * measurement is always attributable to the counter that produced it.
 *
 * The shape of the estimate follows the usual split: CJK is close to one token
 * per character, while English text compresses to roughly four characters per
 * token.
 */
export const SKILL_TOKEN_ESTIMATOR = Object.freeze({
  id: "zymail-structural-v1",
  version: 1,
  kind: "estimate",
  note: "structural estimate, not a model tokenizer; real token totals come from paired usage accounting",
  count(text) {
    const source = String(text ?? "");
    let cjk = 0;
    let other = 0;
    for (const char of source) {
      const code = char.codePointAt(0);
      // CJK, kana, hangul and fullwidth forms: the ranges a Chinese-first
      // mailbox actually contains.
      if (
        (code >= 0x3040 && code <= 0x30ff)
        || (code >= 0x3400 && code <= 0x4dbf)
        || (code >= 0x4e00 && code <= 0x9fff)
        || (code >= 0xac00 && code <= 0xd7af)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xff00 && code <= 0xff60)
      ) {
        cjk += 1;
      } else {
        other += 1;
      }
    }
    return cjk + Math.ceil(other / 4);
  },
});

/**
 * The load chains a host actually walks.
 *
 * `entry` is read on every turn; `references` are read only when that route is
 * taken. Declaring them makes the cost of a route measurable instead of
 * assumed, and makes an accidental re-link — the MCP path quietly pulling in
 * the whole CLI tutorial again — a validation failure rather than a slow
 * regression nobody notices.
 *
 * Budgets are the *pre-optimization* byte counts, so the check is "this route
 * must not grow", not "this route must be small". A budget is never a licence
 * to delete a safety rule to make room; it is a tripwire for accidental growth.
 */
export const SKILL_ROUTES = Object.freeze({
  cli_send: Object.freeze({
    entry: "SKILL.md",
    references: Object.freeze(["references/send-and-reply.md"]),
    primary: true,
    budget_bytes: 33_743,
  }),
  legacy_send: Object.freeze({
    entry: "SKILL.md",
    references: Object.freeze(["references/send-and-reply.md", "references/legacy-send.md"]),
    // On-demand superset of cli_send, so it is exempt from the disjointness
    // rule; it is measured and reported separately all the same.
    primary: false,
    budget_bytes: 36_405,
  }),
});

/**
 * Per-file structural sentinel.
 *
 * The CLI send reference is the one file every writing task loads, so its size
 * is tracked directly rather than only through the chain total.
 */
export const SKILL_FILE_BUDGETS = Object.freeze({
  // The entry file is the one cost every run pays before it can act, and it
  // was the one file with no budget: references are capped because a route may
  // load several, but the entry had no ceiling even though a task that reads
  // nothing else still pays it in full, on every turn of a long task. At 96%
  // of the CLI entry's pre-action cost, it was where that path's real weight
  // sat. Now 19,438 bytes, down from 22,298, by moving send-only rules behind
  // the send route and dropping text the routed references already carried.
  // The headroom is small on purpose; the number should fall, not creep.
  "SKILL.md": 19_800,
  "references/send-and-reply.md": 13_086,
});

/**
 * The routes and per-file budgets the shipped Skill is held to.
 *
 * `legacy_send` is the on-demand superset of `cli_send`, so it is measured
 * separately rather than folded in.
 */
export const SKILL_ROUTES_BY_PROFILE = Object.freeze({
  cli: Object.freeze({
    cli_send: SKILL_ROUTES.cli_send,
    legacy_send: SKILL_ROUTES.legacy_send,
  }),
});

export const SKILL_FILE_BUDGETS_BY_PROFILE = Object.freeze({
  cli: SKILL_FILE_BUDGETS,
});

// Two routes that both claim a turn must not load the same reference: that is
// exactly the "MCP path loads the whole CLI tutorial" regression.
function assertRoutesDisjoint(routes) {
  const primaries = Object.entries(routes).filter(([, route]) => route.primary);
  for (let i = 0; i < primaries.length; i += 1) {
    for (let j = i + 1; j < primaries.length; j += 1) {
      const [leftName, left] = primaries[i];
      const [rightName, right] = primaries[j];
      const shared = left.references.filter((file) => right.references.includes(file));
      if (shared.length > 0) {
        fail(`Skill routes ${leftName} and ${rightName} both load: ${shared.join(", ")}`);
      }
    }
  }
}

// A reference that links back to a reference that requires it creates a load
// cycle: following the routing rule can never terminate.
function assertNoReferenceCycles(root, referenceFiles) {
  const edges = new Map();
  for (const file of referenceFiles) {
    const links = new Set();
    for (const link of markdownLinks(join(root, file))) {
      if (!link || link.startsWith("#") || /^[a-z]+:/i.test(link)) continue;
      const absolute = resolve(join(root, file, ".."), link);
      const relativeTarget = relative(root, absolute).split(sep).join("/");
      if (referenceFiles.includes(relativeTarget)) links.add(relativeTarget);
    }
    edges.set(file, [...links]);
  }
  const state = new Map();
  const stack = [];
  function visit(file) {
    if (state.get(file) === "done") return;
    if (state.get(file) === "open") {
      const cycle = [...stack.slice(stack.indexOf(file)), file].join(" -> ");
      fail(`Skill references form a load cycle: ${cycle}`);
    }
    state.set(file, "open");
    stack.push(file);
    for (const next of edges.get(file) ?? []) visit(next);
    stack.pop();
    state.set(file, "done");
  }
  for (const file of referenceFiles) visit(file);
  return edges;
}

/**
 * Measure one route's real load, split by turn.
 *
 * `first_turn` is everything a host reads when it takes this route on a cold
 * turn. `reentry` is what a *later* turn costs: the entry file is already in
 * context, so only a reference the model has not read yet is new. Reporting
 * only the first-turn number would hide the fact that the entry file is paid
 * for on every single turn of a long task.
 */
export function measureSkillRoute(root, route) {
  const absoluteRoot = resolve(root);
  const readOne = (relativePath) => {
    const text = readFileSync(join(absoluteRoot, relativePath), "utf8");
    return {
      path: relativePath,
      bytes: Buffer.byteLength(text, "utf8"),
      estimated_tokens: SKILL_TOKEN_ESTIMATOR.count(text),
    };
  };
  const files = [route.entry, ...route.references].map(readOne);
  const entryBytes = files[0].bytes;
  const referenceBytes = files.slice(1).reduce((sum, file) => sum + file.bytes, 0);
  const referenceTokens = files.slice(1).reduce((sum, file) => sum + file.estimated_tokens, 0);
  return {
    files,
    first_turn: {
      bytes: entryBytes + referenceBytes,
      estimated_tokens: files[0].estimated_tokens + referenceTokens,
    },
    // A follow-up turn that needs one more reference pays only for that file.
    reentry: {
      bytes: referenceBytes,
      estimated_tokens: referenceTokens,
    },
    entry_repeat_per_turn: { bytes: entryBytes, estimated_tokens: files[0].estimated_tokens },
    budget_bytes: route.budget_bytes ?? null,
    within_budget: route.budget_bytes === undefined || (entryBytes + referenceBytes) <= route.budget_bytes,
    tokenizer: { id: SKILL_TOKEN_ESTIMATOR.id, version: SKILL_TOKEN_ESTIMATOR.version, kind: SKILL_TOKEN_ESTIMATOR.kind },
  };
}

// A send reference whose instructions contradict each other is worse than a slow
// one: the agent cannot tell which approval entry point is real. The approval is
// granted in the protected UI and nowhere else, so a reference that asks the
// user for a token or handle is sending the agent after a credential the product
// does not mint.
function assertApprovalEntrypointsConsistent(root) {
  const path = join(root, "references/send-and-reply.md");
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  if (!/不要向用户索要\s*approval\s*(?:token|handle)/.test(text)) {
    fail("the send reference must forbid asking the user for an approval credential");
  }
  for (const sentence of text.split(/[。\n]/)) {
    if (/向用户索要\s*approval\s*(?:token|handle)/.test(sentence) && !/不要|不得|勿/.test(sentence)) {
      fail(`the send reference asks for a credential the product does not mint: ${sentence.trim().slice(0, 80)}`);
    }
  }
}

// A terminal result has no next step. Reading help off `next_action: null` is
// the exact reflex this check exists to delete.
function assertNoTerminalHelp(text, relativePath) {
  if (/next_action:?\s*`?null`?[\s\S]{0,80}?读\s*`?zy-mail help/.test(text)) {
    fail(`${relativePath} sends the agent to help after a terminal next_action: null`);
  }
}

/**
 * Validate the declared load chains against the bundle on disk.
 *
 * Called from `validateSkillBundle` so the installer, the release packager and
 * `zy-mail validate-skill` all enforce the same rules — a budget that only one
 * script checks is a budget that silently stops being true.
 */
export function validateSkillRoutes(root, routes = SKILL_ROUTES, fileBudgets = SKILL_FILE_BUDGETS) {
  const absoluteRoot = resolve(root);
  const allReferences = [...new Set(Object.values(routes).flatMap((route) => route.references))];
  for (const file of allReferences) {
    if (!existsSync(join(absoluteRoot, file))) fail(`Skill route references a missing file: ${file}`);
  }
  for (const [name, route] of Object.entries(routes)) {
    if (!existsSync(join(absoluteRoot, route.entry))) fail(`Skill route ${name} has no entry file: ${route.entry}`);
  }
  assertRoutesDisjoint(routes);
  assertNoReferenceCycles(absoluteRoot, allReferences);
  assertApprovalEntrypointsConsistent(absoluteRoot);
  for (const [name, route] of Object.entries(routes)) {
    const text = readFileSync(join(absoluteRoot, route.entry), "utf8");
    for (const reference of route.references) {
      if (!text.includes(reference.split("/").pop())) {
        fail(`Skill entry ${route.entry} does not route to ${reference} for ${name}`);
      }
    }
    assertNoTerminalHelp(readFileSync(join(absoluteRoot, route.references[0]), "utf8"), route.references[0]);
  }
  // Per-file sentinels are checked before the chain totals. A file that has
  // outgrown its own budget is the specific diagnosis; reporting only the
  // chain overrun would hide which file actually grew and invite someone to
  // "fix" it by trimming a different reference.
  for (const [file, budget] of Object.entries(fileBudgets)) {
    const bytes = Buffer.byteLength(readFileSync(join(absoluteRoot, file), "utf8"), "utf8");
    if (bytes > budget) {
      // The entry file is not a reference, and calling it one sent whoever hit
      // the ceiling looking in the wrong directory for what to trim.
      const kind = file === "SKILL.md" ? "Skill entry file" : "Skill reference";
      fail(`${kind} ${file} is ${bytes} bytes, over its ${budget} byte budget`);
    }
  }
  const measurements = {};
  for (const [name, route] of Object.entries(routes)) {
    const measurement = measureSkillRoute(absoluteRoot, route);
    if (!measurement.within_budget) {
      fail(`Skill route ${name} grew to ${measurement.first_turn.bytes} bytes, over its ${route.budget_bytes} byte budget`);
    }
    measurements[name] = measurement;
  }
  for (const [file, budget] of Object.entries(fileBudgets)) {
    measurements[`file:${file}`] = {
      path: file,
      bytes: Buffer.byteLength(readFileSync(join(absoluteRoot, file), "utf8"), "utf8"),
      budget_bytes: budget,
      within_budget: true,
    };
  }
  return { ok: true, routes: measurements };
}

/** Validate a copied Skill bundle and, when provided, its release hashes. */
export function validateSkillBundle(bundlePath, manifest = null, {
  frontmatter = "strict", routes = true, profile = "cli", requireDirectoryName = false,
} = {}) {
  const root = resolve(bundlePath);
  const declaredRoutes = SKILL_ROUTES_BY_PROFILE[profile];
  if (!declaredRoutes) fail(`unknown Skill entry profile: ${profile}`);
  const entryPath = join(root, "SKILL.md");
  if (!existsSync(entryPath) || !lstatSync(entryPath).isFile()) fail("Skill bundle is missing SKILL.md");
  const front = parseSkillFrontmatter(readFileSync(entryPath, "utf8"), { mode: frontmatter });
  if (requireDirectoryName && basename(root) !== front.name) fail("Skill directory name must match its frontmatter name");
  if (frontmatter === "strict" && routes && front.entry_profile === null) fail("Skill frontmatter must declare metadata.entry-profile");
  if (front.entry_profile !== null && front.entry_profile !== profile) fail("Skill frontmatter entry profile does not match the requested profile");
  const files = filesUnder(root);
  const referenceFiles = files.filter((file) => file.startsWith("references/") && extname(file) === ".md");
  const referenced = new Set();
  for (const file of files.filter((item) => extname(item) === ".md")) {
    for (const link of markdownLinks(join(root, file))) {
      if (!link || link.startsWith("#") || /^[a-z]+:/i.test(link)) continue;
      const absolute = resolve(join(root, file, ".."), link);
      const relativeTarget = safeRelativePath(root, relative(root, absolute).split(sep).join("/"));
      if (referenceFiles.includes(relativeTarget)) referenced.add(relativeTarget);
    }
  }
  for (const file of referenceFiles) {
    if (!referenced.has(file)) fail(`unreferenced Skill reference: ${file}`);
  }

  const hashes = {};
  for (const file of files) hashes[file] = fileHash(join(root, file));
  if (manifest !== null && manifest !== undefined) {
    const declaredPaths = new Set();
    for (const entry of manifestEntries(manifest)) {
      const declared = typeof entry === "string" ? { path: entry } : entry;
      let path = String(declared.path || declared.file || "");
      if (path.startsWith("skill/")) path = path.slice("skill/".length);
      path = safeRelativePath(root, path);
      if (declaredPaths.has(path)) fail(`duplicate manifest file in Skill bundle: ${path}`);
      declaredPaths.add(path);
      if (!Object.prototype.hasOwnProperty.call(hashes, path)) fail(`manifest file is missing from Skill bundle: ${path}`);
      if (declared.sha256 && declared.sha256 !== hashes[path]) fail(`Skill hash drift: ${path}`);
    }
    for (const file of files) if (!declaredPaths.has(file)) fail(`Skill file is missing from manifest: ${file}`);
  }
  const load = routes ? validateSkillRoutes(root, declaredRoutes, SKILL_FILE_BUDGETS_BY_PROFILE[profile]) : null;
  return { ok: true, files, sha256: hashes, ...(load ? { load } : {}) };
}
