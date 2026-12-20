#!/usr/bin/env node
/**
 * Build a self-contained, offline-installable runtime bundle on this machine.
 *
 * Input : this checkout's own source tree (the `files` whitelist in
 *         package.json) plus its production node_modules, selected by
 *         package-lock.json (entries without `dev: true`). The product tree is
 *         read straight from source, never from a stale `dist/*.tgz`: an old
 *         release tarball silently produced a runtime whose CLI could not run
 *         `install --payload-only --package`.
 * Output: dist/offline/zymail-<version>-offline.tgz  (complete node_modules)
 *         dist/offline/offline-manifest.json
 *         dist/offline/SHA256SUMS
 *         and, with --bundle, a dsh-coremail tarball with both the runtime
 *         bundle and a flat, runnable bootstrap product tree embedded.
 *
 * Nothing is published, no registry is contacted at build time and none is
 * needed at install time. The only prerequisite is a checkout whose production
 * dependencies have been installed once (`npm ci`), which may happen while
 * still online.
 */
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  OFFLINE_ENTRY,
  OFFLINE_MANIFEST_ENTRY,
  OFFLINE_POLICY_DEFAULT_FILES,
  OFFLINE_REQUIRED_FILES,
  createOfflineBundle,
  installOfflinePackage,
  readOfflinePolicyDefaults,
  verifyOfflineArchive,
} from "../src/install/offline.js";
import { resolveNpmCommand } from "../src/install/payload.js";
import { safeSpawnSync } from "../src/install/process.js";
import { INTERNAL_RELEASE_CONFIG, writeInternalReleaseFiles } from "../src/release/internal-config.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
const MAX_PLUGIN_BUNDLE_BYTES = 32 * 1024 * 1024;
/** Host-adapter directory: part of the plugin tarball, never of the product runtime. */
const HOST_ADAPTER_SPEC = "packages/dsh-mail";
const GENERATED_PLUGIN_DIRS = new Set(["bootstrap", "offline", "node_modules"]);

function parseArgs(argv) {
  const options = { bundle: false, json: false, skipInternalConfig: false, tarball: null, output: null, depsDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--bundle") options.bundle = true;
    else if (flag === "--json") options.json = true;
    else if (flag === "--skip-internal-config") options.skipInternalConfig = true;
    else if (["--tarball", "--output", "--deps-dir"].includes(flag)) {
      const value = argv[index + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("-")) throw new Error(`${flag} requires a value`);
      index += 1;
      if (flag === "--tarball") options.tarball = resolve(value);
      else if (flag === "--output") options.output = resolve(value);
      else options.depsDir = resolve(value);
    } else throw new Error(`Unknown option: ${flag}`);
  }
  return options;
}

