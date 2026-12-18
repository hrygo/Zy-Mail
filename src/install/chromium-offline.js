/**
 * Optional, platform-specific Chromium offline bundle.
 *
 * The runtime payload already makes the *program* install without a registry.
 * Chromium is different: it is a ~500 MB tree of binaries that Playwright
 * normally fetches from its CDN at first install. On an air-gapped or proxied
 * host that download is the one step that can never finish, so the browser can
 * also be shipped as a separate, opt-in `.tgz` beside the installer. It is
 * deliberately NOT part of the main release archive: most machines have a
 * working network, and doubling every download for them would be worse than
 * offering a second file to the few that need it.
 *
 * The bundle is an ordinary gzip tarball (Playwright's cache directories plus
 * a `chromium-manifest.json`), built with `--no-xattrs` so macOS extended
 * attributes do not turn into twenty warning lines on Linux. The manifest
 * records platform/arch/revisions and a sha256 for every file; extraction
 * happens into a staging directory, is verified in full, and only then are the
 * directories moved into the Playwright cache. A corrupt or wrong-platform
 * bundle therefore cannot leave a half-browser behind.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

export const CHROMIUM_PRODUCT = "zymail-chromium";
export const CHROMIUM_SCHEMA = 1;
export const CHROMIUM_MANIFEST_ENTRY = "chromium-manifest.json";
export const CHROMIUM_SOURCES = Object.freeze(["auto", "download", "offline"]);

// Safety valves. A Chromium cache is big but bounded; these stop a hostile or
// truncated archive from expanding into the whole disk before verification.
const MAX_ARCHIVE_BYTES = 900 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILES = 20_000;
const EXTRACT_TIMEOUT_MS = 15 * 60_000;

/** Accepted spellings for the two platform/arch axes seen in the wild. */
export function chromiumPackageCandidates({ version, platform = process.platform, arch = process.arch } = {}) {
  const platforms = platform === "win32" ? ["win32", "windows"] : [platform];
  const arches = arch === "x64" ? ["x64", "amd64"]
    : arch === "arm64" ? ["arm64", "aarch64"]
      : [arch];
  const names = [];
  for (const candidatePlatform of platforms) {
    for (const candidateArch of arches) {
      names.push(`zymail-${version}-chromium-${candidatePlatform}-${candidateArch}.tgz`);
    }
  }
  return names;
}

export function normalizeChromiumSource(value) {
  const normalized = String(value || "auto").trim().toLowerCase();
  return CHROMIUM_SOURCES.includes(normalized) ? normalized : null;
}

/**
 * Find a bundle that matches this host. Order matters: an explicit path wins,
 * then the environment override, then the conventional spots next to the
 * installer. A bundle for another platform is reported separately so the error
 * message can say "you have one, but it is for a different machine".
 */
export function discoverChromiumPackage({
  root,
  version,
  platform = process.platform,
  arch = process.arch,
  explicitPath = "",
  env = process.env,
} = {}) {
  const names = chromiumPackageCandidates({ version, platform, arch });
  const explicit = explicitPath || String(env.ZYMAIL_CHROMIUM_OFFLINE || "");
  if (explicit) {
    const requested = resolve(explicit);
    if (!existsSync(requested) || !statSync(requested).isFile()) {
      return { status: "explicit_missing", path: "", name: names[0], expected: names[0], requested, others: [] };
    }
    return { status: "found", path: requested, name: basename(requested), expected: names[0], others: [] };
  }
  const candidates = [];
  for (const name of names) {
    candidates.push(
      join(root, "packages", name),
      join(root, name),
      join(root, "chromium-bundles", name),
      join(root, "dist", "chromium", name),
      join(root, "dist", name),
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { status: "found", path: candidate, name: basename(candidate), expected: names[0], others: [] };
    }
  }
  const others = [];
  for (const directory of [join(root, "packages"), join(root, "chromium-bundles"), join(root, "dist", "chromium"), root]) {
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory)) {
      if (/^zymail-.*-chromium-.*\.tgz$/.test(entry) && !others.includes(entry)) others.push(entry);
    }
  }
  return {
    status: others.length > 0 ? "mismatch" : "missing",
    path: "",
    name: names[0],
    expected: names[0],
    others,
  };
}

/** Playwright resolves its own cache; ask it rather than guessing per platform. */
const CACHE_DIR_SCRIPT = `const {createRequire}=require("node:module");const {join}=require("node:path");const req=createRequire(join(process.argv[1],"package.json"));let pw;try{pw=req("playwright-core")}catch{pw=req("playwright")};const p=pw.chromium.executablePath();const m=/[\\/\\\\]chromium-\\d+[\\/\\\\]/.exec(p);process.stdout.write(m?p.slice(0,m.index):"");`;

