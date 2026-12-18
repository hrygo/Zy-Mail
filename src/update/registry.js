import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect as tlsConnect } from "node:tls";
import { providerFor } from "../platform/credentials/index.js";
import {
  CHANNEL_PACKAGE, MAX_CHANNEL_PACKAGE_BYTES, REGISTRY_TRANSPORT_HTTPS, REGISTRY_TRANSPORT_MANAGED_HTTP,
  isUpdateChannelTag,
} from "../release/channel-manifest.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../release/online-index.js";
import { parseStableVersion } from "../upgrade/policy.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "./archive.js";
import { MAX_INDEX_PACKAGE_BYTES } from "./bundle.js";
import { hasManagedHttpPolicy } from "./config.js";

const PACKAGE_NAMES = new Set([ONLINE_RELEASE_INDEX_NAME, ...Object.values(ONLINE_RELEASE_ARTIFACT_NAMES), "dsh-coremail"]);
const HTTP_AGENT = new HttpAgent({ keepAlive: false });
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const INDEX_TIMEOUT_MS = 30_000;
const ARTIFACT_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PACKUMENT_ACCEPT = "application/vnd.npm.install-v1+json, application/json;q=0.8";
const GZIP_HEADER = Buffer.from([0x1f, 0x8b, 0x08]);
const DOWNLOAD_PROGRESS_INTERVAL_MS = 250;

class RegistryError extends Error {
  constructor(code, statusCode) {
    super(`UPDATE_REGISTRY_${code}`);
    this.code = this.message;
    if (Number.isInteger(statusCode)) this.statusCode = statusCode;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStableVersion(value) {
  if (typeof value !== "string" || value.length > 50) return false;
  try {
    parseStableVersion(value);
    return true;
  } catch {
    return false;
  }
}

function parseUrl(value, base) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\\?#\x00-\x1f\x7f]/u.test(value)) return null;
  return URL.parse(value, base);
}

function decodedPath(path) {
  return path.replace(/%2f/gi, "/").replace(/%40/gi, "@");
}

function isSafePath(path, allowTrailingSlash = false) {
  // npm escapes the slash in scoped packument names. Decode only these two
  // symbols and reject separators or dot components introduced by decoding.
  const decoded = decodedPath(path);
  const segments = decoded.slice(1).split("/");
  if (allowTrailingSlash && segments.at(-1) === "") segments.pop();
  return decoded.startsWith("/") && segments.every((part) => /^[a-z0-9@._~-]+$/i.test(part) && part !== "." && part !== "..");
}

function registryTarget(value, registryUrl, base, managedResource) {
  const url = parseUrl(value, base ?? (managedResource ? registryUrl : undefined));
  if (!url || url.protocol !== registryUrl.protocol || url.origin !== registryUrl.origin || url.username || url.password
    || url.pathname === registryUrl.pathname || !url.pathname.startsWith(registryUrl.pathname)
    || !isSafePath(url.pathname)) {
    throw new RegistryError("INVALID_URL");
  }
  if (managedResource) {
    // Validate raw components too: the URL constructor normalizes literal
    // and escaped dot segments before the origin/prefix check above.
    const authority = /^(?:https?:)?\/\/[^/]+/iu.exec(value)?.[0] ?? "";
    const path = value.slice(authority.length);
    const relativePath = decodedPath(url.pathname.slice(registryUrl.pathname.length));
    const { name, archive } = managedResource;
    if (authority.includes("@") || !isSafePath(path.startsWith("/") ? path : "/" + path)
      || (archive ? !relativePath.startsWith(name + "/") : relativePath !== name)) {
      throw new RegistryError("INVALID_URL");
    }
  }
  return url;
}

function parseRegistryConfig(config) {
  const registryUrl = parseUrl(config?.registryUrl);
  const transport = config?.registryTransport ?? REGISTRY_TRANSPORT_HTTPS;
  const managedHttp = transport === REGISTRY_TRANSPORT_MANAGED_HTTP;
  if ((managedHttp && !hasManagedHttpPolicy(config)) || (!managedHttp && transport !== REGISTRY_TRANSPORT_HTTPS)) {
    throw new RegistryError("INVALID_INPUT");
  }
  if (!registryUrl || registryUrl.protocol !== (managedHttp ? "http:" : "https:") || registryUrl.href !== config.registryUrl
    || registryUrl.username || registryUrl.password || !registryUrl.pathname.endsWith("/")
    || registryUrl.pathname.includes("%") || !isSafePath(registryUrl.pathname, true)
    || !isUpdateChannelTag(config.channel, config.indexTag)) {
    throw new RegistryError("INVALID_INPUT");
  }
  const proxy = config.proxy == null ? null : parseUrl(config.proxy);
  if (config.proxy != null && (!proxy || !["http:", "https:"].includes(proxy.protocol)
    || proxy.username || proxy.password || proxy.pathname !== "/")) {
    throw new RegistryError("INVALID_INPUT");
  }
  if (config.caFile != null && (typeof config.caFile !== "string" || !isAbsolute(config.caFile))) {
    throw new RegistryError("CA_INVALID");
  }
  return { registryUrl, proxy, managedHttp };
}

function connectProxy(url, proxy, { ca, signal }) {
  const request = proxy.protocol === "https:" ? httpsRequest : httpRequest;
  const authority = `${url.hostname}:${url.port || 443}`;
  return new Promise((resolve, reject) => {
    // The CONNECT request contains only the registry authority. Its bearer
    // header is written later, inside the certificate-verified TLS tunnel.
    const req = request(proxy, {
      method: "CONNECT", path: authority, headers: { Host: authority },
      agent: false, rejectUnauthorized: true, ca, signal,
    });
    req.once("connect", (response, socket, head) => {
      if (response.statusCode === 200 && head.length === 0) {
        resolve(socket);
        return;
      }
      socket.destroy();
      reject(new RegistryError("PROXY_ERROR", response.statusCode));
    });
    req.once("error", () => reject(new RegistryError("PROXY_ERROR")));
    req.end();
  });
}

async function requestHttps(url, { headers, ca, proxy, signal }) {
  const tunnel = proxy ? await connectProxy(url, proxy, { ca, signal }) : null;
  try {
    signal.throwIfAborted();
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const transport = tunnel ? {
      createConnection: () => tlsConnect({
        socket: tunnel, host, servername: isIP(host) ? undefined : host, rejectUnauthorized: true, ca,
      }),
    } : { agent: false };
    return await new Promise((resolve, reject) => {
      const req = httpsRequest(url, { ...transport, headers, ca, rejectUnauthorized: true, signal }, resolve);
      req.once("error", reject);
      req.end();
    });
  } catch (error) {
    tunnel?.destroy();
    throw error;
  }
}

function requestAnonymousHttp(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET", headers, signal, agent: HTTP_AGENT }, resolve);
    req.once("error", reject);
    req.end();
  });
}