function fail(message) {
  throw new Error(`OFFLINE_BUILD_FAILED: ${message}`);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function tarOctal(buffer) {
  const text = buffer.toString("ascii").replace(/\0.*$/s, "").trim();
  return /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : 0;
}

/** Read the `package/` tree out of a standard npm tarball, without a tar binary. */
export function readNpmTarball(archivePath) {
  const raw = gunzipSync(readFileSync(archivePath), { maxOutputLength: 256 * 1024 * 1024 });
  const entries = [];
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const size = tarOctal(header.subarray(124, 136));
    const mode = tarOctal(header.subarray(100, 108)) & 0o777;
    const type = header[156];
    const start = offset + 512;
    const payload = raw.subarray(start, start + size);
    if (type === 0x78) { // PAX extended header may override the next entry's name
      const match = /(?:^|\n)\d+\s+path=([^\n]+)/.exec(payload.toString("utf8"));
      paxPath = match ? match[1] : null;
    } else if (type === 0x30 || type === 0x00 || type === 0x35) {
      const full = paxPath ?? (prefix ? `${prefix}/${name}` : name);
      paxPath = null;
      if (type !== 0x35 && full.startsWith("package/")) {
        entries.push({
          name: full.slice("package/".length),
          content: Buffer.from(payload),
          mode: (mode & 0o111) !== 0 ? 0o755 : 0o644,
        });
      }
    } else {
      fail(`unsupported tar entry type in ${basename(archivePath)}: ${String.fromCharCode(type)} (${name})`);
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/** Check the product carried by the fallback against the exact npm artifact. */
export function verifyOfflineProduct({ tarball, offlinePackage, version, allowInternalPolicy = false, allowDefaultPolicy = false }) {
  const checked = verifyOfflineArchive(offlinePackage, { expectedVersion: version });
  if (!checked.ok) fail("the release offline payload failed manifest verification");
  const prefix = "node_modules/zymail/";
  const actual = new Map(checked.entries.filter(({ path }) => path.startsWith(prefix))
    .map((entry) => [entry.path.slice(prefix.length), entry]));
  for (const { name, content, mode } of readNpmTarball(tarball)) {
    const file = actual.get(name);
    if (!file || !file.content.equals(content) || file.mode !== mode) fail("the offline product differs from the npm package");
    actual.delete(name);
  }
  if (allowInternalPolicy) {
    actual.delete("policies/product-profile.json");
    actual.delete("policies/recipient-policy.json");
  } else if (allowDefaultPolicy && readOfflinePolicyDefaults(checked.entries)) {
    for (const path of Object.values(OFFLINE_POLICY_DEFAULT_FILES)) actual.delete(path.slice(prefix.length));
  }
  if (actual.size > 0) fail("the offline product contains unexpected files");
}

function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  const result = safeSpawnSync(command, args, {
    cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60_000,
  });
  if (result.status !== 0) {
    fail(`${basename(command)} ${args.join(" ")} exited ${result.status ?? "unknown"}: ${String(result.stderr || result.stdout || "").trim().slice(0, 600)}`);
  }
  return String(result.stdout || "");
}

/** Collect regular files only; links and npm's local bookkeeping are excluded. */
function collectTree(root, { prefix = "node_modules", skipTopLevel } = {}) {
  const files = [];
  const walk = (directory, relativeDir) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (directory === root && skipTopLevel?.has(entry.name)) continue;
      const absolute = join(directory, entry.name);
      const path = `${relativeDir}/${entry.name}`;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) continue;
      // Finder, Explorer and archivers leave bookkeeping files behind; they are
      // not part of the product and would otherwise ship inside the payload.
      if (entry.name === ".package-lock.json" || entry.name === ".cache") continue;
      if (entry.name === ".DS_Store" || entry.name === "Thumbs.db" || entry.name === "desktop.ini") continue;
      if (entry.name.startsWith("._")) continue;
      if (stat.isDirectory()) {
        walk(absolute, path);
      } else if (stat.isFile()) {
        const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
        files.push({ path, content: readFileSync(absolute), mode });
      }
    }
  };
  walk(root, prefix);
  return files;
}

/**
 * Read the product tree from this checkout instead of a release tarball.
 *
 * The npm tarball produced by `make dist` is a build artifact that can lag
 * behind the source. Embedding it produced a runtime whose `payload.js` had no
 * `--package` option, so the bundle could be expanded but could never install
 * itself. Reading `package.json.files` from source removes that class of drift,
 * needs no npm invocation and cannot run lifecycle scripts.
 *
 * The host adapter (`packages/dsh-mail`) ships with the plugin itself, but not
 * its two caches: `bootstrap/` is an expanded copy of the runtime and
 * `offline/` holds a copy of this very bundle, so carrying either would nest
 * tens of megabytes of the tree inside the tree. Everything the DSH host needs
 * to load the plugin — package.json, src, client.js, assets, locale — is
 * carried. Leaving the adapter out entirely, as an earlier version did, meant
 * an install served by this payload silently lost the DSH mail plugin that a
 * registry install still had.
 */