export function browserCacheDir({ versionDir, nodePath = process.execPath, spawnSyncImpl = spawnSync } = {}) {
  const packageRoot = join(versionDir, "node_modules", "zymail");
  const result = spawnSyncImpl(nodePath, ["-e", CACHE_DIR_SCRIPT, packageRoot], {
    encoding: "utf8",
    env: process.env,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  const dir = String(result?.stdout || "").trim();
  if (result?.status !== 0 || !dir || !isAbsolute(dir)) {
    return { ok: false, error: (result?.stderr || "could not locate the Playwright browser cache").trim().slice(0, 300) };
  }
  return { ok: true, dir };
}

function tarCommand(platform = process.platform) {
  if (platform !== "win32") return "tar";
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const bundled = join(systemRoot, "System32", "tar.exe");
  return existsSync(bundled) ? bundled : "tar.exe";
}

function tarFlags(platform = process.platform) {
  // GNU tar on Linux does not accept --no-xattrs; bsdtar on macOS does, and
  // without it every AppleDouble/xattr record becomes a warning on extraction.
  return platform === "darwin" ? ["--no-xattrs"] : [];
}

/** Reject anything that could escape the staging directory. */
function safeRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\")) return false;
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function sha256Archive(path) {
  return sha256File(path);
}

/**
 * Build the manifest that ships inside the tarball. Kept here (rather than in
 * the build script) so the writer and the reader can never drift apart.
 */
export async function buildChromiumManifest({
  cacheDir,
  directories,
  version,
  playwrightVersion,
  platform = process.platform,
  arch = process.arch,
  revisions = {},
} = {}) {
  const files = [];
  let totalBytes = 0;
  for (const directory of directories) {
    const root = join(cacheDir, directory);
    if (!existsSync(root)) throw new Error(`CHROMIUM_CACHE_MISSING: ${directory} is not present in ${cacheDir}`);
    const walk = async (current, relativePath) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const relativeEntry = relativePath ? `${relativePath}/${entry.name}` : entry.name;
        const absolute = join(current, entry.name);
        if (entry.isSymbolicLink()) {
          files.push({ path: `${directory}/${relativeEntry}`, link: readlinkSync(absolute) });
        } else if (entry.isDirectory()) {
          await walk(absolute, relativeEntry);
        } else if (entry.isFile()) {
          const info = statSync(absolute);
          totalBytes += info.size;
          files.push({
            path: `${directory}/${relativeEntry}`,
            bytes: info.size,
            mode: info.mode & 0o777,
            sha256: await sha256File(absolute),
          });
        }
      }
    };
    await walk(root, "");
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    schema: CHROMIUM_SCHEMA,
    product: CHROMIUM_PRODUCT,
    version,
    playwright_version: playwrightVersion,
    platform,
    arch,
    revisions,
    directories,
    total_bytes: totalBytes,
    file_count: files.length,
    files,
  };
}

/**
 * Verify and install a discovered bundle. `cacheDir` can be injected by tests;
 * in production it comes from `browserCacheDir()` in the caller.
 */