function headerBytes(response, maxBytes, expectedBytes) {
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && encoding !== "identity") throw new RegistryError("INVALID_ENCODING");
  const value = response.headers["content-length"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new RegistryError("SIZE_MISMATCH");
  const length = Number(value);
  if (!Number.isSafeInteger(length) || length > maxBytes) throw new RegistryError("TOO_LARGE");
  if (expectedBytes !== undefined && expectedBytes !== length) throw new RegistryError("SIZE_MISMATCH");
  return length;
}

function checkLength(bytes, declared, expected = declared) {
  if (bytes === 0 || (declared !== undefined && bytes !== declared) || (expected !== undefined && bytes !== expected)) {
    throw new RegistryError("SIZE_MISMATCH");
  }
}

async function readPackument(response, name) {
  const declared = headerBytes(response, MAX_METADATA_BYTES);
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_METADATA_BYTES) throw new RegistryError("TOO_LARGE");
    chunks.push(chunk);
  }
  checkLength(bytes, declared);
  let document;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new RegistryError("INVALID_METADATA");
  }
  if (!isRecord(document) || document.name !== name || !isRecord(document.versions)) {
    throw new RegistryError("INVALID_METADATA");
  }
  if (document.time?.unpublished) throw new RegistryError("NOT_FOUND");
  return document;
}

function getManifest(document, name, version) {
  if (!Object.hasOwn(document.versions, version)) throw new RegistryError("NOT_FOUND");
  const manifest = document.versions[version];
  if (!isRecord(manifest) || manifest.name !== name || manifest.version !== version) {
    throw new RegistryError("INVALID_METADATA");
  }
  return manifest;
}

function validateDestination(destination, maxBytes) {
  if (typeof destination !== "string" || !isAbsolute(destination) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RegistryError("INVALID_INPUT");
  }
}

function validateDownload(input, managedHttp) {
  const { name, version, destination, maxBytes, expectedBytes, sha256 } = input ?? {};
  validateDestination(destination, maxBytes);
  if (!PACKAGE_NAMES.has(name) || !isStableVersion(version)) {
    throw new RegistryError("INVALID_INPUT");
  }
  if (managedHttp && maxBytes > (name === ONLINE_RELEASE_INDEX_NAME ? MAX_INDEX_PACKAGE_BYTES : MAX_UPDATE_ARCHIVE_BYTES)) {
    throw new RegistryError("INVALID_INPUT");
  }
  if (!managedHttp && name === ONLINE_RELEASE_INDEX_NAME && expectedBytes === undefined && sha256 === undefined) return;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maxBytes
    || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new RegistryError("INVALID_INPUT");
  }
}