function collectProductTree() {
  const manifestText = readFileSync(join(ROOT, "package.json"));
  const manifest = JSON.parse(manifestText.toString("utf8"));
  const specs = Array.isArray(manifest.files) ? manifest.files.filter((spec) => typeof spec === "string") : [];
  const includes = specs.filter((spec) => !spec.startsWith("!"));
  // npm negation patterns are mostly directory prefixes. A trailing `/**` is a
  // prefix; a glob with `*` in the middle is left to the size gate rather than
  // approximated with a wrong prefix.
  const excludes = specs
    .filter((spec) => spec.startsWith("!"))
    .map((spec) => spec.slice(1).replace(/\/\*\*$/u, "/").replace(/^\//u, ""))
    .filter((spec) => !spec.includes("*"));

  const entries = [{ name: "package.json", content: manifestText, mode: 0o644 }];
  for (const spec of includes) {
    const normalized = spec.replace(/\/+$/u, "");
    const absolute = join(ROOT, normalized);
    const stat = statSync(absolute, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      const skipTopLevel = normalized === HOST_ADAPTER_SPEC ? GENERATED_PLUGIN_DIRS : undefined;
      for (const file of collectTree(absolute, { prefix: normalized, skipTopLevel })) {
        entries.push({ name: file.path, content: file.content, mode: file.mode });
      }
    } else if (stat?.isFile()) {
      entries.push({ name: normalized, content: readFileSync(absolute), mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644 });
    }
  }
  return {
    manifest,
    entries: entries.filter((entry) => !excludes.some((prefix) => entry.name.startsWith(prefix))),
  };
}

/**
 * Ship the organization profile inside the product tree.
 *
 * `webui start` and `login` both refuse to run with `PROFILE_UNAVAILABLE` until
 * `~/.zymail/policies` holds a profile, and the installer provisions that
 * directory from `policies/` in the product root. `make dist` writes those files
 * from the internal release config; the offline bundle has to carry them too,
 * otherwise a machine can install the runtime and still be unable to start
 * anything. The internal config is git-excluded and optional, so a checkout
 * without it simply produces a bundle that needs a policy package later.
 */
function generateInternalPolicy({ workspace, version }) {
  const configPath = join(ROOT, INTERNAL_RELEASE_CONFIG);
  if (!existsSync(configPath)) return null;
  return writeInternalReleaseFiles({ configPath, outputDir: join(workspace, "policies"), appVersion: version });
}

/** The tree must be able to install itself offline; stale source must fail the build. */
function verifyProductTree(entries, version, embeddedPolicy = null) {
  if (embeddedPolicy) {
    for (const name of ["product-profile.json", "recipient-policy.json"]) {
      if (!entries.some((entry) => entry.name === `policies/${name}`)) {
        fail(`the offline product tree lost its embedded policy file: policies/${name}`);
      }
    }
  }
  for (const required of OFFLINE_REQUIRED_FILES) {
    const relative = required.slice("node_modules/zymail/".length);
    if (!entries.some((entry) => entry.name === relative)) {
      fail(`the source product tree is missing ${required}`);
    }
  }
  const payload = entries.find((entry) => entry.name === "src/install/payload.js");
  if (!payload || !payload.content.toString("utf8").includes("--package")) {
    fail("the source product tree is stale: src/install/payload.js has no --package support, so the bundle could not install itself");
  }
  // The install command moved out of the thin bin entry during the CLI
  // refactor; accept the layout proof from either the entry or the command
  // module that now performs `zy-mail install --payload-only`.
  const cli = entries.find((entry) => entry.name === "bin/zy-mail.js");
  const cliInstallCommand = entries.find((entry) => entry.name === "src/adapters/cli/commands/system.js");
  const hasInstallPathLayout = (entry) => Boolean(entry)
    && /\bresolve(?:Current)?PlatformPaths\b/u.test(entry.content.toString("utf8"));
  if (!hasInstallPathLayout(cli) && !hasInstallPathLayout(cliInstallCommand)) {
    fail("the source product tree is stale: bin/zy-mail.js or its install command does not pass the install-path layout");
  }
  const sourceVersion = entries.find((entry) => entry.name === "package.json");
  if (JSON.parse(sourceVersion.content.toString("utf8")).version !== version) {
    fail("the source product tree version does not match this checkout");
  }
  // The DSH host adapter is how a registry install gets the dsh-mail plugin.
  // When this payload is the install path, it is the only place the plugin can
  // come from, so losing it here silently removes a feature the user had.
  if (existsSync(join(ROOT, HOST_ADAPTER_SPEC, "package.json"))
    && !entries.some((entry) => entry.name === `${HOST_ADAPTER_SPEC}/package.json`)) {
    fail(`the offline product tree lost the host adapter: ${HOST_ADAPTER_SPEC}/package.json`);
  }
}

function stageOfflinePlugin({ workspace, expanded, version, bundlePath, softwareCenter }) {
  const source = join(ROOT, HOST_ADAPTER_SPEC);
  const stage = join(workspace, "plugin");
  cpSync(source, stage, {
    recursive: true,
    filter: (path) => !GENERATED_PLUGIN_DIRS.has(relative(source, path).split(sep)[0]),
  });
  const manifestPath = join(stage, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.name !== "dsh-coremail" || manifest.version !== version || manifest.dependencies?.zymail !== version) {
    fail(`the plugin manifest must declare dsh-coremail@${version} and depend on zymail@${version}`);
  }
  // The embedded bootstrap and runtime provide Zy-Mail for this artifact.
  // Leaving the npm dependency here makes the host resolve it before loading
  // the plugin, even when every required file is already in the archive.
  delete manifest.dependencies.zymail;
  manifest.private = true;
  if (softwareCenter) manifest.zy_mail_software_center = true;
  manifest.files.push("bootstrap/node_modules/", "offline/*.tgz");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  mkdirSync(join(stage, "offline"));
  copyFileSync(bundlePath, join(stage, "offline", basename(bundlePath)));
  mkdirSync(join(stage, "bootstrap"));
  cpSync(join(expanded, "node_modules"), join(stage, "bootstrap", "node_modules"), { recursive: true });
  return stage;
}

function verifyPluginInstall({ npm, packedPath, workspace, env, version }) {
  const installRoot = join(workspace, "plugin-install");
  mkdirSync(installRoot);
  writeFileSync(join(installRoot, "package.json"), '{"private":true}\n');
  run(npm, ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
    "--cache", join(workspace, "plugin-install-cache"), packedPath], { cwd: installRoot, env });
  const installedCli = join(installRoot, "node_modules", "dsh-coremail", "bootstrap", OFFLINE_ENTRY);
  const reported = run(process.execPath, [installedCli, "--version"], { cwd: installRoot, env });
  if (reported.trim() !== `zy-mail v${version}`) fail("installed plugin bootstrap did not report the expected version");
}

export function buildOfflineBundle({ bundle = false, skipInternalConfig = false, tarball = null, output = null, depsDir = null, internalPolicies = null, softwareCenter = false } = {}) {
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  // `--tarball` stays as an explicit escape hatch. By default the tree comes
  // from source, so the embedded CLI always matches the installer in this repo.
  let npmEntries;
  let source;
  if (tarball !== null) {
    if (!statSync(tarball, { throwIfNoEntry: false })?.isFile()) {
      fail(`source tarball is missing: ${tarball}`);
    }
    npmEntries = readNpmTarball(tarball);
    source = basename(tarball);
  } else {
    const product = collectProductTree();
    if (product.manifest?.name !== "zymail" || product.manifest.version !== version) {
      fail(`the source tree does not match zymail@${version}`);
    }
    npmEntries = product.entries;
    source = "source tree (package.json files whitelist)";
  }

  const workspace = mkdtempSync(join(tmpdir(), "zy-mail-offline-build-"));
  try {
    const embeddedPolicy = internalPolicies ?? (skipInternalConfig ? null : generateInternalPolicy({ workspace, version }));
    for (const name of embeddedPolicy?.files ?? []) {
      npmEntries.push({ name: `policies/${name}`, content: readFileSync(join(embeddedPolicy.outputDir, name)), mode: 0o600 });
    }
    verifyProductTree(npmEntries, version, embeddedPolicy);
    // The production closure comes from this machine's own node_modules, keyed
    // by package-lock.json. No npm invocation, no registry metadata, no cache
    // priming: a warm checkout is the only prerequisite for the build.
    const depsRoot = depsDir ?? join(ROOT, "node_modules");
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
    const productionKeys = Object.entries(lock.packages || {})
      .filter(([key, meta]) => key.startsWith("node_modules/") && meta && meta.dev !== true && !meta.link)
      .map(([key]) => key)
      .sort();
    for (const key of productionKeys) {
      const meta = lock.packages[key];
      const directory = join(depsRoot, key.slice("node_modules/".length));
      if (meta.optional && !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
      let installed;
      try { installed = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")); }
      catch { fail(`cannot read ${key}/package.json; run npm ci in the release checkout`); }
      if (installed.version !== meta.version) {
        fail(`${key} differs from the lockfile version ${meta.version}; run npm ci in the release checkout`);
      }
    }
    // A nested lock key (node_modules/a/node_modules/b) is already inside the
    // tree of its parent key. Walking both would produce duplicate archive
    // entries, so only outermost roots are walked.
    const roots = productionKeys.filter((key) => !productionKeys.some(
      (other) => other !== key && key.startsWith(`${other}/`),
    ));
    const files = [];
    let dependencyDirs = 0;
    for (const key of roots) {
      // lock keys already carry the `node_modules/` prefix; depsRoot is that
      // directory, so strip it before joining.
      const directory = join(depsRoot, key.slice("node_modules/".length));
      if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
      dependencyDirs += 1;
      files.push(...collectTree(directory, { prefix: key }));
    }
    if (dependencyDirs === 0) {
      fail(`no production dependencies were found under ${depsRoot}; run 'npm ci' once while online, or pass --deps-dir`);
    }
    for (const entry of npmEntries) {
      files.push({ path: `node_modules/zymail/${entry.name}`, content: entry.content, mode: entry.mode });
    }
    const seen = new Map();
    const unique = [];
    for (const file of files) {
      const previous = seen.get(file.path);
      if (previous) {
        if (!previous.content.equals(file.content) || previous.mode !== file.mode) {
          fail(`conflicting duplicate file in the offline tree: ${file.path}`);
        }
        continue;
      }
      seen.set(file.path, file);
      unique.push(file);
    }
    const { archive, manifest } = createOfflineBundle({ version, files: unique });
    if (archive.length > MAX_BUNDLE_BYTES) {
      fail(`offline bundle is ${(archive.length / 1024 / 1024).toFixed(1)} MiB, above the 20 MiB gate`);
    }

    // Read back with the exact decoder the installer uses before writing any
    // deliverable. A format mistake must fail the build, not a user's install.
    const checked = verifyOfflineArchive(archive, { expectedVersion: version });
    if (!checked.ok) fail(`bundle failed round-trip verification: ${checked.code}: ${checked.message}`);

    const outputDir = output ?? join(ROOT, "dist", "offline");
    mkdirSync(outputDir, { recursive: true });
    const bundleName = `zymail-${version}-offline.tgz`;
    const bundlePath = join(outputDir, bundleName);
    writeFileSync(bundlePath, archive);
    writeFileSync(join(outputDir, OFFLINE_MANIFEST_ENTRY), `${JSON.stringify(manifest, null, 2)}\n`);

    // A real expansion into a clean staging directory, followed by the CLI's
    // own --version, proves the tree is runnable without npm.
    const expanded = join(workspace, "expanded");
    installOfflinePackage({ stageDir: expanded, packagePath: bundlePath, expectedVersion: version });
    const cli = join(expanded, OFFLINE_ENTRY);
    if (!statSync(cli, { throwIfNoEntry: false })?.isFile()) fail("expanded runtime is missing its CLI entry");
    // The decisive self-test: the expanded CLI must be able to install this
    // very bundle into an isolated HOME with no npm and no registry. This is
    // what the marketplace bootstrap root will ask it to do, and it is the
    // check that catches a stale product tree (missing --package) at build
    // time rather than on a user's empty machine.
    const probeHome = join(workspace, "probe-home");
    mkdirSync(probeHome, { recursive: true });
    const probeEnv = {
      ...process.env,
      HOME: probeHome,
      USERPROFILE: probeHome,
      APPDATA: join(probeHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(probeHome, "AppData", "Local"),
      XDG_DATA_HOME: join(probeHome, ".local", "share"),
      ZYMAIL_HOME: join(probeHome, ".zymail"),
      npm_config_offline: "true",
      npm_config_cache: join(workspace, "probe-cache"),
    };
    const versionOutput = run(process.execPath, [cli, "--version"], { cwd: expanded, env: probeEnv });
    if (versionOutput.trim() !== `zy-mail v${version}`) fail(`expanded CLI did not report ${version}`);
    const installOutput = run(process.execPath, [
      cli, "install", "--payload-only", "--package", bundlePath, "--agent-json",
    ], { cwd: expanded, env: probeEnv });
    let installEnvelope;
    try { installEnvelope = JSON.parse(installOutput); } catch { installEnvelope = null; }
    if (installEnvelope?.code !== "PAYLOAD_READY") {
      fail(`the expanded CLI could not install this bundle offline: ${String(installOutput).trim().slice(0, 300)}`);
    }
    if (installEnvelope?.data?.offline?.source !== "local_bundle") {
      fail("the expanded CLI installed through an online path instead of the local bundle");
    }

    const checksums = [`${sha256(archive)}  ${bundleName}`];
    let pluginBundle = null;
    if (bundle) {
      const pluginDir = stageOfflinePlugin({ workspace, expanded, version, bundlePath, softwareCenter });
      const packOutput = join(workspace, "pack");
      mkdirSync(packOutput, { recursive: true });
      const npm = resolveNpmCommand({ nodePath: process.execPath, env: process.env });
      if (!npm.ok) fail("npm is required to build the plugin bundle");
      const packedJson = run(npm.command, ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", packOutput], { cwd: pluginDir, env: probeEnv });
      const parsed = JSON.parse(packedJson);
      const entry = Array.isArray(parsed)
        ? parsed[0]
        : (parsed !== null && typeof parsed === "object" ? Object.values(parsed)[0] : null);
      if (typeof entry?.filename !== "string" || basename(entry.filename) !== entry.filename || !entry.filename.endsWith(".tgz")) {
        fail("npm pack did not report a local tarball name");
      }
      const pluginName = `dsh-coremail-${version}-offline.tgz`;
      const pluginPath = join(outputDir, pluginName);
      const packedPath = join(packOutput, entry.filename);
      const packedBytes = readFileSync(packedPath);
      if (packedBytes.length > MAX_PLUGIN_BUNDLE_BYTES) {
        fail(`the plugin bundle is ${(packedBytes.length / 1024 / 1024).toFixed(1)} MiB, above the ${MAX_PLUGIN_BUNDLE_BYTES / 1024 / 1024} MiB gate`);
      }
      // `.gitignore` excludes these generated trees, so confirm the npm
      // whitelist actually put both payloads into *this* tarball, not the one
      // left in the output directory by a previous build.
      const pluginEntries = readNpmTarball(packedPath);
      for (const required of [
        `offline/${bundleName}`,
        "bootstrap/node_modules/zymail/bin/zy-mail.js",
        "bootstrap/node_modules/zymail/package.json",
        "bootstrap/node_modules/zymail/skill/SKILL.md",
      ]) {
        if (!pluginEntries.some((item) => item.name === required)) {
          fail(`the plugin bundle is missing ${required}`);
        }
      }
      verifyPluginInstall({ npm: npm.command, packedPath, workspace, env: probeEnv, version });
      writeFileSync(pluginPath, packedBytes);
      checksums.push(`${sha256(packedBytes)}  ${pluginName}`);
      pluginBundle = { path: pluginPath, name: pluginName, bytes: packedBytes.length, files: entry.files?.length ?? null };
    }
    writeFileSync(join(outputDir, "SHA256SUMS"), `${checksums.join("\n")}\n`);

    return {
      ok: true,
      version,
      source,
      bundle: { path: bundlePath, name: bundleName, bytes: archive.length, files: manifest.file_count, expanded_bytes: manifest.total_bytes },
      plugin_bundle: pluginBundle,
      verification: {
        round_trip: "ok",
        cli_version: version,
        offline_install_self_test: "PAYLOAD_READY/local_bundle",
        plugin_install_self_test: pluginBundle ? "installed from tarball with an empty offline npm cache" : null,
        embedded_profile: embeddedPolicy !== null,
        bootstrap_files: pluginBundle ? manifest.file_count : 0,
        production_dependency_dirs: dependencyDirs,
        npm_invocations_at_install: 0,
        registry_requests: 0,
      },
      checksums: join(outputDir, "SHA256SUMS"),
    };
  } finally {
    // Temp-tree cleanup is best effort: a guard that refuses to remove several
    // thousand files at once must not turn a finished build into a failure.
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      process.stderr.write(`build workspace left in place: ${workspace}\n`);
    }
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = buildOfflineBundle(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${String(error?.message || error)}\n`);
    process.exitCode = 1;
  }
}
