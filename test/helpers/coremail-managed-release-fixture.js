import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unzipSync } from "fflate";
import { auditForgeTarget, signForgeClosure } from "../../scripts/lib/coremail-forge-closure.js";
import { readCompanionGitTree } from "../../scripts/lib/coremail-forge-companion.js";
import { matchManagedPath } from "../../scripts/lib/coremail-forge-runtime.js";
import { buildForgeClosureFixture } from "./coremail-forge-closure-fixture.js";

const exec = promisify(execFile);
const CHECKOUT = fileURLToPath(new URL("../..", import.meta.url));
const FILES_FROM_SOURCE = [
  "package.json", "package-lock.json", "bin", "src", "skill", "contracts", "schemas", "scripts",
  "packages/dsh-mail", "templates", "config/com.zymail.webui.plist", "config/user.example.toml",
  "docs/INSTALL.md", "docs/QUICK_START.md",
];
const HOST_TARGET = {
  "darwin-arm64": "macos-arm64", "win32-x64": "windows-x64", "win32-arm64": "windows-arm64-employee-web",
  "linux-x64": "linux-x64", "linux-arm64": "linux-arm64",
};

async function git(projectRoot, args) {
  const { stdout } = await exec("git", ["--no-replace-objects", ...args], {
    cwd: projectRoot, encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
  });
  return stdout;
}

function excluded(path) {
  return path.split("/").some((name) => [".package-lock.json", ".bin", ".cache", ".DS_Store", "Thumbs.db", "desktop.ini"]
    .includes(name) || name.startsWith("._"));
}

async function walkRegularFiles(root, prefix) {
  const entries = [];
  async function walk(directory, base) {
    for (const file of await readdir(directory, { withFileTypes: true })) {
      const location = join(directory, file.name);
      const path = `${base}/${file.name}`;
      if (excluded(path)) continue;
      if (file.isDirectory()) {
        await walk(location, path);
      } else if (file.isFile()) {
        const stat = await lstat(location);
        if (!stat.isFile()) throw new Error("Coremail fixture input changed while collecting files");
        entries.push({ path, mode: stat.mode & 0o111 ? 0o755 : 0o644, content: await readFile(location) });
      }
    }
  }
  await walk(root, prefix);
  return entries;
}

async function readProductionDependencies(projectRoot, lock) {
  const packages = Object.entries(lock.packages)
    .filter(([path, metadata]) => path.startsWith("node_modules/") && !metadata.dev && !metadata.link);
  const roots = new Set();
  const entries = [];
  for (const [path, metadata] of packages.sort(([a], [b]) => a.length - b.length)) {
    const directory = join(projectRoot, path);
    let installed;
    try {
      installed = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    } catch (error) {
      if (metadata.optional && error.code === "ENOENT") continue;
      throw new Error(`Coremail fixture requires installed dependency ${path}`, { cause: error });
    }
    if (installed.version !== metadata.version) {
      throw new Error(`Coremail fixture dependency ${path} does not match the selected Git lockfile`);
    }
    if ([...roots].some((included) => path.startsWith(`${included}/`))) continue;
    roots.add(path);
    entries.push(...await walkRegularFiles(directory, path));
  }
  return entries;
}