async function writeDownload(response, { destination, maxBytes, expectedBytes, sha256, signal, onProgress }) {
  const declared = headerBytes(response, maxBytes, expectedBytes);
  const totalBytes = expectedBytes ?? declared;
  const hash = createHash("sha256");
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  let lastReportedBytes;
  let lastReportAt = 0;
  function reportProgress(force = false) {
    if (!onProgress || bytes === lastReportedBytes) return;
    const now = performance.now();
    if (!force && (bytes === totalBytes || now - lastReportAt < DOWNLOAD_PROGRESS_INTERVAL_MS)) return;
    lastReportedBytes = bytes;
    lastReportAt = now;
    try {
      onProgress({ receivedBytes: bytes, ...(totalBytes !== undefined && { totalBytes }) });
    } catch {
      // Progress is advisory and must not interrupt the validated write.
    }
  }
  const validate = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(new RegistryError("TOO_LARGE"));
      if (bytes > (totalBytes ?? maxBytes)) return callback(new RegistryError("SIZE_MISMATCH"));
      if (prefix.length < GZIP_HEADER.length) {
        prefix = Buffer.concat([prefix, chunk.subarray(0, GZIP_HEADER.length - prefix.length)]);
        if (prefix.length === GZIP_HEADER.length && !prefix.equals(GZIP_HEADER)) {
          return callback(new RegistryError("INVALID_ARCHIVE"));
        }
      }
      hash.update(chunk);
      reportProgress();
      callback(null, chunk);
    },
  });

  let tempDirectory;
  try {
    tempDirectory = await mkdtemp(join(dirname(destination), ".zymail-download-"));
    const partial = join(tempDirectory, "package.tgz");
    reportProgress(true);
    await pipeline(response, validate, createWriteStream(partial, { flags: "wx", mode: 0o600 }), { signal });
    checkLength(bytes, declared, expectedBytes);
    if (!prefix.equals(GZIP_HEADER)) throw new RegistryError("INVALID_ARCHIVE");
    const actual = hash.digest("hex");
    if (sha256 !== undefined && sha256 !== actual) throw new RegistryError("DIGEST_MISMATCH");
    signal.throwIfAborted();
    await rename(partial, destination);
    reportProgress(true);
    return { path: destination, bytes, sha256: actual };
  } catch (error) {
    if (error instanceof RegistryError || ["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"].includes(error?.code)) throw error;
    throw new RegistryError("WRITE_FAILED");
  } finally {
    if (tempDirectory) {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => { throw new RegistryError("WRITE_FAILED"); });
    }
  }
}

async function runOperation(signal, timeoutMs, operation) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    combined.throwIfAborted();
    return await operation(combined);
  } catch (error) {
    if (signal?.aborted) throw new RegistryError("ABORTED");
    if (deadline.aborted) throw new RegistryError("TIMEOUT");
    if (error instanceof RegistryError) throw error;
    throw new RegistryError("NETWORK");
  }
}

const readCredential = (reference) => providerFor()?.getPassword(reference);

function credentialAuthorization(value, account) {
  if (typeof value !== "string" || value.length > 8192) throw new RegistryError("AUTH_REQUIRED");
  if (/^[a-z0-9._~+/-]+=*$/i.test(value)) return `Bearer ${value}`;

  // Device enrollment can store the matching account and password for a
  // registry that supports Basic authentication over its verified TLS endpoint.
  const prefix = `${account}:`;
  if (!value.startsWith(prefix) || value.length === prefix.length || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RegistryError("AUTH_REQUIRED");
  }
  return "Basic " + Buffer.from(value, "utf8").toString("base64");
}

