#!/usr/bin/env node
/**
 * Build-time single-source brand generator for Zy-Mail.
 *
 * Reads the public default brand document (config/brand.public.json), validates it
 * against config/brand.schema.json, optionally merges an external override, and
 * writes every build artifact into an OS temp directory or a gitignored build
 * directory. Nothing is ever written below tracked source paths.
 *
 * Outputs (relative to --out):
 *   brand.json                 resolved brand document
 *   brand.constants.rs         Rust compile-time include constants
 *   tauri.brand.conf.json      Tauri --config overlay (productName, windows, bundle metadata)
 *   vite.define.json           Vite define map (__ZYMAIL_BRAND_*__ globals)
 *   plugin/locale/*.json       plugin staging copy with display name substituted
 *   plugin/brand.json          plugin brand metadata for staging
 *   icons/*                    external brand icon set (when --icon-source is given)
 *   manifest.json              deterministic receipt: sources, outputs, sha256 digests
 *
 * Usage:
 *   node scripts/apply-brand.mjs [--out <dir>] [--override <file>]
 *                                [--icon-source <dir>] [--public <file>]
 *                                [--schema <file>] [--tauri-conf <file>]
 *                                [--json] [--quiet]
 *
 * Environment:
 *   ZYMAIL_BRAND_OVERRIDE    path to an external brand override JSON (same as --override)
 *   ZYMAIL_BRAND_ICON_SOURCE path to an external icon directory (same as --icon-source)
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { brandDefineMap } from "../webui/brand-define.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..");
export const DEFAULT_OUT_DIR = resolve(ROOT, "desktop", ".cache", "brand");
export const DEFAULT_PUBLIC_CONFIG = resolve(ROOT, "config", "brand.public.json");
export const DEFAULT_SCHEMA = resolve(ROOT, "config", "brand.schema.json");
export const DEFAULT_TAURI_CONF = resolve(ROOT, "desktop", "src-tauri", "tauri.conf.json");

/** Repo-relative locations accepted as brand output roots (all gitignored). */
const ALLOWED_REPO_OUT_ROOTS = [
  "desktop/.cache/brand",
  "desktop/src-tauri/target/brand",
  "node_modules/.cache/brand",
  "dist/brand",
];
const BRAND_FIELDS = ["displayName", "shortName", "description", "publisher"];
const ICON_SET_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

export class BrandError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "BrandError";
    this.code = code;
  }
}

const SCHEMA_ANNOTATIONS = new Set([
  "$schema", "$id", "$comment", "title", "description", "default", "examples",
]);
const SCHEMA_KEYWORDS = new Set([
  ...SCHEMA_ANNOTATIONS,
  "type", "const", "enum", "properties", "required", "additionalProperties",
  "minLength", "maxLength", "pattern", "items", "minimum", "maximum",
]);

function jsonEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function schemaFail(code, path, message) {
  throw new BrandError(code, path + ": " + message);
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  return false;
}

/**
 * Validate a value against the subset of JSON Schema used by brand.schema.json.
 * Any validation keyword this validator does not understand is rejected instead
 * of being silently skipped, so a schema change cannot weaken the gate.
 */
export function assertBrandSchemaValue(value, schema, { code = "BRAND_CONFIG_INVALID", path = "brand" } = {}) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new BrandError("BRAND_SCHEMA_INVALID", "brand schema must be a JSON object");
  }
  for (const keyword of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.has(keyword)) {
      throw new BrandError("BRAND_SCHEMA_UNSUPPORTED", "unsupported brand schema keyword: " + keyword);
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      schemaFail(code, path, "expected " + types.join(" | "));
    }
  }
  if (Object.hasOwn(schema, "const") && !jsonEqual(value, schema.const)) {
    schemaFail(code, path, "must equal " + JSON.stringify(schema.const));
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => jsonEqual(entry, value))) {
    schemaFail(code, path, "must be one of " + JSON.stringify(schema.enum));
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      schemaFail(code, path, "must be at least " + schema.minLength + " characters");
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      schemaFail(code, path, "must be at most " + schema.maxLength + " characters");
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      schemaFail(code, path, "must match " + schema.pattern);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) schemaFail(code, path, "must be >= " + schema.minimum);
    if (typeof schema.maximum === "number" && value > schema.maximum) schemaFail(code, path, "must be <= " + schema.maximum);
  }
  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) => {
        assertBrandSchemaValue(item, schema.items, { code, path: path + "[" + index + "]" });
      });
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const field of schema.required) {
        if (!Object.hasOwn(value, field)) schemaFail(code, path + "." + field, "is required");
      }
    }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) {
        assertBrandSchemaValue(value[key], properties[key], { code, path: path + "." + key });
        continue;
      }
      if (schema.additionalProperties === false) {
        schemaFail(code, path + "." + key, "is not an allowed field");
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        assertBrandSchemaValue(value[key], schema.additionalProperties, { code, path: path + "." + key });
      }
    }
  }
}