export async function readLockedCoremailFixtureEntries({ projectRoot = CHECKOUT, sourceRevision, version } = {}) {
  if (typeof sourceRevision !== "string" || typeof version !== "string") {
    throw new Error("Coremail fixture requires explicit sourceRevision and version");
  }
  if (!/^[a-f0-9]{40}$/u.test(sourceRevision)) throw new Error("Coremail fixture needs a complete Git commit");
  const commit = (await git(projectRoot, ["rev-parse", "--verify", `${sourceRevision}^{commit}`])).toString("ascii").trim();
  if (commit !== sourceRevision) throw new Error("Coremail fixture source identity changed");
  const [zip, listing] = await Promise.all([
    git(projectRoot, ["archive", "--format=zip", commit, "--", ...FILES_FROM_SOURCE]),
    git(projectRoot, ["ls-tree", "-rz", commit, "--", ...FILES_FROM_SOURCE]),
  ]);
  const modes = new Map();
  for (const record of listing.toString("utf8").split("\0")) {
    const separator = record.indexOf("\t");
    const mode = record.slice(0, 6);
    if (["100644", "100755"].includes(mode)) modes.set(record.slice(separator + 1), mode === "100755" ? 0o755 : 0o644);
  }
  const content = unzipSync(zip, { filter({ name }) {
    return modes.has(name) && !name.startsWith("packages/dsh-mail/test/") && !excluded(name);
  } });
  const product = JSON.parse(Buffer.from(content["package.json"]));
  if (product.name !== "zymail" || product.version !== version) throw new Error("Coremail fixture source version changed");
  const lock = JSON.parse(Buffer.from(content["package-lock.json"]));
  const dependencies = await readProductionDependencies(projectRoot, lock);
  const entries = Object.entries(content).filter(([name]) => name !== "package-lock.json")
    .map(([name, data]) => ({ path: `node_modules/zymail/${name}`, content: Buffer.from(data), mode: modes.get(name) }));
  return { runtimeEntries: [...entries, ...dependencies], sourceRevision: commit, version };
}

async function readManagedCompanionEntries(projectRoot) {
  const managed = await walkRegularFiles(join(projectRoot, "src/managed"), "src/managed");
  const manifestNames = await readdir(join(projectRoot, "contracts"));
  const runtimeNames = await readdir(join(projectRoot, "scripts/lib"));
  const explicit = [
    "scripts/coremail-managed.js",
    ...manifestNames.map((name) => `contracts/${name}`).filter(matchManagedPath),
    ...runtimeNames.map((name) => `scripts/lib/${name}`).filter(matchManagedPath),
  ];
  for (const path of explicit) {
    const file = join(projectRoot, path);
    if (!(await lstat(file)).isFile()) throw new Error("Coremail fixture companion must be a regular file");
    managed.push({ path, content: await readFile(file) });
  }
  return managed.filter(({ path }) => matchManagedPath(path));
}