/** Fetches approved package metadata and raw archives via the npm registry protocol. */
export function createUpdateRegistry({ config, getCredential = readCredential, request }) {
  const { registryUrl, proxy, managedHttp } = parseRegistryConfig(config);
  const { indexTag, caFile, credential } = config;
  const requestResource = request ?? (managedHttp ? requestAnonymousHttp : requestHttps);

  async function connectionOptions(signal) {
    if (managedHttp) return { signal };
    const ca = caFile == null ? undefined : await readFile(caFile, { signal }).catch(() => {
      throw new RegistryError("CA_INVALID");
    });
    let authorization;
    if (credential != null) {
      let value;
      try {
        value = await getCredential({ service: credential.service, account: credential.account });
      } catch {
        throw new RegistryError("AUTH_REQUIRED");
      }
      authorization = credentialAuthorization(value, credential.account);
    }
    return { ca, proxy, signal, authorization };
  }

  async function fetchResource(value, resource, requestHeaders, options, consume) {
    const scope = managedHttp ? resource : undefined;
    let url = registryTarget(value, registryUrl, undefined, scope);
    const { authorization, ...connection } = options;
    const headers = { ...requestHeaders, "accept-encoding": "identity" };
    if (authorization) headers.authorization = authorization;
    for (let redirects = 0; ; redirects += 1) {
      connection.signal.throwIfAborted();
      const response = await requestResource(url, { ...connection, headers });
      try {
        const status = response.statusCode;
        if (status === 200) return await consume(response);
        if (REDIRECT_STATUSES.has(status)) {
          if (redirects >= MAX_REDIRECTS) throw new RegistryError("REDIRECT_LIMIT");
          url = registryTarget(response.headers.location, registryUrl, url, scope);
          continue;
        }
        if (status === 401 || status === 403) throw new RegistryError("AUTH_REQUIRED", status);
        if (status === 404) throw new RegistryError("NOT_FOUND", status);
        if (status === 429 || status >= 500) throw new RegistryError("UNAVAILABLE", status);
        throw new RegistryError("HTTP_ERROR", status);
      } finally {
        response.destroy();
      }
    }
  }

  function loadPackument(name, options) {
    const packagePath = new URL(name.replace("/", "%2f"), registryUrl);
    return fetchResource(packagePath.href, { name }, { accept: PACKUMENT_ACCEPT, "cache-control": "no-cache" }, options,
      (response) => readPackument(response, name));
  }

  async function loadTaggedManifest(name, options) {
    const document = await loadPackument(name, options);
    const tags = document["dist-tags"];
    if (!isRecord(tags)) throw new RegistryError("INVALID_METADATA");
    if (!Object.hasOwn(tags, indexTag)) throw new RegistryError("NOT_FOUND");
    const version = tags[indexTag];
    if (!isStableVersion(version)) throw new RegistryError("INVALID_METADATA");
    return getManifest(document, name, version);
  }

  function downloadManifest(manifest, options, input) {
    if (!isRecord(manifest.dist) || typeof manifest.dist.tarball !== "string") {
      throw new RegistryError("INVALID_METADATA");
    }
    return fetchResource(manifest.dist.tarball, { name: manifest.name, archive: true }, { accept: "application/octet-stream" }, options,
      (response) => writeDownload(response, { ...input, signal: options.signal }));
  }

  return {
    resolveIndexVersion({ signal } = {}) {
      return runOperation(signal, INDEX_TIMEOUT_MS, async (operationSignal) => {
        if (managedHttp) throw new RegistryError("INVALID_INPUT");
        const manifest = await loadTaggedManifest(ONLINE_RELEASE_INDEX_NAME, await connectionOptions(operationSignal));
        return manifest.version;
      });
    },
    async downloadIndex({ destination, maxBytes, signal, onProgress }) {
      validateDestination(destination, maxBytes);
      return runOperation(signal, INDEX_TIMEOUT_MS, async (operationSignal) => {
        if (managedHttp) throw new RegistryError("INVALID_INPUT");
        const options = await connectionOptions(operationSignal);
        const manifest = await loadTaggedManifest(ONLINE_RELEASE_INDEX_NAME, options);
        await downloadManifest(manifest, options, { destination, maxBytes, onProgress });
        return manifest.version;
      });
    },
    async downloadChannel({ destination, maxBytes = MAX_CHANNEL_PACKAGE_BYTES, signal }) {
      validateDestination(destination, maxBytes);
      return runOperation(signal, INDEX_TIMEOUT_MS, async (operationSignal) => {
        if (!managedHttp || maxBytes > MAX_CHANNEL_PACKAGE_BYTES) throw new RegistryError("INVALID_INPUT");
        const options = await connectionOptions(operationSignal);
        const manifest = await loadTaggedManifest(CHANNEL_PACKAGE, options);
        await downloadManifest(manifest, options, { destination, maxBytes });
        return manifest.version;
      });
    },
    async downloadPackage(input) {
      validateDownload(input, managedHttp);
      const { name, version, signal } = input;
      const timeout = name === ONLINE_RELEASE_INDEX_NAME ? INDEX_TIMEOUT_MS : ARTIFACT_TIMEOUT_MS;
      return runOperation(signal, timeout, async (operationSignal) => {
        const options = await connectionOptions(operationSignal);
        const document = await loadPackument(name, options);
        return downloadManifest(getManifest(document, name, version), options, input);
      });
    },
  };
}
