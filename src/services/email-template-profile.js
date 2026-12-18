import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";

import { paths } from "../paths.js";
import { resolvePlatformPaths } from "../platform/paths.js";
import { validateEmailSignature, validateEmailTemplate } from "./email-template-validation.js";

const MAX_FILE_BYTES = 256 * 1024;
export const MAX_EMAIL_SIGNATURE_BYTES = MAX_FILE_BYTES;
const TEMPLATE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const MODES = Object.freeze(["direct", "reply", "threaded-forward"]);
const REQUIRED_FILES = Object.freeze([
  "manifest.json",
  "style.yaml",
  "voice.md",
  "layout.html",
]);
const INIT_FILES = Object.freeze([
  "style.yaml",
  "voice.md",
  "layout.html",
  "manifest.json",
]);
const REQUIRED_STYLE_KEYS = Object.freeze([
  "fontFamily",
  "fontSize",
  "lineHeight",
  "color",
  "backgroundColor",
  "accentColor",
  "maxWidth",
]);
const OPTIONAL_STYLE_KEYS = Object.freeze([
  "secondaryColor",
  "softColor",
  "borderColor",
  "mutedColor",
  "dangerColor",
  "codeBackgroundColor",
  "sectionStyle",
  "tableStyle",
]);
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../templates/email");
const RUNNING_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const EMAIL_SIGNATURE_FILE = "signature.html";
const SIGNATURE_PATH_PARTS = ["templates", "email", EMAIL_SIGNATURE_FILE];
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function resolveInstallRoot({
  packageRoot = RUNNING_PACKAGE_ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  zymailHome = paths.home,
} = {}) {
  const modulesDir = dirname(packageRoot);
  const runtimeDir = dirname(modulesDir);
  const versionsDir = dirname(runtimeDir);
  if (basename(packageRoot) === "zymail"
    && basename(modulesDir) === "node_modules") {
    if (basename(runtimeDir) === "current") return dirname(runtimeDir);
    if (basename(versionsDir) === "versions") return dirname(versionsDir);
  }
  return resolvePlatformPaths({
    home,
    xdgDataHome: env.XDG_DATA_HOME,
    localAppData: env.LOCALAPPDATA,
    appData: env.APPDATA,
    platform,
    zymailHome,
  }).appRoot;
}

export function resolveEmailSignaturePath(options = {}) {
  return join(resolveInstallRoot(options), ...SIGNATURE_PATH_PARTS);
}

const INSTALL_ROOT = resolveInstallRoot();
export const EMAIL_SIGNATURE_PATH = join(INSTALL_ROOT, ...SIGNATURE_PATH_PARTS);

class EmailTemplateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EmailTemplateError";
    this.code = code;
  }
}

function isMissing(error) {
  return error?.code === "ENOENT";
}

function isInside(root, target) {
  const fromRoot = relative(root, target);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function pathPartsBelowRoot(rootPath, existingPath) {
  const parts = relative(rootPath, existingPath).split(sep).filter(Boolean);
  const result = [];
  let current = rootPath;
  for (const part of parts) {
    current = join(current, part);
    result.push(current);
  }
  return result;
}

function nearestExistingPath(pathValue) {
  const missing = [];
  let current = pathValue;
  while (true) {
    try {
      lstatSync(current);
      return { existing: current, missing: missing.reverse() };
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      current = parent;
    }
  }
}

function validateExistingComponents(rootPath, existingPath) {
  if (!isInside(rootPath, existingPath)) return;
  for (const component of pathPartsBelowRoot(rootPath, existingPath)) {
    let stat;
    try {
      stat = lstatSync(component);
    } catch {
      throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_UNREADABLE", "template path could not be inspected");
    }
    if (stat.isSymbolicLink()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", "template path contains an unsupported symbolic link");
    }
    if (component !== existingPath && !stat.isDirectory()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_INVALID", "template path contains a non-directory component");
    }
  }
}

function prepareRoot(rootValue, label) {
  if (rootValue === undefined || rootValue === null || String(rootValue).trim() === "") {
    return { label, raw: null, canonical: null };
  }

  const raw = resolve(String(rootValue));
  let nearest;
  try {
    nearest = nearestExistingPath(raw);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", `${label} template root could not be inspected`);
  }

  let existingStat;
  try {
    existingStat = lstatSync(nearest.existing);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", `${label} template root could not be inspected`);
  }
  let effectiveStat = existingStat;
  if (existingStat.isSymbolicLink() && nearest.missing.length === 0) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", `${label} template root cannot be a symbolic link`);
  }
  if (existingStat.isSymbolicLink()) {
    let realPath;
    try {
      realPath = realpathSync(nearest.existing);
      effectiveStat = lstatSync(realPath);
    } catch {
      throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", `${label} template root could not be resolved`);
    }
  }
  if (!effectiveStat.isDirectory() && nearest.missing.length === 0) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", `${label} template root must be a directory`);
  }
  if (!effectiveStat.isDirectory()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", `${label} template root contains a non-directory component`);
  }
  let canonicalExisting;
  try {
    canonicalExisting = realpathSync(nearest.existing);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", `${label} template root could not be resolved`);
  }
  const canonical = resolve(canonicalExisting, ...nearest.missing);
  return {
    label,
    raw,
    canonical,
  };
}

