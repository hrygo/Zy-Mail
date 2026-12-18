#!/usr/bin/env node
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { CHANNEL_PACKAGE, MAX_CHANNEL_PACKAGE_BYTES } from "../src/release/channel-manifest.js";
import { ONLINE_RELEASE_INDEX_NAME } from "../src/release/online-index.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "../src/update/archive.js";
import { MAX_INDEX_PACKAGE_BYTES, measureUpdateArtifact, readChannelManifestPackage, readReleaseIndexPackage } from "../src/update/bundle.js";
import { launcherRevision, readLauncherOriginals } from "./lib/release-launcher-location.js";
import { environmentSnapshot, readReleaseJson, releaseError, sha256 } from "./lib/private-release-receipts.js";
import { readCandidateAuthorization } from "./lib/release-candidate-authorization.js";
import { RELEASE_PACKAGES } from "./lib/release-registry.js";
import { readReleaseEnvironment } from "./release-update-profile.js";
import { readNpmTarball } from "./build-offline-bundle.mjs";
import { MAX_DSH_PLUGIN_PACKAGE_BYTES, onlineArtifactPaths, verifyDshPluginPackage } from "./verify-online-release.js";

const archiveRoles = ["applicationPath", "macosLinuxPath", "windowsPath", "dshPluginPath", "indexPath"];
const maxBytes = (name) => name === ONLINE_RELEASE_INDEX_NAME ? MAX_INDEX_PACKAGE_BYTES
  : name === CHANNEL_PACKAGE ? MAX_CHANNEL_PACKAGE_BYTES
    : name === "dsh-coremail" ? MAX_DSH_PLUGIN_PACKAGE_BYTES : MAX_UPDATE_ARCHIVE_BYTES;

function sameFile(original, current) {
  return current.isFile() && original.dev === current.dev && original.ino === current.ino
    && original.size === current.size && original.mtimeNs === current.mtimeNs && original.ctimeNs === current.ctimeNs;
}

async function sealedArchive(fact, path) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size !== BigInt(fact.bytes)) throw releaseError("RELEASE_ACCEPTANCE_ARCHIVE_CHANGED");
  const measured = await measureUpdateArtifact(path, { maxBytes: maxBytes(fact.name) });
  if (measured.sha256 !== fact.sha256 || !sameFile(before, await lstat(path, { bigint: true }))) {
    throw releaseError("RELEASE_ACCEPTANCE_ARCHIVE_CHANGED");
  }
  return { ...fact, path, before };
}

function npmMetadata(record) {
  const manifests = readNpmTarball(record.path).filter(({ name }) => name === "package.json");
  if (manifests.length !== 1) throw releaseError("RELEASE_ACCEPTANCE_PACKAGE_INVALID");
  const manifest = JSON.parse(manifests[0].content.toString("utf8"));
  if (manifest.name !== record.name || manifest.version !== record.version) {
    throw releaseError("RELEASE_ACCEPTANCE_PACKAGE_INVALID");
  }
  return Object.fromEntries([
    "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta",
    "bin", "engines", "os", "cpu", "libc", "description", "keywords", "dsh", "homepage", "license",
  ].filter((field) => Object.hasOwn(manifest, field)).map((field) => [field, manifest[field]]));
}