export async function installChromiumOfflinePackage({
  packagePath,
  version,
  versionDir = "",
  cacheDir = "",
  platform = process.platform,
  arch = process.arch,
  replaceExisting = false,
  spawnSyncImpl = spawnSync,
} = {}) {
  const fail = (code, error) => ({ ok: false, code, error });
  const archive = packagePath ? resolve(packagePath) : "";
  if (!archive || !existsSync(archive) || !statSync(archive).isFile()) {
    return fail("CHROMIUM_OFFLINE_MISSING", "Chromium 可选离线包不存在或不是文件");
  }
  if (statSync(archive).size > MAX_ARCHIVE_BYTES) {
    return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包体积异常（超过 900 MiB），已拒绝使用");
  }
  let target = cacheDir;
  if (!target) {
    const located = browserCacheDir({ versionDir, spawnSyncImpl });
    if (!located.ok) return fail("CHROMIUM_CACHE_UNRESOLVED", `无法定位浏览器缓存目录：${located.error}`);
    target = located.dir;
  }
  mkdirSync(target, { recursive: true });

  const tar = tarCommand(platform);
  // List first: a tarball is untrusted input, and extraction must never be able
  // to write outside the staging directory (or into the real cache).
  const listing = spawnSyncImpl(tar, ["-tzf", archive], {
    encoding: "utf8", timeout: EXTRACT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
  });
  if (listing.status !== 0) {
    return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包无法读取：${String(listing.stderr || "").trim().slice(0, 200) || "tar 返回非零"}`);
  }
  const listedPaths = String(listing.stdout || "").split("\n").map((line) => line.trim()).filter(Boolean);
  for (const entry of listedPaths) {
    const clean = entry.replace(/\/$/, "");
    if (clean === CHROMIUM_MANIFEST_ENTRY) continue;
    if (!safeRelativePath(clean)) {
      return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包含有非法路径，已拒绝使用：${clean.slice(0, 120)}`);
    }
  }

  const stage = mkdtempSync(join(target, ".zymail-chromium-"));
  try {
    const extraction = spawnSyncImpl(tar, [...tarFlags(platform), "-xzf", archive, "-C", stage], {
      encoding: "utf8", timeout: EXTRACT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    });
    if (extraction.status !== 0) {
      return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包解包失败：${String(extraction.stderr || "").trim().slice(0, 200) || "tar 返回非零"}`);
    }
    const manifestPath = join(stage, CHROMIUM_MANIFEST_ENTRY);
    if (!existsSync(manifestPath)) return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包缺少清单文件");
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包的清单无法解析");
    }
    if (manifest?.schema !== CHROMIUM_SCHEMA || manifest?.product !== CHROMIUM_PRODUCT) {
      return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包的清单格式不受支持");
    }
    if (manifest.platform !== platform || manifest.arch !== arch) {
      return fail("CHROMIUM_OFFLINE_PLATFORM_MISMATCH", `这份 Chromium 离线包适用于 ${manifest.platform}/${manifest.arch}，本机是 ${platform}/${arch}`);
    }
    if (manifest.version !== version) {
      return fail("CHROMIUM_OFFLINE_VERSION_MISMATCH", `这份 Chromium 离线包属于 Zy-Mail ${manifest.version}，当前是 ${version}`);
    }
    if (!Array.isArray(manifest.files) || manifest.files.length > MAX_FILES
      || !Array.isArray(manifest.directories) || manifest.directories.length === 0
      || !Number.isFinite(manifest.total_bytes) || manifest.total_bytes > MAX_EXPANDED_BYTES) {
      return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包的清单不完整或超出上限");
    }
    if (manifest.directories.some((directory) => !safeRelativePath(directory) || directory.includes("/"))) {
      return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包的顶层目录名不合法");
    }

    let verifiedBytes = 0;
    let modeFixed = 0;
    for (const entry of manifest.files) {
      if (!safeRelativePath(entry.path)) {
        return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包清单含有非法路径：${String(entry.path).slice(0, 120)}`);
      }
      const absolute = join(stage, ...entry.path.split("/"));
      const info = lstatSync(absolute, { throwIfNoEntry: false });
      if (!info) return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包缺少文件：${entry.path}`);
      if (typeof entry.link === "string") {
        if (!info.isSymbolicLink() || readlinkSync(absolute) !== entry.link) {
          return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包的链接不一致：${entry.path}`);
        }
        continue;
      }
      if (!info.isFile() || info.size !== entry.bytes) {
        return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包文件大小不一致：${entry.path}`);
      }
      if (await sha256File(absolute) !== entry.sha256) {
        return fail("CHROMIUM_OFFLINE_INVALID", `Chromium 可选离线包校验失败（文件被改动）：${entry.path}`);
      }
      verifiedBytes += info.size;
      // tar honours umask on some systems. An executable that lost its +x looks
      // exactly like a broken browser, so repair it instead of failing the run.
      const expectedMode = entry.mode & 0o777;
      if (platform !== "win32" && (info.mode & 0o777) !== expectedMode) {
        chmodSync(absolute, expectedMode);
        modeFixed += 1;
      }
    }
    if (verifiedBytes !== manifest.total_bytes) {
      return fail("CHROMIUM_OFFLINE_INVALID", "Chromium 可选离线包的总字节数与清单不一致");
    }

    const installed = [];
    const kept = [];
    for (const directory of manifest.directories) {
      const destination = join(target, directory);
      if (existsSync(destination)) {
        // A complete revision is already there: leave it alone. An incomplete
        // one is a half-download; this cache belongs to the installer, so it is
        // safe to replace with the verified tree. When the caller's launch
        // probe already failed, `replaceExisting` overrides the marker: a
        // complete-looking but unusable browser must be repairable.
        if (!replaceExisting && existsSync(join(destination, "INSTALLATION_COMPLETE"))) {
          kept.push(directory);
          continue;
        }
        rmSync(destination, { recursive: true, force: true });
      }
      renameSync(join(stage, directory), destination);
      installed.push(directory);
    }
    return {
      ok: true,
      source: "offline_bundle",
      version: manifest.version,
      playwright_version: manifest.playwright_version,
      platform: manifest.platform,
      arch: manifest.arch,
      revisions: manifest.revisions,
      files: manifest.files.length,
      bytes: verifiedBytes,
      mode_fixed: modeFixed,
      sha256: await sha256Archive(archive),
      installed,
      kept,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Human-facing description of the choice, used by the browser phase output. */
export function chromiumSourceLabel(source) {
  if (source === "offline_bundle") return "可选离线包";
  if (source === "download") return "联网下载";
  if (source === "cache") return "本机已具备";
  return "未确定";
}
