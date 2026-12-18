/**
 * Where Zy-Mail lives and which Node runs it.
 *
 * `resolveProduct()` is the only supported way to answer that, and it is
 * synchronous and read-only on purpose: it may run while the plugin starts, so
 * it must not spawn processes, read credentials or touch the network. What it
 * does do is refuse: an incomplete setup returns `SETUP_REQUIRED` instead of an
 * empty command or a guessed path, because a fabricated answer turns a
 * configuration mistake into a process that starts and then misbehaves
 * somewhere else.
 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire as nodeCreateRequire } from "node:module";
import { posix, win32 } from "node:path";
import { findHostNode, HOST_NODE_SOURCE } from "./host-node.mjs";

/** The setup is not complete; the user must fix configuration. */
export const SETUP_REQUIRED = "SETUP_REQUIRED";
/** A configured value exists but does not describe a usable Zy-Mail install. */
export const SETUP_INVALID = "SETUP_INVALID";
/** The bundle is installed but its zymail dependency cannot be resolved. */
export const PRODUCT_NOT_FOUND = "PRODUCT_NOT_FOUND";
/** The installed runtime does not match this bundle's locked version. */
export const VERSION_MISMATCH = "VERSION_MISMATCH";
/** The resolved Node does not satisfy the product's engines range. */
export const NODE_VERSION = "NODE_VERSION";
/** A packed/marketplace install has no host-injected Node (DEC-3). */
export const NODE_UNAVAILABLE = "NODE_UNAVAILABLE";

/**
 * Product roots that only a packed install can produce.
 *
 * A linked development checkout resolves through `detectProductRoot` ("package")
 * and the installer track declares its root explicitly ("config"). Only a bundle
 * installed as an npm dependency ("dependency"), discovered from the installed
 * runtime ("installed"), or bootstrapped from its own flat product tree
 * ("bootstrap") is the marketplace track. All three must use the host's Node.
 */
export const PACKED_ROOT_SOURCES = Object.freeze(new Set(["dependency", "installed", "bootstrap"]));

/** No more than this many ancestor directories are searched for the product. */
const MAX_ANCESTORS = 6;

const CLI_ENTRY_PARTS = ["bin", "zy-mail.js"];

function pathApi(platform, samplePath = "") {
  if (platform === "win32") return win32;
  if (typeof platform === "string" && platform !== "") return posix;
  if (typeof samplePath === "string" && samplePath !== "") {
    if (samplePath.startsWith("/")) return posix;
    if (win32.isAbsolute(samplePath)) return win32;
  }
  return process.platform === "win32" ? win32 : posix;
}