function validateRoot(root) {
  if (!root.raw) return;
  let stat;
  try {
    stat = lstatSync(root.raw);
  } catch (error) {
    if (isMissing(error)) return;
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", `${root.label} template root could not be inspected`);
  }
  if (stat.isSymbolicLink()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", `${root.label} template root cannot be a symbolic link`);
  }
  if (!stat.isDirectory()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", `${root.label} template root must be a directory`);
  }
}

function safeEntry(root, segments) {
  if (!root.canonical) return { exists: false, path: null };
  validateRoot(root);
  const candidate = resolve(root.canonical, ...segments);
  if (!isInside(root.canonical, candidate) || candidate === root.canonical) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_INVALID", "template path escapes its configured root");
  }

  let nearest;
  try {
    nearest = nearestExistingPath(candidate);
  } catch (error) {
    if (isMissing(error)) return { exists: false, path: candidate };
    throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_UNREADABLE", "template path could not be inspected");
  }
  validateExistingComponents(root.canonical, nearest.existing);
  if (nearest.missing.length > 0) {
    if (!lstatSync(nearest.existing).isDirectory()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_INVALID", "template path contains a non-directory component");
    }
    return { exists: false, path: candidate };
  }
  return { exists: true, path: candidate, stat: lstatSync(candidate) };
}

function assertTemplateId(id) {
  if (typeof id !== "string" || !TEMPLATE_ID.test(id)) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ID_INVALID", "template id is invalid");
  }
}

function readBoundedText(pathValue, fileName, stat) {
  if (!stat?.isFile?.() || stat.isSymbolicLink?.()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_INVALID", `template ${fileName} must be a regular file`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_TOO_LARGE", `template ${fileName} exceeds the size limit`);
  }
  let bytes;
  try {
    bytes = readFileSync(pathValue);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_UNREADABLE", `template ${fileName} could not be read`);
  }
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_TOO_LARGE", `template ${fileName} exceeds the size limit`);
  }
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ENCODING_INVALID", `template ${fileName} is not valid UTF-8`);
  }
}

function parseJsonObject(source, fileName) {
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_JSON_INVALID", `template ${fileName} is not valid JSON`);
  }
  if (!isPlainObject(value)) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_JSON_SHAPE", `template ${fileName} must contain a JSON object`);
  }
  return value;
}

function validateManifest(value, id) {
  if (value.schemaVersion !== 1 || value.id !== id) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest identity is invalid");
  }
  if (typeof value.name !== "string" || value.name.trim() === "") {
    throw new EmailTemplateError("EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest name is invalid");
  }
  if (typeof value.version !== "string" || value.version.trim() === "") {
    throw new EmailTemplateError("EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest version is invalid");
  }
  if (Object.hasOwn(value, "description")
    && (typeof value.description !== "string"
      || value.description.trim() === ""
      || value.description.length > 240)) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest description is invalid");
  }
  if (!Array.isArray(value.modes)
    || value.modes.length !== MODES.length
    || value.modes.some((mode, index) => mode !== MODES[index])) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_MANIFEST_INVALID", "template manifest modes are invalid");
  }
  return value;
}