/** Derive test-only next-version metadata from the same executable package bytes. */
async function nextFixtureVersion({ source, root, version }) {
  const { generateSupportedUpgradeSources } = await import("../../src/db/migrations/supported-upgrade-sources.js");
  const { computeBuildIdentity } = await import("../../src/release/build-identity.js");
  const prefix = "node_modules/zymail/";
  const stage = await mkdtemp(join(root, "candidate-source-"));
  const json = value => Buffer.from(JSON.stringify(value, null, 2) + "\n");
  const app = source.runtimeEntries.find(entry => entry.path === prefix + "package.json");
  app.content = json({ ...JSON.parse(app.content), version });
  const plugin = source.runtimeEntries.find(entry => entry.path === prefix + "packages/dsh-mail/package.json");
  const pluginMetadata = JSON.parse(plugin.content);
  plugin.content = json({ ...pluginMetadata, version, dependencies: { ...pluginMetadata.dependencies, zymail: version } });
  try {
    for (const { path, content } of source.runtimeEntries.filter(entry => entry.path.startsWith(prefix))) {
      const destination = join(stage, path.slice(prefix.length));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
    const policy = generateSupportedUpgradeSources({ targetVersion: version, runtimeRoot: stage });
    const policyFile = source.runtimeEntries.find(entry => entry.path === prefix + "src/db/migrations/supported-upgrade-sources.json");
    policyFile.content = json(policy);
    const buildIdentity = computeBuildIdentity({ version, sourceRevision: source.sourceRevision, buildKind: "npm", runtimeRoot: stage });
    const managedEntries = source.runtimeEntries.filter(entry => entry.path.startsWith(prefix) && matchManagedPath(entry.path.slice(prefix.length)))
      .map(entry => ({ ...entry, path: entry.path.slice(prefix.length) }));
    return { ...source, version, buildIdentity, managedEntries };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export async function readCoremailFixtureVersion(projectRoot, sourceRevision) {
  const manifest = await git(projectRoot, ["show", `${sourceRevision}:package.json`]);
  return JSON.parse(manifest.toString("utf8")).version;
}

/**
 * Recreate the fixture's installed application from the locked Git source and
 * already installed exact-version Node dependencies. Test certificates, the
 * Forge lock, browser payload and all signatures here are synthetic.
 */
export async function buildManagedReleaseFixture({
  root, materials = join(root, "release-materials"), trustDir, projectRoot = CHECKOUT, managedSourceRoot = projectRoot,
  target = HOST_TARGET[`${process.platform}-${process.arch}`], sourceRevision, version,
  managedEntries, companionRevision, inline = false, runtimeEntries = [], releaseKeys = generateKeyPairSync("ed25519"),
  nextVersion, officialSigningKeys,
  node = { path: process.execPath, version: process.versions.node, sqliteVersion: process.versions.sqlite },
} = {}) {
  if (!target || !node.sqliteVersion) throw new Error("Coremail fixture requires a supported target and a Node runtime with SQLite");
  let source = await readLockedCoremailFixtureEntries({ projectRoot, sourceRevision, version });
  const prefix = "node_modules/zymail/";
  const sourceManagedEntries = source.runtimeEntries
    .filter(entry => entry.path.startsWith(prefix) && matchManagedPath(entry.path.slice(prefix.length)))
    .map(entry => ({ ...entry, path: entry.path.slice(prefix.length) }));
  if (nextVersion !== undefined) {
    source = await nextFixtureVersion({ source, root, version: nextVersion });
    managedEntries = source.managedEntries;
  }
  if (!managedEntries && companionRevision) {
    const tree = await readCompanionGitTree({ cwd: managedSourceRoot, sourceRevision: companionRevision });
    managedEntries = Array.from(tree.files, ([path, content]) => ({ path, content }));
  }
  if (!managedEntries) {
    managedEntries = sourceManagedEntries.length > 0
      ? sourceManagedEntries
      : await readManagedCompanionEntries(managedSourceRoot);
  }
  const closureRuntimeEntries = inline ? source.runtimeEntries : source.runtimeEntries
    .filter(entry => !(entry.path.startsWith(prefix) && matchManagedPath(entry.path.slice(prefix.length))));
  const directory = resolve(materials);
  await mkdir(directory, { mode: 0o700 });
  const fixture = await buildForgeClosureFixture(directory, {
    target, version: source.version, sourceRevision: source.sourceRevision, online: true, inline, node,
    buildIdentity: source.buildIdentity, officialSigningKeys, runtimeEntries: [...closureRuntimeEntries, ...runtimeEntries], managedEntries,
  });
  let envelope;
  try {
    envelope = await signForgeClosure({ ...fixture, ...releaseKeys, allowSynthetic: true });
  } catch (error) {
    if (error.code !== "CLOSURE_NOT_READY") throw error;
    const { issues } = await auditForgeTarget(fixture);
    throw new Error(`Coremail synthetic closure blocked: ${issues.map(({ code }) => code).join(", ")}`, { cause: error });
  }
  await Promise.all([
    writeFile(join(directory, "release.lock.json"), JSON.stringify(fixture.lock), { flag: "wx", mode: 0o600 }),
    writeFile(join(directory, "forge-closure.json"), JSON.stringify(envelope), { flag: "wx", mode: 0o600 }),
  ]);
  if (trustDir) {
    const { keyId, channel, publicKey } = fixture.officialTrust;
    await Promise.all([
      writeFile(join(trustDir, "release.pem"), releaseKeys.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 }),
      writeFile(join(trustDir, "official-index.json"), JSON.stringify({
        keyId, channel, publicKey: publicKey.export({ type: "spki", format: "pem" }),
      }), { flag: "wx", mode: 0o600 }),
    ]);
  }
  return { ...fixture, materials: directory, envelope, releaseKeys, runtime: envelope.payload.checked.runtime };
}