const realDeps = {
  isFile(path) {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  isDirectory(path) {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  isExecutable(path) {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  readFile(path) {
    return readFileSync(path, "utf8");
  },
  realpath(path) {
    return realpathSync(path);
  },
};

/**
 * An expected, reportable setup failure rather than a bug.
 *
 * `code` is stable so the status tool and the commands can branch on it
 * without parsing prose. `message` is for a human reading a log or a command
 * result; it is not a protocol field.
 */
export class LaunchError extends Error {
  constructor(message, code = SETUP_REQUIRED) {
    super(message);
    this.name = "LaunchError";
    this.code = code;
  }
}

function failure(code, message, hints = []) {
  return { ok: false, code, message, hints };
}

function readJsonFile(path, deps) {
  try {
    const text = deps.readFile(path);
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

/**
 * Read the Zy-Mail identity of one directory and verify both entry scripts.
 *
 * The product name in `package.json` is the only thing that makes a directory
 * "the Zy-Mail root": a random folder that happens to contain `bin/` is not one.
 *
 * @param root - candidate product root.
 * @returns `{ ok: true, ...paths }` or a failure describing what is missing.
 */
export function readProductInfo(root, deps = realDeps, platform) {
  const api = pathApi(platform, root);
  if (typeof root !== "string" || root === "" || !api.isAbsolute(root)) {
    return failure(SETUP_INVALID, "Zy-Mail root must be an absolute path");
  }
  if (!deps.isDirectory(root)) {
    return failure(SETUP_INVALID, "Zy-Mail root is not a directory");
  }
  const manifest = readJsonFile(api.join(root, "package.json"), deps);
  if (manifest === null) {
    return failure(SETUP_INVALID, "Zy-Mail root has no readable package.json");
  }
  if (manifest.name !== "zymail") {
    return failure(SETUP_INVALID, "that directory is not a Zy-Mail installation (package name mismatch)");
  }
  if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(manifest.version)) {
    return failure(SETUP_INVALID, "the Zy-Mail package version is not a release version");
  }
  const cliPath = api.resolve(root, ...CLI_ENTRY_PARTS);
  if (!deps.isFile(cliPath)) {
    return failure(SETUP_INVALID, "the Zy-Mail CLI entry is missing");
  }
  // The product declares which Node it runs on; carrying it out of the
  // manifest is what lets the status tool verify a Node it found instead of
  // trusting it. An absent range means "the product does not say", not "any".
  const nodeRange = typeof manifest.engines?.node === "string" ? manifest.engines.node : null;
  return { ok: true, root, version: manifest.version, cliPath, nodeRange };
}

/**
 * Search the bundle's own ancestors for the product root.
 *
 * This is what makes a linked development install work without configuration:
 * when this package sits at `<Zy-Mail>/packages/dsh-mail`, the product root is
 * a validated ancestor rather than a guess. A packed install has no such
 * ancestor, so it falls back to the explicit `zyMailRoot` config.
 *
 * @param startDirectory - directory to start from (normally the package root).
 * @returns `{ root, info }` or `null`.
 */
export function detectProductRoot(startDirectory, deps = realDeps, platform) {
  const api = pathApi(platform, startDirectory);
  if (typeof startDirectory !== "string" || !api.isAbsolute(startDirectory)) return null;
  let directory = startDirectory;
  for (let depth = 0; depth <= MAX_ANCESTORS; depth += 1) {
    const info = readProductInfo(directory, deps, platform);
    if (info.ok) return { root: directory, info };
    const parent = api.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

/**
 * Look one executable up on PATH without running it.
 *
 * @param command - bare command name such as `node`.
 * @param env - environment to read `PATH`/`Path` from.
 * @returns the resolved absolute path, or `null`.
 */
export function findExecutableOnPath(command, env = {}, platform = process.platform, deps = realDeps) {
  if (typeof command !== "string" || command === "") return null;
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  if (typeof pathValue !== "string" || pathValue === "") return null;
  const api = pathApi(platform);
  const separator = platform === "win32" ? ";" : ":";
  const candidates = platform === "win32"
    ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command]
    : [command];
  for (const segment of pathValue.split(separator)) {
    if (segment.trim() === "") continue;
    const directory = segment.trim();
    if (!api.isAbsolute(directory)) continue;
    for (const candidate of candidates) {
      const full = api.join(directory, candidate);
      if (deps.isFile(full) && (platform === "win32" || deps.isExecutable(full))) return full;
    }
  }
  return null;
}

/**
 * Inspect only the plugin host's PATH. Agent shells may have a different
 * environment, so even an exact match is not evidence of Agent reachability.
 * Wrappers cannot be identified safely without executing them and stay
 * unverified. No candidate is executed or included in the public result.
 */
export function inspectHostCliPath({ product, env = process.env, platform = process.platform, deps = realDeps } = {}) {
  const api = pathApi(platform);
  const candidate = findExecutableOnPath("zy-mail", env, platform, deps);
  if (candidate === null) return "missing";
  try {
    const target = deps.realpath(candidate);
    const expected = deps.realpath(product.cliPath);
    if (target === expected) return "matches_runtime";
    if (api.basename(target) !== "zy-mail.js" || api.basename(api.dirname(target)) !== "bin") return "unverified";
    const candidateRoot = api.dirname(api.dirname(target));
    const other = readProductInfo(candidateRoot, deps, platform);
    if (other.ok && deps.realpath(other.cliPath) === target) return "different_runtime";
  } catch {
    // An unreadable or replaced executable is not evidence of a match.
  }
  return "unverified";
}

/**
 * Does this Node version satisfy the product's `engines.node`?
 *
 * Zy-Mail publishes one operator (`>=22.16.0`). Supporting that operator and
 * the caret/tilde forms is enough to verify the join; an absent or unparseable
 * range returns `null` — "not stated" — so the status reports the version
 * without claiming a verdict it cannot support.
 *
 * @param version - a `major.minor.patch` version string.
 * @param range - the declared range, or `null`.
 * @returns `true`, `false`, or `null` when no verdict is possible.
 */
export function satisfiesNodeRange(version, range) {
  if (typeof version !== "string" || typeof range !== "string") return null;
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(value.trim());
    return match === null ? null : { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  };
  const actual = parse(version);
  if (actual === null) return null;
  const compare = (left, right) => {
    if (left.major !== right.major) return left.major - right.major;
    if (left.minor !== right.minor) return left.minor - right.minor;
    return left.patch - right.patch;
  };
  const requirement = /^(>=|>|\^|~|=)?\s*v?(\d+\.\d+\.\d+)/u.exec(range.trim());
  if (requirement === null) return null;
  const operator = requirement[1] ?? "=";
  const wanted = parse(requirement[2]);
  if (wanted === null) return null;
  const order = compare(actual, wanted);
  if (operator === ">=") return order >= 0;
  if (operator === ">") return order > 0;
  if (operator === "=") return order === 0;
  // `^` and `~` both mean "not below", and differ only in the upper bound the
  // product never reaches while a `>=` floor is in place.
  const ceiling = operator === "^"
    ? { major: wanted.major + 1, minor: 0, patch: 0 }
    : { major: wanted.major, minor: wanted.minor + 1, patch: 0 };
  return order >= 0 && compare(actual, ceiling) < 0;
}

/**
 * DEC-3: the marketplace track must run on the DSH host's Node.
 *
 * A packed bundle has no ancestor product root to discover and no installer to
 * record a wrapper, so without a host-owned Node it would end up on whatever
 * happens to be on PATH — exactly the shell dependency the marketplace-first
 * install is meant to remove. Two sources satisfy the contract: an explicit
 * `config.nodePath` written by the host, and a Node discovered in the host's
 * own managed runtime (`host-runtime`, see `./host-node.mjs`). Both are
 * reported in the status grid; PATH/wrapper/standard_path are not.
 *
 * Track B is deliberately exempt: its installer writes `zyMailRoot`/`nodePath`
 * into the profile, and its Node discovery is an existing, tested contract.
 * A linked development checkout is exempt for the same reason.
 *
 * @param resolved - the `resolveProduct()` result.
 * @returns `NODE_UNAVAILABLE` when the contract is broken, otherwise `null`.
 */
export const HOST_NODE_SOURCES = Object.freeze(new Set(["config", HOST_NODE_SOURCE]));

export function nodeContractViolation(resolved) {
  if (!resolved?.ok || !PACKED_ROOT_SOURCES.has(resolved.rootSource)) return null;
  return HOST_NODE_SOURCES.has(resolved.nodeSource) ? null : NODE_UNAVAILABLE;
}

function checkExecutable(path, label, platform, deps) {
  if (!deps.isFile(path)) return failure(SETUP_INVALID, `${label} does not point at an existing file`);
  if (platform !== "win32" && !deps.isExecutable(path)) {
    return failure(SETUP_INVALID, `${label} is not executable`);
  }
  return null;
}

function resolveUserHome(env = {}, platform = process.platform) {
  const candidate = env.HOME ?? env.USERPROFILE ?? "";
  const api = pathApi(platform);
  return typeof candidate === "string" && api.isAbsolute(candidate.trim()) ? candidate.trim() : "";
}

function readWrapperAssignments(wrapperPath, deps, platform = process.platform) {
  try {
    const text = deps.readFile(wrapperPath);
    const safe = (value) => typeof value === "string" && !/[\0\r\n]/u.test(value) ? value : "";
    const decodeShell = (value) => {
      if (/^'(?:[^']|'"'"')*'$/u.test(value)) return safe(value.slice(1, -1).replaceAll("'\"'\"'", "'"));
      if (!value.startsWith('"') || !value.endsWith('"')) return "";
      const inner = value.slice(1, -1);
      let result = "";
      for (let i = 0; i < inner.length; i += 1) {
        const char = inner[i];
        if (char === "\\") {
          const next = inner[++i];
          if (!next || !'"\\$`'.includes(next)) return "";
          result += next;
        } else if ('"$`'.includes(char)) return "";
        else result += char;
      }
      return safe(result);
    };
    const extract = (key) => {
      const shMatch = new RegExp(`^[ \\t]*${key}=([^\\r\\n]+)[ \\t]*$`, "mu").exec(text);
      if (shMatch) return decodeShell(shMatch[1].trim());
      const cmdMatch = new RegExp(`^[ \\t]*set[ \\t]+"${key}=([^"\\r\\n]+)"[ \\t]*$`, "imu").exec(text);
      if (cmdMatch && !/[%!^]/u.test(cmdMatch[1])) return safe(cmdMatch[1]);
      return "";
    };
    if (platform === "win32") {
      const command = /^[ \t]*"([^"\r\n]+)"(?:[ \t]+--[A-Za-z0-9_=-]+)*[ \t]+"([^"\r\n]+)"[ \t]+%\*[ \t]*$/mu.exec(text);
      if (command && !/[%!^]/u.test(command[1]) && !/[%!^]/u.test(command[2])) {
        return { nodePath: safe(command[1]), entryPath: safe(command[2]) };
      }
    }
    return {
      nodePath: extract("ZYMAIL_NODE"),
      entryPath: extract("ZYMAIL_ENTRY"),
    };
  } catch {
    return { nodePath: "", entryPath: "" };
  }
}

function installedWrapperPaths(env = {}, platform = process.platform) {
  const api = pathApi(platform);
  const home = resolveUserHome(env, platform);
  if (platform === "win32") {
    const appData = typeof env.APPDATA === "string" && api.isAbsolute(env.APPDATA.trim())
      ? env.APPDATA.trim()
      : (home ? api.join(home, "AppData", "Roaming") : "");
    return appData ? [api.join(appData, "npm", "zy-mail.cmd")] : [];
  }
  return home ? [api.join(home, ".local", "bin", "zy-mail")] : [];
}

/**
 * Fallback product root discovery from standard Zy-Mail installation paths or
 * the installed CLI wrapper when neither ancestor nor npm dependency resolution
 * succeeds (for example, a standalone bundle loaded before cordis.patch.yml is written).
 */
export function resolveInstalledProductRoot({
  env = process.env,
  platform = process.platform,
  deps = realDeps,
  includeWrapper = true,
} = {}) {
  const api = pathApi(platform);
  const home = resolveUserHome(env, platform);
  const candidates = [];
  if (platform === "win32") {
    const localAppData = typeof env.LOCALAPPDATA === "string" && api.isAbsolute(env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : (home ? api.join(home, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(api.join(localAppData, "ZyMail", "app", "current", "node_modules", "zymail"));
    }
  } else {
    if (typeof env.XDG_DATA_HOME === "string" && api.isAbsolute(env.XDG_DATA_HOME.trim())) {
      candidates.push(api.join(env.XDG_DATA_HOME.trim(), "zy-mail", "current", "node_modules", "zymail"));
    }
    if (home) {
      candidates.push(api.join(home, ".local", "share", "zy-mail", "current", "node_modules", "zymail"));
    }
  }
  for (const wrapperPath of includeWrapper ? installedWrapperPaths(env, platform) : []) {
    const { entryPath } = readWrapperAssignments(wrapperPath, deps, platform);
    if (entryPath && api.isAbsolute(entryPath)) {
      candidates.push(api.dirname(api.dirname(entryPath)));
    }
  }
  for (const candidate of candidates) {
    const info = readProductInfo(candidate, deps, platform);
    if (info.ok && deps.isDirectory(api.join(candidate, "skill"))) {
      return { ok: true, root: candidate, info };
    }
  }
  return null;
}

/**
 * Last-resort product root for a clean marketplace install.
 *
 * With the internal registry deferred, a freshly installed `dsh-coremail` has
 * neither a resolvable `zymail` dependency nor a versioned runtime. The bundle
 * therefore carries a flat, build-verified product tree. It is checked last: a
 * configured root, a development checkout, a dependency and an installed
 * runtime all win. The standalone plugin can select a matching bootstrap for
 * browser login so that the CLI can provision the organization's profile.
 * The tree is read-only; the formal versioned runtime is still produced by
 * `install --payload-only --package`.
 */
export function resolveBootstrapRoot({ packageDirectory, platform, deps = realDeps } = {}) {
  if (typeof packageDirectory !== "string" || packageDirectory === "") return null;
  const api = pathApi(platform, packageDirectory);
  const candidate = api.resolve(packageDirectory, "bootstrap", "node_modules", "zymail");
  const info = readProductInfo(candidate, deps, platform);
  if (!info.ok || !deps.isDirectory(api.join(candidate, "skill"))) return null;
  return { ok: true, root: candidate, info };
}

/**
 * Fallback Node discovery for GUI apps (such as Electron on macOS/Windows)
 * whose inherited PATH lacks user shell additions (`/opt/homebrew/bin`, mise,
 * volta, or the Node path recorded in the installed `zy-mail` wrapper).
 */
export function findFallbackNodeExecutable({
  env = process.env,
  platform = process.platform,
  deps = realDeps,
} = {}) {
  const api = pathApi(platform);
  for (const wrapperPath of installedWrapperPaths(env, platform)) {
    const { nodePath } = readWrapperAssignments(wrapperPath, deps, platform);
    if (nodePath && api.isAbsolute(nodePath) && checkExecutable(nodePath, "nodePath", platform, deps) === null) {
      return { executable: nodePath, source: "wrapper" };
    }
  }
  const home = resolveUserHome(env, platform);
  const candidates = [];
  if (platform === "win32") {
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
      if (typeof root === "string" && api.isAbsolute(root.trim())) {
        candidates.push(api.join(root.trim(), "nodejs", "node.exe"));
      }
    }
    const localAppData = typeof env.LOCALAPPDATA === "string" && api.isAbsolute(env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : (home ? api.join(home, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(
        api.join(localAppData, "Programs", "nodejs", "node.exe"),
        api.join(localAppData, "Volta", "bin", "node.exe"),
      );
    }
  } else {
    candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node");
    if (home) {
      candidates.push(
        api.join(home, ".local", "share", "mise", "shims", "node"),
        api.join(home, ".volta", "bin", "node"),
        api.join(home, ".asdf", "shims", "node"),
        api.join(home, ".fnm", "current", "bin", "node"),
        api.join(home, ".local", "bin", "node"),
      );
    }
  }
  for (const candidate of candidates) {
    if (checkExecutable(candidate, "nodePath", platform, deps) === null) {
      return { executable: candidate, source: "standard_path" };
    }
  }
  return null;
}

/**
 * Resolve the product root through this package's `zymail` dependency.
 *
 * This is the packed-install path: the bundle no longer sits inside the product
 * tree, so Node's own resolver is the only authority on where its dependency
 * was installed. A resolved dependency is still validated like any other root;
 * a missing `skill/` directory makes the bundle unusable for its declared
 * Skill surface and is refused rather than half-accepted.
 */
export function resolveDependencyRoot({
  packageDirectory,
  createRequire = nodeCreateRequire,
  platform,
  deps = realDeps,
} = {}) {
  const api = pathApi(platform, packageDirectory);
  if (typeof packageDirectory !== "string" || packageDirectory === "" || !api.isAbsolute(packageDirectory)) {
    return failure(PRODUCT_NOT_FOUND, "dsh-mail package directory is unavailable");
  }
  let manifestPath;
  try {
    const requireFromPackage = createRequire(api.join(packageDirectory, "package.json"));
    manifestPath = requireFromPackage.resolve("zymail/package.json");
  } catch {
    return failure(PRODUCT_NOT_FOUND, "the zymail dependency cannot be resolved from dsh-mail", ["ZYMAIL_ROOT"]);
  }
  const manifestApi = pathApi(platform, manifestPath);
  if (typeof manifestPath !== "string" || !manifestApi.isAbsolute(manifestPath)) {
    return failure(PRODUCT_NOT_FOUND, "the zymail dependency did not resolve to an absolute package manifest", ["ZYMAIL_ROOT"]);
  }
  const root = manifestApi.dirname(manifestPath);
  const info = readProductInfo(root, deps, platform);
  if (!info.ok) return info;
  if (!deps.isDirectory(manifestApi.join(root, "skill"))) {
    return failure(SETUP_INVALID, "the zymail dependency is missing skill/", ["ZYMAIL_ROOT"]);
  }
  return { ok: true, root, info };
}

/**
 * Resolve the installation this host runs and the Node that runs it.
 *
 * @param options.config - normalized Host config from `normalizeHostConfig`.
 * @param options.packageDirectory - this package's own directory, used for the
 *   linked-install product-root detection and the dependency fallback.
 * @param options.expectedVersion - the bundle's locked Zy-Mail version.
 * @param options.preferBootstrapForLogin - use the matching bundled login CLI with an implicitly discovered installation.
 * @param options.nodeVersion - the Node version to judge against engines.node.
 * @returns `{ ok: true, rootSource, nodeSource, product, executable }` or a failure object.
 */
export function resolveProduct({
  config,
  packageDirectory,
  expectedVersion = null,
  preferBootstrapForLogin = false,
  updateSource = null,
  // The DSH host may use Electron's Node while the CLI runs another
  // executable. Only compare an explicitly observed version here; the status
  // probe separately measures the selected child executable.
  nodeVersion = null,
  createRequire = nodeCreateRequire,
  env = process.env,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
  deps = realDeps,
} = {}) {
  if (config === undefined || config === null) {
    return failure(SETUP_REQUIRED, "host configuration is missing");
  }

  let product;
  let rootSource;
  if (updateSource) {
    // An installation-managed binding may be older than the market delivery.
    // A custom root remains outside the delivery's automatic upgrade path.
    if (config.declared?.root === true) {
      const installed = resolveInstalledProductRoot({ env, platform, deps, includeWrapper: false });
      try {
        if (installed === null || deps.realpath(installed.root) !== deps.realpath(config.zyMailRoot)) {
          return failure(SETUP_INVALID, "the configured root does not match the standard active runtime");
        }
      } catch {
        return failure(SETUP_INVALID, "the configured active runtime could not be verified");
      }
    }
    const delivery = updateSource === "bootstrap"
      ? resolveBootstrapRoot({ packageDirectory, platform, deps })
      : resolveDependencyRoot({ packageDirectory, createRequire, platform, deps });
    if (!delivery?.ok) return failure(PRODUCT_NOT_FOUND, "the packaged upgrade coordinator is unavailable");
    product = delivery.info;
    rootSource = updateSource;
  } else if (config.declared?.root === true) {
    product = readProductInfo(config.zyMailRoot, deps, platform);
    rootSource = "config";
    if (!product.ok) {
      return failure(SETUP_INVALID, `configured zyMailRoot is not usable: ${product.message}`, ["ZYMAIL_ROOT"]);
    }
  } else {
    const detected = detectProductRoot(packageDirectory ?? process.cwd(), deps, platform);
    if (detected !== null) {
      product = detected.info;
      rootSource = "package";
    } else {
      const dependency = resolveDependencyRoot({ packageDirectory, createRequire, platform, deps });
      if (dependency.ok) {
        product = dependency.info;
        rootSource = "dependency";
      } else if (dependency.code && dependency.code !== PRODUCT_NOT_FOUND) {
        return failure(
          dependency.code,
          dependency.message || "the resolved zymail dependency is not usable",
          dependency.hints ?? ["ZYMAIL_ROOT"],
        );
      } else {
        const installed = resolveInstalledProductRoot({ env, platform, deps });
        const bootstrap = installed === null || preferBootstrapForLogin
          ? resolveBootstrapRoot({ packageDirectory, platform, deps })
          : null;
        if (bootstrap !== null && (installed === null || installed.info.version === bootstrap.info.version)) {
          product = bootstrap.info;
          rootSource = "bootstrap";
        } else if (installed !== null) {
          product = installed.info;
          rootSource = "installed";
        } else {
          return failure(
            dependency.code || PRODUCT_NOT_FOUND,
            dependency.message || "Zy-Mail was not found; install the zymail dependency or set zyMailRoot",
            dependency.hints ?? ["ZYMAIL_ROOT"],
          );
        }
      }
    }
  }

  if (typeof expectedVersion === "string" && expectedVersion !== "" && product.version !== expectedVersion) {
    // Both versions travel with the failure: the status panel names the loaded
    // plugin and the on-disk product instead of repeating one opaque sentence.
    return {
      ...failure(
        VERSION_MISMATCH,
        `the resolved Zy-Mail version ${product.version} does not match this bundle's locked version ${expectedVersion}`,
        ["ZYMAIL_ROOT"],
      ),
      product_version: product.version,
      expected_version: expectedVersion,
    };
  }

  let executable;
  let nodeSource;
  if (config.declared?.node === true) {
    const problem = checkExecutable(config.nodePath, "nodePath", platform, deps);
    if (problem !== null) {
      return failure(SETUP_INVALID, `configured nodePath is not usable: ${problem.message}`, ["ZYMAIL_NODE"]);
    }
    executable = config.nodePath;
    nodeSource = "config";
  } else {
    // A packed bundle has no installer-written wrapper, so look for the Node
    // the host already ships before ever considering the user's PATH. This is
    // what makes a clean marketplace profile usable without M2 injection.
    if (PACKED_ROOT_SOURCES.has(rootSource)) {
      const hostNode = findHostNode({ env, platform, resourcesPath, execPath, deps });
      if (hostNode !== null) {
        executable = hostNode.executable;
        nodeSource = hostNode.source;
      }
    }
    if (nodeSource === undefined) {
      const found = findExecutableOnPath("node", env, platform, deps);
      if (found !== null) {
        executable = found;
        nodeSource = "path";
      } else {
        const fallback = findFallbackNodeExecutable({ env, platform, deps });
        if (fallback !== null) {
          executable = fallback.executable;
          nodeSource = fallback.source;
        } else {
          return failure(
            SETUP_REQUIRED,
            "no Node executable was found on PATH; set nodePath to the Node that runs Zy-Mail "
              + "(the one `which node` prints in a terminal where the CLI works)",
            ["ZYMAIL_NODE"],
          );
        }
      }
    }
  }

  if (product.nodeRange !== null) {
    const verdict = satisfiesNodeRange(nodeVersion, product.nodeRange);
    if (verdict === false) {
      return failure(
        NODE_VERSION,
        `Node ${nodeVersion} does not satisfy the Zy-Mail engines range ${product.nodeRange}`,
        ["ZYMAIL_NODE"],
      );
    }
  }

  return {
    ok: true,
    rootSource,
    nodeSource,
    product: {
      root: product.root,
      version: product.version,
      cliPath: product.cliPath,
      nodeRange: product.nodeRange,
    },
    executable,
  };
}