function validStyleValue(value, { number = false } = {}) {
  if (typeof value === "string") return value.trim() !== "";
  return number && typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validateStyle(value) {
  const allowed = new Set([...REQUIRED_STYLE_KEYS, ...OPTIONAL_STYLE_KEYS]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_STYLE_INVALID", "template style contains an unsupported key");
  }
  for (const key of REQUIRED_STYLE_KEYS) {
    if (!Object.hasOwn(value, key)) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_STYLE_INVALID", `template style is missing ${key}`);
    }
  }
  if (!validStyleValue(value.fontFamily)
    || !validStyleValue(value.fontSize, { number: true })
    || !validStyleValue(value.lineHeight, { number: true })
    || !validStyleValue(value.color)
    || !validStyleValue(value.backgroundColor)
    || !validStyleValue(value.accentColor)
    || !validStyleValue(value.maxWidth, { number: true })) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_STYLE_INVALID", "template style values are invalid");
  }
  for (const key of OPTIONAL_STYLE_KEYS) {
    if (Object.hasOwn(value, key) && !validStyleValue(value[key])) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_STYLE_INVALID", `template style ${key} is invalid`);
    }
  }
  return value;
}

function publicError(error) {
  if (error instanceof EmailTemplateError) return `${error.code}: ${error.message}`;
  return "EMAIL_TEMPLATE_INVALID: template could not be loaded";
}

function readOptionalSignature(sources, id, signaturePath) {
  const installed = readSharedEmailSignature(signaturePath);
  if (installed !== null) {
    return { text: installed, provenance: "install", templateFile: false };
  }
  for (const source of sources) {
    const entry = safeEntry(source.root, [id, EMAIL_SIGNATURE_FILE]);
    if (!entry.exists) continue;
    const text = readBoundedText(entry.path, EMAIL_SIGNATURE_FILE, entry.stat);
    return {
      text,
      provenance: source.provenance,
      templateFile: true,
    };
  }

  return { text: "", provenance: null, templateFile: false };
}

export function readSharedEmailSignature(signaturePath = EMAIL_SIGNATURE_PATH) {
  let stat;
  try {
    stat = lstatSync(signaturePath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_UNREADABLE", "installed email signature could not be inspected");
  }
  if (stat.isSymbolicLink()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_SYMLINK", "installed email signature cannot be a symbolic link");
  }
  return readBoundedText(signaturePath, EMAIL_SIGNATURE_FILE, stat);
}

export function createSharedEmailSignature(html) {
  if (typeof html !== "string" || !html.trim()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_INVALID", "email signature HTML must not be empty");
  }
  if (Buffer.byteLength(html, "utf8") > MAX_EMAIL_SIGNATURE_BYTES) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_TOO_LARGE", "email signature exceeds the size limit");
  }
  const validation = validateEmailSignature(html);
  if (!validation.valid) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_INVALID", validation.errors[0].message);
  }

  const root = prepareRoot(INSTALL_ROOT, "installed");
  const { exists, path: destination } = safeEntry(root, SIGNATURE_PATH_PARTS);
  if (exists) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_EXISTS", "installed email signature already exists");
  }

  const parent = dirname(destination);
  const ownedDirectories = [];
  const ownedFiles = [];
  try {
    ensureDirectoryChain(parent, ownedDirectories);
    const stagingDirectory = mkdtempSync(join(parent, ".signature-"));
    ownedDirectories.push(stagingDirectory);
    const staged = join(stagingDirectory, EMAIL_SIGNATURE_FILE);
    writeOwnedFile(staged, html, ownedFiles);
    validateExistingComponents(root.canonical, parent);
    // Publish the completed file atomically. A target created meanwhile wins.
    linkSync(staged, destination);
    return { path: EMAIL_SIGNATURE_PATH, created: true };
  } catch (error) {
    if (error instanceof EmailTemplateError) throw error;
    if (error?.code === "EEXIST") {
      throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_EXISTS", "installed email signature already exists");
    }
    throw new EmailTemplateError("EMAIL_TEMPLATE_SIGNATURE_WRITE_FAILED", "installed email signature could not be created");
  } finally {
    cleanupOwnedArtifacts(ownedFiles, ownedDirectories);
  }
}

