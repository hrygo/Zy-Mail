#!/usr/bin/env node
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:https";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../../../../src/release/online-index.js";

const PACKAGE_PREFIXES = new Map([
  [ONLINE_RELEASE_ARTIFACT_NAMES.application, "zymail"],
  [ONLINE_RELEASE_INDEX_NAME, "zymail-release-index"],
  [ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux, "zymail-release-install-unix"],
  [ONLINE_RELEASE_ARTIFACT_NAMES.windows, "zymail-release-install-windows"],
  ["dsh-coremail", "dsh-coremail"],
]);

const BROWSER_PATH = /^\/browser\/builds\/(?:chromium|chromium-headless-shell|ffmpeg|winldd)\/[^/]+\/([A-Za-z0-9._-]+\.zip)$/u;

function parseMappings(entries, label) {
  const map = new Map();
  for (const item of entries) {
    const eq = item.indexOf("=");
    const key = item.slice(0, eq);
    if (eq <= 0 || eq === item.length - 1 || map.has(key)) throw new Error(`Invalid ${label} entry`);
    map.set(key, resolve(item.slice(eq + 1)));
  }
  return map;
}

function sendJson(response, value, statusCode = 200) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  }).end(body);
}

async function sendFile(response, filePath, contentType) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": contentType, "content-length": info.size });
  const stream = createReadStream(filePath);
  stream.on("error", (error) => response.destroy(error));
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}

function metadata(origin, name, version) {
  return {
    name,
    version,
    dist: { tarball: `${origin}/npm/tarballs/${encodeURIComponent(name)}/${version}` },
  };
}

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "18443" },
    cert: { type: "string" },
    key: { type: "string" },
    "dev-file": { type: "string" },
    "index-tag": { type: "string", default: "dev" },
    "legacy-dev-tag": { type: "boolean" },
    "version-dir": { type: "string", multiple: true, default: [] },
    "input-file": { type: "string", multiple: true, default: [] },
    "browser-dir": { type: "string" },
    "mailbox-sid": { type: "string", default: "isolated-qa-sid" },
    "mailbox-cookie": { type: "string", default: "isolated-qa=1" },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535 || !values.cert || !values.key || !values["dev-file"]
  || (values["legacy-dev-tag"] && values["index-tag"] !== "latest")
  || !["dev", "latest", "pilot", "stable"].includes(values["index-tag"])) {
  throw new Error("Usage: fixture-server.mjs --cert <pem> --key <pem> --dev-file <path> --version-dir <ver>=<dir> [...]");
}

const versions = parseMappings(values["version-dir"], "--version-dir");
if (versions.size === 0) throw new Error("At least one --version-dir <ver>=<dir> is required");
const inputFiles = parseMappings(values["input-file"], "--input-file");
if ([...inputFiles.keys()].some((key) => !/^[a-z0-9][a-z0-9._-]*$/iu.test(key))) throw new Error("Invalid fixture input name");

let origin;
const server = createServer({
  key: readFileSync(values.key),
  cert: readFileSync(values.cert),
}, async (request, response) => {
  let url;
  try { url = new URL(request.url, origin); }
  catch { return response.writeHead(400).end(); }
  if (request.headers.authorization) return response.writeHead(403).end();

  if (request.method === "GET" && url.pathname === "/health") {
    const dev = readFileSync(values["dev-file"], "utf8").trim();
    return sendJson(response, { status: "ok", dev });
  }

  if (request.method === "POST"
      && url.pathname === "/coremail/s/json"
      && url.searchParams.get("func") === "mbox:listMessages"
      && url.searchParams.get("sid") === values["mailbox-sid"]
      && request.headers.cookie === values["mailbox-cookie"]) {
    request.resume();
    console.log("LOCAL_SYNTHETIC_MAILBOX_OK");
    return sendJson(response, { code: "S_OK", var: { total: 0, messages: [] } });
  }

  if (values["browser-dir"] && request.method === "GET") {
    const match = BROWSER_PATH.exec(url.pathname);
    if (match) {
      const archiveName = match[1];
      console.log(`BROWSER ${archiveName}`);
      return sendFile(response, join(values["browser-dir"], archiveName), "application/zip");
    }
  }

  if (request.method === "GET" && url.pathname.startsWith("/inputs/")) {
    const filePath = inputFiles.get(url.pathname.slice("/inputs/".length));
    return filePath ? sendFile(response, filePath, "application/octet-stream") : response.writeHead(404).end();
  }

  if (request.method !== "GET" || !url.pathname.startsWith("/npm/")) {
    return response.writeHead(404).end();
  }

  const tarball = url.pathname.startsWith("/npm/tarballs/");
  const prefix = tarball ? "/npm/tarballs/" : "/npm/";
  const [key, version, extra] = url.pathname.slice(prefix.length).split("/");
  if (!key || extra) return response.writeHead(404).end();

  let name;
  try { name = decodeURIComponent(key); }
  catch { return response.writeHead(400).end(); }
  const filePrefix = PACKAGE_PREFIXES.get(name);
  if (!filePrefix) return response.writeHead(404).end();

  if (!tarball) {
    const dev = readFileSync(values["dev-file"], "utf8").trim();
    if (!versions.has(dev)) return response.writeHead(503).end();
    if (version) {
      return versions.has(version)
        ? sendJson(response, metadata(origin, name, version))
        : response.writeHead(404).end();
    }
    return sendJson(response, {
      name,
      "dist-tags": { ...(values["legacy-dev-tag"] && { dev }), [values["index-tag"]]: dev },
      versions: Object.fromEntries([...versions.keys()].map((item) => [item, metadata(origin, name, item)])),
    });
  }

  const versionRoot = versions.get(version);
  if (!versionRoot) return response.writeHead(404).end();
  console.log(`ARTIFACT ${name} ${version}`);
  return sendFile(response, join(versionRoot, `${filePrefix}-${version}.tgz`), "application/octet-stream");
});

server.listen(port, values.host, () => {
  origin = `https://${values.host}:${server.address().port}`;
  console.log(`FIXTURE_READY ${origin}`);
});