function readJsonFile(filePath, code, label) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new BrandError(code, label + " could not be read: " + error.message, { cause: error });
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new BrandError(code, label + " is not valid JSON: " + error.message, { cause: error });
  }
}

function assertDisplayFieldShape(brand, code) {
  for (const field of BRAND_FIELDS) {
    const value = brand[field];
    if (typeof value !== "string") continue;
    if (value !== value.trim()) schemaFail(code, "brand." + field, "must not have leading or trailing whitespace");
    const hasControlCharacter = [...value].some((character) => {
      const point = character.codePointAt(0);
      return point < 0x20 || point === 0x7f;
    });
    if (hasControlCharacter) schemaFail(code, "brand." + field, "must not contain control characters");
  }
  if (brand.iconSet !== undefined && (typeof brand.iconSet !== "string" || !ICON_SET_PATTERN.test(brand.iconSet))) {
    schemaFail(code, "brand.iconSet", "must be a safe icon set identifier");
  }
}

/**
 * Resolve public defaults plus an optional override and validate the merged
 * document against the brand schema (fail-closed on unknown or invalid fields).
 */
export function resolveBrandConfig({
  publicPath = DEFAULT_PUBLIC_CONFIG,
  schemaPath = DEFAULT_SCHEMA,
  overridePath = null,
} = {}) {
  const schema = readJsonFile(schemaPath, "BRAND_SCHEMA_INVALID", "brand schema");
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new BrandError("BRAND_SCHEMA_INVALID", "brand schema must be a JSON object");
  }
  const publicBrand = readJsonFile(publicPath, "BRAND_PUBLIC_INVALID", "public brand config");
  if (publicBrand === null || typeof publicBrand !== "object" || Array.isArray(publicBrand)) {
    throw new BrandError("BRAND_PUBLIC_INVALID", "public brand config must be a JSON object");
  }
  assertBrandSchemaValue(publicBrand, schema, { code: "BRAND_PUBLIC_INVALID" });
  assertDisplayFieldShape(publicBrand, "BRAND_PUBLIC_INVALID");

  let brand = publicBrand;
  let overrideApplied = false;
  if (overridePath) {
    const override = readJsonFile(overridePath, "BRAND_OVERRIDE_INVALID", "brand override");
    if (override === null || typeof override !== "object" || Array.isArray(override)) {
      throw new BrandError("BRAND_OVERRIDE_INVALID", "brand override must be a JSON object");
    }
    brand = { ...publicBrand, ...override };
    assertBrandSchemaValue(brand, schema, { code: "BRAND_OVERRIDE_INVALID" });
    assertDisplayFieldShape(brand, "BRAND_OVERRIDE_INVALID");
    overrideApplied = true;
  }
  return {
    brand: Object.freeze({ ...brand }),
    overrideApplied,
    publicBrand: Object.freeze({ ...publicBrand }),
    schema,
  };
}

function rustStringLiteral(value) {
  const literal = JSON.stringify(value);
  if (literal.includes("\\u")) {
    throw new BrandError("BRAND_CONFIG_INVALID", "brand strings must not require JSON unicode escapes for Rust constants");
  }
  return literal;
}

export function renderRustConstants(brand) {
  return [
    "// Generated by scripts/apply-brand.mjs. Do not edit by hand.",
    "// Public defaults come from config/brand.public.json; an external build override may replace them.",
    "pub const DISPLAY_NAME: &str = " + rustStringLiteral(brand.displayName) + ";",
    "pub const SHORT_NAME: &str = " + rustStringLiteral(brand.shortName) + ";",
    "pub const DESCRIPTION: &str = " + rustStringLiteral(brand.description) + ";",
    "pub const PUBLISHER: &str = " + rustStringLiteral(brand.publisher) + ";",
    "",
  ].join("\n");
}