function readProfile(id, sources, signaturePath) {
  const packageDirs = sources.map((source) => ({
    ...source,
    entry: safeEntry(source.root, [id]),
  }));
  const availablePackage = packageDirs.find((source) => source.entry.exists);
  if (!availablePackage) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_NOT_FOUND", "template was not found");
  }
  for (const source of packageDirs.filter((candidate) => candidate.entry.exists)) {
    if (!source.entry.stat.isDirectory() || source.entry.stat.isSymbolicLink()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_PACKAGE_INVALID", "template package must be a regular directory");
    }
  }

  const contents = {};
  const provenance = {};
  for (const fileName of REQUIRED_FILES) {
    let selected;
    for (const source of sources) {
      const entry = safeEntry(source.root, [id, fileName]);
      if (!entry.exists) continue;
      selected = { ...source, entry };
      break;
    }
    if (!selected) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_FILE_MISSING", `template ${fileName} is missing`);
    }
    contents[fileName] = readBoundedText(selected.entry.path, fileName, selected.entry.stat);
    provenance[fileName] = selected.provenance;
  }
  const signature = readOptionalSignature(sources, id, signaturePath);
  if (signature.templateFile) contents[EMAIL_SIGNATURE_FILE] = signature.text;
  if (signature.provenance !== null) {
    provenance[EMAIL_SIGNATURE_FILE] = signature.provenance;
  }

  const manifest = validateManifest(parseJsonObject(contents["manifest.json"], "manifest.json"), id);
  const style = validateStyle(parseJsonObject(contents["style.yaml"], "style.yaml"));
  if (contents["voice.md"].trim() === "") {
    throw new EmailTemplateError("EMAIL_TEMPLATE_VOICE_INVALID", "template voice is empty");
  }
  if (contents["layout.html"].trim() === "") {
    throw new EmailTemplateError("EMAIL_TEMPLATE_LAYOUT_INVALID", "template layout is empty");
  }
  return {
    profile: {
      id,
      manifest,
      style,
      voice: contents["voice.md"],
      layout: contents["layout.html"],
      signature: signature.text,
      provenance,
    },
    contents,
  };
}

function assertNearestExistingDirectory(pathValue) {
  let nearest;
  try {
    nearest = nearestExistingPath(resolve(pathValue));
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", "user template root could not be inspected");
  }
  let stat;
  try {
    stat = lstatSync(nearest.existing);
  } catch {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", "user template root could not be inspected");
  }
  if (stat.isSymbolicLink()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", "user template path cannot contain a symbolic link");
  }
  if (!stat.isDirectory()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", "user template root must be a directory");
  }
}

function ensureDirectoryChain(pathValue, ownedDirectories) {
  if (!pathValue) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", "user template root is required for initialization");
  }
  const absolute = resolve(pathValue);
  assertNearestExistingDirectory(absolute);
  const missing = [];
  let current = absolute;
  while (true) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (!isMissing(error)) {
        throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", "user template root could not be inspected");
      }
      const parent = dirname(current);
      if (parent === current) {
        throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", "user template root could not be inspected");
      }
      missing.push(current);
      current = parent;
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", "user template path cannot contain a symbolic link");
    }
    if (!stat.isDirectory()) {
      throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", "user template root must be a directory");
    }
    break;
  }

  for (const directory of missing.reverse()) {
    try {
      mkdirSync(directory, { mode: 0o700 });
      ownedDirectories.push(directory);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stat;
      try {
        stat = lstatSync(directory);
      } catch {
        throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_UNREADABLE", "user template root could not be inspected");
      }
      if (stat.isSymbolicLink()) {
        throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", "user template path cannot contain a symbolic link");
      }
      if (!stat.isDirectory()) {
        throw new EmailTemplateError("EMAIL_TEMPLATE_ROOT_INVALID", "user template root must be a directory");
      }
    }
  }
}

function assertDestinationAbsent(pathValue) {
  let stat;
  try {
    stat = lstatSync(pathValue);
  } catch (error) {
    if (isMissing(error)) return;
    throw new EmailTemplateError("EMAIL_TEMPLATE_PATH_UNREADABLE", "template destination could not be inspected");
  }
  if (stat.isSymbolicLink()) {
    throw new EmailTemplateError("EMAIL_TEMPLATE_SYMLINK", "template destination cannot be a symbolic link");
  }
  throw new EmailTemplateError("EMAIL_TEMPLATE_EXISTS", "template destination already exists");
}

function writeAll(fd, text) {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error("template write made no progress");
    offset += written;
  }
}

function writeOwnedFile(pathValue, contents, ownedFiles) {
  let fd;
  try {
    fd = openSync(pathValue, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new EmailTemplateError("EMAIL_TEMPLATE_EXISTS", "template destination already exists");
    }
    throw error;
  }

  let identity;
  try {
    const stat = fstatSync(fd);
    identity = { dev: stat.dev, ino: stat.ino };
    ownedFiles.push({ path: pathValue, ...identity });
    writeAll(fd, contents);
  } finally {
    closeSync(fd);
  }
  return identity;
}

