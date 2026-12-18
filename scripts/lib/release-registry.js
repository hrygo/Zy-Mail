import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../../src/release/online-index.js";
import { parseStableVersion } from "../../src/upgrade/policy.js";

export const RELEASE_PACKAGES = Object.freeze([
  ONLINE_RELEASE_ARTIFACT_NAMES.application, ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux,
  ONLINE_RELEASE_ARTIFACT_NAMES.windows, "dsh-coremail", ONLINE_RELEASE_INDEX_NAME,
]);
const approvedPackages = new Set([...RELEASE_PACKAGES, "@zymail-release/channel"]);
const MAX_METADATA_BYTES = 1024 * 1024;
const run = promisify(execFile);
const fail = (code, status) => Object.assign(new Error(code), { code, ...(status !== undefined && { status }) });

function namePath(name) {
  if (!approvedPackages.has(name)) throw fail("RELEASE_REGISTRY_PACKAGE_INVALID");
  return name.replace("/", "%2f");
}

function checkTag(tag) {
  if (!["candidate", "dev", "pilot", "stable", "latest"].includes(tag)) throw fail("RELEASE_REGISTRY_TAG_INVALID");
}

function registryTarget(value, registry) {
  const url = URL.parse(value, registry);
  if (!url || url.origin !== registry.origin || !url.pathname.startsWith(registry.pathname)
    || url.username || url.password || url.search || url.hash
    || /[\\\s]|%(?!2[fF]|40)/u.test(value)) throw fail("RELEASE_REGISTRY_URL_UNTRUSTED");
  return url;
}

async function responseFor(url, { ca, auth, signal }) {
  const request = url.protocol === "https:" ? requestHttps : requestHttp;
  return new Promise((resolve, reject) => {
    const headers = { "accept-encoding": "identity", "cache-control": "no-cache" };
    if (auth) headers.authorization = auth.scheme + " " + auth.value;
    const req = request(url, { headers, signal, agent: false, ca, rejectUnauthorized: true }, resolve);
    req.once("error", reject);
    req.end();
  });
}

function sizeGuard(response, limit, exact) {
  const size = response.headers["content-length"];
  if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
    throw fail("RELEASE_REGISTRY_ENCODING_INVALID");
  }
  if (size === undefined) return;
  const bytes = Number(size);
  if (!/^\d+$/u.test(size) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit
    || (exact !== undefined && bytes !== exact)) throw fail("RELEASE_REGISTRY_SIZE_INVALID");
}

async function metadata(response) {
  sizeGuard(response, MAX_METADATA_BYTES);
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > MAX_METADATA_BYTES) throw fail("RELEASE_REGISTRY_SIZE_INVALID");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw fail("RELEASE_REGISTRY_METADATA_INVALID");
  }
}

function npmCommand(args, options) {
  if (process.platform === "win32") {
    // Invoke npm's JavaScript entry, not a .cmd shim through a shell.
    const script = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return run(process.execPath, [script, ...args], options);
  }
  return run("npm", args, options);
}