export function tauriBrandOverlay({ brand, tauriConf, iconPaths = null } = {}) {
  const base = tauriConf && typeof tauriConf === "object" ? tauriConf : {};
  const baseWindows = Array.isArray(base.app?.windows) && base.app.windows.length > 0
    ? base.app.windows
    : [{ label: "main" }];
  const windows = baseWindows.map((window) => ({ ...window, title: brand.displayName }));
  const bundle = {
    publisher: brand.publisher,
    shortDescription: brand.description,
    longDescription: brand.description,
  };
  if (Array.isArray(iconPaths) && iconPaths.length > 0) bundle.icon = iconPaths;
  return {
    productName: brand.displayName,
    app: { windows },
    bundle,
  };
}

function replaceBrandDisplayName(value, displayName, sourceDisplayNames = []) {
  if (typeof value === "string") {
    let replaced = value;
    for (const source of [...sourceDisplayNames, "Zy-Mail"]) {
      if (typeof source !== "string" || source === "" || source === displayName) continue;
      replaced = replaced.split(source).join(displayName);
    }
    return replaced;
  }
  if (Array.isArray(value)) return value.map((item) => replaceBrandDisplayName(item, displayName, sourceDisplayNames));
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = replaceBrandDisplayName(entry, displayName, sourceDisplayNames);
    return result;
  }
  return value;
}

function isPathInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function realResolvePath(target) {
  let cursor = resolve(target);
  const tail = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let real = cursor;
  try {
    real = realpathSync(cursor);
  } catch {
    // Keep the lexically resolved path when the location cannot be canonicalized.
  }
  return resolve(real, ...tail);
}

/**
 * Repo-relative brand out roots are spelled with `/`; normalize Windows `\`
 * separators before matching so CI on Windows accepts the same gitignored roots.
 */
export function isAllowedBrandOutRelativePath(rel) {
  const normalized = String(rel || "").split(/[\\/]+/).join("/");
  return ALLOWED_REPO_OUT_ROOTS.some((allowed) => normalized === allowed || normalized.startsWith(allowed + "/"));
}

/**
 * Reject output directories that are not an OS temp path or one of the
 * gitignored brand build roots. Both the lexical and symlink-resolved paths
 * must be safe, so a symlink cannot smuggle writes into tracked source.
 */