function cleanupOwnedArtifacts(ownedFiles, ownedDirectories) {
  for (const ownedFile of ownedFiles.reverse()) {
    let stat;
    try {
      stat = lstatSync(ownedFile.path);
    } catch (error) {
      if (isMissing(error)) continue;
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()
      || stat.dev !== ownedFile.dev || stat.ino !== ownedFile.ino) continue;
    try {
      unlinkSync(ownedFile.path);
    } catch {
      // Cleanup is best effort; never remove an unknown replacement.
    }
  }
  for (const directory of ownedDirectories.reverse()) {
    let stat;
    try {
      stat = lstatSync(directory);
    } catch (error) {
      if (isMissing(error)) continue;
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    let entries;
    try {
      entries = readdirSync(directory);
    } catch {
      continue;
    }
    if (entries.length > 0) continue;
    try {
      rmdirSync(directory);
    } catch {
      // Cleanup is best effort; preserve anything that appeared concurrently.
    }
  }
}

function listIds(root) {
  if (!root.canonical) return [];
  let entries;
  try {
    entries = readdirSync(root.canonical, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .map((entry) => entry.name)
    .filter((id) => TEMPLATE_ID.test(id));
}

function createStore({
  builtinRoot = PACKAGE_ROOT,
  userRoot = paths.mailTemplates,
  signaturePath = EMAIL_SIGNATURE_PATH,
} = {}) {
  prepareRoot(builtinRoot, "builtin");
  prepareRoot(userRoot, "user");

  function currentRoots() {
    return {
      builtin: prepareRoot(builtinRoot, "builtin"),
      user: prepareRoot(userRoot, "user"),
    };
  }

  function load(id) {
    assertTemplateId(id);
    const { builtin, user } = currentRoots();
    const { profile } = readProfile(id, [
      { root: user, provenance: "user" },
      { root: builtin, provenance: "builtin" },
    ], resolve(signaturePath));
    return profile;
  }

  function init(id) {
    assertTemplateId(id);
    const { builtin, user } = currentRoots();
    const { contents } = readProfile(id, [{ root: builtin, provenance: "builtin" }], resolve(signaturePath));
    const ownedDirectories = [];
    const ownedFiles = [];
    try {
      ensureDirectoryChain(user.raw, ownedDirectories);
      const destination = resolve(user.raw, id);
      assertNearestExistingDirectory(destination);
      assertDestinationAbsent(destination);
      try {
        mkdirSync(destination, { mode: 0o700 });
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new EmailTemplateError("EMAIL_TEMPLATE_EXISTS", "template destination already exists");
        }
        throw error;
      }
      ownedDirectories.push(destination);
      for (const fileName of INIT_FILES) {
        writeOwnedFile(join(destination, fileName), contents[fileName] ?? "", ownedFiles);
      }
      return { id, created: true };
    } catch (error) {
      cleanupOwnedArtifacts(ownedFiles, ownedDirectories);
      if (error instanceof EmailTemplateError) throw error;
      throw new EmailTemplateError("EMAIL_TEMPLATE_INIT_FAILED", "template could not be initialized");
    }
  }

  function list() {
    const { builtin, user } = currentRoots();
    const ids = new Set([...listIds(builtin), ...listIds(user)]);
    return [...ids].sort().map((id) => {
      try {
        const profile = load(id);
        if (!validateEmailTemplate(profile).valid) {
          throw new EmailTemplateError("EMAIL_TEMPLATE_PROFILE_INVALID", "template profile is invalid");
        }
        return {
          id,
          name: profile.manifest.name,
          version: profile.manifest.version,
          description: profile.manifest.description || "",
          accentColor: profile.style.accentColor,
          valid: true,
        };
      } catch (error) {
        return {
          id,
          name: null,
          version: null,
          valid: false,
          error: publicError(error),
        };
      }
    });
  }

  function describe() {
    const { builtin, user } = currentRoots();
    return {
      builtin_root: builtin.canonical,
      user_root: user.canonical,
      signature_path: resolve(signaturePath),
      templates: list(),
    };
  }

  return Object.freeze({ list, load, init, describe });
}

export function createEmailTemplateStore(options = {}) {
  return createStore(options);
}

export const emailTemplateStore = createEmailTemplateStore({
  builtinRoot: PACKAGE_ROOT,
  userRoot: paths.mailTemplates,
});