export async function openReleaseRegistry({ url, ca, auth, npm = npmCommand } = {}) {
  const registry = URL.parse(url);
  if (!registry || !["http:", "https:"].includes(registry.protocol) || !registry.pathname.endsWith("/")
    || registry.username || registry.password || registry.hash || registry.search) throw fail("RELEASE_REGISTRY_URL_UNTRUSTED");
  if (auth && (!["Basic", "Bearer"].includes(auth.scheme) || !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/u.test(auth.value))) {
    throw fail("RELEASE_REGISTRY_AUTH_INVALID");
  }
  const cwd = await mkdtemp(join(tmpdir(), "zymail-release-npm-"));
  const userConfig = join(cwd, "user.npmrc");
  const globalConfig = join(cwd, "global.npmrc");
  const caPath = join(cwd, "registry-ca.pem");
  const close = () => rm(cwd, { recursive: true, force: true });
  try {
    const credential = auth ? "//" + registry.host + registry.pathname
      + (auth.scheme === "Basic" ? ":_auth=" : ":_authToken=") + "${ZYMAIL_RELEASE_JOB_AUTH}\n" : "";
    await writeFile(userConfig, "@zymail-release:registry=" + registry.href + "\n" + credential, { mode: 0o600, flag: "wx" });
    await writeFile(globalConfig, "", { mode: 0o600, flag: "wx" });
    if (ca) await writeFile(caPath, ca, { mode: 0o600, flag: "wx" });
  } catch (error) {
    await close();
    throw error;
  }
  async function invocation(args) {
    const systemEnv = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"].includes(key.toUpperCase())));
    try {
      await npm([...args, "--registry", registry.href, "--userconfig", userConfig, "--globalconfig", globalConfig,
        "--cache", join(cwd, "cache"), "--ignore-scripts", "--strict-ssl=true", "--fetch-retries=0",
        "--fetch-timeout=300000", "--logs-max=0", "--loglevel=silent", "--no-update-notifier",
        ...(ca ? ["--cafile", caPath] : [])], {
        cwd, timeout: 315_000, maxBuffer: 64 * 1024, windowsHide: true,
        env: { ...systemEnv, HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
          TMPDIR: cwd, TEMP: cwd, TMP: cwd, ...(auth && { ZYMAIL_RELEASE_JOB_AUTH: auth.value }) },
      });
    } catch {
      throw fail("RELEASE_REGISTRY_WRITE_UNCONFIRMED");
    }
  }
  async function read(value, consume, timeout = 30_000) {
    const abort = AbortSignal.timeout(timeout);
    let url = registryTarget(value, registry);
    for (let redirects = 0; redirects < 4; redirects++) {
      const response = await responseFor(url, { ca, auth, signal: abort }).catch(() => {
        throw fail("RELEASE_REGISTRY_UNAVAILABLE");
      });
      try {
        if (response.statusCode === 200) return await consume(response);
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && typeof response.headers.location === "string") {
          url = registryTarget(new URL(response.headers.location, url).href, registry);
          continue;
        }
        throw fail(response.statusCode === 404 ? "RELEASE_REGISTRY_MISSING" :
          response.statusCode === 401 || response.statusCode === 403 ? "RELEASE_REGISTRY_AUTH_REQUIRED" :
            "RELEASE_REGISTRY_HTTP_ERROR", response.statusCode);
      } finally {
        response.destroy();
      }
    }
    throw fail("RELEASE_REGISTRY_REDIRECT_LIMIT");
  }
  return {
    close,
    async readTag(name, tag) {
      checkTag(tag);
      const document = await read("-/package/" + namePath(name) + "/dist-tags", metadata).catch((error) => {
        if (error.code === "RELEASE_REGISTRY_MISSING") return {};
        throw error;
      });
      const version = Object.hasOwn(document, tag) ? document[tag] : null;
      if (version !== null) parseStableVersion(version);
      return version;
    },
    async readExact({ name, version, dest, maxBytes, expectedBytes, sha256 }) {
      parseStableVersion(version);
      if (!isAbsolute(dest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fail("RELEASE_REGISTRY_INPUT_INVALID");
      const manifest = await read(namePath(name) + "/" + version, metadata).catch((error) => {
        if (error.code === "RELEASE_REGISTRY_MISSING") throw fail("RELEASE_REGISTRY_VERSION_MISSING", 404);
        throw error;
      });
      if (manifest.name !== name || manifest.version !== version || typeof manifest.dist?.tarball !== "string") {
        throw fail("RELEASE_REGISTRY_METADATA_INVALID");
      }
      return read(manifest.dist.tarball, async (response) => {
        sizeGuard(response, maxBytes, expectedBytes);
        const hash = createHash("sha256");
        let bytes = 0;
        let created = false;
        const measure = new Transform({ transform(chunk, encoding, next) {
          bytes += chunk.length;
          if (bytes > maxBytes) return next(fail("RELEASE_REGISTRY_SIZE_INVALID"));
          hash.update(chunk);
          next(null, chunk);
        } });
        const target = createWriteStream(dest, { flags: "wx", mode: 0o600 });
        target.once("open", () => { created = true; });
        try {
          await pipeline(response, measure, target);
          const digest = hash.digest("hex");
          if (bytes === 0 || (expectedBytes !== undefined && bytes !== expectedBytes) || (sha256 && sha256 !== digest)) {
            throw fail("RELEASE_REGISTRY_ARTIFACT_CONFLICT");
          }
          return { bytes, sha256: digest };
        } catch (error) {
          if (created) await rm(dest, { force: true });
          throw error;
        }
      }, 300_000);
    },
    async publish(path) {
      if (!isAbsolute(path) || !(await lstat(path)).isFile()) throw fail("RELEASE_REGISTRY_INPUT_INVALID");
      await invocation(["publish", path, "--tag=candidate", "--provenance=false"]);
    },
    async setTag(name, tag, version) {
      namePath(name);
      checkTag(tag);
      if (version === null) return invocation(["dist-tag", "rm", name, tag]);
      parseStableVersion(version);
      await invocation(["dist-tag", "add", name + "@" + version, tag]);
    },
  };
}