function trustedDependencyMirror(value) {
  if (!value) return null;
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || /[%\\\s]/u.test(value) || !/^\/[A-Za-z0-9._~/-]*$/u.test(url.pathname)) {
    throw releaseError("RELEASE_ACCEPTANCE_DEPENDENCY_MIRROR_INVALID");
  }
  return url.href.replace(/\/*$/u, "/");
}

export async function openAcceptanceRegistry({ directory, environment, tls, port = 0, preserveEndpoint = false, dependencyRegistry, now = Date.now }) {
  const receipt = await readReleaseJson(join(directory, "accepted-inputs.json"));
  const { version, channel_manifest: channelManifest } = receipt;
  const job = { ...receipt, channel: environment.channel, index_tag: environment.indexTag };
  if (job.schema_version !== 1 || job.purpose !== "isolated-acceptance"
    || job.environment_fingerprint !== sha256(JSON.stringify(environmentSnapshot(environment, job.launcher_revision)))
    || launcherRevision(await readLauncherOriginals(join(directory, "launchers"))) !== job.launcher_revision
    || Boolean(environment.httpTrust) !== Boolean(channelManifest) || Boolean(tls) === Boolean(channelManifest)) {
    throw releaseError("RELEASE_ACCEPTANCE_INPUT_MISMATCH");
  }
  const authorize = () => readCandidateAuthorization({ directory, job, environment, exported: true, now: now() });
  await authorize();
  const dependencyMirror = trustedDependencyMirror(dependencyRegistry);
  if (dependencyMirror && dependencyMirror === environment.readUrl && preserveEndpoint) {
    throw releaseError("RELEASE_ACCEPTANCE_DEPENDENCY_MIRROR_INVALID");
  }
  const paths = onlineArtifactPaths(directory, version);
  const records = new Map();
  for (const [index, name] of RELEASE_PACKAGES.entries()) {
    const fact = job.artifacts[index];
    if (fact.version !== version) throw releaseError("RELEASE_ACCEPTANCE_INPUT_MISMATCH");
    records.set(name, await sealedArchive(fact, paths[archiveRoles[index]]));
  }
  const scratch = await mkdtemp(join(tmpdir(), "zymail-acceptance-registry-"));
  try {
    const signed = await readReleaseIndexPackage({
      packagePath: paths.indexPath, stagingDir: scratch, expectedVersion: version,
      trustedKeys: { [environment.keyId]: environment.publicKey }, channel: environment.channel,
    });
    if (signed.indexSha256 !== job.index_sha256 || signed.index.source_revision !== job.source_revision
      || Object.values(signed.index.artifacts).some((artifact) => !records.has(artifact.name)
        || records.get(artifact.name).sha256 !== artifact.sha256 || records.get(artifact.name).bytes !== artifact.bytes)) {
      throw releaseError("RELEASE_ACCEPTANCE_INDEX_MISMATCH");
    }
    await verifyDshPluginPackage({ pluginPath: paths.dshPluginPath, expectedVersion: version });
    for (const name of ["zymail", "dsh-coremail"]) {
      const record = records.get(name);
      record.manifest = npmMetadata(record);
      if (!sameFile(record.before, await lstat(record.path, { bigint: true }))) throw releaseError("RELEASE_ACCEPTANCE_ARCHIVE_CHANGED");
    }
    if (channelManifest) {
      const file = join(directory, "zymail-release-channel-" + channelManifest.version + ".tgz");
      records.set(CHANNEL_PACKAGE, await sealedArchive(channelManifest, file));
      const http = environment.httpTrust;
      const { manifest } = await readChannelManifestPackage({
        packagePath: file, stagingDir: scratch, expectedVersion: channelManifest.version,
        trustedKeys: { [http.keyId]: http.publicKey },
      });
      const { before, path, ...indexArchive } = records.get(ONLINE_RELEASE_INDEX_NAME);
      if (!isDeepStrictEqual(manifest.index, indexArchive) || manifest.sequence !== channelManifest.sequence
        || manifest.expires_at !== channelManifest.expires_at || manifest.profile_id !== http.profileId
        || manifest.trust_epoch !== http.epoch || manifest.index_tag !== environment.indexTag) {
        throw releaseError("RELEASE_ACCEPTANCE_CHANNEL_MISMATCH");
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const original = preserveEndpoint ? new URL(environment.readUrl) : null;
  const prefix = original?.pathname ?? "/npm/";
  let origin = original?.origin;
  const archiveName = (record) => record.version + ".tgz";
  function metadata(record) {
    return { name: record.name, version: record.version, ...record.manifest,
      dist: { tarball: origin + prefix + encodeURIComponent(record.name) + "/-/" + archiveName(record),
        integrity: "sha256-" + Buffer.from(record.sha256, "hex").toString("base64") } };
  }
  const serve = async (request, response) => {
    const route = request.url;
    if (!["GET", "HEAD"].includes(request.method) || request.headers.authorization || request.headers.cookie
      || original && request.headers.host !== original.host
      || !route?.startsWith(prefix) || /[?#\\]/u.test(route)) return response.writeHead(403).end();
    try { await authorize(); }
    catch { return response.writeHead(403).end(); }
    const tags = route.startsWith(prefix + "-/package/");
    const segments = route.slice(prefix.length + (tags ? 10 : 0)).split("/");
    const [encoded, selected, filename] = segments;
    let name;
    try { name = decodeURIComponent(encoded); }
    catch { return response.writeHead(404).end(); }
    const record = records.get(name);
    if (!record && dependencyMirror && name !== CHANNEL_PACKAGE && !tags && segments.length === 1
      && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) {
      return response.writeHead(307, { location: dependencyMirror + encodeURIComponent(name), "cache-control": "no-store" }).end();
    }
    if (!record) return response.writeHead(404).end();
    const tarball = !tags && segments.length === 3 && selected === "-" && filename === archiveName(record);
    if (!tarball && (segments.length > 2 || (tags ? selected !== "dist-tags" : selected !== undefined && selected !== record.version))) {
      return response.writeHead(404).end();
    }
    if (!sameFile(record.before, await lstat(record.path, { bigint: true }))) {
      return response.writeHead(403).end();
    }
    if (tarball) {
      const file = await open(record.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        if (!sameFile(record.before, await file.stat({ bigint: true }))) return response.writeHead(403).end();
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": record.bytes, "cache-control": "no-store" });
        if (request.method === "HEAD") return response.end();
        await pipeline(file.createReadStream({ autoClose: false }), response);
      } finally {
        await file.close();
      }
      return;
    }
    const pointers = !channelManifest || name === CHANNEL_PACKAGE ? { [environment.indexTag]: record.version } : {};
    if (!channelManifest && (name === "dsh-coremail" || name === "zymail")) pointers.latest = record.version;
    const value = tags ? pointers : selected ? metadata(record) : {
      name, "dist-tags": pointers, versions: { [record.version]: metadata(record) },
    };
    const body = JSON.stringify(value);
    return response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body),
      "cache-control": "no-store" }).end(request.method === "HEAD" ? undefined : body);
  };
  const handler = (request, response) => serve(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else response.writeHead(403).end();
  });
  const server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
  await new Promise((settled, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", settled);
  });
  const bind = `${tls ? "https" : "http"}://127.0.0.1:${server.address().port}`;
  origin ??= bind;
  return { url: origin + prefix, ...(original && { listen_url: bind + prefix }), version, server };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      directory: { type: "string" }, "env-file": { type: "string" },
      "tls-cert": { type: "string" }, "tls-key": { type: "string" }, port: { type: "string" },
      "preserve-endpoint": { type: "boolean" }, "dependency-registry": { type: "string" },
    } });
    const port = Number(values.port ?? 0);
    if (!values.directory || !values["env-file"] || Boolean(values["tls-cert"]) !== Boolean(values["tls-key"])
      || !Number.isInteger(port) || port < 0 || port > 65535) throw releaseError("RELEASE_ACCEPTANCE_OPTIONS_INVALID");
    const environment = readReleaseEnvironment({ envFile: values["env-file"] });
    const tls = values["tls-cert"] ? { cert: await readFile(values["tls-cert"]), key: await readFile(values["tls-key"]) } : null;
    const { server, ...address } = await openAcceptanceRegistry({
      directory: resolve(values.directory), environment, tls, port, preserveEndpoint: values["preserve-endpoint"],
      dependencyRegistry: values["dependency-registry"],
    });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
    process.stdout.write(JSON.stringify({ status: "ready", ...address }) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stdout.write(JSON.stringify({ status: "failed", code: error.code ?? "RELEASE_ACCEPTANCE_FAILED" }) + "\n");
  }
}