export function assertSafeBrandOutDir(outDir, { rootDir = ROOT, tempRoot = tmpdir() } = {}) {
  const lexical = resolve(outDir);
  const real = realResolvePath(outDir);
  const tempCandidates = [resolve(tempRoot)];
  try { tempCandidates.push(realpathSync(tempRoot)); } catch { /* the OS temp root normally exists */ }
  const insideTemp = tempCandidates.some((candidate) => isPathInside(lexical, candidate) || isPathInside(real, candidate));
  if (insideTemp) return lexical;

  const root = resolve(rootDir);
  const realRoot = realResolvePath(root);
  const okRepoPath = (candidateRoot, candidate) => {
    const rel = relative(candidateRoot, candidate);
    if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return false;
    return isAllowedBrandOutRelativePath(rel);
  };
  if (okRepoPath(root, lexical) && okRepoPath(realRoot, real)) return lexical;
  throw new BrandError(
    "BRAND_OUT_UNSAFE",
    "refusing to write brand outputs outside an OS temp directory or gitignored build root: " + lexical,
  );
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function planBrandIcons({ brand, tauriConf, iconSource }) {
  const wantsIcons = Boolean(brand.iconSet) || Boolean(iconSource);
  if (!wantsIcons) return { mode: "default", iconSet: null, files: [], sources: [] };
  if (!iconSource) {
    throw new BrandError("BRAND_ICONS_UNAVAILABLE", "brand.iconSet is set but no external icon source was provided (--icon-source)");
  }
  if (!existsSync(iconSource)) {
    throw new BrandError("BRAND_ICONS_UNAVAILABLE", "external icon source does not exist: " + iconSource);
  }
  const configuredIcons = Array.isArray(tauriConf?.bundle?.icon) && tauriConf.bundle.icon.length > 0
    ? tauriConf.bundle.icon
    : ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.icns", "icons/icon.ico", "icons/icon.png"];
  const files = [];
  const sources = [];
  for (const relativeIcon of configuredIcons) {
    const iconName = basename(relativeIcon);
    const candidates = [join(iconSource, iconName), join(iconSource, relativeIcon)];
    const source = candidates.find((candidate) => existsSync(candidate));
    if (!source) {
      throw new BrandError("BRAND_ICONS_UNAVAILABLE", "external icon source is missing " + iconName);
    }
    files.push("icons/" + iconName);
    sources.push({ source, iconName });
  }
  return { mode: "branded", iconSet: brand.iconSet || null, files, sources };
}

/**
 * Write all generated artifacts into a validated out dir. The directory is
 * treated as generator-owned: it is recreated on each run.
 */
export function writeBrandOutputs({
  brand,
  outDir,
  rootDir = ROOT,
  tauriConfPath = DEFAULT_TAURI_CONF,
  iconSource = null,
  publicPath = DEFAULT_PUBLIC_CONFIG,
  schemaPath = DEFAULT_SCHEMA,
  overrideApplied = false,
  sourceDisplayNames = [],
  tempRoot = tmpdir(),
} = {}) {
  const safeOut = assertSafeBrandOutDir(outDir, { rootDir, tempRoot });
  const tauriConf = readJsonFile(tauriConfPath, "BRAND_TAURI_CONFIG_INVALID", "tauri.conf.json");
  // Validate every external input (icons included) before touching the output dir.
  const iconPlan = planBrandIcons({ brand, tauriConf, iconSource });
  rmSync(safeOut, { recursive: true, force: true });
  mkdirSync(safeOut, { recursive: true });

  const outputs = [];
  const writeOutput = (relPath, content) => {
    const target = resolve(safeOut, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    outputs.push({
      path: relPath.split(sep).join("/"),
      bytes: Buffer.byteLength(content),
      sha256: sha256(content),
    });
    return target;
  };

  writeOutput("brand.json", JSON.stringify(brand, null, 2) + "\n");

  const iconPaths = [];
  for (const icon of iconPlan.sources) {
    const target = resolve(safeOut, "icons", icon.iconName);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(icon.source));
    iconPaths.push(target);
  }
  const icons = { mode: iconPlan.mode, iconSet: iconPlan.iconSet, files: iconPlan.files, absolutePaths: iconPaths };
  const overlay = tauriBrandOverlay({ brand, tauriConf, iconPaths: icons.mode === "branded" ? icons.absolutePaths : null });
  writeOutput("tauri.brand.conf.json", JSON.stringify(overlay, null, 2) + "\n");
  writeOutput("brand.constants.rs", renderRustConstants(brand));
  writeOutput("vite.define.json", JSON.stringify(brandDefineMap(brand), null, 2) + "\n");

  const localeSourceDir = resolve(rootDir, "packages", "dsh-mail", "locale");
  for (const locale of ["zh", "en"]) {
    const sourcePath = join(localeSourceDir, locale + ".json");
    if (!existsSync(sourcePath)) continue;
    const original = readJsonFile(sourcePath, "BRAND_PLUGIN_SOURCE_INVALID", "plugin locale " + locale);
    const rebranded = replaceBrandDisplayName(original, brand.displayName, sourceDisplayNames);
    writeOutput("plugin/locale/" + locale + ".json", JSON.stringify(rebranded, null, 2) + "\n");
  }
  writeOutput("plugin/brand.json", JSON.stringify({
    schema_version: 1,
    displayName: brand.displayName,
    shortName: brand.shortName,
    description: brand.description,
    publisher: brand.publisher,
    technicalIdentifiers: { packageName: "dsh-coremail", pluginId: "dsh-mail", cli: "zy-mail" },
  }, null, 2) + "\n");

  const relPath = (target) => {
    const rel = relative(rootDir, target);
    return rel.startsWith("..") || isAbsolute(rel) ? target : rel.split(sep).join("/");
  };
  const manifest = {
    schema_version: 1,
    source: {
      public: relPath(resolve(publicPath)),
      schema: relPath(resolve(schemaPath)),
      override_applied: overrideApplied,
    },
    brand,
    icons: {
      mode: icons.mode,
      ...(icons.mode === "branded" ? { icon_set: icons.iconSet } : {}),
      files: icons.files,
    },
    outputs,
  };
  writeFileSync(resolve(safeOut, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  return {
    outDir: safeOut,
    manifest,
    files: {
      brand: resolve(safeOut, "brand.json"),
      rustConstants: resolve(safeOut, "brand.constants.rs"),
      tauriOverlay: resolve(safeOut, "tauri.brand.conf.json"),
      viteDefine: resolve(safeOut, "vite.define.json"),
      pluginDir: resolve(safeOut, "plugin"),
      iconsDir: resolve(safeOut, "icons"),
      manifest: resolve(safeOut, "manifest.json"),
    },
  };
}

export function applyBrand({
  rootDir = ROOT,
  outDir = DEFAULT_OUT_DIR,
  publicPath = resolve(rootDir, "config", "brand.public.json"),
  schemaPath = resolve(rootDir, "config", "brand.schema.json"),
  overridePath = process.env.ZYMAIL_BRAND_OVERRIDE?.trim() || null,
  iconSource = process.env.ZYMAIL_BRAND_ICON_SOURCE?.trim() || null,
  tauriConfPath = resolve(rootDir, "desktop", "src-tauri", "tauri.conf.json"),
} = {}) {
  const resolvedOverride = overridePath ? resolve(process.cwd(), overridePath) : null;
  const resolvedIconSource = iconSource ? resolve(process.cwd(), iconSource) : null;
  const resolved = resolveBrandConfig({
    publicPath: resolve(publicPath),
    schemaPath: resolve(schemaPath),
    overridePath: resolvedOverride,
  });
  const outputs = writeBrandOutputs({
    brand: resolved.brand,
    outDir: resolve(outDir),
    rootDir,
    tauriConfPath: resolve(tauriConfPath),
    iconSource: resolvedIconSource,
    publicPath: resolve(publicPath),
    schemaPath: resolve(schemaPath),
    overrideApplied: resolved.overrideApplied,
    sourceDisplayNames: [resolved.publicBrand.displayName],
  });
  return { ...outputs, brand: resolved.brand, overrideApplied: resolved.overrideApplied };
}

const HELP_TEXT = [
  "Usage: node scripts/apply-brand.mjs [options]",
  "",
  "Options:",
  "  --out <dir>           Output directory (default: desktop/.cache/brand; OS temp or gitignored only)",
  "  --override <file>     External brand override JSON (override > public defaults)",
  "  --icon-source <dir>   External icon assets directory for a branded icon set",
  "  --public <file>       Public brand defaults file (default: config/brand.public.json)",
  "  --schema <file>       Brand JSON Schema (default: config/brand.schema.json)",
  "  --tauri-conf <file>   Base Tauri config (default: desktop/src-tauri/tauri.conf.json)",
  "  --json                Print the full receipt JSON (default: compact summary)",
  "  --quiet               Suppress stdout",
  "  --help                Show this help",
].join("\n");

function parseCliArgs(argv) {
  const options = {};
  const valueOptions = {
    "--out": "outDir",
    "--override": "overridePath",
    "--icon-source": "iconSource",
    "--public": "publicPath",
    "--schema": "schemaPath",
    "--tauri-conf": "tauriConfPath",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") { options.help = true; continue; }
    if (arg === "--json") { options.json = true; continue; }
    if (arg === "--quiet") { options.quiet = true; continue; }
    const key = valueOptions[arg];
    if (!key) throw new BrandError("BRAND_CLI_INVALID", "unknown option: " + arg);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new BrandError("BRAND_CLI_INVALID", arg + " requires a value");
    options[key] = value;
    index += 1;
  }
  return options;
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP_TEXT + "\n");
    return;
  }
  const absolute = (value) => (value ? resolve(process.cwd(), value) : undefined);
  const receipt = applyBrand({
    ...(options.outDir ? { outDir: absolute(options.outDir) } : {}),
    ...(options.overridePath ? { overridePath: absolute(options.overridePath) } : {}),
    ...(options.iconSource ? { iconSource: absolute(options.iconSource) } : {}),
    ...(options.publicPath ? { publicPath: absolute(options.publicPath) } : {}),
    ...(options.schemaPath ? { schemaPath: absolute(options.schemaPath) } : {}),
    ...(options.tauriConfPath ? { tauriConfPath: absolute(options.tauriConfPath) } : {}),
  });
  if (!options.quiet) {
    if (options.json) {
      process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
    } else {
      process.stdout.write(JSON.stringify({
        ok: true,
        outDir: receipt.outDir,
        brand: receipt.brand,
        overrideApplied: receipt.overrideApplied,
        outputs: receipt.manifest.outputs.map((entry) => entry.path),
        icons: receipt.manifest.icons,
      }, null, 2) + "\n");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    const code = error instanceof BrandError ? error.code : "BRAND_GENERATION_FAILED";
    process.stderr.write(JSON.stringify({ ok: false, code, message: error?.message || String(error) }) + "\n");
    process.exitCode = 1;
  }
}
